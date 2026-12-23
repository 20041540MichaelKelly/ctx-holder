// Tips shown to the user when a session starts (as a systemMessage: never sent to Claude, so they
// cost no tokens). The ones for things not yet used in this project come first; the rest rotate.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { exploreNeedsSetup } from '../scripts/setup.mjs';

export const TIPS = [
  { id: 'setup', text: 'Run /ctx-holder:setup once: Claude Code\'s code search runs on Opus, and this moves it to Haiku.', unused: (u) => !u.explore },
  { id: 'cascade', text: 'For a task your tests can check, open a terminal and type: ctx-holder run "<task>". Haiku tries first, and Opus steps in only if your tests fail.', unused: (u) => !u.cascade },
  { id: 'opusplan', text: 'For bigger changes your tests can\'t check: /model opusplan, then Shift+Tab into plan mode. Opus plans, Sonnet builds.', unused: (u) => u.model !== 'opusplan' },
  { id: 'effort', text: 'On Opus, try /effort low for routine work and go up only when it gets something wrong. Changing effort keeps the cache on Opus 5.5 and later.' },
  { id: 'clear', text: '/clear between unrelated tasks: every call re-reads everything still in the conversation.' },
  { id: 'compact', text: 'Taking a break from a long session? /compact before you go. Once the cache expires it costs several times more.' },
  { id: 'cost', text: '/ctx-holder:cost shows where your spending went this week, from local logs.' },
  { id: 'name-code', text: 'Name files or functions when you know them. When you don\'t, ctx-holder points Claude at the likely ones.' },
  { id: 'status', text: '/ctx-holder:status shows what ctx-holder did this week and whether its pointers were right.' },
];

/** What this user has already used, from the store and Claude Code settings. */
export function usage(store, env = process.env) {
  const kinds = new Set(store.db.prepare('SELECT DISTINCT kind FROM savings WHERE project = ?').all(store.project).map((r) => r.kind));
  let settings = {};
  try { settings = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8')); } catch { /* none */ }
  let cascade = false;
  try { cascade = !!store.db.prepare('SELECT 1 FROM cascade_runs LIMIT 1').get(); } catch { /* no table yet */ }
  return { kinds, model: env.ANTHROPIC_MODEL || settings.model || '', statusline: /ctx-holder/.test(JSON.stringify(settings.statusLine || '')), cascade, explore: !exploreNeedsSetup(store.project) };
}

/** n tips for a session: unused features first, then a rotation that moves on each session. */
export function pickTips(u, session = 0, n = 1) {
  const fresh = TIPS.filter((t) => t.unused?.(u));
  const rest = TIPS.filter((t) => !fresh.includes(t));
  const rot = rest.length ? rest.map((_, i) => rest[(i + session) % rest.length]) : [];
  return [...fresh.slice(0, n), ...rot].slice(0, n);
}
