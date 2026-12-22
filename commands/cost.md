---
description: Where your Claude Code spending went in the last 7 days (reads local logs)
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
!`node --no-warnings "${CLAUDE_PLUGIN_ROOT}/src/cli.mjs" cost --all --days 7`

Show the user the three largest costs above, each with its share, and the one change that would cut the most. At most five lines. These are list prices: on a subscription they show proportions, not a bill. Do not run anything else.
