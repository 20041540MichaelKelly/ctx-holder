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
//   --arms plain,ctx        arms to run: plain, ctx (the plugin as shipped), auto (plus
//                           CTX_HOLDER_AUTO_CONTEXT=1), opus-check, cascade and plan-cascade
//                           (with the task's check), opusplan and opusplan-ctx (see below)
// opusplan arms: Claude Code turns plan approval off in headless runs, so the plan is made in
// one run (--model opusplan --permission-mode plan, answered by Opus) and built in a resumed run
// of the same session (acceptEdits, answered by Sonnet), costs summed.
//   --bypass                --permission-mode bypassPermissions instead of the allowlist below
//   --out bench/agent/runs  results directory (results.jsonl, preflight.json, report.md)
//   --keep                  keep each run's working copy
//   --prompt issue          prompt with the GitHub issue the commit fixes (reporter's words) instead of
//                           the commit message; tasks without a linked issue are left out. Needs network.
//   --mock                  use a local stand-in API that applies the known fix (plumbing test)
//
// Each run gets a fresh clone at the task's parent commit (history up to it, nothing after) and
// a fresh, empty Claude Code config directory, so your own settings, plugins, memory and MCP
// servers play no part. Arm "ctx" adds this repository as a plugin (--plugin-dir) with an empty
// index and memory. Both arms get the same prompt. The task's new tests are not in the clone;
// they are added only to score the result, as in SWE-bench.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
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

const CHECK_ARMS = new Set(['opus-check', 'cascade', 'plan-cascade']);
const PLUGIN_ARMS = new Set(['ctx', 'auto', 'opusplan-ctx']);
const OPUSPLAN_ARMS = new Set(['opusplan', 'opusplan-ctx']);
const shq = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
const checkCmd = (t) => `python -m pytest -q -p no:cacheprovider ${t.f2p.map(shq).join(' ')}`;
const PROMPT_KIND = flag('--prompt', 'commit');
const PROMPT = (t) => `${PROMPT_KIND === 'issue' ? t.issueText : t.prompt}\n\nMake this change in the repository in the current directory. ` +
  'Run tests from the repository root with `python -m pytest` (PYTHONPATH already points at the package source). Do not commit.';
// Arms with a check see the task's tests and are told which command must pass (SWE-bench's
// "oracle tests" setting): the cascade needs a check, so its baseline gets the same one.
const CHECK_PROMPT = (t) => `${PROMPT(t)}\n\nThe check \`${checkCmd(t)}\` fails now and must pass when you are done. Do not change existing tests.`;
// Without --bypass: edits are accepted, and Bash is limited to reading, searching, git
// inspection and running Python (which can still do anything: run this in a VM or container
// if that matters to you).
const ALLOWED = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(python:*)', 'Bash(python3:*)', 'Bash(pytest:*)',
  'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)', 'Bash(git grep:*)', 'Bash(git blame:*)',
  'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(grep:*)', 'Bash(rg:*)', 'Bash(find:*)', 'Bash(wc:*)', 'Bash(sed -n:*)'];
