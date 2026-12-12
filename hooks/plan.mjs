#!/usr/bin/env node
// PostToolUse hook for ExitPlanMode (an approved plan): keep the plan as a project memory.
// Off switch: CTX_HOLDER_SAVE_PLANS=0.
import '../src/sqlite.mjs'; // first: turns on Node's SQLite flag where needed
import { readHookInput, openStore, safeMain } from './_common.mjs';
import { planText, planFiles, planMemory } from '../src/plans.mjs';

safeMain(async () => {
  const input = await readHookInput();
  if (input.tool_name !== 'ExitPlanMode' || process.env.CTX_HOLDER_SAVE_PLANS === '0') return;
  const text = planText(input);
  if (!text) return;
  const store = openStore(input);
  store.remember({ content: planMemory(text), kind: 'plan', importance: 7, tags: ['plan'], files: planFiles(text) });
  store.keepNewest('plan', 5);
  store.close();
});
