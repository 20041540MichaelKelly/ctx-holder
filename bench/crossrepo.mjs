#!/usr/bin/env -S node --no-warnings
// Cross-repo noise: does searching other repos too hurt finding the right code in this one?
// For each of the 900 test commits, the target repo is indexed at the parent commit as in the
// main benchmark. The other five repos are added as distractors (at their pinned revisions,
// with their full history), as if the session had also worked in all of them, which is the
// worst case: five unrelated codebases. Gold files are in the target repo only.
// Configurations, all with the weights ctx-holder ships (src/frugal/index.mjs):
//   single     target repo only (what 0.8 did)
//   ungated    target + 5 distractors in one index, all searched on every query
//   gated(tau) the same with repo selection (src/frugal/multi.mjs): another repo joins a query
//              only if its 3 best files outscore the main repo's by more than tau
// Scenario A ("noise"): the task is in the main repo; the other five are indexed too.
// Scenario B ("wrong repo"): the session is in an unrelated repo and the task is about the
//   target, which is one of the other indexed repos. Single-repo search cannot find it.
// For each query the rankings for every possible set of selected repos are computed once, so
// any tau is evaluated offline. tau is chosen leave-one-repo-out (on the other five repos'
// queries) to maximise the mean of A and B Recall@5, and reported on the held-out repo.
// Usage: node bench/crossrepo.mjs   (needs the corpus: npm run bench:fetch)
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walk, lsTree, catFile, isIndexed, REPOS } from './run.mjs';
import { readGitLog, History } from '../src/frugal/history.mjs';
import { analyzeBlob } from '../src/frugal/pipeline.mjs';
import { buildMultiIndex } from '../src/frugal/multi.mjs';
import { TUNED_WEIGHTS } from '../src/frugal/index.mjs';
import { KEEP_LINES } from '../src/frugal/pack.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORPUS = process.env.CORPUS || join(HERE, '..', 'corpus');
const REVS = JSON.parse(readFileSync(join(HERE, 'revs.json'), 'utf8'));
const WEIGHTS = [0, 0.5, 1];
const BUDGET = 4000;
const PRUNE = { minGain: 5, keepRe: KEEP_LINES };

function distractor(repo) {
  const dir = join(CORPUS, repo), rev = REVS[repo];
  const tree = lsTree(dir, rev).filter((f) => isIndexed(f.path) && f.size < 200_000);
  const texts = catFile(dir, [...new Set(tree.map((f) => f.sha))]);
  const blobs = new Map(tree.filter((f) => texts.has(f.sha)).map((f) => [f.path, analyzeBlob(f.path, texts.get(f.sha))]));
  const h = new History({ isSource: isIndexed });
  for (const c of readGitLog(dir, { rev })) h.add(c);
  const gm = lsTree(dir, rev).find((f) => f.path === 'go.mod');
  const goModule = gm ? (catFile(dir, [gm.sha]).get(gm.sha).match(/^module\s+(\S+)/m) || [])[1] || null : null;
  return { prefix: `../${repo}/`, blobs, history: h, goModule };
}

process.stderr.write('preparing distractors…\n');
const D = Object.fromEntries(REPOS.map((r) => [r, distractor(r)]));
for (const r of REPOS) D[r].graph = buildMultiIndex([{ ...D[r], prefix: '' }]).graph; // build each graph once

const metrics = (ranking, picks, blocks, gold) => {
  const rank = ranking.map(([p]) => p);
  const first = rank.findIndex((p) => gold.includes(p));
  const top10 = rank.slice(0, 10);
  const other = (p) => p.startsWith('../');
  const tok = (b) => Math.ceil(b.text.length / 4);
  return {
    r5: gold.filter((g) => rank.slice(0, 5).includes(g)).length / gold.length,
    r10: gold.filter((g) => top10.includes(g)).length / gold.length,
    mrr: first >= 0 ? 1 / (first + 1) : 0,
    otherTop10: top10.filter(other).length / Math.max(1, top10.length),
    packRecall: gold.filter((g) => picks.some((p) => p.path === g)).length / gold.length,
    otherTokens: blocks.filter((b) => other(b.path)).reduce((s, b) => s + tok(b), 0) / Math.max(1, blocks.reduce((s, b) => s + tok(b), 0)),
  };
};

