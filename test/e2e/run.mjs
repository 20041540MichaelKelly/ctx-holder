// End-to-end test: the real Claude Code CLI with ctx-holder loaded as a plugin, talking to a
// local stand-in for the Anthropic API. Checks what actually reaches the model.
// Skips (exit 0) when the `claude` CLI is not installed. Run: node test/e2e/run.mjs [--verbose]
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-anthropic.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const verbose = process.argv.includes('--verbose');
const claude = process.env.CLAUDE_BIN || 'claude';
if (spawnSync(claude, ['--version'], { encoding: 'utf8' }).status !== 0) { console.log('e2e skipped: claude CLI not found'); process.exit(0); }

const home = mkdtempSync(join(tmpdir(), 'ctx-e2e-'));
const proj = join(home, 'proj');
mkdirSync(join(proj, 'src'), { recursive: true });
let big = '';
for (let i = 0; i < 60; i++) {
  const name = i === 31 ? 'retryWithBackoff' : `helper${i}`;
  big += `export function ${name}(input) {\n` + Array.from({ length: 8 }, (_, k) => `  const v${k} = input.value${k} * ${i + k} // step ${k} of ${name}`).join('\n') +
    (i === 31 ? '\n  const delay = backoff(attempt) // retry delay grows' : '') + '\n  return v0\n}\n\n';
}
writeFileSync(join(proj, 'src', 'big.js'), big);
writeFileSync(join(proj, 'src', 'small.js'), 'export const small = 1 // a small file\n'.repeat(150));
const g = (...a) => execFileSync('git', ['-C', proj, ...a], { stdio: 'pipe' });
g('init', '-q'); g('config', 'user.email', 'e@e'); g('config', 'user.name', 'e'); g('add', '.'); g('commit', '-qm', 'init');

// a second repo next to the project: Claude reads a file there, so context_for should search it too
const api = join(home, 'api');
mkdirSync(join(api, 'src'), { recursive: true });
writeFileSync(join(api, 'src', 'invoice.js'), 'export function calculateInvoiceTotal(lines, taxRate) {\n  const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0)\n  return subtotal * (1 + taxRate)\n}\n');
writeFileSync(join(api, 'src', 'routes.js'), "import { calculateInvoiceTotal } from './invoice.js'\nexport const routes = { '/invoice': calculateInvoiceTotal }\n");
const ga = (...a) => execFileSync('git', ['-C', api, ...a], { stdio: 'pipe' });
ga('init', '-q'); ga('config', 'user.email', 'e@e'); ga('config', 'user.name', 'e'); ga('add', '.'); ga('commit', '-qm', 'init');
const BIG = join(proj, 'src', 'big.js'), SMALL = join(proj, 'src', 'small.js');
const script = [
  { tool: 'Read', input: { file_path: BIG } },     // 1: large file, first read -> skeleton
  // 2: edit a line that the outline showed (edits must still work after an outline)
  { tool: 'Edit', input: { file_path: BIG, old_string: '  const delay = backoff(attempt) // retry delay grows', new_string: '  const delay = backoff(attempt) * 2 // retry delay grows' } },
  { tool: 'Read', input: { file_path: BIG } },     // 3: full read after the edit -> whole file
  { tool: 'Read', input: { file_path: SMALL } },   // 4: small file -> full text
  { tool: 'Read', input: { file_path: SMALL } },   // 5: unchanged re-read -> one-line note
  { tool: 'mcp__plugin_ctx-holder_ctx-holder__context_for', input: { task: 'retry backoff delay too short' } }, // 6: default size: stops early
  { tool: 'Read', input: { file_path: join(api, 'src', 'routes.js') } },   // 7: Claude works in another repo
  { tool: 'mcp__plugin_ctx-holder_ctx-holder__context_for', input: { task: 'invoice total wrong when the tax rate applies', token_budget: 800 }, delayMs: 1500 },
  { tool: 'Bash', input: { command: 'for i in $(seq 1 3000); do echo "tests/test_$i.py::test_case PASSED"; done; echo "FAILED tests/test_bad.py::test_it - AssertionError"; echo "=== 1 failed, 3000 passed in 2.1s ==="; exit 0', description: 'a long test log' } }, // 9
  { tool: 'Bash', input: { command: `mkdir -p ${join(proj, 'gen')} && for i in $(seq 1 300); do echo "    return value_$i" > ${join(proj, 'gen')}/mod_$i.py; done && grep -rn return ${join(proj, 'gen')}`, description: 'a medium search' } }, // 10
  { text: 'All done.' },
];
const mock = await startMock(script, { log: verbose ? (m) => console.error('[mock]', m) : undefined });

