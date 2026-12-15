import fs from "node:fs";
import process from "node:process";

import { formatCapturedProgress } from "./command-output.mjs";
import { claimWorkerIdentity, releaseWorkerIdentity } from "./process.mjs";
import { readJobFile, resolveJobFile, resolveJobLogFile, upsertJob, upsertJobWith, writeJobFile } from "./state.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";

export function nowIso() {
  return new Date().toISOString();
}

// Codex's plan for a turn, as `[{ step, status }]`, or null when the event carries none.
function normalizePlan(plan) {
  if (!Array.isArray(plan)) {
    return null;
  }
  const steps = plan
    .filter((entry) => typeof entry?.step === "string" && entry.step.trim())
    .map((entry) => ({ step: entry.step.trim(), status: typeof entry.status === "string" ? entry.status : "pending" }));
  return steps.length > 0 ? steps : null;
}

function normalizeProgressEvent(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      plan: normalizePlan(value.plan),
      goal: value.goal && typeof value.goal === "object" ? value.goal : null,
      message: String(value.message ?? "").trim(),
      phase: typeof value.phase === "string" && value.phase.trim() ? value.phase.trim() : null,
      threadId: typeof value.threadId === "string" && value.threadId.trim() ? value.threadId.trim() : null,
      turnId: typeof value.turnId === "string" && value.turnId.trim() ? value.turnId.trim() : null,
      model: typeof value.model === "string" && value.model.trim() ? value.model.trim() : null,
      effort: typeof value.effort === "string" && value.effort.trim() ? value.effort.trim() : null,
      speed: typeof value.speed === "string" && value.speed.trim() ? value.speed.trim() : null,
      runtimeEndpoint: typeof value.runtimeEndpoint === "string" && value.runtimeEndpoint.trim() ? value.runtimeEndpoint.trim() : null,
      stderrMessage: value.stderrMessage == null ? null : String(value.stderrMessage).trim(),
      detail: value.detail === true,
      logTitle: typeof value.logTitle === "string" && value.logTitle.trim() ? value.logTitle.trim() : null,
      logBody: value.logBody == null ? null : String(value.logBody).trimEnd()
    };
  }

  return {
    plan: null,
    goal: null,
    message: String(value ?? "").trim(),
    phase: null,
    threadId: null,
    turnId: null,
    model: null,
    effort: null,
    speed: null,
    runtimeEndpoint: null,
    stderrMessage: String(value ?? "").trim(),
    detail: false,
    logTitle: null,
    logBody: null
  };
}

export function appendLogLine(logFile, message) {
  const normalized = String(message ?? "").trim();
  if (!logFile || !normalized) {
    return;
  }
  fs.appendFileSync(logFile, `[${nowIso()}] ${normalized}\n`, "utf8");
}

export function appendLogBlock(logFile, title, body) {
  if (!logFile || !body) {
    return;
  }
  fs.appendFileSync(logFile, `\n[${nowIso()}] ${title}\n${String(body).trimEnd()}\n`, "utf8");
}

export function createJobLogFile(workspaceRoot, jobId, title) {
  const logFile = resolveJobLogFile(workspaceRoot, jobId);
  fs.writeFileSync(logFile, "", "utf8");
  if (title) {
    appendLogLine(logFile, `Starting ${title}.`);
  }
  return logFile;
}

// The model, reasoning effort and token usage a run reported, leaving out what it did not.
function pickRuntime(execution) {
  const runtime = {};
  if (typeof execution?.model === "string" && execution.model) {
    runtime.model = execution.model;
  }
  if (typeof execution?.effort === "string" && execution.effort) {
    runtime.effort = execution.effort;
  }
  if (execution?.tokenUsage && typeof execution.tokenUsage === "object") {
    runtime.tokenUsage = execution.tokenUsage;
  }
  return runtime;
}

