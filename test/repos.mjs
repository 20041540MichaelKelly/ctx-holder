// Cross-repo search: repos found from transcripts, settings and env; one combined index.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'ctxrepos-'));
process.env.HOME = home;
process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
process.env.CTX_HOLDER_INDEX_DIR = join(home, 'idx');
delete process.env.CTX_HOLDER_REPOS;

const mkrepo = (name, files) => {
  const d = join(home, 'code', name);
  for (const [p, t] of Object.entries(files)) { mkdirSync(join(d, p, '..'), { recursive: true }); writeFileSync(join(d, p), t); }
  const g = (...a) => execFileSync('git', ['-C', d, ...a], { stdio: 'pipe' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('add', '.'); g('commit', '-qm', 'init');
  return d;
};
const web = mkrepo('web', {
  'src/app.js': "import { render } from './view.js'\nexport function startApp() {\n  return render('home')\n}\n",
  'src/view.js': "export function render(page) {\n  return '<main>' + page + '</main>'\n}\n",
});
const api = mkrepo('api', {
  'src/invoice.js': "export function calculateInvoiceTotal(lines, taxRate) {\n  const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0)\n  return subtotal * (1 + taxRate)\n}\n",
  'src/server.js': "import { calculateInvoiceTotal } from './invoice.js'\nexport function handleInvoiceRequest(req) {\n  return calculateInvoiceTotal(req.lines, req.taxRate)\n}\n",
});
const lib = mkrepo('lib', { 'src/dates.js': 'export function parseIsoDate(s) {\n  return new Date(s)\n}\n' });
const unused = mkrepo('unused', { 'src/x.js': 'export const x = 1\n' });

const { discoverRepos, repoPrefix, gitRoot } = await import('../src/repos.mjs');
assert.equal(gitRoot(join(api, 'src', 'invoice.js')), api);
assert.equal(repoPrefix(web, api), '../api/');
assert.deepEqual(discoverRepos(web, { startDir: web }), [], 'nothing recorded yet');

// a session in `web` that read a file in `api` and cd'ed into `lib` (as Claude Code records it)
const pdir = join(home, '.claude', 'projects', web.replace(/[^A-Za-z0-9]/g, '-'));
mkdirSync(pdir, { recursive: true });
const now = new Date().toISOString();
const recs = [
  { type: 'attachment', cwd: web, timestamp: now, attachment: { type: 'environment', snapshot: { workingDirectory: web, additionalWorkingDirectories: [] } } },
  { type: 'assistant', cwd: web, timestamp: now, message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: join(api, 'src', 'invoice.js') } }] } },
  { type: 'assistant', cwd: web, timestamp: now, message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'cd ../lib && git status' } }] } },
  { type: 'assistant', cwd: web, timestamp: now, message: { content: [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: join(home, '.claude', 'settings.json') } }] } },
];
writeFileSync(join(pdir, 's1.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
let found = discoverRepos(web, { startDir: web });
assert.deepEqual(found.map((r) => r.root).sort(), [api, lib].sort(), 'repos used in the session, never ~/.claude or the project itself');
assert.ok(found.every((r) => r.source === 'session'));

// settings and env come first
mkdirSync(join(web, '.claude'), { recursive: true });
writeFileSync(join(web, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { additionalDirectories: ['../unused'] } }));
found = discoverRepos(web, { startDir: web });
assert.equal(found[0].root, unused); assert.equal(found[0].source, 'settings');
writeFileSync(join(web, '.claude', 'settings.local.json'), '{}');

// a transcript that grows is re-read from where it stopped
const { appendFileSync } = await import('node:fs');
const other = mkrepo('other', { 'src/o.js': 'export const o = 1\n' });
appendFileSync(join(pdir, 's1.jsonl'), JSON.stringify({ type: 'assistant', cwd: other, timestamp: new Date().toISOString(), message: { content: [] } }) + '\n');
assert.ok(discoverRepos(web, { startDir: web }).some((r) => r.root === other), 'new lines picked up');

// context_for from `web` finds the invoice code in `api`
const { projectContext, reposArg } = await import('../src/frugal/session.mjs');
const fc = projectContext(web);
const r = fc.contextFor('invoice total is wrong when tax rate applies', { budget: 1500 });
assert.match(r.text, /### \.\.\/api\/src\/invoice\.js/, 'file from the other repo, labelled with its path');
assert.match(r.text, /searched \d repos/);
assert.equal(r.ranking[0][0], '../api/src/invoice.js', 'and ranked first');
assert.ok(r.baseline > 0);
// the import graph works inside the other repo
assert.ok(r.ranking.some(([p]) => p === '../api/src/server.js'));
// [] = this repo only
const solo = fc.contextFor('invoice total is wrong when tax rate applies', { budget: 1500, repos: reposArg(web, []) });
assert.ok(!/\.\.\/api/.test(solo.text));
// an explicit list
const only = fc.contextFor('parse iso date', { budget: 800, repos: reposArg(web, ['../lib']) });
assert.match(only.text, /\.\.\/lib\/src\/dates\.js/); assert.ok(!/\.\.\/api/.test(only.text));
// the main repo still wins for its own code
const own = fc.contextFor('render the home page view', { budget: 800 });
assert.ok(['src/view.js', 'src/app.js'].includes(own.ranking[0][0]));

// off switch
process.env.CTX_HOLDER_SESSION_REPOS = '0';
assert.deepEqual(discoverRepos(web, { startDir: web }), []);
console.log('repos tests passed');
