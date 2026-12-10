import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { isLockHolderGone, pidNamespaceSuffix, runCommand } from "./process.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const FALLBACK_STATE_ROOT_DIR = path.join(os.tmpdir(), "codex-companion");
const STATE_FILE_NAME = "state.json";
const STOP_GATE_FILE_NAME = "stop-gate.json";
const LOCK_FILE_NAME = "state.lock";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;
const LOCK_WAIT_MS = 5000;
const LOCK_MAX_WAIT_MS = 30000;
const LOCK_RETRY_MS = 15;
const LOCK_STALE_MS = 30000;
const RENAME_RETRIES = 5;
const LOCK_BUSY_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);
const MAX_STOP_GATE_SESSIONS = 20;
export const DEFAULT_STOP_REVIEW_MAX_BLOCKS = 3;

// Re-entrancy depth per state file, so updateState can call saveState under the same lock.
const heldLocks = new Map();

// Workspace roots pinned to the state directory they were found in. Commands that act on another
// workspace's jobs pin it first, so a checkout that was moved or deleted still finds its state.
const pinnedStateDirs = new Map();

function nowIso() {
  return new Date().toISOString();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Writes through a temp file and a rename, so a reader never sees a half-written file. Several
 * companion processes (background workers, status, hooks) read these files while others write.
 * A rename that Windows refused is tried again, after a longer pause each time: all the tries
 * together take about a quarter of a second. `retryUntil` is a time after which the caller has
 * none left for that: no pause is begun that would end later, so a caller with several files
 * to write can give them one such wait between them.
 */
export function writeFileAtomic(filePath, content, { retryUntil = Infinity } = {}) {
  const tempPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tempPath, content, "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (error) {
      // Windows refuses to replace a file another process has open; that clears quickly.
      const retryable = error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EBUSY";
      const pauseMs = LOCK_RETRY_MS * (attempt + 1);
      if (!retryable || attempt >= RENAME_RETRIES || Date.now() + pauseMs > retryUntil) {
        fs.rmSync(tempPath, { force: true });
        throw error;
      }
      sleepSync(pauseMs);
    }
  }
}

function readLockContent(lockPath) {
  return fs.readFileSync(lockPath, "utf8");
}

/**
 * Looks at the lock another process holds: `holder` names that hold (what it wrote and when it was
 * taken), `stale` says whether its owner died or the hold is too old to be a live one, and
 * `staleAt` is when a live owner's hold becomes too old. An owner in another process namespace
 * than this process is not asked about by its number (see isLockHolderGone); `options` are that
 * function's.
 */
export function inspectLock(lockPath, options = {}) {
  try {
    const stat = fs.statSync(lockPath);
    const content = readLockContent(lockPath);
    // `<process id>:<random>`, and `:<process namespace>` where the owner could read one.
    const [ownerText, , ...ownerNamespace] = content.split(":");
    const owner = Number.parseInt(ownerText, 10);
    const holder = `${content}:${stat.mtimeMs}`;
    const staleAt = stat.mtimeMs + LOCK_STALE_MS;
    if (Date.now() > staleAt) {
      return { holder, stale: true, staleAt };
    }
    if (!isLockHolderGone(owner, ownerNamespace.join(":") || null, options)) {
      return { holder, stale: false, staleAt };
    }
    // The owner may have released the lock and exited after the read above, and another process
    // may hold a new lock by now: only a lock that still names the dead owner is stale.
    return { holder, stale: readLockContent(lockPath) === content, staleAt };
  } catch {
    // The lock vanished between the failed create and this check, or Windows is still deleting
    // it; just retry.
    return { holder: null, stale: false, staleAt: null };
  }
}

/**
 * Takes the lock and returns the token written into it, or null when no lock can be taken here at
 * all (a state directory that refuses the file, say), in which case the caller goes on without
 * one rather than wedging every command.
 */
function acquireLock(lockPath) {
  const token = `${process.pid}:${Math.random().toString(36).slice(2, 10)}${pidNamespaceSuffix()}`;
  const startedAt = Date.now();
  let deadline = startedAt + LOCK_WAIT_MS;
  let lastHolder = null;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      return token;
    } catch (error) {
      // Windows refuses to create the lock file while the last holder's delete is still pending
      // (EPERM), which means the lock is about to be free, not that locking cannot work.
      if (!LOCK_BUSY_CODES.has(error?.code)) {
        return null;
      }
    }
    const { holder, stale, staleAt } = inspectLock(lockPath);
    if (stale) {
      fs.rmSync(lockPath, { force: true });
      continue;
    }
    const now = Date.now();
    // Many processes taking turns is progress, not a stuck lock: wait out each holder in turn
    // (slow disks make a queue of them take seconds), up to an overall cap.
    if (holder !== null && holder !== lastHolder) {
      lastHolder = holder;
      deadline = Math.min(now + LOCK_WAIT_MS, startedAt + LOCK_MAX_WAIT_MS);
    }
    // A holder that is alive keeps the lock until it lets go or its hold turns stale and is taken
    // over above. Writing without the lock while it works would drop its change or ours.
    const waitedOut = staleAt === null || now > staleAt + LOCK_WAIT_MS || now >= startedAt + LOCK_MAX_WAIT_MS + LOCK_STALE_MS;
    if (now >= deadline && waitedOut) {
      return null;
    }
    sleepSync(LOCK_RETRY_MS);
  }
}

