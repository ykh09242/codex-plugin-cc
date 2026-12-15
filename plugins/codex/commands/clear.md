---
description: Remove finished Codex job records and logs, optionally archiving or permanently deleting their Codex threads
argument-hint: '[job-id] [--all-workspaces] [--archive-threads|--delete-threads]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" clear "$ARGUMENTS"`

Present the command output to the user as-is.
- It lists which job records were removed and which active jobs were kept.
- With `--delete-threads` it also lists the Codex threads it deleted for good and any it could not delete. Do not retry a failed deletion on your own.
- Do not run further commands to clean up what it kept. Running jobs are kept on purpose; the user can cancel them with `/codex:cancel <job-id>` and run `/codex:clear` again.

If `[shell command execution disabled by policy]` stands where the command's output should be, the command did not run: this session does not run a slash command's own shell lines (Claude Code's `disableSkillShellExecution` setting). Say that in one sentence and stop. There is no output to present, and do not run the command another way unless the user asks.
