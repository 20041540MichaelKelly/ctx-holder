#!/usr/bin/env -S node --no-warnings
// Agent A/B benchmark: real Claude Code on real bug-fix tasks, with and without ctx-holder,
// scored by the tasks' hidden tests and priced from the API's own usage numbers.
//
//   ANTHROPIC_API_KEY=sk-ant-... node bench/agent/ab.mjs [options]     run (resumable)
//   node bench/agent/ab.mjs --report [--out DIR]                       summarise
//
// Options:
//   --model sonnet          model for both arms (alias or full name)
//   --repeats 2             runs per task and arm (agents are noisy; 2+ recommended)
//   --tasks a,b | --limit N which tasks (default: all in bench/agent/tasks/*.json)
//   --max-usd 30            stop starting runs once this much has been spent in total
//   --max-usd-per-run 3     passed to claude --max-budget-usd
//   --timeout-min 20        kill a run after this long (counted as a failure)
//   --arms plain,ctx        arms to run
//   --bypass                --permission-mode bypassPermissions instead of the allowlist below
//   --out bench/agent/runs  results directory (results.jsonl, preflight.json, report.md)
//   --keep                  keep each run's working copy
//   --mock                  use a local stand-in API that applies the known fix (plumbing test)
//
// Each run gets a fresh clone at the task's parent commit (history up to it, nothing after) and
// a fresh, empty Claude Code config directory, so your own settings, plugins, memory and MCP
// servers play no part. Arm "ctx" adds this repository as a plugin (--plugin-dir) with an empty
// index and memory. Both arms get the same prompt. The task's new tests are not in the clone;
// they are added only to score the result, as in SWE-bench.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, mkdtempSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { git, archive, cloneAt, overlay, testOutcomes } from './lib.mjs';
import { analyzeSession, encodeProject } from '../../src/costs.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const argv = process.argv.slice(2);
const flag = (k, d) => { const i = argv.indexOf(k); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const has = (k) => argv.includes(k);
const OUT = resolve(flag('--out', join(HERE, 'runs')));
const MODEL = flag('--model', 'sonnet');
const REPEATS = Number(flag('--repeats', 2));
const MAX_USD = Number(flag('--max-usd', 30));
const RUN_USD = Number(flag('--max-usd-per-run', 3));
const TIMEOUT = Number(flag('--timeout-min', 20)) * 60_000;
const ARMS = flag('--arms', 'plain,ctx').split(',');
const MOCK = has('--mock');
const CLAUDE = process.env.AB_CLAUDE || 'claude';
const REPOS = process.env.AB_REPOS_DIR || join(homedir(), '.cache', 'ctx-holder-ab', 'repos');
const RESULTS = join(OUT, 'results.jsonl');
let CLI_VERSION = null;

const PROMPT = (t) => `${t.prompt}\n\nMake this change in the repository in the current directory. ` +
  'Tests run with `python -m pytest` (the package source is already on PYTHONPATH). Do not commit.';
// Without --bypass: edits are accepted, and Bash is limited to reading, searching, git
// inspection and running Python (which can still do anything: run this in a VM or container
// if that matters to you).
const ALLOWED = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(python:*)', 'Bash(python3:*)', 'Bash(pytest:*)',
  'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)', 'Bash(git grep:*)', 'Bash(git blame:*)',
  'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(grep:*)', 'Bash(rg:*)', 'Bash(find:*)', 'Bash(wc:*)', 'Bash(sed -n:*)',
  'mcp__plugin_ctx-holder_ctx-holder__context_for', 'mcp__plugin_ctx-holder_ctx-holder__recall', 'mcp__plugin_ctx-holder_ctx-holder__get_file_summary'];

