// The cascade on a realistic JavaScript project, with a stand-in for `claude`: installed
// dependencies, a check that already passes, what a failed attempt hands on, and clean-up.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, symlinkSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCascade, detectCheck, dependencyPaths, handoff, parseTiers, parseModel, DEFAULT_TIERS, RUN_TOOLS } from '../src/cascade.mjs';

const home = mkdtempSync(join(tmpdir(), 'ctx-casc-'));
const repo = join(home, 'app');
const put = (f, t) => { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), t); };
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' }).toString();
mkdirSync(repo); g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
put('.gitignore', 'node_modules\n.env.test\n');
put('package.json', JSON.stringify({ name: 'app', scripts: { test: 'node test/all.js' } }));
put('add.js', 'module.exports = () => 1\n');
put('test/all.js', "const fs = require('fs'), path = require('path')\nfor (const f of fs.readdirSync(__dirname)) if (f.endsWith('.test.js')) require('./' + f)\nfs.writeFileSync(path.join(__dirname, '..', 'report.txt'), 'made by the test run')\nconsole.log('ok')\n");
put('test/add.test.js', "require('assert').equal(require('../add')(), require('dep'))\nrequire('assert').equal(require('pkg-a'), 'workspace')\n");
put('packages/a/index.js', "module.exports = 'workspace'\n");
put('node_modules/dep/package.json', '{"name":"dep","main":"i.js"}'); put('node_modules/dep/i.js', 'module.exports = 2\n');
symlinkSync('../packages/a', join(repo, 'node_modules', 'pkg-a')); // a workspace package
put('.env.test', 'X=1\n');
g('add', '.'); g('commit', '-qm', 'init');

