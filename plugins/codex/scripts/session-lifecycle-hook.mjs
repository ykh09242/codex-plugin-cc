#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { isJobWorkerAlive, isProcessAlive, isWorkerInAnotherNamespace, terminateProcessTree, terminateProcessTrees } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  brokerPidToSignal,
  clearBrokerSession,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  SESSION_END_EXIT_RESERVE_MS,
  SESSION_END_STAYING_RUNTIME_WAIT_MS,
  SESSION_END_STOP_RESERVE_MS,
  sendBrokerShutdown,
  sessionEndRecordWaitMs,
  sessionEndWaitMs,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import {
  listRuntimeJobs,
  listWorkspaceStateDirs,
  loadState,
  pinWorkspaceStateDir,
  resolveJobFile,
  resolveStateDir,
  updateState,
  withPinnedWorkspaceStateDir,
  writeJobFile
} from "./lib/state.mjs";
import { appendLogLine, nowIso, pickFinishedJobFields, readStoredJobOrNull } from "./lib/tracked-jobs.mjs";
import { forgetClaudeSession, rememberClaudeSession } from "./lib/claude-session.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import { readStdinSync } from "./lib/fs.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

function readHookInput() {
  const raw = readStdinSync().trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

/**
 * Appends an export to CLAUDE_ENV_FILE unless the same line is already there. SessionStart runs
 * again on resume and after compaction while the file persists, so appending unconditionally
 * grew the file with every start until Bash calls failed with E2BIG in long sessions.
 */
function appendEnvVar(name, value) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile || value == null || value === "") {
    return;
  }
  const line = `export ${name}=${shellEscape(value)}`;
  let existing = "";
  try {
    existing = fs.readFileSync(envFile, "utf8");
  } catch {
    // The file does not exist yet.
  }
  if (existing.split(/\r?\n/).includes(line)) {
    return;
  }
  const separator = existing && !existing.endsWith("\n") ? "\n" : "";
  fs.appendFileSync(envFile, `${separator}${line}\n`, "utf8");
}

function isActiveJob(job) {
  return job.status === "queued" || job.status === "running";
}

/** The repository's jobs, or null when its state file is there but cannot be read right now. */
function readJobs(workspaceRoot, endingSessionId) {
  try {
    return listRuntimeJobs(workspaceRoot, undefined, { endingSessionId });
  } catch {
    return null;
  }
}

function keptProcessThreads(job) {
  return Array.isArray(job?.keptProcessThreads) ? job.keptProcessThreads.filter(Boolean) : [];
}

// Set when a wait on the runtime was given up on: its request still holds the connection open.
let gaveUpOnAWait = false;
// Set when part of the cleanup failed. The hook goes on with the rest, and says so as it exits.
let failed = false;

function reportFailure(message) {
  failed = true;
  process.stderr.write(`[codex] ${message}\n`);
}

