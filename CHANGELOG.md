# Changelog

## 0.16.0 (2026-12-23)

A review of where ctx-holder can still save money found the biggest gains in `run` itself, not in trimming what Claude reads.

**Changed**

- **`run` now tries Haiku, then Opus at low effort, then Opus at high effort.** Before, it was Haiku, an Opus plan, Sonnet, then Opus. In Anthropic's published tests, Opus 5.5 at low effort with only the failures repeated at high solved more tasks than the default effort, for less. `--tiers haiku,sonnet,opus --plan opus` brings the old order back.
- **Attempts start with about half the prompt**: 26,000 characters instead of 53,000 for Haiku. They get the tools a coding task needs, without subagents, skills and workflows. MCP servers still work. `--all-tools` turns this off.
- **Attempts use the five-minute prompt cache**, which costs less to write than the one-hour cache a subscription uses by default. Your own `CLAUDE_CODE_PROMPT_CACHE_TTL` still wins.
- **The docs and tips point to the terminal** for `run`: starting it from a chat also spends that chat's model.

**New**

- **Effort levels in `--tiers`, `--test-model` and `--plan`**, such as `opus:low`.
- A tip about `/effort low`.
- `bench/startup.mjs` measures the size of the first prompt, free, with the real CLI.

**Fixed**

- **An attempt where Claude Code could not start** (not signed in, unknown option) is reported as that instead of "made no changes", and no longer counts against the model in later runs.
- **The paid A/B benchmark could not read what `run` prints** since 0.15, so its `cascade` arms would have been counted as errors.

## 0.15.0 (2026-12-22)

ctx-holder did very little in ordinary projects. In three small repos only 0 to 2 files were big enough for the outline to act on, and the features that save real money needed a terminal command the plugin never installed. This release fixes that.

**New**

- **Your request comes with the likely files.** When a request names no file, the prompt hook adds up to five, with matching functions, line numbers and tests (~100 tokens, no AI). On 900 commits the list held a needed file 90% of the time (78% with code names stripped from the wording). `/ctx-holder:status` reports how often Claude opened one. `CTX_HOLDER_POINTERS=0` turns it off. `bench/pointers.mjs`, paper section 5.16.
- **`/ctx-holder:setup`** moves Claude Code's code search agent from Opus to Haiku, adds the status line and a `ctx-holder` terminal command. `ctx-holder setup --undo` removes them.
- **`/ctx-holder:run <task>`** and **`/ctx-holder:cost`** work inside Claude Code.
- **`run` finds your test command**, and when your tests already pass, Opus writes a failing test first. Before, a new feature could not be run at all without writing one yourself.

- **`AGENTS.md` and `docs/ARCHITECTURE.md`** for coding agents and contributors: commands, rules, data flows, decisions and why. `test/docs.mjs` fails when they no longer match the code.

**Fixed**

- **`run` rejected correct work in any project with installed dependencies.** The scratch copy had no `node_modules` (or virtualenv), so the check failed whatever the model did, and all three models were paid for. Dependencies are now copied in, copy-on-write where the file system has it.
- **Models in `run` could not run your tests.** They may now run the check, and only the check.
- **Sonnet 5.6 was priced as Sonnet 5** ($3/$15 instead of $2/$10).
- A change that passes but will not apply to your tree is now saved instead of lost, and a check that cannot start costs nothing.

**Changed**

- **Opus plans only after a cheaper model has failed** (`--plan-first` for the old order). 27 of the 31 tasks in the billed data needed no plan.
- **The next model sees the failed change and its real failures**, wherever they were in the output, not the last 40 lines.
- Files are outlined from 3,000 tokens instead of 6,000. All reads together on the benchmark: 62% of their tokens instead of 68%. The cost check still sends the whole file when an outline would not pay.
- The session start shows one line and one tip instead of five lines.

## 0.14.0 (2026-12-15)

