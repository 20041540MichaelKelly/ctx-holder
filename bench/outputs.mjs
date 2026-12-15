#!/usr/bin/env -S node --no-warnings
// Command output guard on real output: file listings, recursive searches and pytest logs from
// five Python projects, plus failing test runs from the A/B tasks. For each output above the
// threshold: size before and after, and whether what matters survived (every directory, every
// file with matches and its count, every failing test and the final summary line).
//   AB_REPOS_DIR=<dir with click, jinja, markupsafe, itsdangerous, werkzeug, requests, flask clones> node bench/outputs.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { shorten, digest } from '../src/outputguard.mjs';
import { estimateTokens } from '../src/frugal/tokenize.mjs';
import { archive, overlay } from './agent/lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPOS = process.env.AB_REPOS_DIR || join(HERE, '..', '..', 'repos');
const NOTE = 60; // the guard's trailing note, in tokens
const sh = (cwd, cmd) => spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 600_000, env: { ...process.env, PYTHONPATH: join(cwd, 'src'), PYTHONDONTWRITEBYTECODE: '1' } });

const samples = [];
const work = mkdtempSync(join(tmpdir(), 'outputs-'));
for (const name of ['click', 'jinja', 'markupsafe', 'itsdangerous', 'werkzeug']) {
  const dir = join(work, name);
  archive(join(REPOS, name), 'HEAD', dir);
  samples.push({ repo: name, command: 'find . -type f', text: sh(dir, 'find . -type f').stdout });
  for (const w of ['return', 'self', 'import', 'raise', 'None']) samples.push({ repo: name, command: `grep -rn ${w} .`, text: sh(dir, `grep -rn ${w} .`).stdout });
  const t = sh(dir, 'python3 -m pytest tests -v -p no:cacheprovider --color=no');
  samples.push({ repo: name, command: 'python -m pytest tests -v', text: t.stdout + t.stderr });
}
// failing runs: A/B tasks at their parent commit with the new tests in place (what an agent sees first)
const tasks = readdirSync(join(HERE, 'agent', 'tasks')).flatMap((f) => JSON.parse(readFileSync(join(HERE, 'agent', 'tasks', f), 'utf8')));
for (const t of tasks.filter((_, i) => i % 4 === 0)) {
  const dir = join(work, 'task');
  archive(join(REPOS, t.repo), t.base, dir);
  overlay(join(REPOS, t.repo), t.fix, t.testFiles, dir);
  for (const v of ['', ' -v']) {
    const r = sh(dir, `python3 -m pytest ${t.testFiles.join(' ')} -p no:cacheprovider --color=no${v}`);
    samples.push({ repo: t.repo, command: `python -m pytest${v}`, text: r.stdout + r.stderr, task: t.id, f2p: t.f2p });
  }
}
rmSync(work, { recursive: true, force: true });

// What Claude Code 2.1.339 shows by itself: output up to 30,000 characters in full; longer output
// is saved to a file and Claude sees a note plus the first 2KB (checked against the real CLI).
const CC_LIMIT = 30000, PREVIEW = 2048;
const rows = [];
for (const s of samples) {
  const lines = s.text.split('\n').filter(Boolean);
  const failed = [...s.text.matchAll(/^(?:FAILED|ERROR) (.+?)(?: - .*)?$/gm)].map((m) => m[1]);
  const summary = lines.filter((l) => /^=+ .*(passed|failed|error).* in [\d.]+s/.test(l)).at(-1);
  const row = { repo: s.repo, command: s.command, task: s.task, chars: s.text.length, failing: failed.length };
  if (s.text.length > CC_LIMIT) {
    // too long for Claude Code to show: compare its 2KB preview with ctx-holder's digest in that space
    const preview = s.text.slice(0, PREVIEW), d = digest(s.command, s.text);
    row.band = 'over30k';
    row.previewHasFailures = failed.length ? failed.every((f) => preview.includes(f)) : null;
    row.digestHasFailures = failed.length ? failed.every((f) => d.includes(f)) : null;
    row.previewHasSummary = summary ? preview.includes(summary) : null;
    row.digestHasSummary = summary ? d.includes(summary) : null;
    row.digestChars = d.length;
  } else {
    const before = estimateTokens(s.text);
    const r = before >= 2000 ? shorten(s.command, s.text) : null;
    const kept = r ? r.text : s.text;
    Object.assign(row, { band: before >= 2000 ? 'shortenable' : 'small', before, after: r ? estimateTokens(r.text) + NOTE : before, shortened: !!r });
    if (r && /^find/.test(s.command)) {
      const dirs = new Map(); for (const l of lines) { const dd = dirname(l.trim()); dirs.set(dd, (dirs.get(dd) || 0) + 1); }
      row.allDirs = [...dirs].every(([dd, n]) => kept.includes(`${dd}/ (${n})`) || kept.includes('more directories'));
    } else if (r && /^grep/.test(s.command)) {
      const files = new Map(); for (const l of lines) { const m = l.match(/^([^:]+):\d+:/); if (m) files.set(m[1], (files.get(m[1]) || 0) + 1); }
      row.allFiles = [...files.keys()].every((f) => kept.includes(f) || (kept.includes(`${dirname(f)}/:`) && kept.includes(f.split('/').pop())) || kept.includes(`${dirname(f)}/ (`));
    } else if (r) {
      row.failures = failed.every((f) => kept.includes(f));
      row.summary = !summary || kept.includes(summary);
    }
  }
  rows.push(row);
}
const mid = rows.filter((r) => r.band === 'shortenable'), over = rows.filter((r) => r.band === 'over30k');
const sum = (a, k) => a.reduce((t, r) => t + (r[k] || 0), 0);
const frac = (a, k) => { const b = a.filter((r) => r[k] != null); return `${b.filter((r) => r[k]).length}/${b.length}`; };
const band = (re) => { const a = mid.filter((r) => re.test(r.command)); return { outputs: a.length, shortened: a.filter((r) => r.shortened).length, tokensBefore: sum(a, 'before'), tokensAfter: sum(a, 'after'), pctKept: a.length ? +(100 * sum(a, 'after') / sum(a, 'before')).toFixed(1) : null }; };
const summary = {
  samples: rows.length,
  under2kTokens: rows.filter((r) => r.band === 'small').length,
  shortenable: { note: '2,000 estimated tokens up to 30,000 characters: Claude Code shows these whole', all: band(/./), listings: band(/^find/), searches: band(/^grep/), testLogs: band(/pytest/),
    preserved: { everyDirectory: frac(mid, 'allDirs'), everyFileWithMatches: frac(mid, 'allFiles'), everyFailingTest: frac(mid, 'failures'), finalSummaryLine: frac(mid, 'summary') } },
  over30k: { note: 'Claude Code shows a 2KB preview; ctx-holder puts a digest there instead (no tokens saved)', outputs: over.length,
    failingTestsVisible: { claudeCodePreview: frac(over, 'previewHasFailures'), ctxHolderDigest: frac(over, 'digestHasFailures') },
    summaryVisible: { claudeCodePreview: frac(over, 'previewHasSummary'), ctxHolderDigest: frac(over, 'digestHasSummary') },
    maxDigestChars: Math.max(0, ...over.map((r) => r.digestChars || 0)) },
};
writeFileSync(join(HERE, 'results', 'outputs.json'), JSON.stringify({ summary, rows }, null, 1) + '\n');
console.log(JSON.stringify(summary, null, 1));