/** The promise's value, or `fallback` when it fails or takes longer than `ms`. */
function within(ms, promise, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      gaveUpOnAWait = true;
      resolve(fallback);
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

/**
 * Whether another Claude session in this repository still needs the shared Codex runtime, which
 * belongs to the repository, not to one session. It does while one of its jobs runs there:
 * stopping the runtime would cut that job off mid-turn. It also does while a finished job of its
 * left commands running there with --keep-processes (a dev server, say), which are promised to
 * last until that session ends, not until some other one does.
 */
async function otherSessionNeedsRuntime(cwd, jobs, sessionId, endpoint, reserveForLater) {
  const others = jobs.filter((job) => !sessionId || job.sessionId !== sessionId);
  if (others.some((job) => isActiveJob(job) && isJobWorkerAlive(job))) {
    return true;
  }
  // The index may still say "running" while the job file names kept commands.
  const keptThreads = others.flatMap(keptProcessThreads);
  if (keptThreads.length === 0 || !endpoint) {
    return false;
  }
  // The record can be stale: the commands may have ended, or been stopped by hand. A runtime that
  // does not say in time counts like one that could not say: it stays.
  const { findThreadsWithBackgroundProcesses } = await import("./lib/codex.mjs");
  const stillRunning = await within(sessionEndWaitMs(500, 700 + reserveForLater), findThreadsWithBackgroundProcesses(cwd, endpoint, keptThreads), null);
  return stillRunning === null || stillRunning.length > 0;
}

const SESSION_ENDED_MESSAGE = "Stopped when the Claude Code session ended.";
// The same words /codex:cancel puts into the log of such a job.
const WORKER_NOT_SIGNALLED_MESSAGE = "The job's worker runs in another process namespace and was not signalled.";

/** Waits a moment for workers that were just stopped, so nothing they still write comes after what is read next. */
function waitForWorkersToExit(pids, timeoutMs = 150) {
  const deadline = Date.now() + timeoutMs;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const running = () => pids.some((pid) => pid !== process.pid && isProcessAlive(pid));
  while (running() && Date.now() < deadline) {
    Atomics.wait(cell, 0, 0, 10);
  }
}

/**
 * Stops the ending session's queued and running jobs and records them as cancelled. Their
 * records stay, and so do those of its finished jobs: a session that is resumed keeps its id, and
 * still shows, undoes and continues its jobs. Taking a job off the list deletes its result, log,
 * diff and undo backup, so that is left to /codex:clear and to the cap on the list.
 *
 * `keptInJobFiles` is given, by job, the threads that the jobs' own files named as having
 * commands kept running, including any the worker never wrote to the list.
 */
function cleanupSessionJobs(workspaceRoot, sessionId, { keepSharedRuntime = false, keptInJobFiles = new Map() } = {}) {
  if (!workspaceRoot || !sessionId) {
    return;
  }

  // A process id that is in use, but not by the job's worker (see isJobWorkerAlive): the worker is
  // gone, with a restart of the system or on its own, and the number is another process's by now.
  // Nothing is signaled for such a job here. The next command that lists jobs records it as lost.
  const workerIsGone = (job) => isActiveJob(job) && isProcessAlive(job.pid) && !isJobWorkerAlive(job);
  const endsWithSession = (job) =>
    job.sessionId === sessionId && !workerIsGone(job) && (isActiveJob(job) || keptProcessThreads(job).length > 0);
  const initial = loadState(workspaceRoot);
  const ownedBySession = (owner) => owner.sessionId === sessionId;
  if (!initial.jobs.some(endsWithSession) && !initial.keptProcessOwners?.some(ownedBySession)) {
    return;
  }

  const stoppedLogs = [];
  const notSignalled = [];
  const unwritten = [];
  // A record that cannot be written (another program holds the file, the disk is full) does not
  // undo the rest: the list still says what became of every job. A write waits for a file that
  // another program holds, about a quarter of a second at the most. Here the records have one
  // wait between them, counted from the first one that is written: what this hook's time
  // leaves once the runtime's part is allowed for, and the wait of one write at the least (see
  // sessionEndRecordWaitMs). With each of a few records waited for in full, whether it was
  // written in the end or not, the time was up before the runtime was reached.
  const recordDeadline = () => Date.now() + sessionEndRecordWaitMs({ runtimeStays: keepSharedRuntime });
  let retryUntil = null;
  const writeRecord = (jobId, payload) => {
    // Stopping workers can be slow. Start the shared retry budget only when the
    // first record is ready so even that record gets a chance to be retried.
    retryUntil ??= recordDeadline();
    try {
      writeJobFile(workspaceRoot, jobId, payload, { retryUntil });
    } catch (error) {
      unwritten.push(`${jobId} (${error instanceof Error ? error.message : String(error)})`);
    }
  };
  updateState(workspaceRoot, (state) => {
    // If the runtime stays, release ownership only after it confirms cleanup.
    if (!keepSharedRuntime && state.keptProcessOwners) {
      state.keptProcessOwners = state.keptProcessOwners.filter((owner) => !ownedBySession(owner));
    }
    const ending = state.jobs.filter(endsWithSession);
    // A worker in another process namespace is not signalled: its number is another process's
    // here. Its job is recorded as stopped with the session like the others. What Codex runs
    // for it in the shared runtime is stopped there, with that runtime or through
    // stopJobsInSharedRuntime. In a runtime of its own nothing reaches it from here, and a
    // worker that still runs goes on until its turn ends. Its own last record then leaves
    // this one in place, unless its run completed after all (see runAsWorker). The job's
    // log says that the worker was not signalled.
    const elsewhere = new Set(ending.filter((job) => isActiveJob(job) && isWorkerInAnotherNamespace(job.worker)).map((job) => job.id));
    const workerPids = ending.filter((job) => isActiveJob(job) && !elsewhere.has(job.id)).map((job) => job.pid);
    const stopStartedAt = Date.now();
    // All of them at once: see terminateProcessTrees. On Windows a tree kill also ends the shared
    // runtime when one of these workers started it; another session's jobs still run there.
    terminateProcessTrees(workerPids, { tree: !keepSharedRuntime });
    waitForWorkersToExit(workerPids);

    // What a worker recorded before it was stopped stands, as it does for /codex:cancel. A failure
    // recorded after the stopping began does not: stopping one job's worker can take the runtime
    // of another job's turn with it, and that job then failed because the session ended.
    const finishedOnItsOwn = (stored) => {
      if (stored?.status === "completed") {
        return true;
      }
      if (stored?.status !== "failed" && stored?.status !== "cancelled") {
        return false;
      }
      const recordedAt = Date.parse(stored.completedAt ?? "");
      return Number.isFinite(recordedAt) && recordedAt < stopStartedAt;
    };

    const timestamp = nowIso();
    for (const job of ending) {
      let stored;
      try {
        stored = readStoredJobOrNull(workspaceRoot, job.id);
      } catch (error) {
        // A directory in place of a record can hold no answer. For an unreadable
        // file leave both records intact so a later command can recover the result.
        if (!fs.statSync(resolveJobFile(workspaceRoot, job.id), { throwIfNoEntry: false })?.isDirectory()) {
          reportFailure(`Could not read the record of ${job.id}; left it unchanged: ${error.message}`);
          continue;
        }
      }
      // A busy queue or silent shared runtime can leave commands running. Keep
      // their ownership in the list even when only the worker knew about them.
      const storedKept = keptProcessThreads(stored);
      if (storedKept.length > 0) {
        keptInJobFiles.set(job.id, storedKept);
      }
      const threads = [...new Set([...keptProcessThreads(job), ...storedKept])];
      const kept = threads.length ? { keptProcessThreads: keepSharedRuntime ? threads : [] } : {};
      if (!isActiveJob(job) || finishedOnItsOwn(stored)) {
        if (isActiveJob(job)) {
          // The worker wrote its result and was stopped before that reached the list, or the list
          // missed that write: it takes from the job's own file all it would have had of the run.
          Object.assign(job, pickFinishedJobFields(stored, timestamp), { updatedAt: timestamp });
        }
        Object.assign(job, kept);
        if (!keepSharedRuntime && storedKept.length > 0) {
          writeRecord(job.id, { ...stored, ...kept });
        }
        continue;
      }
      if (elsewhere.has(job.id)) {
        notSignalled.push(job.id);
      }
      const patch = { ...kept, status: "cancelled", phase: "cancelled", pid: null, completedAt: timestamp, errorMessage: SESSION_ENDED_MESSAGE };
      Object.assign(job, patch, { updatedAt: timestamp });
      // What the worker recorded of the run stays (its output so far, the files it changed); the
      // text it rendered for a failed run does not.
      const { rendered: _rendered, ...recorded } = stored ?? job;
      writeRecord(job.id, { ...recorded, ...patch, cancelledAt: timestamp });
      stoppedLogs.push({ logFile: job.logFile ?? stored?.logFile ?? null, workerLeft: elsewhere.has(job.id) });
    }
  }, { retryUntil: recordDeadline() });
  for (const { logFile, workerLeft } of stoppedLogs) {
    try {
      appendLogLine(logFile, SESSION_ENDED_MESSAGE);
      if (workerLeft) {
        appendLogLine(logFile, WORKER_NOT_SIGNALLED_MESSAGE);
      }
    } catch {
      // The log is for a reader; the record above is what the commands go by.
    }
  }
  if (notSignalled.length > 0) {
    // No failure of this hook, which had no way to do it. Each job's log says so for whoever
    // reads the job, because the record alone reads as if the worker had been stopped. This
    // line is for Claude Code's debug log: the stderr of a hook that succeeds goes nowhere
    // else.
    process.stderr.write(
      `[codex] Recorded ${notSignalled.join(", ")} as stopped with the session without a signal to ${notSignalled.length === 1 ? "its worker, which runs" : "their workers, which run"} in another process namespace than this hook. A worker that still runs there ends with its Codex turn.\n`
    );
  }
  if (unwritten.length > 0) {
    reportFailure(`Stopped this session's Codex jobs, but could not write the record of ${unwritten.join(", ")}.`);
  }
}

/**
 * cleanupSessionJobs, with a failure reported instead of thrown. Whatever went wrong with the
 * job list, the runtime is still stopped, or told to stop what this session's jobs run in it:
 * by then the workers are stopped, and nothing else would stop what they left there. Returns
 * the threads that the session's job files named as having commands kept running, by job, as
 * far as the cleanup got.
 */
function stopSessionJobs(cwd, sessionId, options) {
  const keptInJobFiles = new Map();
  try {
    cleanupSessionJobs(cwd, sessionId, { ...options, keptInJobFiles });
  } catch (error) {
    reportFailure(`Could not record this session's Codex jobs as stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
  return keptInJobFiles;
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
  appendEnvVar(PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]);
  // For the commands the exports above do not reach: see lib/claude-session.mjs.
  rememberClaudeSession({ sessionId: input.session_id, transcriptPath: input.transcript_path });
}

async function handleSessionEnd(input) {
  forgetClaudeSession(input.session_id);
  const cwd = resolveWorkspaceRoot(input.cwd || process.cwd());
  const sessionId = input.session_id || process.env[SESSION_ID_ENV];
  const histories = listWorkspaceStateDirs(cwd);
  // A shell started before the split can name an older history's broker.
  // Only that history can decide whether to stop it.
  const inherited = process.env[BROKER_ENDPOINT_ENV];
  const belongsToAlias = inherited && histories.slice(1).some((dir) =>
    withPinnedWorkspaceStateDir(cwd, dir, () => loadBrokerSession(cwd)?.endpoint === inherited)
  );
  // Keep the pin through the asynchronous cleanup, visiting one history at a
  // time within the hook's existing budget.
  for (const [index, stateDir] of histories.entries()) {
    pinWorkspaceStateDir(cwd, stateDir);
    try {
      // Leave each remaining history a process stop and two short waits
      // (checking who needs the runtime, then stopping our own commands).
      const remaining = histories.length - index - 1;
      await endSessionInHistory(cwd, sessionId, stateDir, {
        primary: index === 0,
        envEndpoint: index === 0 && !belongsToAlias ? inherited : null,
        reserveForLater: remaining * (SESSION_END_STOP_RESERVE_MS + 200)
      });
    } catch (error) {
      reportFailure(`Could not finish session cleanup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function endSessionInHistory(cwd, sessionId, stateDir, { primary, envEndpoint, reserveForLater }) {
  const jobs = readJobs(cwd, sessionId);
  if (jobs === null) {
    // Without the job list there is no telling whose jobs run in the shared runtime: leave it
    // and them alone. The next session to end here stops it.
    process.stderr.write("[codex] Could not read this repository's job list; left the shared Codex runtime running.\n");
    return;
  }
  if (!primary && (!sessionId || !jobs.some((job) => job.sessionId === sessionId))) {
    return;
  }
  // Check ownership on the same runtime that would be stopped. A shell can
  // still name a previous broker after the workspace has started a new one.
  const brokerSession =
    loadBrokerSession(cwd) ??
    (envEndpoint
      ? {
          endpoint: envEndpoint,
          pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null
        }
      : null);
  const brokerEndpoint = brokerSession?.endpoint ?? null;
  if (await otherSessionNeedsRuntime(cwd, jobs, sessionId, brokerEndpoint, reserveForLater)) {
    // The session that ends last stops the runtime. This one's jobs still stop: their workers
    // here, and what Codex runs for them in the runtime that stays, the commands its finished
    // --keep-processes jobs left there included.
    const keptInJobFiles = stopSessionJobs(cwd, sessionId, { keepSharedRuntime: true });
    // A session may have taken over a thread while we waited for the runtime. Never clean
    // that thread using the previous owner's snapshot.
    const current = readJobs(cwd, sessionId);
    if (!current) {
      return;
    }
    const reserved = new Set(current.filter((job) => job.sessionId !== sessionId).flatMap((job) => [
      ...keptProcessThreads(job), ...(isActiveJob(job) ? [job.threadId, job.resumedFrom?.threadId] : [])
    ]).filter(Boolean));
    // A job in a runtime of its own is not in the shared one: its runtime stops with its worker.
    // The threads with kept commands are those the list named before the cleanup and those
    // that only the job's own file named: the list can have missed the run's last write, and
    // until a command lists the jobs nothing has brought it in line with that file.
    const ownJobs = sessionId
      ? jobs
          .filter((job) => job.sessionId === sessionId)
          .map((job) => ({
            ...job,
            threadId: reserved.has(job.threadId) ? null : job.threadId,
            keptProcessThreads: [...new Set([...keptProcessThreads(job), ...(keptInJobFiles.get(job.id) ?? [])])].filter((id) => !reserved.has(id))
          }))
          .filter((job) => (isActiveJob(job) && !job.runtimeEndpoint) || job.keptProcessThreads.length > 0)
      : [];
    // Loaded only here: every session start runs this hook too.
    const { stopJobsInSharedRuntime } = await import("./lib/codex.mjs");
    await within(
      sessionEndWaitMs(SESSION_END_STAYING_RUNTIME_WAIT_MS, SESSION_END_EXIT_RESERVE_MS + reserveForLater),
      stopJobsInSharedRuntime(cwd, brokerEndpoint, ownJobs, (id) => {
        // A timed-out connection can answer after the hook moved on.
        if (resolveStateDir(cwd) !== stateDir) return false;
        // Connecting to the runtime may have outlasted the previous owner.
        // Recheck under the same thread lock a resume takes before loading.
        const latest = readJobs(cwd, sessionId);
        return latest && !latest.some((job) => job.sessionId !== sessionId && (
          keptProcessThreads(job).includes(id) ||
          (isActiveJob(job) && (job.threadId === id || job.resumedFrom?.threadId === id))
        ));
      }),
      null
    );
    return;
  }

  const pidFile = brokerSession?.pidFile ?? null;
  const logFile = brokerSession?.logFile ?? null;
  const sessionDir = brokerSession?.sessionDir ?? null;

  // First what needs no answer from anyone: the session's jobs are stopped and recorded even when
  // the runtime then keeps the hook waiting.
  stopSessionJobs(cwd, sessionId);

  // A runtime that works answers at once. One that takes the connection and stays silent gets
  // half a second, not the two that would use up the hook's time before the kill below.
  const shutdown = brokerEndpoint
    ? await sendBrokerShutdown(brokerEndpoint, { timeoutMs: sessionEndWaitMs(500, SESSION_END_STOP_RESERVE_MS + reserveForLater) })
    : { connected: false, answered: false };
  // Its recorded process id is signalled only where that is known to be the runtime's: see
  // brokerPidToSignal.
  teardownBrokerSession({
    endpoint: brokerEndpoint,
    pidFile,
    logFile,
    sessionDir,
    pid: brokerPidToSignal(brokerSession, { connected: shutdown.connected }),
    killProcess: terminateProcessTree
  });
  clearBrokerSession(cwd);
}

async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
    if (failed) {
      process.exitCode = 1;
    }
    if (gaveUpOnAWait) {
      // The request that was given up on still holds its connection open.
      process.exit(failed ? 1 : 0);
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
