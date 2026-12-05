// Tokenisation for code retrieval. No models: identifier splitting (Enslen et al. 2009),
// a light suffix stemmer and a stop list of English function words + language keywords.

const STOP = new Set((
  // English function words
  'a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its ' +
  'me my no not of on or our she so than that the their them then there these they this those to too was we were what ' +
  'when where which who whom why will with would you your also just only very via per etc use used using make makes ' +
  // keywords shared by JS/TS/Python/Go
  'function const let var return else while import export default class new this self def func package type struct ' +
  'interface public private protected static void null nil none undefined true false async await try catch except ' +
  'finally raise throw throws yield lambda elif pass break continue switch case go defer chan range require module ' +
  'exports extends implements instanceof typeof keyof readonly enum declare namespace abstract override get set'
).split(/\s+/));

/** Split an identifier into words: getHTTPResponse2 -> get http response 2; foo_bar-baz -> foo bar baz. */
export function splitIdentifier(id) {
  return id
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** Very light English suffix stripping, applied identically to queries and documents. */
export function stem(w) {
  if (w.length <= 3 || /\d/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

const IDENT = /[A-Za-z_$][A-Za-z0-9_$]*/g;

/**
 * Code-aware terms: each identifier contributes its whole (lower-cased) form when it has
 * several parts, plus each stemmed part. Stop words and 1-char terms are dropped.
 */
const MEMO = new Map(); // identifier -> its terms; identifiers repeat a lot, so this is most of the speed-up
const MEMO_MAX = 500_000;

function identTerms(id) {
  let t = MEMO.get(id);
  if (t) return t;
  t = [];
  const parts = splitIdentifier(id);
  if (parts.length > 1) {
    const whole = parts.join('');
    if (whole.length > 2 && !STOP.has(whole)) t.push(whole);
  }
  for (const p of parts) {
    if (p.length < 2 || STOP.has(p)) continue;
    t.push(stem(p));
  }
  if (MEMO.size >= MEMO_MAX) MEMO.clear();
  MEMO.set(id, t);
  return t;
}

export function codeTerms(text) {
  const out = [];
  const ids = String(text || '').match(IDENT) || [];
  for (const id of ids) for (const t of identTerms(id)) out.push(t);
  return out;
}

/** Term frequencies straight from text, without building the intermediate term list. */
export function codeTermFreq(text) {
  const m = new Map();
  const ids = String(text || '').match(IDENT) || [];
  for (const id of ids) for (const t of identTerms(id)) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

/** The deliberately plain tokenizer used by SWE-bench-style BM25 baselines. */
export function plainTerms(text) {
  return (String(text || '').toLowerCase().match(/[a-z0-9_]+/g) || []).filter((t) => t.length >= 2);
}

/** Identifiers as written (for evidence matching), minus keywords and very short names. */
export function rawIdentifiers(text) {
  const out = new Set();
  for (const id of String(text || '').match(IDENT) || []) {
    if (id.length < 3 || STOP.has(id.toLowerCase())) continue;
    out.add(id);
  }
  return out;
}

/** Same estimator as the memory store: ~4 characters per token. */
export const estimateTokens = (s) => Math.ceil((s || '').length / 4);

export function termFreq(terms) {
  const m = new Map();
  for (const t of terms) m.set(t, (m.get(t) || 0) + 1);
  return m;
}
