#!/usr/bin/env -S node --no-warnings
// UserPromptSubmit hook: stdout is added as context alongside the user's prompt.
// Runs ranked recall on the prompt and injects only strong matches, within a small budget.
// Prints nothing when nothing relevant is found, so it costs zero tokens in that case.
import '../src/sqlite.mjs'; // first: turns on Node's SQLite flag where needed
import { readHookInput, openStore, envInt, safeMain } from './_common.mjs';
import { Store, formatMemory } from '../src/store.mjs';
import { projectContext } from '../src/frugal/session.mjs';
import { codeTerms } from '../src/frugal/tokenize.mjs';

safeMain(async () => {
  const input = await readHookInput();
  const prompt = input.prompt || '';
  const store = openStore(input);
  // The read guard uses the latest request to pick which bodies a skeleton shows.
  if (input.session_id && prompt.trim()) store.setKV('prompt:' + input.session_id, prompt.slice(0, 4000));
  const q = Store.ftsQuery(prompt);
  if (!q || q.split(' OR ').length < 2) { store.close(); return; } // too short to retrieve on

  const rows = store.recall({
    query: prompt,
    limit: envInt('CTX_HOLDER_PROMPT_LIMIT', 5),
    tokenBudget: envInt('CTX_HOLDER_PROMPT_TOKENS', 400),
    minRelevance: Number(process.env.CTX_HOLDER_MIN_RELEVANCE ?? 0.35),
  });
  const out = [];
  if (rows.length) out.push('<project-memory relevant-to="this prompt">', ...rows.map((r) => '- ' + formatMemory(r)), '</project-memory>');

  // Opt-in (CTX_HOLDER_AUTO_CONTEXT=1): add packed code for a new task without waiting for a
  // context_for call. Off by default: on the benchmark only ~30% of such tokens came from the
  // files the change needed, and no score-based gate we tried picked the good cases (PAPER.md 5.11).
  if (process.env.CTX_HOLDER_AUTO_CONTEXT === '1' && codeTerms(prompt).length >= 3) {
    try {
      const fc = projectContext(store.project);
      if (fc.hasCache()) {
        const r = fc.contextFor(prompt, { maxTokens: envInt('CTX_HOLDER_AUTO_TOKENS', 1500), dedupe: false });
        const top = r.files.slice(0, 3);
        const last = (store.getKV('auto:' + input.session_id) || '').split('\n');
        // once per task: skip when the best files are mostly the ones already added
        if (top.length && top.filter((f) => last.includes(f)).length * 2 < top.length) {
          store.setKV('auto:' + input.session_id, top.join('\n'));
          out.push(`<code-context source="ctx-holder" note="added automatically; may be partly irrelevant">`, r.text, '</code-context>');
                  }
      }
    } catch { /* never block a prompt */ }
  }
  store.close();
  if (out.length) process.stdout.write(out.join('\n') + '\n');
});
