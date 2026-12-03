#!/usr/bin/env -S node --no-warnings
// SessionStart hook: stdout is added to Claude's context at the start of a session
// (and after /clear or compaction). Injects a small, budgeted project brief.
import { readHookInput, openStore, envInt, safeMain } from './_common.mjs';
import { formatMemory } from '../src/store.mjs';
import { copyStatusline } from '../scripts/statusline-setup.mjs';

safeMain(async () => {
  const input = await readHookInput();
  try { copyStatusline(); } catch { /* keeps ~/.ctx-holder/statusline.mjs current; optional */ }
  const store = openStore(input);
  const { memories, fileSummaries } = store.stats();
  const rows = store.brief({ tokenBudget: envInt('CTX_HOLDER_BRIEF_TOKENS', 600) });
  store.close();

  const lines = [
    '## Project memory (ctx-holder MCP)',
    `${memories} memories and ${fileSummaries} file summaries stored for this project.`,
    'Use `recall` before exploring code or asking about past work, `get_file_summary` before reading ' +
      'large files, and `remember` / `set_file_summary` to save durable knowledge.',
  ];
  if (rows.length) lines.push('', 'Most important memories:', ...rows.map((r) => '- ' + formatMemory(r)));
  process.stdout.write(lines.join('\n') + '\n');
});
