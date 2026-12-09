# Changelog

## Unreleased

- A `/codex:rescue` run that takes longer than its forwarding subagent's command may wait no longer leaves watcher commands behind or reports before Codex has answered. Claude Code moves the `task` command of such a run to the background, after three minutes when the subagent itself runs in the background, and the subagent had no rule for that: it watched the output file or the process list with commands of its own, could leave a loop running that never ended, and sometimes reported that there was no result yet, after which the real result could fail to reach the main conversation. It now waits for Claude Code's notice that the command has exited, or with one command that ends with the task where the command would not outlive its turn, and returns the output from the file Claude Code names. It also gives the `task` call the longest timeout the `Bash` tool allows, where it used to take the default of two minutes
- For contributors: `npm test` no longer fails on a slower machine in the two tests that look several times at a running turn of the fake Codex, one for a job's plan in `/codex:status` and one for `/codex:steer --queued` and `--unqueue`. The fake turn lasted a fixed 2.5 or 7 seconds, and with the whole suite running at once the test's own commands took longer than that; these two tests now end the turn themselves when they have looked
- `/codex:ask` and `/codex:steer` take a question or message the way it was typed. Claude Code puts the typed text into the command's shell line as it is, and between the double quotes of the old line a backtick, a `$(`, an unbalanced quote or a backslash at the end stopped the command before it ran, while quoted words were split apart: in `/codex:ask task-1 "keep it short"` the job id was no longer read as one. Both commands now hand the text to the companion on stdin through a quoted heredoc, which changes none of it, and `/codex:review` and `/codex:adversarial-review` tell Claude to pass their arguments the same way. The heredoc needs bash, which Claude Code uses wherever it is installed (Git Bash on Windows), and the two commands now ask for it with `shell: bash`

## 1.5.2

