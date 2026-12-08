// Budgeted context packing.
//  - skeletons: signatures + one-line doc summaries, leaf bodies replaced by "⋯ n lines"
//  - query-conditioned elision: bodies are separate knapsack items valued by query match
//  - greedy multiple-choice knapsack by value per token (classic ratio greedy)
//  - optional gzip line pruning: drop lines that add almost no compressed information
import { deflateRawSync } from 'node:zlib';
import { estimateTokens } from './tokenize.mjs';

const MAX_TOP_RUN = 12; // longer runs of top-level code become elidable pseudo-chunks

/**
 * Split a parsed file into a skeleton and elidable chunks.
 * Returns { path, chunks:[{id,name,from,to,text}], lineChunk:Int32Array, keepDoc:Set }.
 */
export function unitize(parsed) {
  const { lines, defs, lang, path } = parsed;
  const owner = new Int32Array(lines.length).fill(-1);
  const chunks = [];
  const keepDoc = new Set();
  for (const d of defs) {
    if (d.children.length) continue;
    const from = d.sigEnd + 1;
    const to = lang === 'py' ? d.end : d.end - 1;
    if (to - from + 1 < 2) continue; // tiny bodies stay in the skeleton
    // keep a one-line summary if the body opens with a docstring or comment
    const first = lines[from]?.trim() || '';
    if (/^("""|'''|\/\/|#|\/\*|\*)/.test(first)) keepDoc.add(from);
    const id = chunks.length;
    chunks.push({ id, name: d.name, from, to });
    for (let i = from; i <= to; i++) if (!keepDoc.has(i)) owner[i] = id;
  }
  // long runs of non-definition lines (module code, big literals, test bodies)
  let runStart = -1;
  const flush = (end) => {
    if (runStart < 0) return;
    const len = end - runStart;
    if (len > MAX_TOP_RUN) {
      const from = runStart + 3, to = end - 1, id = chunks.length;
      chunks.push({ id, name: `lines ${from + 1}-${to + 1}`, from, to });
      for (let i = from; i <= to; i++) owner[i] = id;
    }
    runStart = -1;
  };
  for (let i = 0; i < lines.length; i++) {
    const free = owner[i] < 0 && !defs.some((d) => i >= d.start && i <= d.sigEnd);
    if (free) { if (runStart < 0) runStart = i; } else flush(i);
  }
  flush(lines.length);
  for (const c of chunks) {
    const body = [];
    for (let i = c.from; i <= c.to; i++) if (owner[i] === c.id) body.push(lines[i]);
    c.lines = body;
    c.text = body.join('\n');
    c.cost = Math.max(1, estimateTokens(c.text) - 4);
  }
  return { path, lines, owner, chunks };
}

/** A chunk's body after optional pruning, and its token cost (cached per prune setting). */
function chunkBody(c, prune) {
  if (!prune) return { lines: c.lines, cost: c.cost };
  const key = `p${prune.minGain}`;
  if (!c[key]) {
    const kept = pruneLines(c.lines, prune.minGain, prune.keepRe);
    c[key] = { lines: kept, cost: Math.max(1, estimateTokens(kept.join('\n')) - 4) };
  }
  return c[key];
}

/** Bytes a line adds to a deflate stream given the preceding window: a model-free surprisal. */
export function lineInfo(window, line) {
  const a = deflateRawSync(Buffer.from(window), { level: 9 }).length;
  const b = deflateRawSync(Buffer.from(window + '\n' + line), { level: 9 }).length;
  return b - a;
}

/** Lines pruning never drops: definitions, exports, returns and raises (used by bench and the live tool). */
export const KEEP_LINES = /^\s*(def |class |func |function |export |return\b|raise\b|throw\b)/;

const STRUCTURAL =/^\s*([\])}>]+[;,)]*|\/\*\*?|\*\/)\s*$/; // closers and comment fences carry structure for ~1 token: always kept

/** Drop blank lines, and (if minGain > 0) lines that add < minGain compressed bytes. */
const PRUNED = new Map(); // memo: the same chunk is often packed again in later calls
export function pruneLines(lines, minGain = 0, keepRe = null) {
  const memoKey = minGain > 0 ? minGain + '|' + (keepRe ? keepRe.source : '') + '|' + lines.join('\n') : null;
  if (memoKey) { const hit = PRUNED.get(memoKey); if (hit) return hit.slice(); }
  const out = _prune(lines, minGain, keepRe);
  if (memoKey) { if (PRUNED.size > 5000) PRUNED.clear(); PRUNED.set(memoKey, out.slice()); }
  return out;
}

function _prune(lines, minGain, keepRe) {
  const out = [];
  let window = '';
  for (const l of lines) {
    if (!l.trim()) continue;
    if (minGain > 0 && !STRUCTURAL.test(l) && !(keepRe && keepRe.test(l))) {
      const g = lineInfo(window.slice(-1024), l.trim());
      if (g < minGain) { window += '\n' + l; continue; }
    }
    out.push(l);
    window += '\n' + l;
  }
  return out;
}

/**
 * Render a file with the chosen chunk ids expanded; others shown as "⋯ n lines".
 * refs: optional Map(chunkId -> line) that replaces an expanded body (context ledger).
 */
export function renderFile(unit, chosen, { full = false, prune = null, refs = null } = {}) {
  const { lines, owner, chunks, path } = unit;
  const out = [`### ${path}`];
  let i = 0;
  while (i < lines.length) {
    const c = owner[i];
    if (c >= 0 && refs && refs.has(c) && chosen.has(c)) {
      let j = i; while (j + 1 < lines.length && owner[j + 1] === c) j++;
      const indent = (lines[i].match(/^\s*/) || [''])[0];
      out.push(`${indent}${refs.get(c)}`);
      i = j + 1; continue;
    }
    if (c >= 0 && !full && !chosen.has(c)) {
      let j = i; while (j + 1 < lines.length && owner[j + 1] === c) j++;
      const indent = (lines[i].match(/^\s*/) || [''])[0];
      out.push(`${indent}⋯ ${j - i + 1} lines`);
      i = j + 1; continue;
    }
    if (c >= 0 && prune) {
      let j = i; while (j + 1 < lines.length && owner[j + 1] === c) j++;
      out.push(...chunkBody(chunks[c], prune).lines);
      i = j + 1; continue;
    }
    out.push(lines[i]); i++;
  }
  return out.join('\n');
}

/**
 * Greedy knapsack over files and chunks.
 * files: [{path, p (0..1 relevance), unit, chunkScores: number[]}]
 * Value: a file's skeleton is worth p * alpha; its bodies share p * (1 - alpha) in proportion
 * to their query match (with a floor so unmatched bodies are still worth something).
 */
export function packBudget(files, budget, opts = {}) {
  // Token estimates of separate pieces drift slightly from the joined text: pack against a
  // small safety margin, then trim the last-added bodies until the real text fits.
  let res = packOnce(files, Math.floor(budget * 0.98), opts);
  while (res.tokens > budget && res.order.length) {
    const last = res.order.pop();
    last.s.chosen.delete(last.c);
    res = finish(res.st, opts.prune, res.order);
  }
  return res;
}

function packOnce(files, budget, { alpha = 0.35, floor = 0.1, mmr = 0, sim = null, prune = null, minDensity = 0, chunkMix = 0 } = {}) {
  const order = [];
  // chunkMix > 0: a body's value also counts its own match against the best body anywhere
  // (function-level ranking), so a strong body in a lower-ranked file can beat weak ones above it.
  let maxCS = 0;
  if (chunkMix > 0) for (const f of files) for (const x of f.chunkScores) if (x > maxCS) maxCS = x;
  const g = (s, c) => (chunkMix > 0 && maxCS > 0 ? s.f.chunkScores[c] / maxCS : 0);
  const st = files.map((f) => {
    const skelText = renderFile(f.unit, new Set());
    const sc = f.chunkScores;
    const mean = sc.length ? sc.reduce((a, b) => a + b, 0) / sc.length : 0;
    const w = sc.map((s) => s + floor * mean + 1e-9);
    const tot = w.reduce((a, b) => a + b, 0) || 1;
    return { f, skelCost: estimateTokens(skelText) + 2, share: w.map((x) => x / tot), picked: false, chosen: new Set() };
  });
  let left = budget;
  const relv = st.map((s) => s.f.p);
  const cost = (s, c) => chunkBody(s.f.unit.chunks[c], prune).cost;
  for (;;) {
    let best = null;
    for (let i = 0; i < st.length; i++) {
      const s = st[i], p = relv[i], n = s.f.unit.chunks.length;
      if (!s.picked) {
        const vS = p * alpha;
        if (s.skelCost <= left) { const r = vS / s.skelCost; if (!best || r > best.r) best = { r, i, kind: 'skel' }; }
        for (let c = 0; c < n; c++) {
          const k = s.skelCost + cost(s, c);
          if (k > left) continue;
          const r = (vS + (1 - alpha) * ((1 - chunkMix) * p * s.share[c] + chunkMix * g(s, c))) / k;
          if (!best || r > best.r) best = { r, i, kind: 'both', c };
        }
      } else {
        for (let c = 0; c < n; c++) {
          if (s.chosen.has(c) || cost(s, c) > left) continue;
          const r = ((1 - alpha) * ((1 - chunkMix) * p * s.share[c] + chunkMix * g(s, c))) / cost(s, c);
          if (!best || r > best.r) best = { r, i, kind: 'chunk', c };
        }
      }
    }
    // Ranked-list truncation: stop when even the best remaining piece is worth less than
    // minDensity (relevance per token, where the top file's relevance is 1).
    if (!best || best.r < minDensity) break;
    const s = st[best.i];
    if (best.kind !== 'chunk') {
      s.picked = true; left -= s.skelCost;
      if (mmr > 0 && sim) for (let j = 0; j < st.length; j++) if (!st[j].picked) relv[j] *= 1 - mmr * sim(s.f.path, st[j].f.path);
    }
    if (best.kind !== 'skel') { s.chosen.add(best.c); left -= cost(s, best.c); order.push({ s, c: best.c }); }
  }
  return finish(st, prune, order);
}

function finish(st, prune, order) {
  const blocks = [];
  const picks = [];
  for (const s of st) if (s.picked) {
    blocks.push({ path: s.f.path, text: renderFile(s.f.unit, s.chosen, { prune }) });
    picks.push({ path: s.f.path, unit: s.f.unit, chosen: new Set(s.chosen), skelCost: s.skelCost, skelText: renderFile(s.f.unit, new Set()),
      chunks: [...s.chosen].map((c) => s.f.unit.chunks[c]) });
  }
  const text = blocks.map((b) => b.text).join('\n\n');
  return { text, blocks, picks, tokens: estimateTokens(text), files: blocks.map((b) => b.path), st, order };
}

/** Baseline: whole files in rank order, skipping any that no longer fit (SWE-bench style). */
export function packWholeFiles(ranked, getText, budget) {
  const blocks = [];
  let used = 0;
  for (const path of ranked) {
    const t = `### ${path}\n${getText(path)}`;
    const c = estimateTokens(t) + 2;
    if (used + c > budget) continue;
    blocks.push({ path, text: t }); used += c;
    if (budget - used < 50) break;
  }
  const text = blocks.map((b) => b.text).join('\n\n');
  return { text, blocks, tokens: estimateTokens(text), files: blocks.map((b) => b.path) };
}
