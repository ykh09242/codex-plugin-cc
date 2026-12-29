import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, STOP_HOOK, WORKERS_ARE_TOLD_APART, deadPid, initCommittedRepo, readFakeState } from "./runtime-helpers.mjs";
import { formatCapturedProgress, renderCommandOutput } from "../plugins/codex/scripts/lib/command-output.mjs";
import { isJobWorkerAlive, matchesProcessIdentity, runCommand } from "../plugins/codex/scripts/lib/process.mjs";
import { loadState, resolveJobFile, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { readStoredJob, reconcileStaleJobs, resolveResultJob } from "../plugins/codex/scripts/lib/job-control.mjs";
import { renderStoredJobResult } from "../plugins/codex/scripts/lib/render.mjs";
import { createProgressReporter, runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

test("a new single-turn job records a complete history without a lookup on resume", () => {
  const cwd = initCommittedRepo();
  const bin = makeTempDir();
  installFakeCodex(bin);
  const env = { ...buildEnv(bin), FAKE_CODEX_TURN_LOOKUP: "error" };
  const task = (...args) => run(process.execPath, [SCRIPT, "task", "--json", ...args], { cwd, env });
  const first = task("start");
  assert.equal(first.status, 0, first.stderr);
  const { jobId } = JSON.parse(first.stdout);
  const result = run(process.execPath, [SCRIPT, "result", jobId, "--json"], { cwd, env });
  const { job, storedJob } = JSON.parse(result.stdout);
  assert.deepEqual(job.earlierTurnIds, []);
  assert.deepEqual(storedJob.earlierTurnIds, []);
  const resumed = task("--resume", jobId, "continue");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.doesNotMatch(resumed.stderr + resumed.stdout, /could not verify the full turn history/i);
});

test("a stop-gate review is not the rescue thread that --resume continues or the resume prompt offers", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir(), CODEX_COMPANION_SESSION_ID: "sess-gate-resume" };

  assert.equal(run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  const task = run("node", [SCRIPT, "task", "--write", "--json", "fix the issue"], { cwd: repo, env });
  assert.equal(task.status, 0, task.stderr);
  const taskThreadId = JSON.parse(task.stdout).threadId;

  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");
  const gate = run("node", [STOP_HOOK], {
    cwd: repo,
    env,
    input: JSON.stringify({ cwd: repo, session_id: "sess-gate-resume", last_assistant_message: "I fixed it." })
  });
  assert.equal(gate.status, 0, gate.stderr);
  // The gate's review ran on a thread of its own, one Codex does not keep.
  const gateThread = readFakeState(binDir).threads.find((thread) => thread.id === readFakeState(binDir).lastTurnStart.threadId);
  assert.notEqual(gateThread.id, taskThreadId);
  assert.equal(gateThread.ephemeral, true);

  const candidate = JSON.parse(run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: repo, env }).stdout);
  assert.equal(candidate.candidate.threadId, taskThreadId);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--json", "keep going"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFakeState(binDir).lastTurnStart.threadId, taskThreadId);

  // /codex:ask without a job id asks the rescue job, not the gate's review.
  const asked = run("node", [SCRIPT, "ask", "--json", "what changed?"], { cwd: repo, env });
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(JSON.parse(asked.stdout).threadId, taskThreadId);
});

test("keeping the job list short never drops a job that is still running", () => {
  const workspace = makeTempDir();
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir();
  try {
    // A long run, older than the 50 jobs that finished since it started.
    upsertJob(workspace, { id: "task-long", status: "running", pid: process.pid, updatedAt: "2026-01-01T00:00:00.000Z" });
    writeJobFile(workspace, "task-long", { id: "task-long", status: "running" });
    for (let index = 0; index < 51; index += 1) {
      upsertJob(workspace, { id: `review-${index}`, status: "completed" });
    }

    const jobs = loadState(workspace).jobs;
    assert.ok(jobs.some((job) => job.id === "task-long"));
    assert.equal(jobs.filter((job) => job.status === "completed").length, 50);
    assert.ok(fs.existsSync(resolveJobFile(workspace, "task-long")));
  } finally {
    if (previous === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previous;
    }
  }
});

test("a progress update that cannot be recorded does not stop the run", () => {
  const logFile = path.join(makeTempDir(), "job.log");
  const report = createProgressReporter({
    logFile,
    onEvent: () => {
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    }
  });

  assert.doesNotThrow(() => report({ message: "Turn started (turn_1).", phase: "starting" }));
  assert.match(fs.readFileSync(logFile, "utf8"), /Turn started \(turn_1\)\./);
});

