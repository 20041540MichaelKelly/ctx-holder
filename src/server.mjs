#!/usr/bin/env -S node --no-warnings
// ctx-holder MCP server (stdio, newline-delimited JSON-RPC 2.0). Zero dependencies.
// stdout is reserved for protocol messages; all logging goes to stderr.
import './sqlite.mjs'; // first: turns on Node's SQLite flag where needed

import { createInterface } from 'node:readline';
import { Store, KINDS, formatMemory } from './store.mjs';
import { projectContext, reposArg } from './frugal/session.mjs';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const store = new Store();
let frugal = null; // built lazily: indexing is only paid for when context_for is used
const log = (...a) => process.stderr.write(`[ctx-holder] ${a.join(' ')}\n`);

// Tool schemas sit in every request's prefix unless Claude Code defers them, so they are kept
// short: about 450 tokens for all six. `recent` and `memory_stats` still answer if called
// (older setups), but are no longer listed: recall with an empty query lists recent memories.
const TOOLS = [
  {
    name: 'context_for',
    description: 'Most relevant code for a task within a token budget: skeletons, with only matching bodies expanded. ' +
      'Use instead of reading many files when starting a task.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The task in plain words.' },
        token_budget: { type: 'integer', description: 'Fixed size. Omit: stops when more code would add little (max 8000).' },
        dedupe: { type: 'boolean', default: true },
        repos: { type: 'array', items: { type: 'string' }, description: 'Other repo paths to search too. Default: repos this session has worked in. [] = this repo only.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'recall',
    description: 'Search project memory (decisions, gotchas, todos). Empty query: most recent.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', default: 8 },
        token_budget: { type: 'integer', default: 800 },
        kinds: { type: 'array', items: { type: 'string', enum: KINDS } },
      },
    },
  },
  {
    name: 'remember',
    description: 'Store one durable, self-contained project fact (decision and reason, gotcha, convention, todo).',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        kind: { type: 'string', enum: KINDS },
        importance: { type: 'integer', description: '1-10' },
        tags: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', items: { type: 'string' } },
      },
      required: ['content'],
    },
  },
  { name: 'forget', description: 'Delete a wrong or outdated memory by id.', inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } },
  { name: 'get_file_summary', description: 'Stored summary of a file or directory, flagged if stale.', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'set_file_summary', description: 'Save a 2-6 line summary of a file you read.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, summary: { type: 'string' } }, required: ['path', 'summary'] } },
];

function callTool(name, a = {}) {
  switch (name) {
    case 'context_for': {
      if (!frugal) frugal = projectContext(store.project);
      const r = frugal.contextFor(String(a.task || ''), { budget: a.token_budget || null, dedupe: a.dedupe !== false, repos: reposArg(store.project, a.repos) });
      // Logged locally for the savings display (hook, status line, CLI); nothing extra goes to the model.
      try { store.recordSaving({ used: r.sent, baseline: r.baseline }); } catch (e) { log('savings log:', e.message); }
      return r.text;
    }
    case 'recall': {
      if (!String(a.query || '').trim()) {
        const rows = store.recent(a.limit || 10);
        return rows.length ? rows.map(formatMemory).join('\n') : 'No memories yet.';
      }
      const rows = store.recall({ query: a.query, limit: a.limit, tokenBudget: a.token_budget, kinds: a.kinds });
      return rows.length ? rows.map(formatMemory).join('\n') : 'No matching memories.';
    }
    case 'remember': {
      const r = store.remember(a);
      return `${r.updated ? 'Updated' : 'Stored'} memory #${r.id}.`;
    }
    case 'forget':
      return store.forget(a.id) ? `Deleted #${a.id}.` : `No memory #${a.id} in this project.`;
    case 'recent': {
      const rows = store.recent(a.limit || 10);
      return rows.length ? rows.map(formatMemory).join('\n') : 'No memories yet.';
    }
    case 'get_file_summary': {
      const r = store.getFileSummary(a.path);
      if (r.type === 'directory') {
        if (!r.entries.length) return `No summaries stored under ${r.path}.`;
        return r.entries.map((e) => `${e.path}${e.stale ? ' (STALE)' : ''}: ${e.summary}`).join('\n');
      }
      if (!r.summary) return `No summary for ${r.path}. Read it, then call set_file_summary.`;
      return `${r.path}${r.stale ? ' (STALE: file changed since summary; re-read if details matter)' : ''}:\n${r.summary}`;
    }
    case 'set_file_summary':
      return `Saved summary for ${store.setFileSummary(a.path, a.summary)}.`;
    case 'memory_stats':
      return JSON.stringify(store.stats());
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }
}

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

function handle(msg) {
  const { id, method, params = {} } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case 'initialize': {
      const v = SUPPORTED_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED_VERSIONS[0];
      return reply(id, {
        protocolVersion: v,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ctx-holder', version: '0.11.1' },
        instructions:
          'Saves tokens. Starting a code task: call context_for with the task to get the relevant code in a ' +
          'budget instead of reading many files. Project memory: recall before asking about past work; remember durable decisions.',
      });
    }
    case 'notifications/initialized':
      // Build the code index in the background so the first context_for call is fast.
      // A request that arrives meanwhile simply waits for this to finish.
      if (process.env.CTX_HOLDER_PREWARM !== '0') setTimeout(() => {
        try { if (!frugal) frugal = projectContext(store.project); frugal.index(); log(`index warm (${frugal.lastRepos.length + 1} repos)`); }
        catch (e) { log('prewarm skipped:', e.message); }
      }, 200);
      return;
    case 'notifications/cancelled':
      return;
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call': {
      try {
        const text = callTool(params.name, params.arguments || {});
        return reply(id, { content: [{ type: 'text', text }] });
      } catch (e) {
        if (e.code === -32602) return fail(id, e.code, e.message);
        return reply(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    default:
      if (isRequest) fail(id, -32601, `Method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
  for (const m of Array.isArray(msg) ? msg : [msg]) {
    try { handle(m); } catch (e) { log('handler error:', e.stack); if (m.id != null) fail(m.id, -32603, e.message); }
  }
});
rl.on('close', () => { store.close(); process.exit(0); });
log(`ready; project=${store.project}`);