- The plugin's job list no longer loses jobs when two commands write it at once or its file cannot be read for a moment. A command used to stop waiting for the list's lock after five seconds and write without it while the other command was still at work; it now waits for a holder that is alive, takes over only a lock whose owner is gone or stuck past 30 seconds, and removes only a lock that is still its own. A state file that exists but cannot be opened (Windows or a virus scanner holding it) was taken for an empty one, and the next save then deleted every job's record, log, diff and undo files; the command now stops with the reason and changes nothing, and a state file that is not valid JSON is set aside as `state.json.corrupt-…` with the jobs' own files left in place
- `/codex:cancel` no longer writes "cancelled" over a job that finished while the cancel was on its way: it looks again once the job's process has stopped, keeps the result the job recorded, and says the job finished first (`cancelled: false` in `--json`)
- A finished run stays finished when the last line of its log, or its entry in the job list, cannot be written: the run used to be reported and recorded as failed although its answer was saved
- `/codex:result <job-id>` for a job that is still queued or running says so instead of "No job found"
- `/codex:undo`, `/codex:clear`, `/codex:cancel`, `/codex:status`, `/codex:result`, `/codex:setup` and `/codex:transfer` stop at an option they do not know or a second job id, with their usage, instead of ignoring it: `/codex:undo <job> --dryrun` used to undo for real. An on/off option takes only `true` or `false` after `=`, so `--delete-threads=no` no longer deletes
- `/codex:clear --archive-threads` and `--delete-threads` clean up Codex's threads before the plugin's records and keep the job of a thread that could not be archived or deleted, so the same command can be run again; the record used to be gone by then, with only the thread id left to go by. A job from another repository has its thread cleaned up by that repository's Codex runtime, which is the one that has it open, instead of the runtime of the folder the command was typed in
- `/codex:undo` puts back only the files Codex reported editing. It used to put back every file that changed while the job ran, which in a shared checkout included what you or Claude edited during a background job; those files, and the ones a command Codex ran wrote, are now listed and left as they are, and `/codex:undo <job> --all` puts them back too. `/codex:result` says how many of a run's changed files undo would leave. Jobs recorded before this version undo as before
- `/codex:undo` and its `--dry-run` no longer write into the repository to see what changed: they used to store a git object for every new or changed file in the working tree, related to the job or not. They now read only the job's files, through a temporary index and object folder
- `/codex:undo` no longer overwrites a file that was deleted by the job, made again afterwards and is ignored by git now; ignored files were invisible to the check that protects later changes. A link standing where one of a file's folders was also stops undo from writing through it
- `/codex:undo` keeps the current file when its saved earlier version is missing or cannot be written: the earlier version is written beside the file and moved over it, where the file used to be removed first
- A job that starts while another job's turn holds the repository's shared Codex runtime now runs in a runtime of its own that can be reached like the shared one: `/codex:ask`, `/codex:steer` (also `--queue` and the settings options) and `/codex:cancel` used to go to the shared runtime, which does not have that job's thread, so asking failed and a cancel could not interrupt the turn cleanly. The job records where it runs, and its runtime stops with it
- A moment of overload in Codex ("Server overloaded; retry later.") no longer starts a run twice. Codex reports it with the code the plugin's broker uses for "busy", so a run whose turn Codex had already accepted was started again on a second Codex. The broker now marks its own refusals, an overloaded request is sent again where it was sent, and a run is never moved elsewhere once its turn has been accepted
- A `--goal` run whose first turn ends before the goal is confirmed (a short turn, or a goal Codex took a moment to accept) goes on with the goal instead of returning that first answer
- A turn is no longer taken as finished a quarter of a second after Codex's final message. A turn that failed after that message, a Stop hook that sent Codex back to work, or a follow-up queued in that moment was missed, and the job returned the first answer as a success. The run now asks Codex whether the turn is still going and waits for it; when a turn's end never arrives, it takes the outcome Codex recorded for the turn instead of assuming it completed
- A run whose turn failed or was interrupted says so before any text Codex had written, in the result and in `/codex:result`; the text used to be shown as if it were the answer. A follow-up or goal turn that ends without an answer no longer shows the previous turn's answer as its own: the result gives the failure, then the earlier answer marked as such (`earlierOutput` in `--json`)
- A `--goal` job records the turn Codex ran last, not the one it started with
- An answer Codex sends in parts keeps all of them: text marked as part of the answer before the final message used to be dropped from the result
- `/codex:rescue --resume` with other permissions than the thread was started with (`--write` after a read-only plan, another `--permissions` profile) now gets them. Codex keeps a thread it still has open on its old permissions and answers with those, and the plugin went on and reported the ones it had asked for. It now compares Codex's answer with the request, lets go of the thread and resumes it again, and stops before the turn when Codex still keeps the old permissions. The job shows the profile Codex resolved
- `/codex:cancel` takes the messages still queued for the job off its thread and lists them, a session's end does the same for the jobs it stops, and a `--resume` removes what an earlier job left queued, with a warning naming the messages. Codex keeps the queue of a stopped turn and starts it when the thread is next resumed, as turns no job followed
- Two `/codex:steer --send-now` of the same queued message send it once, and `--send-now` and `--unqueue` of one message can no longer both succeed: a message is taken off the queue first, and only the command that took it sends it. A message Codex will not take into the turn goes back to the queue
- `--goal` with an objective longer than Codex's 4,000 characters is refused before the run starts; the first turn used to start and the goal failed after it. If Codex refuses a goal for another reason, the turn started for it is stopped
- `/codex:steer --model`, `--effort` and `--speed` report the running turn and the next turns separately. A change that reached the running turn but could not be saved for later turns was reported as failed, and one that only reached later turns was shown as the settings of a job whose single turn never used them
- A permission profile of your own named `read-only` is no longer treated as Codex's built-in `:read-only`: its run now records the files it changed, with the diff and `/codex:undo`
- `/codex:rescue --resume --effort` and `--speed` are checked against the model the thread kept, not the configured default: a combination the thread's model takes was refused, and one it does not take went through to Codex
- An auto-review approval no longer shows the reason of an earlier denial. A reviewer warning explains only a request that was turned down without a reason of its own, and every warning is in the job's log as its own entry
- `/codex:review` and `/codex:adversarial-review` started in a subfolder pick the same target as from the repository's root. Git lists new files for the folder it runs in only, so a new file in a folder beside it was missed and the review fell back to a branch comparison, which could be empty
- `/codex:adversarial-review` counts new (untracked) files toward the size limit of its input: a new file larger than 24 KB used to be left out of a review that told Codex the prompt was all it needed, and many small ones were all put into the prompt of a review meant to be a summary (2 MB for a hundred 20 KB files). Their content now goes in while it fits the limit the diff has, and the files that do not fit are listed with a note telling Codex to read them itself
- The stop-time review gate no longer skips its review after an edit in a working tree with more than 5,000 changed paths: what it compares with the last reviewed state left every file's content out past that number, so editing an already changed file again looked like no change. Paths past the first 5,000 are told apart by size and times, and past 100,000 the gate reviews every time
- `/codex:transfer` reads the thread from the result of the import it asked for. It used to look the thread up afterwards by the session file's path and content: on Windows the path never matched the form Codex records (`\\?\C:\...`), so even a first transfer was reported as failed, and a session that went on while it was imported no longer had the content Codex had read. A session Codex already has now gives the thread of the earlier transfer and says that nothing new was imported, and an import Codex refuses reports its stage and reason
- `/codex:setup` in a subfolder asks Codex about the repository's root, where rescue runs start their threads: it used to list permission profiles and hooks of the subfolder's own `.codex` settings that a run did not get
- `/codex:setup` shows Codex features and MCP servers as the repository's own Codex config sets them. Codex answered both from your own config alone, so a project that turns `goals` off was shown as "`--goal` works", and its own MCP servers as "none configured". A feature the folder's config sets differently is marked, and a server only it adds is listed as started with a run there
- `--effort`, `/codex:steer --effort` and `--review-gate-effort` take every effort a model lists, `persistent` included; the plugin's own fixed list refused a level before Codex was asked. An effort no model lists is still refused before anything starts
- `/codex:setup --review-gate-model` alone checks the new model against the effort the gate keeps, and changes nothing when the model does not take it; the gate used to be left with a pair its review could not run with
- `/codex:setup` no longer shows a usage limit as "resets now" when Codex gave no reset time, and says that included usage is not available when Codex reports only that, without a limit window
- A model on a page of Codex's model list the plugin did not get to (it reads 2,000 entries) is no longer refused as not offered, and `/codex:rescue --resume` without a recorded job finds the plugin's thread on a later page of Codex's thread list
- `/codex:ask` about a finished job names that job in its hint (`/codex:rescue --resume <job-id>`); the bare `--resume` it printed continues the latest job, which can be another one. An answer without text is reported as that, where it was always put down to a tool call
- `/codex:setup` no longer presents a permission profile your Codex requirements do not allow as one `--permissions` can name
- `/codex:rescue` shows why a run could not start. The rescue agent was told to return nothing when the command failed, so an error that named the fix (an effort the model does not take, a file that is missing, Codex not signed in) never reached you
- `/codex:status` without a job id keeps what the command reports beside this session's job table: the runtime and review gate lines, the jobs running in other sessions and repositories with how to reach them, and the review gate's notice. The command's instructions had all of it folded into one table of this session's jobs
- A clone on Windows gets the same line endings as everywhere else, whatever its git settings: the repository now fixes them (`.gitattributes`). With `core.autocrlf` on, the plugin's prompt files were checked out with CRLF, and one of the tests failed
- For contributors: `npm run build` works on Windows (its first step was a POSIX `mkdir -p`), and CI runs it there too. Every request the plugin sends to Codex is in the typed protocol map the build checks, the shared runtime answers `initialize` with all of Codex's fields, and the unused "detached" review delivery, which Codex does not have, is gone
- The shared runtime no longer gets stuck after a client disconnects while Codex is answering its request: the late answer used to hand the stream to the closed connection, so the next job stopped hearing from its own turn and every later command was told the runtime was busy. The turn nobody is left to follow is stopped
- A run that has just ended still stops the background commands it left when the next run's turn is already streaming; listing them was refused as "busy" and taken to mean there were none
- `--keep-processes` commands now live as long as the session that started them, whatever other sessions in the repository do: a session that ends stops the ones its own finished jobs left even while the runtime stays up for another session's job, and another session's end no longer takes the runtime down under them
- A session's end no longer stops whatever process has the process id a crashed runtime once had (with its children, on Windows): the recorded id is used only when something still answers at the runtime's endpoint, or the process is the broker by its command line
- Connecting to the shared runtime gives up after five seconds when it takes the connection and never answers, and the command runs on a Codex of its own; it used to wait for good
- `--help` lists every option the commands take (`status --wait`, `result --diff`, `setup --windows-sandbox`, `clear --delete-threads` were missing); the usage lines and the parser now read the same list, and a test keeps them in step

