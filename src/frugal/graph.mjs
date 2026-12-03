// Import graph + personalised PageRank (as in Aider's repo map, but over imports resolved
// by path rules instead of tree-sitter tags).
import { dirname, join, normalize } from 'node:path';

const JS_EXT = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];

function resolveJs(from, spec, files) {
  if (!spec.startsWith('.')) return null;
  const base = normalize(join(dirname(from), spec)).replace(/\\/g, '/');
  const noExt = base.replace(/\.(m|c)?js$/, ''); // TS sources imported as .js
  for (const b of [base, noExt]) for (const e of JS_EXT) if (files.has(b + e)) return b + e;
  return null;
}

function resolvePy(from, spec, files) {
  let mod = spec, dir = '';
  const m = spec.match(/^(\.+)(.*)$/);
  if (m) {
    dir = dirname(from);
    for (let i = 1; i < m[1].length; i++) dir = dirname(dir);
    mod = m[2];
  }
  const rel = mod.replace(/\./g, '/');
  const cands = [];
  for (const root of m ? [dir] : ['', 'src', 'lib']) {
    const b = join(root, rel).replace(/\\/g, '/').replace(/^\.\//, '');
    cands.push(b + '.py', b + '/__init__.py');
    // `from pkg.mod import name` where name is an attribute: fall back to the module
    const parent = b.split('/').slice(0, -1).join('/');
    if (parent) cands.push(parent + '.py', parent + '/__init__.py');
  }
  for (const c of cands) if (files.has(c)) return c;
  return null;
}

/**
 * Build an undirected weighted adjacency map over the given files.
 * parsed: Map(path -> {lang, imports}); goModule: module path from go.mod (or null).
 */
export function buildImportGraph(parsed, goModule = null) {
  const files = new Set(parsed.keys());
  const adj = new Map();
  const link = (a, b, w) => {
    if (a === b) return;
    for (const [x, y] of [[a, b], [b, a]]) {
      let row = adj.get(x); if (!row) adj.set(x, (row = new Map()));
      row.set(y, (row.get(y) || 0) + w);
    }
  };
  const goDirs = new Map();
  for (const [p, info] of parsed) if (info.lang === 'go') {
    const d = dirname(p); if (!goDirs.has(d)) goDirs.set(d, []); goDirs.get(d).push(p);
  }
  for (const [p, info] of parsed) {
    for (const spec of info.imports || []) {
      if (info.lang === 'js') { const t = resolveJs(p, spec, files); if (t) link(p, t, 1); }
      else if (info.lang === 'py') { const t = resolvePy(p, spec, files); if (t) link(p, t, 1); }
      else if (info.lang === 'go' && goModule && (spec === goModule || spec.startsWith(goModule + '/'))) {
        const d = spec === goModule ? '.' : spec.slice(goModule.length + 1);
        for (const t of goDirs.get(d) || []) link(p, t, 1 / Math.max(1, (goDirs.get(d) || []).length) ** 0.5);
      }
    }
  }
  // Go: files of one package share a namespace; link them weakly.
  for (const fs of goDirs.values()) {
    if (fs.length > 60) continue;
    for (let i = 0; i < fs.length; i++) for (let j = i + 1; j < fs.length; j++) link(fs[i], fs[j], 0.3 / fs.length);
  }
  return adj;
}

/** Personalised PageRank with restart probability alpha toward the seed distribution. */
export function personalizedPageRank(adj, seeds, { alpha = 0.25, iters = 25 } = {}) {
  let total = 0;
  for (const v of seeds.values()) total += v;
  if (total <= 0) return new Map();
  const p = new Map([...seeds].map(([k, v]) => [k, v / total]));
  const out = new Map();
  for (const [k, row] of adj) { let s = 0; for (const w of row.values()) s += w; out.set(k, s); }
  let r = new Map(p);
  for (let it = 0; it < iters; it++) {
    const next = new Map();
    for (const [k, v] of p) next.set(k, alpha * v);
    let dangling = 0;
    for (const [k, v] of r) {
      const row = adj.get(k), deg = out.get(k);
      if (!row || !deg) { dangling += v; continue; }
      for (const [j, w] of row) next.set(j, (next.get(j) || 0) + (1 - alpha) * v * (w / deg));
    }
    if (dangling) for (const [k, v] of p) next.set(k, (next.get(k) || 0) + (1 - alpha) * dangling * v);
    r = next;
  }
  return r;
}
