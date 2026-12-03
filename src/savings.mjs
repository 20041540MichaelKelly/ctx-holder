// Formatting for the savings display. Shared by the PostToolUse hook, the status line and the CLI.
// Token counts are estimates (characters / 4), the same estimate the packer uses.

export const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
export const fmtPct = (p) => `${Math.round(p * 100)}%`;

/** Optional dollar figure: set CTX_HOLDER_USD_PER_MTOK to your input price per million tokens. */
export function fmtUsd(tokens, env = process.env) {
  const rate = parseFloat(env.CTX_HOLDER_USD_PER_MTOK ?? '');
  if (!Number.isFinite(rate) || rate <= 0) return '';
  const usd = (tokens / 1e6) * rate;
  return usd >= 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(3)}`;
}

export const startOfToday = (now = new Date()) => new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

/** "~7.6k tokens saved (78%)" plus dollars when configured. */
export function savedPhrase(t, env = process.env) {
  const usd = fmtUsd(t.saved, env);
  return `~${fmtTok(t.saved)} tokens saved (${fmtPct(t.pct)})${usd ? ` ≈ ${usd}` : ''}`;
}