## 1.5.1

- `/codex:review` and `/codex:adversarial-review` start about a third fewer git processes: the command no longer works out its target twice, and a diff small enough to put in the prompt is read once instead of once to size it and again to include it (an adversarial review of the working tree went from 16 git runs to 11). `/codex:status` reads the end of each job log for its progress lines instead of the whole log, which grows to megabytes in a long job and was read for every running and failed job, every two seconds under `--wait`
- Commands start Codex far less often just to check that it is installed: a rescue run checked twice (four Codex starts) and a background one three times, before Codex did any work. A command now checks at most once, and not at all while the repository's shared Codex runtime is up, since that is Codex already running; `/codex:setup`, `/codex:transfer` and archiving threads, which start Codex on their own, still check. On Windows, where each check goes through the `.cmd` shim and a shell, that took about a second or more from every run, cancel and review
- The review gate's stop-time review is no longer taken for the latest rescue job: `/codex:rescue --resume` and `--fork` without a job id, the continue-or-start-new question and `/codex:ask` without a job id used to pick the gate's review thread once the gate had run. The gate's review now runs on a thread Codex does not keep, so it also stays out of `codex resume`
- A long rescue job (a goal run, say) is no longer dropped from the job list while it runs once 50 newer jobs finished, which deleted its job file and log under its worker; finished jobs are still trimmed to the newest 50. A background job is recorded before its worker starts, so the worker always finds it and the list no longer shows it queued while it runs. A progress update the plugin cannot write (a file Windows or a virus scanner holds, a full disk) costs that update instead of crashing the run, and a git command ended by a signal no longer counts as having succeeded
- Commands that start together in a repository (two background rescue jobs, a review beside a task) now share one shared Codex runtime: each used to start its own, and all but the last kept running for good, out of reach of the session's end, with their jobs' threads out of reach of `/codex:steer`, `/codex:ask` and `/codex:cancel`. One command at a time starts the runtime and the others wait for it
- When one Claude session ends while another session's job in the same repository is still running, the shared Codex runtime now stays up for that job instead of being stopped under it; the session that ends last stops it. The ending session's own jobs still stop, their turns and background commands in the runtime included, and on Windows stopping them no longer takes the runtime down with the worker that started it. A session's end also stops waiting after 2 seconds for a runtime that does not answer, instead of using up the hook's whole time and leaving the rest of the cleanup undone
- A `/codex:cancel` that came just as the job was wrapping up its turn in the shared Codex runtime no longer leaves the commands the job started in the background running: the runtime turned the cancel's request away as busy, and the cancel then stopped the job without them. It now tries again for a few seconds, and does the same for the turn's interrupt.
- A run whose Codex exits in the middle of a turn (a crash, or the shared runtime stopping) now fails with Codex's reason, such as `codex app-server exited unexpectedly (exit 3)` and what Codex printed, and its job is recorded as failed with it. A run on its own app-server used to exit without a word or a result once the pipes closed, a run in the shared runtime waited forever, and a background job only showed up later as a process that exited before recording a result. The shared runtime now stops when its Codex exits, telling its clients why, instead of failing every later request, so the next command starts a new one; requests sent after the connection closed fail at once instead of waiting, and a write to a Codex that already exited no longer crashes the companion

