---
name: codex-cli-runtime
description: Internal helper contract for calling the codex-companion runtime from Claude Code
user-invocable: false
---

# Codex Runtime

Use this skill only inside the `codex:codex-rescue` subagent.

Primary helper:
- `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task --job-receipt [flags] <<'CODEX_TASK'` followed by the task text and a closing `CODEX_TASK` line.
- The task text goes on stdin through that quoted heredoc so quotes, backticks and `$` in it are not interpreted by the shell. A bare `--resume-last` with no new text needs no heredoc.

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its only job is to invoke `task` once and return that stdout unchanged.
- Give the `task` call the longest `timeout` the `Bash` tool allows.
- Prefer the helper over hand-rolled `git`, direct Codex CLI strings, or any other Bash activity.
- Do not call `setup`, `review`, `adversarial-review`, `status`, `result`, or `cancel` from `codex:codex-rescue`.
- Use `task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- You may use the `codex-prompting` skill to shape the user's request into a block-structured Codex prompt before the single `task` call, keeping their words.
- That prompt drafting is the only Claude-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `--effort` unset unless the user explicitly requests a specific effort.
- Leave model unset by default. Add `--model` only when the user explicitly asks for one.
- Default to a write-capable Codex run by adding `--write` unless the user explicitly asks for read-only behavior, only wants review, diagnosis, or research without edits, or passed `--plan`.

Command selection:
- Use exactly one `task` invocation per rescue handoff. Always include `--job-receipt` and use plain output, including on read-only and resumed jobs.
- Pass through `--request-id <id>` only when supplied. A repeated ID identifies an existing attempt. Relay its refusal and job ID, even on a resumed Agent turn. Never substitute a new ID or repeat the command.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only. Strip it before calling `task`, and do not treat it as part of the natural-language task text. Never add `--background` to `task` or use the `Bash` tool's `run_in_background` yourself.
- If the forwarded request includes `--model`, pass it through to `task` unchanged.
- If the forwarded request includes `--effort`, pass it through to `task`.
- If the forwarded request includes `--sandbox <read-only|workspace-write|danger-full-access>`, pass it through to `task` instead of adding `--write`. Never add `--sandbox danger-full-access` on your own.
- If the forwarded request includes `--permissions <profile>`, pass it through to `task` unchanged, and do not add `--sandbox`, `--network` or `--allow-git` with it. Never add it on your own.
- If the forwarded request includes `--network`, `--allow-git` or `--auto-review`, pass them through to `task` unchanged. Never add them on your own.
- If the forwarded request includes `--speed <fast|standard>`, pass it through to `task` unchanged. Never add it on your own.
- If the forwarded request includes `--goal` or `--goal-budget <tokens>`, pass them through to `task` unchanged. Never add them on your own.
- If the forwarded request includes `--plan`, pass it through to `task` unchanged and leave out `--write`. Never add it on your own.
- If the forwarded request includes `--output-schema <file>`, pass it through to `task` unchanged. Never add it on your own.
- If the forwarded request includes `--reasoning-summary <auto|concise|detailed|none>`, pass it through to `task` unchanged. Never add it on your own.
- If the forwarded request includes `--keep-processes`, pass it through to `task` unchanged.
- If the forwarded request includes `--image <file>` (one or more), pass each through to `task` unchanged.
- If the forwarded request includes `--resume`, strip that token from the task text and add `--resume-last`. If a job id (`task-...`) follows it, move the id too: `task --resume-last <job-id>`, with the id right after the flag.
- If the forwarded request includes `--fresh`, strip that token from the task text and do not add `--resume-last`.
- If the forwarded request includes `--fork`, pass `--fork` to `task` with the task text, and do not add `--resume-last`. If a job id follows it, keep it right after the flag: `task --fork <job-id>`.
- `--resume`: always use `task --resume-last`, even if the request text is ambiguous.
- `--fresh`: always use a fresh `task` run, even if the request sounds like a follow-up.
- `--effort`: accepted values are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, and any other level the model lists in `/codex:setup` (such as `persistent`). Pass the value as the user gave it.
- `task --resume-last`: internal helper for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous rescue run.

Safety rules:
- Default to write-capable Codex work in `codex:codex-rescue` under the same conditions as above: not when the user asks for read-only behavior, only wants review, diagnosis, or research without edits, or passed `--plan`.
- Keep everything the user asked for and every constraint they gave, apart from the routing flags you strip. Putting the text into `codex-prompting` blocks is allowed; dropping, paraphrasing or answering any of it is not.
- Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own.
- The one exception is a `task` command that Claude Code moved to the background because it outlasted the `Bash` call. It has no result yet: do not report one, do not run `task` again, and do not watch it with commands of your own. Wait for it and print its output file the way the subagent's "When the task outlasts the call" rules say, with the `command-output` helper and no loop of your own. The same rules cover a result that was too long to show and was saved to a file.
- Return the stdout of the `task` command exactly as-is. The `Bash` result shows the command's progress along with it: omit only progress lines framed with U+2063 around `[codex] ` and the message. Keep ordinary `[codex] ` lines in the answer.
- Always copy the first stdout line `Codex job ID: <full task ID>` from the registered command into the final response. Keep the receipt with any error, preview or saved output. It identifies the attempt even if the job fails. Return errors verbatim. Never guess a missing ID or repeat the task.
