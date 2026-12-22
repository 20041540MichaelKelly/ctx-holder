#!/usr/bin/env -S node --no-warnings
// UserPromptSubmit hook: additionalContext is added alongside the user's prompt.
// Runs ranked recall on the prompt and injects only strong matches, within a small budget.
// Prints nothing when nothing relevant is found, so it costs zero tokens in that case.
import '../src/sqlite.mjs'; // first: turns on Node's SQLite flag where needed
import { readHookInput, openStore, envInt, safeMain } from './_common.mjs';
import { Store, formatMemory } from '../src/store.mjs';
import { projectContext } from '../src/frugal/session.mjs';
import { codeTerms } from '../src/frugal/tokenize.mjs';
import { pointers, looksLikeTask, testFinder } from '../src/pointers.mjs';

safeMain(async () => {
  const input = await readHookInput();
  const prompt = input.prompt || '';
  const store = openStore(input);
  // The read guard uses the latest request to pick which bodies a skeleton shows.
  if (input.session_id && prompt.trim()) store.setKV('prompt:' + input.session_id, prompt.slice(0, 4000));
  const out = [];
  // Planning (opusplan runs plan mode on Opus): point Claude at context_for once per session, since
  // Claude Code loads plugin tools on demand and Opus otherwise explores by reading whole files.
  const planning = input.permission_mode === 'plan';
  if (planning && input.session_id && process.env.CTX_HOLDER_PLAN_HINT !== '0' && !store.getKV('planhint:' + input.session_id)) {
    store.setKV('planhint:' + input.session_id, '1');
    out.push('<ctx-holder>While planning, call the context_for tool with the task first: it returns outlines of the relevant files with only the matching code, for far fewer tokens than reading them whole.</ctx-holder>');
  }
  let shown = null; // a line for the user, never sent to Claude
  const finish = () => {
    store.close();
    if (!out.length) return;
    process.stdout.write(JSON.stringify({
      ...(shown && process.env.CTX_HOLDER_SAVINGS !== '0' ? { systemMessage: shown } : {}),
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: out.join('\n') },
    }) + '\n');
  };
  const q = Store.ftsQuery(prompt);
  if (!q || q.split(' OR ').length < 2) return finish(); // too short to retrieve on

  const rows = store.recall({
    query: prompt,
    limit: envInt('CTX_HOLDER_PROMPT_LIMIT', 5),
    tokenBudget: envInt('CTX_HOLDER_PROMPT_TOKENS', 400),
    minRelevance: Number(process.env.CTX_HOLDER_MIN_RELEVANCE ?? 0.35),
  });
  if (rows.length) out.push('<project-memory relevant-to="this prompt">', ...rows.map((r) => '- ' + formatMemory(r)), '</project-memory>');

  // Opt-in (CTX_HOLDER_AUTO_CONTEXT=1): add packed code for a new task without waiting for a
  // context_for call. Off by default: on the benchmark only ~30% of such tokens came from the
  // files the change needed, and no score-based gate we tried picked the good cases (PAPER.md 5.11).
  // While planning (the default, CTX_HOLDER_AUTO_CONTEXT=plan): a map of signatures, no bodies, once
  // per task. On the benchmark ~1,200 tokens covering ~8 files, incl. 59% of the files the change
  // needed. CTX_HOLDER_AUTO_CONTEXT=1 adds code packs to every new task too; 0 turns both off.
  const auto = ['0', 'off', 'false'].includes(process.env.CTX_HOLDER_AUTO_CONTEXT) ? '0' : process.env.CTX_HOLDER_AUTO_CONTEXT === '1' ? '1' : 'plan';
  if ((auto === '1' || (auto !== '0' && planning)) && codeTerms(prompt).length >= 3) {
    try {
      const fc = projectContext(store.project);
      if (fc.hasCache()) {
        const map = planning; // while planning, a map; otherwise (CTX_HOLDER_AUTO_CONTEXT=1) code
        const r = fc.contextFor(prompt, { maxTokens: envInt('CTX_HOLDER_AUTO_TOKENS', 1500), dedupe: false, skeletonsOnly: map });
        const top = r.files.slice(0, 3);
        const last = (store.getKV('auto:' + input.session_id) || '').split('\n');
        // once per task: skip when the best files are mostly the ones already added
        if (top.length && top.filter((f) => last.includes(f)).length * 2 < top.length) {
          store.setKV('auto:' + input.session_id, top.join('\n'));
          out.push(`<code-context source="ctx-holder" note="${map ? 'map of likely files, signatures only' : 'added automatically; may be partly irrelevant'}">`, r.text, '</code-context>');
                  }
      }
    } catch { /* never block a prompt */ }
  }

  // Pointers: a request that names no file gets the likely ones, ~100 tokens (src/pointers.mjs).
  // Not when a map or code was just added above, and not twice for the same files in a session.
  if (process.env.CTX_HOLDER_POINTERS !== '0' && input.session_id && !out.some((x) => x.startsWith('<code-context')) && looksLikeTask(prompt)) {
    try {
      const fc = projectContext(store.project);
      // The MCP server normally builds the index at start-up; build it here only when that is quick.
      if (fc.hasCache() || fc._files().length <= 1500) {
        const r = pointers(fc.index(), prompt, { testsOf: testFinder(store.project) });
        const key = 'pointers:' + input.session_id;
        const last = (store.getKV(key) || '').split('\n');
        if (r && r.files.filter((f) => last.includes(f)).length * 2 < r.files.length) {
          store.setKV(key, r.files.join('\n'));
          store.bump('pointers-given');
          out.push(`<ctx-holder>\n${r.text}\n</ctx-holder>`);
          shown = `ctx-holder: pointed Claude at ${r.files.slice(0, 2).join(', ')}${r.files.length > 2 ? ` and ${r.files.length - 2} more` : ''}`;
        }
      }
    } catch { /* never block a prompt */ }
  }
  finish();
});
