---
description: Check whether the local Codex CLI is ready, optionally toggle the stop-time review gate, or set up Codex's Windows sandbox
argument-hint: '[--enable-review-gate|--disable-review-gate] [--review-gate-model <model|default>] [--review-gate-effort <effort|default>] [--review-gate-max-blocks <n>] [--windows-sandbox elevated|unelevated]'
allowed-tools: Bash(node:*), Bash(npm:*), AskUserQuestion
---

Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json $ARGUMENTS
```

When the arguments include `--windows-sandbox`, run that command with a 10-minute timeout and tell the user first that Windows may ask them to approve an administrator prompt: the command waits for it.

If the result says Codex is unavailable and npm is available:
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
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup --json $ARGUMENTS
```

If Codex is already installed or npm is unavailable:
- Do not ask about installation.

Output rules:
- Present the final setup output to the user.
- If installation was skipped, present the original setup output.
- If Codex is installed but not authenticated, preserve the guidance to run `!codex login`.
- When the JSON has `mcpServers` with `available: true`, list each server that is not `ready`: `failed` with its `error`, `needsLogin` with the `!codex mcp login <name>` command, and `disabled`. Mention how many are ready. If `available` is false, say Codex could not list them and why.
- When the JSON has `windowsSandbox` (Windows only), say whether Codex's Windows sandbox is `ready`, `notConfigured` (not set up) or `updateRequired` (needs setting up again), and keep the next step that sets it up.
- When the JSON has `permissionProfiles` with `available: true` and a profile that does not start with `:`, list those profiles with their descriptions as the ones `/codex:rescue --permissions <profile>` can name.
- When the JSON has `rateLimits` with `available: true`, include each limit's used percentage and when its window resets (`resetsAt` is a Unix time in seconds; give it relative to now). If `available` is false, say usage limits are not available and why.
