// Where a Claude Code session's money goes, from its own transcript. No AI, nothing sent anywhere.
// Transcripts: ~/.claude/projects/<project>/<session>.jsonl, subagents in <session>/subagents/*.jsonl.
// Each assistant record carries message.usage; one API call can be split over several records
// (one per content block) that repeat the same usage, so calls are deduplicated by message id.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { callCost, priceKey } from './pricing.mjs';

export const projectsDir = () => process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, 'projects') : join(homedir(), '.claude', 'projects');

/** Claude Code's folder name for a project path: every non-alphanumeric character becomes '-'. */
export const encodeProject = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');

function readJsonl(file) {
  const out = [];
  let text; try { text = readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) { if (!line) continue; try { out.push(JSON.parse(line)); } catch { /* partial line */ } }
  return out;
}

const chars = (c) => typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((s, b) => s + (b.text ? b.text.length : b.content ? chars(b.content) : 0), 0) : 0;

/**
 * Parse one transcript into API calls and tool results, in order.
 * calls: [{id, model, usage, ts}]  tools: [{afterCall, tool, tokens}] (tokens ≈ chars / 4)
 */
export function parseTranscript(file) {
  const calls = [], tools = [], seen = new Set(), toolName = new Map(), typed = new Set();
  let ccCost = null, credential = null, provider = null, mode = null;
  for (const rec of readJsonl(file)) {
    if (typeof rec.permissionMode === 'string') mode = rec.permissionMode; // user messages carry the mode they were sent in
    // Claude Code's own running total for the session, and how it was billed
    if (rec.type === 'cost-state' && typeof rec.totalCostUSD === 'number') { ccCost = rec.totalCostUSD; continue; }
    if (rec.type === 'api-request-route') { credential = rec.credential ?? credential; provider = rec.provider ?? provider; continue; }
    const m = rec.message;
    if (rec.type === 'assistant' && m?.usage) {
      for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === 'tool_use') toolName.set(b.id, b.name);
      const id = m.id || rec.requestId || rec.uuid;
      if (seen.has(id)) continue;
      seen.add(id);
      if (m.model === '<synthetic>') continue;
      calls.push({ id, model: m.model, usage: m.usage, ts: rec.timestamp, mode });
    } else if (rec.type === 'user' && Array.isArray(m?.content)) {
      for (const b of m.content) if (b.type === 'tool_result') {
        const n = chars(b.content);
        tools.push({ afterCall: calls.length - 1, tool: toolName.get(b.tool_use_id) || '?', tokens: Math.ceil(n / 4), chars: n });
      } else if (b.type === 'text' || b.type === 'image') typed.add(calls.length - 1);
    } else if (rec.type === 'user' && typeof m?.content === 'string') typed.add(calls.length - 1);
    else if (rec.type === 'attachment' || rec.type === 'system') typed.add(calls.length - 1);
  }
  return { calls, tools, ccCost, credential, provider, typed };
}

/**
 * How many characters of tool output make one real token, measured from the API's own usage in
 * the given transcripts. Between two consecutive API calls the prompt grows by the first call's
 * output plus the tool results sent back; where nothing else was added (no typed message, no
 * attachment) and the results are large enough that fixed overhead is small, characters divided
 * by that growth is a direct reading. Returns the median over such pairs, overall and by model.
 */
