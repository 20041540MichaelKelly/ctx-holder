// Shared pieces of the agent A/B benchmark: materialising a task's repository, running its
// tests, and turning pytest output into per-test outcomes.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 }).toString();

/** Source tree at `rev` only (no .git), for fast verification. */
export function archive(repoDir, rev, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const tar = execFileSync('git', ['-C', repoDir, 'archive', rev], { maxBuffer: 1 << 30 });
  execFileSync('tar', ['-x', '-C', dest], { input: tar });
}

/**
 * A working clone at `rev` with history up to `rev` and nothing after it, so the agent can use
 * `git log` (and ctx-holder its history signals) without being able to find the fix.
 */
export function cloneAt(repoDir, rev, dest) {
  rmSync(dest, { recursive: true, force: true });
  const branch = `ab-base-${rev.slice(0, 12)}`;
  git(repoDir, 'branch', '-f', branch, rev);
  try {
    execFileSync('git', ['clone', '-q', '--no-local', '--single-branch', '--no-tags', '-b', branch, repoDir, dest], { stdio: 'pipe' });
  } finally { git(repoDir, 'branch', '-D', branch); }
  git(dest, 'remote', 'remove', 'origin');
  git(dest, 'checkout', '-q', '-B', 'main');
  try { git(dest, 'branch', '-D', branch); } catch { /* already gone */ }
}

/** Overwrite `files` in `dest` with their content at `rev` (deleting those absent there). */
export function overlay(repoDir, rev, files, dest) {
  for (const f of files) {
    const p = join(dest, f);
    let content = null;
    try { content = execFileSync('git', ['-C', repoDir, 'show', `${rev}:${f}`], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 }); } catch { /* not at rev */ }
    if (content == null) { rmSync(p, { force: true }); continue; }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

/**
 * Run pytest on `targets` (files or node ids) in `dir`; returns Map(nodeid -> 'pass'|'fail'|'skip').
 * Project addopts are kept (they can turn warnings into errors, as upstream CI does).
 */
export function pytest(dir, targets, { python = process.env.AB_PYTHON || 'python3', timeout = 300_000 } = {}) {
  const r = spawnSync(python, ['-m', 'pytest', '-q', '-rA', '-p', 'no:cacheprovider', '--color=no', '--tb=no', ...targets], {
    cwd: dir, timeout, maxBuffer: 1 << 28,
    env: { ...process.env, PYTHONPATH: existsSync(join(dir, 'src')) ? join(dir, 'src') : dir, PYTHONDONTWRITEBYTECODE: '1' },
  });
  const out = (r.stdout || '').toString();
  const res = new Map();
  for (const line of out.split('\n')) {
    const m = line.match(/^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS) (.+)$/);
    if (!m) continue;
    // Parametrised ids can contain spaces ("test_x[a b]"); failures append " - message".
    const id = (m[2].match(/^(\S+?\[.*?\])(?: - .*)?$/) || m[2].match(/^(\S+)/))[1];
    res.set(id, m[1] === 'PASSED' || m[1] === 'XPASS' ? 'pass' : m[1] === 'SKIPPED' || m[1] === 'XFAIL' ? 'skip' : 'fail');
  }
  return { res, status: r.status, out, timedOut: r.error?.code === 'ETIMEDOUT' };
}

/**
 * Outcome of specific tests. Runs their whole files (a single unknown id would make pytest
 * stop with "no tests ran") and reads the ids asked for; a missing id counts as a failure.
 */
export function testOutcomes(dir, ids, opts) {
  const files = [...new Set(ids.map((id) => id.split('::')[0]))].filter((f) => existsSync(join(dir, f)));
  const r = files.length ? pytest(dir, files, opts) : { res: new Map(), timedOut: false };
  return { res: new Map(ids.map((id) => [id, r.res.get(id) || 'fail'])), timedOut: r.timedOut };
}

/** Commit message as a task description: subject and body without trailers. */
export function taskText(message) {
  return message.split('\n')
    .filter((l) => !/^(co-authored-by|signed-off-by|reviewed-by|cc):/i.test(l.trim()))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** What `ctx-holder run` prints at the end: "Done on opus:low for $0.123 (haiku $0.004, opus:low $0.119)." or "No tier passed. Spent $0.456 (…)." */
export function parseRunOutput(text) {
  const m = /(?:Done on (\S+) for|No tier passed\. Spent) \$([\d.]+) \(([^)]*)\)/.exec(text);
  if (!m) return null;
  const parts = m[3].split(', ').map((x) => { const k = x.lastIndexOf(' $'); return [x.slice(0, k), Number(x.slice(k + 2))]; });
  const of = (name) => parts.find(([k]) => k === name)?.[1] ?? null;
  return { winner: m[1] || null, usd: Number(m[2]), planUsd: of('plan'), testUsd: of('test'), attempts: parts.filter(([k]) => k !== 'plan' && k !== 'test').length };
}
