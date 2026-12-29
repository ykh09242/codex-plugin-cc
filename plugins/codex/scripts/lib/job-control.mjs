import fs from "node:fs";
import process from "node:process";

import { getSessionRuntimeStatus } from "./codex.mjs";
import { isJobWorkerAlive, isLockHolderGone, isWorkerInAnotherNamespace } from "./process.mjs";
import {
  getConfig,
  listAlternateWorkspaceStateDirs,
  listJobs,
  listWorkspaceStates,
  pinWorkspaceStateDir,
  removeWorkspaceState,
  resolveStateDir,
  updateState,
  withPinnedWorkspaceStateDir,
  writeJobFile
} from "./state.mjs";
import { logJobAction, nowIso, pickFinishedJobFields, readStoredJobOrNull as readStoredJob, SESSION_ID_ENV } from "./tracked-jobs.mjs";
import { pendingUndoFiles, readUndoManifest } from "./undo.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

export const DEFAULT_MAX_STATUS_JOBS = 8;
export const DEFAULT_MAX_PROGRESS_LINES = 4;

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

function isActiveStatus(status) {
  return status === "queued" || status === "running";
}

/**
 * A review the stop gate ran through the task runtime. It is a task job, but not one to resume,
 * fork or ask by default. Older records only carry the gate's title.
 */
export function isStopGateJob(job) {
  return job?.stopGate === true || job?.title === "Codex Stop Gate Review";
}

export { readStoredJob };

function describeLostJob(job) {
  if (!job.pid) {
    return "The background launcher exited before registering a worker. Check the job and working tree before retrying.";
  }
  return `The Codex job process (pid ${job.pid}) exited before the job recorded a result, for example after a timeout, a crash, or a restart.`;
}

/**
 * Marks queued or running jobs whose process is gone as failed, so a worker that crashed or a
 * foreground run that Claude's Bash timeout killed does not stay "running" forever and block
 * --resume. When the job file already holds a final status (the process died between writing
 * the job file and the index, or the index could not be written), that status is kept instead,
 * with what else the run's own last write to the index would have carried and the job file has:
 * the turn it ended on, what it ran with, and the threads on which it left commands running
 * (not the run's one-line summary, which only that write has). A dry run computes the same
 * status without saving changes, pruning the history or appending to a log.
 */
export function reconcileStaleJobs(workspaceRoot, options = {}) {
  const jobs = listJobs(workspaceRoot);
  // A job whose worker is gone is lost, whatever process has its number now (see isJobWorkerAlive).
  // A job with this process's own number is the one this process runs, but only within its
  // process namespace: the same number recorded in another one is some other process's.
  const isElsewhere = options.isElsewhere ?? isWorkerInAnotherNamespace;
  const lost = jobs.filter((job) => {
    // Until the launcher registers the child or the worker claims its job, neither
    // a slow launch nor an older record without an owner is proof of failure.
    if (job.status === "queued" && !job.pid) {
      return isLockHolderGone(job.launcher?.pid, job.launcher?.pidNamespace, options);
    }
    return isActiveStatus(job.status) && Number.isInteger(job.pid) && job.pid > 0 &&
      (job.pid !== process.pid || isElsewhere(job.worker)) && !isJobWorkerAlive(job, options);
  });
  if (lost.length === 0) {
    return jobs;
  }

  const lostPids = new Map(lost.map((job) => [job.id, job.pid]));
  const lostLogs = [];
  const reconcile = (state) => {
    const timestamp = nowIso();
    for (const job of state.jobs) {
      // Re-check under the lock: the job may have finished since the unlocked read.
      if (!lostPids.has(job.id) || !isActiveStatus(job.status) || job.pid !== lostPids.get(job.id)) {
        continue;
      }
      const stored = readStoredJob(workspaceRoot, job.id);
      const finishedInStore = TERMINAL_STATUSES.has(stored?.status);
      const patch = finishedInStore
        ? pickFinishedJobFields(stored, timestamp)
        : {
            status: "failed",
            phase: "failed",
            pid: null,
            completedAt: timestamp,
            errorMessage: describeLostJob(job)
          };
      // A completion recovered from disk keeps its recorded order, even when we repair the index.
      const recordedTime = finishedInStore ? stored.completedAt ?? stored.updatedAt ?? job.updatedAt : job.updatedAt;
      Object.assign(job, patch, { updatedAt: finishedInStore || options.dryRun ? recordedTime : timestamp });
      if (!options.dryRun && !finishedInStore) {
        if (stored) {
          writeJobFile(workspaceRoot, job.id, { ...stored, ...patch });
        }
        lostLogs.push({ logFile: job.logFile, message: patch.errorMessage });
      }
    }
  };
  if (options.dryRun) {
    reconcile({ jobs });
    return jobs;
  }
  const updated = updateState(workspaceRoot, reconcile);
  for (const { logFile, message } of lostLogs) {
    logJobAction(logFile, message);
  }
  return updated.jobs;
}

