// End-to-end smoke test: speaks MCP to the server over stdio and runs the hooks.
// Usage: node --no-warnings test/smoke.mjs
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const proj = mkdtempSync(join(tmpdir(), 'ctxproj-'));
mkdirSync(join(proj, '.git'));
mkdirSync(join(proj, 'src'));
writeFileSync(join(proj, 'src', 'auth.ts'), 'export function login() {}\n');
const env = { ...process.env, HOME: proj, USERPROFILE: proj, CTX_HOLDER_DB: join(proj, 'test.db'), CLAUDE_PROJECT_DIR: proj };

const srv = spawn(process.execPath, ['--no-warnings', join(root, 'src/server.mjs')], { cwd: proj, env });
let buf = ''; const waiters = new Map();
srv.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    waiters.get(m.id)?.(m); waiters.delete(m.id);
  }
});
let nextId = 1;
const rpc = (method, params) => new Promise((res) => {
  const id = nextId++; waiters.set(id, res);
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result.content[0].text;

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
assert.equal(init.result.serverInfo.name, 'ctx-holder');
srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

const tools = (await rpc('tools/list')).result.tools.map((t) => t.name);
assert.deepEqual(tools.sort(), ['context_for', 'forget', 'get_file_summary', 'recall', 'remember', 'set_file_summary']);

console.log(await call('remember', { content: 'Auth uses JWT in httpOnly cookies, refresh tokens rotate every 15 minutes', kind: 'decision', importance: 8, files: ['src/auth.ts'] }));
console.log(await call('remember', { content: 'Never run migrations against prod from a laptop; CI pipeline only', kind: 'gotcha', importance: 9 }));
console.log(await call('remember', { content: 'Prefer table-driven tests in Go packages', kind: 'preference', importance: 4 }));
const dup = await call('remember', { content: 'prefer table-driven  tests in Go packages', kind: 'preference', importance: 6 });
assert.match(dup, /Updated/);

const rec = await call('recall', { query: 'how does authentication and token refresh work?' });
console.log('recall ->\n' + rec);
assert.match(rec, /JWT/);
assert.doesNotMatch(rec, /table-driven/);

assert.match(await call('get_file_summary', { path: 'src/auth.ts' }), /No summary/);
await call('set_file_summary', { path: 'src/auth.ts', summary: 'login() entry point; issues JWT cookie.' });
assert.doesNotMatch(await call('get_file_summary', { path: 'src/auth.ts' }), /STALE/);
writeFileSync(join(proj, 'src', 'auth.ts'), 'export function login() { /* changed */ }\n');
assert.match(await call('get_file_summary', { path: 'src/auth.ts' }), /STALE/);
assert.match(await call('get_file_summary', { path: 'src' }), /auth\.ts \(STALE\)/);

const bad = await rpc('tools/call', { name: 'remember', arguments: { content: 'x', kind: 'nonsense' } });
assert.equal(bad.result.isError, true);
const unknown = await rpc('nope/method', {});
assert.equal(unknown.error.code, -32601);
console.log(await call('memory_stats', {}));
assert.match(await call('recall', {}), /#\d+/, 'empty recall lists recent memories');
srv.stdin.end();

const hook = (file, payload, extraEnv = {}) => spawnSync(process.execPath, ['--no-warnings', join(root, 'hooks', file)],
  { input: JSON.stringify(payload), encoding: 'utf8', env: { ...env, ...extraEnv } });

const ss = hook('session-start.mjs', { cwd: proj, hook_event_name: 'SessionStart' });
console.log('--- SessionStart output ---\n' + ss.stdout);
assert.match(ss.stdout, /migrations/);
// the user sees that it is on (systemMessage: shown to the user, never sent to Claude)
assert.match(JSON.parse(ss.stdout).systemMessage, /^ctx-holder \d+\.\d+\.\d+ is on · .* \/ctx-holder:status/);
assert.equal(JSON.parse(hook('session-start.mjs', { cwd: proj, source: 'resume' }).stdout).systemMessage, undefined, 'only on a fresh start');
// how to get the most from it: three tips, unused features first; CTX_HOLDER_TIPS=0 hides them
{
  const msg = JSON.parse(ss.stdout).systemMessage;
  assert.match(msg, /\nTo get the most from it:\n(  • .+\n){3}  \(all tips: \/ctx-holder:tips/);
  assert.match(msg, /use context_for to find the code/, 'context_for not used yet here, so it is suggested');
  assert.doesNotMatch(JSON.parse(hook('session-start.mjs', { cwd: proj }, { CTX_HOLDER_TIPS: '0' }).stdout).systemMessage, /To get the most/);
  const { pickTips } = await import('../src/tips.mjs');
  const used = { kinds: new Set(['context']), model: 'opusplan', statusline: true, cascade: true };
  assert.notDeepEqual(pickTips(used, 1).map((t) => t.id), pickTips(used, 2).map((t) => t.id), 'the rest rotate between sessions');
}
// long command output: shortened with the full text kept; the same output again is not resent
{
  const big = Array.from({ length: 1500 }, (_, i) => `tests/test_${i}.py::test_x PASSED`).join('\n') + '\nFAILED tests/test_bad.py::test_y - boom\n=== 1 failed, 1500 passed in 1.0s ===';
  const ev = { session_id: 'OG1', cwd: proj, tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: big, stderr: '', interrupted: false, isImage: false, noOutputExpected: false } };
  const outDir = join(proj, 'outs');
  const r1 = JSON.parse(hook('output-guard.mjs', ev, { CTX_HOLDER_OUTPUT_DIR: outDir }).stdout);
  const t1 = r1.hookSpecificOutput.updatedToolOutput.stdout;
  assert.match(t1, /FAILED tests\/test_bad\.py::test_y/); assert.match(t1, /1 failed, 1500 passed/);
  const saved = t1.match(/Full output: (\S+\.txt)/)[1];
  assert.equal(readFileSync(saved, 'utf8'), big, 'the full output is kept');
  assert.match(r1.systemMessage, /`npm test` output shortened/);
  const r2 = JSON.parse(hook('output-guard.mjs', ev, { CTX_HOLDER_OUTPUT_DIR: outDir }).stdout);
  assert.match(r2.hookSpecificOutput.updatedToolOutput.stdout, /same output as the last time this exact command ran/);
  // too long for Claude Code to show: it saved the output itself; the guard puts the digest first
  const pf = join(proj, 'persisted.txt'); writeFileSync(pf, big + '\n'.repeat(1) + 'x'.repeat(10));
  const r3 = JSON.parse(hook('output-guard.mjs', { ...ev, session_id: 'OG2', tool_response: { ...ev.tool_response, stdout: big.slice(0, 30000), persistedOutputPath: pf, persistedOutputSize: 99999 } }, { CTX_HOLDER_OUTPUT_DIR: outDir }).stdout);
  const t3 = r3.hookSpecificOutput.updatedToolOutput;
  assert.match(t3.stdout, /^\d+ lines; the summary and failures first:\n=== 1 failed, 1500 passed/); assert.equal(t3.persistedOutputPath, pf);
  assert.equal(hook('output-guard.mjs', ev, { CTX_HOLDER_OUTPUT_GUARD: '0' }).stdout, '', 'off switch');
}
// Node 22.5-22.12 re-run themselves with --experimental-sqlite; the same path, forced here, must pass stdin/stdout through
{
  const { nodeTooOld, sqliteFlagNeeded } = await import('../src/sqlite.mjs');
  assert.deepEqual(['20.11.0', '22.4.1', '22.5.0', '22.12.0', '22.13.0', '24.1.0'].map((v) => [nodeTooOld(v), sqliteFlagNeeded(v)]),
    [[true, false], [true, false], [false, true], [false, true], [false, false], [false, false]]);
  const re = hook('session-start.mjs', { cwd: proj, source: 'resume' }, { CTX_HOLDER_TEST_REEXEC: '1' });
  assert.equal(JSON.parse(re.stdout).hookSpecificOutput.additionalContext, JSON.parse(hook('session-start.mjs', { cwd: proj, source: 'resume' }).stdout).hookSpecificOutput.additionalContext);
  const srv2 = spawn(process.execPath, ['--no-warnings', join(root, 'src/server.mjs')], { cwd: proj, env: { ...env, CTX_HOLDER_TEST_REEXEC: '1' } });
  const tools = await new Promise((res, rej) => {
    let b = ''; const t = setTimeout(() => rej(new Error('server under re-exec did not answer')), 15000);
    srv2.stdout.on('data', (d) => { b += d; for (const l of b.split('\n')) { try { const m = JSON.parse(l); if (m.id === 2) { clearTimeout(t); res(m.result.tools.length); } } catch { /* partial */ } } });
    for (const m of [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]) srv2.stdin.write(JSON.stringify(m) + '\n');
  });
  srv2.kill();
  assert.ok(tools >= 6, 'MCP server works through the re-exec');
}

// approved plans become memories: recalled later, pointed to (not pasted) at session start, newest 5 kept
{
  const { planFiles, planText } = await import('../src/plans.mjs');
  assert.deepEqual(planFiles('1. Edit `src/auth.ts` and lib/retry.py\n2. Test in tests/test_auth.py (auth.ts again)'), ['src/auth.ts', 'lib/retry.py', 'tests/test_auth.py', 'auth.ts']);
  mkdirSync(join(proj, '.claude', 'plans'), { recursive: true });
  writeFileSync(join(proj, '.claude', 'plans', 'p.md'), '# Plan\nTouch src/auth.ts');
  assert.equal(planText({ cwd: proj, tool_input: {} }, { env: { CLAUDE_CONFIG_DIR: join(proj, 'nowhere') } }), '# Plan\nTouch src/auth.ts', 'newest recent plan file');
  for (let i = 1; i <= 7; i++) hook('plan.mjs', { cwd: proj, tool_name: 'ExitPlanMode', tool_input: { plan: `Plan ${i}: rotate the refresh token in src/auth.ts before expiry, step ${i}` } });
  const r = hook('user-prompt-submit.mjs', { cwd: proj, prompt: 'continue the refresh token rotation plan' });
  assert.match(r.stdout, /Approved plan \(\d{4}-\d\d-\d\d\): Plan 7: rotate the refresh token/);
  const start = JSON.parse(hook('session-start.mjs', { cwd: proj, source: 'resume' }).stdout).hookSpecificOutput.additionalContext;
  assert.match(start, /Latest approved plan: memory #\d+ from \d{4}-\d\d-\d\d \(src\/auth\.ts\)/);
  assert.doesNotMatch(start, /Plan 7: rotate/, 'the plan itself is not pasted into every session');
  const { Store } = await import('../src/store.mjs');
  const st = new Store({ dbPath: join(proj, 'test.db'), project: proj });
  assert.equal(st.db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE kind = 'plan'`).get().n, 5);
  st.close();
}

// status line: near 200k on Opus in an opusplan-looking session (Sonnet answered earlier), warn
{
  const tp = join(proj, 'opl.jsonl');
  const call = (model, read) => JSON.stringify({ type: 'assistant', message: { id: 'm' + read, model, usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: read } } });
  writeFileSync(tp, [call('claude-sonnet-5-5', 1000), call('claude-opus-5-5', 170000)].join('\n') + '\n');
  const sl = (model) => spawnSync(process.execPath, ['--no-warnings', join(root, 'scripts', 'statusline.mjs')], { input: JSON.stringify({ transcript_path: tp, model: { id: model }, cwd: proj }), encoding: 'utf8', env }).stdout;
  assert.match(sl('claude-opus-5-5'), /⚠ 171k context: opusplan may leave Opus past 200k/);
  assert.doesNotMatch(sl('claude-sonnet-5-5'), /⚠/, 'only while Opus answers');
}

const up = hook('user-prompt-submit.mjs', { cwd: proj, prompt: 'fix the refresh token bug in auth' });
console.log('--- UserPromptSubmit output ---\n' + up.stdout);
assert.match(up.stdout, /JWT/);

const none = hook('user-prompt-submit.mjs', { cwd: proj, prompt: 'write a haiku about weather' });
assert.equal(none.stdout, '', 'irrelevant prompt should inject nothing');

const child = hook('user-prompt-submit.mjs', { cwd: proj, prompt: 'refresh token auth' }, { CTX_HOLDER_CHILD: '1' });
assert.equal(child.stdout, '');

const hv = hook('harvest.mjs', { cwd: proj, transcript_path: '/nonexistent' });
assert.equal(hv.status, 0);

// Savings display: hook -> systemMessage (user only), status line, CLI. None of it reaches the model.
const { Store } = await import(join(root, 'src/store.mjs'));
const st = new Store({ dbPath: join(proj, 'test.db'), project: proj });
st.recordSaving({ used: 2000, baseline: 9000 });
st.close();
const sv = hook('savings.mjs', { cwd: proj, session_id: 'S1', tool_name: 'mcp__plugin_ctx-holder_ctx-holder__context_for' });
const msg = JSON.parse(sv.stdout).systemMessage;
console.log('--- PostToolUse savings ---\n' + msg);
assert.match(msg, /saved ~7\.0k \(78%\) tokens/);
assert.equal(hook('savings.mjs', { cwd: proj, session_id: 'S1', tool_name: 'mcp__ctx-holder__context_for' }).stdout, '', 'each call is reported once');
assert.equal(hook('savings.mjs', { cwd: proj, tool_name: 'Read' }).stdout, '');
const sl = spawnSync(process.execPath, ['--no-warnings', join(proj, '.ctx-holder', 'statusline.mjs')],
  { input: JSON.stringify({ session_id: 'S1', workspace: { project_dir: proj } }), encoding: 'utf8', env });
console.log('--- status line ---\n' + sl.stdout);
assert.match(sl.stdout, /session ↓7\.0k \(78%\)/);

console.log('\nALL SMOKE TESTS PASSED');
