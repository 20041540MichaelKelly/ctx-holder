#!/usr/bin/env -S node --no-warnings
// PreCompact / SessionEnd hook: extracts durable memories from the session transcript
// before context is compacted or the session ends (MemGPT-style "write-back").
//
// OPT-IN: does nothing unless CTX_HOLDER_HARVEST=1, because it makes one extra
// `claude -p` call (default model: haiku) per harvest. The hook returns immediately;
// the extraction runs in a detached background worker so it never blocks you.
import '../src/sqlite.mjs'; // first: turns on Node's SQLite flag where needed
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readHookInput, openStore, envInt, safeMain } from './_common.mjs';
import { KINDS } from '../src/store.mjs';

const SELF = fileURLToPath(import.meta.url);

/** Pull user/assistant text out of the transcript JSONL, skipping already-harvested lines. */
export function transcriptText(path, fromLine, maxChars) {
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  const parts = [];
  for (const line of lines.slice(fromLine)) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const role = e.type === 'user' || e.type === 'assistant' ? e.type : e.message?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const c = e.message?.content;
    const text = typeof c === 'string' ? c
      : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';
    if (text.trim()) parts.push(`${role.toUpperCase()}: ${text.trim()}`);
  }
  const all = parts.join('\n\n');
  return { text: all.length > maxChars ? all.slice(-maxChars) : all, lineCount: lines.length };
}

const PROMPT = `You maintain long-term memory for a software project. From the conversation below,
extract ONLY durable knowledge worth remembering in future sessions: decisions and their reasons,
conventions, gotchas/bugs and their fixes, user preferences about how to work on this project,
open todos. Skip anything transient, obvious from the code, or already resolved and irrelevant.
Each item must be self-contained (understandable with no other context), one fact per item.

Reply with ONLY a JSON array, no prose, e.g.:
[{"content":"...","kind":"decision","importance":7,"files":["src/x.ts"]}]
kind is one of: ${KINDS.join(', ')}. importance 1-10. Return [] if nothing qualifies.

CONVERSATION:
`;

async function worker(transcriptPath, cwd, sessionId) {
  const store = openStore({ cwd });
  const key = `harvest:${sessionId}`;
  const from = Number(store.getKV(key) || 0);
  const { text, lineCount } = transcriptText(transcriptPath, from, envInt('CTX_HOLDER_HARVEST_CHARS', 60000));
  if (text.length < 200) { store.close(); return; }

  const r = spawnSync('claude', ['-p', '--model', process.env.CTX_HOLDER_HARVEST_MODEL || 'haiku',
    '--output-format', 'text'], {
    input: PROMPT + text, encoding: 'utf8', cwd, timeout: 180000,
    env: { ...process.env, CTX_HOLDER_CHILD: '1' },
  });
  const out = r.stdout || '';
  const json = out.slice(out.indexOf('['), out.lastIndexOf(']') + 1);
  let items = [];
  try { items = JSON.parse(json); } catch { process.stderr.write('[ctx-holder] harvest: no JSON\n'); }
  let n = 0;
  for (const it of Array.isArray(items) ? items : []) {
    try { store.remember(it); n++; } catch { /* skip bad item */ }
  }
  store.setKV(key, lineCount);
  store.close();
  process.stderr.write(`[ctx-holder] harvested ${n} memories\n`);
}

if (process.argv[2] === '--worker') {
  worker(process.argv[3], process.argv[4], process.argv[5]).catch(() => process.exit(0));
} else {
  safeMain(async () => {
    const input = await readHookInput();
    if (process.env.CTX_HOLDER_HARVEST !== '1') return;
    if (!input.transcript_path || !existsSync(input.transcript_path)) return;
    const child = spawn(process.execPath,
      ['--no-warnings', SELF, '--worker', input.transcript_path, input.cwd || process.cwd(), input.session_id || 'unknown'],
      { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
  });
}