/**
 * What a finished run adds to its job's records besides its status and its result: what it ran
 * with, the threads it left commands running in, and what Codex resolved its permissions to.
 * Taken from the run for the records it writes at its end, and from the job's own file where
 * the job list has to be brought in line with that file (see reconcileStaleJobs).
 */
export function pickFinishedRunFields(source) {
  return {
    ...pickRuntime(source),
    // A session's end reads this to stop what the job left running, and to keep the runtime up for it.
    ...(source?.keptProcessThreads?.length > 0 ? { keptProcessThreads: source.keptProcessThreads } : {}),
    // What Codex resolved a permission profile's name to, and whether that profile can edit
    // files: the job was created with the name as typed and a guess.
    ...(typeof source?.permissions === "string" && source.permissions ? { permissions: source.permissions } : {}),
    ...(typeof source?.write === "boolean" && source.jobClass === "task" ? { write: source.write } : {})
  };
}

/**
 * What the job list takes from a job's own file where that file says the run is over and the
 * list missed it: how the run ended, the thread and turn it ran on, and what it left to tell of
 * itself (see pickFinishedRunFields). Taken by the next command that lists jobs and by a
 * session's end, whichever comes first. `timestamp` stands in where the file says no time.
 */
export function pickFinishedJobFields(stored, timestamp = nowIso()) {
  return {
    status: stored.status,
    phase: stored.phase ?? (stored.status === "completed" ? "done" : stored.status),
    pid: null,
    completedAt: stored.completedAt ?? timestamp,
    ...(stored.errorMessage ? { errorMessage: stored.errorMessage } : {}),
    ...(typeof stored.threadId === "string" && stored.threadId ? { threadId: stored.threadId } : {}),
    ...(typeof stored.turnId === "string" && stored.turnId ? { turnId: stored.turnId } : {}),
    ...pickFinishedRunFields(stored)
  };
}

export function createJobRecord(base, options = {}) {
  const env = options.env ?? process.env;
  const sessionId = env[options.sessionIdEnv ?? SESSION_ID_ENV];
  return {
    ...base,
    createdAt: nowIso(),
    ...(sessionId ? { sessionId } : {})
  };
}

export function createJobProgressUpdater(workspaceRoot, jobId) {
  let lastPhase = null;
  let lastThreadId = null;
  let lastTurnId = null;
  let lastModel = null;
  let lastEffort = null;
  let lastSpeed = null;
  let lastPlan = null;
  let lastGoal = null;

  return (event) => {
    const normalized = normalizeProgressEvent(event);
    const patch = { id: jobId };
    let changed = false;

    if (normalized.phase && normalized.phase !== lastPhase) {
      lastPhase = normalized.phase;
      patch.phase = normalized.phase;
      changed = true;
    }

    if (normalized.threadId && normalized.threadId !== lastThreadId) {
      lastThreadId = normalized.threadId;
      patch.threadId = normalized.threadId;
      changed = true;
    }

    if (normalized.turnId && normalized.turnId !== lastTurnId) {
      lastTurnId = normalized.turnId;
      patch.turnId = normalized.turnId;
      changed = true;
    }

    if (normalized.model && normalized.model !== lastModel) {
      lastModel = normalized.model;
      patch.model = normalized.model;
      changed = true;
    }

    if (normalized.effort && normalized.effort !== lastEffort) {
      lastEffort = normalized.effort;
      patch.effort = normalized.effort;
      changed = true;
    }

    if (normalized.speed && normalized.speed !== lastSpeed) {
      lastSpeed = normalized.speed;
      patch.speed = normalized.speed;
      changed = true;
    }

    if (normalized.runtimeEndpoint && patch.runtimeEndpoint !== normalized.runtimeEndpoint) {
      // A runtime of the job's own: commands that act on the running job connect to it there.
      patch.runtimeEndpoint = normalized.runtimeEndpoint;
      changed = true;
    }

    if (normalized.plan) {
      const planKey = JSON.stringify(normalized.plan);
      if (planKey !== lastPlan) {
        lastPlan = planKey;
        patch.plan = normalized.plan;
        changed = true;
      }
    }

    if (normalized.goal) {
      const goalKey = JSON.stringify(normalized.goal);
      if (goalKey !== lastGoal) {
        lastGoal = goalKey;
        patch.goal = normalized.goal;
        changed = true;
      }
    }

    if (!changed) {
      return;
    }

    upsertJob(workspaceRoot, patch);

    const jobFile = resolveJobFile(workspaceRoot, jobId);
    if (!fs.existsSync(jobFile)) {
      return;
    }

    const storedJob = readJobFile(jobFile);
    writeJobFile(workspaceRoot, jobId, {
      ...storedJob,
      ...patch
    });
  };
}