export function sortJobsNewestFirst(jobs) {
  return [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
}

function getCurrentSessionId(options = {}) {
  return options.env?.[SESSION_ID_ENV] ?? process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentSession(jobs, options = {}) {
  const sessionId = getCurrentSessionId(options);
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function getJobTypeLabel(job) {
  if (typeof job.kindLabel === "string" && job.kindLabel) {
    return job.kindLabel;
  }
  if (job.kind === "adversarial-review") {
    return "adversarial-review";
  }
  if (job.jobClass === "review") {
    return "review";
  }
  if (job.jobClass === "task") {
    return "rescue";
  }
  if (job.kind === "review") {
    return "review";
  }
  if (job.kind === "task") {
    return "rescue";
  }
  return "job";
}

function stripLogPrefix(line) {
  return line.replace(/^\[[^\]]+\]\s*/, "").trim();
}

function isProgressBlockTitle(line) {
  return (
    ["Final output", "Assistant message", "Reasoning summary", "Review output", "Codex plan"].includes(line) ||
    /^Subagent .+ message$/.test(line) ||
    /^Subagent .+ reasoning summary$/.test(line)
  );
}

function progressLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .filter((line) => line.startsWith("["))
    .map(stripLogPrefix)
    .filter((line) => line && !isProgressBlockTitle(line));
}

// A long job's log grows to megabytes (every message, plan and command Codex reported), and
// status reads the preview of every running and failed job, every two seconds under --wait.
const PROGRESS_TAIL_BYTES = 64 * 1024;

/** The last `maxLines` progress lines of a job log, read from its end rather than whole. */
export function readJobProgressPreview(logFile, maxLines = DEFAULT_MAX_PROGRESS_LINES) {
  if (!logFile || maxLines <= 0) {
    return [];
  }
  let fd;
  try {
    fd = fs.openSync(logFile, "r");
  } catch {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    // Large blocks (a long answer) can push the progress lines out of the tail: read further back.
    for (let window = PROGRESS_TAIL_BYTES; ; window *= 4) {
      const start = Math.max(0, size - window);
      const buffer = Buffer.alloc(size - start);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, start);
      let text = buffer.subarray(0, bytesRead).toString("utf8");
      if (start > 0) {
        // The first line is cut, a character in it maybe too.
        text = text.slice(text.indexOf("\n") + 1);
      }
      const lines = progressLines(text);
      if (lines.length >= maxLines || start === 0) {
        return lines.slice(-maxLines);
      }
    }
  } catch {
    // A log may become unreadable after open. It is only a preview.
    return [];
  } finally {
    fs.closeSync(fd);
  }
}

function formatElapsedDuration(startValue, endValue = null) {
  const start = Date.parse(startValue ?? "");
  if (!Number.isFinite(start)) {
    return null;
  }

  const end = endValue ? Date.parse(endValue) : Date.now();
  if (!Number.isFinite(end) || end < start) {
    return null;
  }

  const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function looksLikeVerificationCommand(line) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    line
  );
}

function inferLegacyJobPhase(job, progressPreview = []) {
  switch (job.status) {
    case "queued":
      return "queued";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    case "completed":
      return "done";
    default:
      break;
  }

  for (let index = progressPreview.length - 1; index >= 0; index -= 1) {
    const line = progressPreview[index].toLowerCase();
    if (line.startsWith("starting codex") || line.startsWith("thread ready") || line.startsWith("turn started")) {
      return "starting";
    }
    if (line.startsWith("reviewer started") || line.includes("review mode")) {
      return "reviewing";
    }
    if (line.startsWith("searching:") || line.startsWith("calling ") || line.startsWith("running tool:")) {
      return "investigating";
    }
    if (line.startsWith("starting collaboration tool:")) {
      return "investigating";
    }
    if (line.startsWith("running command:")) {
      return looksLikeVerificationCommand(line)
        ? "verifying"
        : job.jobClass === "review"
          ? "reviewing"
          : "investigating";
    }
    if (line.startsWith("command completed:")) {
      return looksLikeVerificationCommand(line) ? "verifying" : "running";
    }
    if (line.startsWith("applying ") || line.startsWith("file changes ")) {
      return "editing";
    }
    if (line.startsWith("turn completed")) {
      return "finalizing";
    }
    if (line.startsWith("codex error:") || line.startsWith("failed:")) {
      return "failed";
    }
  }

  return job.jobClass === "review" ? "reviewing" : "running";
}

