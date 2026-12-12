// Read guard: runs hooks/read-guard.mjs the way Claude Code does (JSON on stdin).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skeletonView, outlinePays, promptState, planSwitchLikely } from '../src/readguard.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const proj = mkdtempSync(join(tmpdir(), 'ctxrg-'));
mkdirSync(join(proj, '.git')); mkdirSync(join(proj, 'src'));
const env = { ...process.env, HOME: proj, CTX_HOLDER_DB: join(proj, 'm.db'), CLAUDE_PROJECT_DIR: proj, CTX_HOLDER_SKELETON_TOKENS: '1500' };

// a large file: 40 functions, one about retries
let big = "import { log } from './log'\n\n";
for (let i = 0; i < 40; i++) {
  const name = i === 17 ? 'retryWithBackoff' : `helper${i}`;
  big += `export function ${name}(input) {\n` + Array.from({ length: 6 }, (_, k) => `  const v${k} = input.value${k} * ${i + k} // step ${k} of ${name}`).join('\n') +
    (i === 17 ? '\n  const delay = backoff(attempt) // retry delay grows' : '') + '\n  return v0\n}\n\n';
}
const file = join(proj, 'src', 'big.js');
writeFileSync(file, big);
writeFileSync(join(proj, 'src', 'small.js'), 'export const small = 1\n'.repeat(120));

