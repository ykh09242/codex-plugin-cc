---
description: Send new instructions to a running background rescue job without restarting it, queue them for after its current turn with --queue, or change its model, effort or speed with --model, --effort or --speed; --queued lists the queued messages, --edit changes one, --send-now sends one into the running turn and --unqueue removes them; a job id from another repository works too
argument-hint: '[--queue] [--model <model>] [--effort <effort>] [--speed <fast|standard>] [job-id] [message] | [job-id] --queued | [job-id] --unqueue <number|all> | [job-id] --edit <number> <message> | [job-id] --send-now <number|all>'
disable-model-invocation: true
allowed-tools: Bash(node:*)
shell: bash
---

```!
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" steer --args-stdin <<'CODEX_ARGUMENTS'
$ARGUMENTS
CODEX_ARGUMENTS
```

Present the command output to the user as-is. If it failed, show the error and do not retry on your own.

If `[shell command execution disabled by policy]` stands where the command's output should be, the command did not run: this session does not run a slash command's own shell lines (Claude Code's `disableSkillShellExecution` setting). Say that in one sentence and stop. There is no output to present, and do not run the command another way unless the user asks.