export function calibrate(files, { minChars = 2000 } = {}) {
  const all = [], byModel = {};
  for (const f of files) {
    const { calls, tools, typed } = parseTranscript(f);
    for (let k = 0; k + 1 < calls.length; k++) {
      if (typed.has(k) || calls[k].model !== calls[k + 1].model) continue;
      const res = tools.filter((t) => t.afterCall === k);
      const x = res.reduce((s, t) => s + t.chars, 0);
      if (!res.length || x < minChars) continue;
      const ctx = (u) => (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      const y = ctx(calls[k + 1].usage) - ctx(calls[k].usage) - (calls[k].usage.output_tokens || 0);
      if (y <= 0 || x / y > 12 || x / y < 0.5) continue; // context was compacted or cleared in between
      all.push(x / y);
      (byModel[calls[k].model] ||= []).push(x / y);
    }
  }
  const med = (a) => { const b = [...a].sort((p, q) => p - q); return b.length ? b[Math.floor(b.length / 2)] : null; };
  return { charsPerToken: med(all), n: all.length, byModel: Object.fromEntries(Object.entries(byModel).map(([m, a]) => [m, { charsPerToken: med(a), n: a.length }])) };
}

/** One line for reports; null with too few readings. */
export function calibrationLine(c, min = 10) {
  if (!c || c.n < min) return null;
  return `Measured from these sessions: ~${c.charsPerToken.toFixed(1)} characters of tool output per real token (${c.n} readings). ` +
    `ctx-holder's token figures assume 4, so real tokens are about ${(4 / c.charsPerToken).toFixed(1)}× its estimates (savings too).`;
}

/** All transcripts of a session: the main file plus its subagents. */
export function sessionFiles(mainFile) {
  const files = [{ file: mainFile, sub: false }];
  const dir = join(mainFile.replace(/\.jsonl$/, ''), 'subagents');
  const walk = (d) => { if (!existsSync(d)) return; for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith('.jsonl')) files.push({ file: p, sub: true }); } };
  walk(dir);
  return files;
}

const add = (a, b) => { for (const k of ['total', 'input', 'output', 'write', 'read']) a[k] = (a[k] || 0) + (b?.[k] || 0); return a; };

/**
 * Cost report for one session.
 * whatIf: model names to reprice every call at (same tokens, different prices).
 */
