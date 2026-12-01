#!/usr/bin/env -S node --no-warnings
// UserPromptSubmit hook: stdout is added as context alongside the user's prompt.
// Runs ranked recall on the prompt and injects only strong matches, within a small budget.
// Prints nothing when nothing relevant is found, so it costs zero tokens in that case.
import { readHookInput, openStore, envInt, safeMain } from './_common.mjs';
import { Store, formatMemory } from '../src/store.mjs';

safeMain(async () => {
  const input = await readHookInput();
  const prompt = input.prompt || '';
  const q = Store.ftsQuery(prompt);
  if (!q || q.split(' OR ').length < 2) return; // too short to retrieve on

  const store = openStore(input);
  const rows = store.recall({
    query: prompt,
    limit: envInt('CTX_HOLDER_PROMPT_LIMIT', 5),
    tokenBudget: envInt('CTX_HOLDER_PROMPT_TOKENS', 400),
    minRelevance: Number(process.env.CTX_HOLDER_MIN_RELEVANCE ?? 0.35),
  });
  store.close();
  if (!rows.length) return;

  process.stdout.write(
    ['<project-memory relevant-to="this prompt">', ...rows.map((r) => '- ' + formatMemory(r)), '</project-memory>']
      .join('\n') + '\n'
  );
});
