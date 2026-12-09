---
description: Show the stored final output for a finished Codex job; a job id from another repository works too
argument-hint: '[job-id] [--diff]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" result "$ARGUMENTS"`

Present the full command output to the user. Do not summarize or condense it. Preserve all details including:
- Job ID and status
- The complete result payload, including verdict, summary, findings, details, artifacts, and next steps
- File paths and line numbers exactly as reported
- Any error messages or parse errors
- Follow-up commands such as `/codex:status <id>` and `/codex:review`

With `--diff`, the output is the patch of what changed in the working tree during a rescue run (outside a Git repository, of the edits Codex made with its patch tool, which the output notes). Show it whole, in its diff block, with that note.

If `[shell command execution disabled by policy]` stands where the command's output should be, the command did not run: this session does not run a slash command's own shell lines (Claude Code's `disableSkillShellExecution` setting). Say that in one sentence and stop. There is no output to present, and do not run the command another way unless the user asks.
