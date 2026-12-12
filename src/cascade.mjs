// Model cascade for Claude Code (FrugalGPT-style, with your own check as the judge).
// Try a task on the cheapest model first, in a throwaway git worktree. Run your check
// (tests, a build, a linter). If it passes, copy the change into your working tree and stop;
// if not, try the next model up. No model judges the result: your check does.
//
//   ctx-holder run "fix the failing date parser test" --verify "npm test" --tiers haiku,sonnet,opus
//
// A tier may name an advisor: "sonnet+opus" runs Sonnet and lets it consult Opus (claude --advisor).
//
// A cascade is only as good as its judge, so three guards stop false passes:
//  1. The check is run on your tree first. If it already passes, it cannot tell a fix from no
//     change, and the cascade stops (unless allowPassingCheck).
//  2. A tier that changes nothing has not done the task.
//  3. A tier that edits or deletes an existing test file fails (unless allowTestEdits): a
//     cheap model must not make the check pass by changing the check. New tests are fine.
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const git = (cwd, args, opts = {}) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'], ...opts });

export const isTestPath = (p) => /(^|\/)(tests?|__tests__|spec|specs|testdata|fixtures?)\//.test(p) ||
  /\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rs|cc|cpp)$|(^|\/)test_[^/]*\.py$|(^|\/)conftest\.py$|Tests?\.(java|kt|cs|swift|scala)$/.test(p);

export function parseTiers(spec) {
  return String(spec || 'haiku,sonnet,opus').split(',').map((s) => s.trim()).filter(Boolean).map((t) => {
    const [model, advisor] = t.split('+');
    return { label: t, model, advisor: advisor || null };
  });
}

