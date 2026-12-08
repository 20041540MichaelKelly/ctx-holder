// Frugal Context pipeline: index a repository snapshot, rank files by fused classical
// signals, and pack the best context into a token budget.
import { BM25F } from './bm25.mjs';
import { parseFile } from './parse.mjs';
import { codeTerms, codeTermFreq, plainTerms, termFreq } from './tokenize.mjs';
import { buildImportGraph, personalizedPageRank } from './graph.mjs';
import { unitize, packBudget, packWholeFiles } from './pack.mjs';

export const DEFAULT_WEIGHTS = { hist: 0.5, co: 0, graph: 0.5, prior: 0.4 }; // tuned: bench/results/ranking.json
export const MIN_HISTORY = 20;
const FIELDS = { path: { w: 2.0, b: 0.3 }, defs: { w: 1.5, b: 0.5 }, text: { w: 1.0, b: 0.75 } };

/**
 * Per-blob analysis, cacheable by content hash across snapshots.
 * lite: skip the plain-BM25 baseline terms (only the benchmark needs them).
 * `info` ({lang, imports}) is all the import graph needs, so a cached analysis can drop
 * `parsed` and `text` and reload them for the few files that get packed.
 */
export function analyzeBlob(path, text, { lite = false } = {}) {
  const parsed = parseFile(path, text);
  const defNames = parsed.defs.map((d) => d.name).join(' ');
  return {
    parsed,
    info: { lang: parsed.lang, imports: parsed.imports },
    tf: { path: codeTermFreq(path), defs: codeTermFreq(defNames), text: codeTermFreq(text) },
    plain: lite ? null : termFreq(plainTerms(text)),
    text,
  };
}

const maxNorm = (m) => {
  let mx = 0; for (const v of m.values()) if (v > mx) mx = v;
  const out = new Map(); if (mx > 0) for (const [k, v] of m) out.set(k, v / mx);
  return out;
};

export class RepoIndex {
  /**
   * @param {Map<string, ReturnType<typeof analyzeBlob>>} blobs path -> analysis
   * @param {{history?: import('./history.mjs').History, goModule?: string}} opts
   */
  constructor(blobs, { history = null, goModule = null, touchedNow = null, baselines = true, graph = null } = {}) {
    this.blobs = blobs;
    this.history = history;
    this.touchedNow = touchedNow; // files with uncommitted changes: the most recent touches of all
    this.bm25f = new BM25F({ fields: FIELDS });
    // The two single-field BM25 indexes are benchmark baselines; the live tool skips them.
    this.bm25 = baselines ? new BM25F({ fields: { text: { w: 1, b: 0.75 } } }) : null;
    this.bm25split = baselines ? new BM25F({ fields: { text: { w: 1, b: 0.75 } } }) : null;
    for (const [p, a] of blobs) {
      this.bm25f.add(p, a.tf);
      if (baselines) { this.bm25.add(p, { text: a.plain }); this.bm25split.add(p, { text: a.tf.text }); }
    }
    this.bm25f.finalize(); if (baselines) { this.bm25.finalize(); this.bm25split.finalize(); }
    // A prebuilt graph lets several repos keep their own import resolution (see multi.mjs).
    this.graph = graph || buildImportGraph(new Map([...blobs].map(([p, a]) => [p, a.info || a.parsed])), goModule);
    this.units = new Map();
  }

  unit(path) {
    let u = this.units.get(path);
    // label the unit with the index's key: for another repo that includes its prefix
    if (!u) { u = { ...unitize(this.blobs.get(path).parsed), path }; this.units.set(path, u); }
    return u;
  }

  /** All raw signals for a query (each max-normalised), for fusion and ablation. */
  signals(query, { seedK = 10 } = {}) {
    const q = codeTerms(query);
    const paths = [...this.blobs.keys()];
    // Cold start: history signals need history. With a handful of commits they are noise.
    const hist = this.history && this.history.n >= MIN_HISTORY ? this.history : null;
    const sig = {
      bm25: this.bm25 ? maxNorm(this.bm25.search(plainTerms(query))) : new Map(),
      split: this.bm25split ? maxNorm(this.bm25split.search(q)) : new Map(),
      text: maxNorm(this.bm25f.search(q)),
      hist: hist ? maxNorm(new Map([...hist.similarCommits(q)].filter(([p]) => this.blobs.has(p)))) : new Map(),
      prior: hist ? hist.prior(paths) : new Map(),
    };
    if (this.touchedNow) for (const p of this.touchedNow) if (this.blobs.has(p)) sig.prior.set(p, 1);
    return { q, sig, seedK };
  }

