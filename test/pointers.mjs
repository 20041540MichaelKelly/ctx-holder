// Prompt pointers (hook and rules) and one-time setup.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(join(tmpdir(), 'ctx-ptr-')), proj = join(home, 'p');
const put = (f, t) => { mkdirSync(dirname(join(proj, f)), { recursive: true }); writeFileSync(join(proj, f), t); };
put('src/auth/session.js', '// session tokens\nexport function refreshSession(user) {\n  return user.token\n}\nexport function expireSession(s) {\n  s.expired = true\n}\n');
put('src/billing/invoice.js', 'export function invoiceTotal(lines) {\n  return lines.length\n}\n');
put('src/ui/button.js', 'export function renderButton(label) {\n  return label\n}\n');
put('src/index.js', "import { refreshSession } from './auth/session.js'\nexport const start = refreshSession\n");
put('test/session.test.js', "import '../src/auth/session.js'\n");
const g = (...a) => execFileSync('git', ['-C', proj, ...a], { stdio: 'pipe' });
g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('add', '.'); g('commit', '-qm', 'init');
const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CTX_HOLDER_DB: join(home, 'm.db'), CTX_HOLDER_INDEX_DIR: join(home, 'idx'), CLAUDE_PROJECT_DIR: proj, PATH: `${join(home, '.local', 'bin')}:${process.env.PATH}` };
const hook = (f, p, e = {}) => { const r = spawnSync(process.execPath, ['--no-warnings', join(root, 'hooks', f)], { input: JSON.stringify({ cwd: proj, ...p }), encoding: 'utf8', env: { ...env, ...e } }); assert.equal(r.stderr, ''); return r.stdout ? JSON.parse(r.stdout) : null; };
const ask = (prompt, session = 'S', e) => hook('user-prompt-submit.mjs', { session_id: session, prompt }, e);

let o = ask('users get logged out when the session should refresh');
const text = o.hookSpecificOutput.additionalContext;
assert.match(text, /^- src\/auth\/session\.js: .*refreshSession \(line 2\).* · test: test\/session\.test\.js$/m);
assert.ok(text.length < 900, 'short');
assert.match(o.systemMessage, /^ctx-holder: pointed Claude at src\/auth\/session\.js/);
assert.equal(ask('the session refresh still logs users out'), null, 'not the same files twice in a session');
for (const p of ['yes, go ahead', '/compact', '! ls src/auth', 'thanks', 'write a haiku about weather', 'fix refreshSession in src/auth/session.js', 'fix refreshSession in session.js']) assert.equal(ask(p, 'N'), null, p);
assert.equal(ask('session refresh logs users out', 'X', { CTX_HOLDER_POINTERS: '0' }), null, 'off switch');

// was the pointer any good? Counted when Claude opens one of the files
hook('read-guard.mjs', { session_id: 'S', tool_name: 'Read', tool_input: { file_path: join(proj, 'src/auth/session.js') }, tool_response: '' });
hook('read-guard.mjs', { session_id: 'S', tool_name: 'Read', tool_input: { file_path: join(proj, 'src/index.js') }, tool_response: '' });
const cli = (...a) => spawnSync(process.execPath, ['--no-warnings', join(root, 'src/cli.mjs'), ...a], { cwd: proj, env, encoding: 'utf8' }).stdout;
assert.match(cli('doctor', '--exit-zero'), /pointed Claude at likely files for 1 request; it opened one of them in 1 \(100%\)/);

// setup: adds three things, is safe to repeat, leaves your own files alone, and undoes itself
const ex = join(home, '.claude', 'agents', 'Explore.md'), shim = join(home, '.local', 'bin', 'ctx-holder');
cli('setup', '--dry-run'); assert.equal(existsSync(ex), false);
cli('setup'); cli('setup');
assert.match(readFileSync(ex, 'utf8'), /^---\nname: Explore\n[\s\S]*\nmodel: haiku\n---/);
assert.match(spawnSync(shim, ['tips'], { cwd: proj, env, encoding: 'utf8' }).stdout, /✓ Run \/ctx-holder:setup once/, 'the terminal command works');
assert.match(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'), /statusline\.mjs/);
cli('setup', '--undo');
assert.equal(existsSync(ex), false); assert.equal(existsSync(shim), false);
assert.doesNotMatch(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'), /statusline\.mjs/);
writeFileSync(ex, 'mine'); cli('setup'); cli('setup', '--undo');
assert.equal(readFileSync(ex, 'utf8'), 'mine', 'your own Explore agent is never touched');
console.log('pointer and setup tests passed');
