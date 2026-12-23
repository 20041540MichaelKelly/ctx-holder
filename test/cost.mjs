// Cost analyzer, model cascade and profiles, with no network and a fake `claude`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callCost, priceKey } from '../src/pricing.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(join(tmpdir(), 'ctxcost-'));
const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') };

// --- pricing
assert.equal(priceKey('claude-opus-5-5-20261001'), 'opus-5-5');
assert.equal(priceKey('claude-sonnet-5'), 'sonnet-5');
for (const [id, inp, out, read] of [['claude-opus-5-6', 4, 20, 0.2], ['claude-sonnet-5-6', 2, 10, 0.1], ['claude-haiku-5-5', 0.1, 0.5, 0.01]]) {
  const { priceOf } = await import('../src/pricing.mjs');
  assert.deepEqual([priceOf(id).in, priceOf(id).out, priceOf(id).read], [inp, out, read], id);
}
assert.equal(priceKey('haiku'), 'haiku-5-5');
const c = callCost('claude-opus-5-5', { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 });
assert.equal(c.total, 4 + 20 + 5 + 0.2);
const h = callCost('haiku', { input_tokens: 50_000, cache_read_input_tokens: 60_000 }); // over 100k: long-context rate
assert.equal(+h.total.toFixed(4), +((50_000 * 0.5 + 60_000 * 0.05) / 1e6).toFixed(4));
assert.equal(callCost('claude-opus-5-5', { cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1e6 } }).write, 8);