// How often a line about one item (a command, a file change, a tool call, a message) reaches
// stderr when stderr is not a terminal.
const ITEM_PROGRESS_INTERVAL_MS = 30000;

/**
 * Whether every progress line goes to stderr. In a terminal someone watches them go by. Elsewhere
 * they are read afterwards, all of them: Claude Code's Bash tool hands stderr to Claude with the
 * answer, and a long run's lines about single commands can push the answer past what Claude is
 * shown of a command's output. CODEX_COMPANION_PROGRESS=all asks for every line anyway.
 */
function showsEveryProgressLine(env = process.env) {
  return Boolean(process.stderr.isTTY) || env.CODEX_COMPANION_PROGRESS === "all";
}

export function createProgressReporter({
  stderr = false,
  logFile = null,
  onEvent = null,
  everyLine = showsEveryProgressLine(),
  now = Date.now
} = {}) {
  if (!stderr && !logFile && !onEvent) {
    return null;
  }

  let lastItemLineAt = Number.NEGATIVE_INFINITY;
  return (eventOrMessage) => {
    const event = normalizeProgressEvent(eventOrMessage);
    const stderrMessage = event.stderrMessage ?? event.message;
    // Without a terminal, the lines about single items thin out to one now and then, which still
    // shows what Codex is busy with. The log below keeps every line.
    const shown = !event.detail || everyLine || now() - lastItemLineAt >= ITEM_PROGRESS_INTERVAL_MS;
    if (stderr && stderrMessage && shown) {
      if (event.detail) {
        lastItemLineAt = now();
      }
      const captured = !process.stderr.isTTY && process.env.CLAUDE_PID;
      process.stderr.write(captured ? formatCapturedProgress(stderrMessage) : `[codex] ${stderrMessage}\n`);
    }
    // Progress is reported from inside Codex's notification handler, where a throw would crash
    // the run: a log or job file another process holds (Windows, a virus scanner) or a full disk
    // may cost a progress line, not the run and its result.
    try {
      appendLogLine(logFile, event.message);
      appendLogBlock(logFile, event.logTitle, event.logBody);
    } catch {
      // See above.
    }
    try {
      onEvent?.(event);
    } catch {
      // See above.
    }
  };
}

