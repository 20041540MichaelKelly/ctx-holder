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

You need [Claude Code](https://code.claude.com) and **Node 22.5 or newer** (`node --version`).

**As a Claude Code plugin (recommended).** Inside Claude Code, run:

```
/plugin install ctx-holder --marketplace 20041540MichaelKelly/ctx-holder
```

On Claude Code older than 2.1.275, use two steps instead:

```
/plugin marketplace add 20041540MichaelKelly/ctx-holder
/plugin install ctx-holder@ctx-holder
```

Restart Claude Code. You get the `context_for` tool, seven memory tools and five hooks. Nothing else to configure.

<details>
<summary>Manual install from a clone (no plugin)</summary>

```bash
git clone https://github.com/20041540MichaelKelly/ctx-holder.git
cd ctx-holder
npm test                        # all tests should pass
node scripts/install.mjs        # registers the MCP server + hooks (backs up ~/.claude/settings.json)
```

Undo it with `node scripts/uninstall.mjs`. Use either the plugin or the manual install, not both, or you'll get duplicate hooks.
</details>

## Use it

Ask Claude to start a task with it:

> Use context_for to find the code for: login fails when the session token expires

You get the most relevant files as **skeletons** (signatures and docs, with bodies shown as `⋯ 12 lines`), and only the function bodies that match your task expanded. A header shows how many tokens it used. Pass `token_budget` to change the default of 4,000.

To try it on any repo from your terminal without Claude, run this inside a clone:

```bash
node /path/to/ctx-holder/src/cli.mjs context "login fails when the session token expires" --budget 2000
```

To make Claude reach for it on its own, paste [`CLAUDE.md.snippet`](CLAUDE.md.snippet) into your project's `CLAUDE.md`.

## See what you saved (costs no tokens)

Every `context_for` call is logged on your machine: the tokens it sent and the tokens the same files would cost if read whole. Three places show the totals, and none of them sends anything to Claude.

**In the chat, after each call.** A hook prints a line under the tool call:

```
ctx-holder saved ~4.8k (63%) tokens vs reading those files whole · session ~8.7k (65%) · today ~8.7k (65%)
```

It uses the hook's `systemMessage` field, which Claude Code shows to you and does not add to Claude's context. Turn it off with `CTX_HOLDER_SAVINGS=0`.

**In the status bar.** Claude Code's status line runs locally and uses no API tokens. Add this to `~/.claude/settings.json` (the script is copied to `~/.ctx-holder/` the first time a session starts with the plugin):

```json
"statusLine": { "type": "command", "command": "node ~/.ctx-holder/statusline.mjs", "padding": 0 }
```

It shows `ctx-holder session ↓8.7k (65%) · today ↓8.7k (65%)`. From a clone, `node src/cli.mjs statusline install` does this for you, backs up your settings, and keeps any status line you already have (yours shows first). `statusline uninstall` puts it back.

**In the terminal.** `node src/cli.mjs savings` prints today, the last 7 days, all time and all repos.

To see dollars too, set `CTX_HOLDER_USD_PER_MTOK` to your model's input price per million tokens (for example `3`).

What the numbers mean: the baseline assumes Claude would otherwise have read each of those files in full. Token counts are estimates (characters ÷ 4). In the benchmark, reaching every changed file took a median of 2,132 tokens against 9,729 for whole files ([paper](docs/PAPER.md)), so the live figure is a fair guide but not a measured bill.

## How it works

1. **Rank files without AI.** BM25F search that splits names like `refreshSession` into words, files changed by similar past commits, recency, and an import graph ranked with PageRank.
2. **Send outlines first.** Each file is cut down to its signatures, usually about a fifth of its size.
3. **Expand only what matters.** Function bodies that match the task are filled back in, best value per token first, until the budget runs out.
4. **Drop filler lines.** Inside those bodies, lines that add almost nothing to a gzip stream are removed.
5. **Don't repeat itself.** Anything already sent in the session becomes a one-line reference.

It runs in about 0.1 to 0.2 seconds on a small repo and costs no tokens. Supports JavaScript, TypeScript, Python and Go. History signals switch on once a repo has 20 or more commits.

## Results

Measured on 900 real commits from express, flask, cobra, hono, requests and gin. Each repo is indexed as it stood before the commit, and fusion weights are tuned on the other five repos. The question is how much of the code the commit changed reaches the model.

| | Whole files, BM25 (SWE-bench style) | ctx-holder |
| --- | --- | --- |
| Median tokens until every changed file is in context | 9,729 | **2,132** |
| Changed files in context at 4,000 tokens | 34.6% | **72.4%** |
| Edited code in context at 4,000 tokens | 34.4% | **59.9%** |
| Edited code in context at 8,000 tokens | 50.2% | **74.1%** |
| Right file in the top 5 results | 75.5% | **85.2%** |

Honest caveats: tokens are estimated at 4 characters per token. The task descriptions were commit messages, which often name the code involved, so real issues will likely score lower. The tests measure whether the right code reached the model, not whether the model then solved the task. Co-change mining was tested and added nothing, so it's switched off. All of this is in the [paper](docs/PAPER.md), section 6.

![Tokens until every changed file is in context](docs/figures/tokens-to-full-recall.png)

## Memory tools

ctx-holder also keeps long-term memory per project (the nearest git root), in SQLite at `~/.ctx-holder/memory.db`.

| Piece | What it does |
| --- | --- |
| `recall` / `remember` / `forget` / `recent` | Ranked by relevance, recency and importance (after Generative Agents), packed into a token budget |
| `SessionStart` hook | A ~600-token project brief at the start of each session |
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
</details>

<details>
<summary>Command line</summary>

```bash
node src/cli.mjs context "<task>" [--budget 4000]   # packed context for the current repo
node src/cli.mjs stats | recent | brief | recall "<query>"
node src/cli.mjs add decision 8 "We use pnpm, not npm"
node src/cli.mjs forget 12
node src/cli.mjs doctor                             # checks Node, git and Claude Code
```
</details>

## Reproduce the benchmark

```bash
mkdir corpus && for r in expressjs/express pallets/flask spf13/cobra honojs/hono psf/requests gin-gonic/gin; do
  git clone -q --no-checkout https://github.com/$r corpus/$(basename $r); done
npm run bench:signals     # about 45 s
npm run bench:tune        # ranking table + leave-one-repo-out weights
npm run bench:pack        # about 5 min
npm run bench:report      # budgets, ledger, compression, confidence intervals
npm run bench:figures     # redraws docs/figures (needs Python + matplotlib)
```

Results land in `bench/results/`. The ones behind every number above are committed.

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). The most useful contributions right now are an end-to-end test of task success and cost with and without `context_for`, more languages in the parser, and benchmark runs on bigger repos.

## License

[MIT](LICENSE) © 2026 Michael Kelly

<p align="center"><b>Found it useful? <a href="https://github.com/20041540MichaelKelly/ctx-holder">⭐ Star ctx-holder on GitHub</a></b></p>
