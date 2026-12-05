// Read guard: shrinks what Claude Code's built-in Read tool puts into context, with no AI.
// Runs from a PostToolUse hook and replaces the tool result via `updatedToolOutput`.
//
//  1. Re-read of an unchanged file (same session, since the last compaction or /clear):
//     a one-line note instead of the whole file again. Claude Code stopped doing this itself
//     in v2.1.317. Only one note per file version: if Claude reads it again, it gets the file.
//  2. First full read of a large source file: a skeleton with real line numbers, every
//     signature, and the bodies that match the user's current request. Hidden bodies say
//     which offset/limit shows them. Reading the whole file again returns it in full.
//
// Shown lines are verbatim, so edits anchored on them still apply. Partial reads
// (offset/limit) are never touched.
import { createHash } from 'node:crypto';
import { parseFile } from './frugal/parse.mjs';
import { unitize } from './frugal/pack.mjs';
import { codeTerms, termFreq, estimateTokens } from './frugal/tokenize.mjs';

const PARSEABLE = /\.(m|c)?jsx?$|\.tsx?$|\.py$|\.go$|\.(java|kt|kts|cs|rs|swift|php|scala|c|cc|cpp|cxx|h|hh|hpp)$/;
const TEXT = /\.(m|c)?jsx?$|\.tsx?$|\.py$|\.go$|\.(rs|java|kt|cs|rb|php|swift|c|cc|cpp|h|hpp|scala|sh|sql|ya?ml|json|toml|md|txt|css|scss|html|vue|svelte)$/i;

export const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/** Claude Code's compact Read format: line number, tab, text. */
const numbered = (lines, from = 0) => lines.map((l, i) => `${from + i + 1}\t${l}`);

/**
 * Skeleton of one file conditioned on a task.
 * keepRatio: the most of the file's tokens the view may use (bodies are added best-first).
 */
export function skeletonView(path, text, task, { keepRatio = 0.5 } = {}) {
  const parsed = parseFile(path, text);
  const u = unitize(parsed);
  if (!u.chunks.length) return null;
  const full = estimateTokens(text);
  const q = [...new Set(codeTerms(task || ''))];
  // idf over this file's chunks: terms in every body tell nothing
  const tfs = u.chunks.map((c) => termFreq(codeTerms(c.name + ' ' + c.text)));
  const df = new Map();
  for (const tf of tfs) for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  const N = u.chunks.length;
  const score = tfs.map((tf) => {
    let s = 0;
    for (const t of q) { const n = tf.get(t); if (n) s += Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5)) * (n / (n + 1.2)); }
    return s;
  });
  const order = u.chunks.map((c, i) => i).filter((i) => score[i] > 0).sort((a, b) => score[b] - score[a]);
  const open = new Set();
  const render = () => {
    const out = [];
    let i = 0;
    while (i < u.lines.length) {
      const c = u.owner[i];
      if (c >= 0 && !open.has(c)) {
        let j = i; while (j + 1 < u.lines.length && u.owner[j + 1] === c) j++;
        const n = j - i + 1;
        const what = /^lines \d/.test(u.chunks[c].name) ? '' : ` of ${u.chunks[c].name}`;
        out.push(`${i + 1}-${j + 1}\t⋯ ${n} lines${what} hidden (Read offset=${i + 1} limit=${n})`);
        i = j + 1;
      } else { out.push(...numbered([u.lines[i]], i)); i++; }
    }
    return out.join('\n');
  };
  let body = render();
  for (const c of order) {
    open.add(c);
    const next = render();
    if (estimateTokens(next) > full * keepRatio) { open.delete(c); continue; }
    body = next;
  }
  return { body, tokens: estimateTokens(body), full, opened: open.size, hidden: u.chunks.length - open.size };
}

/**
 * Decide what Claude should see for a Read.
 * Returns { output, used, baseline, kind, state } or null to leave the result untouched.
 * store: has getReadState/setReadState. env: thresholds.
 */
export function guardRead({ session, filePath, relPath, input, text, task, store, env = process.env }) {
  if (!session || !filePath || text == null) return null;
  if (input.offset != null || input.limit != null || input.pages != null) return null; // deliberate partial read
  if (!TEXT.test(filePath)) return null;
  const h = sha(text);
  const prev = store.getReadState(session, filePath);
  const full = estimateTokens(text);
  const lines = text.split('\n').length;

  // 1) unchanged re-read
  if (env.CTX_HOLDER_DEDUPE_READS !== '0' && prev && prev.hash === h && prev.state === 'full' && full > 200) {
    store.setReadState(session, filePath, h, 'stubbed');
    const output = `${relPath}: unchanged since you read it earlier in this session (${lines} lines, ~${full} tokens). ` +
      `That earlier Read result is still current, so use it. If it is no longer in your context, Read the file again and you will get the full text.`;
    return { output, used: estimateTokens(output), baseline: full, kind: 'reread' };
  }

  // 2) first full read of a large parseable file
  const min = Number(env.CTX_HOLDER_SKELETON_TOKENS ?? 6000);
  const firstLook = !prev; // once Claude has seen a file in this session, later versions come back in full
  if (min > 0 && firstLook && full >= min && PARSEABLE.test(filePath)) {
    const v = skeletonView(relPath, text, task);
    if (v && v.tokens < full * 0.7) {
      store.setReadState(session, filePath, h, 'skeleton');
      const output = `ctx-holder: ${relPath} is large (${lines} lines, ~${full} tokens), so this is a skeleton (~${v.tokens} tokens): ` +
        `every line shown is verbatim with its real line number; ${v.hidden} bodies are hidden` +
        (v.opened ? ` and ${v.opened} that match your request are shown` : '') +
        `. Read with the offset/limit given to see a hidden body, or Read the whole file again to get all of it.\n\n` + v.body;
      return { output, used: estimateTokens(output), baseline: full, kind: 'skeleton' };
    }
  }

  // 3) pass through: Claude now has the full text
  store.setReadState(session, filePath, h, 'full');
  return null;
}