export function enrichJob(job, options = {}) {
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;
  const enriched = {
    ...job,
    kindLabel: getJobTypeLabel(job),
    progressPreview:
      job.status === "queued" || job.status === "running" || job.status === "failed"
        ? readJobProgressPreview(job.logFile, maxProgressLines)
        : [],
    elapsed: formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? null),
    duration:
      job.status === "completed" || job.status === "failed" || job.status === "cancelled"
        ? formatElapsedDuration(job.startedAt ?? job.createdAt, job.completedAt ?? job.updatedAt)
        : null
  };

  return {
    ...enriched,
    phase: enriched.phase ?? inferLegacyJobPhase(enriched, enriched.progressPreview)
  };
}

function matchJobReference(jobs, reference, predicate = () => true) {
  const filtered = jobs.filter(predicate);
  if (!reference) {
    return filtered[0] ?? null;
  }

  const exact = filtered.find((job) => job.id === reference);
  if (exact) {
    return exact;
  }

  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }
  if (prefixMatches.length > 1) {
    throw new Error(`Job reference "${reference}" is ambiguous. Use a longer job id.`);
  }

  throw new Error(`No job found for "${reference}". Run /codex:status to list known jobs.`);
}

function workspaceJobHistories(workspaceRoot) {
  const stateDir = resolveStateDir(workspaceRoot);
  const current = { stateDir, jobs: reconcileStaleJobs(workspaceRoot) };
  const alternates = listAlternateWorkspaceStateDirs(workspaceRoot, stateDir).map((alternateDir) => ({
    stateDir: alternateDir,
    jobs: withPinnedWorkspaceStateDir(workspaceRoot, alternateDir, () => reconcileStaleJobs(workspaceRoot, { dryRun: true }))
  }));
  return [current, ...alternates];
}

export function listJobsForTaskSource(workspaceRoot) {
  return sortJobsNewestFirst(workspaceJobHistories(workspaceRoot).flatMap(({ jobs }) => jobs));
}

export function buildStatusSnapshot(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const histories = workspaceJobHistories(workspaceRoot);
  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(histories.flatMap((history) => history.jobs), options));
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_STATUS_JOBS;
  const maxProgressLines = options.maxProgressLines ?? DEFAULT_MAX_PROGRESS_LINES;

  const running = jobs
    .filter((job) => job.status === "queued" || job.status === "running")
    .map((job) => enrichJob(job, { maxProgressLines }));

  const latestFinishedRaw = jobs.find((job) => job.status !== "queued" && job.status !== "running") ?? null;
  const latestFinished = latestFinishedRaw ? enrichJob(latestFinishedRaw, { maxProgressLines }) : null;

  const recent = (options.all ? jobs : jobs.slice(0, maxJobs))
    .filter((job) => job.status !== "queued" && job.status !== "running" && job.id !== latestFinished?.id)
    .map((job) => enrichJob(job, { maxProgressLines }));

  return {
    workspaceRoot,
    config,
    sessionRuntime: getSessionRuntimeStatus(options.env, workspaceRoot),
    running,
    latestFinished,
    recent,
    ...(options.includeElsewhere ? { elsewhere: buildElsewhereSnapshot(cwd, options, histories) } : {}),
    needsReview: Boolean(config.stopReviewGate)
  };
}

/**
 * The queued and running jobs the status view of this repository leaves out: those of other
 * repositories, and those another Claude session started in this one. Also counts the other
 * repositories' jobs, so the view can point at `--all-workspaces`.
 */
