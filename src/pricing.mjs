// Claude API prices in USD per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
// (checked 21 December 2026). Override the whole table with CTX_HOLDER_PRICES=/path/to/prices.json.
// in: base input · out: output · w5m / w1h: cache writes · read: cache hits and refreshes
// longCtx: Haiku 5.5 charges a higher rate per request whose prompt is over 100,000 tokens.
import { readFileSync } from 'node:fs';

export const PRICES_CHECKED = '2026-12-21';

const TABLE = {
  'fable-5':   { in: 8, out: 40, w5m: 10, w1h: 16, read: 0.2 },
  'opus-5-5':  { in: 4, out: 20, w5m: 5, w1h: 8, read: 0.2 },
  'sonnet-5-5': { in: 2, out: 10, w5m: 2.5, w1h: 4, read: 0.1 },
  'haiku-5-5': { in: 0.1, out: 0.5, w5m: 0.125, w1h: 0.2, read: 0.01,
    longCtx: { over: 100_000, in: 0.5, out: 2.5, w5m: 0.625, w1h: 1, read: 0.05 } },
  // older models still found in transcripts (prices as billed in the PointFive study, 2026)
  'opus-4':    { in: 5, out: 25, w5m: 6.25, w1h: 10, read: 0.5 },
  'sonnet-5':  { in: 3, out: 15, w5m: 3.75, w1h: 6, read: 0.3 },
  'sonnet-4':  { in: 3, out: 15, w5m: 3.75, w1h: 6, read: 0.3 },
  'haiku-4':   { in: 1, out: 5, w5m: 1.25, w1h: 2, read: 0.1 },
};

let table = TABLE;
if (process.env.CTX_HOLDER_PRICES) {
  try { table = { ...TABLE, ...JSON.parse(readFileSync(process.env.CTX_HOLDER_PRICES, 'utf8')) }; } catch { /* keep defaults */ }
}

/** Aliases people type, mapped to the current model of that family. */
export const ALIASES = { opus: 'opus-5-5', sonnet: 'sonnet-5-5', haiku: 'haiku-5-5', fable: 'fable-5' };

/** Price key for a model id such as claude-opus-5-5-20261001, claude-sonnet-5 or "haiku". */
export function priceKey(model) {
  const m = String(model || '').toLowerCase();
  if (ALIASES[m]) return ALIASES[m];
  if (/fable|mythos/.test(m)) return 'fable-5';
  if (/opus-5/.test(m)) return 'opus-5-5'; // Opus 5.6 costs the same as 5.5
  if (/opus/.test(m)) return 'opus-4';
  if (/sonnet-5-[5-9]/.test(m)) return 'sonnet-5-5'; // Sonnet 5.6 costs the same as 5.5
  if (/sonnet-5/.test(m)) return 'sonnet-5';
  if (/sonnet/.test(m)) return 'sonnet-4';
  if (/haiku-5/.test(m)) return 'haiku-5-5';
  if (/haiku/.test(m)) return 'haiku-4';
  return null;
}

export const priceOf = (model) => table[priceKey(model)] || null;

/**
 * Cost in USD of one API call's usage at a model's prices.
 * usage: {input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens,
 *         cache_creation: {ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}}
 * Returns {total, input, output, write, read} or null for an unknown model.
 */
export function callCost(model, u) {
  let p = priceOf(model);
  if (!p) return null;
  const inTok = u.input_tokens || 0, read = u.cache_read_input_tokens || 0;
  const w = u.cache_creation_input_tokens || 0;
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
  const w5m = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens || 0) : w - w1h;
  if (p.longCtx && inTok + read + w > p.longCtx.over) p = { ...p, ...p.longCtx };
  const parts = {
    input: inTok * p.in,
    output: (u.output_tokens || 0) * p.out,
    write: w5m * p.w5m + w1h * p.w1h,
    read: read * p.read,
  };
  for (const k in parts) parts[k] /= 1e6;
  return { total: parts.input + parts.output + parts.write + parts.read, ...parts };
}
