---
description: Put back the files Codex edited in a finished rescue job, leaving alone any changed since the job; --all also puts back files that changed during the job without an edit Codex reported; --dry-run shows what it would do; a job id from another repository works too
argument-hint: '[job-id] [--all] [--dry-run]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" undo "$ARGUMENTS"`

Present the command output to the user as-is. If it failed, show the error and do not retry on your own. Do not change the files it left alone, and do not run it again with `--all`, unless the user asks you to.