test("progress lines about single items reach stderr one now and then, and the log every time", (t) => {
  const logFile = path.join(makeTempDir(), "job.log");
  const written = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  t.after(() => {
    process.stderr.write = originalWrite;
  });
  const report = (reporter) => {
    let clock = 0;
    const send = reporter(() => clock);
    send({ message: "Turn started (turn_1).", phase: "starting" });
    send({ message: "Running command: npm test", phase: "verifying", detail: true });
    clock = 5000;
    send({ message: "Command completed: npm test (exit 0)", phase: "verifying", detail: true });
    send({ message: "Assistant message captured: Done.", detail: true, logTitle: "Assistant message", logBody: "Done." });
    send("Warning: the model is being retired.");
    clock = 31000;
    send({ message: "Running command: git status", phase: "running", detail: true });
    return written.splice(0);
  };

  // No terminal: Claude Code's Bash tool hands every stderr line to Claude with the answer.
  const thinned = report((now) => createProgressReporter({ stderr: true, logFile, everyLine: false, now }));
  process.stderr.write = originalWrite;
  assert.deepEqual(thinned, [
    "[codex] Turn started (turn_1).\n",
    "[codex] Running command: npm test\n",
    "[codex] Warning: the model is being retired.\n",
    "[codex] Running command: git status\n"
  ]);
  const log = fs.readFileSync(logFile, "utf8");
  for (const line of ["Running command: npm test", "Command completed: npm test (exit 0)", "Assistant message captured: Done.", "Running command: git status"]) {
    assert.ok(log.includes(line), line);
  }

  // A terminal, or CODEX_COMPANION_PROGRESS=all: every line, as someone is watching them go by.
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  const every = report((now) => createProgressReporter({ stderr: true, everyLine: true, now }));
  process.stderr.write = originalWrite;
  assert.equal(every.length, 6);
});

