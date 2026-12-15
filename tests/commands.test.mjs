import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");

// The same text whatever line endings the checkout has: a Windows clone with autocrlf turns them
// into CRLF, and the patterns below are written for the LF the repository stores.
function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");
}

test("review command uses AskUserQuestion and background Bash while staying review-only", () => {
  const source = read("commands/review.md");
  assert.match(source, /AskUserQuestion/);
  assert.match(source, /\bBash\(/);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /review-only/i);
  assert.match(source, /return Codex's output verbatim to the user/i);
  assert.match(source, /```bash/);
  // The foreground and the background flow both show the command as a shell block. As a tool call
  // with the command in quotes, the line that ends the heredoc had the closing quote right after
  // it, and a command copied that way never ends its heredoc.
  assert.equal(
    source.split("```bash\nnode \"${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs\" review --args-stdin <<'CODEX_ARGUMENTS'\n$ARGUMENTS\nCODEX_ARGUMENTS\n```").length - 1,
    2
  );
  assert.doesNotMatch(source, /^CODEX_ARGUMENTS.+$/m);
  assert.doesNotMatch(source, /```typescript/);
  assert.match(source, /\[--scope auto\|working-tree\|branch\]/);
  assert.match(source, /Launch the review with one `Bash` call that has `run_in_background: true` and the description `Codex review`\./);
  assert.match(source, /the line `CODEX_ARGUMENTS` that ends it stands alone/);
  assert.match(source, /Hand the arguments to the command on stdin through the quoted heredoc shown below, not as a quoted word/);
  assert.match(source, /Do not read the background command's output or wait for completion in this turn/);
  assert.match(source, /Return the command stdout verbatim, exactly as-is/i);
  // The Bash tool shows stderr along with stdout, and the progress lines there are not the review.
  assert.match(source, /omit only progress lines framed with U\+2063.*Keep ordinary `\[codex\] ` lines in the answer/);
  assert.match(source, /git status --short --untracked-files=all/);
  assert.match(source, /git diff --shortstat/);
  assert.match(source, /Treat untracked files or directories as reviewable work/i);
  assert.match(source, /Recommend waiting only when the review is clearly tiny, roughly 1-2 files total/i);
  assert.match(source, /In every other case, including unclear size, recommend background/i);
  assert.match(source, /The companion script parses `--wait` and `--background`/i);
  assert.match(source, /Claude Code's `Bash\(..., run_in_background: true\)` is what actually detaches the run/i);
  assert.match(source, /When in doubt, run the review/i);
  // With the default scope and a clean working tree the companion reviews the branch against the
  // default branch; the old rule let Claude conclude from the clean tree that nothing was there.
  assert.match(source, /If it lists nothing and the arguments have no `--scope working-tree`, the review covers the branch against the repository's default branch instead/);
  assert.match(source, /A clean working tree alone never means that there is nothing to review/);
  // A foreground review got the Bash default of two minutes and no rule for what Claude Code does
  // then, which is to move the command to the background and return without the review.
  assert.match(source, /give that `Bash` call the longest `timeout` the tool allows/);
  assert.match(source, /^When the review outlasts the call:$/m);
  assert.match(source, /it holds no review yet. The review is still running: do not start it again, and do not watch it with commands of your own/);
  assert.match(source, /codex-companion.mjs" command-output --wait "<output file>"/);
  assert.match(source, /When the notification arrives, print the review with the same `command-output --wait` call/);
  assert.match(source, /it says so when Claude Code stopped the command before the review finished: pass that on, and do not start the review again/);
  // The background flow said what to do in the turn that starts the review, not when it ends.
  assert.match(source, /When Claude Code later reports that the command has finished, print its output with the `command-output --wait` call below and return what it prints verbatim/);
  assert.match(source, /\(Recommended\)/);
  assert.match(source, /does not support staged-only review, unstaged-only review, or extra focus text/i);
  assert.match(source, /argument-hint:.*--commit <ref>/);
  assert.match(source, /git show --shortstat --format= <ref>/);
  assert.match(source, /does not take `--effort`, and it rejects unknown options/i);
});

test("adversarial review command uses AskUserQuestion and background Bash while staying review-only", () => {
  const source = read("commands/adversarial-review.md");
  assert.match(source, /AskUserQuestion/);
  assert.match(source, /\bBash\(/);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /review-only/i);
  assert.match(source, /return Codex's output verbatim to the user/i);
  assert.match(source, /```bash/);
  // Both flows show the command as a shell block: see the review command's test.
  assert.equal(
    source.split("```bash\nnode \"${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs\" adversarial-review --args-stdin <<'CODEX_ARGUMENTS'\n$ARGUMENTS\nCODEX_ARGUMENTS\n```").length - 1,
    2
  );
  assert.doesNotMatch(source, /^CODEX_ARGUMENTS.+$/m);
  assert.doesNotMatch(source, /```typescript/);
  assert.match(source, /\[--scope auto\|working-tree\|branch\].*\[focus \.\.\.\]/);
  assert.match(source, /Launch the review with one `Bash` call that has `run_in_background: true` and the description `Codex adversarial review`\./);
  assert.match(source, /the line `CODEX_ARGUMENTS` that ends it stands alone/);
  assert.match(source, /Hand the arguments to the command on stdin through the quoted heredoc shown below, not as a quoted word/);
  assert.match(source, /Do not read the background command's output or wait for completion in this turn/);
  assert.match(source, /Return the command stdout verbatim, exactly as-is/i);
  assert.match(source, /omit only progress lines framed with U\+2063.*Keep ordinary `\[codex\] ` lines in the answer/);
  assert.match(source, /git status --short --untracked-files=all/);
  assert.match(source, /git diff --shortstat/);
  assert.match(source, /Treat untracked files or directories as reviewable work/i);
  assert.match(source, /Recommend waiting only when the review is clearly tiny, roughly 1-2 files total/i);
  assert.match(source, /In every other case, including unclear size, recommend background/i);
  assert.match(source, /The companion script parses `--wait` and `--background`/i);
  assert.match(source, /Claude Code's `Bash\(..., run_in_background: true\)` is what actually detaches the run/i);
  assert.match(source, /When in doubt, run the review/i);
  // With the default scope and a clean working tree the companion reviews the branch against the
  // default branch; the old rule let Claude conclude from the clean tree that nothing was there.
  assert.match(source, /If it lists nothing and the arguments have no `--scope working-tree`, the review covers the branch against the repository's default branch instead/);
  assert.match(source, /A clean working tree alone never means that there is nothing to review/);
  // A foreground review got the Bash default of two minutes and no rule for what Claude Code does
  // then, which is to move the command to the background and return without the review.
  assert.match(source, /give that `Bash` call the longest `timeout` the tool allows/);
  assert.match(source, /^When the review outlasts the call:$/m);
  assert.match(source, /it holds no review yet. The review is still running: do not start it again, and do not watch it with commands of your own/);
  assert.match(source, /codex-companion.mjs" command-output --wait "<output file>"/);
  assert.match(source, /When the notification arrives, print the review with the same `command-output --wait` call/);
  assert.match(source, /it says so when Claude Code stopped the command before the review finished: pass that on, and do not start the review again/);
  // The background flow said what to do in the turn that starts the review, not when it ends.
  assert.match(source, /When Claude Code later reports that the command has finished, print its output with the `command-output --wait` call below and return what it prints verbatim/);
  assert.match(source, /\(Recommended\)/);
  assert.match(source, /uses the same review target selection as `\/codex:review`/i);
  assert.match(source, /supports working-tree review, branch review, `--base <ref>`, and `--commit <ref>`/i);
  assert.match(source, /argument-hint:.*--commit <ref>.*--effort </);
  assert.match(source, /does not support `--scope staged` or `--scope unstaged`/i);
  assert.match(source, /can still take extra focus text after the flags/i);
});

test("continue is not exposed as a user-facing command", () => {
  const commandFiles = fs.readdirSync(path.join(PLUGIN_ROOT, "commands")).sort();
  assert.deepEqual(commandFiles, [
    "adversarial-review.md",
    "ask.md",
    "cancel.md",
    "clear.md",
    "rescue.md",
    "result.md",
    "review.md",
    "setup.md",
    "status.md",
    "steer.md",
    "transfer.md",
    "undo.md"
  ]);
});

test("rescue command absorbs continue semantics", () => {
  const rescue = read("commands/rescue.md");
  const agent = read("agents/codex-rescue.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const runtimeSkill = read("skills/codex-cli-runtime/SKILL.md");

  assert.match(rescue, /The final user-visible response must be Codex's output verbatim/i);
  assert.match(rescue, /allowed-tools:\s*Bash\(node:\*\),\s*AskUserQuestion,\s*Agent/);
  // Regression for #234: `Skill(codex:rescue)` from the main agent recursed
  // because rescue.md named the routing with ambiguous prose ("Route this
  // request to the `codex:codex-rescue` subagent") while running under
  // `context: fork` — forked general-purpose subagents do not expose the
  // `Agent` tool, so the fork fell back to `Skill` and re-entered this
  // command. Pin the explicit transport and the inline (no-fork) execution.
  assert.match(rescue, /subagent_type: "codex:codex-rescue"/);
  assert.match(rescue, /do not call `Skill\(codex:codex-rescue\)`/i);
  assert.doesNotMatch(rescue, /^context:\s*fork\b/m);
  assert.match(rescue, /--background\|--wait/);
  assert.match(rescue, /--resume \[job-id\]\|--fresh\|--fork \[job-id\]/);
  assert.match(rescue, /--model <model>\]/);
  assert.doesNotMatch(rescue, /spark/);
  assert.match(rescue, /--effort <none\|minimal\|low\|medium\|high\|xhigh\|max\|ultra>/);
  assert.match(rescue, /task-resume-candidate --json/);
  assert.match(rescue, /AskUserQuestion/);
  assert.match(rescue, /Continue current Codex thread/);
  assert.match(rescue, /Start a new Codex thread/);
  assert.match(rescue, /run the `codex:codex-rescue` subagent in the background/i);
  assert.match(rescue, /default to foreground/i);
  assert.match(rescue, /Do not forward them to `task`/i);
  assert.match(rescue, /`--model` and `--effort` are runtime-selection flags/i);
  assert.match(rescue, /--sandbox <read-only\|workspace-write\|danger-full-access>/);
  assert.match(rescue, /Never add `--sandbox danger-full-access` unless the user asked for it/i);
  assert.match(rescue, /\[--network\] \[--allow-git\] \[--auto-review\]/);
  assert.match(rescue, /never add them unless the user asked for that access/i);
  assert.match(rescue, /Leave `--effort` unset unless the user explicitly asks for a specific reasoning effort/i);
  assert.match(rescue, /pass the name the user gave unchanged/i);
  assert.match(rescue, /If the request includes `--resume`, do not ask whether to continue/i);
  assert.match(rescue, /If the request includes `--fresh`, do not ask whether to continue/i);
  assert.match(rescue, /If the user chooses continue, add `--resume`/i);
  assert.match(rescue, /If the user chooses a new thread, add `--fresh`/i);
  assert.match(rescue, /thin forwarder only/i);
  assert.match(rescue, /Return the Codex companion stdout verbatim to the user/i);
  assert.match(rescue, /Do not paraphrase, summarize, rewrite, or add commentary before or after it/i);
  assert.match(rescue, /return that command's stdout as-is/i);
  assert.match(rescue, /Leave `--resume`, `--fresh` and `--fork` in the forwarded request/i);
  assert.match(agent, /--resume/);
  assert.match(agent, /--fresh/);
  assert.match(agent, /thin forwarding wrapper/i);
  // Whether the subagent runs in the foreground is not the forwarder's choice, and "prefer
  // background execution" named no way to do it: `task --background` returns a job id in place of
  // Codex's answer, and the Bash tool's own background mode is not covered by the waiting rules.
  assert.match(agent, /Do not add `--background` to `task` and do not use the `Bash` tool's `run_in_background`, however long the task looks/);
  assert.doesNotMatch(agent, /prefer background execution|prefer foreground/);
  assert.match(runtimeSkill, /Never add `--background` to `task` or use the `Bash` tool's `run_in_background` yourself/);
  // The body is the subagent's own prompt: what tells the main conversation when to use it is the
  // description, which lacked the limit the body gave.
  assert.match(agent, /^description: Proactively use when Claude Code is stuck.*Not for asks Claude can finish quickly on its own\./m);
  assert.doesNotMatch(agent, /Selection guidance/);
  // The forwarder takes everything from the request it is handed, so it starts without the
  // CLAUDE.md files, and with an effort of its own: the session's does not reach another model.
  assert.match(agent, /^effort: medium$/m);
  assert.match(agent, /^omitClaudeMd: true$/m);
  assert.doesNotMatch(agent, /^maxTurns:/m);
  // An interactive session starts every subagent in the background, so `--wait` and the foreground
  // default cannot hold there; the launch then returns no result, and the report comes later.
  assert.match(rescue, /Foreground and background are yours to choose only where the `Agent` tool has a `run_in_background` parameter/);
  assert.match(rescue, /If it returns saying that the subagent was launched or is running in the background, there is no result yet/);
  assert.match(rescue, /do not guess the result, do not wait or check with commands of your own, and do not start the subagent again/);
  assert.match(rescue, /A report that only says Codex is still running, or that there is no result yet, is not the result either/);
  // One rule for the task text, where "tighten it" and "preserve it as-is" stood side by side.
  assert.match(agent, /Keep everything the user asked for and every constraint they gave, apart from the routing flags you strip/);
  assert.match(runtimeSkill, /Keep everything the user asked for and every constraint they gave, apart from the routing flags you strip/);
  assert.doesNotMatch(agent, /Preserve the user's task text as-is/);
  assert.match(agent, /Use exactly one `Bash` call/i);
  assert.match(agent, /task --write <<'CODEX_TASK'\n<task text>\nCODEX_TASK/);
  assert.match(agent, /Never choose `--sandbox danger-full-access` yourself/i);
  assert.match(agent, /Pass `--network`, `--allow-git` and `--auto-review` through when the request includes them, and never add them yourself/i);
  assert.match(runtimeSkill, /quoted heredoc/i);
  assert.match(runtimeSkill, /Never add `--sandbox danger-full-access` on your own/i);
  assert.match(runtimeSkill, /`--network`, `--allow-git` or `--auto-review`, pass them through to `task` unchanged\. Never add them on your own/i);
  assert.match(rescue, /\[--goal\] \[--goal-budget <tokens>\] \[--speed <fast\|standard>\]/);
  assert.match(rescue, /\[--resume \[job-id\]\|--fresh\|--fork \[job-id\]\]/);
  assert.match(rescue, /If the request includes `--fork`, do not ask whether to continue/);
  assert.match(agent, /`--fork` means pass `--fork` with the task text and do not add `--resume-last`/);
  assert.match(runtimeSkill, /If the forwarded request includes `--fork`, pass `--fork` to `task`/);
  assert.match(agent, /Pass `--speed <fast\|standard>` through when the request includes it, and never add it yourself/);
  assert.match(runtimeSkill, /`--speed <fast\|standard>`, pass it through to `task` unchanged/);
  assert.match(agent, /Pass `--goal` and `--goal-budget <tokens>` through when the request includes them, and never add them yourself/);
  assert.match(runtimeSkill, /`--goal` or `--goal-budget <tokens>`, pass them through to `task` unchanged/);
  assert.match(agent, /Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own/i);
  assert.match(agent, /Do not call `review`, `adversarial-review`, `status`, `result`, or `cancel`/i);
  assert.match(agent, /Leave `--effort` unset unless the user explicitly requests a specific reasoning effort/i);
  assert.match(agent, /Leave model unset by default/i);
  assert.match(agent, /If the user asks for a concrete model name such as `gpt-6\.2-astra` or `gpt-6-luna`, pass it through with `--model`/i);
  assert.doesNotMatch(agent, /spark|gpt-5/);
  assert.match(agent, /Return the stdout of the `codex-companion` command exactly as-is/i);
  // A call that finishes within its wait shows the progress lines too; the forwarder returned them with the answer.
  assert.match(agent, /omit only progress lines framed with U\+2063.*Keep ordinary `\[codex\] ` lines in the answer/);
  assert.match(runtimeSkill, /omit only progress lines framed with U\+2063.*Keep ordinary `\[codex\] ` lines in the answer/);
  // A failed command's error says what to fix (a bad option value, a missing file), so it is passed on.
  assert.match(agent, /If the Bash call fails or Codex cannot be invoked, return the command's error output exactly as-is and nothing else/i);
  assert.match(runtimeSkill, /If the Bash call fails or Codex cannot be invoked, return the command's error output exactly as-is and nothing else/i);
  assert.doesNotMatch(agent, /return nothing/i);
  assert.doesNotMatch(runtimeSkill, /return nothing/i);
  assert.match(rescue, /When the command failed, the subagent returns its error output instead\. Show that to the user verbatim too/);
  assert.match(agent, /codex-prompting/);
  assert.match(agent, /only to shape the user's request into a better-structured Codex prompt before forwarding it: blocks around their words, not a shorter or reworded request/i);
  assert.match(agent, /Do not use that skill to inspect the repository, reason through the problem yourself, draft a solution, or do any independent work/i);
  assert.match(runtimeSkill, /only job is to invoke `task` once and return that stdout unchanged/i);
  assert.match(runtimeSkill, /Do not call `setup`, `review`, `adversarial-review`, `status`, `result`, or `cancel`/i);
  assert.match(runtimeSkill, /use the `codex-prompting` skill to shape the user's request into a block-structured Codex prompt before the single `task` call, keeping their words/i);
  assert.match(runtimeSkill, /That prompt drafting is the only Claude-side work allowed/i);
  assert.match(runtimeSkill, /Leave `--effort` unset unless the user explicitly requests a specific effort/i);
  assert.match(runtimeSkill, /Leave model unset by default/i);
  assert.doesNotMatch(runtimeSkill, /spark|gpt-5/);
  assert.match(runtimeSkill, /If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only/i);
  assert.match(runtimeSkill, /Strip it before calling `task`/i);
  assert.match(runtimeSkill, /`--effort`: accepted values are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`/i);
  assert.match(runtimeSkill, /Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own/i);
  assert.match(readme, /`codex:codex-rescue` subagent/i);
  assert.match(readme, /if you do not pass `--model` or `--effort`, Codex chooses its own defaults/i);
  assert.match(readme, /--model gpt-6\.2-astra --effort high/i);
  assert.match(readme, /the old `spark` shortcut is gone/i);
  assert.match(readme, /continue a previous Codex task/i);
  assert.match(readme, /### `\/codex:setup`/);
  assert.match(readme, /### `\/codex:review`/);
  assert.match(readme, /### `\/codex:adversarial-review`/);
  assert.match(readme, /uses the same review target selection as `\/codex:review`/i);
  assert.match(readme, /--base main challenge whether this was the right caching and retry design/);
  assert.match(readme, /### `\/codex:rescue`/);
  assert.match(readme, /### `\/codex:transfer`/);
  assert.match(readme, /### `\/codex:status`/);
  assert.match(readme, /### `\/codex:result`/);
  assert.match(readme, /### `\/codex:cancel`/);
});

test("rescue forwarder waits for a task that Claude Code moved to the background", () => {
  const agent = read("agents/codex-rescue.md");
  const runtimeSkill = read("skills/codex-cli-runtime/SKILL.md");

  // A run that outlasts the Bash call is moved to the background (after three minutes when the
  // subagent itself runs in the background of an interactive session), and the call returns
  // without the task's output. With no rule for that the forwarder watched the output file and
  // the process list with commands of its own, reported that there was no result yet, and once
  // left a loop that could not end:
  // `until ! tasklist | grep -qi codex`, while Codex's own Windows service keeps running.
  assert.match(agent, /Give that `Bash` call the longest `timeout` the tool allows/);
  assert.match(runtimeSkill, /Give the `task` call the longest `timeout` the `Bash` tool allows/);
  assert.match(agent, /^When the task outlasts the call:$/m);
  assert.match(agent, /has no result yet: do not report one, and do not start `task` again/);
  // Whether ending the turn is safe depends on what Claude Code says about the command: a
  // foreground subagent's command ends with its turn, a background subagent is told when it exits.
  assert.match(
    agent,
    /If it says the command is terminated when you give your final response, or tells you to wait for it before you reply, do not end your turn: the command or its result would not outlive it/
  );
  // Waiting and printing go through the companion, a `node` command like `task` itself. The shell
  // loop this used to be (`until tail ... | grep ...; do sleep 5; done`) needs the user's approval
  // for each of its parts, got no timeout, and was to be started again when it was moved to the
  // background as well, which left one poller running beside the next.
  assert.match(agent, /codex-companion\.mjs" command-output --wait "<output file>"/);
  assert.match(
    agent,
    /it answers `Still running` when that takes longer than one call may wait: run it again each time it does, one call after another and never two at once/
  );
  assert.equal(agent.match(/codex-companion\.mjs" command-output --wait "<output file>"/g)?.length, 2);
  assert.match(agent, /not with a loop of your own \(`until`, `while`, `tail`, `sleep`\)/);
  assert.doesNotMatch(agent, /until tail|grep -v/);
  assert.match(runtimeSkill, /with the `command-output` helper and no loop of your own/);
  assert.match(agent, /End your turn with one line saying that Codex is still running, and run nothing until that notification arrives/);
  assert.match(agent, /no `sleep`, no reading or polling of the output file, no process list, no job status and no watcher command/);
  // Where a subagent reports with a tool call, the caller takes one report: a forwarder that
  // reported "not finished yet" had its real result refused when the task ended.
  assert.match(
    agent,
    /That line is not the result: if you hand your result back with a tool call, do not make that call until you have the task's output/
  );
  // In an unattended session Claude Code stops a moved command at its background time limit, and
  // its notice can suggest starting the command again: that would run Codex's work a second time.
  assert.match(agent, /do not start `task` again, whatever a later notice suggests/);
  assert.match(agent, /it says so when Claude Code stopped the command before Codex finished: pass that on, and do not start `task` again/);
  // The README says where that limit applies, what the user then sees, and what raises the limit.
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\r\n/g, "\n");
  assert.match(
    readme,
    /In an unattended run \(`claude -p`, the Agent SDK, CI, a cloud session\) Claude Code v2\.1\.285 and later stops a command it has moved to the background 30 minutes after the move/
  );
  assert.match(readme, /A Codex task that needs longer ends there, and the rescue result says that Claude Code stopped it/);
  assert.match(readme, /set `BASH_DEFAULT_TIMEOUT_MS` to more than the task may take, in milliseconds/);
  // A rescue subagent in the background meets a second limit in `claude -p`, with a setting of its own.
  assert.match(readme, /With `--background` under `claude -p` a second limit applies/);
  assert.match(readme, /also set `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` to more than the task may take, or to `0` for no limit/);
  // The figures of those two limits, which the sentences above would pass with any number in them.
  assert.match(
    readme,
    /30 minutes after the move, or 10 minutes after it when `claude -p` got its prompt as text\. Versions 2\.1\.285 to 2\.1\.287 did so in every session\./
  );
  assert.match(
    readme,
    /above `1800000` \(`600000` in the text-prompt case\) it replaces that limit, and above `7200000` it also raises Claude Code's two-hour ceiling\./
  );
  assert.match(readme, /Claude Code waits at most 10 minutes for work that is still running in the background, then stops it and drops its result\./);
  assert.match(readme, /or to `0` for no limit \(Claude Code v2\.1\.182 or later\)\./);
  // The three minutes hold for a subagent in the background of an interactive session: elsewhere
  // the move comes at the call's timeout.
  assert.match(agent, /which can be three minutes when this subagent itself runs in the background of an interactive session\./);
  // An answer too long to show comes back as a preview and a file that still has the progress lines.
  assert.match(agent, /print that file once with `command-output "<saved file>"` and return what it prints/);
  assert.match(agent, /return the preview Claude Code shows, followed by one line saying that `\/codex:result` shows the whole answer/);
  // The ban on reading files and polling stays, with this one exception named beside it.
  assert.match(agent, /The one exception is a `task` command that Claude Code moved to the background/);
  assert.match(runtimeSkill, /The one exception is a `task` command that Claude Code moved to the background/);
  assert.match(runtimeSkill, /do not report one, do not run `task` again, and do not watch it with commands of your own/);
  assert.match(runtimeSkill, /the subagent's "When the task outlasts the call" rules/);
});

test("transfer, result, and cancel commands are exposed as deterministic runtime entrypoints", () => {
  const transfer = read("commands/transfer.md");
  const result = read("commands/result.md");
  const cancel = read("commands/cancel.md");
  const resultHandling = read("skills/codex-result-handling/SKILL.md");

  assert.match(transfer, /disable-model-invocation:\s*true/);
  assert.match(transfer, /^shell: bash$/m);
  assert.match(transfer, /```!\nnode "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/codex-companion\.mjs" transfer --args-stdin <<'CODEX_ARGUMENTS'\n\$ARGUMENTS\nCODEX_ARGUMENTS\n```/);
  assert.match(transfer, /codex resume <session-id>/);
  // The command runs while the slash command loads, for two minutes at most: a slow import is
  // moved to the background, and the output is then a notice of that and not the result.
  assert.match(transfer, /Do not run it again while it is, and do not watch it with commands of your own/);
  assert.match(transfer, /codex-companion\.mjs" command-output --wait "<output file>"/);
  assert.match(result, /disable-model-invocation:\s*true/);
  assert.match(result, /codex-companion\.mjs" result "\$ARGUMENTS"/);
  assert.match(cancel, /disable-model-invocation:\s*true/);
  const steer = read("commands/steer.md");
  assert.match(steer, /disable-model-invocation:\s*true/);
  assert.match(fs.readFileSync(path.join(ROOT, "README.md"), "utf8"), /### `\/codex:steer`/);
  assert.match(cancel, /codex-companion\.mjs" cancel "\$ARGUMENTS"/);
  assert.match(resultHandling, /do not turn a failed or incomplete Codex run into a Claude-side implementation attempt/i);
  assert.match(resultHandling, /if Codex was never successfully invoked, do not generate a substitute answer at all/i);
  // It told Claude to put review findings first by severity, which reads as leave to reorder the
  // output the review commands return verbatim.
  assert.match(resultHandling, /Where a command says to return the helper's output verbatim .* do that: nothing here is a reason to reorder, shorten or reword it/);
  assert.doesNotMatch(resultHandling, /present findings first/);
});

test("commands that take free text hand it to the companion on stdin", () => {
  // Claude Code puts what the user typed into a command's shell line as it is. Between the double
  // quotes of `ask "$ARGUMENTS"` a backtick, a `$(`, an unbalanced quote or a backslash at the end
  // made the line fail Claude Code's check, so the command never ran, and quoted words were
  // regrouped: `task-1 "keep it short"` reached the companion as the words `task-1 keep`, `it` and
  // `short`, so the first word no longer stood alone as a job id. A quoted heredoc passes every
  // character on. Putting a `$(cat <<...)` inside the quoted word instead does not work: Claude
  // Code refuses a command whose text comes from such a here-document.
  for (const name of ["ask", "steer", "transfer"]) {
    const source = read(`commands/${name}.md`);
    const block = [
      "```!",
      `node "\${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" ${name} --args-stdin <<'CODEX_ARGUMENTS'`,
      "$ARGUMENTS",
      "CODEX_ARGUMENTS",
      "```"
    ].join("\n");
    assert.ok(source.includes(`\n${block}\n`), `${name}.md hands the arguments to the companion on stdin`);
    assert.doesNotMatch(source, /"\$ARGUMENTS"/);
    assert.doesNotMatch(source, /\$\(cat/);
    // A heredoc is bash syntax. With `shell: bash` a machine without bash gets Claude Code's message
    // that the command needs it, in place of another shell's syntax error.
    assert.match(source, /^shell: bash$/m);
    assert.match(source, /^allowed-tools: Bash\(node:\*\)$/m);
  }
  // On Windows bash is Git Bash, which Claude Code itself runs without: the README has to say that
  // the plugin does not, for the rescue subagent as for the commands with a heredoc.
  assert.match(read("agents/codex-rescue.md"), /^tools: Bash$/m);
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\r\n/g, "\n");
  const requirements = readme.slice(readme.indexOf("\n## Requirements\n"), readme.indexOf("\n## Install\n"));
  assert.match(requirements, /^- \*\*On Windows, \[Git for Windows\]\(https:\/\/git-scm\.com\/downloads\/win\)\*\*$/m);
  assert.match(requirements, /rescue subagent.*Bash heredoc/i);
  for (const name of ["ask", "steer", "transfer", "review", "adversarial-review"]) {
    assert.ok(requirements.includes(`/codex:${name}`), `Bash requirement for ${name}`);
  }
  assert.match(requirements, /Without Bash, Claude Code stops .*ask.*steer.*transfer/);
});

test("internal docs use task terminology for rescue runs", () => {
  const runtimeSkill = read("skills/codex-cli-runtime/SKILL.md");
  const promptingSkill = read("skills/codex-prompting/SKILL.md");
  const promptRecipes = read("skills/codex-prompting/references/codex-prompt-recipes.md");

  assert.match(runtimeSkill, /codex-companion\.mjs" task \[flags\] <<'CODEX_TASK'/);
  assert.match(runtimeSkill, /Use `task` for every rescue request/i);
  assert.match(runtimeSkill, /task --resume-last/i);
  assert.match(promptingSkill, /Use `task` when the task is diagnosis/i);
  // The forwarder preloads this file only: it may not call the review commands or open the reference files.
  assert.match(promptingSkill, /The `codex:codex-rescue` subagent does not call them: it forwards to `task` only/);
  assert.doesNotMatch(promptingSkill, /Use built-in `review` or `adversarial-review` commands/);
  assert.match(promptingSkill, /the `codex:codex-rescue` subagent works from this file alone and does not open them/);
  for (const block of ["completeness_contract", "verification_loop", "missing_context_gating", "grounding_rules", "citation_rules", "action_safety", "dig_deeper_nudge", "research_mode", "default_follow_through_policy"]) {
    assert.ok(promptingSkill.includes(`\n- \`${block}\`: `), `${block} has no one-line description`);
  }
  assert.match(promptRecipes, /Codex task prompts/i);
  assert.match(promptRecipes, /Use these as starting templates for Codex task prompts/i);
  assert.match(promptRecipes, /## Diagnosis/);
  assert.match(promptRecipes, /## Narrow Fix/);
});

test("hooks keep session-end cleanup and stop gating enabled", () => {
  const source = read("hooks/hooks.json");
  assert.match(source, /SessionStart/);
  assert.match(source, /SessionEnd/);
  assert.match(source, /stop-review-gate-hook\.mjs/);
  assert.match(source, /session-lifecycle-hook\.mjs/);
});

test("stop-review task timeout leaves headroom under the Stop hook timeout", () => {
  const hookSource = read("scripts/stop-review-gate-hook.mjs");
  const hooks = JSON.parse(read("hooks/hooks.json"));
  const stopHook = hooks.hooks.Stop.flatMap((entry) => entry.hooks).find((hook) =>
    String(hook.command ?? "").includes("stop-review-gate-hook.mjs")
  );
  const hookTimeoutMs = Number(stopHook?.timeout) * 1000;
  const timeoutMatch = hookSource.match(/const STOP_REVIEW_TIMEOUT_MS = ([^;]+);/);
  assert.ok(timeoutMatch, "STOP_REVIEW_TIMEOUT_MS should be declared");
  assert.match(timeoutMatch[1], /^[\d\s.*+\-/()]+$/);
  const innerTimeoutMs = new Function(`return (${timeoutMatch[1]});`)();
  const timeoutMessageMatch = hookSource.match(/timed out after ([0-9]+) minutes/);

  assert.equal(Number.isFinite(hookTimeoutMs), true);
  assert.equal(hookTimeoutMs, 900000);
  assert.equal(Number.isFinite(innerTimeoutMs), true);
  assert.equal(innerTimeoutMs < hookTimeoutMs, true);
  assert.equal(hookTimeoutMs - innerTimeoutMs >= 30000, true);
  assert.equal(Number(timeoutMessageMatch?.[1]) * 60 * 1000, innerTimeoutMs);
});

test("setup command can offer Codex install and still points users to codex login", () => {
  const setup = read("commands/setup.md");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");

  assert.match(setup, /argument-hint:\s*'\[--enable-review-gate\|--disable-review-gate\] \[--review-gate-model <model\|default>\] \[--review-gate-effort <effort\|default>\] \[--review-gate-max-blocks <n>\] \[--windows-sandbox elevated\|unelevated\]'/);
  assert.match(setup, /AskUserQuestion/);
  assert.match(setup, /npm install -g @openai\/codex/);
  // The text report: it is written for the user, with the models and usage limits the JSON's
  // presentation rules never asked for, at a quarter of the JSON's size.
  assert.equal(setup.match(/codex-companion\.mjs" setup \$ARGUMENTS/g)?.length, 2);
  assert.doesNotMatch(setup, /--json/);
  assert.match(setup, /Present the final report to the user as the command printed it, with every section and line/);
  // The install offer goes by two lines of that report: keep them as the command reads them.
  assert.match(setup, /include a step that starts with `Install Codex with` and its `- npm:` line shows a version number/);
  const companion = fs.readFileSync(path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs"), "utf8");
  assert.match(companion, /nextSteps\.push\("Install Codex with `npm install -g @openai\/codex`\."\)/);
  assert.match(read("scripts/lib/render.mjs"), /`- npm: \$\{report\.npm\.detail\}`/);
  // Only the one install it offers runs without asking, not every npm command.
  assert.match(setup, /^allowed-tools: Bash\(node:\*\), Bash\(npm install -g @openai\/codex\), AskUserQuestion$/m);
  assert.match(readme, /!codex login/);
  assert.match(readme, /offer to install Codex for you/i);
  assert.match(readme, /\/codex:setup --enable-review-gate/);
  assert.match(readme, /\/codex:setup --disable-review-gate/);
});

test("the review commands pre-approve the git commands of their size estimate in one exact form each, not every git command", () => {
  for (const name of ["review", "adversarial-review"]) {
    const source = read(`commands/${name}.md`);
    const allowed = source.match(/^allowed-tools: (.*)$/m)?.[1] ?? "";
    const git = allowed.split(/,\s*/).filter((rule) => rule.startsWith("Bash(git"));
    // What the size estimate runs with nothing of the user's in it, and what finds the default branch.
    assert.deepEqual(git, [
      "Bash(git status --short --untracked-files=all)",
      "Bash(git diff --shortstat)",
      "Bash(git diff --shortstat --cached)",
      "Bash(git symbolic-ref --short refs/remotes/origin/HEAD)",
      "Bash(git branch --list main master trunk)"
    ]);
    for (const rule of git) {
      // A review changes nothing: a push, a reset or a commit asks first, like anywhere else. So
      // does a command that reads by its name and writes by its arguments, which a rule that ends
      // in a wildcard lets through: `git symbolic-ref HEAD <ref>`, `git diff --output=<file>`.
      assert.doesNotMatch(rule, /\*/, `${name}.md pre-approves ${rule}`);
      // The rule is of use only for the command as the text has Claude run it.
      assert.ok(source.includes(`\`${rule.slice("Bash(".length, -1)}\``), `${name}.md does not name the command of ${rule}`);
    }
    assert.match(source, /Run the git commands of this estimate the way they are written here, and no other git command/);
  }
});

test("the review commands say which ref the estimate of a branch review compares with", () => {
  for (const name of ["review", "adversarial-review"]) {
    const source = read(`commands/${name}.md`);
    // The ref the user named, or the default branch, which the text has to define: the commands
    // once used a placeholder that nothing explained.
    assert.match(
      source,
      /use `git diff --shortstat <ref>\.\.\.HEAD`, or `git diff --shortstat <default>\.\.\.HEAD` where no `--base` names a ref\./
    );
    assert.match(source, /`git symbolic-ref --short refs\/remotes\/origin\/HEAD` prints it as `origin\/<name>`, and `<default>` is that `<name>`\./);
    // What the companion does too (detectDefaultBranch): a clone made with `git clone -b <other>`
    // has the remote's default branch and no local one, and the bare name is no revision there.
    assert.match(
      source,
      /A clone can lack a local branch `<name>`: `git diff --shortstat <name>\.\.\.HEAD` then fails with `ambiguous argument`, and `<default>` is `origin\/<name>`, which the review compares with as well\./
    );
    // An origin/HEAD that outlived the branch it names, pruned on the remote: the companion goes
    // on to the usual names then, and the text had no next step once both comparisons failed.
    assert.match(
      source,
      /which the review compares with as well\. Where `git diff --shortstat origin\/<name>\.\.\.HEAD` fails the same way, `origin\/HEAD` names a branch that is gone: go on as where `git symbolic-ref` fails\. Where `git symbolic-ref` fails,/
    );
    // Without origin/HEAD, and then without any of the usual names: the estimate ends there,
    // with a recommendation, and no other git command is tried.
    assert.match(
      source,
      /Where `git symbolic-ref` fails, `<default>` is the first of `main`, `master` and `trunk` that `git branch --list main master trunk` lists\. Where it lists none of them either, the size is unclear: recommend background and look no further\./
    );
    // The companion looks on the remote for each name before the next (detectDefaultBranch), and
    // the estimate's one command lists local branches only: the text says where the two differ.
    assert.match(
      source,
      /The review itself looks for each of those names on the remote as well before it goes on to the next: it can find a default branch where none is listed here, or compare with the `origin\/<name>` of an earlier name than the branch listed\. The estimate only decides what to recommend\./
    );
    assert.match(source, /A clean working tree alone never means that there is nothing to review\./);
  }
});

test("clear command runs the companion and keeps active jobs", () => {
  const clear = read("commands/clear.md");
  assert.match(clear, /disable-model-invocation: true/);
  assert.match(clear, /argument-hint: '\[job-id\] \[--all-workspaces\] \[--archive-threads\|--delete-threads\]'/);
  assert.match(clear, /codex-companion\.mjs" clear "\$ARGUMENTS"/);
  assert.match(clear, /Running jobs are kept on purpose/);
  const status = read("commands/status.md");
  assert.match(status, /--all-workspaces/);
});

test("status command keeps what the CLI reports beside this session's job table", () => {
  const status = read("commands/status.md");
  // The table is for this session's runs; jobs elsewhere and the runtime and gate lines stay.
  assert.match(status, /Keep what the command output says beside those runs, unchanged and outside that table/);
  assert.match(status, /`Session runtime:` and `Review gate:` lines/);
  assert.match(status, /`Also running:` table of jobs in other sessions and repositories/);
  assert.match(status, /`\/codex:status --all-workspaces`/);
  assert.doesNotMatch(status, /extra prose outside the table/);
  // A --wait with a long --timeout-ms outlasts the two minutes the command gets while the slash
  // command loads, and what comes back is a notice that it was moved to the background.
  assert.match(status, /Do not run `status` again, and do not watch the wait with commands of your own/);
  assert.match(status, /codex-companion\.mjs" command-output --wait "<output file>"/);
});

test("skills and command docs name no retired models", () => {
  const files = [
    "agents/codex-rescue.md",
    ...fs.readdirSync(path.join(PLUGIN_ROOT, "commands")).map((name) => `commands/${name}`),
    "skills/codex-cli-runtime/SKILL.md",
    "skills/codex-result-handling/SKILL.md",
    "skills/codex-prompting/SKILL.md",
    ...fs.readdirSync(path.join(PLUGIN_ROOT, "skills/codex-prompting/references")).map(
      (name) => `skills/codex-prompting/references/${name}`
    )
  ];
  for (const file of files) {
    assert.doesNotMatch(read(file), /gpt-5|GPT-5|codex-spark|\bspark\b/, file);
  }
  assert.ok(!fs.existsSync(path.join(PLUGIN_ROOT, "skills/gpt-5-4-prompting")));
});

test("a command that runs its own shell line says what to do where Claude Code does not run it", () => {
  // With `disableSkillShellExecution` set, Claude Code puts a placeholder where the line's output
  // would be, and a command that only says "present the output as-is" presents the placeholder.
  const own = [];
  for (const name of fs.readdirSync(path.join(PLUGIN_ROOT, "commands")).sort()) {
    const source = read(`commands/${name}`);
    const runsItsOwnLine = /^(?:!`|```!)/m.test(source);
    const saysWhatToDo =
      /\nIf `\[shell command execution disabled by policy\]` stands where the command's output should be, the command did not run: this session does not run a slash command's own shell lines \(Claude Code's `disableSkillShellExecution` setting\)\. Say that in one sentence and stop\. There is no output to present, and do not run the command another way unless the user asks\.\n$/.test(
        source
      );
    assert.equal(saysWhatToDo, runsItsOwnLine, name);
    if (runsItsOwnLine) {
      own.push(name);
    }
  }
  assert.deepEqual(own, ["ask.md", "cancel.md", "clear.md", "result.md", "status.md", "steer.md", "transfer.md", "undo.md"]);
});