// A clean environment: variables from an outer Claude Code (or a hosted session) would change
// how the inner CLI behaves, e.g. skip plugin MCP servers or wait for organisation settings.
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CCR_|MCP_|ANTHROPIC|OTEL_)/.test(k)));
const env = {
  ...base, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
  ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'sk-ant-test-e2e',
  CTX_HOLDER_DB: join(home, 'ctx.db'), CTX_HOLDER_INDEX_DIR: join(home, 'idx'),
  CTX_HOLDER_SKELETON_TOKENS: '2000', CTX_HOLDER_DUMP_HOOK: process.env.CTX_HOLDER_DUMP_HOOK || '', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};
const args = ['-p', 'the retry backoff delay is too short', '--plugin-dir', root, '--model', 'sonnet',
  '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions',
  '--allowedTools', 'Read,Edit,Bash,mcp__plugin_ctx-holder_ctx-holder__context_for'];
const out = await new Promise((resolve) => {
  const p = spawn(claude, args, { cwd: proj, env });
  let so = '', se = '';
  p.stdout.on('data', (c) => (so += c)); p.stderr.on('data', (c) => (se += c));
  const timer = setTimeout(() => p.kill('SIGKILL'), 120_000);
  p.on('close', (code) => { clearTimeout(timer); resolve({ code, so, se }); });
});
await mock.close();
if (verbose) { console.error(out.se.slice(-3000)); }

const main = mock.mainRequests();
assert.ok(main.length >= 9, `expected 6 model calls, got ${main.length}. stderr: ${out.se.slice(-1500)}\nstdout: ${out.so.slice(-1500)}`);

// tool results as the model received them, in order
const last = main.at(-1).body.messages;
const results = [];
for (const m of last) if (Array.isArray(m.content)) for (const b of m.content) if (b.type === 'tool_result') {
  results.push(typeof b.content === 'string' ? b.content : (b.content || []).map((x) => x.text || '').join(''));
}
const sys = JSON.stringify(main.map((r) => r.body));
const events = out.so.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
if (process.env.E2E_DUMP) console.error(events.filter((e) => e.type === "system").map((e) => JSON.stringify(e)).join("\n").slice(0, 6000));
if (process.env.E2E_DUMP || !/call the `context_for` tool/.test(sys)) { const j = JSON.stringify(main[0].body); const k = j.indexOf("ctx-holder"); console.error("FIRST-REQ ctx-holder at", k, j.slice(Math.max(0, k - 300), k + 400)); console.error(events.filter((e) => e.subtype === "hook_response").map((e) => JSON.stringify(e).slice(0, 900)).join("\n")); }
const report = {
  calls: main.length,
  sessionStartLine: /call the `context_for` tool/.test(sys),
  read1: results[0]?.slice(0, 200), read1Len: results[0]?.length, bigLen: big.length,
  edit: results[1]?.slice(0, 160),
  read3Len: results[2]?.length,
  read5: results[4]?.slice(0, 160),
  ctx: results[5]?.slice(0, 120),
  ctxOtherRepo: results[7]?.slice(0, 220),
  systemMessages: events.filter((e) => e.type === 'system' && /ctx-holder/.test(JSON.stringify(e)) && e.subtype !== 'init').map((e) => (e.content || e.output || '').slice(0, 160)),
};
console.log(JSON.stringify(report, null, 2));

