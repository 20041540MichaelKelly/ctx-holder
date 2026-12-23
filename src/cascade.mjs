// Model cascade for Claude Code (FrugalGPT-style, with your own check as the judge).
// Try a task on the cheapest model first, in a throwaway git worktree. Run your check
// (tests, a build, a linter). If it passes, copy the change into your working tree and stop;
// if not, move up: more effort or a stronger model. No model judges the result: your check does.
//
//   ctx-holder run "fix the failing date parser test" --verify "npm test" --tiers haiku,opus:low,opus:high
//
// A tier is a model with an optional effort level: "opus:low" is Opus at low effort.
// A tier may name an advisor: "sonnet+opus" runs Sonnet and lets it consult Opus (claude --advisor).
//
// A cascade is only as good as its judge, so three guards stop false passes:
//  1. The check is run on your tree first. If it already passes, it cannot tell a fix from no
//     change, and the cascade stops (unless allowPassingCheck).
//  2. A tier that changes nothing has not done the task.
//  3. A tier that edits or deletes an existing test file fails (unless allowTestEdits): a
//     cheap model must not make the check pass by changing the check. New tests are fine.
// When the check already passes (most new features), a strong model can first write a failing test,
// and the cascade then has something to aim at (testModel).
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { digest } from './outputguard.mjs';

const git = (cwd, args, opts = {}) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'], ...opts });

export const isTestPath = (p) => /(^|\/)(tests?|__tests__|spec|specs|testdata|fixtures?)\//.test(p) ||
  /\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rs|cc|cpp)$|(^|\/)test_[^/]*\.py$|(^|\/)conftest\.py$|Tests?\.(java|kt|cs|swift|scala)$/.test(p);

export function parseTiers(spec) {
  return String(spec || DEFAULT_TIERS).split(',').map((s) => s.trim()).filter(Boolean).map(parseModel);
}

/**
 * Cheapest first, and more effort before a bigger bill: in Anthropic's own tests, Opus 5.5 at low
 * effort with only the failures re-run at high solved more tasks than its default effort, for less
 * (docs/PAPER.md, section 7). Haiku first is this project's own bet.
 */
export const DEFAULT_TIERS = 'haiku,opus:low,opus:high';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** "opus", "opus:low", "sonnet+opus" or "opus:low+fable": model, effort level, advisor. */
export function parseModel(t) {
  const [head, advisor] = t.split('+');
  // Only a word after the last colon is an effort: provider ids such as "…-v1:0" keep theirs.
  const m = /^(.+):([a-z]+)$/i.exec(head);
  if (m && !EFFORTS.includes(m[2].toLowerCase())) throw new Error(`"${t}": effort must be one of ${EFFORTS.join(', ')}`);
  return { label: t, model: m ? m[1] : head, effort: m ? m[2].toLowerCase() : null, advisor: advisor || null };
}

// What an unattended coding attempt needs. Claude Code's full set (subagents, workflows, schedules,
// skills) is more than half of the start-up prompt, which every attempt pays for and re-reads on
// every call. ToolSearch stays because without it Claude Code sends the full definition of every
// MCP tool up front. Measured by bench/startup.mjs.
export const RUN_TOOLS = 'Read,Edit,Write,Bash,Glob,Grep,ToolSearch';
const SLOW_CHECK_MS = 4 * 60_000;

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
  // CI=1: test runners that would otherwise wait for changes (vitest, jest, react-scripts) run once
  const r = spawnSync(cmd, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 26, env: { CI: '1', ...process.env } });
  const out = ((r.stdout || '') + (r.stderr || '')).trimEnd();
  return { pass: r.status === 0, status: r.status, timedOut: r.error?.code === 'ETIMEDOUT', out, tail: out.split('\n').slice(-40).join('\n') };
}