function snapshot(root, head) {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-snap-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
  try {
    const g = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env, maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'] });
    g(['read-tree', head]);
    g(['add', '-A']);
    const tree = g(['write-tree']).trim();
    return execFileSync('git', ['-C', root, '-c', 'user.name=ctx-holder', '-c', 'user.email=ctx-holder@localhost', 'commit-tree', tree, '-p', head, '-m', 'ctx-holder snapshot'],
      { encoding: 'utf8', env, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function runCheck(cmd, cwd, timeoutMs) {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 26 });
  const out = ((r.stdout || '') + (r.stderr || '')).trimEnd();
  return { pass: r.status === 0, status: r.status, tail: out.split('\n').slice(-40).join('\n') };
}

/**
 * Where to start, from this repo's past cascades (history: [{tier, pass, costUsd}]).
 * Starting at tier i costs E_i = c_i + (1 - p_i) E_{i+1}; skipping i is cheaper when c_i > p_i E_{i+1}.
 * p_i uses a Beta(1,1) prior; a tier needs at least minRuns past attempts before it can be skipped.
 * Replayed on 221 billed Haiku/Sonnet runs, an earlier, eager version (5 runs, no optimism) skipped
 * Haiku 12 times and cost 4% more than never skipping; this one is deliberately reluctant.
 */
export function chooseStart(tiers, history, { minRuns = 10, optimism = 1 } = {}) {
  const stat = tiers.map((t) => {
    const h = history.filter((x) => x.tier === t.label);
    const pass = h.filter((x) => x.pass).length, a = pass + 1, b = h.length - pass + 1;
    const mean = a / (a + b), sd = Math.sqrt((a * b) / ((a + b) ** 2 * (a + b + 1)));
    // Give the cheaper tier the benefit of the doubt: skip it only if even an optimistic pass
    // rate (posterior mean + `optimism` standard deviations) does not pay for trying it.
    return { n: h.length, p: mean, pOpt: Math.min(1, mean + optimism * sd), c: h.length ? h.reduce((s, x) => s + x.costUsd, 0) / h.length : null };
  });
  const E = new Array(tiers.length + 1).fill(0);
  for (let i = tiers.length - 1; i >= 0; i--) E[i] = (stat[i].c ?? 0) + (1 - stat[i].p) * E[i + 1];
  // Skipping a tier is only safe when the cost of every tier above it is known.
  const knownFrom = (i) => stat.slice(i).every((x) => x.c != null);
  let start = 0;
  while (start < tiers.length - 1 && stat[start].n >= minRuns && knownFrom(start) && stat[start].c > stat[start].pOpt * E[start + 1]) start++;
  return { start, stat, expected: E.slice(0, tiers.length) };
}

/**
 * opts: task, verify, tiers, cwd, claudeBin, budgetPerTier (USD), extraArgs, carry (pass the
 * failed check's output up), timeoutMs, log(fn), dryRun, allowPassingCheck, allowTestEdits,
 * history (past attempts for chooseStart; null = always start at the first tier)
 * Returns {ok, winner, attempts:[{tier, costUsd, turns, pass, reason}], totalUsd, applied, skipped, stopped?}
 */
export function runCascade(opts) {
  const { task, verify, cwd = process.cwd(), claudeBin = process.env.CTX_HOLDER_CLAUDE_BIN || 'claude',
    budgetPerTier = null, extraArgs = [], carry = true, timeoutMs = 30 * 60_000, log = () => {}, dryRun = false,
    allowPassingCheck = false, allowTestEdits = false, history = null, plan = null } = opts;
  let tiers = parseTiers(opts.tiers);
  if (!task) throw new Error('no task given');
  if (!verify) throw new Error('--verify is required: the check that decides whether a cheaper model succeeded');
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  // Snapshot the working tree as it is now (uncommitted edits and untracked files included,
  // ignored files left out) as a commit, using a throwaway index so yours is never touched.
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const snap = snapshot(root, head);
  const untracked = [];
  let skipped = [];
  if (history?.length) {
    const ch = chooseStart(tiers, history);
    if (ch.start > 0) { skipped = tiers.slice(0, ch.start).map((t) => t.label); tiers = tiers.slice(ch.start); }
  }
  if (dryRun) return { ok: false, dryRun: true, tiers, skipped, base: snap, untracked: untracked.length };

  const withScratch = (fn) => {
    const wt = mkdtempSync(join(tmpdir(), 'ctx-cascade-'));
    try {
      git(root, ['worktree', 'add', '--detach', '-q', wt, snap]);
      for (const f of untracked) { // carry untracked files over so the model sees the same tree
        try { mkdirSync(dirname(join(wt, f)), { recursive: true }); copyFileSync(join(root, f), join(wt, f)); } catch { /* unreadable file: skip */ }
      }
      git(wt, ['add', '-A']);
      return fn(wt, git(wt, ['write-tree']).trim());
    } finally {
      try { git(root, ['worktree', 'remove', '--force', wt]); } catch { rmSync(wt, { recursive: true, force: true }); }
    }
  };

  // Guard 1: the check must fail before the change, or it cannot judge the change.
  if (!allowPassingCheck) {
    const before = withScratch((wt) => runCheck(verify, wt, timeoutMs));
    if (before.pass) {
      return { ok: false, stopped: 'check-already-passes', attempts: [], totalUsd: 0, applied: false, skipped,
        message: `The check \`${verify}\` already passes on your tree, so it cannot tell whether a model did the task. ` +
          'Add a test that fails until the task is done, or pass --allow-passing-check to rely on your own review.' };
    }
  }

  // --plan <model>: one read-only planning run first (opusplan's split, with a check behind it):
  // the strong model writes the plan once, cheaper tiers carry it out, escalating on failure.
  let planned = '', planUsd = 0;
  if (plan) {
    withScratch((wt) => {
      log(`→ planning with ${plan} (read-only)…`);
      const args = ['-p', `${task}\n\nDo not change any files. Explore the code as needed, then give a step-by-step implementation plan ` +
        '(which files and functions, what to change, in what order, and how to check it) as your final answer.',
      '--output-format', 'json', '--model', plan, '--permission-mode', 'plan', ...extraArgs];
      // capped, so a planner that wanders cannot cost more than an attempt (default $1)
      args.push('--max-budget-usd', String(budgetPerTier || 1));
      const r = spawnSync(claudeBin, args, { cwd: wt, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 28 });
      let data = {}; try { data = JSON.parse((r.stdout || '').trim().split('\n').pop() || '{}'); } catch { /* not JSON */ }
      planUsd = Number(data.total_cost_usd) || 0;
      if (typeof data.result === 'string' && data.result.trim()) planned = `\n\nA plan written for this task by ${plan} (follow it unless the code shows it is wrong):\n${data.result.trim()}`;
      log(`  plan: $${planUsd.toFixed(3)}${planned ? '' : ', no plan came back; carrying on without one'}`);
    });
  }
  const attempts = [];
  let note = '';
  for (const tier of tiers) {
    const out = withScratch((wt, baseTree) => {
      const args = ['-p', task + planned + note, '--output-format', 'json', '--model', tier.model, '--permission-mode', 'acceptEdits', ...extraArgs];
      if (tier.advisor) args.push('--advisor', tier.advisor);
      if (budgetPerTier) args.push('--max-budget-usd', String(budgetPerTier));
      log(`→ ${tier.label}: working in a scratch copy…`);
      const r = spawnSync(claudeBin, args, { cwd: wt, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 28 });
      let data = {}; try { data = JSON.parse((r.stdout || '').trim().split('\n').pop() || '{}'); } catch { /* not JSON */ }
      const a = { tier: tier.label, costUsd: Number(data.total_cost_usd) || 0, turns: data.num_turns ?? null, pass: false, reason: null };
      if (r.error) a.reason = 'claude failed to run: ' + r.error.message;
      git(wt, ['add', '-A']);
      const changed = git(wt, ['diff', '--cached', '--name-status', baseTree]).trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
      const touchedTests = changed.filter(([st, p]) => st[0] !== 'A' && isTestPath(p)).map(([, p]) => p);
      let check = null;
      if (!a.reason && !changed.length) a.reason = 'made no changes';
      else if (!a.reason && touchedTests.length && !allowTestEdits) a.reason = `edited existing tests (${touchedTests.slice(0, 3).join(', ')})`;
      else if (!a.reason) { check = runCheck(verify, wt, timeoutMs); a.pass = check.pass; if (!check.pass) a.reason = 'check failed'; }
      log(`  ${tier.label}: $${a.costUsd.toFixed(3)}, ${a.turns ?? '?'} turns, ${a.pass ? 'check passed' : a.reason}`);
      attempts.push(a);
      if (!a.pass) {
        if (carry) note = check
          ? `\n\n(A cheaper model already tried this. Afterwards the check \`${verify}\` failed with:\n${check.tail}\n)`
          : `\n\n(A cheaper model already tried this and ${a.reason}.${touchedTests.length ? ' Do not change existing tests.' : ''})`;
        return null;
      }
      const patch = git(wt, ['diff', '--cached', '--binary', baseTree]);
      const pf = join(tmpdir(), `ctx-cascade-${process.pid}-${Date.now()}.patch`);
      writeFileSync(pf, patch);
      let applied = false;
      // The patch was made against a snapshot of your working tree, so apply it to the working
      // tree only (your index is left alone). If you edited the same lines meanwhile, fall back
      // to a three-way merge.
      try { git(root, ['apply', '--whitespace=nowarn', pf]); applied = true; }
      catch { try { git(root, ['apply', '--3way', '--whitespace=nowarn', pf]); applied = true; } catch (e) { a.applyError = String(e.stderr || e.message).trim(); } }
      rmSync(pf, { force: true });
      return { applied, files: changed.map(([, p]) => p) };
    });
    if (out) return { ok: true, winner: tier.label, attempts, planUsd, totalUsd: planUsd + attempts.reduce((s, x) => s + x.costUsd, 0), applied: out.applied, files: out.files, skipped };
  }
  return { ok: false, winner: null, attempts, planUsd, totalUsd: planUsd + attempts.reduce((s, x) => s + x.costUsd, 0), applied: false, skipped };
}