/** Removes the lock only while it is still ours: one judged stale may belong to someone else by now. */
function releaseLock(lockPath, token) {
  try {
    if (readLockContent(lockPath) === token) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Already gone.
  }
}

/**
 * Serializes read-modify-write cycles on one workspace's state across processes. Without it, a
 * background worker's progress update and a foreground command could each read the same state and
 * the later write would drop the other's change.
 */
export function withStateLock(cwd, fn) {
  ensureStateDir(cwd);
  const lockPath = path.join(resolveStateDir(cwd), LOCK_FILE_NAME);
  const depth = heldLocks.get(lockPath) ?? 0;
  if (depth > 0) {
    heldLocks.set(lockPath, depth + 1);
    try {
      return fn();
    } finally {
      heldLocks.set(lockPath, heldLocks.get(lockPath) - 1);
    }
  }

  const token = acquireLock(lockPath);
  heldLocks.set(lockPath, 1);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockPath);
    if (token) {
      releaseLock(lockPath, token);
    }
  }
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false,
      stopReviewModel: null,
      stopReviewEffort: null,
      stopReviewMaxBlocks: DEFAULT_STOP_REVIEW_MAX_BLOCKS
    },
    jobs: []
  };
}

export function resolveStateRoot() {
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  return pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
}

export function pinWorkspaceStateDir(workspaceRoot, stateDir) {
  pinnedStateDirs.set(workspaceRoot, stateDir);
}

export function resolveStateDir(cwd) {
  if (pinnedStateDirs.has(cwd)) {
    return pinnedStateDirs.get(cwd);
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  if (pinnedStateDirs.has(workspaceRoot)) {
    return pinnedStateDirs.get(workspaceRoot);
  }
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  return path.join(resolveStateRoot(), `${slug}-${hash}`);
}

/**
 * Every workspace that has plugin state, as `{ stateDir, workspaceRoot, exists }`. The workspace
 * root comes from the state file, or for older state files from the jobs recorded in it; state
 * without either is skipped.
 */
export function listWorkspaceStates() {
  const stateRoot = resolveStateRoot();
  let entries = [];
  try {
    entries = fs.readdirSync(stateRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const workspaces = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const stateDir = path.join(stateRoot, entry.name);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILE_NAME), "utf8"));
    } catch {
      continue;
    }
    const jobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    const workspaceRoot =
      (typeof parsed?.workspaceRoot === "string" && parsed.workspaceRoot) ||
      jobs.find((job) => typeof job?.workspaceRoot === "string" && job.workspaceRoot)?.workspaceRoot ||
      null;
    if (!workspaceRoot) {
      continue;
    }
    workspaces.push({ stateDir, workspaceRoot, exists: fs.existsSync(workspaceRoot) });
  }
  return workspaces.sort((left, right) => left.workspaceRoot.localeCompare(right.workspaceRoot));
}

/** Deletes a workspace's whole state directory (jobs, logs, settings). */
export function removeWorkspaceState(cwd) {
  const stateDir = resolveStateDir(cwd);
  fs.rmSync(stateDir, { recursive: true, force: true });
  for (const [workspaceRoot, pinned] of pinnedStateDirs) {
    if (pinned === stateDir) {
      pinnedStateDirs.delete(workspaceRoot);
    }
  }
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
}

/**
 * Reads a file another process may be replacing: Windows briefly refuses to open a file that a
 * rename or a virus scan holds. Reading it as missing would drop every job in it on the next save.
 */
function readFileRetrying(filePath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch (error) {
      const retryable = error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EBUSY";
      if (!retryable || attempt >= RENAME_RETRIES) {
        throw error;
      }
      sleepSync(LOCK_RETRY_MS * (attempt + 1));
    }
  }
}

function normalizeState(parsed) {
  return {
    ...defaultState(),
    ...parsed,
    config: {
      ...defaultState().config,
      ...(parsed.config ?? {})
    },
    jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
  };
}

/**
 * Reads the state file as `{ state, corrupt }`. A file that is not there yet is the default state.
 * One that is there but cannot be read (Windows or a virus scanner still holds it after the
 * retries) throws: taking it for "no jobs yet" let the next save delete every job's files. One
 * that is not JSON is reported as `corrupt`, with the default state.
 */
function readState(cwd) {
  const stateFile = resolveStateFile(cwd);
  let text;
  try {
    text = readFileRetrying(stateFile);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { state: defaultState(), corrupt: false };
    }
    throw new Error(`Could not read the plugin's state file ${stateFile}: ${error?.message ?? error}. Try again in a moment.`, {
      cause: error
    });
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { state: normalizeState(parsed), corrupt: false };
    }
  } catch {
    // Not JSON: reported below.
  }
  return { state: defaultState(), corrupt: true };
}