test("a command ended by a signal does not count as a success", { skip: process.platform === "win32" }, () => {
  const result = runCommand(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"], { shell: false });
  assert.equal(result.signal, "SIGKILL");
  assert.notEqual(result.status, 0);
});

/**
 * Cancels a job whose stand-in worker records `recorded` the moment Codex hears the interrupt:
 * a turn that was just ending completes then, and a turn the interrupt stops fails then.
 */
async function cancelWhileWorkerRecords(recorded, check) {
  const workspace = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "task-ok");
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  const jobFile = resolveJobFile(workspace, "task-finishing");
  const logFile = path.join(path.dirname(jobFile), "task-finishing.log");
  fs.writeFileSync(logFile, "", "utf8");
  const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
  const worker = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import fs from "node:fs";
       const { upsertJob, writeJobFile } = await import(${JSON.stringify(stateModule)});
       const [workspace, fakeStatePath, recorded] = process.argv.slice(1);
       process.on("SIGTERM", () => {});
       const timer = setInterval(() => {
         let interrupted = false;
         try {
           interrupted = Boolean(JSON.parse(fs.readFileSync(fakeStatePath, "utf8")).lastInterrupt);
         } catch {}
         if (!interrupted) return;
         clearInterval(timer);
         const done = { id: "task-finishing", pid: null, completedAt: new Date().toISOString(), ...JSON.parse(recorded) };
         writeJobFile(workspace, "task-finishing", { threadId: "thr_1", turnId: "turn_1", title: "Codex Task", result: { rawOutput: "The answer." }, rendered: "The answer.\\n", ...done });
         upsertJob(workspace, done);
         process.exit(0);
       }, 20);`,
      workspace,
      fakeStatePath,
      JSON.stringify(recorded)
    ],
    { stdio: "ignore" }
  );
  const running = {
    id: "task-finishing",
    status: "running",
    title: "Codex Task",
    jobClass: "task",
    pid: worker.pid,
    threadId: "thr_1",
    turnId: "turn_1",
    logFile
  };
  writeJobFile(workspace, "task-finishing", running);
  upsertJob(workspace, running);

  try {
    const cancelled = run("node", [SCRIPT, "cancel", "task-finishing", "--json"], {
      cwd: workspace,
      env: { ...buildEnv(binDir), FAKE_CODEX_SLOW_SETTLE: "1" }
    });
    assert.equal(cancelled.status, 0, cancelled.stderr);
    check({
      payload: JSON.parse(cancelled.stdout),
      stored: JSON.parse(fs.readFileSync(jobFile, "utf8")),
      indexed: loadState(workspace).jobs.find((job) => job.id === "task-finishing"),
      result: () => run("node", [SCRIPT, "result", "task-finishing"], { cwd: workspace, env: buildEnv(binDir) })
    });
  } finally {
    worker.kill("SIGKILL");
  }
}

test("a job that finishes while its cancel is on the way keeps its result", async () => {
  await cancelWhileWorkerRecords({ status: "completed", phase: "done" }, ({ payload, stored, indexed, result }) => {
    assert.equal(payload.status, "completed");
    assert.equal(payload.cancelled, false);
    assert.equal(stored.status, "completed");
    assert.equal(stored.result.rawOutput, "The answer.");
    assert.equal(indexed.status, "completed");
    assert.match(result().stdout, /The answer\./);
  });
});

test("a run the cancel itself interrupted is cancelled, even when its worker records the interrupted turn first", async () => {
  // Codex ends an interrupted turn as a failed run. A worker that is slow to stop, as on Windows,
  // records that before the cancel looks.
  await cancelWhileWorkerRecords(
    {
      status: "failed",
      phase: "failed",
      errorMessage: "Codex Task ended with status interrupted.",
      result: { rawOutput: "" },
      rendered: "Codex Task ended with status interrupted.\n"
    },
    ({ payload, stored, indexed, result }) => {
      assert.equal(payload.status, "cancelled");
      assert.equal(payload.cancelled, true);
      assert.equal(stored.status, "cancelled");
      assert.equal(stored.errorMessage, "Cancelled by user.");
      assert.equal(indexed.status, "cancelled");
      const shown = result().stdout;
      assert.match(shown, /Status: cancelled/);
      assert.match(shown, /Cancelled by user\./);
      assert.doesNotMatch(shown, /ended with status interrupted/);
    }
  );
});

test("a cancelled run keeps what it had written, shown as unfinished", async () => {
  await cancelWhileWorkerRecords(
    { status: "failed", phase: "failed", result: { rawOutput: "Half an answer." }, rendered: "Half an answer.\n" },
    ({ stored, result }) => {
      assert.equal(stored.status, "cancelled");
      assert.equal(stored.result.rawOutput, "Half an answer.");
      assert.match(result().stdout, /^Cancelled by user\. What Codex had written by then:\n\nHalf an answer\.\n/);
    }
  );
});

test("a final log line that cannot be written does not turn a finished run into a failed one", async (t) => {
  const workspace = makeTempDir();
  // A log path that cannot be appended to: a folder stands where the file should be.
  const logFile = path.join(makeTempDir(), "job.log");
  fs.mkdirSync(logFile);
  const job = { id: "task-log", workspaceRoot: workspace, title: "Codex Task", jobClass: "task", logFile };
  const written = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  t.after(() => {
    process.stderr.write = originalWrite;
  });

  const execution = await runTrackedJob(job, async () => ({
    exitStatus: 0,
    threadId: "thr_1",
    turnId: "turn_1",
    payload: { rawOutput: "ok" },
    rendered: "ok\n",
    summary: "ok"
  }));
  process.stderr.write = originalWrite;

  assert.equal(execution.payload.rawOutput, "ok");
  assert.equal(loadState(workspace).jobs.find((entry) => entry.id === "task-log").status, "completed");
  assert.equal(JSON.parse(fs.readFileSync(resolveJobFile(workspace, "task-log"), "utf8")).status, "completed");

  // The user is told, and in a line that is not taken for progress: the commands leave framed
  // progress out of what they return, and so does `command-output` for a command that was moved to
  // the background. It says what was missed, and that the result is there: the later commands
  // find this run like any other.
  const warning = written.join("");
  assert.match(warning, /^Warning: the run finished and its result is saved, but the job's log could not be written: .+\n$/);
  assert.doesNotMatch(warning, /\/codex:/);
  const progress = formatCapturedProgress("Turn started (turn_1).");
  assert.equal(renderCommandOutput(`${progress}${warning}ok\n\n[exited with code 0]\n`), `${warning}ok\n`);
});

/**
 * Runs a job to its end while the files named cannot be put in place, as when another program
 * holds them. `finished` is what the run has to tell of itself besides its answer.
 */
async function finishWhileHeld(t, jobId, isHeld, finished = {}) {
  const workspace = makeTempDir();
  const logFile = path.join(makeTempDir(), "job.log");
  const job = { id: jobId, workspaceRoot: workspace, title: "Codex Task", jobClass: "task", logFile };
  const written = [];
  const originalWrite = process.stderr.write;
  const originalRename = fs.renameSync;
  t.after(() => {
    process.stderr.write = originalWrite;
  });
  const execution = await runTrackedJob(job, async () => {
    // From here on: the record that the job runs is written, its last ones are not.
    t.mock.method(fs, "renameSync", (from, to) => {
      if (isHeld(String(to), workspace)) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
      }
      return originalRename(from, to);
    });
    process.stderr.write = (chunk) => {
      written.push(String(chunk));
      return true;
    };
    return { exitStatus: 0, threadId: "thr_1", turnId: "turn_1", payload: { rawOutput: "ok" }, rendered: "ok\n", summary: "ok", ...finished };
  });
  process.stderr.write = originalWrite;
  t.mock.restoreAll();
  return { workspace, logFile, execution, warning: written.join("") };
}

test("a result that cannot be saved is said to be what is missing, on stderr and in the job's log", async (t) => {
  const jobFile = (workspace) => resolveJobFile(workspace, "task-held");
  const { workspace, logFile, execution, warning } = await finishWhileHeld(t, "task-held", (to, root) => path.resolve(to) === path.resolve(jobFile(root)));

  // The run stands, and the job list has it as finished.
  assert.equal(execution.payload.rawOutput, "ok");
  assert.equal(loadState(workspace).jobs.find((entry) => entry.id === "task-held").status, "completed");
  // The job file is the one from the job's start: it has no result for /codex:result to show
  // or for /codex:undo to go by, and the warning says that and no more.
  assert.equal(JSON.parse(fs.readFileSync(jobFile(workspace), "utf8")).status, "running");
  assert.match(warning, /^Warning: the run finished, but its result could not be saved, so \/codex:result and \/codex:undo will not have it: EPERM.+\n$/);
  assert.doesNotMatch(warning, /\/codex:status|--resume/);
  // A background job's worker writes its stderr nowhere: the job's log has the warning too.
  const log = fs.readFileSync(logFile, "utf8");
  assert.ok(log.includes(warning.trimEnd()), log);
  assert.match(log, /Final output\nok\n/);
  // And /codex:result, which has no result to show for this job, names that log.
  const shown = renderStoredJobResult(resolveResultJob(workspace, "task-held").job, readStoredJob(workspace, "task-held"));
  assert.ok(
    shown.endsWith(
      `No captured result payload was stored for this job.\n\nThe job's log has what the run did, and its answer under "Final output" if it came to one: ${logFile}\n`
    ),
    shown
  );
});

