#!/usr/bin/env -S node --no-warnings
// Ranking evaluation + leave-one-repo-out (LORO) weight tuning over stored signals.
// Writes bench/results/ranking.json and bench/results/weights-loro.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'results');
const REPOS = ['express', 'flask', 'cobra', 'hono', 'requests', 'gin'];
const data = Object.fromEntries(REPOS.map((r) => [r, JSON.parse(readFileSync(join(OUT, `signals-${r}.json`), 'utf8'))]));

const GRID = { hist: [0, 0.25, 0.5, 1], co: [0, 0.1, 0.25, 0.5, 1], graph: [0, 0.1, 0.25, 0.5, 1], prior: [0, 0.05, 0.1, 0.2, 0.4] };

function scoreQuery(q, w, base = 'text') {
  const s = new Map();
  const add = (m, k) => { if (!k) return; for (const [p, v] of Object.entries(m)) s.set(p, (s.get(p) || 0) + k * v); };
  add(q.sig[base], 1);
  if (base === 'text') {
    add(q.sig.hist, w.hist);
    const pr = q.prop[String(w.hist)];
    add(pr.co, w.co); add(pr.graph, w.graph);
    add(q.sig.prior, w.prior);
  }
  return [...s].sort((a, b) => b[1] - a[1]).map(([p]) => p);
}

function metrics(ranked, gold) {
  const g = new Set(gold);
  const rec = (k) => ranked.slice(0, k).filter((p) => g.has(p)).length / gold.length;
  const first = ranked.findIndex((p) => g.has(p));
  return { r1: rec(1), r3: rec(3), r5: rec(5), r10: rec(10), mrr: first < 0 ? 0 : 1 / (first + 1), all10: rec(10) === 1 ? 1 : 0 };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);

function evalSet(queries, rankFn) {
  const ms = queries.map((q) => metrics(rankFn(q), q.gold));
  const out = {};
  for (const k of Object.keys(ms[0])) out[k] = mean(ms.map((m) => m[k]));
  out.per = ms;
  return out;
}

function* gridIter(fixed = {}) {
  for (const hist of fixed.hist !== undefined ? [fixed.hist] : GRID.hist)
    for (const co of fixed.co !== undefined ? [fixed.co] : GRID.co)
      for (const graph of fixed.graph !== undefined ? [fixed.graph] : GRID.graph)
        for (const prior of fixed.prior !== undefined ? [fixed.prior] : GRID.prior) yield { hist, co, graph, prior };
}

/** Best weights on the training repos by mean recall@5 (ties: higher MRR). */
function tune(trainRepos, fixed = {}) {
  let best = null;
  const qs = trainRepos.flatMap((r) => data[r]);
  for (const w of gridIter(fixed)) {
    const ms = qs.map((q) => metrics(scoreQuery(q, w), q.gold));
    const r5 = mean(ms.map((m) => m.r5)), mrr = mean(ms.map((m) => m.mrr));
    if (!best || r5 > best.r5 + 1e-9 || (Math.abs(r5 - best.r5) < 1e-9 && mrr > best.mrr)) best = { w, r5, mrr };
  }
  return best.w;
}

// Variants: each tuned LORO with the listed components forced off.
const VARIANTS = [
  ['Recency prior only', { base: 'prior' }],
  ['BM25 (plain tokens, SWE-bench style)', { base: 'bm25' }],
  ['BM25 + identifier splitting', { base: 'split' }],
  ['BM25F (path, definitions, text)', { base: 'text', fixed: { hist: 0, co: 0, graph: 0, prior: 0 } }],
  ['BM25F + similar past commits', { base: 'text', fixed: { co: 0, graph: 0, prior: 0 } }],
  ['BM25F + co-change', { base: 'text', fixed: { hist: 0, graph: 0, prior: 0 } }],
  ['BM25F + import graph', { base: 'text', fixed: { hist: 0, co: 0, prior: 0 } }],
  ['BM25F + modification prior', { base: 'text', fixed: { hist: 0, co: 0, graph: 0 } }],
  ['Full fusion', { base: 'text', fixed: {} }],
  ['Full minus similar commits', { base: 'text', fixed: { hist: 0 } }],
  ['Full minus co-change', { base: 'text', fixed: { co: 0 } }],
  ['Full minus import graph', { base: 'text', fixed: { graph: 0 } }],
  ['Full minus prior', { base: 'text', fixed: { prior: 0 } }],
];

const results = {};
const loroWeights = {};
for (const [name, v] of VARIANTS) {
  const perRepo = {};
  const all = [];
  for (const r of REPOS) {
    let rankFn;
    if (v.base !== 'text') rankFn = (q) => Object.entries(q.sig[v.base]).sort((a, b) => b[1] - a[1]).map(([p]) => p);
    else {
      const w = tune(REPOS.filter((x) => x !== r), v.fixed);
      if (name === 'Full fusion') loroWeights[r] = w;
      rankFn = (q) => scoreQuery(q, w);
    }
    const e = evalSet(data[r], rankFn);
    perRepo[r] = Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'per'));
    all.push(...e.per);
  }
  const overall = {};
  for (const k of Object.keys(all[0])) overall[k] = mean(all.map((m) => m[k]));
  results[name] = { overall, perRepo, per: all };
  console.log(name.padEnd(40), ['r1', 'r3', 'r5', 'r10', 'mrr', 'all10'].map((k) => `${k} ${overall[k].toFixed(3)}`).join('  '));
}

// Paired bootstrap: Full fusion vs BM25 plain on recall@5 and MRR.
function bootstrap(a, b, key, n = 2000) {
  let seed = 12345; // mulberry32: exact 32-bit arithmetic (a plain LCG overflows double precision)
  const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const diffs = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < a.length; j++) { const k = Math.floor(rnd() * a.length); s += a[k][key] - b[k][key]; }
    diffs.push(s / a.length);
  }
  diffs.sort((x, y) => x - y);
  return { mean: mean(a.map((x, i) => x[key] - b[i][key])), lo: diffs[Math.floor(n * 0.025)], hi: diffs[Math.floor(n * 0.975)] };
}
const full = results['Full fusion'].per, plain = results['BM25 (plain tokens, SWE-bench style)'].per;
const ci = { r5: bootstrap(full, plain, 'r5'), mrr: bootstrap(full, plain, 'mrr'), r1: bootstrap(full, plain, 'r1') };
console.log('Full vs BM25 plain, paired bootstrap 95% CI:', JSON.stringify(ci));

const globalW = tune(REPOS);
console.log('LORO weights:', JSON.stringify(loroWeights));
console.log('Global weights (all repos, shipped default):', JSON.stringify(globalW));
writeFileSync(join(OUT, 'weights-loro.json'), JSON.stringify(loroWeights, null, 2));
writeFileSync(join(OUT, 'ranking.json'), JSON.stringify({
  variants: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { overall: v.overall, perRepo: v.perRepo }])),
  bootstrap: ci, loroWeights, globalWeights: globalW,
  queries: Object.fromEntries(REPOS.map((r) => [r, data[r].length])),
  meanFiles: Object.fromEntries(REPOS.map((r) => [r, mean(data[r].map((q) => q.files))])),
  meanGold: Object.fromEntries(REPOS.map((r) => [r, mean(data[r].map((q) => q.gold.length))])),
}, null, 2));