/** The project's own test command, or null: package.json, go.mod, Cargo.toml, pytest, Maven/Gradle, make. */
export function detectCheck(root) {
  const has = (f) => existsSync(join(root, f));
  const read = (f) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return ''; } };
  if (has('package.json')) {
    let t = ''; try { t = JSON.parse(read('package.json')).scripts?.test || ''; } catch { /* not JSON */ }
    if (t && !/no test specified/.test(t)) {
      return has('pnpm-lock.yaml') ? 'pnpm test' : has('yarn.lock') ? 'yarn test' : has('bun.lockb') || has('bun.lock') ? 'bun run test' : 'npm test';
    }
  }
  if (has('go.mod')) return 'go test ./...';
  if (has('Cargo.toml')) return 'cargo test';
  if (has('pytest.ini') || has('conftest.py') || has('tests/conftest.py') || /\[tool\.pytest/.test(read('pyproject.toml')) || /\[(tool:)?pytest\]/.test(read('setup.cfg') + read('tox.ini'))) return 'python -m pytest -q';
  if (has('gradlew')) return './gradlew test';
  if (has('pom.xml')) return 'mvn -q test';
  if (/^test\s*:/m.test(read('Makefile'))) return 'make test';
  return null;
}

// Installed dependencies are git-ignored, so a fresh worktree has none and every JavaScript or
// virtualenv project's tests fail there whatever the model does. Copy them in.
const DEP_DIRS = new Set(['node_modules', '.venv', 'venv', 'vendor', '.yarn']);
const DEP_FILES = new Set(['.pnp.cjs', '.pnp.loader.mjs']);

/** Git-ignored dependency folders and files of a repo, as paths relative to its root. */
export function dependencyPaths(root) {
  let list = '';
  try { list = git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']); } catch { return []; }
  return list.split('\0').filter(Boolean).map((p) => p.replace(/\/$/, ''))
    .filter((p) => { const b = p.split('/').pop(); return DEP_DIRS.has(b) || DEP_FILES.has(b); });
}

/**
 * Copied, not linked: with a link, a package manager run in the scratch copy would change your real
 * install, and workspace packages would resolve to your tree instead of the scratch copy. Uses the
 * file system's copy-on-write where there is one (macOS, Btrfs, XFS), which takes no extra space.
 */
function copyInto(root, wt, paths) {
  for (const p of paths) {
    const from = join(root, p), to = join(wt, p);
    if (!existsSync(from) || existsSync(to)) continue;
    mkdirSync(dirname(to), { recursive: true });
    const tries = process.platform === 'darwin' ? [['-Rc'], ['-R']] : process.platform === 'win32' ? [] : [['-a', '--reflink=auto'], ['-R']];
    if (!tries.some((a) => { const ok = spawnSync('cp', [...a, from, to], { stdio: 'ignore' }).status === 0; if (!ok) rmSync(to, { recursive: true, force: true }); return ok; })) {
      cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    }
  }
}

/** Let the model run your check itself (nothing else): only for one plain command, never a compound one. */
const checkTool = (verify) => (/^[\w./@:=, -]+$/.test(verify) ? `Bash(${verify}),Bash(${verify} *)` : null);

const clip = (s, n) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);

/**
 * What the next attempt gets to know about a failed one, built without a model: what was changed,
 * the failures wherever they were in the output, and the end of the output.
 */
