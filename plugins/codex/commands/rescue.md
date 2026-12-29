---
description: Delegate investigation, an explicit fix request, or follow-up rescue work to the Codex rescue subagent
argument-hint: "[--background|--wait] [--request-id <id>] [--resume [job-id]|--fresh|--fork [job-id]] [--model <model>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [--sandbox <read-only|workspace-write|danger-full-access>] [--permissions <profile>] [--network] [--allow-git] [--auto-review] [--goal] [--goal-budget <tokens>] [--speed <fast|standard>] [--plan] [--keep-processes] [--image <file>] [--output-schema <file>] [--reasoning-summary <auto|concise|detailed|none>] [what Codex should investigate, solve, or continue]"
allowed-tools: Bash(node:*), AskUserQuestion, Agent
---

Invoke the `codex:codex-rescue` subagent via the `Agent` tool (`subagent_type: "codex:codex-rescue"`), forwarding the raw user request as the prompt.
`codex:codex-rescue` is a subagent, not a skill — do not call `Skill(codex:codex-rescue)` (no such skill) or `Skill(codex:rescue)` (that re-enters this command and hangs the session). The command runs inline so the `Agent` tool stays in scope; forked general-purpose subagents do not expose it.
The final user-visible response must be the companion's output verbatim, including the full `Codex job ID: <full task ID>` receipt line. Where the subagent runs in the background, that is your response to its report, and the turn that starts it ends with one line saying that Codex is working.

Raw user request:
$ARGUMENTS

Execution mode:

- If the request includes `--background`, run the `codex:codex-rescue` subagent in the background.
- If the request includes `--wait`, run the `codex:codex-rescue` subagent in the foreground.
- If neither flag is present, default to foreground.
- Foreground and background are yours to choose only where the `Agent` tool has a `run_in_background` parameter: pass `false` for the foreground and `true` for the background there. Where it has none, Claude Code decides, and an interactive session (terminal, desktop app, VS Code) normally runs the subagent in the background, also with `--wait`.
- If the `Agent` call returns the subagent's report, that report is the result.
- If it returns saying that the subagent was launched or is running in the background, there is no result yet. Tell the user in one line that Codex is working and that the result will follow, and end your turn: do not guess the result, do not wait or check with commands of your own, and do not start the subagent again. When its report arrives, show that verbatim as the result, by the operating rules below.
- A report that only says Codex is still running, or that there is no result yet, is not the result either: pass it on in one line and wait for the next report.
- A `completed` notification can carry that waiting line. Keep the plugin job ID if the line includes it. A repeated Agent hook or notification for the same handoff never authorizes another submission. Deliver the final report only once.
- Preserve an explicit `--request-id <id>` for the subagent. Never invent or change one to bypass a duplicate refusal.
- `--background` and `--wait` are execution flags for Claude Code. Do not forward them to `task`, and do not treat them as part of the natural-language task text.
- `--model` and `--effort` are runtime-selection flags. Preserve them for the forwarded `task` call, but do not treat them as part of the natural-language task text.
- `--sandbox` is a runtime-selection flag too. Preserve it for the forwarded `task` call. Never add `--sandbox danger-full-access` unless the user asked for it.
- `--permissions <profile>` runs the forwarded `task` call under a Codex permission profile (such as `:workspace` or a profile from the user's Codex config) instead of a sandbox mode. Preserve it when present and never add it unless the user named a profile. It replaces `--sandbox`, `--network` and `--allow-git`.
- `--network`, `--allow-git` and `--auto-review` widen the sandbox for the forwarded `task` call (network access, writing the repository's `.git` so Codex can commit, and letting Codex's reviewer agent approve requests to go further). Preserve them when present and never add them unless the user asked for that access.
- `--speed <fast|standard>` is a runtime-selection flag. Preserve it for the forwarded `task` call and never add it unless the user asked for a speed: `fast` uses more of the user's Codex usage.
- `--goal` and `--goal-budget <tokens>` make the forwarded `task` call a Codex goal that keeps running turns until Codex marks it complete. Preserve them when present and never add them unless the user asked for a goal, an objective to pursue until done, or a token budget. Goal runs can take long, so prefer `--background` for them when the user did not choose.
- `--plan` runs the forwarded `task` call in Codex's plan mode: Codex explores read-only and answers with a proposed plan instead of making changes. Preserve it when present and never add it unless the user asked for a plan before any changes. It cannot be combined with `--goal`.
- `--image <file>` (repeatable) sends an image file, such as a screenshot or mockup, to Codex with the task. Preserve it with its path, and add it when the user points at an image file the task is about.
- `--output-schema <file>` makes Codex answer with JSON that follows the JSON Schema in the file. Preserve it with its path and never add it unless the user asked for a structured answer and gave or named a schema file. It cannot be combined with `--plan` or `--goal`.
- `--reasoning-summary <auto|concise|detailed|none>` asks Codex for a summary of the model's reasoning at that level, which the result shows under `Reasoning:` (`none` turns it off). Preserve it when present and never add it unless the user asked to see how Codex reasoned.
- `--keep-processes` leaves the commands Codex started in the background (a dev server, a watcher) running after the forwarded `task` call ends, instead of stopping them. Preserve it when present, and add it only when the user wants something Codex starts to keep running afterwards.
- If the request includes `--resume`, do not ask whether to continue. The user already chose.
- If the request includes `--fresh`, do not ask whether to continue. The user already chose.
- If the request includes `--fork`, do not ask whether to continue. The user chose to copy the latest rescue thread into a new one.
- A job id such as `task-abc123` right after `--resume` or `--fork` picks that rescue job instead of the latest one. Keep it right after the flag when forwarding; it is not task text.
- Otherwise, before starting Codex, check for a resumable rescue thread from this Claude session by running:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task-resume-candidate --json
```

- If that helper reports `available: true`, use `AskUserQuestion` exactly once to ask whether to continue the current Codex thread or start a new one.
- The two choices must be:
  - `Continue current Codex thread`
  - `Start a new Codex thread`
- If the user is clearly giving a follow-up instruction such as "continue", "keep going", "resume", "apply the top fix", or "dig deeper", put `Continue current Codex thread (Recommended)` first.
- Otherwise put `Start a new Codex thread (Recommended)` first.
- If the user chooses continue, add `--resume` before routing to the subagent.
- If the user chooses a new thread, add `--fresh` before routing to the subagent.
- If the helper reports `available: false`, do not ask. Route normally.

Operating rules:

- The subagent is a thin forwarder only. It should use one `Bash` call to invoke `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task --job-receipt ...` and return that command's stdout as-is.
- Return the Codex companion stdout verbatim to the user.
- Keep the receipt with any error. Show the error verbatim. A receipt alone does not mean the task finished. If the original job cannot be identified, leave it unresolved. Never infer the ID from another job or repeat the submission.
- Do not paraphrase, summarize, rewrite, or add commentary before or after it.
- Do not ask the subagent to inspect files, monitor progress, poll `/codex:status`, fetch `/codex:result`, call `/codex:cancel`, summarize output, or do follow-up work of its own.
- Leave `--effort` unset unless the user explicitly asks for a specific reasoning effort.
- Leave the model unset unless the user explicitly asks for one, and pass the name the user gave unchanged.
- Leave `--resume`, `--fresh` and `--fork` in the forwarded request. The subagent handles that routing when it builds the `task` command.
- If the helper reports that Codex is missing or unauthenticated, stop and tell the user to run `/codex:setup`.
- If the user did not supply a request, ask what Codex should investigate or fix.
