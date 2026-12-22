#!/usr/bin/env -S node --no-warnings
// Prompt pointers: when a request names no file, the prompt hook tells Claude which files to open
// first (a few paths and symbol names, no code). How often is a file the change needed among them,
// and how many tokens does it cost? Same commits as run.mjs, each repo's weights tuned on the
// other five. "vague" strips every code name from the message (see vague.mjs): the wording a
// pointer is for, since a request that names its file needs none.
//   CORPUS=../corpus node bench/pointers.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walk, REPOS } from './run.mjs';
import { stripCode } from './vague.mjs';
import { pointers } from '../src/pointers.mjs';
import { estimateTokens } from '../src/frugal/tokenize.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), 'results');
const W = JSON.parse(readFileSync(join(OUT, 'weights-loro.json'), 'utf8'));
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const rows = [];
for (const repo of REPOS) {
  walk(repo, ({ idx, gold, query }) => {
    const names = new Set();
    for (const [p, b] of idx.blobs) { names.add(basename(p, extname(p)).toLowerCase()); for (const d of b.parsed?.defs || []) names.add(String(d.name).toLowerCase()); }
    const row = { repo, nFiles: idx.blobs.size };
    for (const [k, q] of [['full', query], ['vague', stripCode(query, names)]]) {
      const r = pointers(idx, q, { weights: W[repo] });
      row[k] = r ? { given: true, n: r.files.length, any: r.files.some((f) => gold.includes(f)), first: gold.includes(r.files[0]), recall: gold.filter((g) => r.files.includes(g)).length / gold.length, tokens: estimateTokens(r.text) } : { given: false };
    }
    rows.push(row);
  });
  console.error(repo, rows.length);
}
const sum = (k, rs) => { const g = rs.filter((r) => r[k].given); return { given: +(g.length / rs.length).toFixed(3), anyNeeded: +mean(g.map((r) => +r[k].any)).toFixed(3), firstNeeded: +mean(g.map((r) => +r[k].first)).toFixed(3), recall: +mean(g.map((r) => r[k].recall)).toFixed(3), files: +mean(g.map((r) => r[k].n)).toFixed(1), tokens: Math.round(mean(g.map((r) => r[k].tokens))) }; };
const out = { queries: rows.length, full: sum('full', rows), vague: sum('vague', rows), perRepo: Object.fromEntries(REPOS.map((r) => { const rs = rows.filter((x) => x.repo === r); return [r, { full: sum('full', rs), vague: sum('vague', rs) }]; })) };
writeFileSync(join(OUT, 'pointers.json'), JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify(out, null, 1));
