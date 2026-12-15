---
description: Run a Codex review that challenges the implementation approach and design choices
argument-hint: '[--wait|--background] [--base <ref> | --commit <ref>] [--scope auto|working-tree|branch] [--model <model>] [--effort <none|minimal|low|medium|high|xhigh|max|ultra>] [focus ...]'
disable-model-invocation: true
allowed-tools: Read, Glob, Grep, Bash(node:*), Bash(git status --short --untracked-files=all), Bash(git diff --shortstat), Bash(git diff --shortstat --cached), Bash(git symbolic-ref --short refs/remotes/origin/HEAD), Bash(git branch --list main master trunk), AskUserQuestion
---

Run an adversarial Codex review through the shared plugin runtime.
Position it as a challenge review that questions the chosen implementation, design choices, tradeoffs, and assumptions.
It is not just a stricter pass over implementation defects.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Codex's output verbatim to the user.
- Keep the framing focused on whether the current approach is the right one, what assumptions it depends on, and where the design could fail under real-world conditions.

Execution mode rules:
- If the raw arguments include `--wait`, do not ask. Run in the foreground.
- If the raw arguments include `--background`, do not ask. Run in a Claude background task.
- Otherwise, estimate the review size before asking:
  - With `--commit <ref>` the review covers that one commit: use `git show --shortstat --format= <ref>`.
  - With `--base <ref>` or `--scope branch` it covers the branch, against that ref or against the repository's default branch: use `git diff --shortstat <ref>...HEAD`, or `git diff --shortstat <default>...HEAD` where no `--base` names a ref.
  - Otherwise start with `git status --short --untracked-files=all`. If it lists anything, or with `--scope working-tree`, the review covers the working tree: also inspect both `git diff --shortstat --cached` and `git diff --shortstat`, and treat untracked files or directories as reviewable work even when `git diff --shortstat` is empty.
  - If it lists nothing and the arguments have no `--scope working-tree`, the review covers the branch against the repository's default branch instead: estimate that with `git diff --shortstat <default>...HEAD`. A clean working tree alone never means that there is nothing to review.
  - The default branch is the one `origin/HEAD` names: `git symbolic-ref --short refs/remotes/origin/HEAD` prints it as `origin/<name>`, and `<default>` is that `<name>`. A clone can lack a local branch `<name>`: `git diff --shortstat <name>...HEAD` then fails with `ambiguous argument`, and `<default>` is `origin/<name>`, which the review compares with as well. Where `git diff --shortstat origin/<name>...HEAD` fails the same way, `origin/HEAD` names a branch that is gone: go on as where `git symbolic-ref` fails. Where `git symbolic-ref` fails, `<default>` is the first of `main`, `master` and `trunk` that `git branch --list main master trunk` lists. Where it lists none of them either, the size is unclear: recommend background and look no further. The review itself looks for each of those names on the remote as well before it goes on to the next: it can find a default branch where none is listed here, or compare with the `origin/<name>` of an earlier name than the branch listed. The estimate only decides what to recommend.
  - Run the git commands of this estimate the way they are written here, and no other git command: they only read, and a review changes nothing in the repository.
  - Only conclude there is nothing to review when the scope the review covers is actually empty.
  - Recommend waiting only when the review is clearly tiny, roughly 1-2 files total and no sign of a broader directory-sized change.
  - In every other case, including unclear size, recommend background.
  - When in doubt, run the review instead of declaring that there is nothing to review.
- Then use `AskUserQuestion` exactly once with two options, putting the recommended option first and suffixing its label with `(Recommended)`:
  - `Wait for results`
  - `Run in background`

Argument handling:
- Preserve the user's arguments exactly.
- Do not strip `--wait` or `--background` yourself.
- Hand the arguments to the command on stdin through the quoted heredoc shown below, not as a quoted word, so quotes, backticks and `$` in them arrive unchanged.
- Do not weaken the adversarial framing or rewrite the user's focus text.
- The companion script parses `--wait` and `--background`, but Claude Code's `Bash(..., run_in_background: true)` is what actually detaches the run.
- `/codex:adversarial-review` uses the same review target selection as `/codex:review`.
- It supports working-tree review, branch review, `--base <ref>`, and `--commit <ref>` for the changes of one existing commit.
- It also takes `--effort <level>` to set Codex reasoning effort for the review turn.
- It does not support `--scope staged` or `--scope unstaged`.
- Unlike `/codex:review`, it can still take extra focus text after the flags.

Foreground flow:
- Run this with one `Bash` call, and give that `Bash` call the longest `timeout` the tool allows: a review often takes minutes.
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" adversarial-review --args-stdin <<'CODEX_ARGUMENTS'
$ARGUMENTS
CODEX_ARGUMENTS
```
- Return the command stdout verbatim, exactly as-is. The `Bash` result shows the review's progress along with it: omit only progress lines framed with U+2063 around `[codex] ` and the message. Keep ordinary `[codex] ` lines in the answer.
- Do not paraphrase, summarize, or add commentary before or after it.
- Do not fix any issues mentioned in the review output.
- If the result says that the command was moved to the background, the review has not finished: follow "When the review outlasts the call" below.

Background flow:
- Launch the review with one `Bash` call that has `run_in_background: true` and the description `Codex adversarial review`. Its command is the one of the foreground flow, and the line `CODEX_ARGUMENTS` that ends it stands alone:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" adversarial-review --args-stdin <<'CODEX_ARGUMENTS'
$ARGUMENTS
CODEX_ARGUMENTS
```
- Do not read the background command's output or wait for completion in this turn.
- After launching the command, tell the user: "Codex adversarial review started in the background. Check `/codex:status` for progress."
- When Claude Code later reports that the command has finished, print its output with the `command-output --wait` call below and return what it prints verbatim. Do not fix any issues it mentions.

When the review outlasts the call:
- Claude Code moves a foreground command to the background when it runs longer than the `Bash` call may wait. The call's result then says so and names an output file, and it holds no review yet. The review is still running: do not start it again, and do not watch it with commands of your own (no `sleep`, no reading or polling of the output file, no job status).
- If that result says the command is terminated when you give your final response, or tells you to wait for it before you reply, do not end your turn. Wait with this `Bash` call. It prints the review as soon as the command has exited, and it answers `Still running` when that takes longer than one call may wait: run it again each time it does, one call after another and never two at once.
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" command-output --wait "<output file>"
```
- Otherwise you will be notified when the command completes. Tell the user in one line that the review is still running and that its result will follow, and end your turn. When the notification arrives, print the review with the same `command-output --wait` call.
- Return what `command-output` prints verbatim, as you would the command's stdout. It leaves out Codex's progress lines, and it says so when Claude Code stopped the command before the review finished: pass that on, and do not start the review again.