- **Tips at the start of every session.** Below the "is on" line, three tips for getting the most from ctx-holder, shown to you only and costing no tokens. Tips for features you haven't used in this project come first, and the rest rotate. `/ctx-holder:tips` lists them all, with the ones you already use ticked. `CTX_HOLDER_TIPS=0` hides them.
- **Long command output is shortened** (new Bash hook). From 2,000 estimated tokens up to 30,000 characters, the size Claude Code shows whole, logs, searches and listings are shortened and the full text is kept in a file. On 39 real outputs this kept 44% of the tokens, and every failing test, summary line, matching file and directory survived. Over 30,000 characters Claude Code already shows only a 2KB preview of the start. ctx-holder fills it with the summary and failures, visible in 8 of 8 failing runs against 0 of 8 before. The same command with the same output twice in a session isn't resent. `CTX_HOLDER_OUTPUT_GUARD=0` turns it off, and `CTX_HOLDER_OUTPUT_TOKENS` sets the threshold.
- `/ctx-holder:status` counts shortened and repeated command output.
- Paper section 5.15, `bench/outputs.mjs`, new unit tests, and an end-to-end test of both output bands through the real Claude Code CLI.

## 0.13.0 (2026-12-12)

- **Planning map on by default.** In plan mode, a new task's first prompt gets a signatures-only map of the likely files (about 1,200 tokens). Outside plan mode nothing changes. `CTX_HOLDER_AUTO_CONTEXT=0` turns it off; `1` also adds code packs to every new task, as before.
- **`ctx-holder run` plans with Opus by default.** One read-only Opus plan, capped at $1 (or `--budget-per-tier`), then Haiku, Sonnet and Opus carry it out against your check. Skipped with `--no-plan`, or when the first tier is already Opus.
- The A/B harness's `cascade` arm now passes `--no-plan`, so it still measures the cascade without a plan against `plan-cascade`.
- The A/B harness indexes the repo before runs that have the plugin, as for a repo you've opened before. Headless runs send the first prompt before start-up indexing finishes, so the planning map never appeared.

## 0.12.0 (2026-12-12)

For `opusplan` (Opus in plan mode, Sonnet once the plan is approved):

- **Read guard counts the switch.** Approving a plan moves the conversation to Sonnet, whose cache starts empty, so everything in context is written again. When you read a big file while planning on Opus, the guard's cost model now includes that rewrite, so it outlines more readily.
- **Planning hint.** The first planning prompt of a session gets a one-line pointer to `context_for` (`CTX_HOLDER_PLAN_HINT=0` off).
- **Planning map, opt-in.** `CTX_HOLDER_AUTO_CONTEXT=plan` adds a signatures-only map of the likely files in plan mode: ~1,200 tokens, 8 files, 59% of the files the change needed on the benchmark.
- **Approved plans saved** as project memories (new memory kind `plan`, newest five kept). New sessions get a one-line pointer to the latest; `recall` returns it. `CTX_HOLDER_SAVE_PLANS=0` off.
- **`ctx-holder cost`** splits spend into planning and the rest, counts model switches and their cache-rewrite cost, and adds an all-Opus comparison (single-model what-ifs count the rewrite as cache reads).
- **Status line** warns from 160k tokens when Opus is answering in what looks like an opusplan session (users report plan mode moving to Sonnet past 200k).
- **`run --plan opus`**: one read-only Opus plan, then the cascade (Haiku, Sonnet, Opus) carries it out against your check; plan cost included in the total.
- **A/B harness:** `opusplan`, `opusplan-ctx` (plan run, then a resumed build run) and `plan-cascade` arms, all checked against the stand-in API. Plugin tool names are now only allowed in arms that have the plugin: in plan mode Claude Code shows the allow rules to the model, which leaked the name into other arms' prompts.

## 0.11.1 (2026-12-08)

Fixes for "it doesn't look like it's working":

- **Node 22.5 to 22.12 now work.** Those versions only expose Node's built-in SQLite behind `--experimental-sqlite`, so on them every hook and the MCP server failed without telling you. ctx-holder now restarts itself with that flag on those versions. Older Node gets a clear message instead of a crash.
- **You can see it's on.** Each new session shows one line (to you only, no tokens): the version, and what it saved in this project over the last 7 days.
- **`/ctx-holder:status`**: a health check from inside Claude Code. It checks Node and SQLite, the plugin, the MCP server handshake and the index, flags a double install, and lists recent activity. Plugin installs have no terminal command, so the old `ctx-holder doctor` was out of reach for them.
- **`/ctx-holder:statusline`** turns on the status-bar savings line without finding the plugin's folder.
- README: an "Is it working?" section, since ctx-holder is quiet by design (it acts on big files, unchanged re-reads and `context_for` calls).
- End-to-end test now checks the "is on" line and `/ctx-holder:status` through the real Claude Code CLI.

## 0.11.0 (2026-12-08)