## 1.5.0

- `/codex:steer --edit <number> <message>` rewrites a message queued on a running rescue job before Codex starts it (`thread/queue/update`), and `/codex:steer --send-now <number|all>` sends queued messages into the turn that is running, the way `/codex:steer` sends a message, and takes them off the queue, since Codex starts a queued message as a turn of its own only on an idle thread. The job's log records both, the shared broker lets the edit through while the job streams, and the job no longer waits for a turn a sent message will not start
- `/codex:setup` lists the hooks Codex loads for the folder (`hooks/list`): what each one runs, where it comes from, and whether Codex runs it, is disabled, or skips it because it has not been reviewed or changed since it was trusted, which rescue runs cannot ask about; a next step says to review them with `/hooks` in `codex`, and problems in a hooks file are listed. Setup also shows the Codex features the plugin depends on (`experimentalFeature/list`): `goals`, `hooks` and `step_model_switching`, which decides whether `/codex:steer --model/--effort/--speed` changes the running turn, plus the features your config changes from Codex's defaults (`hooks` and `features` in `--json`)
- `/codex:undo [job-id]` puts back the files a finished rescue job changed: the files Codex edited or deleted come back as they were before the job and the ones it added are removed. A file changed again after the job is left as it is and listed, `--dry-run` shows what would happen, and the job's Codex thread gets a note that the changes were undone (`thread/inject_items`), so a later `--resume` does not build on them. It works for rescue runs that could write in a Git repository, where the plugin now keeps the earlier version of each file the run changed; results end with `Undo: /codex:undo <job>`

## 1.4.0

