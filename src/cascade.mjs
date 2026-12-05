// Model cascade for Claude Code (FrugalGPT-style, with your own check as the judge).
// Try a task on the cheapest model first, in a throwaway git worktree. Run your check
// (tests, a build, a linter). If it passes, copy the change into your working tree and stop;
// if not, try the next model up. No model judges the result: your check does.
//
//   ctx-holder run "fix the failing date parser test" --verify "npm test" --tiers haiku,sonnet,opus
//
// A tier may name an advisor: "sonnet+opus" runs Sonnet and lets it consult Opus (claude --advisor).
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const git = (cwd, args, opts = {}) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'], ...opts });

export function parseTiers(spec) {
  return String(spec || 'haiku,sonnet,opus').split(',').map((s) => s.trim()).filter(Boolean).map((t) => {
    const [model, advisor] = t.split('+');
    return { label: t, model, advisor: advisor || null };
  });
}

function runCheck(cmd, cwd, timeoutMs) {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 26 });
  const out = ((r.stdout || '') + (r.stderr || '')).trimEnd();
  return { pass: r.status === 0, status: r.status, tail: out.split('\n').slice(-40).join('\n') };
}

/**
 * opts: task, verify, tiers, cwd, claudeBin, budgetPerTier (USD), extraArgs, carry (pass the
 * failed check's output up), timeoutMs, log(fn), dryRun
 * Returns {ok, winner, attempts:[{tier, costUsd, turns, pass, error}], totalUsd, applied}
 */
export function runCascade(opts) {
  const { task, verify, cwd = process.cwd(), claudeBin = process.env.CTX_HOLDER_CLAUDE_BIN || 'claude',
    budgetPerTier = null, extraArgs = [], carry = true, timeoutMs = 30 * 60_000, log = () => {}, dryRun = false } = opts;
  const tiers = parseTiers(opts.tiers);
  if (!task) throw new Error('no task given');
  if (!verify) throw new Error('--verify is required: the check that decides whether a cheaper model succeeded');
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  // Snapshot the working tree as it is now (uncommitted edits included) without touching it.
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const snap = git(root, ['stash', 'create']).trim() || head;
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  if (dryRun) return { ok: false, dryRun: true, tiers, base: snap, untracked: untracked.length };

  const attempts = [];
  let note = '';
  for (const tier of tiers) {
    const wt = mkdtempSync(join(tmpdir(), 'ctx-cascade-'));
    try {
      git(root, ['worktree', 'add', '--detach', '-q', wt, snap]);
      for (const f of untracked) { // carry untracked files over so the model sees the same tree
        try { mkdirSync(dirname(join(wt, f)), { recursive: true }); copyFileSync(join(root, f), join(wt, f)); } catch { /* unreadable file: skip */ }
      }
      git(wt, ['add', '-A']);
      const baseTree = git(wt, ['write-tree']).trim(); // your tree as the model found it
      const prompt = task + note;
      const args = ['-p', prompt, '--output-format', 'json', '--model', tier.model, '--permission-mode', 'acceptEdits', ...extraArgs];
      if (tier.advisor) args.push('--advisor', tier.advisor);
      if (budgetPerTier) args.push('--max-budget-usd', String(budgetPerTier));
      log(`→ ${tier.label}: working in a scratch copy…`);
      const r = spawnSync(claudeBin, args, { cwd: wt, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 28 });
      let data = {}; try { data = JSON.parse((r.stdout || '').trim().split('\n').pop() || '{}'); } catch { /* not JSON */ }
      const costUsd = Number(data.total_cost_usd) || 0;
      const check = runCheck(verify, wt, timeoutMs);
      const a = { tier: tier.label, costUsd, turns: data.num_turns ?? null, pass: check.pass, error: r.error ? String(r.error.message) : data.is_error ? data.subtype || 'error' : null };
      attempts.push(a);
      log(`  ${tier.label}: $${costUsd.toFixed(3)}, ${a.turns ?? '?'} turns, check ${check.pass ? 'passed' : 'failed'}`);
      if (check.pass) {
        git(wt, ['add', '-A']);
        const patch = git(wt, ['diff', '--cached', '--binary', baseTree]);
        let applied = false;
        if (patch.trim()) {
          const pf = join(wt, '..', `ctx-cascade-${process.pid}.patch`);
          writeFileSync(pf, patch);
          try { git(root, ['apply', '--3way', '--whitespace=nowarn', pf]); applied = true; } catch (e) { a.applyError = String(e.stderr || e.message).trim(); }
          rmSync(pf, { force: true });
        }
        return { ok: true, winner: tier.label, attempts, totalUsd: attempts.reduce((s, x) => s + x.costUsd, 0), applied, emptyChange: !patch.trim() };
      }
      if (carry) note = `\n\n(A cheaper model already tried this. Afterwards the check \`${verify}\` failed with:\n${check.tail}\n)`;
    } finally {
      try { git(root, ['worktree', 'remove', '--force', wt]); } catch { rmSync(wt, { recursive: true, force: true }); }
    }
  }
  return { ok: false, winner: null, attempts, totalUsd: attempts.reduce((s, x) => s + x.costUsd, 0), applied: false };
}
