// Prompt pointers: "fix the login timeout" names no file, so Claude spends its first calls
// searching. This turns the request into a short list of files to open first, with the matching
// functions and their line numbers. Paths and names only, never code: ~100 tokens, no AI.
// Used by the UserPromptSubmit hook. Benchmark: bench/pointers.mjs.
import { execFileSync } from 'node:child_process';
import { basename, extname, dirname } from 'node:path';
import { codeTerms } from './frugal/tokenize.mjs';
import { TUNED_WEIGHTS } from './frugal/index.mjs';

export const MAX_FILES = 5;
const MIN_SHARE = 0.4; // a file scoring under this share of the best one is noise

/** Files of the index that the request already names, by path or by file name with its extension. */
export function namedFiles(paths, query) {
  const q = query.toLowerCase();
  const word = (s) => new RegExp(`(^|[\\s"'\`(@/])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s"'\`):,.?!#])`).test(q);
  return paths.filter((p) => { const l = p.toLowerCase(), b = basename(l); return extname(b) && q.includes(b) && (word(l) || word(b)); });
}

/** Requests that are not a code task: slash commands, shell escapes, thanks, "yes, go on". */
export function looksLikeTask(query) {
  const q = query.trim();
  if (!q || /^[/!#]/.test(q)) return false;
  if (/^(yes|no|ok(ay)?|sure|thanks?|thank you|continue|go (on|ahead)|carry on|stop|perfect|great)\b.{0,30}$/i.test(q)) return false;
  return codeTerms(q).length >= 2;
}

/** The functions of a file that share words with the request, best first. */
function matching(blob, terms, n = 3) {
  const seen = new Set();
  return (blob.parsed?.defs || [])
    .map((d) => ({ name: d.name, line: d.start + 1, hits: new Set(codeTerms(String(d.name)).filter((t) => terms.has(t))).size }))
    .filter((d) => d.hits && !seen.has(d.name) && seen.add(d.name))
    .sort((a, b) => b.hits - a.hits).slice(0, n);
}

/**
 * Returns {files, text} or null when there is nothing worth saying (not a task, or the request
 * already names its file).
 * testsOf: optional (path) => a test file for it, or null.
 */
export function pointers(idx, query, { weights = TUNED_WEIGHTS, max = MAX_FILES, testsOf = null } = {}) {
  if (!looksLikeTask(query) || idx.blobs.size < 3) return null;
  if (namedFiles([...idx.blobs.keys()], query).length) return null;
  const ranking = idx.rank(query, weights);
  if (!ranking.length || !(ranking[0][1] > 0)) return null;
  const terms = new Set(codeTerms(query));
  // Is this about the code at all? The best file must share a word with the request in its path or
  // definitions, or two different words in its text ("write a haiku about weather" shares neither).
  const tf = idx.blobs.get(ranking[0][0]).tf;
  const inNames = [...terms].some((t) => tf.path.has(t) || tf.defs.has(t));
  if (!inNames && [...terms].filter((t) => tf.text.has(t)).length < 2) return null;
  const top = ranking.filter(([, s]) => s >= ranking[0][1] * MIN_SHARE).slice(0, max).map(([p]) => p);
  const lines = top.map((p) => {
    const m = matching(idx.blobs.get(p), terms);
    const t = testsOf?.(p);
    return `- ${p}` + (m.length ? `: ${m.map((d) => `${d.name} (line ${d.line})`).join(', ')}` : '') + (t ? ` · test: ${t}` : '');
  });
  return { files: top, text: `Likely files for this request, best guess first (from ctx-holder's local index; open these before searching, and ignore them if they don't fit):\n${lines.join('\n')}` };
}

/** (path) => the test file that goes with it by name (login.ts -> login.test.ts, test_login.py), or null. */
export function testFinder(root) {
  let byName = null;
  const key = (p) => basename(p, extname(p)).toLowerCase();
  return (p) => {
    if (!byName) {
      byName = new Map();
      let list = [];
      try { list = execFileSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard'], { maxBuffer: 1 << 28 }).toString().split('\n'); } catch { /* not a repo */ }
      for (const t of list) {
        const m = key(t).match(/^test_(.+)$|^(.+?)(?:\.(?:test|spec)|_test|_spec)$/);
        if (!m) continue;
        const k = m[1] || m[2];
        byName.set(k, [...(byName.get(k) || []), t]);
      }
    }
    // several with the same name: the one whose folder shares most of the path, or none if unclear
    const c = byName.get(key(p)) || [];
    if (c.length < 2) return c[0] || null;
    const parts = dirname(p).split('/');
    const near = (t) => dirname(t).split('/').filter((x) => parts.includes(x)).length;
    const best = c.map((t) => [near(t), t]).sort((a, b) => b[0] - a[0]);
    return best[0][0] > best[1][0] ? best[0][1] : null;
  };
}
