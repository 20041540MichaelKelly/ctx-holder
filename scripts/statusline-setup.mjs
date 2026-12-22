// Adds or removes the ctx-holder status line in ~/.claude/settings.json (backed up first).
// An existing status line is kept: ctx-holder wraps it and shows its own part after yours.
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const STATUSLINE_COPY = join(homedir(), '.ctx-holder', 'statusline.mjs');
const settingsPath = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Copy the self-contained status line script to ~/.ctx-holder so plugin updates don't move it. */
export function copyStatusline() {
  mkdirSync(dirname(STATUSLINE_COPY), { recursive: true });
  const src = readFileSync(join(root, 'scripts', 'statusline.mjs'), 'utf8');
  if (!existsSync(STATUSLINE_COPY) || readFileSync(STATUSLINE_COPY, 'utf8') !== src) writeFileSync(STATUSLINE_COPY, src);
}

const ours = (cmd) => typeof cmd === 'string' && cmd.includes('statusline.mjs') && cmd.includes('.ctx-holder');

function load() { const p = settingsPath(); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {}; }
function save(s) {
  const p = settingsPath();
  mkdirSync(dirname(p), { recursive: true });
  if (existsSync(p)) copyFileSync(p, p + '.bak-ctx-holder');
  writeFileSync(p, JSON.stringify(s, null, 2) + '\n');
}

export function installStatusline({ dry = false } = {}) {
  copyStatusline();
  const s = load();
  const prev = s.statusLine?.command;
  if (ours(prev)) return console.log('ctx-holder status line is already set up.');
  const base = `"${process.execPath}" --no-warnings "${STATUSLINE_COPY}"`;
  const command = prev ? `${base} --wrap ${q(prev)}` : base;
  s.statusLine = prev ? { ...s.statusLine, type: 'command', command } : { type: 'command', command, padding: 0 };
  if (dry) return console.log(JSON.stringify({ statusLine: s.statusLine }, null, 2));
  save(s);
  console.log(`Status line set in ${settingsPath()} (backup: settings.json.bak-ctx-holder).` +
    (prev ? '\nYour existing status line is kept and shown first.' : '') +
    '\nIt runs on your machine; nothing it prints is sent to Claude. Remove with: ctx-holder statusline uninstall');
}

export function uninstallStatusline({ dry = false } = {}) {
  const s = load();
  const cmd = s.statusLine?.command;
  if (!ours(cmd)) return console.log('No ctx-holder status line found.');
  const m = cmd.match(/--wrap '((?:[^']|'\\'')*)'$/);
  if (m) s.statusLine.command = m[1].replace(/'\\''/g, "'"); else delete s.statusLine;
  if (dry) return console.log(JSON.stringify({ statusLine: s.statusLine ?? null }, null, 2));
  save(s);
  console.log(m ? 'Restored your previous status line.' : 'Removed the ctx-holder status line.');
}