// Round-robin across repositories (newest first within each), so --limit N gives a mix
const loadTasks = () => {
  const per = readdirSync(join(HERE, 'tasks')).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(readFileSync(join(HERE, 'tasks', f), 'utf8')).sort((a, b) => b.date.localeCompare(a.date)));
  const out = [];
  for (let i = 0; per.some((l) => i < l.length); i++) for (const l of per) if (i < l.length) out.push(l[i]);
  return out;
};
const readResults = () => (existsSync(RESULTS) ? readFileSync(RESULTS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function repoDir(t) {
  const d = join(REPOS, t.repo);
  if (!existsSync(join(d, '.git'))) {
    mkdirSync(REPOS, { recursive: true });
    console.log(`cloning ${t.url}`);
    execFileSync('git', ['clone', '-q', t.url, d], { stdio: 'inherit' });
  }
  try { git(d, 'cat-file', '-e', `${t.fix}^{commit}`); } catch { git(d, 'fetch', '-q', 'origin'); }
  return d;
}

/** The task must fail on its parent and pass on its fix here too (dependencies differ by machine). */
function preflight(tasks) {
  const file = join(OUT, 'preflight.json');
  const done = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const dir = mkdtempSync(join(tmpdir(), 'ab-pre-'));
  for (const t of tasks) {
    if (t.id in done) continue;
    const r = repoDir(t);
    archive(r, t.base, dir);
    overlay(r, t.fix, t.testFiles, dir);
    const before = testOutcomes(dir, t.f2p);
    overlay(r, t.fix, t.srcFiles, dir);
    const after = testOutcomes(dir, [...t.f2p, ...t.p2p]);
    const ok = t.f2p.every((id) => before.res.get(id) !== 'pass') && [...t.f2p, ...t.p2p].every((id) => after.res.get(id) === 'pass');
    done[t.id] = ok;
    console.log(`preflight ${t.id}: ${ok ? 'ok' : 'does not reproduce here, skipped'}`);
    writeFileSync(file, JSON.stringify(done, null, 1));
  }
  rmSync(dir, { recursive: true, force: true });
  return tasks.filter((t) => done[t.id]);
}

/** Script for the stand-in API: read each changed file, then write the known fix. */
function mockScript(t, ws) {
  if (process.env.AB_MOCK_NOOP) return [{ text: 'Nothing changed.' }]; // negative control
  const r = repoDir(t), steps = [];
  for (const f of t.srcFiles) {
    let content = null;
    try { content = git(r, 'show', `${t.fix}:${f}`); } catch { continue; }
    if (existsSync(join(ws, f))) steps.push({ tool: 'Read', input: { file_path: join(ws, f) } });
    steps.push({ tool: 'Write', input: { file_path: join(ws, f), content } });
  }
  return [...steps, { text: 'Fixed.' }];
}

function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CCR_|MCP_|ANTHROPIC|OTEL_|CTX_HOLDER)/.test(k)));
}

