---
description: Do a task on the cheapest model your tests accept (Haiku first, then Opus). Cheaper from a terminal
argument-hint: <task>
allowed-tools: Bash(node:*)
disable-model-invocation: true
---
Task: $ARGUMENTS

Do not do this task yourself. If the task above is empty, ask what to do and stop.

Start this command with the Bash tool, in the background (it can take several minutes), with the task passed as one safely quoted argument:

node --no-warnings "${CLAUDE_PLUGIN_ROOT}/src/cli.mjs" run "<the task, word for word>"

Then tell the user in one sentence that it is running, and end your turn. When it finishes, report in at most three sentences: which model did it, what it cost, which files changed, and the new test to read if it wrote one. If it stopped or failed, give the reason it printed. Do not redo or extend the work.
