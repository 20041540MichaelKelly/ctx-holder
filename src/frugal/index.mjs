// Frugal Context for a live working tree: what the `context_for` MCP tool calls.
// Indexes the repository (cached on disk by path + mtime + size), reads git history incrementally,
// ranks files with the weights tuned on the benchmark, packs into a token budget, and
// replaces anything already sent in this session with a short reference (context ledger).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import v8 from 'node:v8';
import { readGitLog, History } from './history.mjs';
import { RepoIndex, analyzeBlob } from './pipeline.mjs';
import { parseFile } from './parse.mjs';
import { buildMultiIndex } from './multi.mjs';
import { estimateTokens } from './tokenize.mjs';
import { renderFile, KEEP_LINES } from './pack.mjs';

// Tuned on 900 commits from 6 repositories (bench/results/ranking.json, "globalWeights").
// Adaptive budget (ranked-list truncation). Chosen leave-one-repo-out on the 900-commit benchmark:
// four of six folds picked this pair (a fifth λ = 1.8e-4); see bench/adaptive-report.mjs, PAPER.md §5.9.
export const AUTO_CAP = 8000;
export const STOP_DENSITY = 2e-4;
export const TUNED_WEIGHTS = { hist: 0.5, co: 0, graph: 0.5, prior: 0.4 };

const SRC = /\.(m|c)?jsx?$|\.tsx?$|\.py$|\.go$|\.(java|kt|kts|cs|rs|swift|php|scala|c|cc|cpp|cxx|h|hh|hpp)$/;
const SKIP = /(^|\/)(node_modules|dist|build|vendor|third_party|\.git|coverage)\//;
const isTest = (p) => /(^|\/)(tests?|__tests__|spec|testdata|fixtures?)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|Tests?\.(java|kt|cs|swift|scala)$|_test\.(rs|cc|cpp)$/.test(p);

const CACHE_VERSION = 1;
const MAX_COMMITS = 5000;
export const defaultCacheDir = () => process.env.CTX_HOLDER_INDEX_DIR || join(homedir(), '.ctx-holder', 'index');

function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }

/** Remembers which blocks this session has already received. */
export class Ledger {
  constructor() { this.seen = new Map(); this.calls = 0; }
  next() { return ++this.calls; }
  check(key) { return this.seen.get(key); }
  mark(key, call) { if (!this.seen.has(key)) this.seen.set(key, call); }
}

export class FrugalContext {
  /**
   * cacheDir: where the index survives between sessions (null = memory only).
   * Defaults to ~/.ctx-holder/index, or CTX_HOLDER_INDEX_DIR.
   */
  /**
   * extraRepos: () => [{root, prefix}] other repos to search too (re-read on every call), or null.
   * otherWeight: how much other repos' history counts (main repo = 1).
   */
  constructor(repoDir, { includeTests = false, maxFileBytes = 200_000, cacheDir = defaultCacheDir(), extraRepos = null,
    otherWeight = Number(process.env.CTX_HOLDER_OTHER_REPO_WEIGHT ?? 0.5), maxRepoFiles = Number(process.env.CTX_HOLDER_MAX_REPO_FILES || 30000) } = {}) {
    this.dir = repoDir;
    this.cacheDir = cacheDir;
    this.extraRepos = extraRepos;
    this.otherWeight = otherWeight;
    this.maxRepoFiles = maxRepoFiles;
    this.members = new Map(); // root -> FrugalContext for other repos
    this.skipped = new Map(); // root -> reason it is not searched
    this.lastRepos = [];
    this.includeTests = includeTests;
    this.maxFileBytes = maxFileBytes;
    this.cache = new Map(); // path -> {key, a: {tf, info}} ; parsed/text reloaded on demand
    this.historyHead = null;
    this.history = null;
    this.commits = [];
    this.ledger = new Ledger();
    this.cacheFile = cacheDir ? join(cacheDir, hash(repoDir) + '-' + hash(repoDir.split('').reverse().join('')) + '.v8') : null;
    /** True once an index of this repo is on disk (hooks use it to avoid indexing on the spot). */
    this.hasCache = () => !!this.cacheFile && existsSync(this.cacheFile);
    this.lastIndex = null; this.lastSig = null;
    this.dirty = false;
    this._load();
  }

  _git(args) { return execFileSync('git', ['-C', this.dir, ...args], { maxBuffer: 1 << 30 }).toString(); }

