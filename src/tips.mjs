// Tips shown to the user when a session starts (as a systemMessage: never sent to Claude, so they
// cost no tokens). The ones for things not yet used in this project come first; the rest rotate.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const TIPS = [
  { id: 'name-code', text: 'Name files or functions in your request (e.g. "refreshToken in src/auth.ts"): on the benchmark that put the right file in the top 5 for 85% of tasks instead of 70%.' },
  { id: 'context-for', text: 'Before a change, ask: "use context_for to find the code for <task>". It returns outlines plus only the matching code, instead of whole files.', unused: (u) => !u.kinds.has('context') },
  { id: 'opusplan', text: 'For bigger changes: /model opusplan, then Shift+Tab into plan mode. Opus plans, Sonnet builds, and ctx-holder adds a map of the likely files.', unused: (u) => u.model !== 'opusplan' },
  { id: 'clear', text: 'Start a new task with /clear, and /compact a long session before approving a plan: every turn re-reads everything still in context.' },
  { id: 'statusline', text: '/ctx-holder:statusline shows what ctx-holder saved in your status bar (runs locally, no tokens).', unused: (u) => !u.statusline },
  { id: 'cascade', text: 'For a fix your tests can check: ctx-holder run "<task>" --verify "<test command>". Opus plans once, then Haiku, Sonnet and Opus try in turn until the test passes.', unused: (u) => !u.cascade },
  { id: 'cost', text: 'ctx-holder cost --days 7 shows where your money went (cache, output, tools, model switches), from local logs.' },
  { id: 'status', text: '/ctx-holder:status checks the install and lists what ctx-holder did this week.' },
  { id: 'quiet', text: 'Long test, build, find and grep output is shortened automatically, with the full text kept in a file Claude can open.' },
];

/** What this user has already used, from the store and Claude Code settings. */
export function usage(store, env = process.env) {
  const kinds = new Set(store.db.prepare('SELECT DISTINCT kind FROM savings WHERE project = ?').all(store.project).map((r) => r.kind));
  let settings = {};
  try { settings = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8')); } catch { /* none */ }
  let cascade = false;
  try { cascade = !!store.db.prepare('SELECT 1 FROM cascade_runs LIMIT 1').get(); } catch { /* no table yet */ }
  return { kinds, model: env.ANTHROPIC_MODEL || settings.model || '', statusline: /ctx-holder/.test(JSON.stringify(settings.statusLine || '')), cascade };
}

/** n tips for this session: unused features first, then a rotation that moves on each session. */
export function pickTips(u, session = 0, n = 3) {
  const fresh = TIPS.filter((t) => t.unused?.(u));
  const rest = TIPS.filter((t) => !fresh.includes(t));
  const rot = rest.length ? rest.map((_, i) => rest[(i + session) % rest.length]) : [];
  return [...fresh.slice(0, n), ...rot].slice(0, n);
}