const bin = join(home, 'claude.cjs'), log = join(home, 'calls.jsonl');
writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'), a = process.argv.slice(2), at = (f) => a[a.indexOf(f) + 1];
const model = at('--model'), prompt = at('-p'), mode = at('--permission-mode');
const step = /Do NOT implement/.test(prompt) ? 'test' : mode === 'plan' ? 'plan' : model;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ step, model, prompt, allowed: a.includes('--allowedTools') ? at('--allowedTools') : null, cwd: process.cwd(), args: a, ttl: process.env.CLAUDE_CODE_PROMPT_CACHE_TTL || null, level: process.env.CLAUDE_CODE_EFFORT_LEVEL || null, env: fs.existsSync('.env.test'), addNow: fs.readFileSync('add.js', 'utf8') }) + '\\n');
if (process.env.BROKEN) { console.error(process.env.BROKEN); process.exit(1); }
const does = JSON.parse(process.env.DOES)[step] || {};
for (const [f, t] of Object.entries(does)) { if (t === null) fs.rmSync(f); else fs.writeFileSync(f, t); }
console.log(JSON.stringify({ total_cost_usd: 0.1, num_turns: 2, result: step === 'plan' ? 'THE PLAN' : 'ok' }));
`); chmodSync(bin, 0o755);
const run = (does, opts = {}) => {
  process.env.DOES = JSON.stringify(does); rmSync(log, { force: true });
  const r = runCascade({ task: 'make add return 2', verify: 'npm test', tiers: 'haiku,sonnet,opus', cwd: repo, claudeBin: bin, plan: 'opus', testModel: 'opus', ...opts });
  return { ...r, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [] };
};
const clean = () => { g('checkout', '-q', '.'); g('clean', '-fdq'); };
const GOOD = { 'add.js': 'module.exports = () => 2\n' };

assert.equal(detectCheck(repo), 'npm test');
assert.deepEqual(dependencyPaths(repo), ['node_modules'], 'dependencies only, not every ignored file');

// 1. A right answer is accepted in a project with installed dependencies (it used to be rejected at every tier)
let r = run({ haiku: GOOD });
assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.winner, 'haiku'); assert.equal(r.calls.length, 1);
assert.equal(readFileSync(join(repo, 'add.js'), 'utf8'), GOOD['add.js']);
assert.equal(existsSync(join(repo, 'report.txt')), false, 'files the check writes stay out of your tree');
assert.equal(r.calls[0].allowed, 'Bash(npm test),Bash(npm test *)', 'the model may run the check, and only the check');
assert.equal(existsSync(join(repo, 'node_modules', 'dep', 'i.js')), true);
clean();

// 2. Workspace packages resolve inside the scratch copy, not to your real files
r = run({ haiku: { ...GOOD, 'packages/a/index.js': "module.exports = 'broken'\n" }, sonnet: GOOD });
assert.equal(r.winner, 'sonnet', "Haiku's break in the workspace package was noticed");
assert.equal(r.calls.at(-1).addNow, 'module.exports = () => 1\n', 'each attempt starts from your code, not the last attempt');
assert.equal(new Set(r.calls.map((c) => c.cwd)).size, 1, 'one scratch folder for the whole run');
clean();

// 3. The check already passes: a failing test comes first, then the cheapest model has to pass it
put('add.js', GOOD['add.js']); g('commit', '-qam', 'done');
const T = { 'test/mul.test.js': "require('assert').equal(require('../mul')(2, 3), 6)\n" };
r = run({ test: T, haiku: { 'mul.js': 'module.exports = (a, b) => a * b\n' } }, { task: 'add mul(a, b)' });
assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(r.tests, ['test/mul.test.js']);
assert.deepEqual(r.calls.map((c) => c.step), ['test', 'haiku']); assert.match(r.calls[1].prompt, /test\/mul\.test\.js/);
assert.deepEqual([...r.files].sort(), ['mul.js', 'test/mul.test.js'], 'the test comes with the change');
assert.ok(Math.abs(r.totalUsd - 0.2) < 1e-9, 'the test is counted in the cost');
clean();
r = run({ test: T, haiku: { 'mul.js': 'x', 'test/mul.test.js': '' }, sonnet: { 'test/mul.test.js': null }, opus: { 'mul.js': 'module.exports = (a, b) => a * b\n' } }, { task: 'add mul', plan: null });
assert.deepEqual(r.attempts.map((a) => a.pass), [false, false, true], 'no tier may edit or delete the new test');
clean();
// a "test" that passes already, touches other files, or is missing stops the run before any tier
for (const [does, why] of [[{ 'test/x.test.js': '' }, /already passes/], [{ ...T, 'mul.js': 'x' }, /not tests \(mul\.js\)/], [{}, /wrote no test/]]) {
  r = run({ test: does, haiku: GOOD }, { task: 'add mul' });
  assert.equal(r.stopped, 'no-failing-test'); assert.match(r.message, why); assert.equal(r.attempts.length, 0);
  assert.equal(g('status', '--porcelain'), '', 'your tree is untouched');
}
assert.equal(run({}, { testModel: null }).stopped, 'check-already-passes');
// a check that cannot run costs nothing
r = run({}, { verify: 'no-such-command-xyz' });
assert.equal(r.stopped, 'check-cannot-run'); assert.equal(r.calls.length, 0);
// extra ignored files only when asked for
put('add.js', 'module.exports = () => 1\n');
assert.equal(run({ haiku: GOOD }).calls[0].env, false); put('add.js', 'module.exports = () => 1\n');
assert.equal(run({ haiku: GOOD }, { copy: ['.env.test'] }).calls[0].env, true);

// 4. The handoff finds a failure that is far from the end of the output
const out = ['FAILED tests/test_login.py::test_expiry - AssertionError: 401 != 200', ...Array.from({ length: 300 }, (_, i) => `noise ${i}`), 'exit 1'].join('\n');
const h = handoff({ tier: 'haiku', verify: 'pytest', reason: 'check failed', files: ['login.py'], patch: '+x'.repeat(5000), check: { out } });
assert.match(h, /test_expiry - AssertionError: 401 != 200/); assert.match(h, /It changed: login\.py/);
assert.ok(h.length < 8000, `${h.length} characters`);

// 5. Nothing left behind
assert.equal(g('worktree', 'list').trim().split('\n').length, 1);
// a compound check is never turned into a permission rule
r = run({ haiku: GOOD }, { verify: 'npm test && echo done', allowPassingCheck: true });
assert.equal(r.calls[0].allowed, null);

// 6. Finding the test command
const at = (files) => { const d = mkdtempSync(join(tmpdir(), 'ctx-det-')); for (const [f, t] of Object.entries(files)) writeFileSync(join(d, f), t); return detectCheck(d); };
assert.equal(at({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' }), null);
assert.equal(at({ 'package.json': '{"scripts":{"test":"vitest"}}', 'pnpm-lock.yaml': '' }), 'pnpm test');
assert.equal(at({ 'go.mod': 'module x' }), 'go test ./...');
assert.equal(at({ 'pyproject.toml': '[tool.pytest.ini_options]' }), 'python -m pytest -q');
assert.equal(at({ 'Makefile': 'build:\n\ttrue\ntest: build\n\ttrue\n' }), 'make test');
assert.equal(at({}), null);

// 7. Effort levels, the short tool list and the short cache
assert.deepEqual(parseTiers().map((t) => [t.label, t.model, t.effort]), [['haiku', 'haiku', null], ['opus:low', 'opus', 'low'], ['opus:high', 'opus', 'high']]);
assert.deepEqual(parseModel('sonnet+opus'), { label: 'sonnet+opus', model: 'sonnet', effort: null, advisor: 'opus' });
assert.deepEqual(parseModel('opus:low+fable'), { label: 'opus:low+fable', model: 'opus', effort: 'low', advisor: 'fable' });
assert.equal(parseModel('us.anthropic.claude-opus-4-5-v1:0').model, 'us.anthropic.claude-opus-4-5-v1:0', 'a provider id keeps its colon');
assert.throws(() => parseModel('opus:hihg'), /effort must be one of low, medium, high, xhigh, max/);
put('add.js', 'module.exports = () => 1\n');
const flag = (c, f) => (c.args.includes(f) ? c.args[c.args.indexOf(f) + 1] : null);
delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL; process.env.CLAUDE_CODE_EFFORT_LEVEL = 'max';
r = run({}, { tiers: DEFAULT_TIERS, plan: null });
assert.deepEqual(r.calls.map((c) => [c.model, flag(c, '--effort'), c.level]), [['haiku', null, 'max'], ['opus', 'low', null], ['opus', 'high', null]], "a tier's effort beats the environment's");
delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
assert.ok(r.calls.every((c) => flag(c, '--tools') === RUN_TOOLS && c.ttl === '5m'));
assert.ok(RUN_TOOLS.includes('ToolSearch'), 'without it every MCP tool definition is sent up front');
assert.equal(new Set(r.calls.map((c) => c.cwd)).size, 1, 'one folder, so Opus at high effort can reuse the start-up Opus at low effort cached');
// your own choices win
process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = '1h';
r = run({ haiku: GOOD }, { extraArgs: ['--tools', 'default'] });
assert.equal(r.calls[0].ttl, '1h'); assert.equal(r.calls[0].args.filter((a) => a === '--tools').length, 1); assert.equal(flag(r.calls[0], '--tools'), 'default');
delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL; put('add.js', 'module.exports = () => 1\n');
assert.equal(flag(run({ haiku: GOOD }, { lean: false }).calls[0], '--tools'), null); put('add.js', 'module.exports = () => 1\n');

// 8. Claude Code not starting is reported as that, not as a model that did nothing
process.env.BROKEN = 'error: unknown option --tools';
r = run({}); delete process.env.BROKEN;
assert.equal(r.ok, false); assert.match(r.attempts[0].reason, /^claude stopped with an error: error: unknown option --tools/); assert.equal(r.attempts[0].ran, false);
console.log('cascade tests passed');
