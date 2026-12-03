# Changelog

## 0.4.0 (2026-12-03)

- Savings display that costs no tokens: a PostToolUse hook shows each `context_for` call's saving in the chat (`systemMessage`), an optional status line shows session and daily totals, and `ctx-holder savings` prints them in the terminal.
- `ctx-holder statusline install | uninstall` sets the status line and keeps an existing one.
- Optional dollar figures with `CTX_HOLDER_USD_PER_MTOK`.

## 0.3.0 (2026-12-03)

- Installable as a Claude Code plugin (`/plugin install ctx-holder --marketplace 20041540MichaelKelly/ctx-holder`).
- `ctx-holder` command line: `context`, memory commands, `doctor`, `install`, `uninstall`.
- `scripts/uninstall.mjs` for manual installs.
- The research paper and figures are in `docs/`.
- MIT license.

## 0.2.0 (2026-12-01)

- Frugal Context: `context_for` packs the most relevant code into a token budget with no AI (BM25F, similar past commits, import-graph PageRank, skeletons, knapsack, gzip pruning, context ledger).
- Commit-history benchmark over six repositories (`bench/`).

## 0.1.0 (2026-12-01)

- Project memory MCP server (recall, remember, file summaries) and four Claude Code hooks.