export function analyzeSession(mainFile, { whatIf = ['opus', 'sonnet', 'haiku'] } = {}) {
  const actual = {}, byModel = {}, repriced = Object.fromEntries(whatIf.map((m) => [m, {}]));
  let calls = 0, unknown = 0, subCost = 0, firstWrite = 0, ccCost = null, credential = null, provider = null;
  // Model switches in the main conversation (opusplan moves from Opus to Sonnet when a plan is
  // approved): the new model's cache starts empty, so the conversation so far is written again.
  const switches = { n: 0, tokens: 0, usd: 0 }, phases = { plan: {}, other: {} };
  const drivers = new Map(); // tool -> {tokens, usd}
  for (const { file, sub } of sessionFiles(mainFile)) {
    const { calls: cs, tools, ccCost: cc, credential: cr, provider: pv } = parseTranscript(file);
    if (!sub) { ccCost = cc; credential = cr; provider = pv; }
    const ctxOf = (u) => (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    cs.forEach((c, i) => {
      const k = callCost(c.model, c.usage);
      if (!k) { unknown++; return; }
      calls++;
      add(actual, k);
      add(byModel[priceKey(c.model)] ??= {}, k);
      if (sub) subCost += k.total;
      if (!sub && i === 0) firstWrite = k.write;
      if (!sub) add(phases[c.mode === 'plan' ? 'plan' : 'other'], k);
      // At a switch, the part of this call's cache write that is the old conversation would have
      // been a cache read on one model: count it as a read in the single-model what-ifs.
      let u = c.usage;
      if (!sub && i > 0 && priceKey(cs[i - 1].model) !== priceKey(c.model)) {
        const rewrite = Math.min(c.usage.cache_creation_input_tokens || 0, ctxOf(cs[i - 1].usage));
        const w = callCost(c.model, { cache_creation_input_tokens: rewrite }), r = callCost(c.model, { cache_read_input_tokens: rewrite });
        switches.n++; switches.tokens += rewrite; if (w && r) switches.usd += w.total - r.total;
        u = { ...c.usage, cache_creation_input_tokens: (c.usage.cache_creation_input_tokens || 0) - rewrite, cache_read_input_tokens: (c.usage.cache_read_input_tokens || 0) + rewrite };
      }
      for (const m of whatIf) add(repriced[m], callCost(m, u));
    });
    // A tool result is written to the cache once, then re-read by every later call until the
    // context is compacted (seen as the cached prefix shrinking by half or more).
    for (const t of tools) {
      const at = t.afterCall + 1;
      if (at >= cs.length) continue;
      const c = cs[at];
      const p = callCost(c.model, { cache_creation_input_tokens: 1e6 }), r = callCost(c.model, { cache_read_input_tokens: 1e6 });
      if (!p || !r) continue;
      let later = 0;
      for (let j = at + 1; j < cs.length; j++) {
        const prev = cs[j - 1].usage.cache_read_input_tokens || 0, now = cs[j].usage.cache_read_input_tokens || 0;
        if (prev > 20_000 && now < prev / 2) break;
        later++;
      }
      const usd = (t.tokens / 1e6) * (p.total + r.total * later);
      const d = drivers.get(t.tool) || { tool: t.tool, results: 0, tokens: 0, usd: 0 };
      d.results++; d.tokens += t.tokens; d.usd += usd;
      drivers.set(t.tool, d);
    }
  }
  return {
    session: basename(mainFile, '.jsonl'), file: mainFile, calls, unknownCalls: unknown,
    actual, byModel, repriced, subagentUsd: subCost, firstCallWriteUsd: firstWrite, claudeCodeUsd: ccCost, credential, provider, switches, phases,
    toolDrivers: [...drivers.values()].sort((a, b) => b.usd - a.usd),
  };
}

/** Sessions of one project (default: all projects), newest first. */
export function listSessions({ project = null, sinceMs = 0, limit = Infinity } = {}) {
  const root = projectsDir();
  if (!existsSync(root)) return [];
  const dirs = project ? [join(root, encodeProject(project))] : readdirSync(root).map((d) => join(root, d));
  const out = [];
  for (const d of dirs) {
    if (!existsSync(d) || !statSync(d).isDirectory()) continue;
    for (const f of readdirSync(d)) {
      if (!f.endsWith('.jsonl')) continue;
      const p = join(d, f), m = statSync(p).mtimeMs;
      if (m >= sinceMs) out.push({ file: p, mtime: m });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit).map((x) => x.file);
}

/** Sum several session reports. */
export function combine(reports) {
  const t = { sessions: reports.length, calls: 0, actual: {}, byModel: {}, repriced: {}, subagentUsd: 0, firstCallWriteUsd: 0, toolDrivers: new Map(),
    claudeCodeUsd: 0, claudeCodeSessions: 0, ourUsdForThose: 0, credentials: {}, switches: { n: 0, tokens: 0, usd: 0, sessions: 0 }, phases: { plan: {}, other: {} } };
  for (const r of reports) {
    if (r.claudeCodeUsd != null) { t.claudeCodeUsd += r.claudeCodeUsd; t.claudeCodeSessions++; t.ourUsdForThose += r.actual.total || 0; }
    if (r.credential) t.credentials[r.credential] = (t.credentials[r.credential] || 0) + 1;
    t.calls += r.calls; add(t.actual, r.actual); t.subagentUsd += r.subagentUsd; t.firstCallWriteUsd += r.firstCallWriteUsd;
    for (const [m, v] of Object.entries(r.byModel)) add(t.byModel[m] ??= {}, v);
    for (const [m, v] of Object.entries(r.repriced)) add(t.repriced[m] ??= {}, v);
    if (r.switches?.n) { t.switches.n += r.switches.n; t.switches.tokens += r.switches.tokens; t.switches.usd += r.switches.usd; t.switches.sessions++; }
    if (r.phases) { add(t.phases.plan, r.phases.plan); add(t.phases.other, r.phases.other); }
    for (const d of r.toolDrivers) { const x = t.toolDrivers.get(d.tool) || { tool: d.tool, results: 0, tokens: 0, usd: 0 }; x.results += d.results; x.tokens += d.tokens; x.usd += d.usd; t.toolDrivers.set(d.tool, x); }
  }
  t.toolDrivers = [...t.toolDrivers.values()].sort((a, b) => b.usd - a.usd);
  return t;
}

const $ = (x) => (x >= 100 ? `$${x.toFixed(0)}` : x >= 1 ? `$${x.toFixed(2)}` : `$${x.toFixed(3)}`);
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');

/** Plain-text report for the terminal. */
export function formatReport(t, { title = 'Claude Code spend' } = {}) {
  const A = t.actual.total || 0;
  if (!t.calls) return `${title}: ${t.sessions} session(s) found, but none recorded a billed API call (sessions that ended in an error, or not signed in).`;
  const lines = [`${title}: ${t.sessions} session(s), ${t.calls} API calls, ${$(A)} at list prices`];
  if (t.claudeCodeSessions) {
    const off = t.ourUsdForThose ? Math.abs(t.claudeCodeUsd - t.ourUsdForThose) / t.ourUsdForThose : 0;
    lines.push(`Claude Code's own total for ${t.claudeCodeSessions === t.sessions ? 'these sessions' : `${t.claudeCodeSessions} of them`}: ${$(t.claudeCodeUsd)}` +
      (off > 0.05 ? ` (differs by ${Math.round(off * 100)}% from this report: Claude Code also counts things transcripts don't show, such as web searches, and this report reprices every call at today's list prices)` : ' (matches)'));
  }
  const creds = Object.keys(t.credentials);
  if (creds.length && creds.every((c) => /oauth|subscription|claude[_.-]?ai/i.test(c))) lines.push('These sessions ran on a Claude subscription: the dollars are what the same usage would cost on the API. On a plan, it is your usage limits that this spends.');
  lines.push('');
  lines.push('Where it went:');
  for (const [k, label] of [['write', 'cache writes (new context: tool results, files, your messages)'], ['read', 'cache reads (context re-read every turn)'], ['output', 'output (Claude writing and thinking)'], ['input', 'uncached input']])
    lines.push(`  ${pct(t.actual[k] || 0, A).padStart(4)}  ${$(t.actual[k] || 0).padStart(8)}  ${label}`);
  if (t.subagentUsd) lines.push(`  of which subagents: ${$(t.subagentUsd)} (${pct(t.subagentUsd, A)})`);
  if (t.firstCallWriteUsd) lines.push(`  fixed start-up prefix (first call of each session): ${$(t.firstCallWriteUsd)} (${pct(t.firstCallWriteUsd, A)})`);
  lines.push('', 'By model:');
  for (const [m, v] of Object.entries(t.byModel).sort((a, b) => b[1].total - a[1].total)) lines.push(`  ${m.padEnd(11)} ${$(v.total).padStart(8)}  ${pct(v.total, A)}`);
  if (t.phases.plan.total) {
    lines.push('', 'Plan mode and the rest (opusplan plans on Opus and builds on Sonnet):');
    lines.push(`  planning   ${$(t.phases.plan.total).padStart(8)}  ${pct(t.phases.plan.total, A)}`);
    lines.push(`  the rest   ${$(t.phases.other.total || 0).padStart(8)}  ${pct(t.phases.other.total || 0, A)}`);
  }
  if (t.switches.n) {
    lines.push('', `Model switches: ${t.switches.n} in ${t.switches.sessions} session(s), e.g. Opus to Sonnet when a plan is approved. Each one writes the conversation so far ` +
      `into the new model's empty cache: ~${Math.round(t.switches.tokens / 1000)}k tokens, ${$(t.switches.usd)} more than staying on one model (${pct(t.switches.usd, A)} of spend). ` +
      'Smaller context at the switch (/compact before approving a long plan, or ctx-holder\'s outlines) makes this cheaper.');
  }
  lines.push('', 'Same tokens at other prices (an upper bound on savings: cheaper models may take more turns):');
  for (const [m, v] of Object.entries(t.repriced)) {
    if (Math.abs(v.total - A) < 0.005 * A) continue; // that is what was used
    lines.push(`  all on ${m.padEnd(7)} ${$(v.total).padStart(8)}  (${pct(v.total, A)} of actual)`);
  }
  if (t.toolDrivers.length) {
    lines.push('', 'Tool results by what they cost (written once, then re-read every later turn):');
    for (const d of t.toolDrivers.slice(0, 6)) lines.push(`  ${d.tool.padEnd(14)} ${$(d.usd).padStart(8)}  ${pct(d.usd, A).padStart(4)}  ${d.results} results, ~${Math.round(d.tokens / 1000)}k tokens`);
  }
  return lines.join('\n');
}
