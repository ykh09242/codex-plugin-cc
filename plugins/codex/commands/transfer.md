---
description: Transfer the current Claude Code session into a resumable Codex thread
argument-hint: "[--source <claude-jsonl>]"
disable-model-invocation: true
allowed-tools: Bash(node:*)
shell: bash
---

```!
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" transfer --args-stdin <<'CODEX_ARGUMENTS'
$ARGUMENTS
CODEX_ARGUMENTS
```

Present the command output to the user exactly as returned. Preserve the Codex session ID and the `codex resume <session-id>` command.

If the output is a notice that Claude Code moved the command to the background and not the transfer's result (the import took longer than a command may run in the foreground):
- The transfer is still running. Do not run it again while it is, and do not watch it with commands of your own (no `sleep`, no reading or polling of the output file).
- Wait for it with this `Bash` call, where `<output file>` is the file the notice names. It prints the result as soon as the command has exited, and it answers `Still running` when that takes longer than one call may wait: run it again each time it does, one call after another.
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" command-output --wait "<output file>"
```
- Present what it prints exactly as returned, as you would the command output.

If `[shell command execution disabled by policy]` stands where the command's output should be, the command did not run: this session does not run a slash command's own shell lines (Claude Code's `disableSkillShellExecution` setting). Say that in one sentence and stop. There is no output to present, and do not run the command another way unless the user asks.
