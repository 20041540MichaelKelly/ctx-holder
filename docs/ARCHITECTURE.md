# Architecture

For anyone, human or agent, changing ctx-holder. Start with [`AGENTS.md`](../AGENTS.md) for commands and rules. The research behind the ranking and packing is in [`PAPER.md`](PAPER.md).

Contents: [Big picture](#big-picture) · [What happens when](#what-happens-when) · [Modules](#modules) · [Ranking and packing](#ranking-and-packing) · [The cascade](#the-cascade-run) · [Stored data](#stored-data) · [Claude Code facts](#claude-code-facts-this-code-relies-on) · [Decisions](#decisions-and-why) · [Recipes](#recipes) · [Internal settings](#internal-settings) · [Known gaps](#known-gaps)

## Big picture

```text
Claude Code ──hooks──▶ hooks/*.mjs ──▶ src/pointers, readguard, outputguard, plans
     │                                         │
     ├──MCP (stdio)──▶ src/server.mjs ──▶ src/frugal (index, rank, pack)
     │                                         │
     └──/ctx-holder:*──▶ src/cli.mjs ──▶ cascade, costs, setup ──▶ src/store (SQLite)
```

Each hook is a new short-lived Node process. The MCP server lives for the session. They share nothing in memory: everything passes through the SQLite file and the index cache on disk.

## What happens when

| Moment | Hook | What it does |
| --- | --- | --- |
| Session starts, `/clear`, compaction | `session-start.mjs` | Gives Claude a short brief: one line on `context_for`, the top memories and the latest plan. Shows the user one line and one tip on a fresh start. After `/clear` or compaction, forgets which files were already read |
| The user sends a prompt | `user-prompt-submit.mjs` | Saves the prompt so the read guard knows the task. Adds matching memories. In plan mode, adds a map of signatures. Otherwise, if the request names no file, adds pointers |
| Claude reads a file | `read-guard.mjs` | Unchanged re-read: a one-line note. First read of a file of 3,000+ tokens: an outline, if that lowers the bill. Partial reads are never touched |
| Claude runs a command | `output-guard.mjs` | Shortens long output and keeps the full text in a file. Same command with the same output: a short note |
| Claude calls `context_for` | `savings.mjs` | Tells the user what the call saved |
| A plan is approved | `plan.mjs` | Saves it as a memory. Keeps the newest five |
| Compaction, session end | `harvest.mjs` | Off by default. With `CTX_HOLDER_HARVEST=1`, a background `claude -p` extracts decisions |

## Modules

**`src/`**

| File | Role |
| --- | --- |
| `cli.mjs` | Command line. One `case` per command in a single switch |
| `server.mjs` | MCP server, newline-delimited JSON-RPC on stdio. Tool descriptions stay short because they can sit in every request |
| `store.mjs` | SQLite access: memories with full-text search, savings, read state, cascade history, `kv` |
| `sqlite.mjs` | Turns on Node's SQLite flag where needed by re-running the process |
| `pointers.mjs` | Decides whether a prompt is a code task that names no file, and lists likely files, functions and tests |
| `readguard.mjs` | Outlines and re-read notes. `outlinePays` is the cost model |
| `outputguard.mjs` | Classifies a command (`log`, `list`, `search`, `content`, `limited`, `other`) and shortens its output. `digest` finds failures |
| `cascade.mjs` | `run`: scratch copy, tiers, checks, handoff |
| `costs.mjs` | Reads Claude Code transcripts and builds the cost report |
| `pricing.mjs` | Price table and model id matching |
| `plans.mjs` | Turns an approved plan into a memory |
| `repos.mjs` | Finds the other repos a session works in, from transcripts and settings |
| `savings.mjs` | Formatting for savings lines |
| `tips.mjs` | Session-start tips and which are already used |

**`src/frugal/`**

| File | Role |
| --- | --- |
| `index.mjs` | `FrugalContext`: live index, disk cache, `contextFor`, the ledger of what was already sent |
| `session.mjs` | `projectContext`: a `FrugalContext` for this project plus the session's other repos |
| `pipeline.mjs` | `RepoIndex`: the ranking signals and how they are combined |
| `tokenize.mjs` | Splits identifiers into words, stems them, estimates tokens |
| `bm25.mjs` | BM25F text search |
| `history.mjs` | Git history signals: similar commits, files that change together, recency |
| `graph.mjs` | Import graph and personalised PageRank |
| `parse.mjs` | Definitions, bodies and imports by regular expression |
| `pack.mjs` | Skeletons, body selection, line pruning, budget packing |
| `multi.mjs` | One index over several repos |

**`scripts/`**

| File | Role |
| --- | --- |
| `setup.mjs` | `/ctx-holder:setup`: Explore agent on Haiku, status line, terminal command. `--undo` removes only what it added |
| `profile.mjs` | `profile advised`, `frugal`, `off`: model settings, with a backup |
| `statusline.mjs` | The status line. Self-contained, because a copy runs from `~/.ctx-holder` |
| `statusline-setup.mjs` | Installs and removes it |
| `install.mjs`, `uninstall.mjs` | The older install without the plugin |

**`hooks/_common.mjs`** has `readHookInput`, `openStore` and `safeMain`. **`commands/*.md`** are the `/ctx-holder:*` commands: prompts that call the CLI through `${CLAUDE_PLUGIN_ROOT}`.

## Ranking and packing

1. **Terms.** `codeTerms` splits `refreshSession` into `refresh` and `session`, stems, and drops common words.
2. **First ranking.** BM25F over path, definition names and text, plus files changed by similar commits, plus recency.
3. **Second ranking.** The best files seed two more signals: files that usually change with them, and PageRank over imports.
4. **Fusion.** A weighted sum with `TUNED_WEIGHTS`, tuned by leaving one benchmark repo out at a time. History signals stay off until a repo has `MIN_HISTORY` commits.
5. **Packing.** Each file becomes a skeleton. Bodies are chosen by value per token until the budget runs out or more code would add little.
6. **Ledger.** Anything already sent in the session becomes a one-line reference.

`context_for` uses all six steps. Pointers use steps 1 to 4 and send names only. The read guard uses the body matching from step 5 on one file.

## The cascade (`run`)

1. Snapshot the working tree as a commit, through a temporary git index. The user's index is never touched.
2. Make one scratch worktree in the temp folder and copy in the git-ignored dependency folders (`node_modules`, virtualenvs and so on).
3. Run the check. If it cannot start or times out, stop: nothing is spent.
4. If the check already passes, a strong model writes a failing test. The run stops unless it changed only test files and the check now fails. That test then becomes part of the starting point.
5. For each tier (`haiku`, `opus:low`, `opus:high`): reset the scratch copy, run `claude -p`, stage the change, run the check.
6. An attempt fails if it changed nothing, edited or deleted an existing test, or the check fails.
7. The next tier gets a handoff about the failed attempt. With `--plan <model>`, one read-only plan is written after the first failure too.
8. The first passing change is applied to the working tree as a patch. If it won't apply, the patch file is kept.

Points to preserve when editing it:

- **Take the patch from the staged tree, made before the check runs.** Files that the check writes must not reach the user's tree.
- **Copy dependencies, don't link them.** A link lets a package manager change the user's real install, and makes workspace packages resolve to the user's files instead of the scratch copy.
- **Only one plain command is ever allowed for the model.** `checkTool` returns null for anything with shell operators.
- **Attempts are recorded per tier** in `cascade_runs`. `chooseStart` uses them to skip a tier that keeps failing in this repo. An attempt where Claude Code never started (`ran: false`) is not recorded.
- **Keep `ToolSearch` in `RUN_TOOLS`.** Without it, Claude Code sends the full definition of every connected MCP tool in the first prompt.
- **Remove `CLAUDE_CODE_EFFORT_LEVEL` for tiers with their own effort.** It outranks `--effort`.
- **The five-minute cache is wrong for slow checks.** When the first check takes over four minutes, the attempt keeps Claude Code's default, because the short cache could expire while the check runs.

## Stored data

Everything is under `~/.ctx-holder/`, on the user's machine.

| Where | What |
| --- | --- |
| `memory.db` | SQLite in WAL mode. Several processes open it at once, so writes wait for locks |
| `index/*.v8` | Code index per repo. Raise `CACHE_VERSION` in `src/frugal/index.mjs` when the cached shape changes |
| `root` | The folder of the version used last, for the terminal command |
| `profile-backup.json` | Model settings from before a profile was set |
| `statusline.mjs` | Copy of the status line script |

Tables: `memories` with `memories_fts`, `savings`, `read_state` (`full`, `stubbed`, `skeleton` or `seen` per session and path), `cascade_runs`, `file_summaries`, and `kv`.

`kv` keys: `prompt:<session>`, `pointers:<session>`, `pointers-hit:<session>`, `auto:<session>`, `planhint:<session>`, `tips:sessions`, and `count:<name>:<project>:<day>` through `bump` and `counted`.

A project is the nearest folder upwards that contains `.git`.

## Claude Code facts this code relies on

Checked with Claude Code 2.1.357 on 23 December 2026, mostly by `test/e2e/run.mjs`; the prompt cache facts come from Claude Code's documentation. Check them again if something breaks after an update.

- `updatedToolOutput` from a PostToolUse hook replaces what the model sees, but **only in the tool's own output shape**. For Read that is `{type: 'text', file: {…}}`. For Bash it is `{stdout, stderr, …}`.
- Bash output over about 30,000 characters is saved to a file (`persistedOutputPath`), and the model gets only the start of it.
- A prompt hook can add context. ctx-holder never rewrites the user's text.
- The built-in `Explore` agent runs on Opus in an Opus session. A user or project agent file with the same name replaces it. A plugin's agent cannot, because its name gets the plugin's prefix, so `/ctx-holder:setup` writes the file.
- `claude -p` works when started from inside another Claude Code session.
- `--permission-mode acceptEdits` does not allow Bash in headless runs. The cascade adds one `--allowedTools` rule for the check.
- The prompt cache belongs to a model and a folder. Changing model mid-session writes the whole conversation again. Changing effort keeps the cache on Opus 5.5, Sonnet 5.5, Haiku 5.5 and later.
- `claude -p` runs use the one-hour cache on a subscription and five minutes on an API key. `CLAUDE_CODE_PROMPT_CACHE_TTL` overrides both.
- Claude Code's full tool set makes up more than half of the first prompt: 52,962 characters for Haiku against 26,151 with `RUN_TOOLS` (`bench/startup.mjs`).
- Subagents use the session's model unless their definition names one.
- One API call can appear as several transcript records with the same usage. `costs.mjs` counts each message id once.

## Decisions and why

| Decision | Reason |
| --- | --- |
| No model in the context pipeline | A model call to save tokens can cost more than it saves, and the result can't be reproduced |
| Pointers on by default, packed code off | A pointer list is about 100 tokens and held a needed file for 90% of requests. Of packed code added unasked, only about 30% was from needed files (paper 5.11, 5.16) |
| Outline from 3,000 tokens, not 6,000 | At 6,000 it almost never ran: 2 of 39 code files in one of the owner's repos, 0 of 44 in another |
| Outline only when `outlinePays` | Late in a long session, one extra read call costs more than the outline saves |
| Raise effort before anything else: `haiku`, `opus:low`, `opus:high` | In [Anthropic's tests](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence) Opus 5.5 at low effort, with failures repeated at high, solved more than its default effort for less. Sonnet 5.5 cost about the same per solved task as Opus 5.5 at low, so a Sonnet step adds little |
| No plan by default | Haiku passed 27 of the 31 benchmark tasks with no plan, and an Opus attempt at low effort can finish the job a plan only describes |
| Point people to the terminal for `run` | From a chat, `run` also costs several calls to that chat's model |
| Existing tests can't be edited in a run | Otherwise a cheap model can pass by changing the test |
| Real failures handed on, not the last 40 lines | Test failures are often far from the end of the output |
| One tip at session start | Five lines every session were ignored |

**Tried and dropped:** score-based rules for when to add packed code automatically. None picked the good cases (paper 5.11).

## Recipes

**Add a language.** Add its patterns in `src/frugal/parse.mjs`, a test in `test/frugal.mjs`, and check `PARSEABLE` in `src/readguard.mjs`.

**Update model prices.** Edit `TABLE`, `ALIASES`, `priceKey` and `PRICES_CHECKED` in `src/pricing.mjs`. Add the exact model id to the price test in `test/cost.mjs`. Order matters in `priceKey`: `claude-sonnet-5-6` was once priced as Sonnet 5 because the wider pattern matched it.

**Add a hook.** Create a thin file in `hooks/` with `safeMain`, register it in `hooks/hooks.json` (and `scripts/install.mjs` for installs without the plugin), give it an off switch, and add an end-to-end case.

**Add a command.** Add a `case` in `src/cli.mjs` with a line in its help text, and `commands/<name>.md` if it should work inside Claude Code.

**Change ranking or packing.** Clone the six repos in `bench/revs.json` into `corpus/` (or set `CORPUS`), run the matching `bench/*.mjs` before and after, and report both. Weights are tuned on five repos and tested on the sixth.

**See what a hook receives.** Set `CTX_HOLDER_DUMP_HOOK=/tmp/hook.jsonl` and use Read. Only the read guard supports it.

**Release.** Set the version in the three files, move the changelog entry, run `npm test`, `npm run test:e2e` and `claude plugin validate .`, then tag `v<version>`. Publishing is the owner's decision.

## Internal settings

User settings are in the README. These are for tests, debugging and tuning.

| Variable | Effect |
| --- | --- |
| `CTX_HOLDER_CLAUDE_BIN` | Program to run instead of `claude` in the cascade |
| `CTX_HOLDER_CHILD` | `1` in background runs that ctx-holder starts, so its hooks don't fire again |
| `CTX_HOLDER_DUMP_HOOK` | File to which the read guard appends its raw input |
| `CTX_HOLDER_OUTPUT_DIR` | Where full command output is kept |
| `CTX_HOLDER_PRICES` | JSON file that overrides model prices |
| `CTX_HOLDER_HARVEST_CHARS` | Most transcript characters sent when harvesting |
| `CTX_HOLDER_OTHER_REPO_WEIGHT` | Score multiplier for files in other repos |
| `CTX_HOLDER_SQLITE_REEXEC` | Set on the re-run process, to stop a loop |
| `CTX_HOLDER_TEST_REEXEC` | Forces that re-run in tests |

## Known gaps

- **No measured bill.** The cascade's figures come from other people's billed runs, repriced. Nobody has yet billed ctx-holder on and off on the same tasks. `bench/agent/ab.mjs` does that, but it needs an API key and costs money.
- **Tests written by a model may be weak.** A weak test lets wrong work through. Nothing measures this yet.
- **The default order is not measured as a whole.** Anthropic measured the two Opus steps. Nobody has measured Haiku 5.5 in front of them. `bench/agent/ab.mjs` has an arm for it (`cascade`).
- **Retrying the cheap model** before moving up is untested.
- **Nothing warns about a cache that is about to expire.** Coming back to a long session after a break writes the whole conversation again.
- **Token counts are estimates** (characters divided by four), except in the cost report, which uses real usage.
- **Java, Kotlin, C#, Rust, Swift, PHP, Scala and C/C++** get outlines and search, but no import graph and no benchmark.
