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

const CSR = new WeakMap(); // adjacency -> compressed sparse rows, built once per graph

function csr(adj) {
  let g = CSR.get(adj);
  if (g) return g;
  const ids = new Map(), names = [];
  const id = (k) => { let i = ids.get(k); if (i === undefined) { i = names.length; ids.set(k, i); names.push(k); } return i; };
  for (const [k, row] of adj) { id(k); for (const j of row.keys()) id(j); }
  const n = names.length, start = new Int32Array(n + 1), deg = new Float64Array(n);
  for (const [k, row] of adj) { let s = 0; for (const w of row.values()) s += w; deg[ids.get(k)] = s; start[ids.get(k) + 1] = row.size; }
  for (let i = 0; i < n; i++) start[i + 1] += start[i];
  const to = new Int32Array(start[n]), wt = new Float64Array(start[n]);
  for (const [k, row] of adj) { let o = start[ids.get(k)]; for (const [j, w] of row) { to[o] = ids.get(j); wt[o++] = w; } }
  g = { ids, names, n, start, deg, to, wt };
  CSR.set(adj, g);
  return g;
}

/** Personalised PageRank with restart probability alpha toward the seed distribution. */
export function personalizedPageRank(adj, seeds, { alpha = 0.25, iters = 25 } = {}) {
  let total = 0;
  for (const v of seeds.values()) total += v;
  if (total <= 0) return new Map();
  const g = csr(adj);
  // seeds outside the graph keep their restart mass but never spread it
  const extra = [...seeds.keys()].filter((k) => !g.ids.has(k));
  const n = g.n + extra.length;
  const p = new Float64Array(n);
  extra.forEach((k, i) => g.ids.set(k, g.n + i)); // temporary ids
  for (const [k, v] of seeds) p[g.ids.get(k)] = v / total;
  let r = Float64Array.from(p), next = new Float64Array(n);
  for (let it = 0; it < iters; it++) {
    let dangling = 0;
    for (let i = 0; i < n; i++) next[i] = alpha * p[i];
    for (let i = 0; i < n; i++) {
      const v = r[i]; if (!v) continue;
      const d = i < g.n ? g.deg[i] : 0;
      if (!d) { dangling += v; continue; }
      for (let o = g.start[i], e = g.start[i + 1]; o < e; o++) next[g.to[o]] += (1 - alpha) * v * (g.wt[o] / d);
    }
    if (dangling) for (let i = 0; i < n; i++) if (p[i]) next[i] += (1 - alpha) * dangling * p[i];
    [r, next] = [next, r];
  }
  for (const k of extra) g.ids.delete(k);
  const out = new Map();
  for (let i = 0; i < n; i++) if (r[i]) out.set(i < g.n ? g.names[i] : extra[i - g.n], r[i]);
  return out;
}
