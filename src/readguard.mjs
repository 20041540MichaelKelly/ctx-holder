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
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { priceOf } from './pricing.mjs';
import { parseFile } from './frugal/parse.mjs';
import { unitize } from './frugal/pack.mjs';
import { codeTerms, termFreq, estimateTokens } from './frugal/tokenize.mjs';

const PARSEABLE = /\.(m|c)?jsx?$|\.tsx?$|\.py$|\.go$|\.(java|kt|kts|cs|rs|swift|php|scala|c|cc|cpp|cxx|h|hh|hpp)$/;
const TEXT = /\.(m|c)?jsx?$|\.tsx?$|\.py$|\.go$|\.(rs|java|kt|cs|rb|php|swift|c|cc|cpp|h|hpp|scala|sh|sql|ya?ml|json|toml|md|txt|css|scss|html|vue|svelte)$/i;

export const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/** What the model sees for a Read: Claude Code numbers the content lines from 1. */
const numberedTokens = (content) => estimateTokens(content.split('\n').map((l, i) => `${i + 1}\t${l}`).join('\n'));

/**
 * Skeleton of one file conditioned on a task.
 * keepRatio: the most of the file's tokens the view may use (bodies are added best-first).
 *
 * Returns {content, shown, tokens, full, opened, hidden}. `content` goes into the Read result's
 * file.content, which Claude Code numbers 1, 2, 3, … itself, so shown lines cannot keep their
 * real numbers. Instead every gap is one line that names the hidden lines' real range, the
 * offset/limit that shows them, and the real number of the next line shown.
 * `shown`: 0-based line numbers of the file that appear verbatim.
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
    const out = [], shown = new Set();
    let i = 0;
    while (i < u.lines.length) {
      const c = u.owner[i];
      if (c >= 0 && !open.has(c)) {
        let j = i; while (j + 1 < u.lines.length && u.owner[j + 1] === c) j++;
        const n = j - i + 1;
        const what = /^lines \d/.test(u.chunks[c].name) ? '' : ` ${u.chunks[c].name}`;
        out.push(`⋯ hidden${what}: lines ${i + 1}-${j + 1} (offset=${i + 1} limit=${n})`);
        i = j + 1;
      } else { out.push(u.lines[i]); shown.add(i); i++; }
    }
    return { content: out.join('\n'), shown };
  };
  let best = render();
  for (const c of order) {
    open.add(c);
    const next = render();
    if (numberedTokens(next.content) > full * keepRatio) { open.delete(c); continue; }
    best = next;
  }
  return { content: best.content, shown: best.shown, tokens: numberedTokens(best.content), full, opened: open.size, hidden: u.chunks.length - open.size };
}

/**
 * Where the conversation stands, from its transcript: the prompt size of the latest API call
 * (input + cache writes + cache reads, in real tokens), its model, and how many calls so far.
 */
export function promptState(transcriptPath) {
  let text;
  try { if (!transcriptPath || statSync(transcriptPath).size > 64e6) return null; text = readFileSync(transcriptPath, 'utf8'); } catch { return null; }
  const ids = new Set(text.match(/"id":"msg_[A-Za-z0-9]+"/g) || []);
  const lines = text.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 400; i--) {
    if (!lines[i].includes('"usage"')) continue;
    try {
      const m = JSON.parse(lines[i]).message;
      if (!m?.usage || m.model === '<synthetic>') continue;
      const u = m.usage;
      return { prefix: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), model: m.model, calls: ids.size };
    } catch { /* partial line */ }
  }
  return null;
}

// From the read guard benchmark at 3,000 tokens (bench/results/readguard-3000.json): follow-up reads
// per outlined file, and the share of the full file they bring back. Outline sizes are in estimated tokens (characters / 4); 3
// characters per real token is the most conservative tool-output figure measured (PAPER.md 5.10).
const FOLLOW_UPS = 0.8, FOLLOW_UP_SHARE = 0.058, CHARS_PER_TOKEN = 3, CALL_OUTPUT = 60;

