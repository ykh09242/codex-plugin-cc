---
description: Ask a running or finished rescue job a side question (what it is doing, why it chose something) without interrupting it or adding to its thread; a job id from another repository works too
argument-hint: '[job-id] <question>'
allowed-tools: Bash(node:*)
shell: bash
---

```!
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" ask --args-stdin <<'CODEX_ARGUMENTS'
$ARGUMENTS
CODEX_ARGUMENTS
```

Present the command output to the user as-is. If it failed, show the error and do not retry on your own.

If `[shell command execution disabled by policy]` stands where the command's output should be, the command did not run: this session does not run a slash command's own shell lines (Claude Code's `disableSkillShellExecution` setting). Say that in one sentence and stop. There is no output to present, and do not run the command another way unless the user asks.
