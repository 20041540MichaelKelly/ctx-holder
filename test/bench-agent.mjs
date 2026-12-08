// Pure parts of the agent A/B harness (no network, no Claude Code).
import assert from 'node:assert/strict';
import { issueRefs, issueFor, issuePrompt } from '../bench/agent/issues.mjs';
import { stripCode } from '../bench/vague.mjs';

assert.deepEqual(issueRefs('Fix subdomain inheritance (fixes #4834), see (#4840)'), { fixes: [4834], prs: [4840] });
assert.deepEqual(issueRefs('Closes: #12. Resolved #13'), { fixes: [12, 13], prs: [] });
const gh = { 10: { number: 10, title: 'Crash on empty body', body: 'Steps:\n<!-- template -->\n1. post nothing' },
  20: { number: 20, pull_request: {}, title: 'Fix crash', body: 'This fixes #10.' }, 30: { number: 30, pull_request: {}, title: 'Refactor', body: 'no link' } };
const get = async (slug, n) => gh[n] || null;
assert.equal((await issueFor('o/r', 'Fix crash (fixes #10)', get)).number, 10, 'direct issue');
assert.equal((await issueFor('o/r', 'Fix crash (#20)', get)).number, 10, 'through the pull request body');
assert.equal((await issueFor('o/r', 'fixes #20', get)).number, 10, '"fixes" naming a pull request');
assert.equal(await issueFor('o/r', 'Refactor (#30)', get), null, 'no linked issue');
assert.equal(issuePrompt(gh[10]), 'Crash on empty body\n\nSteps:\n\n1. post nothing');
assert.equal(stripCode('Fix router.use skipping `next()` in Layer handle', new Set(['layer', 'handle'])), 'Fix skipping in');
console.log('bench agent tests passed');