export function buildElsewhereSnapshot(cwd, options = {}, histories = workspaceJobHistories(resolveWorkspaceRoot(cwd))) {
  const currentJobsByDir = new Map(histories.map(({ stateDir, jobs }) => [stateDir, jobs]));
  const sessionId = getCurrentSessionId(options);
  const active = [];
  let otherWorkspaceCount = 0;
  let otherJobCount = 0;
  for (const workspace of listWorkspaceStates()) {
    const currentJobs = currentJobsByDir.get(workspace.stateDir);
    const isCurrent = currentJobs !== undefined;
    const jobs = currentJobs ?? withPinnedWorkspaceStateDir(workspace.workspaceRoot, workspace.stateDir, () =>
      reconcileStaleJobs(workspace.workspaceRoot)
    );
    if (!isCurrent && jobs.length > 0) {
      otherWorkspaceCount += 1;
      otherJobCount += jobs.length;
    }
    for (const job of jobs) {
      if (!isActiveStatus(job.status) || (isCurrent && (!sessionId || job.sessionId === sessionId))) {
        continue;
      }
      active.push({
        ...enrichJob(job, { maxProgressLines: 0 }),
        workspaceRoot: workspace.workspaceRoot,
        otherSession: isCurrent
      });
    }
  }
  return { active: sortJobsNewestFirst(active), otherWorkspaceCount, otherJobCount };
}

export function buildSingleJobSnapshot(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(reconcileStaleJobs(workspaceRoot));
  const selected = matchJobReference(jobs, reference);
  if (!selected) {
    throw new Error(`No job found for "${reference}". Run /codex:status to inspect known jobs.`);
  }

  return {
    workspaceRoot,
    job: enrichJob(selected, { maxProgressLines: options.maxProgressLines })
  };
}

export function resolveResultJob(cwd, reference) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const histories = workspaceJobHistories(workspaceRoot);
  const allJobs = histories.flatMap(({ jobs }) => jobs);
  const isFinished = (job) => job.status === "completed" || job.status === "failed" || job.status === "cancelled";
  const located = (job) => ({ workspaceRoot, stateDir: histories.find(({ jobs }) => jobs.includes(job)).stateDir, job });

  if (reference) {
    // A named job is looked up among all of them, so one that has not finished is reported as
    // still running instead of as unknown.
    const named = matchJobReference(sortJobsNewestFirst(allJobs), reference);
    if (isFinished(named)) {
      return located(named);
    }
    throw new Error(
      `Job ${named.id} is still ${named.status}. Check /codex:status ${named.id} and try again once it finishes.`
    );
  }

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(allJobs));
  const selected = matchJobReference(jobs, reference, isFinished);
  if (selected) {
    return located(selected);
  }

  const active = matchJobReference(jobs, reference, (job) => job.status === "queued" || job.status === "running");
  if (active) {
    throw new Error(`Job ${active.id} is still ${active.status}. Check /codex:status and try again once it finishes.`);
  }

  throw new Error("No finished Codex jobs found for this repository yet.");
}

/**
 * The rescue job that `--resume <job-id>` continues or `--fork <job-id>` copies, by id or unique
 * prefix, from any session in this repository. It must have a Codex thread; `--resume` also needs
 * it to have finished, since its thread is busy while it runs.
 */
export function resolveTaskSourceJob(cwd, reference, { action, excludeJobId = null } = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const allJobs = listJobsForTaskSource(workspaceRoot).filter((job) => job.id !== excludeJobId);
  const review = allJobs.find((job) => job.jobClass !== "task" && job.id === reference);
  if (review) {
    throw new Error(`Job ${review.id} is a review; --${action} continues rescue jobs.`);
  }
  let job;
  try {
    job = matchJobReference(allJobs.filter((entry) => entry.jobClass === "task"), reference);
  } catch (error) {
    if (/ambiguous/.test(error.message)) {
      throw error;
    }
    throw new Error(`No rescue job found for "${reference}" in this repository. Run /codex:status to list them.`);
  }
  if (!job.threadId) {
    throw new Error(`Job ${job.id} has no Codex thread to ${action === "fork" ? "copy" : "continue"}.`);
  }
  if (action === "resume") {
    // The same thread may have been resumed by another session since this job finished.
    const owner = allJobs.find((entry) => isActiveStatus(entry.status) && (entry.threadId ?? entry.resumedFrom?.threadId) === job.threadId);
    if (owner) {
      throw new Error(`Job ${owner.id} is still ${owner.status}. Steer it with /codex:steer, or wait for it to finish before you resume it.`);
    }
  }
  return job;
}

/**
 * The rescue job `/codex:ask` asks: the one named (running or finished), else the session's only
 * running rescue job, else its latest finished one.
 */
