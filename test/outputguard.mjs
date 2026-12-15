// Command output guard: classification, shortening, digest for output too long to show.
import assert from 'node:assert/strict';
import { classify, shorten, digest } from '../src/outputguard.mjs';

assert.deepEqual(['npm test', 'cd app && npm run build', 'python -m pytest -x', 'go test ./...', 'find . -type f', 'grep -rn foo src', 'grep -rl foo .', 'cat a.log', 'git diff', 'rg foo | head -50', 'ls -la'].map(classify),
  ['log', 'log', 'log', 'log', 'list', 'search', 'list', 'content', 'content', 'limited', 'other']);

const log = [...Array.from({ length: 2000 }, (_, i) => `tests/test_${i}.py::test_case PASSED [ ${Math.floor(i / 20)}%]`),
  'FAILED tests/test_bad.py::test_it[a b] - AssertionError: 1 != 2', 'E   assert 1 == 2', '==== 1 failed, 2000 passed in 3.1s ===='].join('\n');
const s = shorten('python -m pytest -v', log);
assert.ok(s && s.text.length < log.length / 10, 'a passing wall collapses');
for (const must of ['FAILED tests/test_bad.py::test_it[a b]', 'E   assert 1 == 2', '1 failed, 2000 passed']) assert.ok(s.text.includes(must), must);
assert.equal(shorten('python -m pytest', 'short output\n'), null, 'small output passes through');
assert.equal(shorten('cat big.txt', 'x'.repeat(20000).replace(/(.{80})/g, '$1\n')), null, 'asked-for content passes unless huge');

const grep = Array.from({ length: 400 }, (_, i) => `src/pkg${i % 4}/mod_${i}.py:${i}:    return value_${i}`).join('\n');
const g = shorten('grep -rn return src', grep);
assert.match(g.text, /^400 matching lines in 400 files:/);
for (let i = 0; i < 400; i++) assert.ok(g.text.includes(`mod_${i}.py`), `file mod_${i}.py still named`);

const d = digest('python -m pytest -v', log);
assert.ok(d.length <= 1800);
assert.match(d.split('\n')[1], /1 failed, 2000 passed/, 'summary first');
assert.match(d, /FAILED tests\/test_bad\.py::test_it\[a b\]/);
console.log('output guard tests passed');