// Only arms with the plugin allow its tools: in plan mode Claude Code shows the allow rules to the
// model, so naming them in other arms would leak the tool's name into their prompts.
const ALLOWED_CTX = ['mcp__plugin_ctx-holder_ctx-holder__context_for', 'mcp__plugin_ctx-holder_ctx-holder__recall', 'mcp__plugin_ctx-holder_ctx-holder__get_file_summary'];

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
const cwdOf = (body) => (JSON.stringify([body.system, body.messages]).match(/Primary working directory: ([^\\\s]+)/) || [])[1];
function mockScript(t, ws, arm) {
  if (process.env.AB_MOCK_NOOP) return [{ text: 'Nothing changed.' }]; // negative control
  const r = repoDir(t), steps = [];
  if (OPUSPLAN_ARMS.has(arm) || arm === 'plan-cascade') steps.push({ text: `Plan: change ${t.srcFiles.join(', ')}.` }); // the planning run's answer
  for (const f of t.srcFiles) {
    let content = null;
    try { content = git(r, 'show', `${t.fix}:${f}`); } catch { continue; }
    const at = (body) => join(cwdOf(body) || ws, f);
    if (existsSync(join(ws, f))) steps.push({ tool: 'Read', input: (body) => ({ file_path: at(body) }) });
    steps.push({ tool: 'Write', input: (body) => ({ file_path: at(body), content }) });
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
  if (CHECK_ARMS.has(arm)) { // the task's tests, committed, so they count as existing tests
    overlay(repoDir(t), t.fix, t.testFiles, repo);
    git(repo, 'add', '-A'); git(repo, '-c', 'user.name=ab', '-c', 'user.email=ab@localhost', 'commit', '-q', '-m', 'tests for the task');
  }
  mkdirSync(cfg, { recursive: true });
  let mock = null;
  const env = {
    ...cleanEnv(), CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || '',
    // relative, so it also points at the right copy inside the cascade's scratch worktrees
    PYTHONPATH: existsSync(join(repo, 'src')) ? 'src' : '.', PYTHONDONTWRITEBYTECODE: '1',
    DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_ERROR_REPORTING: '1',
  };
  if (process.env.ANTHROPIC_BASE_URL && !MOCK) env.ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL;
  if (PLUGIN_ARMS.has(arm)) {
    Object.assign(env, { CTX_HOLDER_DB: join(ws, 'ctx.db'), CTX_HOLDER_INDEX_DIR: join(ws, 'idx') });
    // Index first, as for a repo you have opened before: headless runs send the first prompt before
    // the MCP server's start-up indexing could finish, so the planning map would never appear.
    spawnSync(process.execPath, ['--no-warnings', join(ROOT, 'src', 'cli.mjs'), 'context', 'index', '--this-repo'], { cwd: repo, env, stdio: 'ignore', timeout: 300_000 });
  }
  if (arm === 'auto') env.CTX_HOLDER_AUTO_CONTEXT = '1';
  if (MOCK) {
    const { startMock } = await import('../../test/e2e/mock-anthropic.mjs');
    mock = await startMock(mockScript(t, repo, arm));
    Object.assign(env, { ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'sk-ant-mock' });
  }
  const perms = has('--bypass') ? ['--permission-mode', 'bypassPermissions'] : ['--allowedTools', [...ALLOWED, ...(PLUGIN_ARMS.has(arm) ? ALLOWED_CTX : [])].join(',')];
  const model = arm === 'opus-check' ? 'opus' : arm.endsWith('cascade') ? 'haiku,sonnet,opus' : OPUSPLAN_ARMS.has(arm) ? 'opusplan' : MODEL;
  const plugin = PLUGIN_ARMS.has(arm) ? ['--plugin-dir', ROOT] : [];
  const execClaude = (cmdArgs) => new Promise((res) => {
    const p = spawn(CLAUDE, cmdArgs, { cwd: repo, env });
    let so = '', se = '', killed = false;
    p.stdout.on('data', (c) => (so += c)); p.stderr.on('data', (c) => (se += c));
    const timer = setTimeout(() => { killed = true; p.kill('SIGKILL'); }, TIMEOUT);
    p.on('close', (code) => { clearTimeout(timer); res({ code, so, se, killed }); });
  });
  const lastJson = (so) => { try { return JSON.parse(so.trim().split('\n').pop()); } catch { return {}; } };
  let cmd, args, opusplanRun = null;
  if (OPUSPLAN_ARMS.has(arm)) {
    const t0p = Date.now();
    const common = ['--model', 'opusplan', '--output-format', 'json', '--max-budget-usd', String(RUN_USD), ...perms, ...plugin];
    const r1 = await execClaude(['-p', `${PROMPT(t)}\n\nPlan first: explore as needed, then give the plan as your final answer. You will carry it out next.`, '--permission-mode', 'plan', ...common]);
    const d1 = lastJson(r1.so);
    const r2 = d1.session_id ? await execClaude(['-p', 'The plan is approved. Carry it out now.', '--resume', d1.session_id, '--permission-mode', 'acceptEdits', ...common]) : { code: 1, so: '', se: 'planning run returned no session', killed: false };
    const d2 = lastJson(r2.so);
    opusplanRun = { out: { code: r2.code, so: r2.so, se: (r1.se || '') + (r2.se || ''), killed: r1.killed || r2.killed }, wall: Date.now() - t0p,
      cc: { total_cost_usd: (d1.total_cost_usd || 0) + (d2.total_cost_usd || 0), num_turns: (d1.num_turns || 0) + (d2.num_turns || 0), is_error: !!(d1.is_error || d2.is_error || !d2.session_id),
        usage: d2.usage, modelUsage: { plan: d1.modelUsage, build: d2.modelUsage }, subtype: d2.subtype, planUsd: d1.total_cost_usd ?? null } };
  } else if (arm.endsWith('cascade')) {
    // ctx-holder run: each tier in a throwaway worktree, judged by the check, then applied here
    Object.assign(env, { CTX_HOLDER_DB: join(ws, 'ctx.db'), CTX_HOLDER_CLAUDE_BIN: CLAUDE });
    cmd = process.execPath;
    args = [join(ROOT, 'src', 'cli.mjs'), 'run', CHECK_PROMPT(t), '--verify', checkCmd(t), '--tiers', model, '--no-adaptive',
      '--budget-per-tier', String(RUN_USD), ...(arm === 'plan-cascade' ? ['--plan', 'opus'] : ['--no-plan']), '--', ...perms];
  } else {
    cmd = CLAUDE;
    args = ['-p', CHECK_ARMS.has(arm) ? CHECK_PROMPT(t) : PROMPT(t), '--model', model, '--output-format', 'json', '--max-budget-usd', String(RUN_USD),
      ...(has('--bypass') ? [] : ['--permission-mode', 'acceptEdits']), ...perms, ...plugin];
  }
  const t0 = Date.now();
  const out = opusplanRun ? opusplanRun.out : await new Promise((res) => {
    const p = spawn(cmd, args, { cwd: repo, env });
    let so = '', se = '', killed = false;
    p.stdout.on('data', (c) => (so += c)); p.stderr.on('data', (c) => (se += c));
    const timer = setTimeout(() => { killed = true; p.kill('SIGKILL'); }, TIMEOUT);
    p.on('close', (code) => { clearTimeout(timer); res({ code, so, se, killed }); });
  });
  const wall = opusplanRun ? opusplanRun.wall : Date.now() - t0;
  let cc = {};
  if (opusplanRun) cc = opusplanRun.cc;
  else if (arm.endsWith('cascade')) { // "Done on sonnet for $0.123 over 2 attempt(s)." or "No tier passed. Spent $0.456 ..."
    const m = out.so.match(/(?:for|Spent) \$([\d.]+) over (\d+) attempt/);
    cc = { total_cost_usd: m ? Number(m[1]) : null, num_turns: null, attempts: m ? Number(m[2]) : null, winner: (out.so.match(/Done on (\S+)/) || [])[1] || null, is_error: !m };
  } else { try { cc = JSON.parse(out.so.trim().split('\n').pop()); } catch { /* killed or crashed */ } }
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
    task: t.id, arm, rep, model: MODEL, armModel: model, prompt: PROMPT_KIND, mock: MOCK, cascade: arm.endsWith('cascade') ? { winner: cc.winner, attempts: cc.attempts } : undefined, planUsd: cc.planUsd ?? undefined, at: new Date().toISOString(), cli: CLI_VERSION,
    ctxHolder: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
    solved: f2pPass === t.f2p.length && p2pPass === t.p2p.length, f2pPass, f2pTotal: t.f2p.length, p2pPass, p2pTotal: t.p2p.length,
    usd: cc.total_cost_usd ?? tr?.usd ?? null, transcriptUsd: tr?.usd ?? null, usage: cc.usage || null, modelUsage: cc.modelUsage || null,
    turns: cc.num_turns ?? null, apiMs: cc.duration_api_ms ?? null, wallMs: wall, killed: out.killed, exit: out.code,
    isError: cc.is_error ?? true, stop: cc.subtype || null, tools: tr?.tools || null, cost: tr, changed,
    stderr: out.code ? out.se.slice(-600) : undefined,
    // plumbing checks (stand-in API only): did the model get offered the plugin's tool
    // (listed directly or as a deferred tool) and the session-start sentence?
    mockOfferedContextFor: mock ? /ctx-holder_ctx-holder__context_for/.test(JSON.stringify(mock.mainRequests().map((r) => r.body))) : undefined,
    mockCtxWhere: mock && process.env.AB_DEBUG ? (() => { const j = JSON.stringify(mock.mainRequests().map((r) => r.body)); const i = j.indexOf('ctx-holder_ctx-holder__context_for'); return i < 0 ? null : j.slice(Math.max(0, i - 300), i + 60); })() : undefined,
    mockModels: mock ? [...new Set(mock.mainRequests().map((r) => r.body.model))] : undefined,
    mockSawAutoContext: mock ? /code-context source/.test(JSON.stringify(mock.mainRequests().map((r) => r.body.messages))) : undefined,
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
  if (PROMPT_KIND === 'issue') {
    const { issueFor, issuePrompt } = await import('./issues.mjs');
    const file = join(OUT, 'issues.json');
    const cache = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    for (const t of tasks) {
      if (!(t.id in cache)) {
        try { cache[t.id] = MOCK ? null : await issueFor(t.url.replace(/^https:\/\/github.com\/|\.git$/g, ''), t.prompt); } catch (e) { console.error(`${t.id}: ${e.message}`); continue; }
        writeFileSync(file, JSON.stringify(cache, null, 1));
      }
      if (cache[t.id]) t.issueText = issuePrompt(cache[t.id]);
    }
    const before = tasks.length;
    tasks = tasks.filter((t) => t.issueText);
    console.log(`${tasks.length} of ${before} tasks have a linked issue to prompt with`);
  }
  const done = readResults().filter((r) => r.mock === MOCK && r.model === MODEL && (r.prompt || 'commit') === PROMPT_KIND);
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
  // Paired by task: average each task's runs per arm, then compare the two arms over tasks
  const pair = (A, B) => {
    const tasks = [...new Set(rows.map((r) => r.task))].filter((id) => [A, B].every((a) => rows.some((r) => r.task === id && r.arm === a)));
    if (!tasks.length) return null;
    const per = tasks.map((id) => { const g = (a, f) => mean(rows.filter((r) => r.task === id && r.arm === a).map(f)); return {
      task: id, baseUsd: g(B, (r) => r.usd || 0), armUsd: g(A, (r) => r.usd || 0), baseSolved: g(B, (r) => +r.solved), armSolved: g(A, (r) => +r.solved) }; });
    const dUsd = per.map((p) => p.armUsd - p.baseUsd), dSol = per.map((p) => p.armSolved - p.baseSolved);
    const base = mean(per.map((p) => p.baseUsd));
    return { arm: A, baseline: B, tasks: per.length, costDiffUsd: { mean: mean(dUsd), ci95: ci(dUsd), pctOfBaseline: base ? (100 * mean(dUsd)) / base : null }, successDiff: { mean: mean(dSol), ci95: ci(dSol) }, perTask: per };
  };
  const paired = [['ctx', 'plain'], ['auto', 'plain'], ['auto', 'ctx'], ['cascade', 'opus-check'], ['plan-cascade', 'opus-check'], ['plan-cascade', 'cascade'],
    ['opusplan', 'plain'], ['opusplan-ctx', 'opusplan']].map(([a, b]) => pair(a, b)).filter(Boolean);
  const res = { model: rows[0].model, generated: new Date().toISOString(), arms: summary, paired };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, MOCK ? 'report-mock.json' : 'report.json'), JSON.stringify(res, null, 1) + '\n');
  const f = (x, d = 3) => (x == null || Number.isNaN(x) ? '–' : x.toFixed(d));
  const lines = [`# Agent A/B: ${res.model}${MOCK ? ' (stand-in API, plumbing test only)' : ''}`, '',
    '| Arm | Runs | Solved | Mean $ | Median $ | $ per solved | Turns | Cache read | Cache write | Output |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...arms.map((a) => { const s = summary[a]; return `| ${a} | ${s.runs} | ${s.solved} (${f(100 * s.successRate, 0)}%) | ${f(s.meanUsd)} | ${f(s.medianUsd)} | ${f(s.usdPerSolved)} | ${f(s.meanTurns, 1)} | ${Math.round(s.meanTokens.cacheRead)} | ${Math.round(s.meanTokens.cacheWrite)} | ${Math.round(s.meanTokens.output)} |`; })];
  for (const p of paired) lines.push('', `${p.arm} − ${p.baseline}, paired over ${p.tasks} tasks: cost ${f(p.costDiffUsd.mean)} USD per task (95% CI ${f(p.costDiffUsd.ci95[0])} to ${f(p.costDiffUsd.ci95[1])}; ${f(p.costDiffUsd.pctOfBaseline, 1)}% of ${p.baseline}), success ${f(100 * p.successDiff.mean, 1)} points (${f(100 * p.successDiff.ci95[0], 1)} to ${f(100 * p.successDiff.ci95[1], 1)}).`);
  lines.push('', 'Costs are Claude Code\'s own totals, computed from the API\'s usage numbers at list prices; your invoice for the key is the final word.');
  writeFileSync(join(OUT, MOCK ? 'report-mock.md' : 'report.md'), lines.join('\n') + '\n');
  console.log(lines.join('\n'));
}

if (has('--report')) report(); else await run();
