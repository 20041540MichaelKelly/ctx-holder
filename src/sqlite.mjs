// Node's built-in SQLite: added in 22.5 behind --experimental-sqlite, on by default from 22.13.
// Import this module first in every entry point. On 22.5 to 22.12 it re-runs the same command
// with the flag (stdin and stdout pass straight through), so hooks and the MCP server work there
// too instead of failing silently.
import { spawnSync } from 'node:child_process';

export const NODE_MIN = '22.5';

export function nodeParts(v = process.versions.node) { return v.split('.').map(Number); }
export function nodeTooOld(v = process.versions.node) { const [a, b] = nodeParts(v); return a < 22 || (a === 22 && b < 5); }
export function sqliteFlagNeeded(v = process.versions.node) { const [a, b] = nodeParts(v); return a === 22 && b >= 5 && b < 13; }

// CTX_HOLDER_TEST_REEXEC=1 takes the same path on any Node, so tests can check stdio passes through.
if ((sqliteFlagNeeded() || process.env.CTX_HOLDER_TEST_REEXEC === '1') && !process.execArgv.includes('--experimental-sqlite') && !process.env.CTX_HOLDER_SQLITE_REEXEC) {
  const r = spawnSync(process.execPath, ['--experimental-sqlite', ...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit', env: { ...process.env, CTX_HOLDER_SQLITE_REEXEC: '1' },
  });
  process.exit(r.status ?? 1);
}

export const TOO_OLD_MESSAGE = `ctx-holder needs Node ${NODE_MIN} or newer for its built-in SQLite, and found ${process.versions.node}. Update Node (22.13+ recommended), then restart Claude Code.`;
