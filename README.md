<p align="center"><img src=".claude-plugin/icon.png" width="96" alt="ctx-holder icon"></p>

<h1 align="center">ctx-holder</h1>

<p align="center"><b>Spend fewer tokens in Claude Code.</b><br>
The code your task needs, packed into a token budget with <i>no AI involved</i>, plus long-term project memory.</p>

<p align="center">
  <a href="https://github.com/20041540MichaelKelly/ctx-holder/stargazers"><img src="https://img.shields.io/github/stars/20041540MichaelKelly/ctx-holder?style=social" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.5-339933" alt="Node 22.5 or newer">
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="Zero dependencies">
</p>

<p align="center"><b>If ctx-holder saves you tokens, please <a href="https://github.com/20041540MichaelKelly/ctx-holder">⭐ star the repo</a>.</b> It's the main way other people find it.</p>

---

**78% fewer tokens to get every file a change needed in front of Claude** (a median of 2,132 against 9,729 for whole files), measured on 900 real commits from six open-source projects. See the [research paper](docs/PAPER.md).

![Recall against token budget](docs/figures/recall-vs-budget.png)

## Install

You need [Claude Code](https://code.claude.com) and **Node 22.5 or newer** (`node --version`; 22.13+ recommended).

**As a Claude Code plugin (recommended).** Inside Claude Code, run:

```
/plugin install ctx-holder --marketplace 20041540MichaelKelly/ctx-holder
```

On Claude Code older than 2.1.275, use two steps instead:

```
/plugin marketplace add 20041540MichaelKelly/ctx-holder
/plugin install ctx-holder@ctx-holder
```

Restart Claude Code. That's it: no API keys, no `CLAUDE.md` edits, no settings to change. The first session in a repo builds an index in the background (about a second for most repos, half a minute for one the size of VS Code) and keeps it on disk for next time.

### Is it working?

Each new session starts with `ctx-holder 0.16.0 is on` and one tip, shown to you only. **Run `/ctx-holder:setup` once** (see [Start here](#start-here)). After that you should see, in normal use:

- `ctx-holder: pointed Claude at src/auth/session.ts and 3 more` when a request names no file,
- a "saved" line when a file of about 3,000 tokens or more is shown as an outline, an unchanged file is re-read, or long command output is shortened.

For a check, type **`/ctx-holder:status`**. It tests Node, the plugin, the MCP server and the index, and says how often Claude really opened one of the files ctx-holder pointed at.

If nothing appears at all:

| Symptom | Likely cause and fix |
| --- | --- |
| No "is on" line when a session starts | Not installed, or Claude Code not restarted since. Run `/plugin`, check ctx-holder is enabled, restart. |
| "ctx-holder is off: it needs Node 22.5 or newer" | Claude Code runs an older `node`. Install Node 22.13+ and make sure it's the one on your PATH. |
| `/mcp` shows ctx-holder failed | Run `/ctx-holder:status`: it names the failing piece and the fix. |
| Still on an older version | In a terminal run `claude plugin update ctx-holder@ctx-holder` (or update it from `/plugin`), then restart. |
| `ctx-holder: command not found` in a terminal | Run `/ctx-holder:setup` in Claude Code: it adds the command and tells you if your PATH needs a line. |

<details>
<summary>Manual install from a clone (no plugin)</summary>

```bash
git clone https://github.com/20041540MichaelKelly/ctx-holder.git
cd ctx-holder
npm test                        # all tests should pass
npm run test:e2e                # the real Claude Code CLI against a local stand-in API (needs `claude`)
node scripts/install.mjs        # registers the MCP server + hooks (backs up ~/.claude/settings.json)
```

Undo it with `node scripts/uninstall.mjs`. Use either the plugin or the manual install, not both, or you'll get duplicate hooks.
</details>

## Start here

Three commands. Type the ones with a `/` in Claude Code:

| | |
| --- | --- |
| `/ctx-holder:setup` | Once. Claude Code's built-in code search agent runs on Opus with a subscription or API key; this moves it to Haiku (`~/.claude/agents/Explore.md`). Also adds the status line and a `ctx-holder` terminal command. An Explore agent you already have is left alone. `ctx-holder setup --undo` removes all of it. |
| `ctx-holder run "<task>"` in a terminal | Gives the task to Haiku in a scratch copy. Your tests decide, and Opus steps in only if they fail. `/ctx-holder:run <task>` works in Claude Code too, but also spends the chat's own model. |
| `/ctx-holder:cost` | Where your spending went this week, from local logs. |

Everything below happens by itself.

## What it does

Once installed, it works on its own. Six things happen:

**0. Your request comes with the likely files.** When you write "users get logged out too early" and name no file, Claude normally spends its first calls searching. ctx-holder adds up to five likely files, the matching functions with line numbers, and each file's test: about 100 tokens, from the local index, with no AI. On 900 real commits the list held a file the change needed 90% of the time, and 78% with every code name taken out of the wording. It stays quiet when you name the file, for short replies and slash commands, and when the request shares no words with your code. `CTX_HOLDER_POINTERS=0` turns it off.

**1. Big files arrive as outlines.** The first time Claude reads a large source file (about 3,000 tokens or more) in a session, it gets every line outside function bodies, plus the bodies that match your request. Each hidden body is one line saying which file lines it covers and how to read them. If Claude reads the whole file again, it gets all of it. On the benchmark's commits this cut those reads to about half their tokens, follow-up reads included.

**2. Unchanged files aren't sent twice.** If Claude re-reads a file it already has and the file hasn't changed, it gets a one-line note instead of the whole file. Claude Code itself stopped doing this in v2.1.317. If Claude reads it once more, it gets the file, so it can never get stuck. Compaction and `/clear` reset this.

**3. `context_for` finds the code for a task.** Claude is told about it at the start of each session in one sentence. It returns the most relevant files as **skeletons** with only the matching bodies expanded, and stops once more code would add little: a pinpointed bug gets a few hundred tokens, a broad change several thousand (at most 8,000). Pass `token_budget` for a fixed size. You can also ask for it:

> Use context_for to find the code for: login fails when the session token expires

Try it from a terminal, inside any git repo:

```bash
node /path/to/ctx-holder/src/cli.mjs context "login fails when the session token expires" --budget 2000
```

**4. It follows you across repos.** `context_for` also searches the other repos this session works in: any repo Claude reads, edits, searches or `cd`s into, and folders added with `--add-dir`, `/add-dir` or `permissions.additionalDirectories`. It learns them from Claude Code's own transcripts, so nothing extra runs on each tool call. Another repo only joins a search when its best matches beat this repo's, so unrelated repos don't eat your budget. With one other repo in play, tasks in this repo lost 1.3 points of Recall@5, and tasks in the other repo went from not found to 74%. See which repos are searched with `ctx-holder repos`.

**5. Long command output is shortened.** Commands are half of what agents read: in PointFive's billed Claude Code runs, Bash output was 50% of all tool-output bytes. Claude Code shows command output whole up to 30,000 characters. Above 2,000 estimated tokens, ctx-holder shortens it first: test and build logs keep their start, end, every failure and error with context, and long runs of near-identical lines collapse; searches are grouped by file, with every matching file still named; listings are grouped by directory. The full text goes to a file Claude can open. On real pytest runs, searches and listings from five projects this kept 44% of the tokens. Every failing test, final summary, matching file and directory survived. Over 30,000 characters, Claude Code already saves the output to a file and shows Claude its first 2KB. That is usually the least useful part of a test run: it showed the failures in 0 of 8 failing runs. ctx-holder puts a digest with the summary and failures there instead, which showed them in 8 of 8. Running the same command with the same output twice in a session sends a short note the second time. `CTX_HOLDER_OUTPUT_GUARD=0` turns this off.

Everything Claude is shown is verbatim source, so edits anchored on it still apply. An outline can cost an extra read later, and late in a long session on an expensive model that extra turn can cost more than the outline saved. So before outlining, the guard checks the conversation's current size and model in Claude Code's transcript and sends the full file when the outline wouldn't pay (the cost model is in the paper, section 6). Turn pieces off with `CTX_HOLDER_READ_GUARD=0`, `CTX_HOLDER_DEDUPE_READS=0`, `CTX_HOLDER_SKELETON_TOKENS=0` or `CTX_HOLDER_GUARD_COST_AWARE=0`.

## Make Opus runs cost less

Cutting tokens only goes so far: Opus 5.5 lists at twice Sonnet 5.5's price and 40 times Haiku 5.5's. To get close to the cheaper models' cost, most of the work has to run on a cheaper model, with Opus kept for what needs it. ctx-holder gives you several ways to do that, plus a way to see where your money goes.

[![Watch the 82-second demo](docs/cost-demo-poster.jpg)](docs/cost-demo.mp4)

[Watch the 82-second demo](docs/cost-demo.mp4). The cost report is from a real billed Opus run; the `run` scene uses a stand-in for `claude` to show the flow.

**1. See where it goes.** Reads your local Claude Code transcripts, costs no tokens:

```bash
ctx-holder cost --days 7
```

It splits the bill into cache writes, cache reads, output and input, shows subagents and the fixed start-up cost of each session, ranks tools by what their results cost (a result is paid once when written and again on every later turn), and reprices the same tokens at Sonnet and Haiku prices.

**2. Cheapest model first, your tests decide.** In a terminal, in your project:

```bash
ctx-holder run "fix the date parser bug in issue 42"
```

`/ctx-holder:run <task>` does the same from inside Claude Code, but **the terminal is cheaper**: a chat spends its own model on starting the run and reporting back, and opening a new Opus chat just for this can cost far more than the Haiku attempt itself. (`/ctx-holder:setup` adds the terminal command.)

It finds your test command (`package.json`, `go.mod`, `Cargo.toml`, pytest, Maven, Gradle, `make test`), or you give one with `--verify`. Then:

1. **If your tests already pass**, which is normal for a new feature, Opus first writes a small failing test for the task. That test becomes the target, no model may edit it, and it arrives with the change. Read it first: it is what decided the work was done.
2. **Haiku does the task** in a scratch copy with your installed dependencies. It may run your check, and no other command that needs permission.
3. **If the check still fails**, Opus tries at low effort, and if that fails too, at high effort. Each gets the failed change and the actual failures, not just the end of the log.
4. The first change that passes is copied into your working tree. A failed attempt never touches it.

An attempt that changes nothing, or edits an existing test, counts as a failure. Once a repo has enough history, a step that keeps failing there is skipped. Attempts start lean: they get the tools a coding task needs instead of Claude Code's full set, which cuts the first prompt from about 53,000 characters to 26,000 for Haiku (`--all-tools` brings the rest back). They also use the five-minute prompt cache, which costs less to write than the one-hour cache a subscription uses by default.

Options: `--tiers haiku,sonnet,opus:high` sets your own order (`model:effort`, or `sonnet+opus` for Sonnet with an Opus advisor), `--test-model opus:low`, `--no-test-first`, `--plan opus` (a read-only plan after the first failure), `--plan-first`, `--budget-per-tier 2`, and `--copy .env.test` for ignored files your tests need. The test and the plan are capped at $1 each unless you set a budget. Anything after `--` goes to `claude`.

**Why raise effort before anything else?** In [Anthropic's tests](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence) of Opus 5.5 on SWE-bench Pro, running at low effort and repeating only the failures at high solved about 97% of tasks for about $0.17 each. The default effort solved 92.8% for $0.21, and high effort 95.3% for $0.29. They did not test starting on Haiku, so that first step is this project's own bet, supported by the older data below.

**3. A cheaper model that asks Opus.** Claude Code's advisor tool lets a cheaper model consult Opus at hard decisions:

```bash
ctx-holder profile advised   # Sonnet does the work, Opus advises
ctx-holder profile frugal    # Haiku does the work, Opus advises, Haiku subagents
ctx-holder profile off       # back to your own settings
```

**4. With opusplan.** Claude Code's `opusplan` model answers with Opus in plan mode and Sonnet once you approve the plan. ctx-holder adapts to that:

- **Leaner planning.** On approval, the conversation moves to Sonnet, whose cache starts empty, so everything in context is written once more. The read guard counts that extra write when you're planning on Opus, so it outlines big files more readily. The first planning prompt of a session also gets a one-line pointer to `context_for` (`CTX_HOLDER_PLAN_HINT=0` turns it off).
- **A map for planning.** Your first planning prompt for a task gets a signatures-only map of the likely files. On the benchmark that was about 1,200 tokens covering 8 files, including 59% of the files the change needed. `CTX_HOLDER_AUTO_CONTEXT=0` turns it off.
- **Plans are kept.** An approved plan is saved as a project memory (`CTX_HOLDER_SAVE_PLANS=0` turns it off). It survives `/clear` and compaction, `recall` finds it, and new sessions are told it exists without it being pasted in.
- **Is it paying off?** `cost` splits spend into planning and the rest, counts model switches and what their cache rewrites cost, and compares with all-Opus and all-Sonnet.
- **A warning near 200k.** One user report says plan mode moves from Opus to Sonnet past 200k tokens of context ([#65512](https://github.com/anthropics/claude-code/issues/65512)). The status line warns from 160k when Opus is answering in what looks like an opusplan session.

**What the evidence says.** On 31 tasks where the same Claude Code version ran Opus 4.8, Sonnet 5 and Haiku 4.5, with provider-billed costs ([PointFive data](https://github.com/PointFiveLabs/ai-efficiency-benchmark)):

| | Tasks solved | Billed cost |
| --- | --- | --- |
| Opus only | 31 of 31 | 100% |
| Sonnet only | 31 of 31 | 85% |
| Haiku only | 27 of 31 | 35% |
| **Haiku, then Sonnet, then Opus, escalating when the task's check failed** | **31 of 31** | **41%** (95% interval 32% to 50%) |

Repriced at today's 5.5 list prices, the cascade comes to about 10% of Opus 5.5. That assumes the 5.5 models use the same tokens and pass as often, which nobody has measured yet. These tasks were mostly easy (every model solved 87% or more), and the check was the benchmark's own judge; a weak test suite lets wrong answers through, so the cascade is only as good as your `--verify` command. The table has no Opus-written test in it: a run that needs one costs more. It also shows the order `run` used before 0.16. Going straight from Haiku to Opus, as it does now, solved the same 31 for 44% in this data, with Opus at high effort; low effort has not been measured there. Full method and caveats are in the [paper](docs/PAPER.md), section 7.

## See what you saved (costs no tokens)

Every saving is logged on your machine: for `context_for`, the tokens it sent against the same files read whole; for the read guard, the outline or note against the full file. Three places show the totals, and none of them sends anything to Claude.

**In the chat, after each call.** A hook prints a line under the tool call:

```
ctx-holder saved ~4.8k (63%) tokens vs reading those files whole · session ~8.7k (65%) · today ~8.7k (65%)
```

The read guard adds a similar line when it outlines or skips a file. These use the hook's `systemMessage` field, which Claude Code shows to you and does not add to Claude's context. Turn them off with `CTX_HOLDER_SAVINGS=0`.

**In the status bar.** Claude Code's status line runs locally and uses no API tokens. Plugins can't turn it on themselves, so type **`/ctx-holder:statusline`** once in Claude Code. From a clone, the same is:

```bash
node /path/to/ctx-holder/src/cli.mjs statusline install
```

It shows `ctx-holder session ↓8.7k (65%) · today ↓8.7k (65%)`, backs up your settings, and keeps any status line you already have (yours shows first). `statusline uninstall` puts it back. Or add it by hand to `~/.claude/settings.json`:

```json
"statusLine": { "type": "command", "command": "node ~/.ctx-holder/statusline.mjs", "padding": 0 }
```

**In the terminal.** `node src/cli.mjs savings` prints today, the last 7 days, all time and all repos.

To see dollars too, set `CTX_HOLDER_USD_PER_MTOK` to your model's input price per million tokens (for example `3`).

What the numbers mean: the baseline assumes Claude would otherwise have read each of those files in full. Token counts are estimates (characters ÷ 4). Fewer tokens is not automatically a smaller bill: most of a Claude Code bill is cached context being re-read each turn, and an extra tool call re-reads it too. The [paper](docs/PAPER.md) (section 6) works through when the saving pays and when it doesn't.

## How it works

1. **Rank files without AI.** BM25F search that splits names like `refreshSession` into words, files changed by similar past commits, recency, and an import graph ranked with PageRank.
2. **Send outlines first.** Each file is cut down to its signatures, usually about a fifth of its size.
3. **Expand only what matters.** Function bodies that match the task are filled back in, best value per token first, until the budget runs out.
4. **Drop filler lines.** Inside those bodies, lines that add almost nothing to a gzip stream are removed.
5. **Don't repeat itself.** Anything already sent in the session becomes a one-line reference.
6. **Guard the Read tool.** A hook swaps a big file's first read for its outline and an unchanged re-read for a one-line note, using Claude Code's `updatedToolOutput` hook field.

The index is cached on disk and refreshed only for files that changed, and git history is read incrementally. A call takes well under a second on a typical repo once the index is built. JavaScript, TypeScript, Python and Go are fully supported and benchmarked. Java, Kotlin, C#, Rust, Swift, PHP, Scala and C/C++ get outlines and search, but no import graph and no benchmark yet. History signals switch on once a repo has 20 or more commits.

## Results

Measured on 900 real commits from express, flask, cobra, hono, requests and gin. Each repo is indexed as it stood before the commit, and fusion weights are tuned on the other five repos. The question is how much of the code the commit changed reaches the model.

| | Whole files, BM25 (SWE-bench style) | ctx-holder |
| --- | --- | --- |
| Median tokens until every changed file is in context | 9,729 | **2,132** |
| Changed files in context at 4,000 tokens | 34.6% | **72.4%** |
| Edited code in context at 4,000 tokens | 34.4% | **59.9%** |
| Edited code in context at 8,000 tokens | 50.2% | **74.1%** |
| Right file in the top 5 results | 75.5% | **85.2%** |

Honest caveats:

- **Tokens are estimates** at 4 characters per token. Billed Claude Code runs show newer models use roughly 2 characters per real token in tool output, so real token counts are 1.3–2× these. The comparisons hold, since both sides are counted the same way. `ctx-holder cost` measures the ratio from your own sessions.
- **The tasks were commit messages,** which often name the code involved. With every code name removed from them, the right file was in the top 5 for 70% of tasks instead of 85%, and 39% of the edited code reached the model at 4,000 tokens instead of 60%. Real bug reports should land somewhere in between.
- **The tests measure whether the right code reached the model,** not whether the model then solved the task.
- Co-change mining, function-level ranking and query expansion were tested and didn't help, so they're off.

All of this is in the [paper](docs/PAPER.md), sections 5.10–5.13 and 6.

![Tokens until every changed file is in context](docs/figures/tokens-to-full-recall.png)

**Read guard** (same 900 commits, every changed file opened as Claude would open it, 1,224 reads):

| | Read today | With the read guard |
| --- | --- | --- |
| Reads it changes (files of 3,000+ tokens) | | 48% of reads, holding 80% of read tokens |
| Tokens for those reads, first view | 100% | **47%** |
| Edited lines visible in the first view | 100% | 66% on average |
| Tokens including follow-up reads of every hidden edited body | 100% | **53%** (0.8 extra reads per file) |
| All file reads together | 100% | **62%** |

**Stopping early** (same 900 commits; each repo's setting chosen on the other five): instead of always filling 4,000 tokens, `context_for` stops when the next piece of code is worth too little per token. It kept the same share of edited code in context (59.5% against 59.9%, within noise) with **9% fewer tokens** on average, spending under 770 tokens on a tenth of tasks and over 6,800 on another tenth. Expanding the query with words from the top results (pseudo-relevance feedback) was also tested; it made ranking worse, so it isn't used. Details in the [paper](docs/PAPER.md), section 5.9.

## Memory tools

ctx-holder also keeps long-term memory per project (the nearest git root), in SQLite at `~/.ctx-holder/memory.db`.

| Piece | What it does |
| --- | --- |
| `recall` / `remember` / `forget` / `recent` | Ranked by relevance, recency and importance (after Generative Agents), packed into a token budget |
| `SessionStart` hook | One sentence about `context_for`, plus the top memories (within 600 tokens) when there are any |
| `UserPromptSubmit` hook | Adds the few memories that match your prompt; adds nothing when nothing matches |
| `get_file_summary` / `set_file_summary` | Short summaries instead of re-reading big files, flagged STALE when the file changes |
| `PreCompact` / `SessionEnd` hooks | Optional: save decisions before context is compacted (set `CTX_HOLDER_HARVEST=1`; one extra `claude -p` call each time) |

[Watch the 80-second demo of the memory tools](docs/demo.mp4). The demo predates `context_for`, and its chat parts are illustrated.

<details>
<summary>Configuration (environment variables)</summary>

| Variable | Default | Meaning |
| --- | --- | --- |
| `CTX_HOLDER_DB` | `~/.ctx-holder/memory.db` | Database path |
| `CTX_HOLDER_BRIEF_TOKENS` | 600 | SessionStart brief budget |
| `CTX_HOLDER_PROMPT_TOKENS` | 400 | Per-prompt memory budget |
| `CTX_HOLDER_PROMPT_LIMIT` | 5 | Most memories per prompt |
| `CTX_HOLDER_MIN_RELEVANCE` | 0.35 | 0 to 1; raise it to inject less |
| `CTX_HOLDER_HARVEST` | off | `1` turns on automatic saving of decisions |
| `CTX_HOLDER_HARVEST_MODEL` | `haiku` | Model used for that saving |
| `CTX_HOLDER_READ_GUARD` | on | `0` leaves the Read tool alone |
| `CTX_HOLDER_POINTERS` | on | `0` stops adding likely files to requests that name none |
| `CTX_HOLDER_SKELETON_TOKENS` | 3000 | Files this big or bigger get an outline on first read; `0` turns outlines off |
| `CTX_HOLDER_DEDUPE_READS` | on | `0` sends unchanged re-reads in full |
| `CTX_HOLDER_OUTPUT_GUARD` | on | `0` leaves command output as Claude Code shows it |
| `CTX_HOLDER_OUTPUT_TOKENS` | 2000 | Command output above this many estimated tokens is shortened |
| `CTX_HOLDER_TIPS` | on | `0` hides the tips at the start of each session |
| `CTX_HOLDER_GUARD_COST_AWARE` | on | `0` outlines big files however long the conversation already is |
| `CTX_HOLDER_AUTO_CONTEXT` | `plan` | In plan mode, adds a signatures-only map of the likely files to a new task's first prompt. `1` also adds packed code outside plan mode (only ~30% of it was code the change needed on the benchmark); `0` turns both off |
| `CTX_HOLDER_PLAN_HINT` | on | `0` drops the one-line `context_for` pointer in plan mode |
| `CTX_HOLDER_SAVE_PLANS` | on | `0` stops saving approved plans as memories |
| `CTX_HOLDER_AUTO_TOKENS` | 1500 | Most tokens added that way |
| `CTX_HOLDER_SAVINGS` | on | `0` hides the savings lines in the chat |
| `CTX_HOLDER_USD_PER_MTOK` | unset | Your input price per million tokens, to show dollars |
| `CTX_HOLDER_PREWARM` | on | `0` skips building the index when a session starts |
| `CTX_HOLDER_INDEX_DIR` | `~/.ctx-holder/index` | Where the code index is cached |
| `CTX_HOLDER_SESSION_REPOS` | on | `0` searches only the current repo |
| `CTX_HOLDER_REPOS` | unset | Extra repo paths to always search (`:`-separated) |
| `CTX_HOLDER_MAX_REPOS` | 6 | Most other repos searched |
| `CTX_HOLDER_REPO_DAYS` | 14 | How far back to look for repos the CLI used |
| `CTX_HOLDER_BUDGET` | unset | A fixed size for every `context_for` answer, instead of stopping early |
| `CTX_HOLDER_REPO_GATE` | 1 | How much better another repo must match to join a search; higher is stricter |
| `CTX_HOLDER_MAX_REPO_FILES` | 30000 | Bigger repos are not indexed |
</details>

<details>
<summary>Command line</summary>

```bash
node src/cli.mjs context "<task>" [--budget N]      # packed context for the current repo
node src/cli.mjs stats | recent | brief | recall "<query>"
node src/cli.mjs add decision 8 "We use pnpm, not npm"
node src/cli.mjs forget 12
node src/cli.mjs repos                              # which other repos context_for searches, and why
node src/cli.mjs cost [--days 7] [--all] [--json]   # where the money went, and the same tokens at other prices
node src/cli.mjs run "<task>" --verify "<check>"    # cheapest model first; escalate if the check fails
node src/cli.mjs profile advised|frugal|off
node src/cli.mjs savings                            # tokens saved: today, 7 days, all time
node src/cli.mjs statusline install | uninstall
node src/cli.mjs doctor                             # checks Node, git and Claude Code
```
</details>

## Does it lower your bill? Measure it

Everything above counts tokens offline. Whether ctx-holder makes a real Claude Code session cheaper, without solving fewer tasks, needs paid runs, and it hasn't been measured yet. `bench/agent/ab.mjs` does it on your own API key:

- **144 real bug fixes** (106 from click, 26 from jinja, 6 from requests, 3 each from flask and markupsafe; `--limit` mixes repos evenly). In each one, the commit's new tests fail on the code before the fix and pass after it (the SWE-bench recipe), checked again on your machine before anything is spent.
- **Arms, same prompt:** plain Claude Code; Claude Code with ctx-holder (`ctx`); the same with automatic first-prompt context (`auto`); `opusplan` with and without ctx-holder (`opusplan`, `opusplan-ctx`: Claude Code turns plan approval off in headless runs, so the plan is made in one run and built in a resumed run of the same session); and, for the model cascade, Opus told which test must pass (`opus-check`) against `ctx-holder run` in its default order (`cascade`), and the same after one Opus plan (`plan-cascade`). Each run gets a fresh clone (history up to the bug, nothing after) and an empty Claude Code config, so your own settings and plugins play no part.
- **Realistic wording:** `--prompt issue` uses the GitHub issue the fix closed instead of the commit message, where one is linked.
- **Scored by the hidden tests**, priced from the API's own usage numbers, compared task by task with confidence intervals.

```bash
pip install pytest flask requests            # test dependencies for all five repos
export ANTHROPIC_API_KEY=sk-ant-...          # billed at API prices
node bench/agent/ab.mjs --limit 10 --repeats 1           # about 20 runs: see what one costs
node bench/agent/ab.mjs --limit 30 --repeats 2 --max-usd 60   # the full comparison (resumes)
node bench/agent/ab.mjs --arms opus-check,cascade --limit 20 --out runs-cascade   # cheap model first, vs Opus
node bench/agent/ab.mjs --report
```

It stops starting runs at `--max-usd` (default $30) and caps each run at `--max-usd-per-run` (default $3). I haven't been able to measure what a run costs; a guess for Sonnet is $0.10 to $0.60. Runs may only edit files, search and run Python unless you pass `--bypass`. Python can still do anything, so use a VM or container if that matters. The analysis is fixed in advance in the [paper](docs/PAPER.md), section 8. Please share your `report.md` in an issue, whichever way it comes out.

## Reproduce the benchmark

```bash
mkdir corpus && for r in expressjs/express pallets/flask spf13/cobra honojs/hono psf/requests gin-gonic/gin; do
  git clone -q --no-checkout https://github.com/$r corpus/$(basename $r); done
npm run bench:signals     # about 45 s
npm run bench:tune        # ranking table + leave-one-repo-out weights
npm run bench:pack        # about 5 min
npm run bench:report      # budgets, ledger, compression, confidence intervals
npm run bench:readguard   # the read guard table (needs bench:signals first)
git clone --depth 1 https://github.com/PointFiveLabs/ai-efficiency-benchmark ../aeb
AEB_DIR=../aeb npm run bench:billed   # model cascade on provider-billed runs
npm run bench:crossrepo   # other repos as noise, and tasks in another repo (N_OTHER=1 for one other repo)
npm run bench:adaptive    # stopping early vs fixed budgets
npm run bench:wording     # the same commits with code names removed from the messages
npm run bench:auto        # automatic first-prompt context: how much of it is needed code
npm run bench:chunks      # function-level ranking
AEB_DIR=../aeb npm run bench:calibrate   # real tokens per estimated token, from billed runs
npm run bench:figures     # redraws docs/figures (needs Python + matplotlib)
```

Results land in `bench/results/`. The ones behind every number above are committed.

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). The most useful contributions right now are an end-to-end test of task success and billed cost with and without ctx-holder, import graphs and benchmarks for the newer languages, and benchmark runs on bigger repos.

## License

[MIT](LICENSE) © 2026 Michael Kelly

<p align="center"><b>Found it useful? <a href="https://github.com/20041540MichaelKelly/ctx-holder">⭐ Star ctx-holder on GitHub</a></b></p>
