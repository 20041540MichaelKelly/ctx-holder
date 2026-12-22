// Tests for Frugal Context: tokenizer, parser, packer budget, ledger, and an end-to-end run
// on a throwaway git repository. Usage: node --no-warnings test/frugal.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitIdentifier, codeTerms } from '../src/frugal/tokenize.mjs';
import { parseFile } from '../src/frugal/parse.mjs';
import { unitize, packBudget, lineInfo } from '../src/frugal/pack.mjs';
import { personalizedPageRank } from '../src/frugal/graph.mjs';
import { FrugalContext } from '../src/frugal/index.mjs';

// tokenizer
assert.deepEqual(splitIdentifier('getHTTPResponse2'), ['get', 'http', 'response', '2']);
assert.deepEqual(splitIdentifier('user_id'), ['user', 'id']);
assert.ok(codeTerms('refreshSessionToken').includes('refreshsessiontoken'));
assert.ok(codeTerms('refreshSessionToken').includes('refresh'));

// parser: braces inside TS generics must not close the class
const ts = [
  'export class Hono<E extends Env = {}, S = {}> {',
  '  get = (path: string) => {',
  '    return this.add("GET", path)',
  '  }',
  '  private add(method: string, path: string) {',
  '    const r = { method, path }',
  '    this.routes.push(r)',
  '    return this',
  '  }',
  '}',
].join('\n');
const p = parseFile('src/hono.ts', ts);
const cls = p.defs.find((d) => d.name === 'Hono');
assert.equal(cls.end, 9, 'class spans to its real closing brace');
assert.deepEqual(cls.children.map((d) => d.name).sort(), ['add', 'get']);

const py = 'class A:\n    def f(self, x):\n        """Doc line."""\n        y = x + 1\n        return y\n\ndef g():\n    return 2\n';
const pp = parseFile('a.py', py);
assert.deepEqual(pp.defs.map((d) => d.name), ['A', 'f', 'g']);

// packer respects the budget and prefers the matching body
const unit = unitize(p);
const files = [{ path: 'src/hono.ts', p: 1, unit, chunkScores: unit.chunks.map((c) => (c.name === 'add' ? 5 : 0)) }];
const res = packBudget(files, 80);
assert.ok(res.tokens <= 80, `packed ${res.tokens} tokens into a budget of 80`);
assert.ok(res.text.includes('this.routes.push(r)'), 'matching body expanded');

// adaptive stop: a strong file and a long, barely relevant one. With no stopping rule the packer
// spends the budget on the weak file too; with one it stops after the strong file.
const weakSrc = Array.from({ length: 40 }, (_, i) => `export function helper${i}(x: number) {\n  const y = x * ${i}\n  return y + ${i}\n}\n`).join('\n');
const weak = unitize(parseFile('src/weak.ts', weakSrc));
const two = [files[0], { path: 'src/weak.ts', p: 0.01, unit: weak, chunkScores: weak.chunks.map(() => 1) }];
const fill = packBudget(two, 3000);
const stop = packBudget(two, 3000, { minDensity: 2e-4 });
assert.ok(fill.files.includes('src/weak.ts'), 'fixed budget fills with the weak file');
assert.deepEqual(stop.files, ['src/hono.ts'], 'stopping rule leaves the weak file out');
assert.ok(stop.tokens < fill.tokens && stop.text.includes('this.routes.push(r)'));
assert.deepEqual(packBudget(two, 3000, { minDensity: 0 }).text, fill.text, 'minDensity 0 is the old behaviour');
assert.ok(packBudget(two, 60, { minDensity: 2e-4 }).tokens <= 60, 'the cap still holds');

// gzip information: a repeated line adds fewer bytes than a novel one
const win = 'import { a } from "./a"\nimport { b } from "./b"\n';
assert.ok(lineInfo(win, 'import { a } from "./a"') < lineInfo(win, 'const total = prices.reduce((s, x) => s + x.amount, 0)'));

// personalised PageRank flows from the seed to its neighbour
const adj = new Map([['a', new Map([['b', 1]])], ['b', new Map([['a', 1], ['c', 1]])], ['c', new Map([['b', 1]])]]);
const pr = personalizedPageRank(adj, new Map([['a', 1]]));
assert.ok(pr.get('b') > pr.get('c'));

// end to end on a throwaway repo
const dir = mkdtempSync(join(tmpdir(), 'frugal-'));
const g = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
mkdirSync(join(dir, 'src'));
writeFileSync(join(dir, 'src', 'session.ts'), 'import { sign } from "./jwt"\n\nexport function refreshSession(token: string) {\n  const claims = decode(token)\n  if (claims.exp < Date.now()) throw new Error("expired")\n  return sign({ sub: claims.sub })\n}\n\nexport function decode(t: string) {\n  return JSON.parse(atob(t.split(".")[1]))\n}\n');
writeFileSync(join(dir, 'src', 'jwt.ts'), 'export function sign(claims: object) {\n  const header = btoa("{}")\n  const body = btoa(JSON.stringify(claims))\n  return `${header}.${body}.sig`\n}\n');
writeFileSync(join(dir, 'src', 'billing.ts'), 'export function invoiceTotal(lines: number[]) {\n  let total = 0\n  for (const l of lines) total += l\n  return total\n}\n');
g('add', '.'); g('commit', '-qm', 'initial session and billing code');
writeFileSync(join(dir, 'src', 'session.ts'), '// session handling\n' + execFileSync('cat', [join(dir, 'src', 'session.ts')]).toString());
g('commit', '-qam', 'fix expired session token refresh');

