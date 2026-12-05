#!/usr/bin/env -S node --no-warnings
// What would an Opus run cost on cheaper models, and does a cascade keep the success rate?
// Uses provider-billed Claude Code runs released by Weinberger and Hozez (2026),
// https://github.com/PointFiveLabs/ai-efficiency-benchmark (CC BY 4.0). Only the baseline arm
// (plain Claude Code 2.1.201) is used. No model is run here.
//
//   git clone --depth 1 https://github.com/PointFiveLabs/ai-efficiency-benchmark ../aeb
//   AEB_DIR=../aeb node bench/billed.mjs
//
// 1. Check: repricing each run's own token counts at its model's list price reproduces the bill.
// 2. Same tasks on Opus 4.8, Sonnet 5 and Haiku 4.5: success, billed cost, turns.
// 3. Cascades: cheapest model first, escalate when the task's deterministic judge fails.
// 4. The same comparisons repriced at Opus 5.5 / Sonnet 5.5 / Haiku 5.5 list prices
//    (assumes the 5.5 models use the same tokens and succeed as often: a what-if, not a measurement).
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callCost } from '../src/pricing.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = process.env.AEB_DIR || join(HERE, '..', '..', 'data', 'ai-efficiency-benchmark');
const rows = readFileSync(join(DIR, 'deliverables', 'results_metadata.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const runs = rows.filter((r) => r.arm === 'baseline_claude_code' && !r.infra_failure && r.cost_usd != null);

const O = 'claude-opus-4-8', S = 'claude-sonnet-5', H = 'claude-haiku-4-5';
const NEXT = { [O]: 'claude-opus-5-5', [S]: 'claude-sonnet-5-5', [H]: 'claude-haiku-5-5' };
const usage = (r) => ({ input_tokens: r.input_tokens, output_tokens: r.output_tokens, cache_creation_input_tokens: r.cache_creation_tokens, cache_read_input_tokens: r.cache_read_tokens });
const billed = (r) => r.cost_usd;
const listed = (r) => callCost(r.model, usage(r)).total;
// Prices are per API call (Haiku 5.5 charges more for a prompt over 100k tokens), but the run
// table has totals: spread them evenly over the run's turns. In the 197 runs that also have
// per-call ledgers, no call's prompt exceeded 100k tokens.
const as55 = (r) => {
  const n = Math.max(1, r.num_turns || 1), u = usage(r);
  const per = Object.fromEntries(Object.entries(u).map(([k, v]) => [k, v / n]));
  return callCost(NEXT[r.model], per).total * n;
};
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// 1. repricing check
const check = {};
for (const m of [O, S, H]) {
  const rs = runs.filter((r) => r.model === m);
  const ratio = rs.map((r) => listed(r) / r.cost_usd);
  check[m] = { runs: rs.length, medianListedOverBilled: +median(ratio).toFixed(3), p25: +q(ratio, 0.25).toFixed(3), p75: +q(ratio, 0.75).toFixed(3) };
}

// paired groups: same task, split and repetition, high effort
const groups = new Map();
for (const r of runs) {
  if (r.effort !== 'high') continue;
  const k = `${r.task_id}|${r.split}|${r.rep}`;
  if (!groups.has(k)) groups.set(k, {});
  groups.get(k)[r.model] = r;
}

function cascade(gs, order, price) {
  let usd = 0, ok = 0; const stopAt = {};
  for (const g of gs) {
    for (const m of order) {
      usd += price(g[m]);
      if (g[m].success) { ok++; stopAt[m] = (stopAt[m] || 0) + 1; break; }
    }
  }
  return { usd, success: ok, stopAt };
}

/** Task-clustered bootstrap of cost(order) / cost(reference) over groups. */
function bootstrap(gs, order, ref, price, B = 2000) {
  const byTask = new Map();
  for (const g of gs) { const t = g[ref].task_id; if (!byTask.has(t)) byTask.set(t, []); byTask.get(t).push(g); }
  const tasks = [...byTask.keys()];
  let seed = 7; const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [];
  for (let b = 0; b < B; b++) {
    const samp = []; for (let i = 0; i < tasks.length; i++) samp.push(...byTask.get(tasks[Math.floor(rnd() * tasks.length)]));
    out.push(cascade(samp, order, price).usd / samp.reduce((s, g) => s + price(g[ref]), 0));
  }
  return [+q(out, 0.025).toFixed(3), +q(out, 0.975).toFixed(3)];
}

function compare(models, orders, ref) {
  const gs = [...groups.values()].filter((g) => models.every((m) => g[m]));
  const out = { groups: gs.length, tasks: new Set(gs.map((g) => g[ref].task_id)).size, models: {}, cascades: {} };
  for (const m of models) {
    out.models[m] = {
      success: gs.filter((g) => g[m].success).length,
      billedUsd: +gs.reduce((s, g) => s + billed(g[m]), 0).toFixed(3),
      at55Usd: +gs.reduce((s, g) => s + as55(g[m]), 0).toFixed(3),
      medianTurns: median(gs.map((g) => g[m].num_turns)),
      medianCacheRead: median(gs.map((g) => g[m].cache_read_tokens)),
      medianOutput: median(gs.map((g) => g[m].output_tokens)),
    };
  }
  for (const order of orders) {
    const name = order.map((m) => m.split('-')[1]).join('>');
    const b = cascade(gs, order, billed), n = cascade(gs, order, as55);
    out.cascades[name] = {
      success: b.success, stopAt: b.stopAt,
      billedUsd: +b.usd.toFixed(3), billedShareOfRef: +(b.usd / out.models[ref].billedUsd).toFixed(3), billedCI: bootstrap(gs, order, ref, billed),
      at55Usd: +n.usd.toFixed(3), at55ShareOfRef: +(n.usd / out.models[ref].at55Usd).toFixed(3), at55CI: bootstrap(gs, order, ref, as55),
    };
  }
  return out;
}

// cost shares of the Opus runs
function shares(model, price) {
  const t = { input: 0, output: 0, write: 0, read: 0 };
  for (const r of runs.filter((x) => x.model === model && x.effort === 'high')) { const c = callCost(price, usage(r)); for (const k in t) t[k] += c[k]; }
  const T = Object.values(t).reduce((a, b) => a + b, 0);
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, +(v / T).toFixed(3)]));
}

