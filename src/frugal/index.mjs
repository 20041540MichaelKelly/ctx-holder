// Frugal Context for a live working tree: what the `context_for` MCP tool calls.
// Indexes the repository (cached by path + mtime + size), mines git history once per HEAD,
// ranks files with the weights tuned on the benchmark, packs into a token budget, and
// replaces anything already sent in this session with a short reference (context ledger).
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readGitLog, History } from './history.mjs';
import { RepoIndex, analyzeBlob } from './pipeline.mjs';
import { estimateTokens } from './tokenize.mjs';
import { renderFile, KEEP_LINES } from './pack.mjs';

// Tuned on 900 commits from 6 repositories (bench/results/ranking.json, "globalWeights").
export const TUNED_WEIGHTS = { hist: 0.5, co: 0, graph: 0.5, prior: 0.4 };

const SRC = /\.(m|c)?jsx?$|\.tsx?$|\.py$|\.go$/;
const SKIP = /(^|\/)(node_modules|dist|build|vendor|third_party|\.git|coverage)\//;
const isTest = (p) => /(^|\/)(tests?|__tests__|spec|testdata|fixtures?)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$/.test(p);

function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }

/** Remembers which blocks this session has already received. */
export class Ledger {
  constructor() { this.seen = new Map(); this.calls = 0; }
  next() { return ++this.calls; }
  check(key) { return this.seen.get(key); }
  mark(key, call) { if (!this.seen.has(key)) this.seen.set(key, call); }
}

export class FrugalContext {
  constructor(repoDir, { includeTests = false, maxFileBytes = 200_000 } = {}) {
    this.dir = repoDir;
    this.includeTests = includeTests;
    this.maxFileBytes = maxFileBytes;
    this.cache = new Map(); // path -> {key, analysis}
    this.historyHead = null;
    this.history = null;
    this.ledger = new Ledger();
  }

  _git(args) { return execFileSync('git', ['-C', this.dir, ...args], { maxBuffer: 1 << 30 }).toString(); }

  _files() {
    let list;
    try { list = this._git(['ls-files', '-co', '--exclude-standard']).split('\n'); }
    catch { throw new Error(`${this.dir} is not a git repository`); }
    return list.filter((p) => p && SRC.test(p) && !SKIP.test(p) && !/\.d\.ts$|\.min\.js$/.test(p) && (this.includeTests || !isTest(p)));
  }

  _ensureHistory() {
    let head = null;
    try { head = this._git(['rev-parse', 'HEAD']).trim(); } catch { /* no commits yet */ }
    if (head === this.historyHead) return;
    this.historyHead = head;
    this.history = new History({ isSource: (p) => SRC.test(p) && !SKIP.test(p) && (this.includeTests || !isTest(p)) });
    if (head) for (const c of readGitLog(this.dir, { maxCommits: 5000 })) this.history.add(c);
  }

  /** Build (or refresh) the index of the working tree. */
  index() {
    this._ensureHistory();
    const blobs = new Map();
    for (const p of this._files()) {
      const abs = join(this.dir, p);
      let st; try { st = statSync(abs); } catch { continue; }
      if (!st.isFile() || st.size > this.maxFileBytes) continue;
      const key = `${st.mtimeMs}:${st.size}`;
      let c = this.cache.get(p);
      if (!c || c.key !== key) { c = { key, analysis: analyzeBlob(p, readFileSync(abs, 'utf8')) }; this.cache.set(p, c); }
      blobs.set(p, c.analysis);
    }
    let goModule = null;
    const gm = join(this.dir, 'go.mod');
    if (existsSync(gm)) goModule = (readFileSync(gm, 'utf8').match(/^module\s+(\S+)/m) || [])[1] || null;
    const touchedNow = new Set();
    try {
      for (const line of this._git(['status', '--porcelain', '-uall']).split('\n')) {
        const p = line.slice(3).split(' -> ').pop();
        if (p) touchedNow.add(p);
      }
    } catch { /* not fatal */ }
    return new RepoIndex(blobs, { history: this.history, goModule, touchedNow });
  }

  /**
   * Context for a task description, packed into `budget` tokens.
   * dedupe: replace skeletons/bodies already sent in this session with references.
   */
  contextFor(query, { budget = 4000, dedupe = true, topK = 30, prune = { minGain: 5, keepRe: KEEP_LINES } } = {}) {
    const idx = this.index();
    const ranking = idx.rank(query, TUNED_WEIGHTS);
    const res = idx.pack(query, ranking, budget, { topK, prune });
    const call = this.ledger.next();
    const parts = [];
    let reused = 0;
    for (const p of res.picks) {
      const block = res.blocks.find((b) => b.path === p.path).text;
      const key = `B:${p.path}:${hash(block)}`;
      const prev = dedupe ? this.ledger.check(key) : undefined;
      if (prev) { // whole block already sent: one line instead
        parts.push(`### ${p.path}\n(unchanged — identical to what context_for call #${prev} returned)`);
        reused += estimateTokens(block); continue;
      }
      // otherwise send the skeleton, but replace bodies already sent with a reference
      const refs = new Map();
      if (dedupe) for (const c of p.chosen) {
        const ch = p.unit.chunks[c];
        const k = `C:${p.path}:${hash(ch.text)}`;
        const was = this.ledger.check(k);
        if (was) refs.set(c, `⋯ body of ${ch.name} unchanged since context_for call #${was}`);
        else this.ledger.mark(k, call);
      }
      const text = refs.size ? renderFile(p.unit, p.chosen, { prune, refs }) : block;
      reused += estimateTokens(block) - estimateTokens(text);
      parts.push(text);
      if (dedupe) this.ledger.mark(key, call);
    }
    const text = parts.join('\n\n');
    const header = `Frugal Context #${call} · budget ${budget} · ~${estimateTokens(text)} tokens · ${res.picks.length} files` +
      (reused ? ` · ~${reused} tokens skipped as already sent` : '') +
      `\nLines shown as "⋯ n lines" are elided bodies; read the file (or ask a narrower question) if you need one.`;
    // Baseline for the savings display: the same files read whole (what a Read of each would return).
    const baseline = res.picks.reduce((s, p) => s + estimateTokens(idx.blobs.get(p.path)?.text || ''), 0);
    const out = `${header}\n\n${text}`;
    return { text: out, files: res.files, tokens: estimateTokens(text), sent: estimateTokens(out), baseline, reused, ranking: ranking.slice(0, 10) };
  }
}
