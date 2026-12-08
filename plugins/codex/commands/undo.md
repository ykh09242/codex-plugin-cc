---
description: Put back the files a finished rescue job changed, leaving alone any changed since the job; --dry-run shows what it would do; a job id from another repository works too
argument-hint: '[job-id] [--dry-run]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" undo "$ARGUMENTS"`

Present the command output to the user as-is. If it failed, show the error and do not retry on your own. Do not change the files it left alone unless the user asks you to.