export function loadState(cwd) {
  return readState(cwd).state;
}

/**
 * The state to change and save. A state file that is not JSON is moved aside first, so the save
 * does not write over the only copy of what it held; the jobs' own files stay where they are.
 */
function loadStateForUpdate(cwd) {
  const { state, corrupt } = readState(cwd);
  if (corrupt) {
    const stateFile = resolveStateFile(cwd);
    try {
      fs.renameSync(stateFile, `${stateFile}.corrupt-${Date.now().toString(36)}`);
    } catch {
      // The save replaces it then.
    }
  }
  return state;
}

/**
 * The newest MAX_JOBS jobs, and every queued or running one whatever its age: dropping one of
 * those deleted its job file and log while its worker still wrote to them, and its result was
 * never found again. A goal run that goes on for hours is easily older than 50 shorter jobs.
 */
function pruneJobs(jobs) {
  const newestFirst = [...jobs].sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")));
  const kept = new Set(newestFirst.slice(0, MAX_JOBS));
  return newestFirst.filter((job) => kept.has(job) || job.status === "queued" || job.status === "running");
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => saveStateLocked(cwd, state, loadStateForUpdate(cwd).jobs));
}

/** Writes the state; `previousJobs` are the jobs it held before, whose files go when they left it. */
function saveStateLocked(cwd, state, previousJobs) {
  ensureStateDir(cwd);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    workspaceRoot: state.workspaceRoot ?? resolveWorkspaceRoot(cwd),
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeJobFile(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
    removeFileIfExists(resolveJobDiffFile(cwd, job.id));
    fs.rmSync(resolveJobUndoDir(cwd, job.id), { recursive: true, force: true });
  }

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  return nextState;
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    // One read serves both the change and the list of jobs that were there before it: a second
    // read that saw more jobs than the first would delete the files of every job the first missed.
    const state = loadStateForUpdate(cwd);
    const previousJobs = [...state.jobs];
    mutate(state);
    return saveStateLocked(cwd, state, previousJobs);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return upsertJobWith(cwd, jobPatch.id, () => jobPatch);
}

/**
 * upsertJob with the patch decided under the state lock: `decide` gets the job's entry as it
 * stands then, or null for a job that is not listed, and returns what to put into it, its id
 * included. For a change that depends on what another process may just have recorded there.
 */
export function upsertJobWith(cwd, jobId, decide) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobId);
    const jobPatch = decide(existingIndex === -1 ? null : state.jobs[existingIndex]);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

/**
 * Settings follow the repository, not the checkout: every linked worktree reads and writes the
 * main worktree's config, so a review gate enabled in the repository also guards a new worktree.
 * Jobs stay per worktree. Bare repositories and submodules keep their own config.
 */
export function resolveConfigRoot(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const result = runCommand("git", ["rev-parse", "--git-common-dir"], { cwd: workspaceRoot, shell: false });
  if (result.error || result.status !== 0) {
    return workspaceRoot;
  }
  const commonDir = path.resolve(workspaceRoot, result.stdout.trim());
  if (path.basename(commonDir) !== ".git") {
    return workspaceRoot;
  }
  const primaryRoot = path.dirname(commonDir);
  return fs.existsSync(primaryRoot) ? primaryRoot : workspaceRoot;
}

export function setConfig(cwd, key, value) {
  return updateState(resolveConfigRoot(cwd), (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(resolveConfigRoot(cwd)).config;
}

function resolveStopGateFile(cwd) {
  return path.join(resolveStateDir(cwd), STOP_GATE_FILE_NAME);
}

function loadStopGateSessions(cwd) {
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveStopGateFile(cwd), "utf8"));
    return parsed?.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {};
  } catch {
    return {};
  }
}

/** What the stop gate remembers about one Claude session in this worktree. */
export function getStopGateSession(cwd, sessionKey) {
  return loadStopGateSessions(cwd)[sessionKey] ?? {};
}

export function updateStopGateSession(cwd, sessionKey, patch) {
  return withStateLock(cwd, () => {
    const sessions = loadStopGateSessions(cwd);
    sessions[sessionKey] = { ...(sessions[sessionKey] ?? {}), ...patch, updatedAt: nowIso() };
    const kept = Object.entries(sessions)
      .sort(([, left], [, right]) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
      .slice(0, MAX_STOP_GATE_SESSIONS);
    writeFileAtomic(resolveStopGateFile(cwd), `${JSON.stringify({ sessions: Object.fromEntries(kept) }, null, 2)}\n`);
    return sessions[sessionKey];
  });
}

export function writeJobFile(cwd, jobId, payload, options = {}) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`, options);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

/** Where a task job keeps the patch of what changed in the working tree during its run. */
export function resolveJobDiffFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.diff`);
}

/** Where a task job keeps the earlier version of the files it changed, for `/codex:undo`. */
export function resolveJobUndoDir(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.undo`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
