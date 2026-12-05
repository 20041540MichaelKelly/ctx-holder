#!/usr/bin/env -S node --no-warnings
// PostToolUse hook for the built-in Read tool. See src/readguard.mjs for what it does.
// Off switches: CTX_HOLDER_READ_GUARD=0 (all), CTX_HOLDER_DEDUPE_READS=0, CTX_HOLDER_SKELETON_TOKENS=0.
import { readFileSync, statSync } from 'node:fs';
import { relative, isAbsolute, resolve } from 'node:path';
import { readHookInput, openStore, safeMain } from './_common.mjs';
import { guardRead } from '../src/readguard.mjs';
import { fmtTok } from '../src/savings.mjs';

safeMain(async () => {
  if (process.env.CTX_HOLDER_READ_GUARD === '0') return;
  const input = await readHookInput();
  if (input.tool_name !== 'Read') return;
  const ti = input.tool_input || {};
  const cwd = input.cwd || process.cwd();
  const filePath = ti.file_path && (isAbsolute(ti.file_path) ? ti.file_path : resolve(cwd, ti.file_path));
  if (!filePath) return;
  let text;
  try { if (statSync(filePath).size > 2_000_000) return; text = readFileSync(filePath, 'utf8'); } catch { return; }
  const store = openStore(input);
  try {
    const rel = relative(store.project, filePath);
    const relPath = rel && !rel.startsWith('..') ? rel : filePath;
    const task = store.getKV('prompt:' + input.session_id) || '';
    const r = guardRead({ session: input.session_id, filePath, relPath, input: ti, text, task, store });
    if (!r) return;
    store.recordSaving({ used: r.used, baseline: r.baseline, kind: r.kind, session: input.session_id });
    const out = { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: r.output } };
    if (process.env.CTX_HOLDER_SAVINGS !== '0') {
      const what = r.kind === 'reread' ? 'unchanged re-read skipped' : 'large file shown as a skeleton';
      out.systemMessage = `ctx-holder: ${relPath} ${what}, ~${fmtTok(r.baseline - r.used)} tokens saved`;
    }
    process.stdout.write(JSON.stringify(out) + '\n');
  } finally { store.close(); }
});
