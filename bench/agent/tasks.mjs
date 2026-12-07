#!/usr/bin/env -S node --no-warnings
// Builds the task set for the agent A/B benchmark, following SWE-bench's FAIL_TO_PASS protocol:
// a task is a real commit that changes source and tests, where at least one of the commit's
// tests fails on the parent's source and passes on the fix, and no test it touches breaks.
// The agent later works on the parent commit with the old tests; the new ones are hidden
// until evaluation.
//
//   node bench/agent/tasks.mjs <repoDir> <name> <githubSlug> [--since 2022-06-01] [--max-src 3] [--max-lines 80]
// Writes verified tasks to bench/agent/tasks/<name>.json (re-running skips commits already kept).
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { git, archive, overlay, pytest, taskText } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const [repoDir, name, slug] = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !all[i - 1]?.startsWith('--'));
const flag = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
if (!repoDir || !name || !slug) { console.error('usage: tasks.mjs <repoDir> <name> <githubSlug>'); process.exit(1); }
const since = flag('--since', '2022-06-01'), maxSrc = Number(flag('--max-src', 3)), maxLines = Number(flag('--max-lines', 80));

mkdirSync(join(HERE, 'tasks'), { recursive: true });
const OUT = join(HERE, 'tasks', `${name}.json`);
const isTest = (f) => /^tests?\//.test(f) && f.endsWith('.py');
const isSrc = (f) => f.endsWith('.py') && !isTest(f) && !/^(docs|examples|scripts|artwork)\//.test(f) && !/(^|\/)(setup|conftest|noxfile)\.py$/.test(f);
// Commits whose message states no task, or that fix an incompatibility with one Python version
const DROP = new Set(['74ea7cf7', '227edfd3', '679af7f8']);
const tasks = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : [];
const have = new Set(tasks.map((t) => t.fix));
const prompts = new Set(tasks.map((t) => t.prompt.trim().toLowerCase()));
const work = mkdtempSync(join(tmpdir(), 'ab-tasks-'));
let tried = 0, kept = 0;

for (const fix of git(repoDir, 'log', '--no-merges', `--since=${since}`, '--format=%H').trim().split('\n')) {
  if (have.has(fix)) continue;
  const files = git(repoDir, 'diff-tree', '--no-commit-id', '--name-only', '-r', fix).trim().split('\n');
  const src = files.filter(isSrc), tests = files.filter(isTest);
  if (!src.length || src.length > maxSrc || !tests.length) continue;
  const lines = git(repoDir, 'diff', '--numstat', `${fix}^`, fix, '--', ...src).trim().split('\n')
    .reduce((s, l) => s + (Number(l.split('\t')[0]) || 0) + (Number(l.split('\t')[1]) || 0), 0);
  const message = taskText(git(repoDir, 'log', '-1', '--format=%B', fix));
  // the same change cherry-picked onto another branch is one task, not two
  if (lines > maxLines || message.split(/\s+/).length < 4 || DROP.has(fix.slice(0, 8)) || prompts.has(message.trim().toLowerCase())) continue;
  tried++;
  const base = git(repoDir, 'rev-parse', `${fix}^`).trim();
  const dir = join(work, 'w');
  archive(repoDir, base, dir);
  overlay(repoDir, fix, tests, dir);                 // new tests, old source
  const before = pytest(dir, tests.filter((t) => existsSync(join(dir, t))));
  overlay(repoDir, fix, src, dir);                   // new tests, fixed source
  const after = pytest(dir, tests.filter((t) => existsSync(join(dir, t))));
  // ids that embed the checkout's own path (e.g. parametrised on __file__) differ on every machine
  for (const m of [before.res, after.res]) for (const id of [...m.keys()]) if (id.includes(work)) m.delete(id);
  const f2p = [...after.res].filter(([id, o]) => o === 'pass' && before.res.get(id) !== 'pass' && before.res.get(id) !== 'skip').map(([id]) => id);
  const p2p = [...after.res].filter(([id, o]) => o === 'pass' && before.res.get(id) === 'pass').map(([id]) => id);
  const broke = [...before.res].filter(([id, o]) => o === 'pass' && after.res.get(id) !== 'pass').map(([id]) => id);
  const subject = message.split('\n')[0].slice(0, 70);
  // Many newly passing tests usually means the old code failed to import against today's
  // dependencies (an environment artefact, not the bug), so keep tasks with a focused failure.
  if (!f2p.length || f2p.length > 10 || broke.length || before.timedOut || after.timedOut) { console.log(`skip ${fix.slice(0, 8)} f2p=${f2p.length} broke=${broke.length} ${subject}`); continue; }
  tasks.push({
    id: `${name}-${fix.slice(0, 8)}`, repo: name, url: `https://github.com/${slug}.git`, base, fix,
    date: git(repoDir, 'log', '-1', '--format=%cs', fix).trim(), prompt: message,
    srcFiles: src, testFiles: tests, srcLinesChanged: lines, f2p, p2p,
  });
  prompts.add(message.trim().toLowerCase());
  kept++;
  console.log(`KEEP ${fix.slice(0, 8)} f2p=${f2p.length} p2p=${p2p.length} ${subject}`);
  writeFileSync(OUT, JSON.stringify(tasks, null, 1) + '\n');
}
rmSync(work, { recursive: true, force: true });
console.log(`${name}: ${kept} of ${tried} candidates verified (${tasks.length} tasks in total)`);
