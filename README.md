# Codex plugin for Claude Code

Use Codex from inside Claude Code for code reviews or to delegate tasks to Codex.

This plugin is for Claude Code users who want an easy way to start using Codex from the workflow
they already have.

## What You Get

- `/codex:review` for a normal read-only Codex review
- `/codex:adversarial-review` for a steerable challenge review
- `/codex:rescue`, `/codex:transfer`, `/codex:status`, `/codex:result`, `/codex:undo`, `/codex:ask`, `/codex:steer`, `/codex:cancel`, and `/codex:clear` to delegate work, hand off sessions, and manage background jobs

## Requirements

- **ChatGPT subscription (incl. Free) or OpenAI API key.**
  - Usage will contribute to your Codex usage limits. [Learn more](https://developers.openai.com/codex/pricing).
- **Node.js 18.18 or later**
- **On Windows, [Git for Windows](https://git-scm.com/downloads/win)**
  - Claude Code uses Git Bash for the Bash tool. The rescue subagent needs that tool, and `/codex:ask`, `/codex:steer`, `/codex:transfer`, `/codex:review` and `/codex:adversarial-review` pass arguments through a Bash heredoc. Without Bash, Claude Code stops `ask`, `steer` and `transfer` before they run. WSL needs nothing extra.

## Install

Add the marketplace in Claude Code:

```bash
/plugin marketplace add ykh09242/codex-plugin-cc
```

Install the plugin:

```bash
/plugin install codex@openai-codex
```

Reload plugins:

```bash
/reload-plugins
```

Then run:

```bash
/codex:setup
```

`/codex:setup` will tell you whether Codex is ready. If Codex is missing and npm is available, it can offer to install Codex for you.

If you prefer to install Codex yourself, use:

```bash
npm install -g @openai/codex
```

If Codex is installed but not logged in yet, run:

```bash
!codex login
```

After install, you should see:

- the slash commands listed below
- the `codex:codex-rescue` subagent in `/agents`

One simple first run is:

```bash
/codex:review --background
/codex:status
/codex:result
```

## Update

Claude Code does not update a plugin from this marketplace by itself. To get a new release, run this in a shell:

```bash
claude plugin update codex@openai-codex
```

or open `/plugin` in a session, pick the plugin on the **Installed** tab and choose **Update now**. Then run `/reload-plugins`, or start a new session. To have Claude Code update the plugin in the background from then on, turn auto-update on for `openai-codex` on the **Marketplaces** tab of `/plugin`.

If you added the marketplace from a folder on your machine (a checkout of this repository), Claude Code loads the plugin from that folder: pull the checkout and run `/reload-plugins`. `claude plugin update codex@openai-codex` then brings the version Claude Code shows in line with it.

A shared Codex runtime that was already running keeps the scripts it started with. The next command that needs it replaces it with one that runs the new scripts once nothing else counts on it (see [Does the plugin use a separate Codex runtime?](#does-the-plugin-use-a-separate-codex-runtime)). A runtime that version 1.5.2 or earlier started cannot make way like that: it stays, with its old scripts, until a session that ends in its repository stops it, or the machine restarts. [CHANGELOG.md](plugins/codex/CHANGELOG.md) lists what each release changed.

## Usage

### `/codex:review`

Runs a normal Codex review on your current work. It gives you the same quality of code review as running `/review` inside Codex directly.

> [!NOTE]
> Code review especially for multi-file changes might take a while. It's generally recommended to run it in the background.

Use it when you want:

- a review of your current uncommitted changes
- a review of your branch compared to a base branch like `main`
- a review of one existing commit, such as the last one you made

Use `--base <ref>` for branch review and `--commit <ref>` to review the changes one commit introduced. `--model <model>` picks the reviewing model for this run, ahead of the `review_model` in your Codex config. It also supports `--wait` and `--background`; a review that takes longer than Claude Code lets one command wait keeps running, and Claude shows it when it finishes. It is not steerable and does not take custom focus text. Use [`/codex:adversarial-review`](#codexadversarial-review) when you want to challenge a specific decision or risk area.

Examples:

```bash
/codex:review
/codex:review --base main
/codex:review --commit HEAD
/codex:review --background
```

Unknown options and `--effort` are rejected with an error instead of being passed along, so a typo such as `--bse main` does not quietly turn into a working-tree review.

This command is read-only and will not perform any changes. When run in the background you can use [`/codex:status`](#codexstatus) to check on the progress and [`/codex:cancel`](#codexcancel) to cancel the ongoing task.

### `/codex:adversarial-review`

Runs a **steerable** review that questions the chosen implementation and design.

It can be used to pressure-test assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

It uses the same review target selection as `/codex:review`, including `--base <ref>` for branch review and `--commit <ref>` for one commit.
It also supports `--wait`, `--background`, `--model` and `--effort`. Unlike `/codex:review`, it can take extra focus text after the flags.

A small change is put into the prompt as its diff; a larger one is summarized and Codex reads the diff itself. New files that git does not track yet are in no diff, so their content goes into the prompt either way while it fits the same size limit as the diff, and the ones that do not fit are listed for Codex to read directly.

Use it when you want:

- a review before shipping that challenges the direction, not just the code details
- review focused on design choices, tradeoffs, hidden assumptions, and alternative approaches
- pressure-testing around specific risk areas like auth, data loss, rollback, race conditions, or reliability

Examples:

```bash
/codex:adversarial-review
/codex:adversarial-review --base main challenge whether this was the right caching and retry design
/codex:adversarial-review --background look for race conditions and question the chosen approach
/codex:adversarial-review --commit HEAD~1 --effort high question the migration order
```

This command is read-only. It does not fix code.

### `/codex:rescue`

Hands a task to Codex through the `codex:codex-rescue` subagent.

Use it when you want Codex to:

- investigate a bug
- try a fix
- continue a previous Codex task
- take a faster or cheaper pass with a smaller model

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.
>
> In an interactive Claude Code session (terminal, desktop app, VS Code) the rescue subagent runs in the background whatever you pass: Claude says that Codex is working and shows the result when it arrives, so `--wait` does not hold the conversation there. `--wait` takes effect where Claude can wait for a subagent: `claude -p`, the Agent SDK, or a session started with `CLAUDE_CODE_FORK_SUBAGENT=0` or `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`.
>
> In an unattended run (`claude -p`, the Agent SDK, CI, a cloud session) Claude Code v2.1.285 and later stops a command it has moved to the background 30 minutes after the move, or 10 minutes after it when `claude -p` got its prompt as text. Versions 2.1.285 to 2.1.287 did so in every session. A Codex task that needs longer ends there, and the rescue result says that Claude Code stopped it. For a longer task, set `BASH_DEFAULT_TIMEOUT_MS` to more than the task may take, in milliseconds: above `1800000` (`600000` in the text-prompt case) it replaces that limit, and above `7200000` it also raises Claude Code's two-hour ceiling. With `--background` under `claude -p` a second limit applies, because the rescue subagent then runs in the background: once Claude has given its last answer, Claude Code waits at most 10 minutes for work that is still running in the background, then stops it and drops its result. For a task that takes longer, also set `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` to more than the task may take, or to `0` for no limit (Claude Code v2.1.182 or later). A rescue that Claude waits for, the default under `claude -p`, meets only the first limit.

It supports `--background`, `--wait`, `--resume`, `--fresh`, `--fork`, `--sandbox`, `--network`, `--allow-git`, `--auto-review`, `--goal`, `--goal-budget`, `--speed`, `--plan`, `--keep-processes`, `--image`, `--permissions`, `--output-schema` and `--reasoning-summary`. If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest rescue thread for this repo.

Examples:

```bash
/codex:rescue investigate why the tests started failing
/codex:rescue fix the failing test with the smallest safe patch
/codex:rescue --resume apply the top fix from the last run
/codex:rescue --fork try the fix in the parser instead of the caller
/codex:rescue --resume task-abc123 also cover the empty-input case
/codex:rescue --model gpt-6.2-astra --effort high trace the flaky integration test across services
/codex:rescue --model gpt-6-luna fix the typo in the error message
/codex:rescue --background investigate the regression
/codex:rescue --network update the lockfile and run the tests
/codex:rescue --allow-git commit the fix on a new branch
/codex:rescue --auto-review fix the build and commit it
/codex:rescue --sandbox danger-full-access commit the fix and push the branch
/codex:rescue --background --goal --goal-budget 500k make every test in packages/api pass
/codex:rescue --speed fast fix the failing lint step
/codex:rescue --plan move the session store from files to Redis
/codex:rescue --image screenshots/settings.png the save button overlaps the footer on narrow screens
```

You can also just ask for a task to be delegated to Codex:

```text
Ask Codex to redesign the database connection to be more resilient.
```

**Notes:**

- if you do not pass `--model` or `--effort`, Codex chooses its own defaults (currently `gpt-6.2-sol`). Pass any model your Codex offers, such as `gpt-6.2-astra` for demanding work or `gpt-6-luna` for a fast, inexpensive pass; [`/codex:setup`](#codexsetup) lists what your account can use and the reasoning efforts each model takes.
- `--model` and `--effort` are checked against Codex's model list before anything starts, so a misspelled model or an effort the model does not take (such as `ultra` on `gpt-6-luna`) stops at once with the valid choices. Beyond the levels Codex names (`none` to `ultra`, and `persistent`), `--effort` takes any level a model lists. When Codex cannot list models (an older Codex) or your config selects another `model_provider` (a local server, a gateway, Bedrock), whose models Codex's list does not cover, the values are passed through unchecked.
- when Codex is retiring the model a run uses, or reports a deprecated or broken setting, the result ends with a `Codex warnings:` list.
- the old `spark` shortcut is gone: `gpt-5.3-codex-spark` was retired, so `--model spark` now stops with a pointer to a current model instead of starting a run that would fail.
- follow-up rescue requests can continue the latest Codex task in the repo
- `--resume <job-id>` continues a particular rescue job and `--fork <job-id>` copies its thread. Put the id or a unique prefix immediately after the flag. You can select a job from another Claude Code session in the same repository. Use `/codex:status` to find the id. If any job is running on the thread, steer it or fork it. If another session still has commands running there with `--keep-processes`, use `--fork` or wait until they stop. Clearing a job's history leaves its session responsible for stopping its kept commands.
- To change permissions, for example with `--resume <job-id> --write`, the plugin checks the effective profile and approval policy and tries to reopen the thread if needed. If it cannot verify the requested access, it stops before the next turn. Use `--fork` if another client is holding the thread open. Without `--model`, a resume keeps the thread's model. If the model catalog omits it, Codex checks the requested effort and speed.
- `--fork` copies the latest rescue thread, with everything Codex has read and done there, into a new thread and runs your prompt in the copy, so you can try a different approach while the original thread stays as it was. It keeps the original run's model unless you pass `--model`. It also works while that job is still running: the copy gets the work so far, and the job keeps going. A later `--resume` continues the copy, the newest rescue thread.
- rescue runs in Codex's `workspace-write` sandbox by default (`read-only` when you only ask for diagnosis). Pass `--sandbox <read-only|workspace-write|danger-full-access>` to choose it yourself. `workspace-write` keeps `.git` read-only and the network off. Instead of dropping every protection with `danger-full-access`, you can open just what the task needs:
  - `--network` turns the network on and keeps the rest of the sandbox, for a task that has to install packages or fetch something.
  - `--allow-git` lets Codex write the repository's `.git` (in a worktree, its own git folder and the shared one), so it can commit, with the network still off. Git hooks live there too and run outside the sandbox later, so use it only for tasks you trust.
  - `--auto-review` lets Codex ask to go past its sandbox (a command that needs the network or `.git`, a file outside the workspace), and Codex's reviewer agent approves or denies each request instead of you. The result ends with an `Auto-review decisions:` list of what was asked, the verdict, its risk level and the reason. Reviews use your Codex usage too.
  - `danger-full-access` still lifts every restriction; it cannot be combined with these flags.
  - `--permissions <profile>` runs the task under a Codex permission profile instead of a sandbox mode: one of the built-ins (`:read-only`, `:workspace`, `:danger-full-access`, which can be named without the colon) or a `[permissions.<name>]` table of your Codex `config.toml`, which can say exactly which folders Codex may write and which hosts it may reach. The profile decides file and network access, so `--sandbox`, `--network` and `--allow-git` cannot be combined with it, and `--write` changes nothing. An unknown profile, or one your Codex requirements forbid, stops before the run starts with the list Codex offers, and `/codex:setup` lists them too. `/codex:status` shows `Permissions: <profile>` for the job, as Codex resolved the name. A profile of your own named like a built-in one without its colon (`read-only`) is your profile, not the built-in: its run records what it changed, like any run that may write. Codex wants `default_permissions` set in a config that defines its own profiles, and warns that the config is invalid otherwise.
- when Codex asks for an approval or a form in the middle of a run (without `--auto-review`), the plugin declines it, the way you would by pressing "no", and Codex carries on.
- when Codex asks you a question in the middle of a run (it does in plan mode), nobody can answer it then, so the plugin tells Codex to go with the option it recommends and say what it assumed. The result ends with a `Questions from Codex:` list of those questions and their options, and of any Codex ends its answer with; answer them with `/codex:rescue --resume <job-id> <your answers>`.
- when Codex edits files, the result ends with a `Files changed by Codex:` list (`A` added, `M` modified, `D` deleted, `R` moved). In a Git repository a run that can write also lists the files its shell commands changed, and `/codex:result <job> --diff` shows the patch (see [`/codex:result`](#codexresult)). Outside a Git repository `--diff` shows Codex's own diff of the edits it made with its patch tool, without the ones its shell commands made.
- `--speed fast` runs the task on the model's Fast tier (quicker, and it uses more of your Codex usage), and `--speed standard` on the regular one, which matters for models that run fast by default. `/codex:setup` lists the speeds each model offers, an unknown speed stops before the run starts, and status and results show the speed next to the model. It applies to this run only; with `--goal` it stays on the goal's thread so every turn Codex starts uses it.
- `--image <file>` sends a screenshot, mockup or diagram (PNG, JPEG, GIF or WebP) to Codex with the prompt; repeat it for several images. Paths are relative to the current directory.
- `--output-schema <file>` makes Codex answer with JSON that follows the JSON Schema in the file, for answers a script or a later step reads: the result is the indented JSON, and `--json` adds it parsed as `structuredOutput`. Codex asks the model for it in strict mode, so every object in the schema needs `"additionalProperties": false` and all of its properties listed in `required`. If the answer still is not JSON, the result keeps it and says so (`structuredOutputError`). It shapes one turn's answer, so it cannot be combined with `--plan` or `--goal`, and `/codex:status` shows `Output schema: <file>`.
- `--reasoning-summary <auto|concise|detailed|none>` asks Codex for a summary of the model's reasoning at that level, and the result shows it under `Reasoning:` after the answer (it is always in `--json` as `reasoningSummary`). `none` turns the summary off. Codex keeps the level for the thread's later turns too, as it does the model and effort.
- commands Codex starts in the background (a dev server, a file watcher) keep running after its turn ends, in the Codex runtime this Claude Code session shares. When a run ends, the plugin stops the ones it left and the result lists them under `Stopped the background processes Codex left running:`. Pass `--keep-processes` to leave them running instead (for "start the dev server" tasks); the result lists them, and they stop when the Claude Code session that ran the task ends. Another session in the same repository that ends first leaves them, and the runtime they run in, alone. A task that starts while another job's turn holds the shared runtime runs in a Codex runtime of its own, which stops with the task: `/codex:ask`, `/codex:steer` and `/codex:cancel` reach it there as usual, but its background commands cannot outlive it, so run a "start the dev server" task when no other job is running.
- when one of your Codex hooks blocks something Codex was about to do (a `PreToolUse` hook that refuses a command, say), stops it, or fails, the job's log records it as it happens and the result ends with a `Codex hooks that blocked, stopped or failed:` list of the event, what the hook said and its config file. Hooks that ran without objection are left out.
- when a long run fills Codex's context window, Codex compacts the conversation and goes on from a summary of it. The log records each compaction, and the result says how many times it happened, since details from before it may be missing from what Codex remembers.
- `--plan` runs the task in Codex's plan mode: Codex explores the code without editing it (the run is read-only unless you pass `--write` or `--sandbox`), may ask you questions, and answers with a proposed plan instead of a change. The result is the plan, followed by `To carry out this plan: /codex:rescue --resume --write ...`; resuming the thread takes Codex out of plan mode, so it carries the plan out with everything it learned. `/codex:status` shows `Mode: plan` for these jobs. It cannot be combined with `--goal`.
- `--goal` makes the task a Codex goal: instead of stopping after one answer, Codex keeps starting new turns until it marks the goal complete, or blocked when it cannot make progress on its own. `--goal-budget <tokens>` (such as `500k` or `2m`) caps what it may spend and implies `--goal`; without it the goal runs until it is done, blocked or your Codex usage limit stops it. The task text is the goal's objective, which Codex limits to 4,000 characters: a longer one is refused before anything starts, so put long instructions in a file the objective names. The result ends with a `Goal:` line that says how it ended, after how many turns and with how many tokens, `/codex:status` shows the goal's status and tokens while it runs, `/codex:steer` can redirect it, and `/codex:cancel` pauses the goal before it stops the turn, so Codex starts no more turns. Use it in the background for long work.

#### Collecting a delegated task

Claude can select `codex:codex-rescue` from a natural-language request or call it with a brief. Give it the scope, constraints, checks and expected output. The forwarding agent starts one foreground `task` command. Claude Code schedules the agent and its Bash calls independently. An agent may report that it is waiting, receive a notification and resume under the same agent ID. Both returns can have hooks and a `completed` notification. Count plugin jobs by workspace and full `task-…` ID. The Bash task ID, Claude agent ID and Codex thread ID each describe something different.

The forwarding agent uses `task --job-receipt`. When the foreground job registers, the companion writes `Codex job ID: <full task ID>` as the first line of stdout. The agent keeps this line above the answer, including a fixed string or JSON answer, and with errors after registration. A new job on a resumed thread gets its own ID. Direct calls without this flag, `--json`, detached launches and the stored answer keep their existing formats. For machine-readable answers use `task --json` or `result <job-id> --json`.

The receipt identifies an attempt. Verify its origin against the original invocation before acting on it. An answer can quote IDs and the host can omit or truncate a report. If you cannot establish which job ran, leave the outcome unresolved. Never reconstruct a job ID from a request ID or select a job by recency.

The agent collects a moved command through `command-output --wait` on the file Claude named. A waiting message is provisional. If delivery is interrupted, the caller can use `/codex:status <job-id> --wait` and then `/codex:result <job-id>`. Never rerun a write because a notification or result is missing. Check the saved job, the log and the working tree first. After a context reset, use the full ID in the original workspace and plugin data directory. Verify `workspaceRoot` because explicit IDs can also resolve across workspaces.

For callers using the companion directly, a detached launch returns its ID immediately. Pin the ID before waiting. These examples use Bash in the project's directory.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task --background --write --request-id issue-314-try-1 --prompt-file brief.md --json
# Set job_id to the full jobId from the launch response before continuing.
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" status "${job_id:?}" --wait --json
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" result "${job_id:?}" --json
```

- `--request-id` is optional. Supply one unique caller ID per intended attempt, up to 128 ASCII letters, digits, dots, underscores or hyphens starting with a letter or digit. Reusing it in the same workspace, even with different text or from another Claude session, refuses a second launch. The command exits 1 and names the original job on stderr. With `--json` stdout contains `{ "jobId": "task-…", "duplicate": true }`. An interrupted launch can leave a reservation without a usable result. Check it before authorizing new work. Protection lasts while the plugin retains the job or its files. History cleanup, a different plugin data directory or a different worktree can remove that protection. Keep a durable record of consumed job IDs in the caller. Identical prompts alone never imply the same request.
- Paths that resolve to the same workspace share the request guard, including directory junctions outside Git. If older versions split the history across aliases, job commands consult those records together. Use a job ID if more than one active job matches. An existing alias keeps its review gate settings. No history files are migrated.
- A foreground `task --json` returns `jobId`, `threadId` and `turnId` with its existing numeric `status`. If a registered run throws, the error response includes `status: 1`, `jobId`, `errorMessage` and any known thread and turn IDs. Unknown IDs are null. The command still writes the error to stderr and exits 1. Validation errors before registration can have no JSON output.
- Under Claude Code the plain command also includes the job ID in framed progress when `CLAUDE_PID` is present. For active jobs, inspect `status --json` for `job.status`, `phase`, timestamps and progress. A timed-out JSON wait exits 1 with `waitTimedOut: true`. Keep waiting on that ID.
- In `result --json`, inspect `job.status` (`completed`, `failed` or `cancelled`), `job.errorMessage`, `job.sessionId` (Claude), `threadId` (Codex), `turnId`, `startedAt` and `completedAt`. The lookup can succeed for a failed job. `storedJob.result` can be missing after an abrupt stop or a recording failure. A partial answer or a missing result warrants inspection. Never infer that files are unchanged. A worker killed mid-write may leave no undo snapshot.
- When available, `storedJob.result` contains `rawOutput`, `touchedFiles`, `fileChanges`, `warnings`, `backgroundProcesses` and `tokenUsage`. Use `result <job-id> --diff` for the saved patch and `undo <job-id> --dry-run` for recovery options. The process report describes what Codex saw at the end of the run. It is not a live inventory.
- Process the final result once per job even if delivery repeats. Successful execution alone says nothing about test success or acceptance. For a machine-readable account of checks, failures and unverified items, request those fields with `--output-schema` and check `structuredOutput` and `structuredOutputError`. Review the diff and rerun the checks independently. A correction via `--resume <job-id>` starts a new job on the same thread and needs its own request ID if using this guard. Use a separate worktree for overlapping writers.

### `/codex:transfer`

Creates a persistent Codex thread from the current Claude Code session and prints a `codex resume <session-id>` command.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that same context directly in Codex.

Examples:

```bash
/codex:transfer
/codex:transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
/codex:transfer --source "C:/Users/Dev Name/.claude/projects/-work-repo/session.jsonl"
```

The plugin's existing `SessionStart` hook supplies the current transcript path automatically; `--source` is available as a manual override. The transfer uses Codex's external-agent session importer, so it follows the same conversion rules as importing Claude history in the Codex App and creates visible turns that can be continued in the App or TUI. The source must be under `~/.claude/projects`, and older Codex versions that do not expose session import must be upgraded before using this command.

The thread comes from the result of the import itself. Transferring a session Codex already has gives you the thread of the earlier transfer and says that nothing new was imported, and an import Codex refuses reports its stage and reason.

### `/codex:status`

Shows running and recent Codex jobs for the current repository.
Job records are kept per repository (per worktree), and they outlast the Claude Code session that started them: a session's end stops its running jobs and records them as cancelled, and a session you resume still has its jobs to show, undo and continue. `/codex:clear` removes them. Below this repository's jobs, an `Also running:` table lists the jobs running in other repositories and the ones another Claude session started in this repository, and a line counts the other repositories' jobs. `--all-workspaces` lists the jobs of every repository the plugin has run in, including folders that no longer exist.
For a rescue job, status also shows how far Codex got through its plan: `plan 2/5` in the table, `Plan: 2 of 5 steps done, now: <step>` in the details, and the whole checklist when you ask for one job. Rescue runs turn on Codex's `update_plan` tool for this (Codex leaves it off by default); set `tools.update_plan.enabled = false` in your Codex config to keep it off.

Examples:

```bash
/codex:status
/codex:status task-abc123
/codex:status task-abc123 --wait
/codex:status --all-workspaces
```

With a job ID, `--wait` waits for that job to finish before it reports. By default the wait lasts up to 100 seconds. It follows `BASH_DEFAULT_TIMEOUT_MS` with a margin, capped at 160 seconds when `CLAUDE_PID` is present and four minutes elsewhere. This keeps a helper below the three-minute point when an interactive background agent's Bash call can itself move to the background. Use `--timeout-ms <ms>` to choose a different wait. If the job is still running, wait again with the same ID.

Use it to:

- check progress on background work
- see the latest completed job
- confirm whether a task is still running
- see which model and reasoning effort a job ran with and how many tokens it used

Each job lists `Model:` (the model Codex resolved for the run, including your `config.toml` default, or the model it switched to if Codex rerouted the run, plus the reasoning effort when you or your config set one) and, once it finishes, `Tokens:`. A resumed thread counts only the tokens of that run, not its earlier turns. For `/codex:review` the model is your `review_model` when you set one; Codex does not report the effort the built-in reviewer used, so none is shown.

While a review or a task runs in the foreground, the plugin writes progress lines (`[codex] ...`) to stderr. In a terminal you get every one of them. Elsewhere they are read afterwards, all of them: Claude Code's Bash tool hands them to Claude together with the answer, and the lines about single commands and file changes of a long run could push the answer out of what Claude is shown. So without a terminal the plugin writes the steps of the run (thread, turn, plan, warnings, errors) and a line about what Codex is doing at most every 30 seconds. The job's log has every line either way, and `/codex:status` shows the latest ones. Set `CODEX_COMPANION_PROGRESS=all` to get every line on stderr everywhere.

### `/codex:result`

Shows the final stored Codex output for a finished job.
When available, it also includes the Codex session ID so you can reopen that run directly in Codex with `codex resume <session-id>`, and the model, effort and tokens of the run.

Examples:

```bash
/codex:result
/codex:result task-abc123
/codex:result task-abc123 --diff
```

For a rescue run that could write files in a Git repository, the plugin compares the working tree before and after the run, so `Files changed by Codex:` also lists the files Codex changed with shell commands (a formatter, `sed`, a code generator), not only the ones it edited with its patch tool. Ignored files only show up when Codex edited them with its patch tool. The comparison covers the whole working tree, so edits someone else makes in the repository during the run show up too. `--diff` prints the patch of those changes. The plugin builds the snapshots in a temporary index, so your index, stash and branches stay as they are. In a folder that is not a Git repository there is nothing to compare with, so the plugin keeps the diff Codex itself reports for the edits it made with its patch tool, and `--diff` says that changes made by shell commands are not in it.

A job id works from any repository: when it is not in the current one, `/codex:result`, `/codex:status`, `/codex:undo`, `/codex:ask`, `/codex:steer` and `/codex:cancel` look it up in the repository that recorded it.

### `/codex:undo`

For a finished rescue job that could write in a Git repository, undo restores earlier versions of edited or deleted files and removes new files. It compares the current files with the end of the job and skips later edits. For a move, undo checks that the original file has been restored before it removes the destination. You can retry after correcting a problem such as a missing backup.

A writable Git rescue asks Codex to use its native patch tool for text edits, including new files. Default undo uses the edits Codex reported. If a file notification is missing, a new file can still qualify when the requested turn's own patch alone reproduces its path, Git mode and contents from the starting snapshot. If a deleted source could indicate a move, undo skips this inference.

Shell writes and generated files can appear in the diff without a reported edit or patch. They stay in place by default because another person could have written them during the run. Check `/codex:undo <job> --all --dry-run` before choosing `/codex:undo <job> --all`. Existing backups keep their original decisions.

Where Codex supplied a patch, the plugin checks whether it accounts for the reported file's contents. If the patch is missing, undo warns that it can only use the reported paths. **Undo can then revert concurrent edits in the same file.** Check `/codex:result <job> --diff` before proceeding.

Even with `--all`, undo skips files when patch verification fails, Git index flags may have hidden changes, or an apparent addition may have existed under an ignore rule. This last safeguard also applies to additions in older backups that did not record ignored paths.

New backups include a checksum of each saved file. Undo skips a missing or damaged backup and reports the affected path. Older backups have no checksum. Git may describe a rewritten move as a deletion and an addition. When the original cannot be restored, `--all` can leave unreported additions in place to preserve the only remaining copy. Check the reported paths before retrying.

If undo has to roll back a directory it already restored, an editor may still have those files open. The failure report gives the location of any preserved copies. Check them for later edits before clearing the job, which can remove copies in its undo backup.

Undo also adds a note to the job's Codex thread that the changes were undone, without starting a turn, so a later `/codex:rescue --resume` does not build on edits that are gone. Without a job id it undoes this session's latest finished rescue job that has changes left to undo. `--dry-run` shows what it would put back and leave alone, and changes nothing.

Examples:

```bash
/codex:undo
/codex:undo --dry-run
/codex:undo task-abc123
/codex:undo task-abc123 --all
```

### `/codex:cancel`

Cancels an active background Codex job. It also stops the commands the job started in the background (a dev server, a watcher), which would otherwise keep running until the Claude Code session ends, and takes the messages still queued for the job with `/codex:steer --queue` off its thread, listing them: Codex keeps a stopped turn's queue, and would start those messages on its own the next time the thread is resumed.

`/codex:cancel` acts on the job's own thread. What the subagents Codex started for the job left running on threads of their own is stopped by the job's worker, if it gets to them as it ends after the interrupt, and the cancel itself does not interrupt a subagent's turn that still runs. The shared runtime does that as the worker stops, where Codex had not reported the job's turn as ended by then. A session's end that leaves the shared runtime running for another session acts on the job's own thread too.

Examples:

```bash
/codex:cancel
/codex:cancel task-abc123
```

A run in the foreground stops with the command that runs it. When that command is stopped (you press Esc, or Claude Code ends it at a timeout or with the subagent or session that ran it), the shared Codex runtime sees that nobody follows the turn any more and stops it the way `/codex:cancel` does: it pauses a goal, takes the queued messages off the thread, interrupts the turn and stops the commands the turn left running in the background. Here the subagents Codex started for the turn go with it as well: a subagent's turn that still runs is interrupted, also when the run's own turn was already over and the run was waiting for that subagent, and the commands left running in the background on a subagent's thread are stopped when that subagent's turn or the run's own was stopped. `/codex:status` lists such a job as failed, because the command never recorded a result.

### `/codex:steer`

Use the full job ID when several jobs share a project. If the job ends or another job takes over its thread while the command is connecting, check the current owner before sending further instructions. If `--send-now` loses the reply after sending a message, delivery is uncertain and the plugin does not automatically requeue it. A reply can also be lost while putting a refused message back. Check the queue, the turn and the working tree before deciding whether to send it again.

If a queued follow-up is neither confirmed to have started nor removed within 30 seconds after the previous turn ends, the job reports an unconfirmed failure. The earlier answer may still be available. Check the thread and queue before retrying, since Codex may already have acted on the message.

If a queue change succeeds and refreshing the list fails, the CLI keeps the receipt. A `warning` in the JSON means `queued` is an estimate. Run `--queued` again before using a position from that list.

Sends new instructions to a background rescue job while it runs, without starting over. Codex reads the message at its next step, keeps what it has done so far, and the job's log records the message. Without a job id it steers this session's only active job; a message to a job that already finished is refused.

With `--queue` the message waits instead: Codex finishes the turn it is on, then starts a new turn with your message on the same thread, and the job keeps running until that turn ends; its result is that turn's answer. Use it for a next step ("then also update the docs") rather than a change of course. It does not apply to `--goal` jobs, which start their own turns. `/codex:steer --queued` lists the messages waiting on the job, numbered in the order Codex starts them, and `/codex:steer --unqueue <number>` takes one off before Codex starts it (`--unqueue all` takes them all); the job then ends after the messages that are left, and its log records what was removed. `/codex:steer --edit <number> <message>` rewrites a waiting message before Codex gets to it. `/codex:steer --send-now <number>` takes a waiting message off the queue and sends it into the turn that is running instead, as a plain `/codex:steer` would, for when it should not wait after all (`--send-now all` sends them all, in order). A message is sent by the one command that took it off the queue: a second `--send-now` or an `--unqueue` of the same message reports that it is no longer queued, and a message Codex will not take into the turn goes back to the end of the queue. Codex itself starts a queued message as a turn of its own only once the thread is idle, so sending it into the running turn is how it gets to Codex now without stopping the work in progress.

`--model <model>`, `--effort <effort>` and `--speed <fast|standard>` change how the job's Codex works from here on, with or without a message: raise the effort when it struggles, or switch to a faster model or speed for routine work. The plugin checks the change against the models your account offers first, as `/codex:rescue` does. Codex uses the new settings for the turns it starts next (a `--goal` job's next turn, a `--queue` follow-up). It changes the turn that is already running only when Codex's `step_model_switching` feature (under development, off by default) is on; otherwise the output says that the running turn keeps its settings. A one-turn job then needs a follow-up to use them, such as `/codex:steer --effort high --queue now fix the failing test`. The two changes take or fail on their own, and the output says which did. The job's status and result show the settings its turns ran with: a change that only reached the next turns shows once such a turn starts, and when none does, the result names the settings the thread's next turn (a `--resume`) will use. The job's log records each change.

Examples:

```bash
/codex:steer also update the README
/codex:steer task-abc123 leave the public API as it is
/codex:steer --queue when you are done, add a changelog entry
/codex:steer --queued
/codex:steer --unqueue 2
/codex:steer --edit 1 then also update the changelog
/codex:steer --send-now 2
/codex:steer --effort high
/codex:steer task-abc123 --model gpt-6.2-astra --speed fast --queue now write the tests
```

### `/codex:ask`

Asks a rescue job a side question, such as what it is doing now or why it chose a fix, and shows Codex's answer. Codex answers from everything the job's thread holds, including a turn that is still running, but the question and the answer are not added to the thread: a running job keeps going undisturbed, and a later `--resume` does not see them. Without a job id it asks this session's running rescue job, or its latest finished one. Codex answers in words only; if it tries to run a tool to find out, the answer says so. Each question uses a little of your Codex usage.

Examples:

```bash
/codex:ask what are you working on right now?
/codex:ask task-abc123 why did you change the retry logic instead of the timeout?
```

### `/codex:clear`

Removes finished job records and their logs. Running and queued jobs are always kept.

- With no arguments it clears the current repository, including finished jobs recorded under older aliases of the same worktree.
- `--all-workspaces` clears every repository, and also drops the plugin state of folders that no longer exist.
- A job id clears just that job, from any repository.
- `--archive-threads` also archives the Codex threads of cleared rescue tasks, so they leave `codex resume`'s list. A thread that a kept job still uses is left alone. Review threads are not kept by Codex, so there is nothing to archive for them.
- `--delete-threads` deletes those threads instead, with their history, for good: `codex unarchive` cannot bring them back. The same threads are left alone. A thread another running Codex has open (another Claude Code session, a `codex` window) cannot be deleted until that Codex closes it; the report names any it could not delete. A job whose thread could not be archived or deleted stays in the list, so the same command can be run again once the thread is free.

Examples:

```bash
/codex:clear
/codex:clear --all-workspaces --archive-threads
/codex:clear --delete-threads
/codex:clear task-abc123
```

### `/codex:setup`

Checks whether Codex is installed and authenticated.
If Codex is missing and npm is available, it can offer to install Codex for you.
Run it from anywhere in the repository: it asks Codex about the repository's root, where rescue runs start, so the profiles, hooks, features and MCP servers it lists are the ones a run gets.
When you are logged in, it also shows how much of your Codex usage limits you have used and when each window resets. Accounts or Codex versions that do not report limits show them as not available.

It also lists the models Codex offers your account with the reasoning efforts each one takes (`*` marks the model's default) and the speeds it runs at, and warns when the `model` or `review_model` in your Codex config, or the review gate's pinned model, is one Codex no longer offers or is retiring.

It checks the MCP servers Codex is configured with, its own and its plugins', by starting them the way a run does: each one shows as ready with its tool count, failed to start with the reason, disabled, or needing a login, with the `!codex mcp login <name>` command to run. A broken server otherwise only shows up as a warning in the middle of a run. A server that only the repository's own `.codex/config.toml` adds is listed as set by the folder: Codex starts it with a run there, so setup does not check it. Last, it lists the permission profiles [`/codex:rescue --permissions`](#codexrescue) can name in this folder.

It also lists the hooks Codex loads for the folder (from your `hooks.json` files, `config.toml`, the project's `.codex/` and Codex plugins) with what each one runs and whether Codex runs it. Codex skips a hook until you have reviewed and trusted it, and again after it changes; a rescue run has nobody to ask, so such a hook silently does nothing there. Setup marks those hooks and tells you to review them with `/hooks` in `codex`. Problems Codex found in a hooks file show up too. Last, it shows the Codex features the plugin's commands depend on: `goals` for `/codex:rescue --goal`, `hooks`, and `step_model_switching`, which decides whether `/codex:steer --model`, `--effort` and `--speed` change the running turn, along with any other feature your config turns on or off against Codex's default. A feature the repository's own Codex config sets differently from yours is shown as the run gets it, and marked.

On Windows it also checks the sandbox Codex runs commands in there, which enforces read-only and workspace-write runs once it is set up: ready, not set up, or needing to be set up again after a Codex update. `/codex:setup --windows-sandbox elevated` has Codex set it up with its own sandbox users and rules; Windows asks you to approve an administrator prompt, and setup waits for it. Where administrator setup is blocked, `--windows-sandbox unelevated` sets up the weaker variant that runs commands with a restricted token of your own user. Runs on Windows also warn when Codex finds folders every Windows user can write, since sandboxed commands can still change them.

You can also use `/codex:setup` to manage the optional review gate.

#### Enabling review gate

```bash
/codex:setup --enable-review-gate
/codex:setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Codex review based on Claude's response. If that review finds issues, the stop is blocked so Claude can address them first.

The gate setting belongs to the repository, so every git worktree of it shares the same setting.

To keep the loop and its usage in check:

- If nothing in the working tree changed since the gate's last review in this session (no edits, staging or commits), the stop is allowed without calling Codex.
- After 3 blocks in a row, the next stop is allowed with a warning that names the unresolved finding. Change the cap with `--review-gate-max-blocks <n>`, or turn it off with `0`.
- Pin the model and reasoning effort the gate reviews with, without changing your Codex defaults:

```bash
/codex:setup --review-gate-model gpt-6-luna --review-gate-effort medium
/codex:setup --review-gate-model default --review-gate-effort default
```

> [!WARNING]
> The review gate can create a long-running Claude/Codex loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

## Typical Flows

### Review Before Shipping

```bash
/codex:review
```

### Hand A Problem To Codex

```bash
/codex:rescue investigate why the build is failing in CI
```

### Start Something Long-Running

```bash
/codex:adversarial-review --background
/codex:rescue --background investigate the flaky test
```

Then check in with:

```bash
/codex:status
/codex:result
```

## Codex Integration

The Codex plugin wraps the [Codex app server](https://developers.openai.com/codex/app-server). It uses the global `codex` binary installed in your environment and [applies the same configuration](https://developers.openai.com/codex/config-basic).

### Common Configurations

If you want to change the default reasoning effort or the default model that gets used by the plugin, you can define that inside your user-level or project-level `config.toml`. For example to always use `gpt-6.2-astra` on `high` for a specific project you can add the following to a `.codex/config.toml` file at the root of the directory you started Claude in:

```toml
model = "gpt-6.2-astra"
model_reasoning_effort = "high"
```

Your configuration will be picked up based on:

- user-level config in `~/.codex/config.toml`
- project-level overrides in `.codex/config.toml`
- project-level overrides only load when the [project is trusted](https://developers.openai.com/codex/config-advanced#project-config-files-codexconfigtoml)

Check out the Codex docs for more [configuration options](https://developers.openai.com/codex/config-reference).

### Moving The Work Over To Codex

Delegated tasks and any [stop gate](#what-does-the-review-gate-do) run can also be directly resumed inside Codex by running `codex resume` either with the specific session ID you received from running `/codex:result` or `/codex:status` or by selecting it from the list.

This way you can review the Codex work or continue the work there.

## FAQ

### Do I need a separate Codex account for this plugin?

If you are already signed into Codex on this machine, that account should work immediately here too. This plugin uses your local Codex CLI authentication.

If you only use Claude Code today and have not used Codex yet, you will also need to sign in to Codex with either a ChatGPT account or an API key. [Codex is available with your ChatGPT subscription](https://developers.openai.com/codex/pricing/), and [`codex login`](https://developers.openai.com/codex/cli/reference/#codex-login) supports both ChatGPT and API key sign-in. Run `/codex:setup` to check whether Codex is ready, and use `!codex login` if it is not.

### Does the plugin use a separate Codex runtime?

No. This plugin delegates through your local [Codex CLI](https://developers.openai.com/codex/cli/) and [Codex app server](https://developers.openai.com/codex/app-server/) on the same machine.

That means:

- it uses the same Codex install you would use directly
- it uses the same local authentication state
- it uses the same repository checkout and machine-local environment

Between commands the plugin keeps one Codex app server running per repository, which is what lets a run be followed, steered and stopped. That runtime keeps the plugin scripts it was started with. After the plugin is updated, the next command that needs the runtime replaces it with one that runs the new scripts, once nothing counts on the old one: no job is under way, no other command is connected, and no `--keep-processes` task has commands left running in it. Until then the old runtime goes on serving.

### What happens to my Codex jobs when I close Claude Code?

When a Claude Code session ends (you exit, run `/clear`, or switch to another session with `/resume`), the plugin stops the jobs that session still has running and records them as cancelled, stops the background commands its `--keep-processes` tasks left, and stops the shared Codex runtime unless another session in the repository still has a job or a kept command in it. The job records stay, so a session you resume still has its jobs to show, undo and continue.

If the shared runtime stays open and cannot confirm cleanup, the plugin retains the record of the commands that may still be running. Another session may need to use `--fork` until the original runtime confirms that the commands have stopped.

Claude Code gives a session's `SessionEnd` hooks 1.5 seconds in all, and the plugin's cleanup is sized to finish within that. If Codex jobs or processes are still there after you close Claude Code on a slow or busy machine, give the hooks more time by setting `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` (in milliseconds, for example `5000`) in the environment Claude Code starts in.

That cleanup does not run when Claude Code is killed, and it looks only at the folder the session is in when it ends. For those cases the shared Codex runtime looks after itself: about once a minute it checks whether a Claude Code process that used it is still running. Once none is and nothing has been connected to it for a minute, it stops, with Codex and the commands Codex left running in it. A job that is still running goes on to its end first. The check goes by process id, so where the system has given the id of a Claude Code that is gone to another process by then, which Windows does readily, the runtime stays until that process has ended too. This needs Claude Code v2.1.214 or later, which tells the commands it runs its process id in `CLAUDE_PID`; a runtime started without it stays until a session ends in its repository, or the machine restarts.

### Will it use the same Codex config I already have?

Yes. If you already use Codex, the plugin picks up the same [configuration](#common-configurations).

### Why did Codex warn that a marketplace upgrade timed out?

The Codex app-server can refresh its own Git marketplaces at startup. A shared runtime can repeat a startup warning on later commands. Check the job itself with `/codex:status`. Updating the Claude Code plugin does not refresh a Codex marketplace.

If the warning names `git clone marketplace source`, check `marketplaceSource` and `root` with `codex plugin marketplace list --json`. Codex CLI 0.180.0 gives each upgrade Git command 30 seconds. For a large Git repository, a sparse checkout can reduce the download. Check the catalog and all referenced directories first.

For example, for an existing `dotnet-agent-skills` entry pointing at `dotnet/skills`, the catalog is under `.agents` and the plugin sources are under `plugins`. In the existing `[marketplaces.dotnet-agent-skills]` section of `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`), keep the source and ref and set `sparse_paths = [".agents", "plugins"]`. This affects all Codex clients using that home. Keep any additional paths you need.

Run `codex plugin marketplace upgrade dotnet-agent-skills --json` and check for errors. Verify the catalog's source directories in the listed root and check a fresh runtime. To restore the previous selection, put back the old `sparse_paths` value or remove the key if it was absent. The selected paths apply when Codex next clones the marketplace. If even the remote lookup times out, check Git connectivity first.

### Can I keep using my current API key or base URL setup?

Yes. Because the plugin uses your local Codex CLI, your existing sign-in method and config still apply.

If you need to point the built-in OpenAI provider at a different endpoint, set `openai_base_url` in your [Codex config](https://developers.openai.com/codex/config-advanced/#config-and-state-locations).
