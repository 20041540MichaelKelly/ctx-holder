#!/usr/bin/env -S node --no-warnings
// Claude Code status line for ctx-holder. Runs locally; status line output is never sent to the model.
// Self-contained (only node:sqlite) so a copy in ~/.ctx-holder keeps working across plugin updates.
//   settings.json: "statusLine": { "type": "command", "command": "node ~/.ctx-holder/statusline.mjs" }
// Options: --wrap "<your previous status line command>"  shows yours first, then ctx-holder's.
process.removeAllListeners('warning');
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

let raw = '';
for await (const c of process.stdin) raw += c;
let input = {}; try { input = JSON.parse(raw || '{}'); } catch {}

const out = [];
const wi = process.argv.indexOf('--wrap');
if (wi > 0 && process.argv[wi + 1]) {
  const r = spawnSync(process.argv[wi + 1], { shell: true, input: raw, encoding: 'utf8', timeout: 3000 });
  if (r.stdout?.trim()) out.push(r.stdout.trimEnd());
}

const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const rate = parseFloat(process.env.CTX_HOLDER_USD_PER_MTOK ?? '');
const usd = (t) => (Number.isFinite(rate) && rate > 0 ? ` $${((t / 1e6) * rate).toFixed(2)}` : '');

try {
  const dbPath = process.env.CTX_HOLDER_DB || join(homedir(), '.ctx-holder', 'memory.db');
  if (!existsSync(dbPath)) throw 0;
  let project = input.workspace?.project_dir || input.cwd || process.cwd();
  try { project = execFileSync('git', ['-C', project, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000 }).toString().trim(); } catch {}
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const q = (where, ...a) => db.prepare(`SELECT COALESCE(SUM(used),0) u, COALESCE(SUM(baseline),0) b FROM savings WHERE ${where}`).get(...a);
  const now = new Date();
  const today = q('project = ? AND ts >= ?', project, new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime());
  const sess = input.session_id ? q('session = ?', input.session_id) : { u: 0, b: 0 };
  db.close();
  const part = (label, r) => {
    const b = Number(r.b), s = b - Number(r.u);
    return b ? `${label} ↓${fmtTok(s)} (${Math.round((100 * s) / b)}%)${usd(s)}` : '';
  };
  const bits = [part('session', sess), part('today', today)].filter(Boolean);
  out.push(`ctx-holder ${bits.length ? bits.join(' · ') : 'ready'}`);
} catch {
  out.push('ctx-holder ready');
}
process.stdout.write(out.join(' │ ') + '\n');