  _load() {
    if (!this.cacheFile || !existsSync(this.cacheFile)) return;
    try {
      const c = v8.deserialize(readFileSync(this.cacheFile));
      if (c.version !== CACHE_VERSION || c.dir !== this.dir) return;
      this.cache = c.files;
      this.commits = c.commits || [];
      this.commitsHead = c.head || null;
    } catch { /* corrupt or from another Node version: rebuild */ }
  }

  /** Write the index to disk (atomic rename) so the next session starts warm. */
  save() {
    if (!this.cacheFile || !this.dirty) return;
    try {
      mkdirSync(dirname(this.cacheFile), { recursive: true });
      const tmp = this.cacheFile + '.' + process.pid + '.tmp';
      writeFileSync(tmp, v8.serialize({ version: CACHE_VERSION, dir: this.dir, files: this.cache, commits: this.commits, head: this.commitsHead }));
      renameSync(tmp, this.cacheFile);
      this.dirty = false;
    } catch { /* a missing cache only costs speed */ }
  }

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
    if (head && head !== this.commitsHead) {
      // Incremental: only read commits since the cached head when it is still an ancestor.
      let fresh = null;
      if (this.commitsHead) {
        try {
          execFileSync('git', ['-C', this.dir, 'merge-base', '--is-ancestor', this.commitsHead, head], { stdio: 'ignore' });
          fresh = readGitLog(this.dir, { maxCommits: MAX_COMMITS, rev: `${this.commitsHead}..${head}` });
        } catch { fresh = null; }
      }
      this.commits = fresh ? this.commits.concat(fresh).slice(-MAX_COMMITS) : readGitLog(this.dir, { maxCommits: MAX_COMMITS });
      this.commitsHead = head;
      this.dirty = true;
    }
    if (!head) this.commits = [];
    this.historyHead = head;
    this.history = new History({ isSource: (p) => SRC.test(p) && !SKIP.test(p) && (this.includeTests || !isTest(p)) });
    for (const c of this.commits) this.history.add(c);
  }

  /** A blob whose parse tree and text are reloaded from disk only when the packer needs them. */
  _blob(p, a) {
    const dir = this.dir;
    let parsed = a.parsed, text = a.text;
    return {
      tf: a.tf, info: a.info,
      get text() { if (text == null) { try { text = readFileSync(join(dir, p), 'utf8'); } catch { text = ''; } } return text; },
      get parsed() { if (!parsed) parsed = parseFile(p, this.text); return parsed; },
    };
  }

  /** Index of this repo plus any other repos the session works in. */
  index(override = null) {
    const own = this.collect();
    let extras = [];
    try { extras = override ?? (this.extraRepos ? this.extraRepos() : []); } catch { extras = []; }
    const parts = [];
    for (const { root, prefix } of extras) {
      if (this.skipped.has(root)) continue;
      let fc = this.members.get(root);
      if (!fc) {
        fc = new FrugalContext(root, { includeTests: this.includeTests, maxFileBytes: this.maxFileBytes, cacheDir: this.cacheDir });
        let n = 0; try { n = fc._files().length; } catch (e) { this.skipped.set(root, 'not a git repository'); continue; }
        if (n > this.maxRepoFiles) { this.skipped.set(root, `${n} source files, over CTX_HOLDER_MAX_REPO_FILES`); continue; }
        this.members.set(root, fc);
      }
      try { parts.push({ root, prefix, ...fc.collect() }); } catch (e) { this.skipped.set(root, e.message); }
    }
    this.lastRepos = parts.map((p) => p.prefix);
    if (!parts.length) {
      if (this.lastIndex && own.sig === this.lastSig) return this.lastIndex;
      this.lastIndex = new RepoIndex(own.blobs(), { history: this.history, goModule: own.goModule, touchedNow: own.touchedNow, baselines: false });
      this.lastSig = own.sig;
      this.save();
      return this.lastIndex;
    }
    const sig = hash([own.sig, ...parts.map((p) => p.prefix + p.sig), this.otherWeight].join('|'));
    if (this.lastIndex && sig === this.lastSig) return this.lastIndex;
    this.lastIndex = buildMultiIndex([
      { prefix: '', blobs: own.blobs(), history: this.history, goModule: own.goModule, touchedNow: own.touchedNow, weight: 1 },
      ...parts.map((p) => ({ prefix: p.prefix, blobs: p.blobs(), history: this.members.get(p.root).history, goModule: p.goModule, touchedNow: p.touchedNow, weight: this.otherWeight })),
    ]);
    this.lastSig = sig;
    this.save();
    for (const fc of this.members.values()) fc.save();
    return this.lastIndex;
  }

  /** Refresh this repo's file analyses and history; returns what an index is built from. */
  collect() {
    this._ensureHistory();
    const entries = [];
    const seen = new Set();
    for (const p of this._files()) {
      const abs = join(this.dir, p);
      let st; try { st = statSync(abs); } catch { continue; }
      if (!st.isFile() || st.size > this.maxFileBytes) continue;
      const key = `${st.mtimeMs}:${st.size}`;
      let c = this.cache.get(p);
      if (!c || c.key !== key) {
        const text = readFileSync(abs, 'utf8');
        const a = analyzeBlob(p, text, { lite: true });
        c = { key, a: { tf: a.tf, info: a.info } };
        this.cache.set(p, c);
        this.dirty = true;
      }
      seen.add(p);
      entries.push([p, c]);
    }
    for (const p of this.cache.keys()) if (!seen.has(p)) { this.cache.delete(p); this.dirty = true; }
    const touchedNow = new Set();
    try {
      for (const line of this._git(['status', '--porcelain', '-uall']).split('\n')) {
        const p = line.slice(3).split(' -> ').pop();
        if (p) touchedNow.add(p);
      }
    } catch { /* not fatal */ }
    const sig = hash(entries.map(([p, c]) => p + c.key).join('|') + '#' + this.historyHead + '#' + [...touchedNow].sort().join(','));
    let goModule = null;
    const gm = join(this.dir, 'go.mod');
    if (existsSync(gm)) goModule = (readFileSync(gm, 'utf8').match(/^module\s+(\S+)/m) || [])[1] || null;
    return { sig, goModule, touchedNow, blobs: () => new Map(entries.map(([p, c]) => [p, this._blob(p, c.a)])) };
  }

  /**
   * Context for a task description.
   * budget: a number fills that many tokens, as before. Left out (the default), it stops when the
   *   next piece of code is worth less than STOP_DENSITY of the top file's relevance per token,
   *   with AUTO_CAP as the ceiling, so easy tasks get less and broad ones more (PAPER.md §3.11).
   * dedupe: replace skeletons/bodies already sent in this session with references.
   */
  contextFor(query, { budget = null, dedupe = true, topK = 30, prune = { minGain: 5, keepRe: KEEP_LINES }, repos = null, maxTokens = AUTO_CAP, skeletonsOnly = false } = {}) {
    const idx = this.index(repos);
    const ranking = idx.rank(query, TUNED_WEIGHTS);
    const fixed = Number(budget || process.env.CTX_HOLDER_BUDGET) || 0;
    const cap = fixed || maxTokens;
    // skeletonsOnly: a map of signatures for planning, no bodies (alpha = 1 gives bodies no value)
    const res = idx.pack(query, ranking, cap, { topK, prune, minDensity: fixed ? 0 : STOP_DENSITY, ...(skeletonsOnly ? { alpha: 1 } : {}) });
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
    const header = `Frugal Context #${call} · ~${estimateTokens(text)} tokens · ${res.picks.length} files` +
      (fixed ? ` · budget ${fixed}` : res.tokens < cap * 0.9 ? ' · stopped where more code would add little (ask with token_budget for more)' : ` · cap ${cap}`) +
      (this.lastRepos.length ? ` · searched ${this.lastRepos.length + 1} repos (this one, ${this.lastRepos.map((p) => p.replace(/\/$/, '')).join(', ')})` : '') +
      (reused ? ` · ~${reused} tokens skipped as already sent` : '') +
      `\nLines shown as "⋯ n lines" are elided bodies; read the file (or ask a narrower question) if you need one.`;
    // Baseline for the savings display: the same files read whole (what a Read of each would return).
    const baseline = res.picks.reduce((s, p) => s + estimateTokens(idx.blobs.get(p.path)?.text || ''), 0);
    const out = `${header}\n\n${text}`;
    return { text: out, files: res.files, tokens: estimateTokens(text), sent: estimateTokens(out), baseline, reused, ranking: ranking.slice(0, 10) };
  }
}
