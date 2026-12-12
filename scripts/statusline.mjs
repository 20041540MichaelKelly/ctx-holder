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
// opusplan: plan mode runs on Opus, and users report it moving to Sonnet once the context passes
// 200k tokens (anthropics/claude-code#65512). Warn from 160k while Opus is answering, if this
// session looks like opusplan (configured so, or both Opus and Sonnet answered in it).
try {
  const tp = input.transcript_path;
  if (tp && existsSync(tp) && /opus/i.test(input.model?.id || '')) {
    const { openSync, readSync, fstatSync, closeSync } = await import('node:fs');
    const fd = openSync(tp, 'r'); const size = fstatSync(fd).size; const n = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(n); readSync(fd, buf, 0, n, size - n); closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    let prompt = 0, sawSonnet = false;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"usage"')) continue;
      try {
        const m = JSON.parse(lines[i]).message;
        if (/sonnet/i.test(m?.model || '')) sawSonnet = true;
        if (!prompt && m?.usage && /opus/i.test(m.model || '')) prompt = (m.usage.input_tokens || 0) + (m.usage.cache_creation_input_tokens || 0) + (m.usage.cache_read_input_tokens || 0);
      } catch { /* partial line */ }
    }
    let configured = process.env.ANTHROPIC_MODEL || '';
    if (!configured) { try { configured = JSON.parse((await import('node:fs')).readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8')).model || ''; } catch {} }
    if (prompt >= 160_000 && (sawSonnet || /opusplan/i.test(configured))) out.push(`⚠ ${fmtTok(prompt)} context: opusplan may leave Opus past 200k (/compact to stay)`);
  }
} catch { /* never break the status line */ }
process.stdout.write(out.join(' │ ') + '\n');
