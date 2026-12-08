#!/usr/bin/env -S node --no-warnings
// Function-level ranking: does letting a body's own match count (chunkMix) and looking past the
// top 30 files (topK) put more of the edited code into a fixed budget? Leave-one-repo-out.
//   node bench/chunks.mjs [repo ...]   then   node bench/chunks.mjs --report
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walk, REPOS } from './run.mjs';
import { KEEP_LINES } from '../src/frugal/pack.mjs';
import { rawIdentifiers } from '../src/frugal/tokenize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'results');
const W = JSON.parse(readFileSync(join(OUT, 'weights-loro.json'), 'utf8'));
const PRUNE = { minGain: 5, keepRe: KEEP_LINES };
const CFGS = [[0, 30], [0.25, 30], [0.5, 30], [0.75, 30], [0, 60], [0.25, 60], [0.5, 60]];
const BUDGETS = [2000, 4000, 8000];
const key = ([m, k]) => `${m}/${k}`;

function run(repo) {
  const rows = [];
  walk(repo, ({ c, idx, gold, query, ev }) => {
    const rk = idx.rank(query, W[repo]);
    const evTotal = [...ev.values()].reduce((a, s) => a + s.size, 0);
    if (!evTotal) return;
    const row = { hash: c.hash };
    for (const cfg of CFGS) for (const B of BUDGETS) {
      const res = idx.pack(query, rk, B, { prune: PRUNE, chunkMix: cfg[0], topK: cfg[1] });
      let hit = 0;
      for (const [g, ids] of ev) { const b = res.blocks.find((x) => x.path === g); if (!b) continue; const have = rawIdentifiers(b.text); for (const id of ids) if (have.has(id)) hit++; }
      row[`${key(cfg)}@${B}`] = { er: hit / evTotal, fr: gold.filter((x) => res.files.includes(x)).length / gold.length, tok: res.tokens };
    }
    rows.push(row);
  });
  writeFileSync(join(OUT, `chunks-${repo}.json`), JSON.stringify(rows));
  console.log(`${repo}: ${rows.length}`);
}

function report() {
  const by = Object.fromEntries(REPOS.filter((r) => existsSync(join(OUT, `chunks-${r}.json`))).map((r) => [r, JSON.parse(readFileSync(join(OUT, `chunks-${r}.json`), 'utf8'))]));
  const all = Object.values(by).flat();
  const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  let seed = 9; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const boot = (d, B = 4000) => { const o = []; for (let b = 0; b < B; b++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; o.push(t / d.length); } o.sort((x, y) => x - y); return [+o[Math.floor(B * 0.025)].toFixed(4), +o[Math.floor(B * 0.975)].toFixed(4)]; };
  const table = Object.fromEntries(CFGS.map((cfg) => [key(cfg), Object.fromEntries(BUDGETS.map((B) => [B, +mean(all.map((r) => r[`${key(cfg)}@${B}`].er)).toFixed(4)]))]));
  const held = {};
  for (const B of BUDGETS) {
    const diffs = [], chosen = {};
    for (const repo of Object.keys(by)) {
      const train = Object.entries(by).filter(([r]) => r !== repo).flatMap(([, v]) => v);
      const best = CFGS.reduce((b, cfg) => (mean(train.map((r) => r[`${key(cfg)}@${B}`].er)) > mean(train.map((r) => r[`${key(b)}@${B}`].er)) ? cfg : b), CFGS[0]);
      chosen[repo] = key(best);
      for (const r of by[repo]) diffs.push(r[`${key(best)}@${B}`].er - r[`0/30@${B}`].er);
    }
    held[B] = { chosen, erDiff: +mean(diffs).toFixed(4), ci95: boot(diffs) };
  }
  const s = { queries: all.length, evidenceRecall: table, heldOutVsCurrent: held };
  writeFileSync(join(OUT, 'chunks.json'), JSON.stringify(s, null, 1) + '\n');
  console.log(JSON.stringify(s, null, 1));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  if (args.includes('--report')) report(); else for (const r of args.length ? args : REPOS) run(r);
}
