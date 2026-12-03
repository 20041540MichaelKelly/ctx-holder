#!/usr/bin/env node
// ctx-holder command line. Try it in any git repo, no install needed:
//   npx -y github:20041540MichaelKelly/ctx-holder context "login fails when the session expires"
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
      process.stderr.write(`\n[ctx-holder] ${r.files.length} files, ~${r.tokens} tokens, ${Date.now() - t0} ms. Use it inside Claude Code: ${REPO}\n`);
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
