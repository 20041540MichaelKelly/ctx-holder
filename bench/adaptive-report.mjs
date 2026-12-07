#!/usr/bin/env -S node --no-warnings
// Report for bench/adaptive.mjs. Every stopping threshold is chosen on five repos and scored on
// the sixth (leave-one-repo-out), against the fixed 4,000-token budget that context_for uses today.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPOS, BUDGETS } from './run.mjs';
import { DENSITIES, CAPS } from './adaptive.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), 'results');
const rowsBy = Object.fromEntries(REPOS.filter((r) => existsSync(join(OUT, `adaptive-${r}.json`))).map((r) => [r, JSON.parse(readFileSync(join(OUT, `adaptive-${r}.json`), 'utf8'))]));
const all = Object.values(rowsBy).flat();
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const ev = (rs) => rs.filter((r) => r.ev > 0);
const get = (r, cfg) => (cfg.fixed ? r.fixed[cfg.fixed] : cfg.cap === 16000 ? r.adaptive[cfg.d] : r.capped[`${cfg.cap}:${cfg.d}`]);
const er = (rs, cfg) => mean(ev(rs).map((r) => get(r, cfg).er));
const fr = (rs, cfg) => mean(rs.map((r) => get(r, cfg).fr));
const tok = (rs, cfg) => mean(rs.map((r) => get(r, cfg).tok));
const FIXED = { fixed: 4000 };
const CFGS = CAPS.flatMap((cap) => DENSITIES.filter((d) => d || cap === 16000).map((d) => ({ cap, d })));

let seed = 11;
const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const ci = (d, B = 4000) => { const o = []; for (let b = 0; b < B; b++) { let s = 0; for (let i = 0; i < d.length; i++) s += d[Math.floor(rnd() * d.length)]; o.push(s / d.length); } o.sort((a, b) => a - b); return [o[Math.floor(B * 0.025)], o[Math.floor(B * 0.975)]]; };
const r4 = (x) => +x.toFixed(4);

// Two held-out protocols, each per held-out repo with the threshold picked on the other five:
//  same-tokens: the threshold (any cap) whose training mean tokens are <= fixed-4k's, with the best recall
//  same-recall: the threshold whose training evidence recall is >= fixed-4k's, with the fewest tokens
function heldOut(pick) {
  const chosen = {}, pairs = [];
  for (const repo of Object.keys(rowsBy)) {
    const train = Object.entries(rowsBy).filter(([r]) => r !== repo).flatMap(([, v]) => v);
    const cfg = pick(train);
    chosen[repo] = `${cfg.cap}:${cfg.d}`;
    for (const r of rowsBy[repo]) pairs.push({ r, cfg });
  }
  const e = pairs.filter(({ r }) => r.ev > 0);
  const dEr = e.map(({ r, cfg }) => get(r, cfg).er - r.fixed[4000].er);
  const dFr = pairs.map(({ r, cfg }) => get(r, cfg).fr - r.fixed[4000].fr);
  const dTok = pairs.map(({ r, cfg }) => get(r, cfg).tok - r.fixed[4000].tok);
  const toks = pairs.map(({ r, cfg }) => get(r, cfg).tok).sort((a, b) => a - b);
  return {
    chosen,
    adaptive: { er: r4(mean(e.map(({ r, cfg }) => get(r, cfg).er))), fr: r4(mean(pairs.map(({ r, cfg }) => get(r, cfg).fr))), tok: Math.round(mean(toks)), p10: toks[Math.floor(toks.length * 0.1)], median: toks[Math.floor(toks.length / 2)], p90: toks[Math.floor(toks.length * 0.9)] },
    fixed4000: { er: r4(mean(e.map(({ r }) => r.fixed[4000].er))), fr: r4(mean(pairs.map(({ r }) => r.fixed[4000].fr))), tok: Math.round(mean(pairs.map(({ r }) => r.fixed[4000].tok))) },
    erDiff: { mean: r4(mean(dEr)), ci95: ci(dEr).map(r4) },
    frDiff: { mean: r4(mean(dFr)), ci95: ci(dFr).map(r4) },
    tokDiff: { mean: Math.round(mean(dTok)), ci95: ci(dTok).map(Math.round), pct: +(100 * mean(dTok) / mean(pairs.map(({ r }) => r.fixed[4000].tok))).toFixed(1) },
  };
}
const sameTokens = heldOut((train) => {
  const t = tok(train, FIXED);
  return CFGS.filter((c) => tok(train, c) <= t).reduce((b, c) => (er(train, c) > er(train, b) ? c : b));
});
const sameRecall = heldOut((train) => {
  const e = er(train, FIXED);
  return CFGS.filter((c) => er(train, c) >= e).reduce((b, c) => (tok(train, c) < tok(train, b) ? c : b));
});

