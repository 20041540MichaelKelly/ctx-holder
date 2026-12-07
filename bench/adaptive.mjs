#!/usr/bin/env -S node --no-warnings
// Two experiments on the 900 benchmark commits, with the published leave-one-repo-out weights:
//  1. Adaptive budget (ranked-list truncation): pack under a 16k cap but stop when the best
//     remaining piece is worth less than `minDensity` (relevance per token), instead of always
//     filling a fixed budget. Compared with fixed budgets 1k..16k on evidence recall vs tokens.
//  2. Pseudo-relevance feedback (RM3-style, Anserini defaults): ranking quality and packing.
// Usage: node bench/adaptive.mjs [repo ...]   then   node bench/adaptive-report.mjs
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walk, REPOS, BUDGETS } from './run.mjs';
import { KEEP_LINES } from '../src/frugal/pack.mjs';
import { rawIdentifiers, codeTerms } from '../src/frugal/tokenize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'results');
const W = JSON.parse(readFileSync(join(OUT, 'weights-loro.json'), 'utf8'));
const PRUNE = { minGain: 5, keepRe: KEEP_LINES };
export const DENSITIES = [0, 2e-5, 5e-5, 7e-5, 1e-4, 1.2e-4, 1.4e-4, 1.6e-4, 1.8e-4, 2e-4, 2.2e-4, 2.5e-4, 3e-4, 4e-4, 5e-4, 7e-4, 1e-3];
export const CAPS = [4000, 8000, 16000];
const CAP = 16000;

function run(repo) {
  const rows = [];
  const t0 = Date.now();
  walk(repo, ({ c, idx, gold, query, ev }) => {
    const w = W[repo];
    const evTotal = [...ev.values()].reduce((a, s) => a + s.size, 0);
    const score = (res) => {
      const present = new Set(res.files);
      const byPath = new Map(res.blocks.map((b) => [b.path, b.text]));
      let hit = 0;
      for (const [g, ids] of ev) { const t = byPath.get(g); if (!t) continue; const have = rawIdentifiers(t); for (const id of ids) if (have.has(id)) hit++; }
      return { fr: gold.filter((g) => present.has(g)).length / gold.length, er: evTotal ? hit / evTotal : null, tok: res.tokens };
    };
    const rankStats = (rk) => {
      const r = rk.map(([p]) => p); const first = r.findIndex((p) => gold.includes(p));
      return { r5: gold.filter((g) => r.slice(0, 5).includes(g)).length / gold.length, r10: gold.filter((g) => r.slice(0, 10).includes(g)).length / gold.length, mrr: first >= 0 ? 1 / (first + 1) : 0 };
    };
    const fused = idx.rank(query, w);
    const row = { hash: c.hash, ev: evTotal, base: rankStats(fused), fixed: {}, adaptive: {} };
    for (const B of BUDGETS) row.fixed[B] = score(idx.pack(query, fused, B, { prune: PRUNE }));
    for (const d of DENSITIES) row.adaptive[d] = score(idx.pack(query, fused, CAP, { prune: PRUNE, minDensity: d }));
    row.capped = {};
    for (const cap of CAPS.filter((x) => x !== CAP)) for (const d of DENSITIES) if (d) row.capped[`${cap}:${d}`] = score(idx.pack(query, fused, cap, { prune: PRUNE, minDensity: d }));
    // score-distribution features of the ranking (for analysis: query performance prediction)
    const top = fused.slice(0, 10).map(([, s]) => s);
    const mu = top.reduce((a, b) => a + b, 0) / (top.length || 1);
    row.nqc = top.length ? Math.sqrt(top.reduce((a, b) => a + (b - mu) ** 2, 0) / top.length) / (mu || 1) : 0;
    // pseudo-relevance feedback
    const expanded = idx.expandQuery(query, w);
    const prf = idx.rankWeighted(query, expanded, w);
    row.prf = rankStats(prf);
    // a conservative variant (few feedback files, few terms, original query dominant)
    row.prfLight = rankStats(idx.rankWeighted(query, idx.expandQuery(query, w, { fbDocs: 3, fbTerms: 5, origWeight: 0.8 }), w));
    row.prfPack = score(idx.pack(query, prf, 4000, { prune: PRUNE }));
    row.prfPackExpTerms = score(idx.pack(query, prf, 4000, { prune: PRUNE, terms: [...codeTerms(query), ...expanded.slice(codeTerms(query).length).map(([t]) => t)] }));
    rows.push(row);
  });
  writeFileSync(join(OUT, `adaptive-${repo}.json`), JSON.stringify(rows));
  console.log(`${repo}: ${rows.length} queries, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

// Run only when executed directly (adaptive-report.mjs imports the constants above).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  for (const r of args.length ? args : REPOS) run(r);
}
