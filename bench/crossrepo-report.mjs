#!/usr/bin/env -S node --no-warnings
// Re-score saved cross-repo runs at any gate threshold, with no re-ranking.
//   node bench/crossrepo-report.mjs [tau=1]     (reads results/crossrepo-rows*.json)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const tau = Number(process.argv[2] || 1);
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const gated = (sc, t) => sc.nested[sc.ratios.filter(([, x]) => x > t).length];
function boot(d, B = 2000) {
  let seed = 11; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [];
  for (let b = 0; b < B; b++) { let s = 0; for (let i = 0; i < d.length; i++) s += d[Math.floor(rnd() * d.length)]; out.push(s / d.length); }
  out.sort((a, b) => a - b);
  return [+out[Math.floor(0.025 * B)].toFixed(4), +out[Math.floor(0.975 * B)].toFixed(4)];
}
const report = { tau };
for (const [label, file] of [['oneOtherRepo', 'crossrepo-rows-1.json'], ['fiveOtherRepos', 'crossrepo-rows.json']]) {
  const p = join(HERE, 'results', file);
  if (!existsSync(p)) continue;
  const rows = JSON.parse(readFileSync(p, 'utf8'));
  const r = { queries: rows.length };
  for (const k of ['r5', 'packRecall']) {
    const d = rows.map((x) => gated(x.A, tau)[k] - x.single[k]);
    r[`A_${k}`] = { single: +mean(rows.map((x) => x.single[k])).toFixed(4), gated: +mean(rows.map((x) => gated(x.A, tau)[k])).toFixed(4), diff: +mean(d).toFixed(4), ci: boot(d) };
    r[`B_${k}`] = { singleRepoSearch: 0, gated: +mean(rows.map((x) => gated(x.B, tau)[k])).toFixed(4), ungated: +mean(rows.map((x) => x.B.ungated[k])).toFixed(4) };
  }
  r.A_otherTokens = +mean(rows.map((x) => gated(x.A, tau).otherTokens)).toFixed(4);
  r.A_reposJoinedPerQuery = +mean(rows.map((x) => x.A.ratios.filter(([, v]) => v > tau).length)).toFixed(3);
  r.B_targetSelected = +mean(rows.map((x) => (x.B.ratios.some(([p, v]) => p === x.B.target && v > tau) ? 1 : 0))).toFixed(4);
  report[label] = r;
}
writeFileSync(join(HERE, 'results', `crossrepo-tau${tau}.json`), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
