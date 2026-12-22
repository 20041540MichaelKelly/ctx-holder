#!/usr/bin/env -S node --no-warnings
// PostToolUse hook for the built-in Read tool. See src/readguard.mjs for what it does.
// Off switches: CTX_HOLDER_READ_GUARD=0 (all), CTX_HOLDER_DEDUPE_READS=0, CTX_HOLDER_SKELETON_TOKENS=0.
// CTX_HOLDER_GUARD_COST_AWARE=0 outlines regardless of how big the conversation already is.
import '../src/sqlite.mjs'; // first: turns on Node's SQLite flag where needed
import { readFileSync, statSync } from 'node:fs';
import { relative, isAbsolute, resolve } from 'node:path';
import { readHookInput, openStore, safeMain } from './_common.mjs';
import { guardRead, promptState } from '../src/readguard.mjs';
import { fmtTok } from '../src/savings.mjs';

safeMain(async () => {
  if (process.env.CTX_HOLDER_READ_GUARD === '0') return;
  const input = await readHookInput();
  if (process.env.CTX_HOLDER_DUMP_HOOK) { const fs = await import('node:fs'); fs.appendFileSync(process.env.CTX_HOLDER_DUMP_HOOK, JSON.stringify(input) + '\n'); }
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
    // Was this one of the files the prompt hook pointed at? Counted once per set, for /ctx-holder:status.
    const pk = 'pointers:' + input.session_id, hit = 'pointers-hit:' + input.session_id, pointed = store.getKV(pk);
    if (pointed && store.getKV(hit) !== pointed && pointed.split('\n').includes(relPath)) { store.setKV(hit, pointed); store.bump('pointers-opened'); }
    const task = store.getKV('prompt:' + input.session_id) || '';
    const r = guardRead({ session: input.session_id, filePath, relPath, input: { ...ti, permissionMode: input.permission_mode }, text, task, store, getState: () => promptState(input.transcript_path) });
    if (!r) return;
    // Claude Code only accepts a replacement in the tool's own output shape; for Read that is
    // {type: 'text', file: {filePath, content, numLines, startLine, totalLines}}.
    const tr = input.tool_response;
    let replacement;
    if (tr && typeof tr === 'object' && tr.type === 'text' && tr.file && typeof tr.file.content === 'string') {
      replacement = { ...tr, file: { ...tr.file, content: r.output, numLines: r.output.split('\n').length, startLine: 1 } };
    } else if (typeof tr === 'string' || tr == null) {
      replacement = r.output;
    } else {
      return; // a shape we don't know (image, notebook, PDF): leave it alone
    }
    const out = { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: replacement } };
    if (process.env.CTX_HOLDER_SAVINGS !== '0') {
      const what = r.kind === 'reread' ? 'unchanged re-read skipped' : 'large file shown as an outline';
      out.systemMessage = `ctx-holder: ${relPath} ${what}, ~${fmtTok(r.baseline - r.used)} tokens saved`;
    }
    store.recordSaving({ used: r.used, baseline: r.baseline, kind: r.kind, session: input.session_id });
    process.stdout.write(JSON.stringify(out) + '\n');
  } finally { store.close(); }
});
