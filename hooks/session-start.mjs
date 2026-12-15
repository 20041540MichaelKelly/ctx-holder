#!/usr/bin/env -S node --no-warnings
// SessionStart hook: stdout is added to Claude's context at the start of a session
// (and after /clear or compaction). Injects a small, budgeted project brief.
// Check Node before loading anything that needs node:sqlite, and tell the user (not Claude) if it is too old.
import '../src/sqlite.mjs'; // first: turns on Node's SQLite flag where needed
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 5)) {
  process.stdout.write(JSON.stringify({ systemMessage: `ctx-holder is off: it needs Node 22.5 or newer and found ${process.versions.node}. Update Node, then restart Claude Code.` }) + '\n');
  process.exit(0);
}
const { readHookInput, openStore, envInt, safeMain } = await import('./_common.mjs');
const { formatMemory } = await import('../src/store.mjs');
const { copyStatusline } = await import('../scripts/statusline-setup.mjs');
const { readFileSync } = await import('node:fs');
const { fmtTok } = await import('../src/savings.mjs');

safeMain(async () => {
  const input = await readHookInput();
  try { copyStatusline(); } catch { /* keeps ~/.ctx-holder/statusline.mjs current; optional */ }
  const store = openStore(input);
  // After compaction or /clear, earlier file reads are no longer in context.
  if (input.session_id && (input.source === 'compact' || input.source === 'clear')) store.resetReadState(input.session_id);
  // Automatic context (opt-in) needs an index before the first prompt; build it now if missing.
  // (the default planning map relies on the MCP server indexing at start-up instead)
  if (process.env.CTX_HOLDER_AUTO_CONTEXT === '1') {
    try { const { projectContext } = await import('../src/frugal/session.mjs'); const fc = projectContext(store.project); if (!fc.hasCache()) fc.index(); } catch { /* optional */ }
  }
  const { memories } = store.stats();
  const rows = memories ? store.brief({ tokenBudget: envInt('CTX_HOLDER_BRIEF_TOKENS', 600) }) : [];
  const plan = memories ? store.latestPlan() : null;
  store.close();

  // Kept short on purpose: this text is sent with every request of the session.
  const lines = [
    'ctx-holder: when starting a code task, call the `context_for` tool with the task in plain words; it returns the ' +
      'relevant code within a token budget, so you read fewer whole files.' +
      (memories ? ` ${memories} project memories are stored: use \`recall\` before asking about past work.` : ''),
  ];
  if (rows.length) lines.push('Most important memories:', ...rows.map((r) => '- ' + formatMemory(r)));
  if (plan && Date.now() - Number(plan.created_at) < 7 * 864e5) {
    const files = String(plan.files || '').split(' ').filter(Boolean).slice(0, 4).join(', ');
    lines.push(`Latest approved plan: memory #${plan.id} from ${new Date(Number(plan.created_at)).toISOString().slice(0, 10)}${files ? ` (${files})` : ''}; recall it if the user continues that work.`);
  }
  // A line for the user (systemMessage is shown to the user and never sent to Claude), so it is
  // plain that ctx-holder is running: most of what it does is otherwise invisible.
  let tip = null;
  const s2 = openStore(input);
  if (process.env.CTX_HOLDER_SAVINGS !== '0' && (input.source || 'startup') === 'startup') {
    const week = s2.savingsTotal({ since: Date.now() - 7 * 864e5 });
    const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    tip = `ctx-holder ${version} is on` + (week.saved > 0
      ? ` · saved ~${fmtTok(week.saved)} tokens in this project over 7 days`
      : ' · nothing saved in this project yet') + ' · /ctx-holder:status checks it';
    // How to get the most from it: three tips, things not yet used here first, the rest rotating
    if (process.env.CTX_HOLDER_TIPS !== '0') {
      const { usage, pickTips } = await import('../src/tips.mjs');
      const n = Number(s2.getKV('tips:sessions') || 0) + 1;
      s2.setKV('tips:sessions', String(n));
      tip += '\nTo get the most from it:\n' + pickTips(usage(s2), n).map((t) => '  • ' + t.text).join('\n') + '\n  (all tips: /ctx-holder:tips · hide these: CTX_HOLDER_TIPS=0)';
    }
  }
  s2.close();
  process.stdout.write(JSON.stringify({
    ...(tip ? { systemMessage: tip } : {}),
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n') },
  }) + '\n');
});
