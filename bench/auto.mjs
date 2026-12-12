#!/usr/bin/env -S node --no-warnings
// Automatic first-prompt context: should the prompt hook add packed code by itself, and when?
// For each benchmark commit: a small pack (cap 1,500 tokens, the stopping rule) plus features of
// the ranking known before packing. A token of injected code helps only if it is code the agent
// needs anyway (the files the commit changed), so we report precision: the share of injected
// tokens that come from those files. The gate is chosen leave-one-repo-out.
//   node bench/auto.mjs [repo ...]   then   node bench/auto.mjs --report
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walk, REPOS } from './run.mjs';
import { KEEP_LINES } from '../src/frugal/pack.mjs';
import { rawIdentifiers, estimateTokens, codeTerms } from '../src/frugal/tokenize.mjs';
import { STOP_DENSITY } from '../src/frugal/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'results');
const W = JSON.parse(readFileSync(join(OUT, 'weights-loro.json'), 'utf8'));
const PRUNE = { minGain: 5, keepRe: KEEP_LINES };
export const CAP = 1500;

function run(repo) {
  const rows = [];
  walk(repo, ({ c, idx, gold, query, ev }) => {
    const ranking = idx.rank(query, W[repo]);
    const res = idx.pack(query, ranking, CAP, { prune: PRUNE, minDensity: STOP_DENSITY });
    const g = new Set(gold);
    const tok = res.blocks.map((b) => ({ path: b.path, t: estimateTokens(b.text) }));
    const total = tok.reduce((s, b) => s + b.t, 0) || 1;
    const goldTok = tok.filter((b) => g.has(b.path)).reduce((s, b) => s + b.t, 0);
    const evTotal = [...ev.values()].reduce((a, s) => a + s.size, 0);
    let hit = 0;
    for (const [p, ids] of ev) { const b = res.blocks.find((x) => x.path === p); if (!b) continue; const have = rawIdentifiers(b.text); for (const id of ids) if (have.has(id)) hit++; }
    // planning map: signatures only, same cap and stopping rule
    const map = idx.pack(query, ranking, CAP, { prune: PRUNE, minDensity: STOP_DENSITY, alpha: 1 });
    const s = ranking.slice(0, 3).map(([, v]) => v);
    rows.push({
      hash: c.hash, terms: codeTerms(query).length, tokens: res.tokens,
      precision: goldTok / total, anyGold: goldTok > 0, er: evTotal ? hit / evTotal : null, fr: gold.filter((x) => res.files.includes(x)).length / gold.length,
      top1Gold: g.has(ranking[0]?.[0]),
      map: { tokens: map.tokens, files: map.files.length, fr: gold.filter((x) => map.files.includes(x)).length / gold.length, filePrecision: map.files.length ? map.files.filter((x) => g.has(x)).length / map.files.length : 0 }, ratio12: s[1] ? s[0] / s[1] : 9, ratio13: s[2] ? s[0] / s[2] : 9, s1: s[0] || 0,
    });
  });
  writeFileSync(join(OUT, `auto-${repo}.json`), JSON.stringify(rows));
  console.log(`${repo}: ${rows.length}`);
}

function report() {
  const by = Object.fromEntries(REPOS.filter((r) => existsSync(join(OUT, `auto-${r}.json`))).map((r) => [r, JSON.parse(readFileSync(join(OUT, `auto-${r}.json`), 'utf8'))]));
  const all = Object.values(by).flat();
  const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const TH = [1, 1.05, 1.1, 1.15, 1.2, 1.3, 1.4, 1.5, 1.75, 2, 2.5, 3];
  const stats = (rs, th) => { const inj = rs.filter((r) => r.ratio12 >= th); return { rate: inj.length / (rs.length || 1), precision: mean(inj.map((r) => r.precision)), tokens: mean(inj.map((r) => r.tokens)), er: mean(inj.filter((r) => r.er != null).map((r) => r.er)), anyGold: mean(inj.map((r) => +r.anyGold)), n: inj.length }; };
  const TARGET = 0.5; // at least half of the injected tokens from files the change needs
  const held = [], chosen = {};
  for (const repo of Object.keys(by)) {
    const train = Object.entries(by).filter(([r]) => r !== repo).flatMap(([, v]) => v);
    const th = TH.find((t) => stats(train, t).precision >= TARGET) ?? TH.at(-1);
    chosen[repo] = th;
    held.push(...by[repo].map((r) => ({ ...r, inject: r.ratio12 >= th })));
  }
  const inj = held.filter((r) => r.inject), skip = held.filter((r) => !r.inject);
  const summary = {
    queries: all.length, cap: CAP, target: TARGET,
    ungated: stats(all, 0),
    curve: Object.fromEntries(TH.map((t) => [t, Object.fromEntries(Object.entries(stats(all, t)).map(([k, v]) => [k, +v.toFixed(3)]))])),
    loroThreshold: chosen,
    heldOut: {
      injectRate: +(inj.length / held.length).toFixed(3),
      precision: +mean(inj.map((r) => r.precision)).toFixed(3), tokens: Math.round(mean(inj.map((r) => r.tokens))),
      evidenceRecall: +mean(inj.filter((r) => r.er != null).map((r) => r.er)).toFixed(3), anyGold: +mean(inj.map((r) => +r.anyGold)).toFixed(3),
      skippedPrecision: +mean(skip.map((r) => r.precision)).toFixed(3),
    },
  };
  const withMap = all.filter((r) => r.map);
  summary.planMap = withMap.length ? {
    tokens: Math.round(mean(withMap.map((r) => r.map.tokens))), files: +mean(withMap.map((r) => r.map.files)).toFixed(1),
    fileRecall: +mean(withMap.map((r) => r.map.fr)).toFixed(3), anyGoldFile: +mean(withMap.map((r) => +(r.map.fr > 0))).toFixed(3),
    codePackFileRecall: +mean(withMap.map((r) => r.fr)).toFixed(3),
  } : null;
  writeFileSync(join(OUT, 'auto.json'), JSON.stringify(summary, null, 1) + '\n');
  console.log(JSON.stringify(summary, null, 1));
}

const args = process.argv.slice(2);
if (args.includes('--report')) report(); else for (const r of args.length ? args : REPOS) run(r);