// effort: same task at low vs high effort, same model
const effort = {};
for (const m of [O, S, H]) {
  const by = new Map();
  for (const r of runs) if (r.model === m) { const k = `${r.task_id}|${r.split}|${r.rep}`; if (!by.has(k)) by.set(k, {}); by.get(k)[r.effort] = r; }
  const ps = [...by.values()].filter((g) => g.low && g.high);
  if (ps.length) effort[m] = { pairs: ps.length, lowOverHighBilled: +(ps.reduce((s, g) => s + billed(g.low), 0) / ps.reduce((s, g) => s + billed(g.high), 0)).toFixed(3), successLow: ps.filter((g) => g.low.success).length, successHigh: ps.filter((g) => g.high.success).length };
}

// Judge noise: a failed cheap attempt is wrongly accepted with probability f (weak tests).
function noisy(models, order, ref, f) {
  const gs = [...groups.values()].filter((g) => models.every((m) => g[m]));
  let solved = 0, usd = 0;
  for (const g of gs) {
    let reach = 1; // probability the cascade is still running at this tier
    for (const m of order) {
      usd += reach * billed(g[m]);
      if (g[m].success) { solved += reach; reach = 0; break; }
      reach *= 1 - f; // with prob f the wrong answer is accepted and the cascade stops, unsolved
    }
  }
  return { f, expectedSolved: +solved.toFixed(2), of: gs.length, billedShareOfRef: +(usd / gs.reduce((s, g) => s + billed(g[ref]), 0)).toFixed(3) };
}
const judgeNoise = [0, 0.1, 0.25, 0.5].map((f) => noisy([O, S, H], [H, S, O], O, f));

// Adaptive start (src/cascade.mjs chooseStart), replayed in task order on the Haiku/Sonnet pairs.
const { chooseStart, parseTiers } = await import('../src/cascade.mjs');
function adaptiveReplay() {
  const tiers = parseTiers('haiku,sonnet');
  const gs = [...groups.values()].filter((g) => g[H] && g[S]).sort((a, b) => (a[S].task_id + a[S].rep).localeCompare(b[S].task_id + b[S].rep));
  const hist = []; let usd = 0, fixed = 0, solved = 0, skips = 0;
  for (const g of gs) {
    fixed += billed(g[H]) + (g[H].success ? 0 : billed(g[S]));
    const start = chooseStart(tiers, hist).start;
    if (start) skips++;
    for (const t of tiers.slice(start)) {
      const r = g[t.model === 'haiku' ? H : S];
      usd += billed(r); hist.push({ tier: t.label, pass: !!r.success, costUsd: billed(r) });
      if (r.success) { solved++; break; }
    }
  }
  return { groups: gs.length, skips, solved, adaptiveUsd: +usd.toFixed(3), fixedOrderUsd: +fixed.toFixed(3) };
}

// Fixed start-up cost: the first call's prompt (system prompt, tools, project instructions)
// is written to the cache in every session, so every extra cascade tier pays it again.
function startup() {
  const out = {};
  const ledger = new Map();
  for (const l of readFileSync(join(DIR, 'deliverables', 'ledger_turns.jsonl'), 'utf8').trim().split('\n')) {
    const t = JSON.parse(l); if (!ledger.has(t.run_id)) ledger.set(t.run_id, []); ledger.get(t.run_id).push(t);
  }
  for (const m of [O, S, H]) {
    const shares = [], prompt = [];
    for (const r of runs.filter((x) => x.model === m && ledger.has(x.run_id))) {
      const calls = []; let prev = null; // one API call can span several records with the same usage
      for (const t of ledger.get(r.run_id)) { const k = [t.output_tokens, t.cache_creation_tokens, t.cache_read_tokens, t.input_tokens].join(); if (k !== prev) calls.push(t); prev = k; }
      const cost = (t) => callCost(m, { input_tokens: t.input_tokens, output_tokens: t.output_tokens, cache_creation_input_tokens: t.cache_creation_tokens, cache_read_input_tokens: t.cache_read_tokens });
      const total = calls.reduce((s, t) => s + cost(t).total, 0), f = cost(calls[0]);
      shares.push((f.write + f.input) / total); prompt.push(calls[0].cache_creation_tokens + calls[0].cache_read_tokens + calls[0].input_tokens);
    }
    out[m] = { runs: shares.length, medianFirstPromptTokens: median(prompt), medianShareOfRunCost: +median(shares).toFixed(3) };
  }
  return out;
}

const result = {
  source: 'https://github.com/PointFiveLabs/ai-efficiency-benchmark (baseline_claude_code arm)',
  repricingCheck: check,
  allThree: compare([O, S, H], [[H, S, O], [H, O], [S, O]], O),
  haikuSonnet: compare([S, H], [[H, S]], S),
  opusCostShares: { billedPrices: shares(O, 'opus-4'), at55: shares(O, 'claude-opus-5-5') },
  effort,
  judgeNoise,
  adaptiveStart: adaptiveReplay(),
  startupPrefix: startup(),
};
writeFileSync(join(HERE, 'results', 'billed.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