function readStoredJobOrNull(workspaceRoot, jobId) {
  const jobFile = resolveJobFile(workspaceRoot, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

/**
 * What to say when part of a finished run's record could not be written: which part, and what
 * that costs. The job file holds the result, which /codex:result shows and /codex:undo goes by.
 * The job list is brought in line with the job file by the next command that lists jobs: it
 * gets from the job file what its own last write would have put there (see reconcileStaleJobs),
 * all but the run's one-line summary, which the job file does not have. With neither written,
 * that command finds the job still "running" and its worker gone, and records it as failed,
 * and a session that ends before any such command records it as stopped with the session.
 *
 * @param {Array<{ what: "result" | "list" | "log", message: string }>} failures
 */
function describeRecordingFailure(failures) {
  const missed = new Set(failures.map((failure) => failure.what));
  const reasons = failures.map((failure) => failure.message).join("; ");
  if (missed.has("result")) {
    const listed = missed.has("list") ? " and /codex:status will list the job as failed, or as cancelled if the session ends first" : "";
    return `Warning: the run finished, but its result could not be saved, so /codex:result and /codex:undo will not have it${listed}: ${reasons}`;
  }
  const parts = [missed.has("list") ? "the job list" : null, missed.has("log") ? "the job's log" : null].filter(Boolean).join(" and ");
  return `Warning: the run finished and its result is saved, but ${parts} could not be written: ${reasons}`;
}

/**
 * The stop that /codex:cancel or a session's end recorded for a job while its run went on: the
 * first of `records` (the job's own file, its entry in the list) that says so, or null. Both
 * stop the worker before they record, so only a worker they could not stop gets to its last
 * writes after one: a worker in another process namespace, which is not signalled (see
 * terminateJobWorker), or one that outlived its signal.
 */
function findRecordedStop(records) {
  return records.find((record) => record?.status === "cancelled") ?? null;
}

/** How a job that was stopped ended, for a record of it: what the stop `stop` said. */
function stoppedFields(stop) {
  return {
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt: stop.completedAt ?? nowIso(),
    ...(stop.errorMessage ? { errorMessage: stop.errorMessage } : {})
  };
}

function readStoredJobQuietly(workspaceRoot, jobId) {
  try {
    return readStoredJobOrNull(workspaceRoot, jobId);
  } catch {
    return null;
  }
}

export async function runTrackedJob(job, runner, options = {}) {
  // Taken before the record says that the job runs, so that the record names its worker: the
  // process id alone is another process's once the worker is gone (see claimWorkerIdentity).
  const worker = await claimWorkerIdentity(job.id).catch(() => null);
  try {
    return await runAsWorker(job, runner, options, worker);
  } finally {
    await releaseWorkerIdentity(worker).catch(() => {});
  }
}

async function runAsWorker(job, runner, options, worker) {
  const runningRecord = {
    ...job,
    status: "running",
    startedAt: nowIso(),
    phase: "starting",
    pid: process.pid,
    ...(worker ? { worker } : {}),
    logFile: options.logFile ?? job.logFile ?? null
  };
  writeJobFile(job.workspaceRoot, job.id, runningRecord);
  upsertJob(job.workspaceRoot, runningRecord);

  let execution;
  try {
    execution = await runner();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const existing = readStoredJobOrNull(job.workspaceRoot, job.id) ?? runningRecord;
    const completedAt = nowIso();
    // A stop that was recorded while the run went on stands: the run then failed because it
    // was stopped (its turn interrupted, its runtime stopped with the session). Written over
    // the stop, that failure had the job listed as failed after its cancel had said cancelled.
    const ended = (stop) => (stop ? stoppedFields(stop) : { status: "failed", phase: "failed", errorMessage, pid: null, completedAt });
    const writeFailure = (stop) =>
      writeJobFile(job.workspaceRoot, job.id, {
        ...existing,
        ...ended(stop),
        ...(stop ? { cancelledAt: stop.cancelledAt ?? stop.completedAt ?? completedAt } : {}),
        logFile: options.logFile ?? job.logFile ?? existing.logFile ?? null
      });
    const stopInFile = findRecordedStop([existing]);
    writeFailure(stopInFile);
    upsertJobWith(job.workspaceRoot, job.id, (entry) => {
      // Looked at again under the lock that a cancel and a session's end record under: one
      // of them may have recorded its stop since the look above, or in the list alone.
      const stop = stopInFile ?? findRecordedStop([entry]);
      if (stop && !stopInFile) {
        try {
          writeFailure(stop);
        } catch {
          // The job's file keeps the failure written above. The list, which says how the job
          // ended, keeps the stop, and the error that ended the run is the one to pass on.
        }
      }
      return { id: job.id, ...ended(stop) };
    });
    throw error;
  }

  const completionStatus = execution.exitStatus === 0 ? "completed" : "failed";
  const completedAt = nowIso();
  // A turn can fail on the Codex side without throwing; keep its reason with the job.
  const failure =
    completionStatus === "failed" && execution.errorMessage ? { errorMessage: execution.errorMessage } : {};
  const finished = pickFinishedRunFields(execution);
  // The run is over and has its result. A record of it that cannot be written (a file Windows or
  // a virus scanner holds, a full disk) must not turn it into a failed run: each record below is
  // tried on its own, and the next command that lists jobs brings the index in line with the job
  // file when only the index was missed.
  const recordingErrors = [];
  const record = (what, write) => {
    try {
      write();
    } catch (error) {
      recordingErrors.push({ what, message: error instanceof Error ? error.message : String(error) });
    }
  };
  // A stop that was recorded while the run went on (see findRecordedStop) stands over a run
  // that then failed: that failure is the stop taking effect, as it is where a cancel finds
  // the interrupted run already recorded. The record keeps what the run has to show, without
  // the text it rendered for a failed run. A run that completed all the same is recorded as
  // completed, which is what happened: nothing had stopped its turn.
  const stands = (found) => (completionStatus === "failed" ? found : null);
  const ended = (stop) =>
    stop
      ? stoppedFields(stop)
      : { status: completionStatus, phase: completionStatus === "completed" ? "done" : "failed", pid: null, completedAt, ...failure };
  let stopFound = findRecordedStop([readStoredJobQuietly(job.workspaceRoot, job.id)]);
  let stop = stands(stopFound);
  let resultError = null;
  const saveResult = () => {
    try {
      writeJobFile(job.workspaceRoot, job.id, {
        ...runningRecord,
        threadId: execution.threadId ?? null,
        turnId: execution.turnId ?? null,
        ...ended(stop),
        ...finished,
        result: execution.payload,
        ...(stop ? { cancelledAt: stop.cancelledAt ?? stop.completedAt ?? completedAt } : { rendered: execution.rendered })
      });
      resultError = null;
    } catch (error) {
      resultError = error;
    }
  };
  saveResult();
  record("list", () =>
    upsertJobWith(job.workspaceRoot, job.id, (entry) => {
      // Looked at again under the lock that a cancel and a session's end record under: one of
      // them may have recorded its stop since the look above, or in the list alone. The job
      // file then follows the list.
      stopFound ??= findRecordedStop([entry]);
      if (!stop && stands(stopFound)) {
        stop = stopFound;
        saveResult();
      }
      return {
        id: job.id,
        threadId: execution.threadId ?? null,
        turnId: execution.turnId ?? null,
        // A job whose stop stands keeps the line that says what it was asked: the run's own
        // line would be the failure the stop caused. One that completed after a stop was
        // recorded no longer has the stop's message.
        ...(stop ? {} : { summary: execution.summary }),
        ...(stopFound && !stop ? { errorMessage: undefined } : {}),
        ...ended(stop),
        ...finished
      };
    })
  );
  if (resultError) {
    recordingErrors.unshift({ what: "result", message: resultError instanceof Error ? resultError.message : String(resultError) });
  }
  const logFile = options.logFile ?? job.logFile ?? null;
  record("log", () => {
    appendLogBlock(logFile, "Final output", execution.rendered);
    if (stopFound && !stop) {
      appendLogLine(logFile, "The run finished after the job had been recorded as stopped: nothing had stopped its turn. Its result is recorded.");
    }
  });
  if (recordingErrors.length > 0) {
    const warning = describeRecordingFailure(recordingErrors);
    // Keep this outside the progress framing. The user needs to know what later commands will lack.
    process.stderr.write(`${warning}\n`);
    // The worker of a background job has no stderr that anyone reads: its log is the place left.
    try {
      appendLogLine(logFile, warning);
    } catch {
      // The log is what could not be written.
    }
  }
  return execution;
}
