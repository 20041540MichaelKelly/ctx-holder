#!/usr/bin/env -S node --no-warnings
// PostToolUse hook for context_for: shows the user what the call saved, as a `systemMessage`.
// systemMessage is displayed to the user and is not added to Claude's context, so this costs no tokens.
// Turn off with CTX_HOLDER_SAVINGS=0.
import '../src/sqlite.mjs'; // first: turns on Node's SQLite flag where needed
import { readHookInput, openStore, safeMain } from './_common.mjs';
import { savedPhrase, startOfToday } from '../src/savings.mjs';

safeMain(async () => {
  if (process.env.CTX_HOLDER_SAVINGS === '0') return;
  const input = await readHookInput();
  if (!/context_for$/.test(input.tool_name || '')) return;
  const store = openStore(input);
  const row = store.claimLatestSaving(input.session_id);
  if (!row) { store.close(); return; }
  const call = { saved: row.baseline - row.used, pct: row.baseline ? (row.baseline - row.used) / row.baseline : 0 };
  const session = store.savingsTotal({ session: input.session_id });
  const today = store.savingsTotal({ since: startOfToday() });
  store.close();
  const short = (t) => savedPhrase(t).replace(' tokens saved', '');
  const msg = `ctx-holder saved ${short(call)} tokens vs reading those files whole · session ${short(session)} · today ${short(today)}`;
  process.stdout.write(JSON.stringify({ systemMessage: msg }) + '\n');
});
