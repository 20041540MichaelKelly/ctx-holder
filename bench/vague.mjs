#!/usr/bin/env -S node --no-warnings
// How much do commit messages flatter the benchmark? Commit messages are written by whoever made
// the change and often name the code; a bug report usually describes a symptom. We rerun ranking
// and packing with every code name removed from the query: words that are a definition or file
// name in the repository, and anything shaped like code (snake_case, camelCase, dotted, quoted).
// This is a lower bound on realistic wording (real issues often quote names and stack traces).
//   node bench/vague.mjs [repo ...]   then   node bench/vague.mjs --report
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walk, REPOS } from './run.mjs';
import { KEEP_LINES } from '../src/frugal/pack.mjs';
import { rawIdentifiers, codeTerms } from '../src/frugal/tokenize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'results');
const W = JSON.parse(readFileSync(join(OUT, 'weights-loro.json'), 'utf8'));
const PRUNE = { minGain: 5, keepRe: KEEP_LINES };
const CODEY = /[_./\\:#()[\]{}<>=`]|[a-z][A-Z]|^[A-Z]{2,}$|\d/;

export function stripCode(message, names) {
  return message.replace(/`[^`]*`/g, ' ').split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z0-9_`]+|[^A-Za-z0-9_`]+$/g, ''))
    .filter((w) => w && !CODEY.test(w) && !names.has(w.toLowerCase()))
    .join(' ');
}

function run(repo) {
  const rows = [];
  walk(repo, ({ c, idx, gold, query, ev }) => {
    const names = new Set();
    for (const [p, b] of idx.blobs) {
      names.add(basename(p, extname(p)).toLowerCase());
      for (const d of b.parsed?.defs || []) names.add(String(d.name).toLowerCase());
    }
    const vague = stripCode(query, names);
    const evTotal = [...ev.values()].reduce((a, s) => a + s.size, 0);
    const measure = (q, prf = null) => {
      if (!codeTerms(q).length) return { r5: 0, mrr: 0, er: evTotal ? 0 : null, empty: true };
      const rk = prf ? idx.rankWeighted(q, idx.expandQuery(q, W[repo], prf), W[repo]) : idx.rank(q, W[repo]);
      const r = rk.map(([p]) => p), first = r.findIndex((p) => gold.includes(p));
      const res = idx.pack(q, rk, 4000, { prune: PRUNE });
      let hit = 0;
      for (const [g, ids] of ev) { const b = res.blocks.find((x) => x.path === g); if (!b) continue; const have = rawIdentifiers(b.text); for (const id of ids) if (have.has(id)) hit++; }
      return { r5: gold.filter((g) => r.slice(0, 5).includes(g)).length / gold.length, mrr: first >= 0 ? 1 / (first + 1) : 0, er: evTotal ? hit / evTotal : null, empty: false };
    };
    rows.push({ hash: c.hash, words: query.split(/\s+/).length, vagueWords: vague.split(/\s+/).filter(Boolean).length, full: measure(query), vague: measure(vague),
      // does pseudo-relevance feedback help when the wording names no code? (it hurt on commit messages, PAPER.md 5.9)
      vaguePrf: measure(vague, {}), vaguePrfLight: measure(vague, { fbDocs: 3, fbTerms: 5, origWeight: 0.8 }) });
  });
  writeFileSync(join(OUT, `vague-${repo}.json`), JSON.stringify(rows));
  console.log(`${repo}: ${rows.length}`);
}

let seed = 3; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const boot = (d, B = 4000) => { const o = []; for (let b = 0; b < B; b++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; o.push(t / d.length); } o.sort((x, y) => x - y); return [+o[Math.floor(B * 0.025)].toFixed(4), +o[Math.floor(B * 0.975)].toFixed(4)]; };
function report() {
  const by = Object.fromEntries(REPOS.filter((r) => existsSync(join(OUT, `vague-${r}.json`))).map((r) => [r, JSON.parse(readFileSync(join(OUT, `vague-${r}.json`), 'utf8'))]));
  const all = Object.values(by).flat();
  const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  const m = (rs, k, f) => +mean(rs.map((r) => r[k][f]).filter((x) => x != null)).toFixed(4);
  const s = {
    queries: all.length, emptyAfterStripping: +mean(all.map((r) => +r.vague.empty)).toFixed(3),
    words: { full: +mean(all.map((r) => r.words)).toFixed(1), vague: +mean(all.map((r) => r.vagueWords)).toFixed(1) },
    full: { r5: m(all, 'full', 'r5'), mrr: m(all, 'full', 'mrr'), er4000: m(all, 'full', 'er') },
    vague: { r5: m(all, 'vague', 'r5'), mrr: m(all, 'vague', 'mrr'), er4000: m(all, 'vague', 'er') },
    vaguePrf: { r5: m(all, 'vaguePrf', 'r5'), mrr: m(all, 'vaguePrf', 'mrr'), er4000: m(all, 'vaguePrf', 'er') },
    vaguePrfLight: { r5: m(all, 'vaguePrfLight', 'r5'), mrr: m(all, 'vaguePrfLight', 'mrr'), er4000: m(all, 'vaguePrfLight', 'er') },
    prfR5Diff: (() => { const d = all.filter((r) => !r.vague.empty).map((r) => r.vaguePrf.r5 - r.vague.r5); return { mean: +mean(d).toFixed(4), ci95: boot(d) }; })(),
    prfLightR5Diff: (() => { const d = all.filter((r) => !r.vague.empty).map((r) => r.vaguePrfLight.r5 - r.vague.r5); return { mean: +mean(d).toFixed(4), ci95: boot(d) }; })(),
    prfReposBetter: Object.values(by).filter((v) => mean(v.map((r) => r.vaguePrf.r5)) > mean(v.map((r) => r.vague.r5))).length,
    perRepoR5: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, [m(v, 'full', 'r5'), m(v, 'vague', 'r5')]])),
  };
  writeFileSync(join(OUT, 'vague.json'), JSON.stringify(s, null, 1) + '\n');
  console.log(JSON.stringify(s, null, 1));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  if (args.includes('--report')) report(); else for (const r of args.length ? args : REPOS) run(r);
}
