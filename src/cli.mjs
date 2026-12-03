#!/usr/bin/env node
// ctx-holder command line. Run inside any git repo:
//   node /path/to/ctx-holder/src/cli.mjs context "login fails when the session expires"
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
const positional = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !(all[i - 1] || '').startsWith('--'));

const HELP = `ctx-holder: spend fewer tokens in Claude Code

Context (no AI involved):
  ctx-holder context "<task>" [--budget 4000]   most relevant code for a task, packed into a token budget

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
  ctx-holder doctor        check Node, git and Claude Code
  ctx-holder install       register with Claude Code from this checkout (or use the plugin, see README)
  ctx-holder uninstall     remove the MCP server and hooks this checkout registered

${REPO}  (a star helps others find it)`;

async function main() {
  switch (cmd) {
    case 'context': {
      const task = positional.join(' ');
      if (!task) { console.error('usage: ctx-holder context "<task>" [--budget 4000]'); process.exit(1); }
      const { execFileSync } = await import('node:child_process');
      let root;
      try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
      catch { console.error('Run this inside a git repository.'); process.exit(1); }
      const { FrugalContext } = await import('./frugal/index.mjs');
      const t0 = Date.now();
      const r = new FrugalContext(root).contextFor(task, { budget: Number(flag('--budget', 4000)) });
      process.stdout.write(r.text + '\n');
      process.stderr.write(`\n[ctx-holder] ${r.files.length} files, ~${r.sent} tokens instead of ~${r.baseline} for the whole files (${Math.round(100 * (1 - r.sent / Math.max(r.baseline, 1)))}% fewer), ${Date.now() - t0} ms. Use it inside Claude Code: ${REPO}\n`);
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
      console.log('\nBaseline: the same files read whole. Tokens are estimated as characters / 4.' +
        (process.env.CTX_HOLDER_USD_PER_MTOK ? '' : '\nSet CTX_HOLDER_USD_PER_MTOK (your input price per million tokens) to see dollars.'));
      s.close();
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
    case 'doctor': {
      const { execFileSync } = await import('node:child_process');
      const ok = (m) => console.log(`  ok   ${m}`), bad = (m) => console.log(`  FAIL ${m}`);
      ok(`Node ${process.versions.node}`);
      try { await import('node:sqlite'); ok('built-in SQLite (node:sqlite) available'); } catch { bad('node:sqlite missing: upgrade Node to 22.5+'); }
      try { execFileSync('git', ['--version'], { stdio: 'ignore' }); ok('git on PATH'); } catch { bad('git not found on PATH'); }
      try { const v = execFileSync('claude', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); ok(`Claude Code ${v}`); }
      catch { bad('claude not found on PATH (needed to use ctx-holder inside Claude Code)'); }
      try { execFileSync('git', ['rev-parse', '--show-toplevel'], { stdio: 'ignore' }); ok('current folder is a git repo'); }
      catch { console.log('  note current folder is not a git repo (context_for works inside one)'); }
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
