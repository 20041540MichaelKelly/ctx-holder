# ctx-holder: notes for coding agents

A Claude Code plugin that cuts token spend: hooks, an MCP server and a CLI. Plain Node (22.5+, ES modules), no build step, **no dependencies, and no AI in anything that picks or shortens context**.

This file loads in every session, so keep it short. Details, data flows and the reasons behind decisions are in `docs/ARCHITECTURE.md`: read the section you need, not the whole file.

## Commands

| Command | Use |
| --- | --- |
| `npm test` | All unit tests, about 30 s. Run before you say something works |
| `node --no-warnings test/<name>.mjs` | One suite: `smoke` `frugal` `readguard` `cost` `cascade` `pointers` `repos` `outputguard` `bench-agent` `docs` |
| `npm run test:e2e` | The real `claude` CLI against a fake API, about 15 s, free. Needed after touching `hooks/`, `commands/`, `src/server.mjs` or the cascade |
| `claude plugin validate .` | After touching `.claude-plugin/`, `hooks/hooks.json` or `commands/` |
| `claude --plugin-dir .` | Try your changes in a live session (uses real tokens) |
| `node --no-warnings src/cli.mjs doctor` | What is installed, indexed and working here |

## Where things are

| Path | What |
| --- | --- |
| `hooks/` | Thin entry points Claude Code calls. Logic belongs in `src/` |
| `src/server.mjs` | MCP server: `context_for`, `recall`, `remember` and others |
| `src/cli.mjs` | The `ctx-holder` command |
| `src/frugal/` | Indexing, ranking and packing code |
| `src/pointers.mjs` `src/readguard.mjs` `src/outputguard.mjs` | Likely files for a prompt; outlines of big files; shortened command output |
| `src/cascade.mjs` | `run`: Haiku first, your tests decide, then Opus at low and at high effort |
| `src/costs.mjs` `src/pricing.mjs` | Cost report from local transcripts; model prices |
| `src/store.mjs` | SQLite: memories, savings, per-session state |
| `bench/` | Benchmarks. `bench/results/` is the source of every number in the docs |

## Rules that are easy to break

1. **A hook must never break or block a session.** Wrap it in `safeMain`, exit 0 on failure, and print nothing when there is nothing to say.
2. **Import `src/sqlite.mjs` first** in any entry point that opens the store, or Node 22.5 to 22.12 fails silently.
3. **Never print to stdout in `src/server.mjs`** except protocol messages. Log to stderr.
4. **`systemMessage` is seen by the user, `additionalContext` by the model.** The second costs tokens on every later call, so keep it tiny.
5. **Tests never make paid calls.** Use a stand-in `claude` (`CTX_HOLDER_CLAUDE_BIN`) or `test/e2e/mock-anthropic.mjs`, and a temporary `HOME` and `CTX_HOLDER_DB`.
6. **Never hand-edit a number** in `README.md` or `docs/PAPER.md`. Regenerate `bench/results/` and copy from there. Say so when something is an estimate or unmeasured.
7. **Fewer tokens is not the goal; a lower bill per finished task is.** An extra model call can cost more than the tokens it saves.
8. **The version is in three files:** `package.json`, `.claude-plugin/plugin.json` and `src/server.mjs`.

## Before you finish

- Add a test for any behaviour change and an entry in `CHANGELOG.md`.
- Added or renamed a module or a `CTX_HOLDER_*` setting? Update `docs/ARCHITECTURE.md` (`test/docs.mjs` checks).
- Don't push, tag or publish unless the owner asks. No `Co-Authored-By` lines in commits.
