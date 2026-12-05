#!/usr/bin/env -S node --no-warnings
// ctx-holder MCP server (stdio, newline-delimited JSON-RPC 2.0). Zero dependencies.
// stdout is reserved for protocol messages; all logging goes to stderr.

import { createInterface } from 'node:readline';
import { Store, KINDS, formatMemory } from './store.mjs';
import { FrugalContext } from './frugal/index.mjs';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const store = new Store();
let frugal = null; // built lazily: indexing is only paid for when context_for is used
const log = (...a) => process.stderr.write(`[ctx-holder] ${a.join(' ')}\n`);

const TOOLS = [
  {
    name: 'context_for',
    description:
      'Return the most relevant code for a task, packed into a token budget with no AI involved: files ranked by ' +
      'identifier-aware BM25F, similar past commits and the import graph; shown as skeletons (signatures) with only ' +
      'the function bodies that match the task expanded. Blocks already returned earlier in this session are ' +
      'replaced by a one-line reference. Use this INSTEAD of reading many files when starting a task.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'What you are trying to do, in plain words (an issue, a bug, a feature).' },
        token_budget: { type: 'integer', minimum: 500, maximum: 32000, default: 4000 },
        dedupe: { type: 'boolean', default: true, description: 'Skip blocks already sent in this session.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'recall',
    description:
      'Search project memory (decisions, facts, gotchas, todos, preferences) ranked by relevance, ' +
      'recency and importance, packed into a token budget. Call this BEFORE exploring the codebase ' +
      'or asking the user about past work.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you need to know, in plain words or keywords.' },
        limit: { type: 'integer', minimum: 1, maximum: 30, default: 8 },
        token_budget: { type: 'integer', minimum: 50, maximum: 4000, default: 800 },
        kinds: { type: 'array', items: { type: 'string', enum: KINDS } },
      },
      required: ['query'],
    },
  },
  {
    name: 'remember',
    description:
      'Store one durable, self-contained fact about this project: a decision and its reason, a gotcha, ' +
      'a convention, a todo. One fact per call, written so it makes sense with no other context. ' +
      'Identical content is de-duplicated.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        kind: { type: 'string', enum: KINDS, default: 'fact' },
        importance: { type: 'integer', minimum: 1, maximum: 10, default: 5,
          description: '10 = always relevant (core architecture, hard rules); 3 = minor detail.' },
        tags: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', items: { type: 'string' }, description: 'Related paths.' },
      },
      required: ['content'],
    },
  },
  {
    name: 'forget',
    description: 'Delete a memory by id (use when a memory is wrong or superseded).',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
  },
  {
    name: 'recent',
    description: 'List the most recently stored memories.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 } } },
  },
  {
    name: 'get_file_summary',
    description:
      'Get the stored summary of a file (and whether it is stale), or every stored summary under a ' +
      'directory. Check this BEFORE reading a large file; read the file only if the summary is missing, ' +
      'stale, or not detailed enough.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'set_file_summary',
    description:
      'Save a 2-6 line summary of a file you just read: purpose, key exports/functions, dependencies, ' +
      'gotchas. The file hash is stored so the summary is flagged stale when the file changes.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, summary: { type: 'string' } },
      required: ['path', 'summary'],
    },
  },
  {
    name: 'memory_stats',
    description: 'Counts of memories and file summaries for this project.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function callTool(name, a = {}) {
  switch (name) {
    case 'context_for': {
      if (!frugal) frugal = new FrugalContext(store.project);
      const r = frugal.contextFor(String(a.task || ''), { budget: a.token_budget || 4000, dedupe: a.dedupe !== false });
      // Logged locally for the savings display (hook, status line, CLI); nothing extra goes to the model.
      try { store.recordSaving({ used: r.sent, baseline: r.baseline }); } catch (e) { log('savings log:', e.message); }
      return r.text;
    }
    case 'recall': {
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
        serverInfo: { name: 'ctx-holder', version: '0.6.0' },
        instructions:
          'Saves tokens. Starting a code task: call context_for with the task to get the relevant code in a ' +
          'budget instead of reading many files. Project memory: recall before asking about past work; remember durable decisions.',
      });
    }
    case 'notifications/initialized':
      // Build the code index in the background so the first context_for call is fast.
      // A request that arrives meanwhile simply waits for this to finish.
      if (process.env.CTX_HOLDER_PREWARM !== '0') setTimeout(() => {
        try { if (!frugal) frugal = new FrugalContext(store.project); frugal.index(); log('index warm'); }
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
