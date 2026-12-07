#!/usr/bin/env -S node --no-warnings
// Commit-history benchmark for Frugal Context. No LLM anywhere.
//
// For each test commit c (the most recent qualifying commits of each repo):
//   - the repository is indexed at c's parent (the code as it was before the change)
//   - history signals use only commits strictly before c
//   - the query is c's commit message; the gold set is the non-test source files c modified
//   - "evidence" = identifiers on the lines c removed or edited (what an agent must see)
//
// Pass 1 stores every ranking signal per query (bench/results/signals-<repo>.json).
// Pass 2 (after weights are tuned leave-one-repo-out) packs context at several budgets.
//
// Usage: node bench/run.mjs signals [repo...]     node bench/run.mjs pack <weights.json> [repo...]
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readGitLog, History } from '../src/frugal/history.mjs';
import { RepoIndex, analyzeBlob, fuse } from '../src/frugal/pipeline.mjs';
import { KEEP_LINES } from '../src/frugal/pack.mjs';
import { rawIdentifiers, estimateTokens, codeTerms } from '../src/frugal/tokenize.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'results');
mkdirSync(OUT, { recursive: true });
const CORPUS = process.env.CORPUS || join(HERE, '..', 'corpus');
export const REPOS = ['express', 'flask', 'cobra', 'hono', 'requests', 'gin'];
const N_TEST = Number(process.env.N_TEST || 150);
export const BUDGETS = [1000, 2000, 4000, 8000, 16000];
export const HIST_GRID = [0, 0.25, 0.5, 1];

const REVS = JSON.parse(readFileSync(join(HERE, 'revs.json'), 'utf8'));
const SRC = /\.(m|c)?jsx?$|\.tsx?$|\.py$|\.go$/;
const SKIP_DIR = /(^|\/)(node_modules|dist|build|vendor|third_party|\.git|coverage|docs?)\//;
export const isTest = (p) => /(^|\/)(tests?|__tests__|spec|testdata|fixtures?)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /_test\.go$/.test(p) || /(^|\/)test_[^/]*\.py$|_test\.py$|(^|\/)conftest\.py$/.test(p);
export const isSource = (p) => SRC.test(p) && !SKIP_DIR.test(p) && !/\.d\.ts$|\.min\.js$/.test(p);
export const isIndexed = (p) => isSource(p) && !isTest(p);

const git = (repo, args, opts = {}) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 30, ...opts }).toString();

export function catFile(repo, shas) {
  const out = new Map();
  if (!shas.length) return out;
  const r = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], { input: shas.join('\n') + '\n', maxBuffer: 1 << 30 });
  const buf = r.stdout;
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(10, pos);
    const [sha, type, size] = buf.slice(pos, nl).toString().split(' ');
    const n = Number(size);
    if (type !== 'blob') { pos = nl + 1; continue; }
    out.set(sha, buf.slice(nl + 1, nl + 1 + n).toString('utf8'));
    pos = nl + 1 + n + 1;
  }
  return out;
}

export function lsTree(repo, rev) {
  const files = [];
  for (const line of git(repo, ['ls-tree', '-r', '-l', rev]).split('\n')) {
    const m = line.match(/^\d+ blob ([0-9a-f]+)\s+(\d+)\t(.*)$/);
    if (m) files.push({ sha: m[1], size: Number(m[2]), path: m[3] });
  }
  return files;
}