export function handoff({ tier, verify, reason, patch = '', files = [], check = null }) {
  const out = [`\n\n<previous-attempt model="${tier}">`, `A cheaper attempt already tried this and failed (${reason}).`];
  if (files.length) out.push(`It changed: ${files.slice(0, 12).join(', ')}`);
  if (patch) out.push('Its change (already undone):', clip(patch, 3000));
  if (check) {
    const d = digest('npm test', check.out, 2000); // read it as a test log, whatever the command
    out.push(`Then \`${verify}\` failed:`, d);
    const extra = check.out.split('\n').slice(-15).filter((l) => l.trim() && !d.includes(l.trim().slice(0, 200))).join('\n');
    if (extra) out.push('Last lines:', clip(extra, 1500));
  }
  out.push("Don't repeat that approach unless you can say why it would now pass.", '</previous-attempt>');
  return out.join('\n');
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
 * opts: task, verify, tiers, cwd, claudeBin, budgetPerTier (USD), extraArgs, carry (hand a failed
 * attempt's change and failures to the next one), timeoutMs, log(fn), dryRun, allowPassingCheck, allowTestEdits,
 * history (past attempts for chooseStart; null = always start at the first tier),
 * plan (model that writes a plan, or null, the default), planWhen ('after-failure': only once the
 * first tier has failed; 'first': before anything else),
 * lean (start each attempt with RUN_TOOLS only; false = Claude Code's full set),
 * testModel (when the check already passes: this model first writes a failing test for the task; null = stop instead)
 * copy (extra git-ignored paths the check needs, e.g. .env.test)
 * Returns {ok, winner, attempts:[{tier, costUsd, turns, pass, reason}], planUsd, testUsd, tests, totalUsd, applied, skipped, stopped?}
 */
export function runCascade(opts) {
  const { task, verify, cwd = process.cwd(), claudeBin = process.env.CTX_HOLDER_CLAUDE_BIN || 'claude',
    budgetPerTier = null, extraArgs = [], carry = true, timeoutMs = 30 * 60_000, log = () => {}, dryRun = false,
    allowPassingCheck = false, allowTestEdits = false, history = null, plan = null, planWhen = 'after-failure', testModel = null, copy = [],
    lean = process.platform !== 'win32' } = opts; // Windows may need its own shell tool
  let tiers = parseTiers(opts.tiers);
  if (!task) throw new Error('no task given');
  if (!verify) throw new Error('--verify is required: the check that decides whether a cheaper model succeeded');
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  // Snapshot the working tree as it is now (uncommitted edits and untracked files included,
  // ignored files left out) as a commit, using a throwaway index so yours is never touched.
  let head;
  try { head = git(root, ['rev-parse', 'HEAD']).trim(); } catch { throw new Error('this repository has no commits yet: make one first'); }
  const snap = snapshot(root, head);
  let skipped = [];
  if (history?.length) {
    const ch = chooseStart(tiers, history);
    if (ch.start > 0) { skipped = tiers.slice(0, ch.start).map((t) => t.label); tiers = tiers.slice(ch.start); }
  }
  const deps = dependencyPaths(root);
  if (dryRun) return { ok: false, dryRun: true, tiers, skipped, base: snap, deps };

  // One scratch copy for the whole run, put back to its starting point before each step. Installed
  // dependencies are copied once, and a model used twice (plan, then last tier) finds its start-up
  // prompt still cached, because Claude Code's cache belongs to a folder.
  const wt = mkdtempSync(join(tmpdir(), 'ctx-cascade-'));
  const treeOf = (rev) => git(root, ['rev-parse', `${rev}^{tree}`]).trim();
  const original = treeOf(snap);
  let base = snap, note = '', planned = '', planUsd = 0, testUsd = 0, tests = [];
  const attempts = [];
  const totals = () => ({ attempts, planUsd, testUsd, tests, totalUsd: planUsd + testUsd + attempts.reduce((s, x) => s + x.costUsd, 0), skipped });
  const reset = () => { git(wt, ['reset', '--hard', '-q', base]); git(wt, ['clean', '-fdq']); };
  const changedSince = (tree) => git(wt, ['diff', '--cached', '--no-renames', '--name-status', tree]).trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
  const tool = checkTool(verify);
  const ownTools = extraArgs.some((a) => /^--allowed-?tools/i.test(a));
  const leanArgs = lean && !extraArgs.some((a) => /^--tools(=|$)/.test(a)) ? ['--tools', RUN_TOOLS] : [];
  let slowCheck = false;
  const claude = (prompt, who, args, { check = false } = {}) => {
    const { model, effort, advisor } = typeof who === 'string' ? parseModel(who) : who;
    const all = ['-p', prompt, '--output-format', 'json', '--model', model, ...(effort ? ['--effort', effort] : []), ...(advisor ? ['--advisor', advisor] : []),
      ...leanArgs, ...(check && tool && !ownTools ? ['--allowedTools', tool] : []), ...args, ...extraArgs];
    const env = { ...process.env };
    // This variable outranks --effort, so a tier's own level needs it gone.
    if (effort) delete env.CLAUDE_CODE_EFFORT_LEVEL;
    // An attempt never sits idle, so the one-hour cache a subscription uses by default only costs more
    // to write. A check that runs for minutes is the exception: the short cache could expire during it.
    if (!slowCheck) env.CLAUDE_CODE_PROMPT_CACHE_TTL ??= '5m';
    const r = spawnSync(claudeBin, all, { cwd: wt, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 28 });
    let data = null; try { data = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* not JSON */ }
    const said = ((r.stderr || '').trim() || (r.stdout || '').trim()).split('\n')[0].slice(0, 200);
    // No result at all: Claude Code did not start (not signed in, an unknown option, a crash).
    const error = r.error ? 'claude failed to run: ' + r.error.message : !data && r.status !== 0 ? `claude stopped with an error: ${said || 'exit code ' + r.status}` : null;
    return { data: data || {}, usd: Number(data?.total_cost_usd) || 0, error };
  };
  const makePlan = () => {
    reset();
    log(`→ ${plan}: planning (read-only)…`);
    // capped, so a planner that wanders cannot cost more than an attempt (default $1)
    const r = claude(`${task}${note}\n\nDo not change any files. Explore the code as needed, then give a step-by-step implementation plan ` +
      '(which files and functions, what to change, in what order, and how to check it) as your final answer.', plan,
    ['--permission-mode', 'plan', '--max-budget-usd', String(budgetPerTier || 1)]);
    planUsd = r.usd;
    if (typeof r.data.result === 'string' && r.data.result.trim()) planned = `\n\nA plan written for this task by ${plan} (follow it unless the code shows it is wrong):\n${r.data.result.trim()}`;
    log(`  plan: $${planUsd.toFixed(3)}${planned ? '' : ', no plan came back; carrying on without one'}`);
  };

  try {
    git(root, ['worktree', 'add', '--detach', '-q', wt, snap]);
    copyInto(root, wt, [...deps, ...copy]);

    // Guard 1: the check must fail before the change, or it cannot judge the change.
    if (!allowPassingCheck) {
      const t0 = Date.now();
      const before = runCheck(verify, wt, timeoutMs);
      slowCheck = Date.now() - t0 > SLOW_CHECK_MS;
      if (before.status === 126 || before.status === 127) {
        return { ok: false, stopped: 'check-cannot-run', ...totals(), applied: false, message: `The check \`${verify}\` could not run, so nothing was spent:\n${before.tail}` };
      }
      if (before.timedOut) return { ok: false, stopped: 'check-timed-out', ...totals(), applied: false, message: `The check \`${verify}\` did not finish, so nothing was spent. Does it start a watcher?` };
      if (before.pass && !testModel) {
        return { ok: false, stopped: 'check-already-passes', ...totals(), applied: false,
          message: `The check \`${verify}\` already passes on your tree, so it cannot tell whether a model did the task. ` +
            'Add a test that fails until the task is done, or pass --allow-passing-check to rely on your own review.' };
      }
      if (before.pass) {
        // Test first: the strong model says what "done" means as a failing test. From then on that
        // test is part of the starting point, so no tier may edit it.
        reset();
        log(`→ ${testModel}: your tests pass today, so writing one that fails until this is done…`);
        const r = claude(`${task}\n\nDo NOT implement this. Write the smallest test(s) that fail on today's code and will pass once it is done properly, ` +
          `covering the main case and the edge cases the request implies. Follow the project's existing test style, change only test files, ` +
          `and test behaviour rather than one particular implementation. \`${verify}\` must pick the test(s) up and fail.`, testModel,
        ['--permission-mode', 'acceptEdits', '--max-budget-usd', String(budgetPerTier || 1)], { check: true });
        testUsd = r.usd;
        git(wt, ['add', '-A']);
        const changed = changedSince(original);
        const outside = changed.filter(([, p]) => !isTestPath(p)).map(([, p]) => p);
        const tree = git(wt, ['write-tree']).trim(); // before the check runs, so files it writes stay out
        const after = changed.length && !outside.length ? runCheck(verify, wt, timeoutMs) : null;
        const why = r.error || (!changed.length ? 'it wrote no test' : outside.length ? `it also changed files that are not tests (${outside.slice(0, 3).join(', ')})`
          : after.pass ? 'the test it wrote already passes' : null);
        log(`  test: $${testUsd.toFixed(3)}, ${why || changed.map(([, p]) => p).join(', ')}`);
        if (why) return { ok: false, stopped: 'no-failing-test', ...totals(), applied: false, message: `Could not get a failing test for this: ${why}. Spent $${testUsd.toFixed(3)}; your working tree is untouched. Write the test yourself, then run this again.` };
        tests = changed.map(([, p]) => p);
        base = git(root, ['-c', 'user.name=ctx-holder', '-c', 'user.email=ctx-holder@localhost', 'commit-tree', tree, '-p', snap, '-m', 'ctx-holder tests']).trim();
      }
    }

    if (plan && planWhen === 'first') makePlan();
    for (const [i, tier] of tiers.entries()) {
      // A plan is bought only after a failure, and not from the model that is about to do the work itself.
      if (plan && planWhen !== 'first' && i > 0 && !planned && !planUsd && tier.model !== parseModel(plan).model) makePlan();
      reset();
      const baseTree = treeOf(base);
      log(`→ ${tier.label}: working in a scratch copy…`);
      const how = tool && !ownTools ? `\n\nRun \`${verify}\` to check your work, and keep going until it passes. Don't edit existing tests.` : '';
      const r = claude(task + (tests.length ? `\n\nThe test(s) in ${tests.join(', ')} describe what done means.` : '') + how + planned + note, tier,
        ['--permission-mode', 'acceptEdits', ...(budgetPerTier ? ['--max-budget-usd', String(budgetPerTier)] : [])], { check: true });
      const a = { tier: tier.label, costUsd: r.usd, turns: r.data.num_turns ?? null, pass: false, reason: r.error, ran: !r.error };
      git(wt, ['add', '-A']);
      const changed = changedSince(baseTree);
      const touchedTests = changed.filter(([st, p]) => st[0] !== 'A' && isTestPath(p)).map(([, p]) => p);
      const patch = git(wt, ['diff', '--cached', '--no-color', baseTree]);
      let check = null;
      if (!a.reason && !changed.length) a.reason = 'made no changes';
      else if (!a.reason && touchedTests.length && !allowTestEdits) a.reason = `edited existing tests (${touchedTests.slice(0, 3).join(', ')})`;
      else if (!a.reason) { check = runCheck(verify, wt, timeoutMs); a.pass = check.pass; if (!check.pass) a.reason = 'check failed'; }
      log(`  ${tier.label}: $${a.costUsd.toFixed(3)}, ${a.turns ?? '?'} turns, ${a.pass ? 'check passed' : a.reason}`);
      attempts.push(a);
      if (!a.pass) {
        if (carry) note = handoff({ tier: tier.label, verify, reason: a.reason, patch, files: changed.map(([, p]) => p), check });
        continue;
      }
      // From the staged tree, taken before the check ran, so files the check wrote stay out of it.
      const full = git(wt, ['diff', '--cached', '--binary', original]);
      const pf = join(tmpdir(), `ctx-cascade-${process.pid}-${Date.now()}.patch`);
      writeFileSync(pf, full);
      let applied = false;
      // The patch was made against a snapshot of your working tree, so apply it to the working
      // tree only (your index is left alone). If you edited the same lines meanwhile, fall back
      // to a three-way merge.
      try { git(root, ['apply', '--whitespace=nowarn', pf]); applied = true; }
      catch { try { git(root, ['apply', '--3way', '--whitespace=nowarn', pf]); applied = true; } catch (e) { a.applyError = String(e.stderr || e.message).trim(); } }
      if (applied) rmSync(pf, { force: true }); else a.patchFile = pf; // paid for: keep it
      return { ok: true, winner: tier.label, ...totals(), applied, files: changedSince(original).map(([, p]) => p) };
    }
    return { ok: false, winner: null, ...totals(), applied: false };
  } finally {
    try { git(root, ['worktree', 'remove', '--force', wt]); } catch { rmSync(wt, { recursive: true, force: true }); try { git(root, ['worktree', 'prune']); } catch { /* none */ } }
  }
}
