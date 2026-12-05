# Changelog

## 0.7.0 (2026-12-05)

- Cascade guards: the check must fail before any model runs; an attempt that changes nothing, or edits an existing test, fails.
- Adaptive start tier from this repo's past cascades, deliberately reluctant (an eager version cost 4% more on replay).
- Tool definitions cut from ~911 to ~497 tokens; `recent` and `memory_stats` folded into `recall` (old names still answer).
- Benchmark: judge-noise sensitivity, adaptive-start replay, and the start-up prefix cost per session.

## 0.6.0 (2026-12-05)

- `ctx-holder cost`: where your Claude Code money went, from local transcripts (cache writes, reads, output, input, subagents, start-up prefix, tools ranked by real cost), and the same tokens repriced at Sonnet and Haiku.
- `ctx-holder run "<task>" --verify "<check>"`: cheapest model first in a scratch worktree, escalating to the next model only when your check fails; tiers can name an Opus advisor and a dollar cap.
- `ctx-holder profile advised|frugal|off`: Sonnet or Haiku does the work and consults Opus through Claude Code's advisor; restores your own settings.
- `bench/billed.mjs`: cascade evaluation on provider-billed runs released by PointFive. Haiku → Sonnet → Opus solved all 31 tasks Opus solved, for 41% of Opus's bill.
- Paper section 7: routing, the advisor tool, and the billed evaluation.

## 0.5.0 (2026-12-05)

- Read guard: the first full read of a large source file returns a skeleton with real line numbers and the bodies that match your request; an unchanged re-read returns a one-line note. Benchmark: `npm run bench:readguard`.
- No setup beyond installing: Claude is told about `context_for` in one sentence at session start (no `CLAUDE.md` edit), and the first session prints the one command for the status line.
- Much faster on big repos: index cached on disk, incremental git history, background indexing at server start, memoised identifier splitting, BM25 postings lists, sparse PageRank. VS Code: 34 s per call before, about 5 s from a fresh process and 1 s in a running server.
- Outlines and search for Java, Kotlin, C#, Rust, Swift, PHP, Scala and C/C++ (no import graph, not benchmarked).
- Fixed: a one-line definition no longer takes the next definition's body.
- Clear message when Node is older than 22.5.
- Benchmark pinned to fixed revisions (`bench/revs.json`); published results reproduce.
- Paper: read guard method and results, related work on agent context management, and a billed-cost model.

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