- `/codex:rescue --reasoning-summary <auto|concise|detailed|none>` asks Codex for a summary of the model's reasoning at that level (`turn/start` `summary`), and the result and `/codex:result` show it under `Reasoning:` after the answer; `none` turns it off. The level stays on the thread for later turns, like the model and effort, and an unknown level stops before the run starts.
- `/codex:steer --queued` lists the follow-up messages queued on a running rescue job (`thread/queue/list`), numbered in the order Codex starts them, and `/codex:steer --unqueue <number|all>` (or a queued id) removes them before Codex starts them (`thread/queue/delete`). The shared broker lets both through while the job streams and tells the job, which then ends after the messages left instead of waiting for a removed one; the log records each removal
- Commands now wait up to 15 seconds, instead of 2, for the session's shared Codex runtime to start, and stop waiting at once if it crashes. On a busy machine (Windows especially) a slow start made the command fall back to a one-off Codex runtime that other commands, such as `/codex:steer`, cannot reach; a runtime that starts too late is now stopped instead of left running.
- Rescue results report the Codex hooks that blocked, stopped or failed during the run (`hook/completed`), such as a `PreToolUse` hook refusing a command, under `Codex hooks that blocked, stopped or failed:` with what the hook said and its config file (`hookRuns` in `--json`); the job's log records them as they happen. Results also say how many times Codex compacted its context (the `contextCompaction` item, `compactions` in `--json`), since Codex then goes on from a summary of the earlier conversation
- `/codex:setup` on Windows checks Codex's Windows sandbox (`windowsSandbox/readiness`): ready, not set up or needing setup again after an update, with a next step when it is not ready (`windowsSandbox` in `--json`). `/codex:setup --windows-sandbox elevated|unelevated` has Codex set it up (`windowsSandbox/setupStart`), waiting for the administrator prompt the elevated mode brings up, and reports Codex's reason when it fails. Elsewhere the flag stops with a message. Runs also turn Codex's warning about folders every Windows user can write (`windows/worldWritableWarning`) into a run warning
- On Windows, `/codex:cancel` no longer tries to stop the session's shared Codex runtime along with the job that started it, which made the cancel fail or could end the runtime other jobs use, and a job record no longer goes missing when several commands update the plugin's state at once: creating a lock that Windows briefly refuses is retried, commands keep waiting while the lock passes from one to the next (up to 30 seconds), and a state file Windows briefly refuses to open is read again instead of taken as empty. `Files changed by Codex:` lists paths with `/`, as git does
- Commands start git far less often: they looked up the repository root on every state read and write, about 70 git processes for one `/codex:rescue` run, and now do it once per command. On Windows, where starting a process is slow, that took seconds from every command.
- `/codex:steer --model <model> --effort <effort> --speed <fast|standard>` changes a running rescue job's model, reasoning effort or speed, with or without a message, after checking the change against the model catalog. Codex uses the new settings for the turns it starts next (`thread/settings/update`), such as a goal's next turn or a `--queue` follow-up, and for the turn already running when its `step_model_switching` feature is on (`turn/settings/update`); the output says which. The job's status and result report the settings it ends with, and the log records the change. The shared broker lets these requests through while a job streams
- `/codex:rescue --resume <job-id>` continues a particular rescue job's thread and `--fork <job-id>` copies it, instead of the latest one: any session's job in the repository, by id or unique prefix. The run's status shows `Continues: <job>`; a running job cannot be resumed but can be forked, and a mistyped id stops before a background run starts
- `/codex:cancel` and `/codex:steer` now act on the turn Codex is running, which they ask Codex for, instead of the job's recorded turn: for a goal or a queued follow-up Codex starts turns on its own, and the record could still name the previous one, so cancel let the current turn run to its end and steer was refused
- `/codex:ask [job-id] <question>` asks a running or finished rescue job a side question (`thread/sample`): Codex answers from the job's thread, including a turn still running, and neither the question nor the answer is added to the thread, so a running job keeps going. It defaults to the session's running rescue job, else its latest finished one, works with a job id from another repository, and records the question in the job's log. The shared broker lets the question through while a job streams

## 1.3.0

