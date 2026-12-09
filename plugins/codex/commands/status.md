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
