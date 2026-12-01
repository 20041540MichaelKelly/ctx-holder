// Shared helpers for Claude Code hooks. Hooks get a JSON payload on stdin
// (session_id, transcript_path, cwd, hook_event_name, plus event-specific fields).
import { Store, resolveProject } from '../src/store.mjs';

export async function readHookInput() {
  // Child `claude -p` runs started by the harvester must not trigger hooks again.
  if (process.env.CTX_HOLDER_CHILD === '1') process.exit(0);
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

export function openStore(input) {
  return new Store({ project: resolveProject(input.cwd || process.env.CLAUDE_PROJECT_DIR) });
}

export const envInt = (name, dflt) => {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) ? n : dflt;
};

/** Never let a hook failure break the user's session. */
export function safeMain(fn) {
  fn().catch((e) => { process.stderr.write(`[ctx-holder hook] ${e.message}\n`); process.exit(0); });
}
