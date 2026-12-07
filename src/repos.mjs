// Which other repositories does Claude Code work in alongside this project?
// Read from what the CLI itself records, so no hook runs on every tool call:
//  - transcripts (~/.claude/projects/<project>/*.jsonl): every tool call's paths (Read, Edit,
//    Write, Grep, Glob, NotebookEdit...), each step's working directory, `cd` and `git -C` in
//    Bash commands, and the session's extra folders (--add-dir, /add-dir);
//  - settings: permissions.additionalDirectories in ~/.claude/settings.json and the project's
//    .claude/settings.json / settings.local.json;
//  - CTX_HOLDER_REPOS: extra paths, separated by the platform's path delimiter.
// Each path is mapped to its git root. Nothing is sent anywhere.
import { readFileSync, readdirSync, statSync, existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute, relative, sep, delimiter } from 'node:path';
import { homedir } from 'node:os';

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
export const encodeProject = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');

const rootCache = new Map();
/** Nearest enclosing directory with a .git entry, or null. */
export function gitRoot(p) {
  if (!p || !isAbsolute(p)) return null;
  let d = p;
  try { if (!statSync(d).isDirectory()) d = dirname(d); } catch { d = dirname(d); }
  const seen = [];
  while (true) {
    if (rootCache.has(d)) { const r = rootCache.get(d); for (const s of seen) rootCache.set(s, r); return r; }
    seen.push(d);
    if (existsSync(join(d, '.git'))) { for (const s of seen) rootCache.set(s, d); return d; }
    const up = dirname(d);
    if (up === d) { for (const s of seen) rootCache.set(s, null); return null; }
    d = up;
  }
}

/** Is `root` a git worktree of the same repository as `primary` (same code, skip it)? */
function sameRepo(root, primary) {
  try {
    const g = join(root, '.git');
    if (statSync(g).isDirectory()) return false;
    const m = readFileSync(g, 'utf8').match(/gitdir:\s*(.+)/);
    return !!m && resolve(root, m[1].trim()).startsWith(join(primary, '.git') + sep);
  } catch { return false; }
}