export function resolveAskableJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const allJobs = sortJobsNewestFirst(reconcileStaleJobs(workspaceRoot));
  const jobs = allJobs.filter((job) => job.jobClass === "task");
  if (reference) {
    const review = allJobs.find((job) => job.jobClass !== "task" && job.id === reference);
    if (review) {
      throw new Error(`Job ${review.id} is a review; /codex:ask asks rescue jobs.`);
    }
    return { workspaceRoot, job: matchJobReference(jobs, reference) };
  }
  const sessionJobs = filterJobsForCurrentSession(jobs, options).filter((job) => !isStopGateJob(job));
  const active = sessionJobs.filter((job) => isActiveStatus(job.status));
  if (active.length > 1) {
    throw new Error("Multiple rescue jobs are running. Pass a job id to /codex:ask.");
  }
  const job = active[0] ?? sessionJobs[0] ?? null;
  if (!job) {
    throw new Error("No Codex rescue job to ask yet. Start one with /codex:rescue.");
  }
  return { workspaceRoot, job };
}

/**
 * The rescue job `/codex:undo` acts on: the one named (by id or unique prefix, from any session),
 * or else this session's latest finished rescue job with file changes left to undo.
 */
export function resolveUndoableJob(cwd, reference, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const allJobs = sortJobsNewestFirst(reconcileStaleJobs(workspaceRoot, { dryRun: options.dryRun }));
  const jobs = allJobs.filter((job) => job.jobClass === "task");
  let job;
  if (reference) {
    const review = allJobs.find((candidate) => candidate.jobClass !== "task" && candidate.id === reference);
    if (review) {
      throw new Error(`Job ${review.id} is a review, which changes no files; /codex:undo undoes rescue jobs.`);
    }
    job = matchJobReference(jobs, reference);
  } else {
    const finished = filterJobsForCurrentSession(jobs, options).filter((candidate) => !isActiveStatus(candidate.status));
    job =
      finished.find((candidate) => pendingUndoFiles(readUndoManifest(readStoredJob(workspaceRoot, candidate.id)?.result?.undoFile)).length > 0) ??
      null;
    if (!job) {
      throw new Error(
        finished.length > 0
          ? "No rescue job of this session has file changes left to undo. Pass a job id to undo another session's job."
          : "No finished Codex rescue job to undo yet."
      );
    }
  }
  if (isActiveStatus(job.status)) {
    throw new Error(`Job ${job.id} is still ${job.status}. Undo it once it finishes, or stop it first with /codex:cancel ${job.id}.`);
  }
  return { workspaceRoot, job };
}

/** The active job `/codex:<action>` acts on: the one named, or the session's only active job. */
export function resolveCancelableJob(cwd, reference, options = {}) {
  const action = options.action ?? "cancel";
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(reconcileStaleJobs(workspaceRoot));
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");

  if (reference) {
    const finished = activeJobs.some((job) => job.id === reference || job.id.startsWith(reference))
      ? null
      : jobs.find((job) => job.id === reference) ?? null;
    if (finished) {
      throw new Error(
        `Job ${finished.id} is no longer running (${finished.status}). Run /codex:result ${finished.id} for its output.`
      );
    }
    let selected;
    try {
      selected = matchJobReference(activeJobs, reference);
    } catch (error) {
      if (/ambiguous/.test(error.message)) {
        throw error;
      }
      throw new Error(`No active job found for "${reference}". Run /codex:status to list known jobs.`);
    }
    return { workspaceRoot, job: selected };
  }

  const sessionScopedActiveJobs = filterJobsForCurrentSession(activeJobs, options);

  if (sessionScopedActiveJobs.length === 1) {
    return { workspaceRoot, job: sessionScopedActiveJobs[0] };
  }
  if (sessionScopedActiveJobs.length > 1) {
    throw new Error(`Multiple Codex jobs are active. Pass a job id to /codex:${action}.`);
  }

  if (getCurrentSessionId(options)) {
    throw new Error(`No active Codex jobs to ${action} for this session.`);
  }

  throw new Error(`No active Codex jobs to ${action}.`);
}

export const DEFAULT_MAX_ALL_WORKSPACE_JOBS = 20;

/**
 * Every workspace with plugin state, each pinned to the state directory it was found in so the
 * job helpers below also reach checkouts that were moved or deleted.
 */
export function listKnownWorkspaces() {
  const workspaces = listWorkspaceStates();
  for (const workspace of workspaces) {
    pinWorkspaceStateDir(workspace.workspaceRoot, workspace.stateDir);
  }
  return workspaces;
}