async function runOne(t, arm, rep) {
  const ws = mkdtempSync(join(tmpdir(), `ab-${t.id}-${arm}-`));
  const repo = join(ws, 'repo'), cfg = join(ws, 'claude');
  cloneAt(repoDir(t), t.base, repo);
  mkdirSync(cfg, { recursive: true });
  let mock = null;
  const env = {
    ...cleanEnv(), CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || '',
    PYTHONPATH: existsSync(join(repo, 'src')) ? join(repo, 'src') : repo, PYTHONDONTWRITEBYTECODE: '1',
    DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_ERROR_REPORTING: '1',
  };
  if (process.env.ANTHROPIC_BASE_URL && !MOCK) env.ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL;
  if (arm === 'ctx') Object.assign(env, { CTX_HOLDER_DB: join(ws, 'ctx.db'), CTX_HOLDER_INDEX_DIR: join(ws, 'idx') });
  if (MOCK) {
    const { startMock } = await import('../../test/e2e/mock-anthropic.mjs');
    mock = await startMock(mockScript(t, repo));
    Object.assign(env, { ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'sk-ant-mock' });
  }
  const args = ['-p', PROMPT(t), '--model', MODEL, '--output-format', 'json', '--max-budget-usd', String(RUN_USD),
    ...(has('--bypass') ? ['--permission-mode', 'bypassPermissions'] : ['--permission-mode', 'acceptEdits', '--allowedTools', ALLOWED.join(',')]),
    ...(arm === 'ctx' ? ['--plugin-dir', ROOT] : [])];
  const t0 = Date.now();
  const out = await new Promise((res) => {
    const p = spawn(CLAUDE, args, { cwd: repo, env });
    let so = '', se = '', killed = false;
    p.stdout.on('data', (c) => (so += c)); p.stderr.on('data', (c) => (se += c));
    const timer = setTimeout(() => { killed = true; p.kill('SIGKILL'); }, TIMEOUT);
    p.on('close', (code) => { clearTimeout(timer); res({ code, so, se, killed }); });
  });
  const wall = Date.now() - t0;
  let cc = {}; try { cc = JSON.parse(out.so.trim().split('\n').pop()); } catch { /* killed or crashed */ }
  // The same session priced from its transcript, per call, as a cross-check of Claude Code's total
  let tr = null;
  try {
    const pdir = join(cfg, 'projects', encodeProject(repo));
    const main = readdirSync(pdir).filter((f) => f.endsWith('.jsonl')).map((f) => join(pdir, f))[0];
    const a = analyzeSession(main, { whatIf: [] });
    const tools = {};
    for (const l of readFileSync(main, 'utf8').split('\n')) {
      if (!l.includes('"tool_use"')) continue;
      try { for (const b of JSON.parse(l).message?.content || []) if (b.type === 'tool_use') tools[b.name] = (tools[b.name] || 0) + 1; } catch { /* partial line */ }
    }
    tr = { usd: a.actual.total, input: a.actual.input, output: a.actual.output, write: a.actual.write, read: a.actual.read, calls: a.calls, tools };
  } catch { /* no transcript */ }
  // Score with the task's hidden tests
  const changed = git(repo, 'diff', '--name-only').trim().split('\n').filter(Boolean);
  overlay(repoDir(t), t.fix, t.testFiles, repo);
  const ev = testOutcomes(repo, [...t.f2p, ...t.p2p]);
  const f2pPass = t.f2p.filter((id) => ev.res.get(id) === 'pass').length;
  const p2pPass = t.p2p.filter((id) => ev.res.get(id) === 'pass').length;
  const row = {
    task: t.id, arm, rep, model: MODEL, mock: MOCK, at: new Date().toISOString(), cli: CLI_VERSION,
    ctxHolder: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
    solved: f2pPass === t.f2p.length && p2pPass === t.p2p.length, f2pPass, f2pTotal: t.f2p.length, p2pPass, p2pTotal: t.p2p.length,
    usd: cc.total_cost_usd ?? tr?.usd ?? null, transcriptUsd: tr?.usd ?? null, usage: cc.usage || null, modelUsage: cc.modelUsage || null,
    turns: cc.num_turns ?? null, apiMs: cc.duration_api_ms ?? null, wallMs: wall, killed: out.killed, exit: out.code,
    isError: cc.is_error ?? true, stop: cc.subtype || null, tools: tr?.tools || null, cost: tr, changed,
    stderr: out.code ? out.se.slice(-600) : undefined,
    // plumbing checks (stand-in API only): did the model get offered the plugin's tool
    // (listed directly or as a deferred tool) and the session-start sentence?
    mockOfferedContextFor: mock ? /ctx-holder_ctx-holder__context_for/.test(JSON.stringify(mock.mainRequests().map((r) => r.body))) : undefined,
    mockSawSessionLine: mock ? /call the `context_for` tool/.test(JSON.stringify(mock.mainRequests().map((r) => [r.body.system, r.body.messages]))) : undefined,
  };
  if (mock) await mock.close();
  if (!has('--keep')) rmSync(ws, { recursive: true, force: true });
  return row;
}