test("with neither the result nor the job list written, the warning says how the job will be listed", async (t) => {
  const { workspace, logFile, execution, warning } = await finishWhileHeld(t, "task-lost", () => true);

  assert.equal(execution.payload.rawOutput, "ok");
  // Both still say that the job runs. The next command that lists jobs finds its worker gone.
  assert.equal(loadState(workspace).jobs.find((entry) => entry.id === "task-lost").status, "running");
  assert.equal(JSON.parse(fs.readFileSync(resolveJobFile(workspace, "task-lost"), "utf8")).status, "running");
  assert.match(
    warning,
    /^Warning: the run finished, but its result could not be saved, so \/codex:result and \/codex:undo will not have it and \/codex:status will list the job as failed, or as cancelled if the session ends first: EPERM.+; .*EPERM.+\n$/
  );
  assert.ok(fs.readFileSync(logFile, "utf8").includes(warning.trimEnd()));

  // The next command that lists jobs finds the worker gone and records the job as failed, with
  // the one reason it can know of. /codex:result names the log for that job too: the answer is
  // there, and after it the warning that says what happened.
  upsertJob(workspace, { id: "task-lost", pid: deadPid() });
  const shown = renderStoredJobResult(resolveResultJob(workspace, "task-lost").job, readStoredJob(workspace, "task-lost"));
  assert.match(shown, /^Status: failed$/m);
  assert.ok(
    shown.endsWith(
      `exited before the job recorded a result, for example after a timeout, a crash, or a restart.\n\nThe job's log has what the run did, and its answer under "Final output" if it came to one: ${logFile}\n`
    ),
    shown
  );
  assert.match(fs.readFileSync(logFile, "utf8"), /Final output\nok\n/);
});

