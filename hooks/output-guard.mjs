#!/usr/bin/env -S node --no-warnings
// PostToolUse hook for Bash: shorten long command output before Claude sees it (listings, searches,
// test and build logs), keeping the full text in a file Claude can open; and don't resend the same
// output for the same command twice in a session.
// Off switches: CTX_HOLDER_OUTPUT_GUARD=0 (all), CTX_HOLDER_OUTPUT_TOKENS=<n> (threshold, default 2000).
import '../src/sqlite.mjs'; // first: turns on Node's SQLite flag where needed
import { readHookInput, openStore, safeMain } from './_common.mjs';
import { shorten, saveFull, outputHash, digest } from '../src/outputguard.mjs';
import { outlinePays, promptState } from '../src/readguard.mjs';
import { estimateTokens } from '../src/frugal/tokenize.mjs';
import { fmtTok } from '../src/savings.mjs';

safeMain(async () => {
  if (process.env.CTX_HOLDER_OUTPUT_GUARD === '0') return;
  const input = await readHookInput();
  if (input.tool_name !== 'Bash') return;
  const tr = input.tool_response, command = String(input.tool_input?.command || '');
  // Claude Code only accepts a replacement in the tool's own shape: {stdout, stderr, interrupted, isImage, …}
  if (!tr || typeof tr !== 'object' || typeof tr.stdout !== 'string' || tr.isImage || !command) return;
  // Over ~30,000 characters Claude Code keeps the whole output in a file (persistedOutputPath) and
  // shows Claude only its first 2KB. Read the whole thing from there.
  let full = (tr.stdout || '') + (tr.stderr ? '\n' + tr.stderr : '');
  const persisted = typeof tr.persistedOutputPath === 'string' ? tr.persistedOutputPath : null;
  if (persisted) { try { const { readFileSync, statSync } = await import('node:fs'); if (statSync(persisted).size < 50e6) full = readFileSync(persisted, 'utf8'); } catch { /* keep what we have */ } }
  const tokens = estimateTokens(full);
  const minTokens = Number(process.env.CTX_HOLDER_OUTPUT_TOKENS ?? 2000);
  if (!minTokens || tokens < Math.min(minTokens, 1000)) return;

  const store = openStore(input);
  try {
    const key = 'bash:' + outputHash(command, '');
    const hash = outputHash(command, full);
    const prev = store.getReadState(input.session_id, key);
    store.setReadState(input.session_id, key, hash, 'seen');
    let stdout, stderr = '', kind;
    if (prev?.hash === hash) {
      // Same command, same output, earlier in this session (reset on /compact and /clear)
      const tail = full.trimEnd().split('\n').slice(-8).join('\n');
      stdout = `[ctx-holder: same output as the last time this exact command ran in this session (~${fmtTok(tokens)} tokens, not repeated). Its last lines:]\n${tail}`;
      kind = 'rerun-output';
    } else if (persisted) {
      // Claude would see the first 2KB, often the least useful part (a test run's start). Put the
      // summary and failures there instead; the file Claude Code saved has the rest. No tokens are
      // saved here, so none are counted; what it saves is a turn spent digging for the failures.
      const d = digest(command, full);
      if (!d) return;
      const out = { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...tr, stdout: `${d}\n[ctx-holder: the most useful part first; the whole output is in the file above]`, stderr: '' } } };
      if (process.env.CTX_HOLDER_SAVINGS !== '0') out.systemMessage = `ctx-holder: \`${command.length > 40 ? command.slice(0, 40) + '…' : command}\` output was too long to show; Claude sees its summary and failures first`;
      process.stdout.write(JSON.stringify(out) + '\n');
      return;
    } else {
      if (tokens < minTokens) return;
      const s = shorten(command, full, { minTokens });
      if (!s) return;
      const used = estimateTokens(s.text) + 60;
      if (!outlinePays({ full: tokens, outline: used, state: promptState(input.transcript_path), planSwitch: false })) return;
      const file = saveFull(input.session_id, full);
      const lines = full.split('\n').length;
      stdout = `${s.text}\n[ctx-holder: shortened from ${lines} lines (~${fmtTok(tokens)} tokens). Full output: ${file} (Read it with offset and limit, or grep it, if you need more)]`;
      kind = 'output';
    }
    const used = estimateTokens(stdout);
    if (used >= tokens) return;
    store.recordSaving({ used, baseline: tokens, kind, session: input.session_id });
    const out = { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...tr, stdout, stderr } } };
    if (process.env.CTX_HOLDER_SAVINGS !== '0') {
      const cmd = command.length > 40 ? command.slice(0, 40) + '…' : command;
      out.systemMessage = kind === 'output'
        ? `ctx-holder: \`${cmd}\` output shortened, ~${fmtTok(tokens - used)} tokens saved (full output kept)`
        : `ctx-holder: \`${cmd}\` gave the same output as before, ~${fmtTok(tokens - used)} tokens not repeated`;
    }
    process.stdout.write(JSON.stringify(out) + '\n');
  } finally { store.close(); }
});