function shuffle(a, seed = 20261207) {
  let s = seed; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

async function run() {
  if (!MOCK && !process.env.ANTHROPIC_API_KEY) {
    console.error('Set ANTHROPIC_API_KEY. Runs use an empty Claude Code config, so a subscription login is not used, and every run is billed to that key at API prices.');
    process.exit(1);
  }
  try { CLI_VERSION = execFileSync(CLAUDE, ['--version'], { stdio: 'pipe' }).toString().trim(); } catch { console.error('Claude Code CLI not found (set AB_CLAUDE)'); process.exit(1); }
  mkdirSync(OUT, { recursive: true });
  let tasks = loadTasks();
  if (flag('--tasks')) { const want = new Set(flag('--tasks').split(',')); tasks = tasks.filter((t) => want.has(t.id)); }
  if (flag('--limit')) tasks = tasks.slice(0, Number(flag('--limit')));
  tasks = preflight(tasks);
  const done = readResults().filter((r) => r.mock === MOCK && r.model === MODEL);
  const key = (id, arm, rep) => `${id}|${arm}|${rep}`;
  const have = new Set(done.map((r) => key(r.task, r.arm, r.rep)));
  let spent = done.reduce((s, r) => s + (r.usd || 0), 0);
  // Interleave arms and tasks so drifts in API speed or behaviour hit both arms alike
  const plan = shuffle(tasks.flatMap((t) => Array.from({ length: REPEATS }, (_, rep) => ARMS.map((arm) => ({ t, arm, rep }))).flat()))
    .filter(({ t, arm, rep }) => !have.has(key(t.id, arm, rep)));
  console.log(`${tasks.length} tasks, ${plan.length} runs to go, $${spent.toFixed(2)} spent so far (cap $${MAX_USD})`);
  for (const { t, arm, rep } of plan) {
    if (spent >= MAX_USD) { console.log(`spending cap reached ($${spent.toFixed(2)}); re-run with a higher --max-usd to continue`); break; }
    const row = await runOne(t, arm, rep);
    spent += row.usd || 0;
    appendFileSync(RESULTS, JSON.stringify(row) + '\n');
    console.log(`${t.id} ${arm}#${rep}: ${row.solved ? 'solved' : 'not solved'}, $${(row.usd ?? 0).toFixed(3)}, ${row.turns ?? '?'} turns, ${Math.round(row.wallMs / 1000)}s (total $${spent.toFixed(2)})`);
  }
  report();
}

// ---------- report ----------
let seed = 99;
const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const ci = (vals, B = 4000) => { if (vals.length < 2) return [null, null]; const o = []; for (let b = 0; b < B; b++) { let s = 0; for (let i = 0; i < vals.length; i++) s += vals[Math.floor(rnd() * vals.length)]; o.push(s / vals.length); } o.sort((a, b) => a - b); return [o[Math.floor(B * 0.025)], o[Math.floor(B * 0.975)]]; };

function report() {
  const rows = readResults().filter((r) => r.mock === MOCK && (has('--model') ? r.model === MODEL : true));
  if (!rows.length) { console.log('no results yet'); return; }
  const arms = [...new Set(rows.map((r) => r.arm))];
  const byArm = Object.fromEntries(arms.map((a) => [a, rows.filter((r) => r.arm === a)]));
  const tok = (r, k) => r.usage?.[k] || 0;
  const summary = Object.fromEntries(arms.map((a) => { const rs = byArm[a]; const solved = rs.filter((r) => r.solved); return [a, {
    runs: rs.length, solved: solved.length, successRate: solved.length / rs.length,
    meanUsd: mean(rs.map((r) => r.usd || 0)), medianUsd: [...rs.map((r) => r.usd || 0)].sort((x, y) => x - y)[Math.floor(rs.length / 2)],
    usdPerSolved: solved.length ? rs.reduce((s, r) => s + (r.usd || 0), 0) / solved.length : null,
    meanTurns: mean(rs.map((r) => r.turns || 0)), meanWallS: mean(rs.map((r) => r.wallMs / 1000)),
    meanTokens: { input: mean(rs.map((r) => tok(r, 'input_tokens'))), cacheWrite: mean(rs.map((r) => tok(r, 'cache_creation_input_tokens'))), cacheRead: mean(rs.map((r) => tok(r, 'cache_read_input_tokens'))), output: mean(rs.map((r) => tok(r, 'output_tokens'))) },
    killedOrError: rs.filter((r) => r.killed || r.isError).length,
    transcriptCheck: mean(rs.filter((r) => r.usd && r.transcriptUsd).map((r) => r.transcriptUsd / r.usd)),
  }]; }));
  // Paired by task: average each task's runs per arm, then compare arms over tasks
  const paired = {};
  if (arms.includes('plain') && arms.includes('ctx')) {
    const tasks = [...new Set(rows.map((r) => r.task))].filter((id) => ['plain', 'ctx'].every((a) => rows.some((r) => r.task === id && r.arm === a)));
    const per = tasks.map((id) => { const g = (a, f) => mean(rows.filter((r) => r.task === id && r.arm === a).map(f)); return {
      task: id, plainUsd: g('plain', (r) => r.usd || 0), ctxUsd: g('ctx', (r) => r.usd || 0), plainSolved: g('plain', (r) => +r.solved), ctxSolved: g('ctx', (r) => +r.solved) }; });
    const dUsd = per.map((p) => p.ctxUsd - p.plainUsd), dSol = per.map((p) => p.ctxSolved - p.plainSolved);
    const base = mean(per.map((p) => p.plainUsd));
    paired.tasks = per.length;
    paired.costDiffUsd = { mean: mean(dUsd), ci95: ci(dUsd), pctOfPlain: base ? (100 * mean(dUsd)) / base : null };
    paired.successDiff = { mean: mean(dSol), ci95: ci(dSol) };
    paired.perTask = per;
  }
  const res = { model: rows[0].model, generated: new Date().toISOString(), arms: summary, paired };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, MOCK ? 'report-mock.json' : 'report.json'), JSON.stringify(res, null, 1) + '\n');
  const f = (x, d = 3) => (x == null || Number.isNaN(x) ? '–' : x.toFixed(d));
  const lines = [`# Agent A/B: ${res.model}${MOCK ? ' (stand-in API, plumbing test only)' : ''}`, '',
    '| Arm | Runs | Solved | Mean $ | Median $ | $ per solved | Turns | Cache read | Cache write | Output |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...arms.map((a) => { const s = summary[a]; return `| ${a} | ${s.runs} | ${s.solved} (${f(100 * s.successRate, 0)}%) | ${f(s.meanUsd)} | ${f(s.medianUsd)} | ${f(s.usdPerSolved)} | ${f(s.meanTurns, 1)} | ${Math.round(s.meanTokens.cacheRead)} | ${Math.round(s.meanTokens.cacheWrite)} | ${Math.round(s.meanTokens.output)} |`; })];
  if (paired.tasks) lines.push('', `Paired over ${paired.tasks} tasks (ctx − plain): cost ${f(paired.costDiffUsd.mean)} USD per task (95% CI ${f(paired.costDiffUsd.ci95[0])} to ${f(paired.costDiffUsd.ci95[1])}; ${f(paired.costDiffUsd.pctOfPlain, 1)}% of plain), success ${f(100 * paired.successDiff.mean, 1)} points (${f(100 * paired.successDiff.ci95[0], 1)} to ${f(100 * paired.successDiff.ci95[1], 1)}).`);
  lines.push('', 'Costs are Claude Code\'s own totals, computed from the API\'s usage numbers at list prices; your invoice for the key is the final word.');
  writeFileSync(join(OUT, MOCK ? 'report-mock.md' : 'report.md'), lines.join('\n') + '\n');
  console.log(lines.join('\n'));
}

if (has('--report')) report(); else await run();
