// Mining git history without models:
//  - co-change association (Zimmermann et al. 2004): conf(a -> b) = cochanges(a,b) / changes(a)
//  - modification prior with exponential decay (Sisman & Kak 2012)
//  - similar past commits (BugLocator's "similar bugs", Zhou et al. 2012) via BM25 over messages
import { execFileSync } from 'node:child_process';
import { BM25F } from './bm25.mjs';
import { codeTerms, termFreq } from './tokenize.mjs';

const RS = '\x1e', US = '\x1f';

/** Parse `git log` into commits in chronological order, following renames. */
export function readGitLog(repoDir, { maxCommits = 20000, rev = 'HEAD' } = {}) {
  const out = execFileSync('git', ['-C', repoDir, 'log', rev, '--reverse', '--topo-order', '--no-merges', '-M', '--name-status',
    `-n${maxCommits}`, `--format=${RS}%H${US}%P${US}%at${US}%an${US}%s${US}%b${US}`], { maxBuffer: 1 << 30 }).toString();
  const commits = [];
  for (const rec of out.split(RS).slice(1)) {
    const [hash, parents, at, author, subject, body, rest] = rec.split(US);
    const changes = [];
    for (const line of (rest || '').split('\n')) {
      const parts = line.split('\t');
      if (parts.length < 2) continue;
      const st = parts[0][0];
      if (st === 'R' || st === 'C') changes.push({ status: st, from: parts[1], path: parts[2] });
      else changes.push({ status: st, path: parts[1] });
    }
    commits.push({ hash, parent: parents.split(' ')[0], time: Number(at), author, subject, body: body.trim(), changes });
  }
  return commits;
}

/**
 * Incremental history model. Feed commits in order with add(); query at any point.
 * Large commits (> maxFiles files) are ignored for co-change, as in ROSE.
 */
export class History {
  constructor({ maxFiles = 20, decay = 0.995, isSource = () => true } = {}) {
    this.maxFiles = maxFiles;
    this.decay = decay;            // per-commit decay for the modification prior
    this.isSource = isSource;
    this.n = 0;                     // commits seen
    this.changes = new Map();       // path -> count
    this.co = new Map();            // path -> Map(path -> count)
    this.touch = new Map();         // path -> decayed weight, stored as {w, at}
    this.msgIndex = new BM25F({ fields: { msg: { w: 1, b: 0.75 } } });
    this.msgFiles = [];             // index -> files
    this.dirty = true;
  }

  _rename(from, to) {
    for (const m of [this.changes, this.touch]) if (m.has(from)) { m.set(to, m.get(from)); m.delete(from); }
    if (this.co.has(from)) { this.co.set(to, this.co.get(from)); this.co.delete(from); }
    for (const row of this.co.values()) if (row.has(from)) { row.set(to, row.get(from)); row.delete(from); }
    for (const fs of this.msgFiles) { const i = fs.indexOf(from); if (i >= 0) fs[i] = to; }
  }

  add(c) {
    this.n++;
    for (const ch of c.changes) if (ch.status === 'R') this._rename(ch.from, ch.path);
    const files = [...new Set(c.changes.filter((ch) => ch.status !== 'D' && this.isSource(ch.path)).map((ch) => ch.path))];
    for (const ch of c.changes) if (ch.status === 'D') { this.changes.delete(ch.path); this.touch.delete(ch.path); }
    if (!files.length) return;
    for (const f of files) {
      this.changes.set(f, (this.changes.get(f) || 0) + 1);
      const t = this.touch.get(f);
      const w = t ? t.w * Math.pow(this.decay, this.n - t.at) : 0;
      this.touch.set(f, { w: w + 1, at: this.n });
    }
    if (files.length <= this.maxFiles) {
      for (const a of files) {
        let row = this.co.get(a); if (!row) this.co.set(a, (row = new Map()));
        for (const b of files) if (a !== b) row.set(b, (row.get(b) || 0) + 1);
      }
      const text = `${c.subject}\n${c.body}`;
      this.msgIndex.add(this.msgFiles.length, { msg: termFreq(codeTerms(text)) });
      this.msgFiles.push(files);
      this.dirty = true;
    }
  }

  /** Decayed modification prior per file, max-normalised. */
  prior(paths) {
    const out = new Map();
    let mx = 0;
    for (const p of paths) {
      const t = this.touch.get(p);
      const w = t ? t.w * Math.pow(this.decay, this.n - t.at) : 0;
      out.set(p, w); if (w > mx) mx = w;
    }
    if (mx > 0) for (const [k, v] of out) out.set(k, v / mx);
    return out;
  }

  /** Files touched by the K most similar past commit messages, each split across its files. */
  similarCommits(qterms, k = 20) {
    if (this.dirty) { this.msgIndex.finalize(); this.dirty = false; }
    const hits = [...this.msgIndex.search(qterms)].sort((a, b) => b[1] - a[1]).slice(0, k);
    const out = new Map();
    for (const [i, s] of hits) {
      const fs = this.msgFiles[i];
      for (const f of fs) out.set(f, (out.get(f) || 0) + s / fs.length);
    }
    return out;
  }

  /** Spread seed scores along co-change rules: co(b) = sum_a seed(a) * conf(a -> b). */
  cochange(seeds) {
    const out = new Map();
    for (const [a, s] of seeds) {
      const row = this.co.get(a), n = this.changes.get(a);
      if (!row || !n) continue;
      for (const [b, c] of row) {
        if (c < 2) continue; // support >= 2
        out.set(b, (out.get(b) || 0) + s * (c / n));
      }
    }
    return out;
  }
}
