#!/usr/bin/env -S node --no-warnings
// Manual inspection: node src/cli.mjs <command> [args]   (run from inside a project)
//   stats | recent [n] | recall <query> | add <kind> <importance> <content...> | forget <id> | brief
import { Store, formatMemory } from './store.mjs';

const [cmd, ...args] = process.argv.slice(2);
const s = new Store();
const print = (rows) => console.log(rows.length ? rows.map(formatMemory).join('\n') : '(none)');

switch (cmd) {
  case 'stats': console.log(s.stats()); break;
  case 'recent': print(s.recent(Number(args[0]) || 10)); break;
  case 'recall': print(s.recall({ query: args.join(' '), touch: false })); break;
  case 'brief': print(s.brief()); break;
  case 'add': {
    const [kind, imp, ...rest] = args;
    console.log(s.remember({ kind, importance: Number(imp), content: rest.join(' ') }));
    break;
  }
  case 'forget': console.log(s.forget(Number(args[0])) ? 'deleted' : 'not found'); break;
  default:
    console.log('usage: cli.mjs stats | recent [n] | recall <query> | brief | add <kind> <importance> <content> | forget <id>');
}
s.close();
