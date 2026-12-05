#!/usr/bin/env -S node --no-warnings
// Read-guard benchmark: what happens when an agent opens each file a commit changed.
// No LLM. For every test commit (the same 900 as the main benchmark) and every changed source
// file at the parent commit:
//   full      tokens of the whole file (what Read returns today)
//   skeleton  tokens of the read guard's view, conditioned on the commit message
//   covered   share of the lines the commit edited that the view shows verbatim
//   toAll     skeleton + every hidden body holding an edited line, read with offset/limit
//             (+ 30 tokens per extra Read call): the cost of seeing everything that changed
// Only files at or above the guard's threshold are touched; smaller files are counted as unchanged.
//
// Usage: node bench/readguard.mjs [threshold=6000]
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skeletonView } from '../src/readguard.mjs';
import { parseFile } from '../src/frugal/parse.mjs';
import { unitize } from '../src/frugal/pack.mjs';
import { estimateTokens } from '../src/frugal/tokenize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS = process.env.CORPUS || join(HERE, '..', 'corpus');
const REPOS = ['express', 'flask', 'cobra', 'hono', 'requests', 'gin'];
const THRESHOLD = Number(process.argv[2] || 6000);
const CALL = 30; // tokens for one extra Read call and its framing
const git = (repo, args) => execFileSync('git', ['-C', join(CORPUS, repo), ...args], { maxBuffer: 1 << 30 }).toString();

/** 0-based line numbers in the old file that the commit removed or edited (insertions: the anchor lines). */
function editedLines(repo, parent, hash, file) {
  const diff = git(repo, ['diff', '-U0', '--no-color', parent, hash, '--', file]);
  const out = new Set();
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)) {
    const start = Number(m[1]), n = m[2] === undefined ? 1 : Number(m[2]);
    if (n === 0) { out.add(Math.max(0, start - 1)); out.add(start); } // pure insertion after line `start`
    else for (let i = 0; i < n; i++) out.add(start - 1 + i);
  }
  return out;
}

const rows = [];
for (const repo of REPOS) {
  const qs = JSON.parse(readFileSync(join(HERE, 'results', `signals-${repo}.json`), 'utf8'));
  for (const q of qs) {
    const parent = git(repo, ['rev-parse', q.hash + '^']).trim();
    for (const file of q.gold) {
      let text;
      try { text = git(repo, ['show', `${parent}:${file}`]); } catch { continue; } // file added by the commit
      const full = estimateTokens(text);
      const edited = editedLines(repo, parent, q.hash, file);
      if (!edited.size) continue;
      const row = { repo, hash: q.hash, file, full, affected: full >= THRESHOLD };
      if (row.affected) {
        for (const [label, task] of [['task', q.query], ['blind', '']]) {
          const v = skeletonView(file, text, task, { keepRatio: Number(process.env.KEEP || 0.5) });
          if (!v || v.tokens >= full * 0.7) { row[label] = null; continue; } // guard passes the file through
          // which lines are hidden: rebuild the same view's ownership
          const u = unitize(parseFile(file, text));
          const shownLines = new Set();
          for (const l of v.body.split('\n')) { const m = l.match(/^(\d+)\t/); if (m) shownLines.add(Number(m[1]) - 1); }
          let covered = 0; const needChunks = new Set();
          for (const i of edited) {
            if (i >= u.lines.length) { covered++; continue; }
            if (shownLines.has(i) || !u.lines[i].trim()) covered++;
            else if (u.owner[i] >= 0) needChunks.add(u.owner[i]);
            else covered++;
          }
          let extra = 0;
          for (const c of needChunks) extra += estimateTokens(u.chunks[c].text) + CALL;
          row[label] = { tokens: v.tokens, covered: covered / edited.size, toAll: v.tokens + extra, extraReads: needChunks.size };
        }
      }
      rows.push(row);
    }
  }
  process.stderr.write(`${repo} done\n`);
}

const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const aff = rows.filter((r) => r.affected && r.task);
const sum = (a, f) => a.reduce((s, r) => s + f(r), 0);
const summary = {
  threshold: THRESHOLD,
  affectedMeanFull: mean(aff.map((r) => r.full)),
  affectedMeanToAll: mean(aff.map((r) => r.task.toAll)),
  affectedMeanView: mean(aff.map((r) => r.task.tokens)),
  fileReads: rows.length,
  affectedShare: aff.length / rows.length,
  affectedTokenShare: sum(aff, (r) => r.full) / sum(rows, (r) => r.full),
  task: {
    viewOverFull: sum(aff, (r) => r.task.tokens) / sum(aff, (r) => r.full),
    medianViewOverFull: med(aff.map((r) => r.task.tokens / r.full)),
    coveredMean: mean(aff.map((r) => r.task.covered)),
    allCoveredShare: aff.filter((r) => r.task.covered === 1).length / aff.length,
    toAllOverFull: sum(aff, (r) => r.task.toAll) / sum(aff, (r) => r.full),
    extraReadsMean: mean(aff.map((r) => r.task.extraReads)),
  },
  blind: {
    viewOverFull: sum(aff, (r) => r.blind.tokens) / sum(aff, (r) => r.full),
    coveredMean: mean(aff.map((r) => r.blind.covered)),
    allCoveredShare: aff.filter((r) => r.blind.covered === 1).length / aff.length,
    toAllOverFull: sum(aff, (r) => r.blind.toAll) / sum(aff, (r) => r.full),
    extraReadsMean: mean(aff.map((r) => r.blind.extraReads)),
  },
  // whole-session view: all file reads, small ones untouched
  allReadsTokenRatioFirstView: (sum(rows, (r) => r.full) - sum(aff, (r) => r.full) + sum(aff, (r) => r.task.tokens)) / sum(rows, (r) => r.full),
  allReadsTokenRatioToAll: (sum(rows, (r) => r.full) - sum(aff, (r) => r.full) + sum(aff, (r) => r.task.toAll)) / sum(rows, (r) => r.full),
  perRepo: Object.fromEntries(REPOS.map((repo) => {
    const a = aff.filter((r) => r.repo === repo), all = rows.filter((r) => r.repo === repo);
    return [repo, { reads: all.length, affected: a.length, viewOverFull: a.length ? sum(a, (r) => r.task.tokens) / sum(a, (r) => r.full) : null, toAllOverFull: a.length ? sum(a, (r) => r.task.toAll) / sum(a, (r) => r.full) : null, coveredMean: a.length ? mean(a.map((r) => r.task.covered)) : null }];
  })),
};
writeFileSync(join(HERE, 'results', `readguard-${THRESHOLD}.json`), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
