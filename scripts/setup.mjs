// One-time setup of the things a plugin cannot switch on by itself. Everything it adds is marked
// as ours and `--undo` removes only that.
//   1. ~/.claude/agents/Explore.md: Claude Code's built-in code search agent runs on Opus with a
//      subscription or API key. A user agent of the same name replaces it; this one runs on Haiku.
//   2. The status line (kept next to one you already have).
//   3. A `ctx-holder` command for your terminal (the plugin alone has none).
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installStatusline, uninstallStatusline } from './statusline-setup.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MARK = 'ctx-holder setup';
export const exploreFile = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'agents', 'Explore.md');
const rootFile = () => join(homedir(), '.ctx-holder', 'root');
const readOr = (f) => { try { return readFileSync(f, 'utf8'); } catch { return null; } };

export const EXPLORE = `---
name: Explore
description: Fast read-only code search. Use it to find files, symbols, callers and how something works, whenever that would take more than a couple of searches. Say what you need to know and how thorough to be.
tools: Read, Glob, Grep
model: haiku
---

<!-- Added by ${MARK}: runs code search on Haiku instead of Opus. Delete this file, or run ctx-holder setup --undo, to go back. -->
Search the codebase and answer the question you were given. You cannot change files.
Search with several names and spellings before saying something does not exist.
Read the parts that matter rather than whole files.

Reply with, and nothing else:
- The answer, in a sentence or two
- The files that matter as path:line, with a few words on each
- What you looked for and did not find, and anything you are unsure of
`;

/** Is code search still on the built-in (Opus) agent? A project's own Explore counts as set. */
export const exploreNeedsSetup = (project = process.cwd()) => !existsSync(exploreFile()) && !existsSync(join(project, '.claude', 'agents', 'Explore.md'));

/** Remember where this copy of ctx-holder lives: the plugin's folder changes with every version. */
export function rememberRoot() {
  if (readOr(rootFile()) === root) return;
  mkdirSync(dirname(rootFile()), { recursive: true });
  writeFileSync(rootFile(), root);
}

function binPath() {
  const dirs = (process.env.PATH || '').split(delimiter);
  const local = join(homedir(), '.local', 'bin'), own = join(homedir(), 'bin');
  const dir = dirs.includes(local) ? local : dirs.includes(own) ? own : null;
  return { file: join(dir || join(homedir(), '.ctx-holder', 'bin'), 'ctx-holder'), onPath: !!dir };
}
const SHIM = `#!/bin/sh
# Added by ${MARK}. Runs whichever version of ctx-holder Claude Code used last.
exec node --no-warnings "$(cat "$HOME/.ctx-holder/root")/src/cli.mjs" "$@"
`;

export function setup({ dry = false, undo = false, log = console.log } = {}) {
  const ex = exploreFile(), bin = binPath();
  const mine = (f) => (readOr(f) || '').includes(MARK);
  if (undo) {
    for (const [f, what] of [[ex, 'Code search is back on Claude Code\'s own agent'], [join(homedir(), '.local', 'bin', 'ctx-holder'), 'Removed the terminal command'], [join(homedir(), 'bin', 'ctx-holder'), 'Removed the terminal command'], [join(homedir(), '.ctx-holder', 'bin', 'ctx-holder'), 'Removed the terminal command']]) {
      if (mine(f)) { if (!dry) rmSync(f); log(`- ${what} (${f}).`); }
    }
    uninstallStatusline({ dry });
    return;
  }
  // 1. code search on Haiku
  if (!existsSync(ex) || mine(ex)) {
    if (!dry) { mkdirSync(dirname(ex), { recursive: true }); writeFileSync(ex, EXPLORE); }
    log(`+ Code search now runs on Haiku instead of Opus (${ex}).`);
  } else log(`= You already have your own Explore agent (${ex}); left as it is.`);
  // 2. status line
  if (dry) log('+ Would add the status line.'); else installStatusline();
  // 3. terminal command
  if (process.platform === 'win32') log(`= Terminal command: on Windows run node "${join(root, 'src', 'cli.mjs')}".`);
  else if (existsSync(bin.file) && !mine(bin.file)) log(`= ${bin.file} exists and is not ours; left as it is.`);
  else {
    if (!dry) { rememberRoot(); mkdirSync(dirname(bin.file), { recursive: true }); writeFileSync(bin.file, SHIM); chmodSync(bin.file, 0o755); }
    log(`+ Terminal command: ${bin.onPath ? 'ctx-holder' : bin.file}` + (bin.onPath ? '' : `\n  To type just "ctx-holder", add this to your shell profile: export PATH="$HOME/.ctx-holder/bin:$PATH"`));
  }
  log(dry ? '\nNothing was changed (dry run).' : '\nRestart Claude Code to use it. Undo everything: ctx-holder setup --undo');
}
