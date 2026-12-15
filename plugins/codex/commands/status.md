---
description: Show active and recent Codex jobs for this repository, including review-gate status
argument-hint: '[job-id] [--wait] [--timeout-ms <ms>] [--all] [--all-workspaces]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" status "$ARGUMENTS"`

If the user passed `--all-workspaces`:
- Present the command output as-is: the workspace list and the job table across every repository.

If the user did not pass a job ID:
- Render this repository's current and past runs in this session as a single Markdown table. Keep it compact: leave out the progress blocks.
- Preserve the actionable fields from the command output, including job ID, kind, status, phase, plan progress, elapsed or duration, model and effort, tokens, summary, and follow-up commands.
- Keep what the command output says beside those runs, unchanged and outside that table: the `Session runtime:` and `Review gate:` lines, the `Also running:` table of jobs in other sessions and repositories with its line on reaching them by job id, the line that other repositories have jobs (`/codex:status --all-workspaces`), and the notice that the stop-time review gate will review when the session ends. A job running elsewhere is otherwise invisible from here.
- Add no prose of your own.

If the user did pass a job ID:
- Present the full command output to the user.
- Do not summarize or condense it.

If the output is a notice that Claude Code moved the command to the background and not a status report (a `--wait` with a `--timeout-ms` longer than a command may run in the foreground):
- The wait is still running and there is no status yet. Do not run `status` again, and do not watch the wait with commands of your own (no `sleep`, no reading or polling of the output file).
- Wait for it with this `Bash` call, where `<output file>` is the file the notice names. It prints the status as soon as the command has exited, and it answers `Still running` when that takes longer than one call may wait: run it again each time it does, one call after another.
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" command-output --wait "<output file>"
```
- Present what it prints to the user in full.

If `[shell command execution disabled by policy]` stands where the command's output should be, the command did not run: this session does not run a slash command's own shell lines (Claude Code's `disableSkillShellExecution` setting). Say that in one sentence and stop. There is no output to present, and do not run the command another way unless the user asks.
