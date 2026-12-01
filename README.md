# ctx-holder

Long-term, token-efficient project memory for the Claude Code CLI.
An MCP server plus four hooks. No npm dependencies: it uses Node's built-in SQLite (FTS5).

## Demo

[![ctx-holder demo (80 s)](docs/demo-poster.jpg)](docs/demo.mp4)

▶ [Watch the 80-second demo](docs/demo.mp4)

## Install

Requires **Node >= 22.5**.

```bash
git clone https://github.com/20041540MichaelKelly/ctx-holder.git
cd ctx-holder
npm test                       # smoke test (uses a temp DB)
node scripts/install.mjs --dry-run
node scripts/install.mjs       # registers MCP server (user scope) + merges hooks into ~/.claude/settings.json
```

Then paste `CLAUDE.md.snippet` into your project's `CLAUDE.md`, start `claude`, and ask it to call
`memory_stats`. The `project` path it reports should be your repo root.

Manual equivalent of the installer:

```bash
claude mcp add --scope user ctx-holder -- node --no-warnings /ABS/PATH/ctx-holder/src/server.mjs
```

```json
{
  "hooks": {
    "SessionStart":     [{ "hooks": [{ "type": "command", "command": "node --no-warnings /ABS/PATH/ctx-holder/hooks/session-start.mjs" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node --no-warnings /ABS/PATH/ctx-holder/hooks/user-prompt-submit.mjs" }] }],
    "PreCompact":       [{ "hooks": [{ "type": "command", "command": "node --no-warnings /ABS/PATH/ctx-holder/hooks/harvest.mjs" }] }],
    "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "node --no-warnings /ABS/PATH/ctx-holder/hooks/harvest.mjs" }] }]
  }
}
```

## How it saves tokens

| Piece | Idea (paper) | Effect |
|---|---|---|
| `recall` tool + `UserPromptSubmit` hook | Generative Agents (Park et al. 2023): relevance + recency + importance ranking | Only the few most relevant memories enter context, packed into a token budget (default 400 per prompt). Nothing is injected when nothing matches. |
| `SessionStart` hook | MemGPT (Packer et al. 2023): small always-in-context core memory | A ~600-token brief replaces re-explaining the project each session. |
| `get_file_summary` / `set_file_summary` | RAPTOR (Sarthi et al. 2024): summaries as cheap leaves; a directory query returns the whole subtree's summaries | Claude reads a 3-line summary instead of a 600-line file. Summaries carry a SHA-256 so they're flagged STALE when the file changes. |
| `harvest` hook (PreCompact / SessionEnd, opt-in) | MemGPT write-back | Durable decisions and gotchas survive compaction and session end. |
| Stable `CLAUDE.md` + brief | Prompt caching | Keeping the session prefix stable lets Claude Code's caching do its job. |

## Tools

`recall`, `remember`, `forget`, `recent`, `get_file_summary`, `set_file_summary`, `memory_stats`.
Memories are scoped per project (nearest git root). Kinds: decision, fact, gotcha, todo, preference, summary.

## Configuration (env vars)

| Var | Default | Meaning |
|---|---|---|
| `CTX_HOLDER_DB` | `~/.ctx-holder/memory.db` | Database path |
| `CTX_HOLDER_BRIEF_TOKENS` | 600 | SessionStart brief budget |
| `CTX_HOLDER_PROMPT_TOKENS` | 400 | Per-prompt injection budget |
| `CTX_HOLDER_PROMPT_LIMIT` | 5 | Max memories per prompt |
| `CTX_HOLDER_MIN_RELEVANCE` | 0.35 | 0-1; raise it to inject less |
| `CTX_HOLDER_HARVEST` | off | Set `1` to enable automatic extraction (one extra `claude -p` call per harvest) |
| `CTX_HOLDER_HARVEST_MODEL` | `haiku` | Model for harvesting |

## Inspect / edit memory

```bash
cd your-repo
node /ABS/PATH/ctx-holder/src/cli.mjs stats
node /ABS/PATH/ctx-holder/src/cli.mjs recall "auth refresh tokens"
node /ABS/PATH/ctx-holder/src/cli.mjs add decision 8 "We use pnpm, not npm"
node /ABS/PATH/ctx-holder/src/cli.mjs forget 12
```

## Measuring it

Pick 5-10 real tasks. Run each with and without ctx-holder (`claude mcp remove ctx-holder` and
comment out the hooks), and compare `/cost` and whether the task succeeded. Tune
`CTX_HOLDER_MIN_RELEVANCE` and the budgets from what you see.

## Roadmap ideas

- Embedding search (local model via Ollama, or sqlite-vec) alongside BM25 for synonym matches
- Repo map (tree-sitter symbols) injected at SessionStart
- Directory-level summaries generated from file summaries (full RAPTOR tree)
- Memory consolidation: periodically merge near-duplicate memories