/**
 * Does an outline lower the bill here? The cost model of PAPER.md section 6:
 *   S (w + r T) > E (r P + o c)
 * S: real tokens kept out of context, T: turns left (estimated as the turns so far, the median
 * guess for a process of unknown length), P: current prompt, E: follow-up reads, c: their output
 * tokens; w, r, o: cache-write, cache-read and output prices relative to base input.
 * Unknown model or no transcript: yes (the guard's behaviour before this check).
 */
export function outlinePays({ full, outline, state, env = process.env, planSwitch = false }) {
  if (env.CTX_HOLDER_GUARD_COST_AWARE === '0' || !state) return true;
  const p = priceOf(state.model);
  if (!p) return true;
  const S = Math.max(0, full - outline - FOLLOW_UP_SHARE * full) * (4 / CHARS_PER_TOKEN);
  const T = Math.min(50, state.calls);
  const w = p.w5m / p.in, r = p.read / p.in, o = p.out / p.in;
  // Planning under opusplan: when the plan is approved the conversation moves to Sonnet, whose
  // cache starts empty, so every token in context is written once more at Sonnet's cache-write
  // price and then read on each building turn (T again as the guess), all in Opus-input units.
  let after = 0;
  if (planSwitch) { const q = priceOf(env.ANTHROPIC_DEFAULT_SONNET_MODEL || 'sonnet'); if (q) after = (q.w5m + q.read * T) / p.in; }
  return S * (w + r * T + after) > FOLLOW_UPS * (r * state.prefix + o * CALL_OUTPUT);
}

/**
 * Will approving this plan move the conversation to another model (opusplan)? Planning on Opus
 * suggests it, unless the configured model is plainly Opus. A wrong guess only makes outlines
 * slightly more likely, which was the guard's behaviour before it weighed costs at all.
 */
export function planSwitchLikely(permissionMode, model, env = process.env) {
  if (permissionMode !== 'plan' || !/opus/i.test(model || '')) return false;
  let configured = env.ANTHROPIC_MODEL || '';
  if (!configured) {
    try { configured = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8')).model || ''; } catch { /* none */ }
  }
  return !/^(opus|claude-opus)/i.test(configured);
}

/**
 * Decide what Claude should see for a Read.
 * Returns { output, used, baseline, kind } or null to leave the result untouched.
 * store: has getReadState/setReadState. env: thresholds. getState: () => promptState(...), called only when an outline is possible.
 */
export function guardRead({ session, filePath, relPath, input, text, task, store, env = process.env, getState = null }) {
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

  // 2) first full read of a large parseable file (outline)
  const min = Number(env.CTX_HOLDER_SKELETON_TOKENS ?? 3000);
  const firstLook = !prev; // once Claude has seen a file in this session, later versions come back in full
  if (min > 0 && firstLook && full >= min && PARSEABLE.test(filePath)) {
    const v = skeletonView(relPath, text, task);
    const state = v && v.tokens < full * 0.7 ? getState?.() : null;
    if (v && v.tokens < full * 0.7 && outlinePays({ full, outline: v.tokens, state, env, planSwitch: planSwitchLikely(input.permissionMode, state?.model, env) })) {
      store.setReadState(session, filePath, h, 'skeleton');
      const header = `⋯ [ctx-holder] ${relPath} is large (${lines} lines, ~${full} tokens), so this is an outline (~${v.tokens} tokens). ` +
        `Shown lines are verbatim but numbered within this outline, not the file: each "⋯ hidden" line gives the real file lines it stands for, ` +
        `and the shown lines after it continue from the line after that range. ` +
        `${v.hidden} bodies are hidden` + (v.opened ? `, ${v.opened} matching your request are shown` : '') +
        `. Read with the offset/limit given for a hidden body, or Read the whole file again to get all of it. The first line shown is line 1.`;
      const output = header + '\n' + v.content;
      return { output, used: numberedTokens(output), baseline: full, kind: 'skeleton' };
    }
  }

  // 3) pass through: Claude now has the full text
  store.setReadState(session, filePath, h, 'full');
  return null;
}