/** Jobs from every workspace, newest first, each tagged with its workspace. */
export function buildAllWorkspacesSnapshot(options = {}) {
  const maxJobs = options.maxJobs ?? DEFAULT_MAX_ALL_WORKSPACE_JOBS;
  const workspaces = [];
  const jobs = [];
  for (const workspace of listKnownWorkspaces()) {
    const workspaceJobs = reconcileStaleJobs(workspace.workspaceRoot);
    if (workspaceJobs.length === 0) {
      continue;
    }
    workspaces.push({
      workspaceRoot: workspace.workspaceRoot,
      exists: workspace.exists,
      jobCount: workspaceJobs.length,
      activeCount: workspaceJobs.filter((job) => isActiveStatus(job.status)).length
    });
    for (const job of workspaceJobs) {
      jobs.push({ ...job, workspaceRoot: workspace.workspaceRoot, workspaceExists: workspace.exists });
    }
  }
  const sorted = sortJobsNewestFirst(jobs);
  return {
    workspaces,
    totalJobs: sorted.length,
    jobs: (options.all ? sorted : sorted.slice(0, maxJobs)).map((job) => enrichJob(job, { maxProgressLines: 0 }))
  };
}

/**
 * The workspace other than `cwd`'s that holds the job `reference` names (an id or a unique id
 * prefix), or null. Lets /codex:result, /codex:status and /codex:cancel take an id from any
 * repository.
 */
export function findJobWorkspace(cwd, reference) {
  if (!reference) {
    return null;
  }
  const currentStateDir = resolveStateDir(cwd);
  const exact = [];
  const prefixed = [];
  for (const workspace of listKnownWorkspaces()) {
    if (workspace.stateDir === currentStateDir) {
      continue;
    }
    for (const job of listJobs(workspace.workspaceRoot)) {
      if (job.id === reference) {
        exact.push(workspace);
      } else if (job.id.startsWith(reference)) {
        prefixed.push(workspace);
      }
    }
  }
  if (exact.length > 0) {
    return exact[0];
  }
  if (prefixed.length > 1) {
    throw new Error(`Job reference "${reference}" is ambiguous across workspaces. Use a longer job id.`);
  }
  return prefixed[0] ?? null;
}

/**
 * Removes finished job records, their job files and logs from one workspace. Queued and running
 * jobs are kept. With `jobId`, only that job (an id or unique prefix) is considered. A workspace
 * whose folder no longer exists loses its whole state directory once no job is left in it.
 * `holdBack` names finished jobs to leave for now (their Codex thread could not be cleaned up, and
 * the job is what a retry finds it by); `dryRun` changes nothing and reports what would happen.
 * Pass its result as `plan` after remote cleanup to keep the original selection, even when
 * another job finished, the named prefix became ambiguous or a job's thread changed.
 * Returns `{ workspaceRoot, removed, kept, heldBack, remaining, stateRemoved }`.
 */
export function clearFinishedJobs(workspaceRoot, options = {}) {
  const jobs = reconcileStaleJobs(workspaceRoot, { dryRun: options.dryRun });
  const holdBack = options.holdBack ?? new Set();
  const selected = options.plan
    ? [...options.plan.removed, ...options.plan.kept]
    : options.jobId ? [matchJobReference(jobs, options.jobId)] : jobs;
  const planned = new Map(selected.filter((job) => !isActiveStatus(job.status)).map((job) => [job.id, job.threadId ?? null]));
  const plannedJob = (job) => !isActiveStatus(job.status) && planned.get(job.id) === (job.threadId ?? null);
  const removable = (job) => plannedJob(job) && !holdBack.has(job.id);
  const heldBack = jobs.filter((job) => plannedJob(job) && holdBack.has(job.id));
  const selectedIds = new Set(selected.map((job) => job.id));
  const kept = jobs.filter((job) => selectedIds.has(job.id) && isActiveStatus(job.status));
  const removed = [];
  let remaining = [];
  if (options.dryRun) {
    removed.push(...jobs.filter(removable));
    remaining = jobs.filter((job) => !removable(job));
  } else if (jobs.some(removable)) {
    updateState(workspaceRoot, (state) => {
      removed.push(...state.jobs.filter(removable));
      state.jobs = state.jobs.filter((job) => !removable(job));
      remaining = state.jobs;
    });
  } else {
    remaining = jobs;
  }

  let stateRemoved = false;
  if (!options.dryRun && options.removeStateWhenEmpty && remaining.length === 0) {
    stateRemoved = removeWorkspaceState(workspaceRoot);
  }

  return { workspaceRoot, removed, kept, heldBack, remaining, stateRemoved };
}
