---
description: Check whether the local Codex CLI is ready, optionally toggle the stop-time review gate, or set up Codex's Windows sandbox
argument-hint: '[--enable-review-gate|--disable-review-gate] [--review-gate-model <model|default>] [--review-gate-effort <effort|default>] [--review-gate-max-blocks <n>] [--windows-sandbox elevated|unelevated]'
allowed-tools: Bash(node:*), Bash(npm install -g @openai/codex), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup $ARGUMENTS
```

When the arguments include `--windows-sandbox`, run that command with a 10-minute timeout and tell the user first that Windows may ask them to approve an administrator prompt: the command waits for it.

The command prints the setup report as text that is written for the user: the checks, the account's usage limits, the models with their reasoning efforts and speeds, what Codex has for this folder (MCP servers, permission profiles, hooks, features), what the command changed, and the next steps.

If the report's `Next steps:` include a step that starts with `Install Codex with` and its `- npm:` line shows a version number:
- Use `AskUserQuestion` exactly once to ask whether Claude should install Codex now.
- Put the install option first and suffix it with `(Recommended)`.
- Use these two options:
  - `Install Codex (Recommended)`
  - `Skip for now`
- If the user chooses install, run:

```bash
npm install -g @openai/codex
```

- Then rerun:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup $ARGUMENTS
```

If Codex is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final report to the user as the command printed it, with every section and line. Do not rebuild it as a summary or a table, and do not leave out a section, such as the models or the usage limits.
- If installation was skipped, present the original report.
- Keep the commands under `Next steps:` as written, such as `!codex login` when Codex is installed but not signed in: the user runs them.