- Rescue runs that can write outside a Git repository now keep a diff too: with no working tree to compare, the plugin saves the diff Codex reports for the edits it made with its patch tool (`turn/diff/updated`, the latest per turn), so `Full diff: /codex:result <job> --diff` works there. The diff notes that shell edits are not in it, and `--json` marks it `diffSource: "codex"`
- `/codex:rescue --output-schema <file>` makes Codex answer with JSON that follows the JSON Schema in the file (strict mode, so objects need `additionalProperties: false` and every property required). The result is the indented JSON and `--json` adds it parsed as `structuredOutput`; an answer that is not JSON is kept and flagged (`structuredOutputError`). A missing or invalid schema file stops before the run, it cannot be combined with `--plan` or `--goal`, and status shows `Output schema: <file>`
- `/codex:setup` checks the MCP servers Codex is configured with (its own and its plugins') by starting them the way a run does, and lists each as ready with its tool count, failed to start with the reason, disabled, or needing a login, with a `!codex mcp login <name>` next step (`mcpServers` in `--json`). It also lists the permission profiles `--permissions` can name in the folder (`permissionProfiles`). Both show while Codex still asks you to log in
- `/codex:rescue --permissions <profile>` runs the task under a Codex permission profile instead of a sandbox mode: a built-in (`:read-only`, `:workspace`, `:danger-full-access`, the colon optional) or a `[permissions.<name>]` table of your Codex config. The plugin checks the name against the profiles Codex offers for the folder, so an unknown or forbidden profile stops before the run with the list; it cannot be combined with `--sandbox`, `--network` or `--allow-git`, and status shows `Permissions: <profile>`
- `/codex:steer --queue <message>` queues the message for after the job's current turn instead of sending it into that turn: Codex starts a new turn with it on the same thread, the job waits for that turn and reports its answer, and the log records the message. The shared broker keeps the job's stream open for the queued turn. Goal jobs, which start their own turns, refuse it
- `/codex:rescue --image <file>` sends a screenshot, mockup or diagram (PNG, JPEG, GIF or WebP) to Codex with the prompt; it can be repeated, and a missing file or another file type stops before the run starts
- Commands Codex starts in the background during a rescue run (a dev server, a watcher) no longer keep running in the session's shared Codex runtime after the run: the run stops the ones its threads left and lists them under `Stopped the background processes Codex left running:` (`backgroundProcesses` in `--json`), `--keep-processes` leaves them running and lists them instead, and `/codex:cancel` stops the ones of the job it cancels
- `/codex:rescue --plan` runs the task in Codex's plan mode: Codex explores without editing (read-only unless you pass `--write`), may ask questions, and answers with a proposed plan, which the result shows with a pointer to `/codex:rescue --resume --write` to carry it out; resuming or forking a planning thread takes Codex out of plan mode. The run keeps its model and reasoning effort, status shows `Mode: plan`, and the plan is stored with the job (`proposedPlan` in `--json`)
- Questions Codex asks during a run (request_user_input, which plan mode uses) now get a reply that tells Codex to go with the option it recommends and say what it assumed, instead of an empty answer, and results end with a `Questions from Codex:` list of them and their options, along with the questions Codex ends its answer with (`questions` in `--json`); answer them with `/codex:rescue --resume`
- The plugin now opts into Codex's experimental API, which the new plan mode, permission profiles, follow-up queue and background process cleanup need; the stable requests and notifications it already used are unchanged. A shared Codex runtime that an older plugin version started in the current Claude Code session refuses those options, and the error now says to start a new session

## 1.2.1

- On Windows with Node 24 or later, `/codex:setup` and Codex runs no longer print `[DEP0190] DeprecationWarning: Passing args to a child process with shell option true`. The commands that run through a shell there (`codex`, `npm`, `node`; npm installs `codex` as a `.cmd` shim, which Node starts only through a shell) now get one command line the plugin joins itself, from plain words only, so nothing in it can be read as shell syntax

## 1.2.0

- `/codex:clear --delete-threads` deletes the Codex threads of cleared rescue jobs for good, history included, instead of archiving them; like `--archive-threads` it leaves threads a kept job still uses. Archiving and deleting now go through the repository's shared Codex runtime first, which has the threads of recent runs open, so they no longer fail with "already has an active writer"
- `/codex:rescue --fork <prompt>` copies the latest rescue thread into a new Codex thread and runs the prompt there, so another approach can start from the same context while the original thread stays as it was; it keeps the original run's model, works while that job is still running, and status shows `Forked from:`
- `/codex:rescue --speed fast` runs the task on the model's Fast service tier and `--speed standard` on the regular one; the speed is checked against the tiers the model offers, `/codex:setup` lists each model's speeds, and status and results show the speed next to the model (also when a model runs fast by default)
- `/codex:rescue --goal` makes the task a Codex goal: Codex keeps starting turns until it marks the goal complete (or blocked), and `--goal-budget <tokens>` caps the tokens it may spend. Results end with a `Goal:` line on how it ended, `/codex:status` shows the goal's status and tokens, and `/codex:cancel` pauses the goal before it stops the turn so no further turns start. The shared broker keeps a goal's stream open across its turns
- `/codex:steer [job-id] <message>` sends new instructions to a background rescue job while it runs: Codex reads the message at its next step instead of starting over, and the job log records it
- A rescue run that can write files in a Git repository compares the working tree before and after the run, so `Files changed by Codex:` now also lists the files Codex changed with shell commands (formatters, `sed`, code generators), and `/codex:result <job> --diff` prints the patch of those changes (`diffFile` in `--json`). The snapshots are built in a temporary index and leave your index, stash and branches alone
- `/codex:status` shows how far a rescue job got through Codex's plan: `plan 2/5` in the active jobs table, `Plan: 2 of 5 steps done, now: <step>` in the job details, and the whole checklist for one job (`plan` in `--json`). Rescue runs turn on Codex's `update_plan` tool for this, which Codex leaves off by default, unless your config sets `tools.update_plan.enabled = false`
- `/codex:status` also lists the jobs running in other repositories and those another Claude session started in this one (`Also running:`), and counts the other repositories' jobs with a pointer to `--all-workspaces`
- `/codex:rescue --network` turns on network access and keeps the rest of the sandbox, `--allow-git` lets Codex write the repository's `.git` (worktrees included) so it can commit with the network still off, and `--auto-review` lets Codex's reviewer agent approve or deny Codex's requests to go past its sandbox; results list the reviewer's decisions under `Auto-review decisions:` (`autoReviews` in `--json`)
- Approval requests, MCP forms and questions Codex sends during a run are declined the way a person would decline them, instead of being answered with an "unsupported request" error
- `/codex:review --model <model>` now reviews with that model even when your Codex config sets `review_model`; the built-in reviewer used to read only `review_model` and quietly ignore `--model`
- Check `--model` and `--effort` against the models Codex offers before a run starts, so a misspelled model or an effort the model does not take stops at once with the valid choices; `/codex:setup --review-gate-model/--review-gate-effort` are checked the same way. The check only applies to OpenAI's provider: with another `model_provider` (a local server, a gateway, Bedrock) model names pass through unchecked
- `/codex:setup` lists the models Codex offers with the reasoning efforts each takes, and warns when your config's `model` or `review_model`, or the review gate's model, is unavailable or being retired
- Results end with a `Codex warnings:` list when Codex is retiring the run's model or reports a deprecated or broken setting (also in `/codex:result` and the `--json` payload as `warnings`)
- Tests run in a temp folder of their own and ignore the plugin state a Claude Code session exports to its shell, so running `npm test` inside Claude Code no longer adds test jobs to your real `/codex:status --all-workspaces`; they also stop the app-server brokers they started and delete their temp folders when they finish

## 1.1.1

- Rename the prompting skill from `gpt-5-4-prompting` to `codex-prompting` and drop the model version from its guidance, adding current Codex advice: say how the result will be judged, let Codex use subagents for independent parts, and clean up the processes and temporary files it started
- `--model spark` now stops with a pointer to a current model, because `gpt-5.3-codex-spark` was retired; the rescue agent passes model names through unchanged
- README and command examples use current models (`gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6-luna`) instead of retired ones

## 1.1.0

- Serialize state updates with a per-workspace lock and write state and job files atomically, so concurrent jobs no longer drop each other's updates
- Mark queued or running jobs whose process is gone as failed, so a crashed worker or a foreground run killed by a timeout no longer stays "running" and blocks `--resume`
- Store and show the reason a Codex turn failed instead of a `{` summary, and stop marking jobs failed while Codex retries a transient error
- Review gate: allow the stop without calling Codex when nothing in the working tree changed since the gate's last review
- Review gate: allow the stop with a warning after 3 blocks in a row (`--review-gate-max-blocks <n>`, `0` for no cap)
- Review gate: pin its model and reasoning effort with `--review-gate-model` and `--review-gate-effort`
- Review gate: share the setting across every git worktree of a repository
- Review gate: pass the review prompt to Codex through a file instead of one long command-line argument
- `/codex:review --commit <ref>` and `/codex:adversarial-review --commit <ref>` review the changes of one existing commit
- `/codex:adversarial-review --effort <level>` sets the reasoning effort of the review turn
- `/codex:review` rejects unknown options and `--effort` instead of quietly falling back to a working-tree review, and `task` warns when an unrecognized leading option is passed to Codex as prompt text
- `/codex:rescue --sandbox <read-only|workspace-write|danger-full-access>` picks the Codex sandbox, so a task can commit or reach the network when you ask for it
- Task results end with the list of files Codex changed (added, modified, deleted, moved), also in `/codex:result` and the `--json` payload as `fileChanges`
- Patches Codex failed to apply are no longer counted in `touchedFiles`
- The rescue agent passes the task text on stdin through a quoted heredoc, so quotes, backticks and `$` reach Codex unchanged
- Job records keep the model and reasoning effort Codex resolved for the run (the `review_model` for `/codex:review`, the new model after a reroute) and the tokens the run used; `/codex:status`, `/codex:result` and the `--json` payloads show them
- `/codex:setup` shows the account's Codex usage limits and when they reset
- `/codex:status --all-workspaces` lists jobs from every repository the plugin has run in, including folders that no longer exist
- `/codex:status`, `/codex:result` and `/codex:cancel` find a job id recorded in another repository
- New `/codex:clear` removes finished job records and logs for the current repository, one job, or every repository (`--all-workspaces`), and with `--archive-threads` archives the Codex threads of cleared rescue tasks
- State files now record their workspace path

## 1.0.7

- Stop the SessionStart hook from appending duplicate exports to `CLAUDE_ENV_FILE`, which made Bash fail with E2BIG in long sessions
- Don't split a surrogate pair (such as an emoji) when shortening thread names, which left tasks stuck at "Starting Codex task thread."
- Finish tasks whose `turn/start` response omits the turn id
- Don't crash when a file change start event omits its changes
- Signal the pid when the process-group kill fails with ESRCH, so `/codex:cancel` reaches foreground jobs
- Accept the `max` and `ultra` reasoning efforts
- Resolve model aliases such as `spark` on `review` and `adversarial-review`
- Keep apostrophes in prompt text from swallowing later flags, and keep `=` inside `--key=value` values
- Stop free-form prompt text such as `python -m pytest` from selecting the model through `-m`
- Keep non-ASCII file names and the first status column in review context
- Never inline the target of an untracked symlink in review context
- Report `status --wait` timeouts instead of looking successful
- Leave Stop-hook headroom so a timed-out review gate can still report
- Retry stdin reads on EAGAIN instead of failing hooks
- Bound hung broker connects instead of waiting forever
- Drop the stale `BashOutput` reference from command docs
- Run `taskkill` without a shell on Windows so Git Bash does not mangle its switches
- Name Codex task threads after the `<task>` block of a structured prompt

## 1.0.6

- Run git commands without a shell so repository-derived arguments are never shell-expanded, including on Windows (#447)

## 1.0.5

- Add the `/codex:transfer` command to transfer the current Claude Code session into a resumable Codex thread (#374)

## 1.0.4

- Route `/codex:rescue` through the Agent tool to stop Skill recursion (#235)
- Quote `$ARGUMENTS` in the `cancel`, `result` and `status` commands (#168)
- Declare a model in the `codex-rescue` agent frontmatter (#169)
- Honor `--cwd` when reporting the session runtime (#35)
- Docs: correct the invalid `xhigh` reasoning effort in the README (#99)

## 1.0.3

- Avoid embedding large diffs in adversarial reviews, while keeping untracked content in lightweight reviews (#179)
- Scope the default `cancel` selection and implicit resume-last selection to the current Claude session (#83, #84)
- Use the app-server auth status to check Codex readiness (#177)
- Gracefully handle `thread/name/set` being unsupported on older Codex CLI versions (#126)
- Inherit `process.env` when spawning the app server without an explicit env (#159)
- Respect `SHELL` on Windows so Git Bash works (#178)
- Fix a working-tree review crash on untracked directories (#166)
- Reduce flakiness in background task tests (#37)
- Add a version bump script (#180)

## 1.0.2

- Fix the `/codex:rescue` AskUserQuestion contract (#43)
- Resolve Windows `ENOENT` when spawning the Codex app server (#55)
- Make the test suite portable across platforms (#34, #56)
- Add a pull request CI workflow for tests and build (#73)

## 1.0.1

- Add `shell: true` on Windows so `spawnSync` can resolve `.cmd` shims (#13)
- Docs: add plugin reload and setup instructions to the README (#2)

## 1.0.0

- Initial version of the Codex plugin for Claude Code