const { readFileSync } = await import('node:fs');
assert.ok(report.sessionStartLine, 'SessionStart line reaches the model');
assert.match(results[0], /outline/, 'first read of the large file is an outline');
assert.match(results[0], /const delay = backoff\(attempt\)/, 'matching body is shown');
assert.ok(results[0].length < big.length * 0.7, 'the model received the smaller outline');
assert.ok(!/error/i.test(results[1]), 'Edit after an outline works: ' + results[1]);
assert.match(readFileSync(BIG, 'utf8'), /backoff\(attempt\) \* 2/, 'the edit landed in the file');
assert.ok(results[2].length >= big.length * 0.9, 'a full read after the edit returns the whole file');
assert.ok(!/unchanged/.test(results[3]), 'first read of the small file is untouched');
assert.match(results[4], /unchanged since you read it/, 'unchanged re-read becomes a note');
assert.match(results[5], /Frugal Context/, 'context_for answers through the plugin MCP server');
assert.match(results[5], /stopped where more code would add little/, 'with no budget it stops early: ' + results[5]?.split('\n')[0]);
assert.ok(!report.systemMessages.some((m) => /locked|error/i.test(m)), 'no hook errors');
assert.match(results[7], /### \.\.\/api\/src\/invoice\.js/, 'context_for searched the other repo the session used: ' + results[7]?.slice(0, 300));
assert.match(results[7], /searched 2 repos/);
// 9: long command output reaches the model shortened, failures and summary intact, full text kept
// (over 30,000 characters Claude Code keeps the output in a file and shows a 2KB preview: the
// guard makes that preview the summary and the failure rather than the run's first lines)
if (process.env.E2E_SHOW9) console.error('RESULT9>>>' + results[8] + '<<<');
assert.match(results[8], /the summary and failures first/, 'long output: summary and failures first: ' + results[8]?.slice(0, 300));
assert.match(results[8], /FAILED tests\/test_bad\.py::test_it/); assert.match(results[8], /1 failed, 3000 passed/);
assert.ok(results[8].length < 3000, `${results[8].length} characters`);
// 10: a mid-sized search (~17,000 characters) is shortened by the guard itself, full text kept
assert.match(results[9], /^300 matching lines in 300 files:/, results[9]?.slice(0, 200)); assert.match(results[9], /\[ctx-holder: shortened from 300 lines .*Full output: \S+\.txt/);
assert.ok(results[9].length < 9000, `${results[9].length} characters`);
assert.ok(report.systemMessages.some((m) => /ctx-holder \d+\.\d+\.\d+ is on/.test(m)), 'the user sees that ctx-holder is on: ' + JSON.stringify(report.systemMessages));

// The plugin's /ctx-holder:status command runs the health check and hands its output to the model
{
  const m2 = await startMock([{ text: 'ok' }]);
  const r = await new Promise((resolve) => {
    const p = spawn(claude, ['-p', '/ctx-holder:status', '--plugin-dir', root, '--output-format', 'json'], { cwd: proj, env: { ...env, ANTHROPIC_BASE_URL: m2.url }, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = ''; p.stdout.on('data', (c) => (so += c)); p.stderr.on('data', () => {});
    const timer = setTimeout(() => p.kill('SIGKILL'), 120_000);
    p.on('close', (code) => { clearTimeout(timer); if (process.env.E2E_VERBOSE) console.error(so.slice(0, 2000)); resolve(code); });
  });
  const sent = JSON.stringify(m2.mainRequests().map((q) => q.body.messages));
  await m2.close();
  assert.equal(r, 0);
  assert.match(sent, /ctx-holder \d+\.\d+\.\d+ health check[\s\S]*MCP server starts and offers \d+ tools/, '/ctx-holder:status output reaches the model');
}

/** One headless run of the real CLI against a fresh stand-in API; returns what the model was sent. */
async function session(script, cliArgs, { cwd = proj, extra = {}, cmd = claude, plugin = true } = {}) {
  const m = await startMock(script);
  const res = await new Promise((resolve) => {
    const p = spawn(cmd, [...cliArgs, ...(plugin ? ['--plugin-dir', root] : [])], { cwd, env: { ...env, ANTHROPIC_BASE_URL: m.url, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let so = ''; p.stdout.on('data', (c) => (so += c)); p.stderr.on('data', (c) => (so += c));
    const timer = setTimeout(() => p.kill('SIGKILL'), 120_000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, so }); });
  });
  const reqs = m.mainRequests().map((q) => q.body);
  await m.close();
  return { ...res, reqs };
}

// Pointers: a request that names no file reaches the model with the likely file and line
{
  const { reqs } = await session([{ text: 'ok' }], ['-p', 'the retry delay grows too slowly', '--model', 'opus']);
  assert.match(JSON.stringify(reqs[0].messages), /Likely files for this request[\s\S]*src\/big\.js: retryWithBackoff \(line \d+\)/, 'pointers reach the model');
}
// Setup: Claude Code's code search moves from Opus to Haiku
{
  const find = [{ tool: 'Agent', input: { subagent_type: 'Explore', description: 'find it', prompt: 'find the retry code', run_in_background: false } }, { text: 'src/big.js' }, { text: 'done' }];
  const models = async () => (await session(find, ['-p', 'where is the retry code', '--model', 'opus', '--permission-mode', 'bypassPermissions'])).reqs.map((r) => /haiku|sonnet|opus/.exec(r.model)[0]);
  assert.deepEqual(await models(), ['opus', 'opus', 'opus'], 'before setup');
  execFileSync(process.execPath, ['--no-warnings', join(root, 'src/cli.mjs'), 'setup'], { env, stdio: 'pipe' });
  assert.deepEqual(await models(), ['opus', 'haiku', 'opus'], 'after setup');
}
// ctx-holder run with the real CLI, started from inside another Claude Code, in a project whose
// tests need node_modules and already pass: Opus writes the test, Haiku runs the check and does the work.
{
  const app = join(home, 'app');
  mkdirSync(join(app, 'node_modules', 'dep'), { recursive: true }); mkdirSync(join(app, 'test'));
  writeFileSync(join(app, 'node_modules', 'dep', 'index.js'), 'module.exports = 6\n');
  writeFileSync(join(app, '.gitignore'), 'node_modules\n');
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }));
  writeFileSync(join(app, 'test', 'base.test.js'), "require('node:test')('dep', () => require('assert').equal(require('dep'), 6))\n");
  const ge = (...a) => execFileSync('git', ['-C', app, ...a], { stdio: 'pipe' }).toString();
  ge('init', '-q'); ge('config', 'user.email', 'e@e'); ge('config', 'user.name', 'e'); ge('add', '.'); ge('commit', '-qm', 'init');
  const here = (b) => /(?:\/[\w.-]+)+\/ctx-cascade-\w+/.exec(JSON.stringify(b))[0];
  const steps = [
    { tool: 'Write', input: (b) => ({ file_path: join(here(b), 'test', 'mul.test.js'), content: "require('node:test')('mul', () => require('assert').equal(require('../mul')(2, 3), require('dep')))\n" }) },
    { text: 'test written' },
    { tool: 'Write', input: (b) => ({ file_path: join(here(b), 'mul.js'), content: 'module.exports = (a, b) => a * b\n' }) },
    { tool: 'Bash', input: { command: 'npm test', description: 'check' } },
    { tool: 'Bash', input: { command: 'touch /tmp/should-not-run', description: 'not allowed' } },
    { text: 'done' },
  ];
  const r = await session(steps, ['--no-warnings', join(root, 'src/cli.mjs'), 'run', 'add mul(a, b)'], { cwd: app, extra: { CLAUDECODE: '1' }, cmd: process.execPath, plugin: false });
  assert.equal(r.code, 0, r.so); assert.match(r.so, /Checking with `npm test`/); assert.match(r.so, /Done on haiku/);
  assert.deepEqual(r.reqs.map((q) => /haiku|sonnet|opus/.exec(q.model)[0]), ['opus', 'opus', 'haiku', 'haiku', 'haiku', 'haiku']);
  const answers = r.reqs.at(-1).messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result').map((b) => JSON.stringify(b.content));
  assert.match(answers[1], /pass 2/, 'Haiku could run the check: ' + answers[1]);
  assert.match(answers[2], /permission|approval|denied/i, 'and nothing else: ' + answers[2]);
  assert.equal(ge('status', '--porcelain', '-uall').trim(), '?? mul.js\n?? test/mul.test.js', 'the change and its test land in your tree');
}
// Escalation with the real CLI: Haiku fails, then Opus at low effort, then at high. The API gets the
// effort, the short tool list and the five-minute cache, even where one hour was asked for.
{
  const app = join(home, 'app2'); mkdirSync(join(app, 'test'), { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app2', scripts: { test: 'node --test' } }));
  writeFileSync(join(app, 'test', 'neg.test.js'), "require('node:test')('neg', () => require('assert').equal(require('../neg')(2), -2))\n");
  const ge = (...a) => execFileSync('git', ['-C', app, ...a], { stdio: 'pipe' }).toString();
  ge('init', '-q'); ge('config', 'user.email', 'e@e'); ge('config', 'user.name', 'e'); ge('add', '.'); ge('commit', '-qm', 'init');
  const here = (b) => /(?:\/[\w.-]+)+\/ctx-cascade-\w+/.exec(JSON.stringify(b))[0];
  const write = (content) => ({ tool: 'Write', input: (b) => ({ file_path: join(here(b), 'neg.js'), content }) });
  const r = await session([write('module.exports = (a) => a\n'), { text: 'done' }, write('module.exports = () => 0\n'), { text: 'done' }, write('module.exports = (a) => -a\n'), { text: 'done' }],
    ['--no-warnings', join(root, 'src/cli.mjs'), 'run', 'add neg(a)', '--no-adaptive'], { cwd: app, extra: { ENABLE_PROMPT_CACHING_1H: '1', CLAUDE_CODE_EFFORT_LEVEL: 'max' }, cmd: process.execPath, plugin: false });
  assert.equal(r.code, 0, r.so); assert.match(r.so, /Done on opus:high for/);
  assert.deepEqual(r.reqs.map((q) => /haiku|opus/.exec(q.model)[0] + ':' + q.output_config?.effort), ['haiku:max', 'haiku:max', 'opus:low', 'opus:low', 'opus:high', 'opus:high']);
  for (const q of r.reqs) {
    assert.ok(!q.tools.some((t) => /^(Agent|Workflow|Skill|mcp__.*)$/.test(t.name)), q.tools.map((t) => t.name).join());
    assert.ok(q.tools.some((t) => t.name === 'Edit'));
    assert.doesNotMatch(JSON.stringify(q), /"ttl":"1h"/);
  }
  // what the API caches first is identical for both Opus attempts, so the second can read it
  assert.deepEqual([r.reqs[4].tools, r.reqs[4].system], [r.reqs[2].tools, r.reqs[2].system]);
  assert.match(JSON.stringify(r.reqs[4].messages), /previous-attempt model=\\"opus:low\\"/);
}
console.log('e2e passed: real Claude Code CLI + ctx-holder plugin');
