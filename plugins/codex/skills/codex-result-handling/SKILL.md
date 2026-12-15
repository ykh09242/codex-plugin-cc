---
name: codex-result-handling
description: Internal guidance for presenting Codex helper output back to the user
user-invocable: false
---

# Codex Result Handling

When the helper returns Codex output:
- Preserve the helper's verdict, summary, findings, and next steps structure.
- Where a command says to return the helper's output verbatim (`/codex:review`, `/codex:adversarial-review`, `/codex:rescue`), do that: nothing here is a reason to reorder, shorten or reword it.
- For review output, keep the order the helper printed. Its review report already puts the findings first, most severe first.
- Use the file paths and line numbers exactly as the helper reports them.
- Preserve evidence boundaries. If Codex marked something as an inference, uncertainty, or follow-up question, keep that distinction.
- Preserve output sections when the prompt asked for them, such as observed facts, inferences, open questions, touched files, or next steps.
- If there are no findings, say that explicitly and keep the residual-risk note brief.
- If Codex made edits, say so explicitly and list the touched files when the helper provides them.
- If the run used `--output-schema`, the output is JSON: return it exactly as the helper printed it, without rewording or reformatting, unless the user asked for something else. If it says the answer is not the JSON the schema asked for, say so and show the answer as it is.
- If the output ends with `Questions from Codex:`, show those questions and their options to the user, with the note on what Codex assumed. They are the user's to answer: do not answer them yourself. Offer to send the answers with `/codex:rescue --resume <answers>`.
- If the output lists `Codex hooks that blocked, stopped or failed:`, keep that list when you report the result: it explains a step Codex did not take. Do not work around a hook that blocked something.
- For `codex:codex-rescue`, do not turn a failed or incomplete Codex run into a Claude-side implementation attempt. Report the failure and stop.
- For `codex:codex-rescue`, if Codex was never successfully invoked, do not generate a substitute answer at all.
- After presenting review findings, stop and ask the user which issues, if any, they want fixed. A review is read-only: make no edits until the user picks, even when a fix looks obvious.
- If the helper reports malformed output or a failed Codex run, include the most actionable stderr lines and stop there instead of guessing.
- If the helper reports that setup or authentication is required, direct the user to `/codex:setup` and do not improvise alternate auth flows.