/** Paths a tool call or record points at. */
function pathsOf(rec) {
  const out = [];
  if (typeof rec.cwd === 'string') out.push(rec.cwd);
  const snap = rec.attachment?.type === 'environment' ? rec.attachment.snapshot : null;
  if (snap) for (const d of snap.additionalWorkingDirectories || []) out.push(typeof d === 'string' ? d : d?.path);
  const content = rec.message?.content;
  if (Array.isArray(content)) for (const b of content) {
    if (b?.type !== 'tool_use' || !b.input) continue;
    const i = b.input;
    for (const k of ['file_path', 'path', 'notebook_path', 'filePath', 'directory']) if (typeof i[k] === 'string') out.push(i[k]);
    if (typeof i.pattern === 'string' && isAbsolute(i.pattern)) out.push(i.pattern.split(/[*?[{]/)[0]);
    if (typeof i.command === 'string') {
      const base = typeof rec.cwd === 'string' ? rec.cwd : null;
      for (const m of i.command.matchAll(/(?:^|&&|;|\|\||\(|\bthen\b)\s*(?:cd|pushd)\s+("[^"]+"|'[^']+'|[^\s;&|)]+)/g)) {
        const t = m[1].replace(/^["']|["']$/g, '').replace(/^~(?=\/|$)/, homedir());
        out.push(isAbsolute(t) ? t : base ? resolve(base, t) : null);
      }
      for (const m of i.command.matchAll(/\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/g)) {
        const t = m[1].replace(/^["']|["']$/g, '').replace(/^~(?=\/|$)/, homedir());
        out.push(isAbsolute(t) ? t : base ? resolve(base, t) : null);
      }
    }
  }
  return out.filter(Boolean);
}

// transcript -> {size, found: Map(root -> lastSeenMs)}; re-read only when a file grows
const scanned = new Map();
function scanTranscript(file) {
  let st; try { st = statSync(file); } catch { return new Map(); }
  const prev = scanned.get(file);
  if (prev && prev.size === st.size) return prev.found;
  const found = new Map(prev?.found || []);
  const from = prev && prev.size < st.size ? prev.offset : 0;
  let text = '';
  try {
    const fd = openSync(file, 'r'); const buf = Buffer.alloc(st.size - from);
    readSync(fd, buf, 0, buf.length, from); closeSync(fd); text = buf.toString('utf8');
  } catch { return found; }
  const lastNl = text.lastIndexOf('\n');
  const usable = lastNl >= 0 ? text.slice(0, lastNl) : '';
  for (const line of usable.split('\n')) {
    if (!line || (!line.includes('"cwd"') && !line.includes('tool_use') && !line.includes('"environment"'))) continue;
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(rec.timestamp || '') || st.mtimeMs;
    for (const p of pathsOf(rec)) {
      const r = gitRoot(p);
      if (r && (found.get(r) || 0) < ts) found.set(r, ts);
    }
  }
  scanned.set(file, { size: st.size, offset: from + (lastNl >= 0 ? Buffer.byteLength(usable, 'utf8') + 1 : 0), found });
  return found;
}

function transcriptFiles(projectDirs, sinceMs) {
  const root = join(claudeDir(), 'projects');
  if (!existsSync(root)) return [];
  const names = new Set(projectDirs.map(encodeProject));
  const out = [];
  const walk = (d, depth) => {
    let list; try { list = readdirSync(d); } catch { return; }
    for (const f of list) {
      const p = join(d, f);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (f.endsWith('.jsonl') && st.mtimeMs >= sinceMs) out.push(p);
    }
  };
  for (const n of names) walk(join(root, n), 0);
  return out;
}

function settingsDirs(project) {
  const out = [];
  for (const f of [join(claudeDir(), 'settings.json'), join(project, '.claude', 'settings.json'), join(project, '.claude', 'settings.local.json')]) {
    try {
      const s = JSON.parse(readFileSync(f, 'utf8'));
      for (const d of s?.permissions?.additionalDirectories || []) {
        const t = String(d).replace(/^~(?=\/|$)/, homedir());
        out.push(isAbsolute(t) ? t : resolve(project, t));
      }
    } catch { /* no such file */ }
  }
  return out;
}

/**
 * Other repos to search alongside `primary` (a git root), most relevant first.
 * Returns [{root, source: 'env'|'settings'|'session', lastSeen}] (max `max`, default 6).
 */
export function discoverRepos(primary, { startDir = process.env.CLAUDE_PROJECT_DIR || process.cwd(), days = Number(process.env.CTX_HOLDER_REPO_DAYS || 14), max = Number(process.env.CTX_HOLDER_MAX_REPOS || 6) } = {}) {
  const home = homedir(), cdir = claudeDir();
  const ok = (r) => r && r !== primary && r !== home && r !== '/' && !r.startsWith(cdir + sep) &&
    !/(^|\/)(ctx-cascade-|ctx-snap-)[^/]*$/.test(r) && !r.startsWith(primary + sep + 'node_modules') && !sameRepo(r, primary);
  const found = new Map(); // root -> {source, lastSeen}
  const add = (r, source, lastSeen) => {
    if (!ok(r)) return;
    const prev = found.get(r);
    if (!prev || (prev.source === 'session' && source !== 'session') || (prev.source === source && prev.lastSeen < lastSeen)) found.set(r, { source, lastSeen });
  };
  for (const p of (process.env.CTX_HOLDER_REPOS || '').split(delimiter).filter(Boolean)) add(gitRoot(resolve(p)), 'env', Infinity);
  for (const p of settingsDirs(primary)) add(gitRoot(p), 'settings', Infinity);
  if (process.env.CTX_HOLDER_SESSION_REPOS !== '0') {
    const since = Date.now() - days * 864e5;
    for (const f of transcriptFiles([...new Set([startDir, primary])], since)) {
      for (const [r, ts] of scanTranscript(f)) if (ts >= since) add(r, 'session', ts);
    }
  }
  const rank = { env: 0, settings: 1, session: 2 };
  return [...found].map(([root, v]) => ({ root, ...v }))
    .sort((a, b) => rank[a.source] - rank[b.source] || b.lastSeen - a.lastSeen)
    .slice(0, max);
}

/** How a file from `root` is labelled next to the main repo's files. */
export function repoPrefix(primary, root) {
  const rel = relative(primary, root);
  const ups = rel.split(sep).filter((s) => s === '..').length;
  return (!isAbsolute(rel) && ups <= 2 ? rel : root).split(sep).join('/') + '/';
}