// Interpolated fixed-budget curve: evidence recall a fixed budget would reach at a given mean spend
const fixedPts = BUDGETS.map((B) => [tok(all, { fixed: B }), er(all, { fixed: B })]);
const fixedAt = (t) => { for (let i = 1; i < fixedPts.length; i++) if (t <= fixedPts[i][0]) { const [t0, e0] = fixedPts[i - 1], [t1, e1] = fixedPts[i]; return e0 + ((t - t0) / (t1 - t0)) * (e1 - e0); } return null; };
const curve = (cap) => DENSITIES.filter((d) => d || cap === 16000).map((d) => { const c = { cap, d }; const t = tok(all, c), e = er(all, c); return { d, tok: Math.round(t), er: r4(e), fr: r4(fr(all, c)), fixedAtSameTokens: fixedAt(t) == null ? null : r4(fixedAt(t)) }; });

// Query performance prediction: does the score spread of the ranking (NQC) say which queries are hard?
const rank = (a) => { const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]); const r = Array(a.length); idx.forEach(([, i], k) => (r[i] = k)); return r; };
const spearman = (a, b) => { const ra = rank(a), rb = rank(b); const ma = mean(ra), mb = mean(rb); let n = 0, da = 0, db = 0; for (let i = 0; i < a.length; i++) { n += (ra[i] - ma) * (rb[i] - mb); da += (ra[i] - ma) ** 2; db += (rb[i] - mb) ** 2; } return n / Math.sqrt(da * db); };
const e4 = ev(all);

const prfOf = (key) => {
  const d5 = all.map((r) => r[key].r5 - r.base.r5), dm = all.map((r) => r[key].mrr - r.base.mrr);
  return { r5: r4(mean(all.map((r) => r[key].r5))), mrr: r4(mean(all.map((r) => r[key].mrr))), r5Diff: { mean: r4(mean(d5)), ci95: ci(d5).map(r4) }, mrrDiff: { mean: r4(mean(dm)), ci95: ci(dm).map(r4) }, reposWorse: Object.values(rowsBy).filter((v) => mean(v.map((r) => r[key].r5)) < mean(v.map((r) => r.base.r5))).length };
};
const summary = {
  queries: all.length,
  fixed: Object.fromEntries(BUDGETS.map((B) => [B, { tok: Math.round(tok(all, { fixed: B })), er: r4(er(all, { fixed: B })), fr: r4(fr(all, { fixed: B })) }])),
  curves: Object.fromEntries(CAPS.map((c) => [c, curve(c)])),
  heldOut: { sameTokens, sameRecall },
  nqc: { spearmanWithEvidenceRecallAt4k: r4(spearman(e4.map((r) => r.nqc), e4.map((r) => r.fixed[4000].er))) },
  prf: { base: { r5: r4(mean(all.map((r) => r.base.r5))), mrr: r4(mean(all.map((r) => r.base.mrr))) }, rm3Default: prfOf('prf'), rm3Light: prfOf('prfLight'), pack4000EvidenceRecall: { base: r4(er(all, FIXED)), rm3Default: r4(mean(e4.map((r) => r.prfPack.er))) } },
};
writeFileSync(join(OUT, 'adaptive.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify({ heldOut: summary.heldOut, nqc: summary.nqc, prf: summary.prf }, null, 1));
for (const c of CAPS) console.log(`cap ${c}: ` + summary.curves[c].map((p) => `${p.d}→${p.tok}t ${p.er}${p.fixedAtSameTokens != null ? ` (fixed ${p.fixedAtSameTokens})` : ''}`).join(' | '));