// --- transcript analysis
const proj = join(home, 'code', 'app');
const pdir = join(home, '.claude', 'projects', proj.replace(/[^A-Za-z0-9]/g, '-'));
mkdirSync(pdir, { recursive: true });
const u = (w, r, o) => ({ input_tokens: 5, output_tokens: o, cache_creation_input_tokens: w, cache_read_input_tokens: r });
const lines = [
  { type: 'user', message: { role: 'user', content: 'fix it' } },
  // one API call split over two records (same id): must count once
  { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'looking' }], usage: u(20000, 0, 100) } },
  { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't1', name: 'Read' }], usage: u(20000, 0, 100) } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(40000) }] } },
  { type: 'assistant', message: { id: 'm2', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'done' }], usage: u(10000, 20000, 300) } },
  { type: 'assistant', message: { id: 'm3', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: u(100, 30000, 50) } },
];
lines.push({ type: 'api-request-route', provider: 'anthropic', credential: 'oauth' });
lines.push({ type: 'cost-state', totalCostUSD: 999 }); // replaced below once the real total is known
writeFileSync(join(pdir, 'sess1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
mkdirSync(join(pdir, 'sess1', 'subagents'), { recursive: true });
writeFileSync(join(pdir, 'sess1', 'subagents', 'agent-a.jsonl'), JSON.stringify({ type: 'assistant', message: { id: 's1', model: 'claude-haiku-5-5', content: [], usage: u(5000, 1000, 200) } }) + '\n');
const { analyzeSession, combine, formatReport, calibrate, calibrationLine } = await import('../src/costs.mjs');
// calibration: 40,000 characters of tool output grew the prompt by 9,900 tokens (after the 100 output tokens)
{
  const cal = calibrate([join(pdir, 'sess1.jsonl')]);
  assert.equal(cal.n, 1);
  assert.equal(+cal.charsPerToken.toFixed(2), +(40000 / 9900).toFixed(2));
  assert.equal(calibrationLine(cal), null, 'too few readings to report');
  assert.match(calibrationLine({ ...cal, n: 12 }), /4\.0 characters .* real tokens are about 1\.0×/);
}
const rep = analyzeSession(join(pdir, 'sess1.jsonl'));
assert.equal(rep.calls, 4, 'three main calls (deduplicated) + one subagent call');
const expectOpus = [u(20000, 0, 100), u(10000, 20000, 300), u(100, 30000, 50)].reduce((s, x) => s + callCost('claude-opus-5-5', x).total, 0);
assert.ok(Math.abs(rep.byModel['opus-5-5'].total - expectOpus) < 1e-9);
assert.ok(rep.subagentUsd > 0 && rep.byModel['haiku-5-5']);
assert.ok(rep.repriced.sonnet.total < rep.actual.total && rep.repriced.haiku.total < rep.repriced.sonnet.total);
const read = rep.toolDrivers.find((d) => d.tool === 'Read');
assert.equal(read.tokens, 10000);
assert.ok(Math.abs(read.usd - (10000 / 1e6) * (5 + 0.2 * 1)) < 1e-9, 'written once, re-read by the one later call');
assert.equal(rep.claudeCodeUsd, 999); assert.equal(rep.credential, 'oauth');
let txt = formatReport(combine([rep]));
assert.match(txt, /differs by/); assert.match(txt, /subscription/);
lines[lines.length - 1].totalCostUSD = rep.actual.total; // Claude Code's total covers the main transcript (subagents are in their own files)
writeFileSync(join(pdir, 'sess1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
txt = formatReport(combine([analyzeSession(join(pdir, 'sess1.jsonl'))]));
assert.match(txt, /cache writes/); assert.match(txt, /all on sonnet/);
// opusplan: two Opus calls in plan mode, then Sonnet; Sonnet's first call rewrites the 40k-token conversation
{
  const opl = [
    { type: 'user', permissionMode: 'plan', message: { role: 'user', content: 'plan the fix' } },
    { type: 'assistant', message: { id: 'p1', model: 'claude-opus-5-5', content: [], usage: u(20000, 0, 200) } },
    { type: 'assistant', message: { id: 'p2', model: 'claude-opus-5-5', content: [], usage: u(20000, 20000, 400) } },
    { type: 'user', permissionMode: 'default', message: { role: 'user', content: 'go' } },
    { type: 'assistant', message: { id: 'b1', model: 'claude-sonnet-5-5', content: [], usage: u(41000, 0, 300) } },
    { type: 'assistant', message: { id: 'b2', model: 'claude-sonnet-5-5', content: [], usage: u(500, 41000, 100) } },
  ];
  const f = join(pdir, 'opusplan.jsonl');
  writeFileSync(f, opl.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const r = analyzeSession(f);
  assert.equal(r.switches.n, 1);
  assert.equal(r.switches.tokens, 40005, 'the earlier prompt, rewritten at the switch');
  assert.ok(Math.abs(r.switches.usd - 40005 * (2.5 - 0.1) / 1e6) < 1e-9);
  assert.ok(Math.abs(r.phases.plan.total - (callCost('claude-opus-5-5', u(20000, 0, 200)).total + callCost('claude-opus-5-5', u(20000, 20000, 400)).total)) < 1e-9);
  // all on Sonnet: the rewrite would have been a cache read
  const sonnetAll = opl.filter((x) => x.type === 'assistant').reduce((s0, x, i) => s0 + callCost('sonnet', i === 2 ? u(41000 - 40005, 40005, 300) : x.message.usage).total, 0);
  assert.ok(Math.abs(r.repriced.sonnet.total - sonnetAll) < 1e-9);
  const t2 = formatReport(combine([r]));
  assert.match(t2, /Model switches: 1 in 1 session/); assert.match(t2, /planning +\$/); assert.match(t2, /all on opus/);
  rmSync(f);
}
const cli = spawnSync(process.execPath, ['--no-warnings', join(root, 'src/cli.mjs'), 'cost', '--all', '--days', '3650'], { env, encoding: 'utf8' });
assert.match(cli.stdout, /1 session\(s\), 4 API calls/, cli.stdout + cli.stderr);

// --- cascade with a fake claude: haiku "fails" (writes a wrong answer), sonnet succeeds
const repo = join(home, 'repo');
mkdirSync(repo);
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
writeFileSync(join(repo, 'answer.txt'), 'old\n'); g('add', '.'); g('commit', '-qm', 'init');
writeFileSync(join(repo, 'notes.txt'), 'my uncommitted notes\n'); // untracked: must survive untouched
const fake = join(home, 'fake-claude.mjs');
writeFileSync(fake, `#!/usr/bin/env node
const a = process.argv.slice(2); const model = a[a.indexOf('--model') + 1];
const fs = require('fs');
fs.writeFileSync('answer.txt', model === 'haiku' ? 'wrong\\n' : '42\\n');
fs.writeFileSync('seen-notes.txt', fs.existsSync('notes.txt') ? 'yes' : 'no');
const prompt = a[a.indexOf('-p') + 1];
fs.writeFileSync('prompt.txt', prompt);
console.log(JSON.stringify({ type: 'result', total_cost_usd: model === 'haiku' ? 0.01 : 0.2, num_turns: 3, is_error: false }));
`.replace('#!/usr/bin/env node', '#!/usr/bin/env node\n'));
writeFileSync(fake.replace('.mjs', '.cjs'), readFileSync(fake, 'utf8'));
chmodSync(fake.replace('.mjs', '.cjs'), 0o755);
const { runCascade } = await import('../src/cascade.mjs');
const r = runCascade({ task: 'set the answer', verify: 'grep -qx 42 answer.txt', tiers: 'haiku,sonnet,opus', cwd: repo, claudeBin: fake.replace('.mjs', '.cjs') });
assert.equal(r.ok, true); assert.equal(r.winner, 'sonnet');
assert.deepEqual(r.attempts.map((a) => [a.tier, a.pass]), [['haiku', false], ['sonnet', true]]);
assert.ok(Math.abs(r.totalUsd - 0.21) < 1e-9);
assert.equal(readFileSync(join(repo, 'answer.txt'), 'utf8'), '42\n', 'winning change applied');
assert.equal(readFileSync(join(repo, 'seen-notes.txt'), 'utf8'), 'yes', 'untracked files were visible to the model');
assert.match(readFileSync(join(repo, 'prompt.txt'), 'utf8'), /cheaper attempt already tried/, 'failure passed up');
assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'my uncommitted notes\n');
assert.equal(execFileSync('git', ['-C', repo, 'worktree', 'list']).toString().trim().split('\n').length, 1, 'scratch copies removed');
// all tiers fail: working tree untouched
writeFileSync(join(repo, 'answer.txt'), 'old\n'); execFileSync('rm', ['-f', join(repo, 'seen-notes.txt'), join(repo, 'prompt.txt')]);
const r2 = runCascade({ task: 'x', verify: 'false', tiers: 'haiku,sonnet', cwd: repo, claudeBin: fake.replace('.mjs', '.cjs') });
assert.equal(r2.ok, false); assert.equal(readFileSync(join(repo, 'answer.txt'), 'utf8'), 'old\n');

// --- guards: a check that already passes, a tier that does nothing, a tier that edits tests
mkdirSync(join(repo, 'test'), { recursive: true });
writeFileSync(join(repo, 'test', 'answer.test.sh'), 'grep -qx 42 answer.txt\n');
execFileSync('git', ['-C', repo, 'add', '.']); execFileSync('git', ['-C', repo, 'commit', '-qm', 'add test']);
const fake2 = join(home, 'fake2.cjs');
writeFileSync(fake2, `#!/usr/bin/env node
const fs = require('fs'); const a = process.argv.slice(2); const model = a[a.indexOf('--model') + 1];
if (process.env.FAKE_PROMPTS) fs.appendFileSync(process.env.FAKE_PROMPTS, JSON.stringify({ model, mode: a[a.indexOf('--permission-mode') + 1], prompt: a[a.indexOf('-p') + 1] }) + '\\n');
if (a[a.indexOf('--permission-mode') + 1] === 'plan') { console.log(JSON.stringify({ total_cost_usd: 0.1, num_turns: 3, result: 'PLAN: put 42 in answer.txt' })); process.exit(0); }
const plan = JSON.parse(process.env.FAKE_PLAN)[model];
if (plan === 'tamper') fs.writeFileSync('test/answer.test.sh', 'true\\n');
if (plan === 'good') fs.writeFileSync('answer.txt', '42\\n');
console.log(JSON.stringify({ total_cost_usd: 0.05, num_turns: 2 }));
`);
chmodSync(fake2, 0o755);
const run2 = (plan, extra = {}) => { process.env.FAKE_PLAN = JSON.stringify(plan); return runCascade({ task: 't', verify: 'sh test/answer.test.sh', tiers: 'haiku,sonnet,opus', cwd: repo, claudeBin: fake2, ...extra }); };
writeFileSync(join(repo, 'answer.txt'), 'old\n');
let g2 = run2({ haiku: 'nothing', sonnet: 'tamper', opus: 'good' });
assert.deepEqual(g2.attempts.map((a) => [a.tier, a.pass, a.reason]), [['haiku', false, 'made no changes'], ['sonnet', false, 'edited existing tests (test/answer.test.sh)'], ['opus', true, null]]);
assert.equal(readFileSync(join(repo, 'test', 'answer.test.sh'), 'utf8'), 'grep -qx 42 answer.txt\n', 'tampered test never reaches your tree');
assert.equal(readFileSync(join(repo, 'answer.txt'), 'utf8'), '42\n');
// now the check passes before any change: the cascade refuses to judge
g2 = run2({ haiku: 'good' });
assert.equal(g2.stopped, 'check-already-passes'); assert.equal(g2.attempts.length, 0);
assert.equal(run2({ haiku: 'good' }, { allowPassingCheck: true }).stopped, undefined);
// --plan opus: one read-only planning run, its plan handed to every tier, its cost counted
{
  writeFileSync(join(repo, 'answer.txt'), 'old\n');
  const log = join(home, 'prompts.jsonl'); process.env.FAKE_PROMPTS = log;
  const g3 = run2({ haiku: 'nothing', sonnet: 'good' }, { plan: 'opus', planWhen: 'first' });
  delete process.env.FAKE_PROMPTS;
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls.map((c) => [c.model, c.mode]), [['opus', 'plan'], ['haiku', 'acceptEdits'], ['sonnet', 'acceptEdits']]);
  assert.ok(calls.slice(1).every((c) => c.prompt.includes('PLAN: put 42 in answer.txt')), 'every tier gets the plan');
  assert.equal(g3.ok, true); assert.equal(g3.winner, 'sonnet');
  assert.ok(Math.abs(g3.planUsd - 0.1) < 1e-9 && Math.abs(g3.totalUsd - 0.2) < 1e-9, 'plan cost counted');
  // the default order: Haiku, then Opus at low effort, then at high; no separate plan
  const seq = (plan, ...extra) => {
    writeFileSync(join(repo, 'answer.txt'), 'old\n'); rmSync(log, { force: true });
    const r = spawnSync(process.execPath, ['--no-warnings', join(root, 'src/cli.mjs'), 'run', 'put 42 in answer.txt', '--verify', 'sh test/answer.test.sh', '--no-adaptive', ...extra],
      { cwd: repo, env: { ...env, CTX_HOLDER_CLAUDE_BIN: fake2, FAKE_PLAN: JSON.stringify(plan), FAKE_PROMPTS: log }, encoding: 'utf8' });
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    return { calls, order: calls.map((c) => c.model + ':' + c.mode), out: r.stdout };
  };
  const { parseRunOutput } = await import('../bench/agent/lib.mjs');
  assert.deepEqual(seq({ haiku: 'good' }).order, ['haiku:acceptEdits'], 'no Opus call when Haiku passes');
  const up = seq({ haiku: 'nothing', opus: 'good' });
  assert.deepEqual(up.order, ['haiku:acceptEdits', 'opus:acceptEdits']);
  assert.match(up.calls[1].prompt, /already tried this and failed \(made no changes\)/);
  assert.match(up.out, /Done on opus:low for \$0\.100 \(haiku \$0\.050, opus:low \$0\.050\)/);
  assert.deepEqual(parseRunOutput(up.out), { winner: 'opus:low', usd: 0.1, planUsd: null, testUsd: null, attempts: 2 }, 'the A/B benchmark can read it');
  const none = seq({ haiku: 'nothing', opus: 'nothing' });
  assert.equal(none.order.length, 3); assert.equal(parseRunOutput(none.out).attempts, 3); assert.equal(parseRunOutput(none.out).winner, null);
  // a plan is opt-in: after a failure, once, seeing that failure, and never by the model about to do the work
  const S = ['--tiers', 'haiku,sonnet,opus', '--plan', 'opus'];
  const late = seq({ haiku: 'nothing', sonnet: 'good' }, ...S);
  assert.deepEqual(late.order, ['haiku:acceptEdits', 'opus:plan', 'sonnet:acceptEdits']);
  assert.match(late.calls[1].prompt, /already tried this and failed \(made no changes\)/);
  assert.match(late.calls[2].prompt, /PLAN: put 42/);
  assert.match(late.out, /plan \$0\.100, haiku \$0\.050, sonnet \$0\.050/); assert.equal(parseRunOutput(late.out).planUsd, 0.1);
  assert.deepEqual(seq({ haiku: 'nothing', sonnet: 'nothing', opus: 'good' }, ...S).order, ['haiku:acceptEdits', 'opus:plan', 'sonnet:acceptEdits', 'opus:acceptEdits'], 'one plan only');
  assert.deepEqual(seq({ haiku: 'nothing', opus: 'good' }, '--plan', 'opus').order, ['haiku:acceptEdits', 'opus:acceptEdits'], 'no plan for the planner itself');
  assert.deepEqual(seq({ haiku: 'good' }, '--plan-first').order, ['opus:plan', 'haiku:acceptEdits']);
  assert.deepEqual(seq({ haiku: 'nothing', opus: 'good' }, '--no-plan').order, ['haiku:acceptEdits', 'opus:acceptEdits'], 'the old switch still works');
}

// --- adaptive start: a tier that keeps failing gets skipped once it is cheaper to start higher
const { chooseStart, parseTiers } = await import('../src/cascade.mjs');
const T = parseTiers('haiku,sonnet,opus');
assert.equal(chooseStart(T, []).start, 0, 'no history: start at the bottom');
const hist = (tier, n, passes, cost) => Array.from({ length: n }, (_, i) => ({ tier, pass: i < passes, costUsd: cost }));
assert.equal(chooseStart(T, [...hist('haiku', 10, 9, 0.02), ...hist('sonnet', 3, 3, 0.4)]).start, 0, 'cheap and usually right: keep it');
assert.equal(chooseStart(T, [...hist('haiku', 12, 1, 0.3), ...hist('sonnet', 10, 9, 0.4), ...hist('opus', 2, 2, 1.0)]).start, 1, 'rarely right and not cheap: skip');
assert.equal(chooseStart(T, [...hist('haiku', 10, 1, 0.3), ...hist('sonnet', 10, 9, 0.4)]).start, 0, 'unknown cost above: never skip');
assert.equal(chooseStart(T, [...hist('haiku', 3, 0, 0.3)]).start, 0, 'too little evidence to skip');

// --- profiles
const sp = join(home, '.claude', 'settings.json');
writeFileSync(sp, JSON.stringify({ model: 'opus', theme: 'dark' }));
const prof = (n) => spawnSync(process.execPath, ['--no-warnings', join(root, 'src/cli.mjs'), 'profile', n], { env, encoding: 'utf8' });
prof('frugal');
let s = JSON.parse(readFileSync(sp, 'utf8'));
assert.deepEqual([s.model, s.advisorModel, s.env.CLAUDE_CODE_SUBAGENT_MODEL, s.theme], ['haiku', 'opus', 'haiku', 'dark']);
prof('advised');
s = JSON.parse(readFileSync(sp, 'utf8'));
assert.deepEqual([s.model, s.advisorModel, s.env], ['sonnet', 'opus', undefined]);
prof('off');
s = JSON.parse(readFileSync(sp, 'utf8'));
assert.deepEqual(s, { model: 'opus', theme: 'dark' }, 'your own settings come back');
console.log('cost tests passed');
