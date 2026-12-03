// BM25 and BM25F (Robertson & Zaragoza 2009). A document is a map of field -> term
// frequencies. Plain BM25 is BM25F with one field.

export class BM25F {
  /**
   * @param {object} opts
   * @param {Record<string,{w:number,b:number}>} opts.fields  field weights and length normalisation
   * @param {number} [opts.k1]
   */
  constructor({ fields, k1 = 1.2 }) {
    this.fields = fields;
    this.k1 = k1;
    this.docs = new Map(); // id -> { tf: {field: Map}, len: {field: n} }
    this.df = new Map();
    this.avg = {};
  }

  add(id, fieldTfs) {
    const len = {};
    for (const f of Object.keys(this.fields)) {
      const m = fieldTfs[f] || new Map();
      let n = 0; for (const v of m.values()) n += v;
      len[f] = n;
    }
    this.docs.set(id, { tf: fieldTfs, len });
  }

  /** Compute document frequencies and average field lengths. Call after all add()s. */
  finalize() {
    this.df.clear();
    const sums = {};
    for (const f of Object.keys(this.fields)) sums[f] = 0;
    for (const d of this.docs.values()) {
      const seen = new Set();
      for (const f of Object.keys(this.fields)) {
        sums[f] += d.len[f];
        const m = d.tf[f];
        if (m) for (const t of m.keys()) seen.add(t);
      }
      for (const t of seen) this.df.set(t, (this.df.get(t) || 0) + 1);
    }
    const N = this.docs.size || 1;
    for (const f of Object.keys(this.fields)) this.avg[f] = sums[f] / N || 1;
    return this;
  }

  idf(t) {
    const N = this.docs.size, n = this.df.get(t) || 0;
    return Math.log(1 + (N - n + 0.5) / (n + 0.5));
  }

  scoreDoc(d, qterms) {
    let s = 0;
    for (const t of qterms) {
      let tf = 0;
      for (const [f, { w, b }] of Object.entries(this.fields)) {
        const c = d.tf[f]?.get(t);
        if (!c) continue;
        tf += (w * c) / (1 - b + (b * d.len[f]) / this.avg[f]);
      }
      if (tf > 0) s += this.idf(t) * (tf / (this.k1 + tf));
    }
    return s;
  }

  /** Scores for every document with a non-zero score. qterms: array (duplicates collapse). */
  search(qterms) {
    const q = [...new Set(qterms)].filter((t) => this.df.has(t));
    const out = new Map();
    if (!q.length) return out;
    for (const [id, d] of this.docs) {
      const s = this.scoreDoc(d, q);
      if (s > 0) out.set(id, s);
    }
    return out;
  }
}