const cacheDir = mkdtempSync(join(tmpdir(), 'ctxidx-'));
const fc = new FrugalContext(dir, { cacheDir });
const r1 = fc.contextFor('session token refresh fails after expiry', { budget: 400 });
assert.equal(r1.ranking[0][0], 'src/session.ts', 'most relevant file ranks first');
assert.ok(r1.tokens <= 400);
assert.ok(r1.text.includes('refreshSession'));
const r2 = fc.contextFor('session token refresh fails after expiry', { budget: 400 });
assert.ok(r2.reused > 0 && r2.text.includes('unchanged'), 'second call references instead of resending');
// no budget: the adaptive default answers without filling the 8,000-token cap on a tiny repo
const ra = new FrugalContext(dir, { cacheDir }).contextFor('session token refresh fails after expiry');
// opt-in automatic context in the prompt hook: added for a new task, not repeated for the same one, off by default
{
  const hookEnv = (extra) => ({ ...process.env, CTX_HOLDER_INDEX_DIR: cacheDir, CTX_HOLDER_DB: join(cacheDir, 'm.db'), CLAUDE_PROJECT_DIR: dir, ...extra });
  const context = (t) => (t ? JSON.parse(t).hookSpecificOutput.additionalContext : '');
  const prompt = (p, extra) => context(execFileSync(process.execPath, ['--no-warnings', new URL('../hooks/user-prompt-submit.mjs', import.meta.url).pathname],
    { input: JSON.stringify({ session_id: 'P1', cwd: dir, prompt: p }), env: hookEnv(extra) }).toString());
  assert.doesNotMatch(prompt('session token refresh fails after expiry', {}), /code-context/, 'off by default');
  const first = prompt('session token refresh fails after expiry', { CTX_HOLDER_AUTO_CONTEXT: '1' });
  assert.match(first, /<code-context[\s\S]*refreshSession/);
  assert.doesNotMatch(prompt('refreshSession still fails after token expiry', { CTX_HOLDER_AUTO_CONTEXT: '1' }), /code-context/, 'same task: not repeated');
  // planning: a one-time pointer to context_for, and with CTX_HOLDER_AUTO_CONTEXT=plan a signatures-only map
  const plan = (sid, p, extra) => context(execFileSync(process.execPath, ['--no-warnings', new URL('../hooks/user-prompt-submit.mjs', import.meta.url).pathname],
    { input: JSON.stringify({ session_id: sid, cwd: dir, prompt: p, permission_mode: 'plan' }), env: hookEnv(extra) }).toString());
  assert.match(plan('PL1', 'plan a fix for session token refresh', {}), /call the context_for tool/);
  assert.doesNotMatch(plan('PL1', 'plan the token refresh fix in more detail', {}), /call the context_for tool/, 'once per session');
  assert.doesNotMatch(prompt('session token refresh fails after expiry', {}), /call the context_for tool/, 'not outside plan mode');
  const map = plan('PL2', 'plan a fix for session token refresh after expiry', { CTX_HOLDER_AUTO_CONTEXT: 'plan' });
  assert.match(map, /<code-context source="ctx-holder" note="map of likely files, signatures only">/);
  assert.match(map, /refreshSession/);
  assert.doesNotMatch(prompt('session token refresh fails after expiry', { CTX_HOLDER_AUTO_CONTEXT: 'plan' }), /code-context/, 'plan maps only in plan mode');
  assert.match(plan('PL3', 'plan a fix for session token refresh after expiry', {}), /note="map of likely files, signatures only"/, 'on by default while planning');
  assert.doesNotMatch(plan('PL4', 'plan a fix for session token refresh after expiry', { CTX_HOLDER_AUTO_CONTEXT: '0' }), /code-context/, '0 turns it off');
}
assert.ok(ra.tokens < 8000 && ra.text.includes('refreshSession') && !/budget \d/.test(ra.text.split('\n')[0]), ra.text.split('\n')[0]);

console.log('frugal tests passed');

// body-level ledger: a larger budget re-packs the same file with more bodies, so the block
// differs, but bodies already sent must come back as references, not as code
const fc2 = new FrugalContext(dir, { cacheDir });
fc2.contextFor('session token refresh fails after expiry', { budget: 150 });
const r3 = fc2.contextFor('session token refresh fails after expiry', { budget: 400 });
assert.ok(/body of \S+ unchanged since context_for call #1|identical to what context_for call #1/.test(r3.text), r3.text);
assert.ok(r3.reused > 0);
console.log('ledger tests passed');

// disk cache: a new instance loads the saved index and gives the same answer
const { readdirSync } = await import('node:fs');
assert.equal(readdirSync(cacheDir).filter((f) => f.endsWith('.v8')).length, 1, 'index saved to disk');
const fc3 = new FrugalContext(dir, { cacheDir });
assert.ok(fc3.cache.size >= 3, 'index loaded from disk');
assert.deepEqual(fc3.contextFor('session token refresh fails after expiry', { budget: 400 }).ranking.map((r) => r[0]), r1.ranking.map((r) => r[0]));
// new commit: history is read incrementally
writeFileSync(join(dir, 'src', 'billing.ts'), '// billing\n' + execFileSync('cat', [join(dir, 'src', 'billing.ts')]).toString());
g('commit', '-qam', 'billing tweak');
fc3.index();
assert.equal(fc3.commits.length, 3);
assert.equal(fc3.commits.at(-1).subject, 'billing tweak');
console.log('cache tests passed');
