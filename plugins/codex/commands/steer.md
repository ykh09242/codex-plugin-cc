---
description: Send new instructions to a running background rescue job without restarting it, or queue them for after its current turn with --queue; a job id from another repository works too
argument-hint: '[--queue] [job-id] <message>'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" steer "$ARGUMENTS"`

Present the command output to the user as-is. If it failed, show the error and do not retry on your own.