test("a job list that could not be written gets from the job's own file all that the run left there", async (t) => {
  // A run that left a dev server running on its own thread and on a subagent's (--keep-processes).
  const finished = {
    jobClass: "task",
    model: "gpt-6.2-sol",
    effort: "medium",
    tokenUsage: { total: { totalTokens: 1200 } },
    keptProcessThreads: ["thr_1", "thr_sub"],
    permissions: ":workspace",
    write: true
  };
  const { workspace, warning } = await finishWhileHeld(t, "task-unlisted", (to) => path.basename(to) === "state.json", finished);
  const listed = () => loadState(workspace).jobs.find((entry) => entry.id === "task-unlisted");

  // The job file has the run. The list still has the job as running, without any of it.
  const stored = JSON.parse(fs.readFileSync(resolveJobFile(workspace, "task-unlisted"), "utf8"));
  assert.equal(stored.status, "completed");
  assert.deepEqual(stored.keptProcessThreads, ["thr_1", "thr_sub"]);
  assert.equal(listed().status, "running");
  assert.equal(listed().keptProcessThreads, undefined);
  assert.match(warning, /^Warning: the run finished and its result is saved, but the job list could not be written: EPERM.+\n$/);

  // The run's worker is gone, and the next command that lists jobs takes the job for lost. It
  // was run by this process here, so the list is given a process that is gone.
  upsertJob(workspace, { id: "task-unlisted", pid: deadPid() });
  reconcileStaleJobs(workspace, { isAlive: () => false });

  const job = listed();
  assert.equal(job.status, "completed");
  assert.equal(job.phase, "done");
  assert.equal(job.pid, null);
  assert.equal(job.completedAt, stored.completedAt);
  assert.equal(job.threadId, "thr_1");
  assert.equal(job.turnId, "turn_1");
  // A session's end reads these from the list to stop the dev server, and so does whatever
  // decides whether the runtime is still needed. With only the status taken over, the server
  // outlived its session, or lost its runtime to another session's end.
  assert.deepEqual(job.keptProcessThreads, ["thr_1", "thr_sub"]);
  // And /codex:status shows these.
  assert.equal(job.model, "gpt-6.2-sol");
  assert.equal(job.effort, "medium");
  assert.deepEqual(job.tokenUsage, { total: { totalTokens: 1200 } });
  assert.equal(job.permissions, ":workspace");
  assert.equal(job.write, true);
});

const STOPPED_AT = "2026-01-01T00:00:00.000Z";

/**
 * Runs a job that is recorded as stopped while its run goes on, as /codex:cancel and a session's
 * end record a job whose worker they could not stop (it runs in another process namespace, or
 * outlived its signal), and gives what the run then leaves. `where` says which records get the
 * stop, and `end` is how the run ends after it.
 */
async function finishAfterStop(jobId, where, end) {
  const workspace = makeTempDir();
  const logFile = path.join(makeTempDir(), "job.log");
  const job = { id: jobId, workspaceRoot: workspace, title: "Codex Task", jobClass: "task", summary: "investigate the flaky test", logFile };
  const stop = { status: "cancelled", phase: "cancelled", pid: null, completedAt: STOPPED_AT, errorMessage: "Cancelled by user." };
  let error = null;
  const execution = await runTrackedJob(job, async () => {
    if (where.file) {
      const stored = JSON.parse(fs.readFileSync(resolveJobFile(workspace, jobId), "utf8"));
      writeJobFile(workspace, jobId, { ...stored, ...stop, cancelledAt: STOPPED_AT });
    }
    if (where.list) {
      upsertJob(workspace, { id: jobId, ...stop });
    }
    return end();
  }).catch((caught) => {
    error = caught;
    return null;
  });
  return {
    workspace,
    logFile,
    execution,
    error,
    stored: JSON.parse(fs.readFileSync(resolveJobFile(workspace, jobId), "utf8")),
    indexed: loadState(workspace).jobs.find((entry) => entry.id === jobId)
  };
}

