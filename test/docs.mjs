// AGENTS.md and docs/ARCHITECTURE.md are what the next agent trusts, so they must match the code:
// every module and setting is described, every path and command they name exists, versions agree.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const mjs = (d) => readdirSync(join(root, d)).filter((f) => f.endsWith('.mjs'));
const agents = read('AGENTS.md'), arch = read('docs/ARCHITECTURE.md'), readme = read('README.md');
const pkg = JSON.parse(read('package.json'));

for (const d of ['src', 'src/frugal', 'hooks', 'scripts']) {
  for (const f of mjs(d)) assert.ok(arch.includes(f), `docs/ARCHITECTURE.md does not mention ${d}/${f}`);
}
// settings: used in the code <=> documented
const used = new Set(['src', 'src/frugal', 'hooks', 'scripts'].flatMap((d) => mjs(d).flatMap((f) => read(join(d, f)).match(/CTX_HOLDER_[A-Z_]*[A-Z]/g) || [])));
const known = new Set((readme + arch).match(/CTX_HOLDER_[A-Z_]*[A-Z]/g));
for (const v of used) assert.ok(known.has(v), `${v} is used in the code but not in the README or docs/ARCHITECTURE.md`);
for (const v of known) assert.ok(used.has(v), `${v} is documented but no longer used`);
// tables and paths they name
for (const [, t] of read('src/store.mjs').matchAll(/CREATE (?:VIRTUAL )?TABLE IF NOT EXISTS (\w+)/g)) assert.ok(arch.includes('`' + t + '`'), `table ${t} is not described`);
for (const [name, text] of [['AGENTS.md', agents], ['docs/ARCHITECTURE.md', arch]]) {
  for (const [, p] of text.matchAll(/`((?:src|hooks|scripts|test|bench|docs|commands|\.claude-plugin)\/[\w./-]*)`/g)) assert.ok(existsSync(join(root, p)), `${name} names ${p}, which does not exist`);
  for (const [, s] of text.matchAll(/npm run ([\w:]+)/g)) assert.ok(pkg.scripts[s], `${name} names npm run ${s}, which does not exist`);
}
for (const f of mjs('test')) {
  assert.ok(agents.includes('`' + f.replace('.mjs', '') + '`'), `AGENTS.md does not list the ${f} suite`);
  assert.ok(pkg.scripts.test.includes(`test/${f}`), `npm test does not run test/${f}`);
}
// one version everywhere
assert.equal(JSON.parse(read('.claude-plugin/plugin.json')).version, pkg.version);
assert.ok(read('src/server.mjs').includes(`version: '${pkg.version}'`), 'src/server.mjs has another version');
assert.ok(read('CHANGELOG.md').includes(`## ${pkg.version}`), 'CHANGELOG.md has no entry for this version');
// it loads in every session
assert.ok(agents.length / 4 < 1300, `AGENTS.md is ~${Math.round(agents.length / 4)} tokens: move detail to docs/ARCHITECTURE.md`);
assert.match(read('CLAUDE.md'), /^@AGENTS\.md$/m);
console.log('docs tests passed');
