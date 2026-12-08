#!/usr/bin/env -S node --no-warnings
// How many real tokens is one of ctx-holder's estimated tokens (characters / 4)?
// Reads PointFive's billed Claude Code runs (per-turn API usage plus the byte size of every tool
// result) and fits, between consecutive API calls, prompt growth minus the first call's output
// against the bytes of tool output sent back. Calls split over several records are merged.
//   AEB_DIR=../aeb node bench/calibrate-aeb.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = process.env.AEB_DIR || join(HERE, '..', '..', 'data', 'ai-efficiency-benchmark');
const jl = (f) => readFileSync(join(DIR, 'deliverables', f), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const turns = jl('ledger_turns.jsonl'), calls = jl('ledger_tool_calls.jsonl');
const byRun = new Map(), callsAt = new Map();
for (const t of turns) { if (!byRun.has(t.run_id)) byRun.set(t.run_id, []); byRun.get(t.run_id).push(t); }
for (const c of calls) { const k = `${c.run_id}|${c.turn}`; if (!callsAt.has(k)) callsAt.set(k, []); callsAt.get(k).push(c); }

const pairs = [];
for (const [run, ts] of byRun) {
  ts.sort((a, b) => a.turn - b.turn);
  const api = [];
  for (const t of ts) {
    const u = [t.input_tokens, t.cache_creation_tokens, t.cache_read_tokens, t.output_tokens].join();
    if (api.length && api.at(-1).u === u) api.at(-1).turns.push(t.turn);
    else api.push({ u, t, turns: [t.turn] });
  }
  for (let i = 0; i + 1 < api.length; i++) {
    const a = api[i], b = api[i + 1];
    const tc = a.turns.flatMap((k) => callsAt.get(`${run}|${k}`) || []);
    if (!tc.length || tc.some((c) => c.truncated_marker)) continue;
    const ctx = (t) => t.input_tokens + t.cache_creation_tokens + t.cache_read_tokens;
    const y = ctx(b.t) - ctx(a.t) - a.t.output_tokens;
    const x = tc.reduce((s, c) => s + c.output_bytes, 0);
    const tools = new Set(tc.map((c) => c.tool));
    if (tc.length === 1 && x > 800 && y > 0 && y < 200000) pairs.push({ model: a.t.model, tool: [...tools][0], x, y });
  }
}
const fit = (s) => { const mx = s.reduce((p, q) => p + q.x, 0) / s.length, my = s.reduce((p, q) => p + q.y, 0) / s.length; let n = 0, d = 0; for (const p of s) { n += (p.x - mx) * (p.y - my); d += (p.x - mx) ** 2; } const b = n / d; return { bytesPerToken: 1 / b, overhead: my - b * mx }; };
let seed = 5; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const out = {};
for (const model of [...new Set(pairs.map((p) => p.model))]) for (const tool of ['Read', 'Bash']) {
  const s = pairs.filter((p) => p.model === model && p.tool === tool);
  if (s.length < 10) continue;
  const f = fit(s), bs = [];
  for (let b = 0; b < 2000; b++) { const r = Array.from(s, () => s[Math.floor(rnd() * s.length)]); const g = fit(r); if (Number.isFinite(g.bytesPerToken) && g.bytesPerToken > 0) bs.push(g.bytesPerToken); }
  bs.sort((p, q) => p - q);
  out[`${model} ${tool}`] = { n: s.length, bytesPerToken: +f.bytesPerToken.toFixed(2), ci95: [+bs[Math.floor(bs.length * 0.025)].toFixed(2), +bs[Math.floor(bs.length * 0.975)].toFixed(2)], overheadTokens: Math.round(f.overhead) };
}
writeFileSync(join(HERE, 'results', 'calibration.json'), JSON.stringify(out, null, 1) + '\n');
console.log(out);