// How a run ends whose turn was interrupted: Codex ends that turn as a failed run.
const interruptedRun = () => ({
  exitStatus: 1,
  threadId: "thr_1",
  turnId: "turn_1",
  errorMessage: "Codex Task ended with status interrupted.",
  payload: { rawOutput: "Half an answer.", failed: true, failureMessage: "Codex Task ended with status interrupted." },
  rendered: "Codex Task ended with status interrupted. What Codex had written by then:\n\nHalf an answer.\n",
  summary: "Codex Task ended with status interrupted."
});

for (const [records, where] of [
  ["its file and the list", { file: true, list: true }],
  // A stop recorded between the worker's look at its file and its own write there, which then
  // replaces it: the list still has it.
  ["the list alone", { list: true }],
  ["its file alone", { file: true }]
]) {
  test(`a job recorded as stopped in ${records} while its run went on stays stopped when the run then fails`, async () => {
    const { workspace, stored, indexed } = await finishAfterStop("task-stopped", where, interruptedRun);

    // Written over by the run's own end, the job was listed as failed after its cancel had said
    // cancelled, and its file and the list could disagree.
    for (const record of [stored, indexed]) {
      assert.equal(record.status, "cancelled");
      assert.equal(record.phase, "cancelled");
      assert.equal(record.pid, null);
      assert.equal(record.errorMessage, "Cancelled by user.");
      assert.equal(record.completedAt, STOPPED_AT);
      assert.equal(record.threadId, "thr_1");
      assert.equal(record.turnId, "turn_1");
    }
    assert.equal(stored.cancelledAt, STOPPED_AT);
    // What the run has to show stays, without the text it rendered for a failed run.
    assert.equal(stored.result.rawOutput, "Half an answer.");
    assert.equal(stored.rendered, undefined);
    // The list still says what the job was asked, not how the stopped run ended.
    assert.equal(indexed.summary, "investigate the flaky test");
    const shown = renderStoredJobResult(resolveResultJob(workspace, "task-stopped").job, readStoredJob(workspace, "task-stopped"));
    assert.match(shown, /^Cancelled by user\. What Codex had written by then:\n\nHalf an answer\.\n/);
    assert.doesNotMatch(shown, /ended with status interrupted/);
  });
}

test("a run that throws after its job was recorded as stopped leaves the stop, and one with no stop is failed", async () => {
  const closed = () => {
    throw new Error("The connection to the shared Codex runtime closed before it answered.");
  };
  for (const where of [{ file: true, list: true }, { list: true }, { file: true }]) {
    const { error, stored, indexed } = await finishAfterStop("task-threw", where, closed);
    assert.match(error.message, /connection to the shared Codex runtime closed/);
    for (const record of [stored, indexed]) {
      assert.equal(record.status, "cancelled", JSON.stringify(where));
      assert.equal(record.phase, "cancelled");
      assert.equal(record.pid, null);
      assert.equal(record.errorMessage, "Cancelled by user.");
      assert.equal(record.completedAt, STOPPED_AT);
    }
    assert.equal(stored.cancelledAt, STOPPED_AT);
  }

  const plain = await finishAfterStop("task-threw", {}, closed);
  assert.match(plain.error.message, /connection to the shared Codex runtime closed/);
  for (const record of [plain.stored, plain.indexed]) {
    assert.equal(record.status, "failed");
    assert.equal(record.phase, "failed");
    assert.match(record.errorMessage, /connection to the shared Codex runtime closed/);
    assert.notEqual(record.completedAt, STOPPED_AT);
  }
  assert.equal(plain.stored.cancelledAt, undefined);
});

test("a run that fails with no stop recorded is failed, with what it rendered", async () => {
  const { stored, indexed } = await finishAfterStop("task-failed", {}, interruptedRun);
  for (const record of [stored, indexed]) {
    assert.equal(record.status, "failed");
    assert.equal(record.phase, "failed");
    assert.equal(record.errorMessage, "Codex Task ended with status interrupted.");
  }
  assert.equal(stored.cancelledAt, undefined);
  assert.match(stored.rendered, /^Codex Task ended with status interrupted\./);
  assert.equal(indexed.summary, "Codex Task ended with status interrupted.");
});

