// ctx-holder store: SQLite (node:sqlite, built into Node >= 22.5) + FTS5.
// Ranking follows "Generative Agents" (Park et al., 2023):
//   score = w_rel * relevance + w_rec * recency + w_imp * importance
// and results are packed into a token budget so every call stays small.

import { TOO_OLD_MESSAGE } from './sqlite.mjs';
let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* reported when a Store is opened */ }
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';

export const KINDS = ['decision', 'fact', 'gotcha', 'todo', 'preference', 'summary', 'plan'];

const WEIGHTS = { rel: 1.0, rec: 0.5, imp: 0.7 };
const RECENCY_DECAY_PER_HOUR = 0.995; // ~0.5 after 6 days

const STOPWORDS = new Set(
  ('a an and are as at be but by can do does for from how i if in into is it its ' +
   'me my of on or our please should so that the their then there this to use was ' +
   'we what when where which who why will with you your').split(' ')
);

/** Rough token estimate (~4 chars/token for English and code). */
export const estimateTokens = (s) => Math.ceil((s || '').length / 4);

/** Project key = nearest git root above dir, else dir itself. */
export function resolveProject(dir) {
  let cur = resolve(dir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const start = cur;
  while (true) {
    if (existsSync(join(cur, '.git'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return start;
    cur = parent;
  }
}

function defaultDbPath() {
  return process.env.CTX_HOLDER_DB || join(homedir(), '.ctx-holder', 'memory.db');
}

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class Store {
  constructor({ dbPath = defaultDbPath(), project } = {}) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    // The MCP server and several hooks open this file at the same moment when a session
    // starts. Wait for locks (set first: switching to WAL itself needs a lock), and retry the
    // one-time schema set-up if another process holds it.
    if (!DatabaseSync) throw new Error(TOO_OLD_MESSAGE);
    this.db = new DatabaseSync(dbPath, { timeout: 8000 });
    this.db.exec('PRAGMA busy_timeout = 8000;');
    this.project = project || resolveProject();
    for (let attempt = 0; ; attempt++) {
      try { this.db.exec('PRAGMA journal_mode = WAL;'); break; }
      catch (e) { if (!/locked|busy/i.test(e.message) || attempt >= 20) throw e; sleepMs(50 + attempt * 25); }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY,
        project TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        norm TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        files TEXT NOT NULL DEFAULT '',
        importance INTEGER NOT NULL DEFAULT 5,
        created_at INTEGER NOT NULL,
        accessed_at INTEGER NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_mem_project ON memories(project);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_dedupe ON memories(project, norm);
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        content, tags, files, content='memories', content_rowid='id',
        tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS mem_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, tags, files)
        VALUES (new.id, new.content, new.tags, new.files);
      END;
      CREATE TRIGGER IF NOT EXISTS mem_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, tags, files)
        VALUES ('delete', old.id, old.content, old.tags, old.files);
      END;
      CREATE TRIGGER IF NOT EXISTS mem_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, tags, files)
        VALUES ('delete', old.id, old.content, old.tags, old.files);
        INSERT INTO memories_fts(rowid, content, tags, files)
        VALUES (new.id, new.content, new.tags, new.files);
      END;
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS savings (
        id INTEGER PRIMARY KEY,
        project TEXT NOT NULL,
        session TEXT,
        ts INTEGER NOT NULL,
        used INTEGER NOT NULL,
        baseline INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS savings_project_ts ON savings (project, ts);
      CREATE TABLE IF NOT EXISTS cascade_runs (
        id INTEGER PRIMARY KEY,
        project TEXT NOT NULL,
        ts INTEGER NOT NULL,
        tier TEXT NOT NULL,
        pass INTEGER NOT NULL,
        cost REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS read_state (
        session TEXT NOT NULL,
        path TEXT NOT NULL,
        hash TEXT NOT NULL,
        state TEXT NOT NULL,          -- full | stubbed | skeleton
        ts INTEGER NOT NULL,
        PRIMARY KEY (session, path)
      );
      CREATE TABLE IF NOT EXISTS file_summaries (
        project TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        summary TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project, path)
      );
    `);
    this._migrate();
  }

  close() { this.db.close(); }

  _migrate() {
    const cols = this.db.prepare('PRAGMA table_info(savings)').all().map((c) => c.name);
    if (!cols.includes('kind')) this.db.exec("ALTER TABLE savings ADD COLUMN kind TEXT NOT NULL DEFAULT 'context'");
  }

  getKV(k) { return this.db.prepare('SELECT v FROM kv WHERE k = ?').get(k)?.v; }
  setKV(k, v) {
    this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, String(v));
  }
  /** Daily counters per project (kv "count:<name>:<project>:<day>"), for /ctx-holder:status. */
  bump(name) {
    const k = `count:${name}:${this.project}:${new Date().toISOString().slice(0, 10)}`;
    this.setKV(k, Number(this.getKV(k) || 0) + 1);
  }
  counted(name, days = 7) {
    const from = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
    return this.db.prepare('SELECT k, v FROM kv WHERE k LIKE ?').all(`count:${name}:%`)
      .filter((r) => r.k.slice(-10) >= from).reduce((s, r) => s + Number(r.v), 0);
  }

  // ---------- memories ----------

  remember({ content, kind = 'fact', importance = 5, tags = [], files = [] }) {
    content = String(content || '').trim();
    if (!content) throw new Error('content is required');
    if (!KINDS.includes(kind)) throw new Error(`kind must be one of: ${KINDS.join(', ')}`);
    importance = Math.min(10, Math.max(1, Math.round(Number(importance) || 5)));
    const norm = content.toLowerCase().replace(/\s+/g, ' ');
    const now = Date.now();
    const tagStr = [].concat(tags).filter(Boolean).join(' ');
    const fileStr = [].concat(files).filter(Boolean).join(' ');

    const existing = this.db
      .prepare('SELECT id, importance FROM memories WHERE project = ? AND norm = ?')
      .get(this.project, norm);
    if (existing) {
      this.db.prepare(
        `UPDATE memories SET kind = ?, importance = MAX(importance, ?), tags = ?, files = ?,
         accessed_at = ? WHERE id = ?`
      ).run(kind, importance, tagStr, fileStr, now, existing.id);
      return { id: Number(existing.id), updated: true };
    }
    const r = this.db.prepare(
      `INSERT INTO memories (project, kind, content, norm, tags, files, importance, created_at, accessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(this.project, kind, content, norm, tagStr, fileStr, importance, now, now);
    return { id: Number(r.lastInsertRowid), updated: false };
  }

  forget(id) {
    const r = this.db.prepare('DELETE FROM memories WHERE id = ? AND project = ?').run(id, this.project);
    return r.changes > 0;
  }

  /** Turn free text into a safe FTS5 OR-query. */
  static ftsQuery(text) {
    const terms = [...new Set(
      String(text || '').toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || []
    )].filter((t) => !STOPWORDS.has(t)).slice(0, 24);
    return terms.length ? terms.map((t) => `"${t}"`).join(' OR ') : null;
  }

  /**
   * Ranked recall packed into a token budget.
   * minRelevance (0..1) drops weak keyword matches; used by the prompt hook.
   */
  recall({ query, limit = 8, tokenBudget = 800, kinds, minRelevance = 0, touch = true } = {}) {
    const q = Store.ftsQuery(query);
    if (!q) return [];
    const rows = this.db.prepare(
      `SELECT m.*, bm25(memories_fts, 1.0, 0.5, 0.5) AS bm
       FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
       WHERE memories_fts MATCH ? AND m.project = ?
       ORDER BY bm LIMIT 50`
    ).all(q, this.project);
    if (!rows.length) return [];

    // bm25 is negative; more negative = better. Normalise to 0..1.
    const best = Math.min(...rows.map((r) => r.bm));
    const now = Date.now();
    const scored = rows
      .filter((r) => !kinds || !kinds.length || kinds.includes(r.kind))
      .map((r) => {
        const rel = best < 0 ? r.bm / best : 1;
        const hours = (now - r.accessed_at) / 3.6e6;
        const rec = Math.pow(RECENCY_DECAY_PER_HOUR, hours);
        const imp = r.importance / 10;
        return { ...r, rel, score: WEIGHTS.rel * rel + WEIGHTS.rec * rec + WEIGHTS.imp * imp };
      })
      .filter((r) => r.rel >= minRelevance)
      .sort((a, b) => b.score - a.score);

    const out = [];
    let used = 0;
    for (const r of scored) {
      const cost = estimateTokens(formatMemory(r)) + 2;
      if (used + cost > tokenBudget) continue;
      out.push(r);
      used += cost;
      if (out.length >= limit) break;
    }
    if (touch && out.length) {
      const stmt = this.db.prepare(
        'UPDATE memories SET accessed_at = ?, access_count = access_count + 1 WHERE id = ?'
      );
      for (const r of out) stmt.run(now, r.id);
    }
    return out;
  }

  /** Highest-value memories for a session brief: importance then recency, within budget. */
  brief({ tokenBudget = 600, limit = 15 } = {}) {
    // Plans are long; the brief points to the latest one instead (latestPlan) and recall finds them.
    const rows = this.db.prepare(
      `SELECT * FROM memories WHERE project = ? AND kind != 'plan'
       ORDER BY importance DESC, accessed_at DESC LIMIT 100`
    ).all(this.project);
    const out = [];
    let used = 0;
    for (const r of rows) {
      const cost = estimateTokens(formatMemory(r)) + 2;
      if (used + cost > tokenBudget) continue;
      out.push(r);
      used += cost;
      if (out.length >= limit) break;
    }
    return out;
  }

  /** The newest saved plan for this project, if any. */
  latestPlan() {
    return this.db.prepare(`SELECT * FROM memories WHERE project = ? AND kind = 'plan' ORDER BY created_at DESC LIMIT 1`).get(this.project) || null;
  }

  /** Delete all but the newest n memories of a kind in this project. */
  keepNewest(kind, n) {
    this.db.prepare(
      `DELETE FROM memories WHERE project = ? AND kind = ? AND id NOT IN
       (SELECT id FROM memories WHERE project = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT ?)`
    ).run(this.project, kind, this.project, kind, n);
  }

  recent(limit = 10) {
    return this.db.prepare(
      'SELECT * FROM memories WHERE project = ? ORDER BY created_at DESC LIMIT ?'
    ).all(this.project, limit);
  }

  stats() {
    const m = this.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE project = ?').get(this.project);
    const f = this.db.prepare('SELECT COUNT(*) AS n FROM file_summaries WHERE project = ?').get(this.project);
    return { project: this.project, memories: Number(m.n), fileSummaries: Number(f.n) };
  }

  // ---------- savings log (read locally by the hook, status line and CLI; never sent to the model) ----------

  /** One context_for call: tokens returned vs tokens for reading the same files whole. */
  recordSaving({ used, baseline, ts = Date.now(), kind = 'context', session = null }) {
    this.db.prepare('INSERT INTO savings (project, session, ts, used, baseline, kind) VALUES (?, ?, ?, ?, ?, ?)')
      .run(this.project, session, ts, Math.round(used), Math.round(Math.max(baseline, used)), kind);
  }

  // ---------- model cascade outcomes (ctx-holder run) ----------
  recordCascade(attempts) {
    const st = this.db.prepare('INSERT INTO cascade_runs (project, ts, tier, pass, cost) VALUES (?, ?, ?, ?, ?)');
    for (const a of attempts) st.run(this.project, Date.now(), a.tier, a.pass ? 1 : 0, a.costUsd || 0);
  }
  cascadeHistory(limit = 200) {
    return this.db.prepare('SELECT tier, pass, cost FROM cascade_runs WHERE project = ? ORDER BY id DESC LIMIT ?')
      .all(this.project, limit).map((r) => ({ tier: r.tier, pass: !!r.pass, costUsd: r.cost }));
  }

  // ---------- per-session read state (read guard) ----------
  getReadState(session, path) {
    return this.db.prepare('SELECT * FROM read_state WHERE session = ? AND path = ?').get(session, path);
  }
  setReadState(session, path, hash, state) {
    this.db.prepare(`INSERT INTO read_state (session, path, hash, state, ts) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session, path) DO UPDATE SET hash = excluded.hash, state = excluded.state, ts = excluded.ts`)
      .run(session, path, hash, state, Date.now());
  }
  /** After compaction or /clear the earlier reads are gone from context: forget them. */
  resetReadState(session) {
    this.db.prepare('DELETE FROM read_state WHERE session = ?').run(session);
    this.db.prepare('DELETE FROM read_state WHERE ts < ?').run(Date.now() - 7 * 864e5); // housekeeping
  }

  /** Newest row recorded in the last `withinMs`, if any; tags it with the session id. */
  claimLatestSaving(session, withinMs = 120_000) {
    const r = this.db.prepare(
      "SELECT * FROM savings WHERE project = ? AND session IS NULL AND kind = 'context' AND ts >= ? ORDER BY id DESC LIMIT 1"
    ).get(this.project, Date.now() - withinMs);
    if (r && session) this.db.prepare('UPDATE savings SET session = ? WHERE id = ?').run(session, r.id);
    return r;
  }

  /** Totals for this project; filter by `since` (ms epoch) and/or `session`. */
  savingsTotal({ since = 0, session = null, allProjects = false } = {}) {
    const where = ['ts >= ?']; const args = [since];
    if (!allProjects) { where.push('project = ?'); args.push(this.project); }
    if (session) { where.push('session = ?'); args.push(session); }
    const r = this.db.prepare(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(used),0) AS used, COALESCE(SUM(baseline),0) AS baseline FROM savings WHERE ${where.join(' AND ')}`
    ).get(...args);
    const calls = Number(r.calls), used = Number(r.used), baseline = Number(r.baseline);
    return { calls, used, baseline, saved: baseline - used, pct: baseline ? (baseline - used) / baseline : 0 };
  }

  // ---------- file summaries (RAPTOR-style leaves; directories roll them up) ----------

  _rel(p) {
    const abs = isAbsolute(p) ? p : join(this.project, p);
    return relative(this.project, abs) || '.';
  }

  _hash(absPath) {
    return createHash('sha256').update(readFileSync(absPath)).digest('hex');
  }

  setFileSummary(path, summary) {
    const rel = this._rel(path);
    const abs = join(this.project, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`not a file: ${rel}`);
    this.db.prepare(
      `INSERT INTO file_summaries (project, path, sha256, summary, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project, path) DO UPDATE SET sha256 = excluded.sha256,
         summary = excluded.summary, updated_at = excluded.updated_at`
    ).run(this.project, rel, this._hash(abs), String(summary).trim(), Date.now());
    return rel;
  }

  /**
   * File: its summary + whether it is stale (file changed since summarised).
   * Directory: every stored summary underneath it (a cheap map of that subtree).
   */
  getFileSummary(path) {
    const rel = this._rel(path);
    const abs = join(this.project, rel);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      const prefix = rel === '.' ? '' : rel.replace(/\/$/, '') + '/';
      const rows = this.db.prepare(
        `SELECT path, summary, sha256 FROM file_summaries
         WHERE project = ? AND (? = '' OR substr(path, 1, length(?)) = ?) ORDER BY path`
      ).all(this.project, prefix, prefix, prefix);
      return {
        type: 'directory', path: rel,
        entries: rows.map((r) => ({ path: r.path, summary: r.summary, stale: this._isStale(r) })),
      };
    }
    const row = this.db.prepare(
      'SELECT path, summary, sha256 FROM file_summaries WHERE project = ? AND path = ?'
    ).get(this.project, rel);
    if (!row) return { type: 'file', path: rel, summary: null };
    return { type: 'file', path: rel, summary: row.summary, stale: this._isStale(row) };
  }

  _isStale(row) {
    const abs = join(this.project, row.path);
    if (!existsSync(abs)) return true;
    try { return this._hash(abs) !== row.sha256; } catch { return true; }
  }
}

export function formatMemory(r) {
  const files = r.files ? ` [${r.files}]` : '';
  return `#${r.id} (${r.kind}, imp ${r.importance})${files}: ${r.content}`;
}
