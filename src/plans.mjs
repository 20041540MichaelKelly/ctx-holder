// Approved plans (ExitPlanMode) kept as project memories, so they survive /clear and compaction
// and a later session can pick them up.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';

const PATHISH = /(?:^|[\s`'"(])((?:[\w.-]+\/)*[\w.-]+\.(?:m?[jt]sx?|cjs|py|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|vue|svelte|sql|ya?ml|json|toml|md|sh))\b/g;

/** Files a plan mentions (paths with a source extension), in order, without duplicates. */
export function planFiles(text) { return [...new Set([...String(text).matchAll(PATHISH)].map((m) => m[1]))].slice(0, 20); }

/**
 * The plan's text from a PostToolUse event for ExitPlanMode: given inline, as a plan file the
 * event points to, or else the newest plan file written in the last ten minutes.
 */
export function planText(input, { now = Date.now(), env = process.env } = {}) {
  const ti = input.tool_input || {}, tr = typeof input.tool_response === 'object' && input.tool_response ? input.tool_response : {};
  for (const v of [ti.plan, tr.plan]) if (typeof v === 'string' && v.trim()) return v.trim();
  for (const f of [ti.planFilePath, ti.filePath, tr.planFilePath, tr.filePath]) {
    if (typeof f === 'string' && f.endsWith('.md')) { try { return readFileSync(isAbsolute(f) ? f : join(input.cwd || '.', f), 'utf8').trim(); } catch { /* gone */ } }
  }
  const dirs = [join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'plans'), join(input.cwd || '.', '.claude', 'plans')];
  let best = null;
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) {
      if (!f.endsWith('.md')) continue;
      const p = join(d, f), m = statSync(p).mtimeMs;
      if (now - m < 10 * 60_000 && (!best || m > best.m)) best = { p, m };
    }
  }
  return best ? readFileSync(best.p, 'utf8').trim() : null;
}

/** Memory text for a plan: dated, trimmed to about 300 tokens. */
export function planMemory(text, date = new Date()) {
  const body = String(text).replace(/\n{3,}/g, '\n\n').trim();
  return `Approved plan (${date.toISOString().slice(0, 10)}): ${body.length > 1200 ? body.slice(0, 1200).trimEnd() + ' …' : body}`;
}
