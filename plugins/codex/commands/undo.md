---
description: Put back the files Codex edited in a finished rescue job, leaving alone any changed since the job; --all also puts back files that changed during the job without an edit Codex reported; --dry-run shows what it would do; a job id from another repository works too
argument-hint: '[job-id] [--all] [--dry-run]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" undo "$ARGUMENTS"`

Present the command output to the user as-is. If it failed, show the error and do not retry on your own. Do not change the files it left alone, and do not run it again with `--all`, unless the user asks you to.

If `[shell command execution disabled by policy]` stands where the command's output should be, the command did not run: this session does not run a slash command's own shell lines (Claude Code's `disableSkillShellExecution` setting). Say that in one sentence and stop. There is no output to present, and do not run the command another way unless the user asks.