export function cleanMessage(c) {
  return `${c.subject}\n${c.body}`
    .split('\n').filter((l) => !/^\s*(signed-off-by|co-authored-by|reviewed-by|change-id|cc):/i.test(l)).join('\n')
    .replace(/\(#\d+\)|#\d+|https?:\/\/\S+/g, ' ').trim();
}

function selectTests(commits) {
  const minIdx = Math.floor(commits.length * 0.3);
  const cand = [];
  for (let i = minIdx; i < commits.length; i++) {
    const c = commits[i];
    const src = c.changes.filter((ch) => isSource(ch.path));
    const gold = src.filter((ch) => ch.status === 'M' && !isTest(ch.path));
    if (!gold.length || gold.length > 6 || src.length > 10) continue;
    const msg = cleanMessage(c);
    if (/^(merge|release|bump|revert|v?\d+\.\d+)/i.test(c.subject)) continue;
    if (codeTerms(msg).length < 3) continue;
    cand.push(i);
  }
  return new Set(cand.slice(-N_TEST));
}

/** Identifiers on removed/edited lines of the gold files (from the parent's point of view). */
function evidence(repo, c, gold, parentText) {
  const diff = git(repo, ['diff', '-U0', '--no-color', c.parent, c.hash, '--', ...gold]);
  const ev = new Map(gold.map((g) => [g, new Set()]));
  let file = null, oldStart = 0, sawMinus = false;
  const closeHunk = () => {
    if (file && !sawMinus && ev.has(file)) { // pure insertion: anchor on the neighbouring old lines
      const lines = (parentText.get(file) || '').split('\n');
      for (const l of lines.slice(Math.max(0, oldStart - 1), oldStart + 1)) for (const id of rawIdentifiers(l)) ev.get(file).add(id);
    }
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ')) { closeHunk(); file = null; sawMinus = true; continue; }
    if (line.startsWith('+++ ')) { const m = line.match(/^\+\+\+ b\/(.*)$/); file = m ? m[1] : null; continue; }
    const h = line.match(/^@@ -(\d+)(?:,(\d+))? /);
    if (h) { closeHunk(); oldStart = Number(h[1]); sawMinus = false; continue; }
    if (line.startsWith('-') && file && ev.has(file)) { sawMinus = true; for (const id of rawIdentifiers(line.slice(1))) ev.get(file).add(id); }
  }
  closeHunk();
  return ev;
}

const top = (m, n = 200) => Object.fromEntries([...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, +v.toFixed(5)]));

/** Walk a repo's history; call onTest(ctx) for each test commit with a fresh index. */
export function walk(repo, onTest) {
  const dir = join(CORPUS, repo);
  // Pinned to the commit the published results ended at (bench/revs.json), so reruns see the same history.
  const commits = readGitLog(dir, { rev: REVS[repo] || 'HEAD' });
  const tests = selectTests(commits);
  const h = new History({ isSource: isIndexed });
  const cache = new Map(); // sha\0path -> analysis
  let done = 0;
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    if (tests.has(i)) {
      const tree = lsTree(dir, c.parent).filter((f) => isIndexed(f.path) && f.size < 200_000);
      const need = tree.filter((f) => !cache.has(f.sha + '\0' + f.path)).map((f) => f.sha);
      const texts = catFile(dir, [...new Set(need)]);
      for (const f of tree) {
        const k = f.sha + '\0' + f.path;
        if (!cache.has(k) && texts.has(f.sha)) cache.set(k, analyzeBlob(f.path, texts.get(f.sha)));
      }
      const blobs = new Map(tree.filter((f) => cache.has(f.sha + '\0' + f.path)).map((f) => [f.path, cache.get(f.sha + '\0' + f.path)]));
      let goModule = null;
      const gm = lsTree(dir, c.parent).find((f) => f.path === 'go.mod');
      if (gm) goModule = (catFile(dir, [gm.sha]).get(gm.sha).match(/^module\s+(\S+)/m) || [])[1] || null;
      const gold = [...new Set(c.changes.filter((ch) => ch.status === 'M' && isIndexed(ch.path) && blobs.has(ch.path)).map((ch) => ch.path))];
      if (gold.length) {
        const idx = new RepoIndex(blobs, { history: h, goModule });
        const parentText = new Map(gold.map((g) => [g, blobs.get(g).text]));
        onTest({ repo, c, idx, gold, query: cleanMessage(c), ev: evidence(dir, c, gold, parentText), files: blobs.size });
        done++;
        if (done % 25 === 0) process.stderr.write(`  ${repo}: ${done}/${tests.size}\n`);
      }
      // keep the cache from growing without bound
      if (cache.size > 20000) cache.clear();
    }
    h.add(c);
  }
}

