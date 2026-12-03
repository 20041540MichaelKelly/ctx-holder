#!/usr/bin/env -S node --no-warnings
// Summarise packing results, simulate the context ledger, and measure intrinsic compression.
// Writes bench/results/summary.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeBlob } from '../src/frugal/pipeline.mjs';
import { unitize, renderFile, pruneLines, KEEP_LINES } from '../src/frugal/pack.mjs';
import { estimateTokens, rawIdentifiers } from '../src/frugal/tokenize.mjs';
import { REPOS, BUDGETS, isSource, isTest } from './run.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'results');
const CORPUS = process.env.CORPUS || join(HERE, '..', 'corpus');
const METHODS = ['wholeBm25', 'wholeFused', 'frugal', 'frugalPrune'];
const mean = (xs) => { const v = xs.filter((x) => x != null); return v.reduce((a, b) => a + b, 0) / (v.length || 1); };
const median = (xs) => { const v = xs.filter((x) => x != null).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };

const pack = Object.fromEntries(REPOS.map((r) => [r, JSON.parse(readFileSync(join(OUT, `pack-${r}.json`), 'utf8'))]));
const all = REPOS.flatMap((r) => pack[r]);

// 1. recall at budget
const byBudget = {};
for (const B of BUDGETS) {
  byBudget[B] = {};
  for (const m of METHODS) byBudget[B][m] = {
    fileRecall: mean(all.map((x) => x.b[B][m].fr)),
    evidenceRecall: mean(all.map((x) => x.b[B][m].er)),
    tokens: mean(all.map((x) => x.b[B][m].tok)),
    perRepo: Object.fromEntries(REPOS.map((r) => [r, { fr: mean(pack[r].map((x) => x.b[B][m].fr)), er: mean(pack[r].map((x) => x.b[B][m].er)) }])),
  };
}

// 2. tokens needed until every gold file is in context (median), and how often it is reachable
const need = {};
for (const k of ['wholeBm25', 'wholeFused', 'skelFused']) need[k] = {
  median: median(all.map((x) => x.need[k])),
  perRepo: Object.fromEntries(REPOS.map((r) => [r, median(pack[r].map((x) => x.need[k]))])),
};

// 3. context ledger, simulated exactly as src/frugal/index.mjs implements it, over sessions of
//    5 consecutive tasks: an identical file block becomes a one-line reference; otherwise the
//    skeleton is sent and only bodies already sent become references.
const REF_BLOCK = 15, REF_CHUNK = 12;
let total = 0, saved = 0, savedBlocks = 0;
const ledgerPerRepo = {};
for (const r of REPOS) {
  let t = 0, s = 0;
  const rows = pack[r];
  for (let i = 0; i < rows.length; i += 5) {
    const sent = new Set();
    for (const row of rows.slice(i, i + 5)) for (const p of row.picks || []) {
      const cost = p.skelCost + p.chunks.reduce((a, [, c]) => a + c, 0);
      const blockKey = `B${p.path}|${p.skel}|${p.chunks.map(([h]) => h).sort().join(',')}`;
      t += cost;
      if (sent.has(blockKey)) { const g = Math.max(0, cost - REF_BLOCK); s += g; savedBlocks += g; continue; }
      sent.add(blockKey);
      for (const [h, c] of p.chunks) { if (sent.has(h)) s += Math.max(0, c - REF_CHUNK); else sent.add(h); }
    }
  }
  ledgerPerRepo[r] = s / t; total += t; saved += s;
}
const ledger = { savedShare: saved / total, wholeBlockShare: savedBlocks / total, perRepo: ledgerPerRepo, sessionSize: 5, budget: 8000 };

// 4. intrinsic compression on each repo's latest snapshot
const intrinsic = {};
for (const r of REPOS) {
  const dir = join(CORPUS, r);
  const files = execFileSync('git', ['-C', dir, 'ls-tree', '-r', '--name-only', 'HEAD']).toString().split('\n').filter((p) => p && isSource(p) && !isTest(p));
  let full = 0, skel = 0, bodies = 0, ids = 0;
  const gains = { 0: { tok: 0, ids: 0 }, 3: { tok: 0, ids: 0 }, 5: { tok: 0, ids: 0 }, 8: { tok: 0, ids: 0 } };
  for (const p of files) {
    let text; try { text = execFileSync('git', ['-C', dir, 'show', `HEAD:${p}`], { maxBuffer: 1 << 28 }).toString(); } catch { continue; }
    if (text.length > 200_000) continue;
    const u = unitize(analyzeBlob(p, text).parsed);
    full += estimateTokens(text);
    skel += estimateTokens(renderFile(u, new Set()));
    for (const c of u.chunks) {
      bodies += estimateTokens(c.text);
      const idsAll = rawIdentifiers(c.text); ids += idsAll.size;
      for (const g of Object.keys(gains)) {
        const kept = pruneLines(c.lines, Number(g), KEEP_LINES).join('\n');
        gains[g].tok += estimateTokens(kept);
        const k = rawIdentifiers(kept); let n = 0; for (const id of idsAll) if (k.has(id)) n++;
        gains[g].ids += n;
      }
    }
  }
  intrinsic[r] = {
    files: files.length, fullTokens: full, skeletonTokens: skel, skeletonRatio: skel / full,
    prune: Object.fromEntries(Object.entries(gains).map(([g, v]) => [g, { tokenShare: v.tok / bodies, identifierShare: v.ids / ids }])),
  };
}

// 5. paired bootstrap 95% CIs for the main packing comparisons
function bootstrap(a, b, n = 2000) {
  let seed = 7;
  const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const d = a.map((x, i) => x - b[i]);
  const bs = [];
  for (let k = 0; k < n; k++) { let s = 0; for (let j = 0; j < d.length; j++) s += d[Math.floor(rnd() * d.length)]; bs.push(s / d.length); }
  bs.sort((x, y) => x - y);
  return { mean: mean(d), lo: bs[Math.floor(n * 0.025)], hi: bs[Math.floor(n * 0.975)] };
}
const cis = {};
for (const B of BUDGETS) {
  cis[B] = {};
  for (const k of ['fr', 'er']) {
    const v = (m) => all.map((x) => x.b[B][m][k] ?? 0);
    cis[B][k] = {
      frugalPruneVsWholeBm25: bootstrap(v('frugalPrune'), v('wholeBm25')),
      frugalVsWholeFused: bootstrap(v('frugal'), v('wholeFused')),
      pruneVsNoPrune: bootstrap(v('frugalPrune'), v('frugal')),
    };
  }
}

const summary = { queries: all.length, byBudget, need, ledger, intrinsic, bootstrap: cis };
writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));

console.log(`queries: ${all.length}`);
for (const B of BUDGETS) console.log(String(B).padStart(6), METHODS.map((m) => `${m} fr ${byBudget[B][m].fileRecall.toFixed(3)} er ${byBudget[B][m].evidenceRecall.toFixed(3)}`).join(' | '));
console.log('need (median tokens):', JSON.stringify(need));
console.log('ledger:', JSON.stringify(ledger));
for (const r of REPOS) console.log(r.padEnd(9), 'skeleton ratio', intrinsic[r].skeletonRatio.toFixed(3), 'prune', JSON.stringify(intrinsic[r].prune));
for (const B of BUDGETS) for (const k of ['fr', 'er']) console.log('CI', B, k, Object.entries(cis[B][k]).map(([n, c]) => `${n} ${c.mean.toFixed(3)} [${c.lo.toFixed(3)}, ${c.hi.toFixed(3)}]`).join(' | '));