  /** Second-stage signals that depend on a first-stage ranking (seeds). */
  propagate(stage1, seedK = 10) {
    const seeds = new Map([...stage1].sort((a, b) => b[1] - a[1]).slice(0, seedK));
    const co = this.history && this.history.n >= MIN_HISTORY ? maxNorm(new Map([...this.history.cochange(seeds)].filter(([p]) => this.blobs.has(p)))) : new Map();
    const graph = maxNorm(personalizedPageRank(this.graph, seeds));
    return { co, graph };
  }

  /**
   * Pseudo-relevance feedback (RM3-style): assume the top fbDocs files of a first ranking are
   * relevant, take the fbTerms most characteristic identifiers from their definition names and
   * paths (weighted by rank score and idf), and search again with the original terms weighted
   * origWeight and the new ones 1 - origWeight. Defaults are Anserini's RM3 defaults.
   * Returns the expanded weighted term list [[term, weight], ...].
   */
  expandQuery(query, w = DEFAULT_WEIGHTS, { fbDocs = 10, fbTerms = 10, origWeight = 0.5 } = {}) {
    const q = codeTerms(query);
    const first = this.rank(query, w).slice(0, fbDocs);
    const qs = new Set(q);
    const mass = new Map();
    const tot = first.reduce((s, [, v]) => s + v, 0) || 1;
    for (const [p, v] of first) {
      const a = this.blobs.get(p); if (!a) continue;
      const tf = new Map(a.tf.defs);
      for (const [t, n] of a.tf.path) tf.set(t, (tf.get(t) || 0) + n);
      const len = [...tf.values()].reduce((s, n) => s + n, 0) || 1;
      for (const [t, n] of tf) if (!qs.has(t) && t.length > 2) mass.set(t, (mass.get(t) || 0) + (v / tot) * (n / len) * this.bm25f.idf(t));
    }
    const exp = [...mass].sort((x, y) => y[1] - x[1]).slice(0, fbTerms);
    const em = exp.reduce((s, [, v]) => s + v, 0) || 1;
    const qcount = new Map(); for (const t of q) qcount.set(t, (qcount.get(t) || 0) + 1);
    const out = [...qcount].map(([t, n]) => [t, origWeight * n / q.length]);
    for (const [t, v] of exp) out.push([t, (1 - origWeight) * v / em]);
    return out;
  }

  /** Ranking with an expanded, weighted query (see expandQuery). History uses the original terms. */
  rankWeighted(query, weighted, w = DEFAULT_WEIGHTS) {
    const { sig } = this.signals(query);
    sig.text = maxNorm(this.bm25f.searchWeighted(weighted));
    const stage1 = fuse([[sig.text, 1], [sig.hist, w.hist]]);
    const { co, graph } = this.propagate(stage1);
    const final = fuse([[stage1, 1], [co, w.co], [graph, w.graph], [sig.prior, w.prior]]);
    return [...final].sort((a, b) => b[1] - a[1]);
  }

  /** Fused ranking. Returns [[path, score], ...] sorted, best first. */
  rank(query, w = DEFAULT_WEIGHTS) {
    const { sig } = this.signals(query);
    const stage1 = fuse([[sig.text, 1], [sig.hist, w.hist]]);
    const { co, graph } = this.propagate(stage1);
    const final = fuse([[stage1, 1], [co, w.co], [graph, w.graph], [sig.prior, w.prior]]);
    return [...final].sort((a, b) => b[1] - a[1]);
  }

  chunkScores(path, qterms) {
    const u = this.unit(path);
    const q = [...new Set(qterms)];
    return u.chunks.map((c) => {
      if (!c.tf) c.tf = termFreq(codeTerms(c.text + ' ' + c.name));
      let s = 0;
      for (const t of q) { const n = c.tf.get(t); if (n) s += this.bm25f.idf(t) * (n / (n + 1.2)); }
      return s;
    });
  }

  /** Pack the top-ranked files into a budget with skeletons and query-conditioned bodies. */
  pack(query, ranking, budget, { topK = 30, gamma = 2, alpha = 0.35, prune = null, minDensity = 0, terms = null, chunkMix = 0 } = {}) {
    const q = terms || codeTerms(query);
    const top = ranking.slice(0, topK);
    const mx = top.length ? top[0][1] : 1;
    const files = top.map(([path, s]) => ({ path, p: Math.pow(s / mx, gamma), unit: this.unit(path), chunkScores: this.chunkScores(path, q) }));
    return packBudget(files, budget, { alpha, prune, minDensity, chunkMix });
  }

  packWhole(ranking, budget) {
    return packWholeFiles(ranking.map(([p]) => p), (p) => this.blobs.get(p).text, budget);
  }
}

/** Weighted sum of max-normalised signals. */
export function fuse(parts) {
  const out = new Map();
  for (const [m, w] of parts) {
    if (!w) continue;
    for (const [k, v] of m) out.set(k, (out.get(k) || 0) + w * v);
  }
  return out;
}