function passSignals(repos) {
  for (const repo of repos) {
    const t0 = Date.now();
    const rows = [];
    walk(repo, ({ c, idx, gold, query, files }) => {
      const { sig } = idx.signals(query);
      const prop = {};
      for (const wh of HIST_GRID) prop[wh] = idx.propagate(fuse([[sig.text, 1], [sig.hist, wh]]));
      rows.push({
        hash: c.hash, time: c.time, gold, query: query.slice(0, 300), files,
        sig: { bm25: top(sig.bm25), split: top(sig.split), text: top(sig.text), hist: top(sig.hist), prior: top(sig.prior) },
        prop: Object.fromEntries(Object.entries(prop).map(([k, v]) => [k, { co: top(v.co), graph: top(v.graph) }])),
      });
    });
    writeFileSync(join(OUT, `signals-${repo}.json`), JSON.stringify(rows));
    console.log(`${repo}: ${rows.length} queries, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}

function passPack(weightsFile, repos) {
  const W = JSON.parse(readFileSync(weightsFile, 'utf8')); // { repo: {hist,co,graph,prior} }
  const PRUNE = { minGain: Number(process.env.PRUNE_GAIN || 5), keepRe: KEEP_LINES };
  for (const repo of repos) {
    const t0 = Date.now();
    const rows = [];
    walk(repo, ({ c, idx, gold, query, ev }) => {
      const w = W[repo];
      const fused = idx.rank(query, w);
      const plain = [...idx.signals(query).sig.bm25].sort((a, b) => b[1] - a[1]);
      const evTotal = [...ev.values()].reduce((a, s) => a + s.size, 0);
      const score = (res) => {
        const present = new Set(res.files);
        const byPath = new Map(res.blocks.map((b) => [b.path, b.text]));
        let hit = 0;
        for (const [g, ids] of ev) {
          const t = byPath.get(g); if (!t) continue;
          const have = rawIdentifiers(t);
          for (const id of ids) if (have.has(id)) hit++;
        }
        return { fr: gold.filter((g) => present.has(g)).length / gold.length, er: evTotal ? hit / evTotal : null, tok: res.tokens };
      };
      // tokens needed until every gold file is present: whole files vs skeletons, along each ranking
      const need = (ranking, cost) => {
        const left = new Set(gold); let used = 0;
        for (const [p] of ranking) { used += cost(p); left.delete(p); if (!left.size) return used; }
        return null;
      };
      const wholeCost = (p) => estimateTokens(idx.blobs.get(p).text) + 8;
      const skelCost = (p) => estimateTokens(idx.unit(p).chunks.reduce((s, ch) => s, '') || '') + estimateTokens(idxSkel(idx, p)) + 2;
      const row = { hash: c.hash, gold: gold.length, ev: evTotal, need: {
        wholeBm25: need(plain, wholeCost), wholeFused: need(fused, wholeCost), skelFused: need(fused, skelCost) }, b: {} };
      for (const B of BUDGETS) {
        const frugal = idx.pack(query, fused, B);
        row.b[B] = {
          wholeBm25: score(idx.packWhole(plain, B)),
          wholeFused: score(idx.packWhole(fused, B)),
          frugal: score(frugal),
          frugalPrune: score(idx.pack(query, fused, B, { prune: PRUNE })),
        };
        if (B === 8000) row.picks = frugal.picks.map((p) => ({ path: p.path, skel: hashStr(p.skelText), skelCost: p.skelCost, chunks: p.chunks.map((ch) => [hashStr(p.path + ch.text), ch.cost]) }));
      }
      rows.push(row);
    });
    writeFileSync(join(OUT, `pack-${repo}.json`), JSON.stringify(rows));
    console.log(`${repo}: ${rows.length} packed, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
}

const skelMemo = new WeakMap();
function idxSkel(idx, p) {
  let m = skelMemo.get(idx); if (!m) skelMemo.set(idx, (m = new Map()));
  if (!m.has(p)) {
    const u = idx.unit(p);
    const lines = [`### ${p}`];
    let i = 0;
    while (i < u.lines.length) {
      const c = u.owner[i];
      if (c >= 0) { let j = i; while (j + 1 < u.lines.length && u.owner[j + 1] === c) j++; lines.push(`⋯ ${j - i + 1} lines`); i = j + 1; }
      else { lines.push(u.lines[i]); i++; }
    }
    m.set(p, lines.join('\n'));
  }
  return m.get(p);
}

function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'signals') passSignals(rest.length ? rest : REPOS);
  else if (mode === 'pack') passPack(rest[0], rest.slice(1).length ? rest.slice(1) : REPOS);
  else console.log('usage: run.mjs signals [repo...] | run.mjs pack <weights.json> [repo...]');
}
