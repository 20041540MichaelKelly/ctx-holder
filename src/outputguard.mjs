// Command output guard: long Bash output (file listings, recursive searches, test and build logs)
// is shortened before Claude sees it, with the full text saved to a file it can open if needed.
// This is observation masking applied as the output arrives (Lindenbauer et al., 2025).
// Commands that ask for specific content (cat, head, sed -n, git diff …) are left whole unless huge,
// and an identical command with identical output in the same session is not sent twice.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { estimateTokens } from './frugal/tokenize.mjs';

const LOG_CMD = /^(?:npx\s+|bunx\s+)?(?:npm|yarn|pnpm|bun)\s+(?:run\s+\S+|test|t|install|i|ci|build|lint)\b|^(?:python[\d.]*\s+-m\s+)?(?:pytest|tox|nox|unittest|pip3?\s+install|mypy|ruff|flake8|pylint)\b|^go\s+(?:test|build|vet|run|mod)\b|^cargo\s+(?:test|build|check|clippy|run)\b|^(?:make|cmake|ninja|mvn|\.\/mvnw|gradle|\.\/gradlew|tsc|eslint|jest|vitest|mocha|playwright|dotnet\s+(?:test|build)|docker\s+(?:build|compose)|bazel|rspec|bundle\s+exec|phpunit|swift\s+(?:build|test))\b/;
const LIST_CMD = /^(?:find|fd|tree|du|git\s+ls-files|ls\b.*\s-[a-zA-Z]*R)/;
const SEARCH_CMD = /^(?:grep|egrep|rg|ag|ack|git\s+grep)\b/;
const CONTENT_CMD = /^(?:cat|head|tail|sed|less|more|bat|nl|jq|yq|awk|xxd|od|wc|git\s+(?:show|diff|cat-file|blame))\b/;

/** What kind of output a command produces. A pipeline ending in head/tail was limited on purpose. */
export function classify(command) {
  const parts = String(command).split(/\s*(?:&&|\|\||;)\s*/).map((s) => s.trim().replace(/^(?:cd\s+\S+|export\s+\S+|[A-Z_][A-Z0-9_]*=\S*)\s*/g, '').trim()).filter(Boolean);
  if (!parts.length) return 'other';
  const pipeline = parts.at(-1).split(/\s*\|\s*/);
  if (/^(?:head|tail)\b/.test(pipeline.at(-1)) && pipeline.length > 1) return 'limited';
  if (parts.some((p) => LOG_CMD.test(p))) return 'log';
  const first = pipeline[0];
  if (LIST_CMD.test(first)) return 'list';
  if (SEARCH_CMD.test(first)) return /\s-[a-zA-Z]*l\b/.test(first) ? 'list' : 'search';
  if (CONTENT_CMD.test(first)) return 'content';
  return 'other';
}

const IMPORTANT = /\b(?:error|errors|fail|failed|failure|failures|failing|exception|traceback|assert|assertion|panic|fatal|warning|warn|denied|not found|cannot|undefined|expected|received|segfault|timeout|timed out)\b|^E\s|✗|✕|×|FAIL|ERR!|^\s*at\s|^\s*File "/i;
const shape = (l) => l.replace(/\d+(\.\d+)?/g, '#').replace(/\s+/g, ' ').trim();

/** Collapse runs of lines that differ only in numbers (progress bars, timings, counters). */
function collapseRuns(lines) {
  const out = [];
  for (let i = 0; i < lines.length;) {
    let j = i + 1;
    while (j < lines.length && shape(lines[j]) === shape(lines[i])) j++;
    if (j - i > 3) out.push(lines[i], `… ${j - i - 2} similar lines …`, lines[j - 1]);
    else out.push(...lines.slice(i, j));
    i = j;
  }
  return out;
}