test("a run that completes after its job was recorded as stopped is recorded as completed", async () => {
  // Nothing had stopped its turn: the answer is there, and a stop left standing would show it as
  // cut short. A cancel that finds the run already completed keeps it as completed too.
  const { stored, indexed, logFile } = await finishAfterStop("task-ran-on", { file: true, list: true }, () => ({
    exitStatus: 0,
    threadId: "thr_1",
    turnId: "turn_1",
    payload: { rawOutput: "The answer." },
    rendered: "The answer.\n",
    summary: "The answer."
  }));

  for (const record of [stored, indexed]) {
    assert.equal(record.status, "completed");
    assert.equal(record.phase, "done");
    assert.equal(record.pid, null);
    // The stop's message goes with the stop.
    assert.equal(record.errorMessage, undefined);
    assert.notEqual(record.completedAt, STOPPED_AT);
  }
  assert.equal(stored.cancelledAt, undefined);
  assert.equal(stored.result.rawOutput, "The answer.");
  assert.equal(stored.rendered, "The answer.\n");
  assert.equal(indexed.summary, "The answer.");
  assert.match(fs.readFileSync(logFile, "utf8"), /Final output\nThe answer\.\n\[[^\]]+\] The run finished after the job had been recorded as stopped/);
});

test("a job with this process's own number in another process namespace is not taken for the one this process runs", () => {
  const workspace = makeTempDir();
  // By the clock this job started long before the system did, so its worker is gone.
  const job = {
    id: "task-same-number",
    status: "running",
    jobClass: "task",
    pid: process.pid,
    worker: { bootId: "boot", startTicks: "1", pidNamespace: "pid:[4026532281]" },
    startedAt: "2020-01-01T00:00:00.000Z"
  };
  upsertJob(workspace, job);
  const status = () => loadState(workspace).jobs.find((entry) => entry.id === job.id).status;

  // In this process's own namespace the number is this process: the job is the one it runs.
  reconcileStaleJobs(workspace, { isElsewhere: () => false });
  assert.equal(status(), "running");
  // Recorded in another namespace, the number is some other process's there. The job goes by
  // the clock like every job of a worker there, and no longer stays running for this command.
  reconcileStaleJobs(workspace, { isElsewhere: () => true });
  assert.equal(status(), "failed");
});

test("result with the id of a job that is still running says so", () => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "task-busy", status: "running", jobClass: "task", pid: process.pid });
  upsertJob(workspace, { id: "task-waiting", status: "queued", jobClass: "task", pid: process.pid });
  upsertJob(workspace, { id: "task-done", status: "completed", jobClass: "task" });

  assert.throws(() => resolveResultJob(workspace, "task-busy"), /Job task-busy is still running\./);
  assert.throws(() => resolveResultJob(workspace, "task-wait"), /Job task-waiting is still queued\./);
  assert.throws(() => resolveResultJob(workspace, "task-nope"), /No job found for "task-nope"/);
  assert.equal(resolveResultJob(workspace, "task-done").job.id, "task-done");
  assert.equal(resolveResultJob(workspace, "").job.id, "task-done");
});

test(
  "a running job's record names its worker by more than a process id",
  { skip: WORKERS_ARE_TOLD_APART ? false : "this system has nothing to tell a worker by" },
  async () => {
    const workspace = makeTempDir();
    const job = { id: "task-named", workspaceRoot: workspace, title: "Codex Task", jobClass: "task" };
    let during = null;
    await runTrackedJob(job, async () => {
      const indexed = loadState(workspace).jobs.find((entry) => entry.id === "task-named");
      during = {
        indexed,
        stored: JSON.parse(fs.readFileSync(resolveJobFile(workspace, "task-named"), "utf8")),
        // By the clock this job started long before the system did.
        alive: isJobWorkerAlive({ ...indexed, startedAt: "2020-01-01T00:00:00.000Z" }),
        // Another process with the worker's record is not the worker.
        bystander: isJobWorkerAlive({ ...indexed, pid: process.ppid })
      };
      return { exitStatus: 0, threadId: "thr_1", turnId: "turn_1", payload: { rawOutput: "ok" }, rendered: "ok\n", summary: "ok" };
    });

    // The list and the job's own file both say which process runs the job.
    assert.equal(during.indexed.status, "running");
    assert.equal(during.indexed.pid, process.pid);
    assert.ok(during.indexed.worker, "the record names no worker");
    assert.deepEqual(during.stored.worker, during.indexed.worker);
    assert.equal(during.alive, true);
    assert.equal(during.bystander, false);

    assert.equal(loadState(workspace).jobs.find((entry) => entry.id === "task-named").status, "completed");
    if (process.platform === "win32") {
      // The job is over: this process is no longer that job's worker.
      assert.equal(matchesProcessIdentity(during.indexed.worker, process.pid), false);
    }
  }
);
