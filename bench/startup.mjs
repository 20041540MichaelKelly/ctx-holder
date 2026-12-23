#!/usr/bin/env -S node --no-warnings
// How big is the prompt before an attempt of `ctx-holder run` does anything? Real Claude Code
// CLI against the stand-in API (free, no account): the size of the first request with Claude
// Code's full tool set and with RUN_TOOLS, in characters. The plugin is loaded, so there is one
// MCP server; "noSearch" shows why ToolSearch is on the list (without it, MCP definitions are sent whole).
//   node bench/startup.mjs        -> bench/results/startup.json
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from '../test/e2e/mock-anthropic.mjs';
import { RUN_TOOLS } from '../src/cascade.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CCR_|MCP_|ANTHROPIC|OTEL_|CTX_HOLDER_)/.test(k)));
const size = (x) => JSON.stringify(x ?? '').length;

async function first(model, args) {
  const home = mkdtempSync(join(tmpdir(), 'ctx-start-'));
  const mock = await startMock([{ text: 'ok' }]);
  const env = { ...clean, IS_SANDBOX: '1', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: 'test', MCP_CONNECTION_NONBLOCKING: '0', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  await new Promise((done) => { const p = spawn('claude', ['-p', 'hello there', '--model', model, ...args, '--plugin-dir', root], { cwd: home, env, stdio: 'ignore' }); const t = setTimeout(() => p.kill(), 60_000); p.on('close', () => { clearTimeout(t); done(); }); });
  const q = mock.mainRequests()[0]?.body; await mock.close();
  if (!q) throw new Error('no request from claude: is the CLI installed?');
  return { chars: size(q.tools) + size(q.system) + size(q.messages), tools: q.tools.length, mcpDefinitions: q.tools.filter((t) => t.name.startsWith('mcp__')).length };
}

const out = { claudeCode: execFileSync('claude', ['--version']).toString().split(' ')[0], models: {} };
for (const m of ['haiku', 'opus']) {
  const full = await first(m, []), lean = await first(m, ['--tools', RUN_TOOLS]), noSearch = await first(m, ['--tools', RUN_TOOLS.replace(',ToolSearch', '')]);
  out.models[m] = { full, lean, noSearch, leanShare: +(lean.chars / full.chars).toFixed(3) };
}
writeFileSync(join(root, 'bench', 'results', 'startup.json'), JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify(out, null, 1));
