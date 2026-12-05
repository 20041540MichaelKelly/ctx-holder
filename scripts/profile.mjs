// Cost profiles for Claude Code: write the model settings into ~/.claude/settings.json
// (backed up first; your previous values are kept in ~/.ctx-holder/profile-backup.json).
//
//   advised  Sonnet does the work and consults Opus on hard calls (the advisor tool).
//   frugal   Haiku does the work and consults Opus; subagents run on Haiku.
//   off      put back what you had before.
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const PROFILES = {
  advised: { model: 'sonnet', advisorModel: 'opus', subagentModel: null,
    note: 'Sonnet 5.5 writes the code; Opus 5.5 is consulted at key decisions. List prices are half of Opus.' },
  frugal: { model: 'haiku', advisorModel: 'opus', subagentModel: 'haiku',
    note: 'Haiku 5.5 writes the code; Opus 5.5 is consulted at key decisions; subagents run on Haiku. Best with a test suite.' },
};

const settingsPath = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
const backupPath = () => join(homedir(), '.ctx-holder', 'profile-backup.json');
const load = () => (existsSync(settingsPath()) ? JSON.parse(readFileSync(settingsPath(), 'utf8')) : {});
function save(s) {
  const p = settingsPath();
  mkdirSync(dirname(p), { recursive: true });
  if (existsSync(p)) copyFileSync(p, p + '.bak-ctx-holder');
  writeFileSync(p, JSON.stringify(s, null, 2) + '\n');
}

export function setProfile(name, { dry = false, log = console.log } = {}) {
  const s = load();
  if (name === 'off') {
    if (!existsSync(backupPath())) return log('No ctx-holder profile is set.');
    const b = JSON.parse(readFileSync(backupPath(), 'utf8'));
    for (const k of ['model', 'advisorModel']) { if (b[k] === undefined) delete s[k]; else s[k] = b[k]; }
    s.env ??= {};
    if (b.subagentModel === undefined) delete s.env.CLAUDE_CODE_SUBAGENT_MODEL; else s.env.CLAUDE_CODE_SUBAGENT_MODEL = b.subagentModel;
    if (!Object.keys(s.env).length) delete s.env;
    if (dry) return log(JSON.stringify({ model: s.model, advisorModel: s.advisorModel, env: s.env }, null, 2));
    save(s);
    writeFileSync(backupPath(), '{}'); // consumed: the next profile takes a fresh backup
    return log('Model settings restored. Restart Claude Code.');
  }
  const p = PROFILES[name];
  if (!p) throw new Error(`unknown profile "${name}" (advised, frugal, off)`);
  // keep the very first backup, so switching between profiles still restores your own settings
  if (!existsSync(backupPath()) || readFileSync(backupPath(), 'utf8').trim() === '{}') {
    mkdirSync(dirname(backupPath()), { recursive: true });
    if (!dry) writeFileSync(backupPath(), JSON.stringify({ model: s.model, advisorModel: s.advisorModel, subagentModel: s.env?.CLAUDE_CODE_SUBAGENT_MODEL }, null, 2));
  }
  s.model = p.model;
  s.advisorModel = p.advisorModel;
  if (p.subagentModel) (s.env ??= {}).CLAUDE_CODE_SUBAGENT_MODEL = p.subagentModel;
  else if (s.env) delete s.env.CLAUDE_CODE_SUBAGENT_MODEL;
  if (s.env && !Object.keys(s.env).length) delete s.env;
  if (dry) return log(JSON.stringify({ model: s.model, advisorModel: s.advisorModel, env: s.env }, null, 2));
  save(s);
  log(`Profile "${name}" set in ${settingsPath()} (backup: settings.json.bak-ctx-holder).\n${p.note}\n` +
    'Restart Claude Code. `/model opus` still switches one session back to Opus; `ctx-holder profile off` undoes this.');
}