const TAUS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 5];
// How many other repos are indexed: 5 = all (worst case), 1 = the usual case of one other repo.
const N_OTHER = Number(process.env.N_OTHER || 5);
const others = (repo, exclude = []) => {
  const list = []; for (let i = 1; list.length < N_OTHER && i < REPOS.length; i++) { const r = REPOS[(REPOS.indexOf(repo) + i) % REPOS.length]; if (!exclude.includes(r)) list.push(r); }
  return list;
};
const rows = [];
for (const repo of REPOS) {
  const t0 = Date.now();
  const mainForWrong = REPOS[(REPOS.indexOf(repo) + 1) % REPOS.length]; // in B the session's repo; with N_OTHER = 1 it is the only other repo
  walk(repo, ({ c, idx, gold, query }) => {
    const row = { repo, hash: c.hash };
    let rk = idx.rank(query, TUNED_WEIGHTS);
    let pk = idx.pack(query, rk, BUDGET, { prune: PRUNE });
    row.single = metrics(rk, pk.picks, pk.blocks, gold);
    const scenario = (parts, goldPaths) => {
      const m = buildMultiIndex(parts, { gate: { off: true } });
      rk = m.rank(query, TUNED_WEIGHTS); pk = m.pack(query, rk, BUDGET, { prune: PRUNE });
      const ungated = metrics(rk, pk.picks, pk.blocks, goldPaths);
      const { main, others } = m.repoScores(query);
      const order = [...others].filter(([, s]) => s > 0).map(([r, s]) => [r, main > 0 ? s / main : 1e9]).sort((a, b) => b[1] - a[1]);
      const nested = [];
      for (let j = 0; j <= order.length; j++) {
        const keep = new Set(['', ...order.slice(0, j).map(([r]) => r)]);
        rk = m.rank(query, TUNED_WEIGHTS, { keep }); pk = m.pack(query, rk, BUDGET, { prune: PRUNE });
        nested.push(metrics(rk, pk.picks, pk.blocks, goldPaths));
      }
      return { ungated, ratios: order.map(([r, x]) => [r, x]), nested };
    };
    row.A = scenario([{ prefix: '', blobs: idx.blobs, history: idx.history, graph: idx.graph, weight: 1 },
      ...others(repo).map((r) => ({ ...D[r], weight: 0.5 }))], gold);
    const pre = `../${repo}/`;
    row.B = scenario([{ ...D[mainForWrong], prefix: '', weight: 1 },
      { prefix: pre, blobs: idx.blobs, history: idx.history, graph: idx.graph, weight: 0.5 },
      ...others(repo, [mainForWrong]).slice(0, N_OTHER - 1).map((r) => ({ ...D[r], weight: 0.5 }))], gold.map((g) => pre + g));
    row.B.target = pre;
    rows.push(row);
  });
  process.stderr.write(`${repo}: ${rows.filter((r) => r.repo === repo).length} queries, ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);
}
const SUFFIX = N_OTHER === 5 ? '' : `-${N_OTHER}`;
writeFileSync(join(HERE, 'results', `crossrepo-rows${SUFFIX}.json`), JSON.stringify(rows));

// ---- offline evaluation
const gated = (sc, tau) => sc.nested[sc.ratios.filter(([, x]) => x > tau).length];
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const keys = Object.keys(rows[0].single);
const avg = (rs, pick) => Object.fromEntries(keys.map((k) => [k, +mean(rs.map((r) => pick(r)[k])).toFixed(4)]));
const objective = (rs, tau) => mean(rs.map((r) => (gated(r.A, tau).r5 + gated(r.B, tau).r5) / 2));
function boot(diffs, B = 2000) {
  let seed = 11; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [];
  for (let b = 0; b < B; b++) { let s = 0; for (let i = 0; i < diffs.length; i++) s += diffs[Math.floor(rnd() * diffs.length)]; out.push(s / diffs.length); }
  out.sort((a, b) => a - b);
  return [+out[Math.floor(0.025 * B)].toFixed(4), +out[Math.floor(0.975 * B)].toFixed(4)];
}
// leave-one-repo-out choice of tau
const loro = {}, heldOut = [];
for (const repo of REPOS) {
  const train = rows.filter((r) => r.repo !== repo);
  const tau = TAUS.reduce((b, t) => (objective(train, t) > objective(train, b) ? t : b), TAUS[0]);
  loro[repo] = tau;
  for (const r of rows.filter((x) => x.repo === repo)) heldOut.push({ r, tau });
}
const all = rows;
const tauAll = TAUS.reduce((b, t) => (objective(all, t) > objective(all, b) ? t : b), TAUS[0]);
const summary = {
  queries: rows.length, budget: BUDGET, taus: TAUS, loroTau: loro, tauChosenOnAll: tauAll,
  A: {
    single: avg(rows, (r) => r.single),
    ungated: avg(rows, (r) => r.A.ungated),
    gatedLoro: avg(heldOut, ({ r, tau }) => gated(r.A, tau)),
  },
  B: {
    single: { r5: 0, r10: 0, mrr: 0, packRecall: 0, note: 'the target repo is not searched at all' },
    ungated: avg(rows, (r) => r.B.ungated),
    gatedLoro: avg(heldOut, ({ r, tau }) => gated(r.B, tau)),
    targetSelectedLoro: +mean(heldOut.map(({ r, tau }) => (r.B.ratios.some(([p, x]) => p === r.B.target && x > tau) ? 1 : 0))).toFixed(4),
  },
  byTau: Object.fromEntries(TAUS.map((t) => [t, { A_r5: +mean(rows.map((r) => gated(r.A, t).r5)).toFixed(4), B_r5: +mean(rows.map((r) => gated(r.B, t).r5)).toFixed(4),
    A_otherTokens: +mean(rows.map((r) => gated(r.A, t).otherTokens)).toFixed(4), A_reposJoined: +mean(rows.map((r) => r.A.ratios.filter(([, x]) => x > t).length)).toFixed(3) }])),
  diffs: {
    A_gatedLoro_vs_single_r5: (() => { const d = heldOut.map(({ r, tau }) => gated(r.A, tau).r5 - r.single.r5); return { diff: +mean(d).toFixed(4), ci: boot(d) }; })(),
    A_gatedLoro_vs_single_pack: (() => { const d = heldOut.map(({ r, tau }) => gated(r.A, tau).packRecall - r.single.packRecall); return { diff: +mean(d).toFixed(4), ci: boot(d) }; })(),
    A_ungated_vs_single_r5: (() => { const d = rows.map((r) => r.A.ungated.r5 - r.single.r5); return { diff: +mean(d).toFixed(4), ci: boot(d) }; })(),
    B_gatedLoro_vs_ungated_r5: (() => { const d = heldOut.map(({ r, tau }) => gated(r.B, tau).r5 - r.B.ungated.r5); return { diff: +mean(d).toFixed(4), ci: boot(d) }; })(),
  },
};
summary.otherRepos = N_OTHER;
writeFileSync(join(HERE, 'results', `crossrepo${SUFFIX}.json`), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 1));
