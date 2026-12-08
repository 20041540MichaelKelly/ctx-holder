#!/usr/bin/env -S node --no-warnings
// SessionStart hook: stdout is added to Claude's context at the start of a session
// (and after /clear or compaction). Injects a small, budgeted project brief.
// Check Node before loading anything that needs node:sqlite, and tell the user (not Claude) if it is too old.
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 5)) {
  process.stdout.write(JSON.stringify({ systemMessage: `ctx-holder is off: it needs Node 22.5 or newer and found ${process.versions.node}. Update Node, then restart Claude Code.` }) + '\n');
  process.exit(0);
}
const { readHookInput, openStore, envInt, safeMain } = await import('./_common.mjs');
const { formatMemory } = await import('../src/store.mjs');
const { copyStatusline } = await import('../scripts/statusline-setup.mjs');
const { fileURLToPath } = await import('node:url');

safeMain(async () => {
  const input = await readHookInput();
  try { copyStatusline(); } catch { /* keeps ~/.ctx-holder/statusline.mjs current; optional */ }
  const store = openStore(input);
  // After compaction or /clear, earlier file reads are no longer in context.
  if (input.session_id && (input.source === 'compact' || input.source === 'clear')) store.resetReadState(input.session_id);
  // Automatic context (opt-in) needs an index before the first prompt; build it now if missing.
  if (process.env.CTX_HOLDER_AUTO_CONTEXT === '1') {
    try { const { projectContext } = await import('../src/frugal/session.mjs'); const fc = projectContext(store.project); if (!fc.hasCache()) fc.index(); } catch { /* optional */ }
  }
  const { memories } = store.stats();
  const rows = memories ? store.brief({ tokenBudget: envInt('CTX_HOLDER_BRIEF_TOKENS', 600) }) : [];
  store.close();

  // Kept short on purpose: this text is sent with every request of the session.
  const lines = [
    'ctx-holder: when starting a code task, call the `context_for` tool with the task in plain words; it returns the ' +
      'relevant code within a token budget, so you read fewer whole files.' +
      (memories ? ` ${memories} project memories are stored: use \`recall\` before asking about past work.` : ''),
  ];
  if (rows.length) lines.push('Most important memories:', ...rows.map((r) => '- ' + formatMemory(r)));
  // One-time tip for the user (systemMessage is shown to the user, not sent to Claude).
  let tip = null;
  const s2 = openStore(input);
  if (!s2.getKV('tip:statusline')) {
    s2.setKV('tip:statusline', '1');
    const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
    tip = `ctx-holder is on. To see tokens saved in your status bar, run once in a terminal: node "${cli}" statusline install`;
  }
  s2.close();
  process.stdout.write(JSON.stringify({
    ...(tip ? { systemMessage: tip } : {}),
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n') },
  }) + '\n');
});
