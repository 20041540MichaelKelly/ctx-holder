---
description: Check that ctx-holder is installed and working, and show what it has saved
allowed-tools: Bash(node:*)
---
!`node --no-warnings "${CLAUDE_PLUGIN_ROOT}/src/cli.mjs" doctor --exit-zero`

Report the result above to the user in two or three plain sentences: whether ctx-holder is working, and if anything failed, the fix shown. Do not run anything else.
