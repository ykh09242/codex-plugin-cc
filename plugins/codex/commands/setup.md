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
- When the JSON has `mcpServers` with `available: true`, list each server that is not `ready`: `failed` with its `error`, `needsLogin` with the `!codex mcp login <name>` command, `disabled`, and `project` as a server this folder's Codex config adds, which Codex starts with a run here and which is not checked now. Mention how many are ready. If `available` is false, say Codex could not list them and why.
- When the JSON has `windowsSandbox` (Windows only), say whether Codex's Windows sandbox is `ready`, `notConfigured` (not set up) or `updateRequired` (needs setting up again), and keep the next step that sets it up.
- When the JSON has `permissionProfiles` with `available: true` and a profile that does not start with `:`, list the ones whose `allowed` is not false, with their descriptions, as the ones `/codex:rescue --permissions <profile>` can name. A profile with `allowed: false` is not one of them: mention it only as not allowed by the user's Codex requirements.
- When the JSON has `hooks` with `available: true` and any hooks, list each with its `event`, what it runs and where it comes from (`sourcePath` or `plugin`), and whether Codex runs it: `enabled` false is disabled, `trust` `untrusted` or `modified` means Codex skips it until the user reviews it with `/hooks` in `codex` (keep that next step), and `trusted` or `managed` means it runs. List any `warnings` as problems in the hooks files.
- When the JSON has `features` with `available: true`, say whether `goals`, `hooks` and `step_model_switching` are on: `goals` off means `/codex:rescue --goal` will not work; `step_model_switching` off means `/codex:steer --model`, `--effort` and `--speed` apply from Codex's next turn rather than the running one. A feature with `setByFolder: true` is set by this folder's Codex config (`.codex/config.toml`), not the user's own: say so. Mention the features in `changed` as ones the user's config turns on or off.
- When the JSON has `rateLimits` with `available: true`, include each limit's used percentage and when its window resets (`resetsAt` is a Unix time in seconds; give it relative to now, and say nothing about the reset when it is null). When `ordinaryUsageAllowed` is false, say that Codex reports included usage is not available for the account right now, also when `limits` is empty. If `available` is false, say usage limits are not available and why.