const hook = (name, payload) => spawnSync(process.execPath, ['--no-warnings', join(root, 'hooks', name)], { input: JSON.stringify(payload), encoding: 'utf8', env });
const read = (path, extra = {}) => {
  const r = hook('read-guard.mjs', { session_id: 'S', cwd: proj, tool_name: 'Read', tool_input: { file_path: path, ...extra } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout) : null;
};

hook('user-prompt-submit.mjs', { session_id: 'S', cwd: proj, prompt: 'the retry backoff delay is too short' });

// 1st full read of a large file -> skeleton with the matching body open
const a = read(file);
const out = a.hookSpecificOutput.updatedToolOutput;
assert.equal(typeof out, 'string', 'no tool_response given: plain text');
assert.match(out, /outline/);
assert.match(out, /retryWithBackoff/);
assert.match(out, /const delay = backoff\(attempt\)/, 'body matching the request is shown');
assert.match(out, /⋯ hidden helper3: lines \d+-\d+ \(offset=\d+ limit=\d+\)/);
assert.ok(out.length < big.length * 0.7);
// every gap line names real line numbers that agree with the file
const bigLines = big.split('\n');
const outLines = out.split('\n').slice(1);
let fileLine = 1;
for (const l of outLines) {
  const m = l.match(/^⋯ hidden.*: lines (\d+)-(\d+) \(offset=/);
  if (m) { assert.equal(Number(m[1]), fileLine, 'gap starts where the shown run ended'); fileLine = Number(m[2]) + 1; }
  else { assert.equal(l, bigLines[fileLine - 1], 'shown lines are verbatim'); fileLine++; }
}
assert.match(a.systemMessage, /outline/);
// with Claude Code's real Read output, the replacement keeps its shape
const shaped = (() => {
  const r = hook('read-guard.mjs', { session_id: 'S2', cwd: proj, tool_name: 'Read', tool_input: { file_path: file },
    tool_response: { type: 'text', file: { filePath: file, content: big, numLines: bigLines.length, startLine: 1, totalLines: bigLines.length } } });
  return JSON.parse(r.stdout).hookSpecificOutput.updatedToolOutput;
})();
assert.equal(shaped.type, 'text'); assert.equal(shaped.file.filePath, file); assert.equal(shaped.file.totalLines, bigLines.length);
assert.equal(shaped.file.numLines, shaped.file.content.split('\n').length); assert.match(shaped.file.content, /outline/);

// 2nd full read -> passes through (Claude asked for all of it)
assert.equal(read(file), null);
// 3rd full read, unchanged -> one-line note
const c = read(file);
assert.match(c.hookSpecificOutput.updatedToolOutput, /unchanged since you read it/);
// 4th -> full again (never two notes in a row)
assert.equal(read(file), null);
// partial reads are never touched
assert.equal(read(file, { offset: 10, limit: 20 }), null);
// edited file -> not "unchanged"
appendFileSync(file, '// edit\n');
assert.equal(read(file), null, 'a changed file Claude has seen before comes back in full');
// small files: first read full, re-read deduped
const s = join(proj, 'src', 'small.js');
assert.equal(read(s), null);
assert.match(read(s).hookSpecificOutput.updatedToolOutput, /unchanged/);
// compaction resets: after it, a re-read returns the file
read(s);
hook('session-start.mjs', { session_id: 'S', cwd: proj, source: 'compact' });
assert.equal(read(s), null);

// savings were logged
const { Store } = await import(join(root, 'src/store.mjs'));
const st = new Store({ dbPath: env.CTX_HOLDER_DB, project: proj });
const t = st.savingsTotal({ session: 'S' });
st.close();
assert.ok(t.calls >= 3 && t.saved > 0);

// cost-aware guard: early in a session an outline pays; near a full context on Opus it doesn't
const ps = (model, prefix, calls) => ({ model, prefix, calls });
assert.equal(outlinePays({ full: 10000, outline: 4800, state: ps('claude-sonnet-5-5', 20000, 5) }), true);
assert.equal(outlinePays({ full: 10000, outline: 4800, state: ps('claude-opus-5-5', 600000, 10) }), false);
assert.equal(outlinePays({ full: 10000, outline: 4800, state: null }), true, 'no transcript: outline as before');
assert.equal(outlinePays({ full: 10000, outline: 4800, state: ps('some-unknown-model', 9e6, 1) }), true, 'unknown prices: outline as before');
assert.equal(outlinePays({ full: 10000, outline: 4800, state: ps('claude-opus-5-5', 600000, 10), env: { CTX_HOLDER_GUARD_COST_AWARE: '0' } }), true);
// planning under opusplan: the switch to Sonnet rewrites the whole context, which tips this case
assert.equal(outlinePays({ full: 10000, outline: 4800, state: ps('claude-opus-5-5', 300000, 10), env: {} }), false);
assert.equal(outlinePays({ full: 10000, outline: 4800, state: ps('claude-opus-5-5', 300000, 10), env: {}, planSwitch: true }), true);
{
  const noCfg = { CLAUDE_CONFIG_DIR: proj };
  assert.equal(planSwitchLikely('plan', 'claude-opus-5-5', noCfg), true, 'planning on Opus: likely opusplan');
  assert.equal(planSwitchLikely('plan', 'claude-opus-5-5', { ...noCfg, ANTHROPIC_MODEL: 'opus' }), false, 'plain Opus stays on Opus');
  assert.equal(planSwitchLikely('default', 'claude-opus-5-5', noCfg), false);
  assert.equal(planSwitchLikely('plan', 'claude-sonnet-5-5', noCfg), false);
}
// promptState reads the latest call's prompt size from the transcript; through the hook, a big prompt means the full file
const tpath = join(proj, 'transcript.jsonl');
const usage = (r) => ({ input_tokens: 10, cache_creation_input_tokens: 2000, cache_read_input_tokens: r, output_tokens: 50 });
writeFileSync(tpath, [
  { type: 'assistant', message: { id: 'msg_1', model: 'claude-opus-5-5', usage: usage(1000) } },
  { type: 'assistant', message: { id: 'msg_2', model: 'claude-opus-5-5', usage: usage(700000) } },
  { type: 'assistant', message: { id: 'msg_2', model: 'claude-opus-5-5', usage: usage(700000) } },
].map((l) => JSON.stringify(l)).join('\n') + '\n');
assert.deepEqual(promptState(tpath), { prefix: 702010, model: 'claude-opus-5-5', calls: 2 });
{
  const r = hook('read-guard.mjs', { session_id: 'S3', cwd: proj, tool_name: 'Read', tool_input: { file_path: file }, transcript_path: tpath });
  assert.equal(r.stdout, '', 'outline would cost more than it saves here, so the read passes through');
}

// skeletonView with no task: signatures only
const v = skeletonView('x.js', big, '');
assert.equal(v.opened, 0);
console.log('read guard tests passed');
