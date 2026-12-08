// A stand-in for the Anthropic Messages API, so the real Claude Code CLI can run in tests
// with no account. It plays a fixed script of tool calls and records every request body, so
// a test can check exactly what Claude Code sent to the model (what the model "saw").
//
//   const mock = await startMock(script, { log })  // script: [{tool, input} | {text}]
//   ANTHROPIC_BASE_URL=mock.url ANTHROPIC_API_KEY=test claude -p "..."
//   mock.requests  // [{path, body}]   mock.close()
import http from 'node:http';

let idn = 0;
const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function reply(res, step, model) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const id = `msg_mock_${++idn}`;
  const usage = { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  sse(res, 'message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } });
  if (step.tool) {
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_mock_${idn}`, name: step.tool, input: {} } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input || {}) } });
  } else {
    sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step.text || 'done' } });
  }
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

export function startMock(script, { log = () => {} } = {}) {
  const requests = [];
  let i = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* not JSON */ }
      requests.push({ path: req.url, body });
      log(`${req.method} ${req.url} ${body.model || ''}`);
      if (req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ input_tokens: 100 })); }
      if (!req.url.includes('/v1/messages')) { res.writeHead(404); return res.end('{}'); }
      // Side requests (titles, summaries) carry no tools: answer them with text, keep the script for the main loop.
      const main = Array.isArray(body.tools) && body.tools.length > 0;
      if (!main) { if (body.stream === false) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'msg_side', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })); } return reply(res, { text: 'ok' }, body.model); }
      const s0 = script[i] ?? { text: 'done' };
      // an input may be computed from the request, e.g. to write into whatever directory Claude Code runs in
      const step = typeof s0.input === 'function' ? { ...s0, input: s0.input(body) } : s0;
      i++;
      // A real model takes seconds per turn; `delayMs` gives Claude Code that time (e.g. to
      // flush its transcript) where a step depends on what happened in the turn before.
      setTimeout(() => reply(res, step, body.model || 'claude-sonnet-5-5'), step.delayMs || 0);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => server.close(r)), mainRequests: () => requests.filter((r) => Array.isArray(r.body.tools) && r.body.tools.length) });
  }));
}
