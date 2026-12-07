// One index over several repositories. Text search runs over the union, so term weights
// (idf) are shared and scores compare across repos. Each repo keeps its own git history
// and its own import graph. Paths from the main repo stay as they are; files from other repos
// are prefixed so they stay unique and readable (e.g. "../api-server/src/client.ts").
import { RepoIndex, MIN_HISTORY, fuse } from './pipeline.mjs';
import { codeTerms } from './tokenize.mjs';
import { buildImportGraph } from './graph.mjs';

/**
 * History over several repos, with the interface RepoIndex expects (n, similarCommits,
 * prior, cochange). `weight` scales a repo's history signals: 1 for the main repo; other
 * repos default lower, because recent work there says less about the task at hand.
 */
export class CompositeHistory {
  constructor(parts) {
    // longest prefix first, so '' (the main repo) is the fallback
    this.parts = parts.filter((p) => p.history).sort((a, b) => b.prefix.length - a.prefix.length);
  }

  get n() { return Math.max(0, ...this.parts.map((p) => p.history.n || 0)); }

  _part(path) { return this.parts.find((p) => path.startsWith(p.prefix)); }

  similarCommits(qterms, k = 20) {
    const out = new Map();
    for (const p of this.parts) {
      if (p.history.n < MIN_HISTORY || !p.weight) continue;
      for (const [f, s] of p.history.similarCommits(qterms, k)) out.set(p.prefix + f, s * p.weight);
    }
    return out;
  }

  prior(paths) {
    const out = new Map(), groups = new Map();
    for (const path of paths) {
      const p = this._part(path);
      if (!p) continue;
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(path.slice(p.prefix.length));
    }
    for (const [p, local] of groups) {
      if (p.history.n < MIN_HISTORY || !p.weight) continue;
      for (const [f, v] of p.history.prior(local)) out.set(p.prefix + f, v * p.weight);
    }
    return out;
  }

  cochange(seeds) {
    const out = new Map(), groups = new Map();
    for (const [path, s] of seeds) {
      const p = this._part(path);
      if (!p) continue;
      if (!groups.has(p)) groups.set(p, new Map());
      groups.get(p).set(path.slice(p.prefix.length), s);
    }
    for (const [p, local] of groups) {
      if (p.history.n < MIN_HISTORY || !p.weight) continue;
      for (const [f, v] of p.history.cochange(local)) out.set(p.prefix + f, v * p.weight);
    }
    return out;
  }
}

/**
 * Repo selection before ranking (resource selection, as in federated search): another repo
 * only takes part in a query if its best text matches beat the main repo's. A repo's score
 * is the mean raw BM25F score of its `k` best files on the shared index (so scores are
 * comparable); another repo is kept when its score exceeds `tau` times the main repo's.
 * Without it, five unrelated repos cost 8.7 points of Recall@5 in the cross-repo benchmark;
 * with it (tau = 1) 6.4, while a task about another repo is still found (68% Recall@5).
 * k = 3 and tau = 1 were fixed before the gated run.
 */
// How much better another repo's best matches must be than the main repo's for it to join a
// query. 1 was fixed before the cross-repo benchmark; choosing it leave-one-repo-out there gave
// 0.5-0.75 (equal weight on both scenarios), and 0.75-1.25 if tasks are 3x likelier to be about
// the main repo. Higher = stricter (fewer other-repo files); see bench/results/crossrepo.json.
export const GATE_TAU = Number(process.env.CTX_HOLDER_REPO_GATE || 1);
export class MultiRepoIndex extends RepoIndex {
  constructor(blobs, opts, prefixes, { k = 3, tau = GATE_TAU, off = false } = {}) {
    super(blobs, opts);
    this.prefixes = [...prefixes].filter(Boolean).sort((a, b) => b.length - a.length);
    this.gate = { k, tau, off };
    this.lastSelected = null;
  }

  repoOf(path) { return this.prefixes.find((p) => path.startsWith(p)) || ''; }

  /** Each repo's score for a query: mean raw BM25F of its k best files on the shared index. */
  repoScores(query) {
    const raw = this.bm25f.search(codeTerms(query));
    const by = new Map();
    for (const [p, s] of raw) { const r = this.repoOf(p); if (!by.has(r)) by.set(r, []); by.get(r).push(s); }
    const score = (r) => { const a = (by.get(r) || []).sort((x, y) => y - x).slice(0, this.gate.k); return a.length ? a.reduce((x, y) => x + y, 0) / this.gate.k : 0; };
    return { main: score(''), others: new Map(this.prefixes.map((r) => [r, score(r)])) };
  }

  /** Prefixes of the repos that take part in this query ('' = the main repo, always). */
  selectRepos(query) {
    const { main, others } = this.repoScores(query);
    const keep = new Set(['']);
    for (const [r, s] of others) if (s > 0 && s > this.gate.tau * main) keep.add(r);
    return keep;
  }

  /** keep: force the set of repo prefixes (for evaluation); otherwise selectRepos decides. */
  rank(query, w, { keep = null } = {}) {
    if (this.gate.off && !keep) return super.rank(query, w);
    keep = keep || this.selectRepos(query);
    this.lastSelected = keep;
    if (keep.size === this.prefixes.length + 1) return super.rank(query, w);
    const inKeep = (m) => new Map([...m].filter(([p]) => keep.has(this.repoOf(p))));
    const { sig } = this.signals(query);
    const maxNorm = (m) => { let mx = 0; for (const v of m.values()) if (v > mx) mx = v; return mx > 0 ? new Map([...m].map(([k, v]) => [k, v / mx])) : m; };
    const text = maxNorm(inKeep(sig.text)), hist = maxNorm(inKeep(sig.hist)), prior = inKeep(sig.prior);
    const stage1 = fuse([[text, 1], [hist, w.hist]]);
    const { co, graph } = this.propagate(stage1);
    const final = fuse([[stage1, 1], [maxNorm(inKeep(co)), w.co], [maxNorm(inKeep(graph)), w.graph], [prior, w.prior]]);
    return [...final].sort((a, b) => b[1] - a[1]);
  }
}

/**
 * parts: [{prefix, blobs: Map(path -> analysis), history, graph?, goModule?, touchedNow?: Set, weight}]
 * The first part is the main repo and should have prefix ''.
 */
export function buildMultiIndex(parts, { gate = null } = {}) {
  const blobs = new Map(), graph = new Map(), touched = new Set();
  for (const part of parts) {
    for (const [p, a] of part.blobs) blobs.set(part.prefix + p, a);
    const g = part.graph || buildImportGraph(new Map([...part.blobs].map(([p, a]) => [p, a.info || a.parsed])), part.goModule || null);
    for (const [k, row] of g) {
      const r = new Map();
      for (const [j, w] of row) r.set(part.prefix + j, w);
      graph.set(part.prefix + k, r);
    }
    if (part.touchedNow) for (const p of part.touchedNow) touched.add(part.prefix + p);
  }
  return new MultiRepoIndex(blobs, { history: new CompositeHistory(parts), touchedNow: touched, baselines: false, graph },
    parts.map((p) => p.prefix), gate || {});
}