- **Cost-aware read guard.** Before outlining a big file, the guard reads the conversation's current size and model from the transcript and applies the paper's cost model: late in a long session on an expensive model, where a follow-up read would cost more than the outline saves, it sends the full file. `CTX_HOLDER_GUARD_COST_AWARE=0` turns the check off.
- **Real token counts.** `ctx-holder cost` and `ctx-holder savings` measure characters per real token from your own transcripts (each call's usage against the exact tool results) and say how far the 4-characters estimate is off. On PointFive's billed runs, newer models used about 2 characters per token in tool output (paper 5.10).
- **Automatic first-prompt context, opt-in** (`CTX_HOLDER_AUTO_CONTEXT=1`): packed code for a new task without a `context_for` call, once per task. Off by default: on the benchmark only 30% of those tokens came from the files the change needed, and no gate fixed that (paper 5.11).
- **Benchmark honesty:** with code names removed from the commit messages, Recall@5 falls from 85% to 70% (paper 5.12). Pseudo-relevance feedback still hurts there; function-level ranking lowered evidence recall (paper 5.13). Neither ships.
- **Paid A/B harness:** new arms `auto`, `opus-check` and `cascade` (the model cascade against Opus, both told which test must pass), and `--prompt issue` to prompt with the linked GitHub issue. All arms checked against the stand-in API, including a do-nothing control for the cascade.
- `bench/agent/`: an A/B harness for real, paid Claude Code runs with and without ctx-holder, on 144 verified bug-fix tasks from five Python projects (new tests fail before the fix and pass after; all 144 score as solved when the known fix is applied through Claude Code). Fresh clone and empty config per run, hidden tests, spend caps, resumable, paired report with confidence intervals. The analysis is fixed in advance in the paper (section 8). Not yet run: it needs an API key.

## 0.10.0 (2026-12-07)

- `context_for` stops when more code would add little, instead of always filling 4,000 tokens: a stopping rule from ranked-list truncation research, with 8,000 tokens as the ceiling. On the 900-commit benchmark, with the setting chosen on held-out repos, it kept the same coverage of edited code (59.5% vs 59.9%, within noise) with 9% fewer tokens on average. `token_budget` (or `--budget`, or `CTX_HOLDER_BUDGET`) still gives a fixed size.
- Tested and not shipped: pseudo-relevance feedback (RM3-style query expansion) lowered Recall@5 by 2.4 points in all six repos; a score-spread difficulty predictor (NQC) did not predict which tasks were hard. Both are reported in the paper.
- New benchmark `bench/adaptive.mjs` / `bench/adaptive-report.mjs`; paper sections 3.11 and 5.9.
- End-to-end test: the stand-in model now waits like a real one before a step that depends on Claude Code's transcript, and `context_for` is called once without a budget.

## 0.9.0 (2026-12-07)

- `context_for` searches every repo the CLI works in, not just this one: repos Claude reads, edits, searches or `cd`s into (from Claude Code's own transcripts, so no per-tool-call hook), `--add-dir` / `/add-dir` folders, `permissions.additionalDirectories` and `CTX_HOLDER_REPOS`. Optional `repos` argument; `ctx-holder repos` lists them.
- One shared index across repos (shared term weights, per-repo history and import graph), with a federated-search gate: another repo joins a query only if its three best files outscore this repo's.
- Benchmark (`bench/crossrepo.mjs`): with one other repo, tasks in this repo lose 1.3 points of Recall@5 and tasks in the other repo go from 0% to 74%; worst case with five unrelated repos is reported too. An ungated first version lost 8.7 points and is documented as such.
- Paper section 3.10 and 5.8, citing CORI, ReDDE and results-merging work.

## 0.8.0 (2026-12-07)

- Fixed: the read guard never reached the model. Claude Code only accepts a replacement in the tool's own output shape and silently kept the full file, while the savings line claimed the saving. The outline now uses Read's own shape, and each hidden body names its real line range.
- Fixed: the session-start hook could fail with "database is locked" when the MCP server opened the store at the same moment.
- New end-to-end test (`npm run test:e2e`): the real Claude Code CLI with the plugin, against a local stand-in API that records what reaches the model. Checks the outline, an Edit after it, the re-read note, `context_for` and the session-start line.
- `ctx-holder cost` shows Claude Code's own recorded total next to its estimate, says when usage ran on a subscription, and no longer prints an empty table when there are no billed calls.
- Read-guard benchmark re-run in the shipped format: affected reads cost 51.4% of full with follow-ups (was 51.7%).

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