function shortenLog(lines) {
  const keep = new Set();
  for (let i = 0; i < Math.min(15, lines.length); i++) keep.add(i);
  for (let i = Math.max(0, lines.length - 40); i < lines.length; i++) keep.add(i);
  // Test-status lines (FAILED/ERROR) are always kept; other flagged lines get context, up to a cap
  const STATUS = /^(?:FAILED|ERROR)\b|\s(?:FAILED|ERROR)(?:\s|$)|^\s*(?:✗|✕|×)|^--- FAIL|^FAIL\b/;
  let flagged = 0;
  for (let i = 0; i < lines.length; i++) {
    if (STATUS.test(lines[i])) { keep.add(i); continue; }
    if (flagged >= 300 || !IMPORTANT.test(lines[i])) continue;
    flagged++;
    for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 3); k++) keep.add(k);
  }
  const out = [];
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i > last + 1) out.push(`… ${i - last - 1} lines …`);
    out.push(lines[i]); last = i;
  }
  if (last < lines.length - 1) out.push(`… ${lines.length - 1 - last} lines …`);
  return collapseRuns(out);
}

function shortenList(lines, { perDir = 10, maxDirs = 150 } = {}) {
  const dirs = new Map();
  for (const l of lines) { const p = l.trim(); if (!p) continue; const d = dirname(p); if (!dirs.has(d)) dirs.set(d, []); dirs.get(d).push(basename(p)); }
  const out = [`${lines.filter((l) => l.trim()).length} entries in ${dirs.size} directories:`];
  let n = 0;
  for (const [d, names] of [...dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (++n > maxDirs) { out.push(`… ${dirs.size - maxDirs} more directories`); break; }
    out.push(`${d}/ (${names.length}): ${names.slice(0, perDir).join(', ')}${names.length > perDir ? `, +${names.length - perDir} more` : ''}`);
  }
  return out;
}

function shortenSearch(lines, { perFile = 5, maxFiles = 60 } = {}) {
  const files = new Map(), loose = [];
  for (const l of lines) {
    const m = l.match(/^([^:\s][^:]*?):(\d+[:-])?/);
    if (m && /[./]/.test(m[1])) { if (!files.has(m[1])) files.set(m[1], []); files.get(m[1]).push(l); } else if (l.trim()) loose.push(l);
  }
  if (!files.size) return null;
  const total = [...files.values()].reduce((s, v) => s + v.length, 0);
  const out = [`${total} matching lines in ${files.size} files:`];
  let n = 0;
  for (const [f, ls] of [...files].sort((a, b) => b[1].length - a[1].length)) {
    if (++n > maxFiles) {
      // the rest by name and count (every file stays visible); past 400, by directory
      const rest = [...files].sort((x, y) => y[1].length - x[1].length).slice(maxFiles);
      out.push(`Other files with matches (${rest.length}), by directory, with match counts:`);
      const byDir = new Map();
      for (const [g, v] of rest.slice(0, 400)) { const d = dirname(g); if (!byDir.has(d)) byDir.set(d, []); byDir.get(d).push(`${basename(g)} (${v.length})`); }
      for (const [d, names] of byDir) out.push(`  ${d}/: ${names.join(', ')}`);
      const dirs = new Map(); for (const [g, v] of rest.slice(400)) dirs.set(dirname(g), (dirs.get(dirname(g)) || 0) + v.length);
      if (dirs.size) out.push(`  and more matches in ${[...dirs].map(([d, c]) => `${d}/ (${c})`).join(', ')}`);
      break;
    }
    out.push(...ls.slice(0, perFile).map((l) => (l.length > 300 ? l.slice(0, 300) + ' …' : l)));
    if (ls.length > perFile) out.push(`  (+${ls.length - perFile} more in ${f})`);
  }
  if (loose.length) out.push(...loose.slice(0, 20));
  return out;
}

function shortenOther(lines) {
  if (lines.length <= 200) return null;
  return collapseRuns([...lines.slice(0, 80), `… ${lines.length - 160} lines …`, ...lines.slice(-80)]);
}

/**
 * Shorten `text` produced by `command`. Returns { text, kind } or null when it should go through.
 * minTokens: outputs smaller than this pass; content commands pass below hugeTokens.
 */
export function shorten(command, text, { minTokens = 2000, hugeTokens = 12000 } = {}) {
  const tokens = estimateTokens(text);
  if (tokens < minTokens) return null;
  const kind = classify(command);
  if ((kind === 'content' || kind === 'limited') && tokens < hugeTokens) return null;
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  // a few very long lines (minified code, JSON): cut the lines themselves
  if (lines.length < 40) {
    const cut = lines.map((l) => (l.length > 2000 ? `${l.slice(0, 1000)} … [${l.length - 1500} characters] … ${l.slice(-500)}` : l));
    const t = cut.join('\n');
    return estimateTokens(t) < tokens * 0.6 ? { text: t, kind } : null;
  }
  const out = kind === 'log' ? shortenLog(lines) : kind === 'list' ? shortenList(lines) : kind === 'search' ? shortenSearch(lines) || shortenOther(lines) : shortenOther(lines);
  if (!out) return null;
  const t = out.join('\n');
  return estimateTokens(t) < tokens * 0.6 ? { text: t, kind } : null;
}

/**
 * For output too long for Claude Code to show (it keeps the full text in a file and shows Claude
 * only the first 2KB): the most useful part, first and within `budget` characters. For a test or
 * build log, the summary and the failures; for a search, the files and how many matches each;
 * for a listing, the directories; otherwise the first and last lines.
 */
export function digest(command, text, budget = 1800) {
  const kind = classify(command);
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.trim());
  const out = [];
  let used = 0;
  const add = (l) => { const x = l.length > 240 ? l.slice(0, 240) + ' …' : l; if (used + x.length + 1 > budget) return false; out.push(x); used += x.length + 1; return true; };
  if (kind === 'log' || kind === 'other' || kind === 'content' || kind === 'limited') {
    const summary = lines.filter((l) => /^=+ .*\b(passed|failed|error)/i.test(l) || /^(Tests?|Test Suites|Ran \d+ tests?|FAILED \(|OK\b|ok\s+\S+\s+[\d.]+s|FAIL\s+\S+|PASS\b|BUILD (SUCCESS|FAILED)|error\[|\d+ (passing|failing|pending))/.test(l.trim()));
    const status = [...new Set(lines.filter((l) => /^(FAILED|ERROR)\b|\s(FAILED|ERROR)$|^--- FAIL|^\s*(✗|✕|×)/.test(l)))];
    const errors = lines.filter((l) => /^E\s|Error:|Exception:|error:|^\s*at\s|panic:/.test(l));
    if (summary.length || status.length || errors.length) {
      add(`${lines.length} lines; the summary and failures first:`);
      for (const l of summary.slice(-6)) add(l);
      for (const l of status) if (!add(l)) break;
      for (const l of errors.slice(0, 40)) if (!add(l)) break;
    } else {
      add(`${lines.length} lines; first and last:`);
      for (const l of lines.slice(0, 12)) add(l);
      add('…');
      for (const l of lines.slice(-12)) add(l);
    }
  } else if (kind === 'search') {
    const files = new Map();
    for (const l of lines) { const m = l.match(/^([^:\s][^:]*?):\d+[:-]/) || l.match(/^([^:\s][^:]*?):/); if (m) files.set(m[1], (files.get(m[1]) || 0) + 1); }
    add(`${lines.length} matching lines in ${files.size} files (matches per file):`);
    for (const [f, n] of [...files].sort((x, y) => y[1] - x[1])) if (!add(`${f} (${n})`)) { add(`… and ${files.size - out.length + 1} more files`); break; }
  } else {
    const dirs = new Map();
    for (const l of lines) { const d = dirname(l.trim()); dirs.set(d, (dirs.get(d) || 0) + 1); }
    add(`${lines.length} entries in ${dirs.size} directories (entries per directory):`);
    for (const [d, n] of [...dirs].sort((x, y) => y[1] - x[1])) if (!add(`${d}/ (${n})`)) { add('… more directories'); break; }
  }
  return out.join('\n');
}

export const OUT_DIR = () => process.env.CTX_HOLDER_OUTPUT_DIR || join(homedir(), '.ctx-holder', 'outputs');

/** Keep the full output where Claude can read it; drop saved outputs older than three days. */
export function saveFull(session, text) {
  const base = OUT_DIR();
  const dir = join(base, String(session || 'session').replace(/[^\w.-]/g, '_'));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${Date.now()}-${createHash('sha1').update(text).digest('hex').slice(0, 8)}.txt`);
  writeFileSync(file, text);
  try {
    for (const d of readdirSync(base)) { const p = join(base, d); if (Date.now() - statSync(p).mtimeMs > 3 * 864e5) rmSync(p, { recursive: true, force: true }); }
  } catch { /* best effort */ }
  return file;
}

export const outputHash = (command, text) => createHash('sha1').update(command + '\0' + text).digest('hex');
