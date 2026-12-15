#!/usr/bin/env -S node --no-warnings
// Registers the MCP server with Claude Code (user scope) and merges the hooks into
// ~/.claude/settings.json. Idempotent; backs up settings.json before changing it.
//   node scripts/install.mjs            -> install
//   node scripts/install.mjs --dry-run  -> show what would change
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dry = process.argv.includes('--dry-run');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const node = `"${process.execPath}" --no-warnings`;
const cmd = (f) => `${node} "${join(root, 'hooks', f)}"`;

const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 5)) {
  console.error(`Node ${process.versions.node} found; ctx-holder needs Node >= 22.5 (built-in node:sqlite).`);
  process.exit(1);
}
// npx runs from a temporary cache; registering that path would break when the cache is cleaned.
if (/[\\/]_npx[\\/]/.test(root)) {
  console.error('This copy is running from the npx cache, which gets cleaned up. Install the plugin instead:\n' +
    '  claude plugin marketplace add 20041540MichaelKelly/ctx-holder\n  claude plugin install ctx-holder@ctx-holder\n' +
    'or clone the repo and run `node scripts/install.mjs` from the clone.');
  process.exit(1);
}
console.log('Manual install. If you already installed the ctx-holder plugin, skip this: you would get duplicate hooks.\n');

// 1) MCP server
const add = ['mcp', 'add', '--scope', 'user', 'ctx-holder', '--', process.execPath, '--no-warnings', join(root, 'src', 'server.mjs')];
console.log(`claude ${add.join(' ')}`);
if (!dry) {
  const r = spawnSync('claude', add, { encoding: 'utf8' });
  if (r.error) console.error('Could not run `claude` (is it on PATH?). Run the command above yourself.');
  else console.log((r.stdout + r.stderr).trim() || 'MCP server registered.');
}

// 2) Hooks
const settingsPath = join(homedir(), '.claude', 'settings.json');
const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
settings.hooks ??= {};
const wanted = {
  SessionStart: cmd('session-start.mjs'),
  UserPromptSubmit: cmd('user-prompt-submit.mjs'),
  PreCompact: cmd('harvest.mjs'),
  SessionEnd: cmd('harvest.mjs'),
};
// [event, matcher, script]: tool hooks need a matcher
const TOOL_HOOKS = [['PostToolUse', '^mcp__.*ctx-holder.*__context_for$', 'savings.mjs'], ['PostToolUse', '^Read$', 'read-guard.mjs'], ['PostToolUse', '^ExitPlanMode$', 'plan.mjs'], ['PostToolUse', '^Bash$', 'output-guard.mjs']];
let changed = false;
const all = [...Object.entries(wanted).map(([e, c]) => [e, null, c]), ...TOOL_HOOKS.map(([e, m, f]) => [e, m, cmd(f)])];
for (const [event, matcher, command] of all) {
  settings.hooks[event] ??= [];
  const present = settings.hooks[event].some((g) => (g.hooks || []).some((h) => h.command === command));
  if (!present) {
    settings.hooks[event].push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: 10 }] });
    changed = true;
    console.log(`+ hook ${event}${matcher ? ' ' + matcher : ''}`);
  }
}
if (!changed) console.log('Hooks already installed.');
else if (dry) console.log(JSON.stringify(settings.hooks, null, 2));
else {
  mkdirSync(dirname(settingsPath), { recursive: true });
  if (existsSync(settingsPath)) copyFileSync(settingsPath, settingsPath + '.bak-ctx-holder');
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  console.log(`Updated ${settingsPath} (backup: settings.json.bak-ctx-holder)`);
}
console.log('\nOptional: show tokens saved in the Claude Code status bar (runs locally, costs no tokens):\n  node src/cli.mjs statusline install');
console.log('\nNext: start `claude` in a git repo. Nothing else to set up.');
console.log('Remove later with: node scripts/uninstall.mjs');
console.log('\nIf ctx-holder saves you tokens, a star helps others find it: https://github.com/20041540MichaelKelly/ctx-holder');
