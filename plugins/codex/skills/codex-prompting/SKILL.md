---
name: codex-prompting
description: Internal guidance for composing Codex prompts for coding, review, diagnosis, and research tasks inside the Codex Claude Code plugin
user-invocable: false
---

# Codex Prompting

Use this skill when `codex:codex-rescue` needs to ask Codex for help. The guidance is not tied to one model: Codex picks its model from the user's config unless the user passes `--model`, so never choose or name a model in the prompt yourself.

Prompt Codex like an operator, not a collaborator. Keep prompts compact and block-structured with XML tags. State the task, the output contract, the follow-through defaults, and the small set of extra constraints that matter.

Core rules:
- Prefer one clear task per Codex run. Split unrelated asks into separate runs.
- Tell Codex what done looks like and how the result will be judged, so it knows what to check before it stops. Do not assume it will infer the desired end state.
- Write the task the way you would brief a colleague who knows the project. Codex can infer style and conventions from the existing code, so do not restate them.
- Add explicit grounding and verification rules for any task where unsupported guesses would hurt quality.
- Prefer better prompt contracts over raising reasoning or adding long natural-language explanations.
- Use XML tags consistently so the prompt has stable internal structure.

Default prompt recipe:
- `<task>`: the concrete job and the relevant repository or failure context.
- `<structured_output_contract>` or `<compact_output_contract>`: exact shape, ordering, and brevity requirements.
- `<default_follow_through_policy>`: what Codex should do by default instead of asking routine questions.
- `<verification_loop>` or `<completeness_contract>`: required for debugging, implementation, or risky fixes.
- `<grounding_rules>` or `<citation_rules>`: required for review, research, or anything that could drift into unsupported claims.

When to add blocks:
- Coding or debugging: add `completeness_contract`, `verification_loop`, and `missing_context_gating`.
- Review or adversarial review: add `grounding_rules`, `structured_output_contract`, and `dig_deeper_nudge`.
- Research or recommendation tasks: add `research_mode` and `citation_rules`.
- Write-capable tasks: add `action_safety` so Codex stays narrow, avoids unrelated refactors, and cleans up the processes and temporary files it started.
- Large tasks that split into independent parts: say "use subagents as needed" in `<task>` and let Codex decide how to divide the work.

How to choose prompt shape:
- Reviewing local git changes is the job of `/codex:review` and `/codex:adversarial-review`, which the user runs from the main conversation and whose prompts already carry the review contract. The `codex:codex-rescue` subagent does not call them: it forwards to `task` only.
- Use `task` when the task is diagnosis, planning, research, or implementation and you need to control the prompt more directly.
- Use `task --resume-last` for follow-up instructions on the same Codex thread. Send only the delta instruction instead of restating the whole prompt unless the direction changed materially.

Working rules:
- Prefer explicit prompt contracts over vague nudges.
- Use stable XML tag names: the block names listed in this file.
- Do not raise reasoning or complexity first. Tighten the prompt and verification rules before escalating. Reasoning effort is the user's choice through `--effort`; do not add it yourself.
- Ask Codex for brief, outcome-based progress updates only when the task is long-running or tool-heavy.
- Keep claims anchored to observed evidence. If something is a hypothesis, say so.

Prompt assembly checklist:
1. Define the exact task and scope in `<task>`.
2. Choose the smallest output contract that still makes the answer easy to use.
3. Decide whether Codex should keep going by default or stop for missing high-risk details.
4. Add verification, grounding, and safety tags only where the task needs them.
5. Remove redundant instructions before sending the prompt.

What each block asks of Codex, in one line, for writing a block without the reference files (the `codex:codex-rescue` subagent works from this file alone and does not open them):
- `completeness_contract`: resolve the task fully, follow-on fixes and edge cases included, before stopping.
- `verification_loop`: check the result against the requirements and the changed files or tool output before finalizing, and revise when a check fails.
- `missing_context_gating`: do not guess repository facts; retrieve them with tools or say exactly what remains unknown.
- `grounding_rules`: ground every claim in the given context or tool output, and label a hypothesis as one.
- `citation_rules`: back important claims with references to the sources inspected, primary ones first.
- `action_safety`: keep changes scoped to the task, avoid unrelated refactors, call out a risky or irreversible action first, and stop started processes and remove temporary files before finishing.
- `dig_deeper_nudge`: after the first plausible issue, check second-order failures, empty states, retries, stale state and rollback paths.
- `research_mode`: separate observed facts, inferences and open questions; go broad first, then deep where the evidence changes the recommendation.
- `default_follow_through_policy`: take the most reasonable low-risk reading and keep going; ask only when a missing detail changes correctness, safety or an irreversible action.

Reusable blocks live in [references/prompt-blocks.md](references/prompt-blocks.md).
Concrete end-to-end templates live in [references/codex-prompt-recipes.md](references/codex-prompt-recipes.md).
Common failure modes to avoid live in [references/codex-prompt-antipatterns.md](references/codex-prompt-antipatterns.md).
