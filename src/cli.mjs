#!/usr/bin/env node
// ctx-holder command line. Run inside any git repo:
//   node /path/to/ctx-holder/src/cli.mjs context "login fails when the session expires"
import './sqlite.mjs'; // first: turns on Node's SQLite flag where needed
process.removeAllListeners('warning'); // hide node:sqlite's ExperimentalWarning

const REPO = 'https://github.com/20041540MichaelKelly/ctx-holder';
const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 5)) {
  console.error(`ctx-holder needs Node 22.5 or newer (built-in SQLite); you have ${process.versions.node}.`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const VALUED = new Set(['--budget', '--repos', '--days', '--session', '--verify', '--tiers', '--budget-per-tier', '--limit', '--kind', '--tags', '--importance', '--files']);
const positional = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !VALUED.has(all[i] === a ? all[i - 1] : ''));

const HELP = `ctx-holder: spend fewer tokens in Claude Code

Context (no AI involved):
  ctx-holder context "<task>" [--budget N] [--this-repo | --repos ../a,../b]   most relevant code for a task (stops early unless --budget)

Cost (reads your transcripts locally; costs no tokens):
  ctx-holder cost [--days 7] [--all] [--session <id>] [--json]
                                     where your Claude Code money went, and the same tokens at Sonnet/Haiku prices
  ctx-holder run "<task>" [--verify "<check>"] [--tiers haiku,opus:low,opus:high] [--budget-per-tier 2]
                                     Haiku tries in a scratch copy and your tests decide. If it fails, Opus tries at low
                                     effort, then at high. Finds your test command itself. If the tests already pass, Opus
                                     first writes one that fails until the task is done. Cheapest from a terminal: starting
                                     it from a Claude Code chat also spends that chat's model.
                                     (--plan opus, --plan-first, --no-test-first, --test-model opus:low, --copy .env.test,
                                     --all-tools, --allow-passing-check, --allow-test-edits, --no-adaptive, -- <claude args>)
  ctx-holder profile advised|frugal|off [--dry-run]
                                     advised: Sonnet + Opus advisor · frugal: Haiku + Opus advisor, Haiku subagents

Other repos (context_for also searches repos this session works in; costs no tokens):
  ctx-holder repos                   list them and why each is included

Savings (read locally; showing them costs no tokens):
  ctx-holder savings                 tokens saved by context_for: today, last 7 days, all time
  ctx-holder statusline install      show savings in the Claude Code status bar (keeps any status line you have)
  ctx-holder statusline uninstall    remove it again

Memory (scoped to the current git repo):
  ctx-holder stats | recent [n] | brief
  ctx-holder recall "<query>"
  ctx-holder add <kind> <importance> "<text>"   kinds: decision fact gotcha todo preference summary
  ctx-holder forget <id>

Setup:
  ctx-holder setup [--undo] [--dry-run]
                           code search on Haiku instead of Opus, a status line, and this command in your terminal
  ctx-holder doctor        check Node, git and Claude Code
  ctx-holder tips          how to get the most from ctx-holder
  ctx-holder install       register with Claude Code from this checkout (or use the plugin, see README)
  ctx-holder uninstall     remove the MCP server and hooks this checkout registered

${REPO}  (a star helps others find it)`;

async function main() {
  switch (cmd) {
    case 'context': {
      const task = positional.join(' ');
      if (!task) { console.error('usage: ctx-holder context "<task>" [--budget N]'); process.exit(1); }
      const { execFileSync } = await import('node:child_process');
      let root;
      try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
      catch { console.error('Run this inside a git repository.'); process.exit(1); }
      const { projectContext, reposArg } = await import('./frugal/session.mjs');
      const t0 = Date.now();
      const only = argv.includes('--this-repo') ? [] : flag('--repos', null)?.split(',');
      const r = projectContext(root).contextFor(task, { budget: Number(flag('--budget', 0)) || null, repos: reposArg(root, only) });
      process.stdout.write(r.text + '\n');
      process.stderr.write(`\n[ctx-holder] ${r.files.length} files, ~${r.sent} tokens instead of ~${r.baseline} for the whole files (${Math.round(100 * (1 - r.sent / Math.max(r.baseline, 1)))}% fewer), ${Date.now() - t0} ms. Use it inside Claude Code: ${REPO}\n`);
      return;
    }
    case 'repos': {
      const { execFileSync } = await import('node:child_process');
      const { discoverRepos } = await import('./repos.mjs');
      let root;
      try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
      catch { console.error('Run this inside a git repository.'); process.exit(1); }
      const found = discoverRepos(root, { startDir: process.cwd() });
      console.log(`context_for in ${root} also searches:`);
      if (!found.length) console.log('  (no other repos yet: they are added as Claude Code reads, edits or cd\'s into them, or via --add-dir)');
      const why = { env: 'CTX_HOLDER_REPOS', settings: 'additionalDirectories in Claude Code settings', session: 'used in a recent session' };
      for (const r of found) console.log(`  ${r.root}  (${why[r.source]}${r.source === 'session' ? ', ' + new Date(r.lastSeen).toISOString().slice(0, 16).replace('T', ' ') : ''})`);
      console.log('\nLimits: CTX_HOLDER_MAX_REPOS (6), CTX_HOLDER_REPO_DAYS (14), CTX_HOLDER_MAX_REPO_FILES (30000). Off: CTX_HOLDER_SESSION_REPOS=0.');
      return;
    }
    case 'savings': {
      const { Store } = await import('./store.mjs');
      const { savedPhrase, fmtTok, startOfToday } = await import('./savings.mjs');
      const s = new Store();
      const row = (label, t) => console.log(`  ${label.padEnd(12)} ${t.calls ? `${savedPhrase(t)} · ${t.calls} calls · sent ~${fmtTok(t.used)} instead of ~${fmtTok(t.baseline)}` : 'no context_for calls yet'}`);
      console.log(`ctx-holder savings for ${s.project}`);
      row('today', s.savingsTotal({ since: startOfToday() }));
      row('last 7 days', s.savingsTotal({ since: Date.now() - 7 * 864e5 }));
      row('all time', s.savingsTotal());
      row('all repos', s.savingsTotal({ allProjects: true }));
      try {
        const { listSessions, calibrate, calibrationLine } = await import('./costs.mjs');
        const cal = calibrationLine(calibrate(listSessions({ project: null, sinceMs: Date.now() - 14 * 864e5 }).slice(0, 200)));
        if (cal) console.log('\n' + cal);
      } catch { /* no transcripts */ }
      console.log('\nBaseline: the same files read whole. Tokens are estimated as characters / 4.' +
        (process.env.CTX_HOLDER_USD_PER_MTOK ? '' : '\nSet CTX_HOLDER_USD_PER_MTOK (your input price per million tokens) to see dollars.'));
      s.close();
      return;
    }
    case 'cost': {
      const { listSessions, analyzeSession, combine, formatReport, projectsDir, calibrate, calibrationLine } = await import('./costs.mjs');
      const { PRICES_CHECKED } = await import('./pricing.mjs');
      const { execFileSync } = await import('node:child_process');
      let project = null;
      if (!argv.includes('--all')) { try { project = execFileSync('git', ['rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { project = process.cwd(); } }
      const sid = flag('--session', null);
      const days = Number(flag('--days', 7));
      let files = listSessions({ project, sinceMs: Date.now() - days * 864e5 });
      if (sid) files = listSessions({ project: null }).filter((f) => f.includes(sid));
      if (!files.length) { console.log(`No Claude Code sessions found${project ? ` for ${project}` : ''} in the last ${days} days (looked in ${projectsDir()}). Try --all or --days 30.`); return; }
      const t = combine(files.map((f) => analyzeSession(f)));
      if (argv.includes('--json')) { console.log(JSON.stringify(t, null, 2)); return; }
      console.log(formatReport(t, { title: sid ? `Session ${sid}` : project ? `Last ${days} days in ${project}` : `Last ${days} days, all projects` }));
      const cal = calibrationLine(calibrate(files));
      if (cal) console.log('\n' + cal);
      if (t.calls) console.log('\nList prices, checked ' + PRICES_CHECKED + '. Ways to cut it: ctx-holder setup | ctx-holder run "<task>"');
      return;
    }
    case 'run': {
      const { runCascade, detectCheck, DEFAULT_TIERS } = await import('./cascade.mjs');
      const { Store } = await import('./store.mjs');
      const dd = argv.indexOf('--');
      const extraArgs = dd >= 0 ? argv.slice(dd + 1) : [];
      const own = dd >= 0 ? argv.slice(0, dd) : argv;
      const VALUED = new Set(['--verify', '--tiers', '--budget-per-tier', '--plan', '--test-model', '--copy']);
      const fl = (n, d) => { const i = own.indexOf(n); return i >= 0 ? own[i + 1] : d; };
      const task = own.slice(1).filter((a, i, all) => !a.startsWith('--') && !VALUED.has(all[i - 1])).join(' ');
      if (!task) { console.error('usage: ctx-holder run "<task>" [--verify "<test command>"]'); process.exit(1); }
      let verify = fl('--verify', null);
      if (!verify) {
        const { execFileSync } = await import('node:child_process');
        try { verify = detectCheck(execFileSync('git', ['rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()); }
        catch { console.error('Run this inside a git repository.'); process.exit(1); }
        if (!verify) { console.error('No test command found in this project. Give one: --verify "<command that fails until the task is done>"'); process.exit(1); }
        console.error(`Checking with \`${verify}\` (change it with --verify).`);
      }
      const store = new Store();
      const history = own.includes('--no-adaptive') ? null : store.cascadeHistory();
      const tiers = fl('--tiers', DEFAULT_TIERS);
      const r = runCascade({ task, verify, tiers, budgetPerTier: fl('--budget-per-tier', null),
        extraArgs, dryRun: own.includes('--dry-run'), carry: !own.includes('--no-carry'), history,
        allowPassingCheck: own.includes('--allow-passing-check'), allowTestEdits: own.includes('--allow-test-edits'),
        // No separate plan unless asked for: an Opus attempt at low effort costs about as much as a plan
        // and can finish the job. --plan <model>: after a failure; --plan-first: before anything else.
        plan: own.includes('--no-plan') ? null : fl('--plan', own.includes('--plan-first') ? 'opus' : null),
        planWhen: own.includes('--plan-first') ? 'first' : 'after-failure',
        // Tests already pass: Opus writes a failing one first (--no-test-first: stop instead)
        testModel: own.includes('--no-test-first') ? null : fl('--test-model', 'opus'),
        copy: (fl('--copy', '') || '').split(',').map((x) => x.trim()).filter(Boolean),
        ...(own.includes('--all-tools') ? { lean: false } : {}),
        log: (m) => console.error(m) });
      // An attempt that never started says nothing about the model, so it stays out of the history.
      if (r.attempts?.length) store.recordCascade(r.attempts.filter((a) => a.ran));
      store.close();
      if (r.skipped?.length) console.error(`Skipped ${r.skipped.join(', ')}: in this repo it has failed often enough that starting higher is cheaper on average (--no-adaptive to always start at the bottom).`);
      if (r.dryRun) { console.log(`Would check with \`${verify}\` and try ${r.tiers.map((t) => t.label).join(' → ')} on a snapshot of your working tree${r.deps.length ? `, with ${r.deps.slice(0, 4).join(', ')} copied in` : ''}.`); return; }
      if (r.stopped) { console.log(r.message); process.exitCode = 2; return; }
      const parts = [r.testUsd ? `test $${r.testUsd.toFixed(3)}` : '', r.planUsd ? `plan $${r.planUsd.toFixed(3)}` : '', ...r.attempts.map((a) => `${a.tier} $${a.costUsd.toFixed(3)}`)].filter(Boolean);
      const spent = `$${r.totalUsd.toFixed(3)} (${parts.join(', ')})`;
      if (r.ok) {
        console.log(`Done on ${r.winner} for ${spent}. ` + (r.applied ? `Changed ${r.files.length} file(s) in your working tree; review with git diff.` : `The change would not apply cleanly to your tree. It is saved as ${r.attempts.at(-1).patchFile}: ${r.attempts.at(-1).applyError}`));
        if (r.tests.length && r.applied) console.log(`Read the new test first (${r.tests.join(', ')}): it is what decided the work was done.`);
      } else { console.log(`No tier passed. Spent ${spent}. Your working tree is untouched.`); process.exitCode = 1; }
      return;
    }
    case 'setup': {
      const { setup } = await import('../scripts/setup.mjs');
      setup({ dry: argv.includes('--dry-run'), undo: argv.includes('--undo') });
      return;
    }
    case 'profile': {
      const { setProfile } = await import('../scripts/profile.mjs');
      const name = argv[1];
      if (!name) { console.log('usage: ctx-holder profile advised|frugal|off [--dry-run]'); return; }
      setProfile(name, { dry: argv.includes('--dry-run') });
      return;
    }
    case 'statusline': {
      const { installStatusline, uninstallStatusline } = await import('../scripts/statusline-setup.mjs');
      const sub = argv[1], dry = argv.includes('--dry-run');
      if (sub === 'install') installStatusline({ dry });
      else if (sub === 'uninstall') uninstallStatusline({ dry });
      else console.log('usage: ctx-holder statusline install | uninstall [--dry-run]');
      return;
    }
    case 'install': await import('../scripts/install.mjs'); return;
    case 'uninstall': await import('../scripts/uninstall.mjs'); return;
    case 'tips': {
      const { TIPS, usage } = await import('./tips.mjs');
      const { Store } = await import('./store.mjs');
      const st = new Store(); const u = usage(st); st.close();
      console.log('Getting the most from ctx-holder (✓ = already in use here):');
      for (const t of TIPS) console.log(`  ${t.unused && !t.unused(u) ? '✓' : '•'} ${t.text}`);
      return;
    }
    case 'doctor': {
      // Is ctx-holder installed, running and doing anything? Each check prints ok / FAIL (with the fix) / note.
      const { execFileSync, spawn } = await import('node:child_process');
      const { readFileSync: rf, existsSync: ex } = await import('node:fs');
      const { homedir } = await import('node:os');
      const { join: pj } = await import('node:path');
      const { nodeTooOld, sqliteFlagNeeded } = await import('./sqlite.mjs');
      const { fmtTok } = await import('./savings.mjs');
      const version = JSON.parse(rf(new URL('../package.json', import.meta.url), 'utf8')).version;
      let fails = 0;
      const ok = (m) => console.log(`  ok   ${m}`), note = (m) => console.log(`  note ${m}`);
      const bad = (m, fix) => { fails++; console.log(`  FAIL ${m}` + (fix ? `\n       fix: ${fix}` : '')); };
      console.log(`ctx-holder ${version} health check`);
      const nv = process.versions.node;
      if (nodeTooOld()) bad(`Node ${nv} is too old (needs 22.5+)`, 'install Node 22.13 or newer, then restart Claude Code');
      else {
        try {
          const { DatabaseSync } = await import('node:sqlite');
          const d = new DatabaseSync(':memory:'); d.exec('CREATE VIRTUAL TABLE t USING fts5(x)'); d.close();
          ok(`Node ${nv}, built-in SQLite with full-text search` + (sqliteFlagNeeded() ? ' (its flag is turned on automatically on this Node)' : ''));
        } catch (e) { bad(`Node ${nv}: SQLite not usable (${e.message})`, 'install Node 22.13 or newer'); }
      }
      try { execFileSync('git', ['--version'], { stdio: 'ignore' }); ok('git on PATH'); } catch { bad('git not found on PATH', 'install git'); }
      let plugin = null, cc = null;
      try { cc = execFileSync('claude', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); ok(`Claude Code ${cc}`); }
      catch { bad('claude not found on PATH', 'install Claude Code: https://code.claude.com'); }
      if (cc) {
        try { plugin = JSON.parse(execFileSync('claude', ['plugin', 'list', '--json'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 }).toString()).find((p) => /^ctx-holder@/.test(p.id)) || null; } catch { /* older Claude Code */ }
      }
      const settingsFile = pj(process.env.CLAUDE_CONFIG_DIR || pj(homedir(), '.claude'), 'settings.json');
      const manual = ex(settingsFile) && /ctx-holder[^"]*hooks[\\/](read-guard|session-start)\.mjs/.test(rf(settingsFile, 'utf8'));
      if (plugin) {
        if (plugin.enabled) ok(`plugin ${plugin.id} ${plugin.version} is enabled` + (plugin.version !== version ? ` (this copy is ${version})` : ''));
        else bad(`plugin ${plugin.id} is installed but disabled`, `in Claude Code run: /plugin enable ${plugin.id}, then restart it`);
      }
      if (manual) ok(`manual install found in ${settingsFile}`);
      if (!plugin && !manual) bad('not installed in Claude Code', 'in Claude Code run: /plugin install ctx-holder --marketplace 20041540MichaelKelly/ctx-holder, then restart it');
      if (plugin && manual) bad('installed twice (plugin and manual), so every hook runs twice', 'remove the manual one: node scripts/uninstall.mjs in your ctx-holder clone');
      // The MCP server answers the handshake and lists its tools
      const tools = await new Promise((res) => {
        const p = spawn(process.execPath, ['--no-warnings', new URL('./server.mjs', import.meta.url).pathname], { stdio: ['pipe', 'pipe', 'pipe'] });
        let buf = '', err = '';
        const done = (v) => { clearTimeout(t); try { p.kill(); } catch {} res(v); };
        const t = setTimeout(() => done({ error: 'no answer within 20s' }), 20000);
        p.stderr.on('data', (c) => (err += c));
        p.on('exit', () => done({ error: err.trim().split('\n').pop() || 'exited' }));
        p.stdout.on('data', (c) => {
          buf += c;
          for (const line of buf.split('\n')) { try { const m = JSON.parse(line); if (m.id === 2) done({ tools: m.result?.tools?.length || 0 }); } catch { /* partial */ } }
        });
        const send = (m) => p.stdin.write(JSON.stringify(m) + '\n');
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'doctor', version: '1' } } });
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      });
      if (tools.tools) ok(`MCP server starts and offers ${tools.tools} tools (context_for among them)`);
      else bad(`MCP server failed: ${tools.error}`, 'run Claude Code with --debug and look for ctx-holder');
      // This repo
      let root = null;
      try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { note('this folder is not a git repo: context_for and the outlines work inside one'); }
      if (root) {
        try {
          const { projectContext } = await import('./frugal/session.mjs');
          const t0 = Date.now(); const idx = projectContext(root).index();
          ok(`this repo indexes fine: ${idx.blobs.size} files (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
        } catch (e) { bad(`indexing this repo failed: ${e.message}`); }
      }
      // What it has done lately
      try {
        const { Store } = await import('./store.mjs');
        const st = new Store();
        const since = Date.now() - 7 * 864e5;
        const kinds = st.db.prepare('SELECT kind, COUNT(*) AS n, COALESCE(SUM(baseline - used), 0) AS saved FROM savings WHERE ts >= ? GROUP BY kind').all(since);
        const label = { context: ['context_for answer', 'context_for answers'], skeleton: ['big file outlined', 'big files outlined'], reread: ['unchanged re-read skipped', 'unchanged re-reads skipped'],
          output: ['long command output shortened', 'long command outputs shortened'], 'rerun-output': ['repeated command output skipped', 'repeated command outputs skipped'], auto: ['automatic context added', 'automatic contexts added'] };
        if (kinds.length) {
          const total = kinds.reduce((a, k) => a + Number(k.saved), 0);
          ok(`last 7 days, all projects: ${kinds.map((k) => `${k.n} ${(label[k.kind] || [k.kind, k.kind])[k.n === 1 ? 0 : 1]}`).join(', ')}; ~${fmtTok(total)} tokens saved`);
        } else note('no reads or command output shortened in the last 7 days (it acts on files over ~3,000 tokens, unchanged re-reads and long output)');
        const given = st.counted('pointers-given'), opened = st.counted('pointers-opened');
        if (given) ok(`last 7 days: pointed Claude at likely files for ${given} request${given > 1 ? 's' : ''}; it opened one of them in ${opened} (${Math.round(100 * opened / given)}%)`);
        else note('no pointers given yet: they appear when a request names no file');
        const { exploreNeedsSetup } = await import('../scripts/setup.mjs');
        if (exploreNeedsSetup(root || process.cwd())) note('code search still runs on Claude Code\'s default agent (Opus): /ctx-holder:setup moves it to Haiku');
        else ok('code search has its own agent file, so it no longer defaults to Opus');
        st.close();
      } catch (e) { bad(`memory database: ${e.message}`); }
      console.log(fails ? `\n${fails} problem${fails > 1 ? 's' : ''} found.` : '\nctx-holder is installed and working.');
      if (fails && !argv.includes('--exit-zero')) process.exitCode = 1; // the slash command needs 0, or Claude Code drops the output
      return;
    }
    case 'stats': case 'recent': case 'recall': case 'brief': case 'add': case 'forget': {
      const { Store, formatMemory } = await import('./store.mjs');
      const s = new Store();
      const print = (rows) => console.log(rows.length ? rows.map(formatMemory).join('\n') : '(none)');
      const a = argv.slice(1);
      if (cmd === 'stats') console.log(s.stats());
      if (cmd === 'recent') print(s.recent(Number(a[0]) || 10));
      if (cmd === 'recall') print(s.recall({ query: a.join(' '), touch: false }));
      if (cmd === 'brief') print(s.brief());
      if (cmd === 'add') { const [kind, imp, ...rest] = a; console.log(s.remember({ kind, importance: Number(imp), content: rest.join(' ') })); }
      if (cmd === 'forget') console.log(s.forget(Number(a[0])) ? 'deleted' : 'not found');
      s.close();
      return;
    }
    default:
      console.log(HELP);
  }
}

main().catch((e) => { console.error(`ctx-holder: ${e.message}`); process.exit(1); });
