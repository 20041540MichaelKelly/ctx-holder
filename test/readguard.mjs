// Read guard: runs hooks/read-guard.mjs the way Claude Code does (JSON on stdin).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skeletonView } from '../src/readguard.mjs';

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
assert.match(out, /skeleton/);
assert.match(out, /retryWithBackoff/);
assert.match(out, /const delay = backoff\(attempt\)/, 'body matching the request is shown');
assert.match(out, /lines of helper3 hidden \(Read offset=\d+ limit=\d+\)/);
assert.ok(out.length < big.length * 0.7);
const shown = out.split('\n').find((l) => l.includes('const delay'));
const [num, ...rest] = shown.split('\t');
assert.equal(big.split('\n')[Number(num) - 1], rest.join('\t'), 'shown lines are verbatim with real line numbers');
assert.match(a.systemMessage, /skeleton/);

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

// skeletonView with no task: signatures only
const v = skeletonView('x.js', big, '');
assert.equal(v.opened, 0);
console.log('read guard tests passed');
