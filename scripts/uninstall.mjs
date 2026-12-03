#!/usr/bin/env node
// Undoes scripts/install.mjs: removes the user-scope MCP server registration and the hooks
// that point at this checkout from ~/.claude/settings.json (backed up first). Memory in
// ~/.ctx-holder/ is kept; delete that folder yourself if you want it gone.
//   node scripts/uninstall.mjs            -> uninstall
//   node scripts/uninstall.mjs --dry-run  -> show what would change
// Installed as a plugin instead? Use: claude plugin uninstall ctx-holder@ctx-holder
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dry = process.argv.includes('--dry-run');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const hooksDir = join(root, 'hooks');

const rm = ['mcp', 'remove', '--scope', 'user', 'ctx-holder'];
console.log(`claude ${rm.join(' ')}`);
if (!dry) {
  const r = spawnSync('claude', rm, { encoding: 'utf8' });
  if (r.error) console.error('Could not run `claude` (is it on PATH?). Run the command above yourself.');
  else console.log((r.stdout + r.stderr).trim() || 'MCP server removed.');
}

if (!dry) { const { uninstallStatusline } = await import('./statusline-setup.mjs'); uninstallStatusline(); }

const settingsPath = join(homedir(), '.claude', 'settings.json');
if (!existsSync(settingsPath)) { console.log('No ~/.claude/settings.json: no hooks to remove.'); process.exit(0); }
const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
let removed = 0;
for (const [event, groups] of Object.entries(settings.hooks || {})) {
  const kept = [];
  for (const g of groups) {
    const hooks = (g.hooks || []).filter((h) => !(typeof h.command === 'string' && h.command.includes(hooksDir)));
    removed += (g.hooks || []).length - hooks.length;
    if (hooks.length) kept.push({ ...g, hooks });
  }
  if (kept.length) settings.hooks[event] = kept; else delete settings.hooks[event];
}
if (!removed) console.log('No ctx-holder hooks from this checkout found.');
else if (dry) console.log(`Would remove ${removed} hook(s).`);
else {
  copyFileSync(settingsPath, settingsPath + '.bak-ctx-holder');
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  console.log(`Removed ${removed} hook(s) from ${settingsPath} (backup: settings.json.bak-ctx-holder).`);
}
