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
const RENAME_RETRIES = 5;
const LOCK_BUSY_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);
const MAX_STOP_GATE_SESSIONS = 20;
export const DEFAULT_STOP_REVIEW_MAX_BLOCKS = 3;

// Reentrant calls share the outer caller's lock until that caller returns.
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
export function writeFileAtomic(filePath, content, { retryUntil = Infinity, beforeRename = () => {} } = {}) {
  const tempPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tempPath, content, "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      beforeRename();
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
 * A suspended writer may resume at any time. Only a known dead owner lets us
 * break the lock. Age and an unfamiliar process namespace prove nothing.
 */
export function inspectLock(lockPath, options = {}) {
  try {
    const stat = fs.statSync(lockPath);
    const content = readLockContent(lockPath);
    // `<process id>:<random>`, and `:<process namespace>` where the owner could read one.
    const [ownerText, , ...ownerNamespace] = content.split(":");
    const owner = Number(ownerText);
    const holder = `${content}:${stat.mtimeMs}`;
    const pidNamespace = ownerNamespace.join(":") || null;
    if (!(owner > 0) || !isLockHolderGone(owner, pidNamespace, options)) {
      return { holder: content ? holder : null, stale: false, owner, pidNamespace };
    }
    // The owner may have released the lock and exited after the read above, and another process
    // may hold a new lock by now: only a lock that still names the dead owner is stale.
    return { holder, stale: readLockContent(lockPath) === content };
  } catch {
    // The lock vanished between the failed create and this check, or Windows is still deleting
    // it; just retry.
    return { holder: null, stale: false };
  }
}

function createLock(lockPath) {
  if (fs.existsSync(lockPath)) {
    return null;
  }
  const token = `${process.pid}:${Math.random().toString(36).slice(2, 10)}${pidNamespaceSuffix()}`;
  // Publish an already complete token without replacing another writer's lock. A worker
  // killed while writing its candidate must not strand an empty, ownerless lock.
  const candidate = `${lockPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(candidate, token, { flag: "wx" });
  try {
    fs.linkSync(candidate, lockPath);
  } catch (error) {
    // Windows can refuse a create while the last holder's delete is pending.
    if (LOCK_BUSY_CODES.has(error?.code)) {
      return null;
    }
    throw error;
  } finally {
    try {
      fs.unlinkSync(candidate);
    } catch {
      // A temporary name left over here cannot block the next writer.
    }
  }
  return token;
}

function takeLock(lockPath) {
  const token = createLock(lockPath);
  if (token) {
    return token;
  }
  const { holder, stale } = inspectLock(lockPath);
  if (!stale) {
    return null;
  }

  // Two contenders can both have seen the same dead owner. Only one may
  // recheck and remove it at a time, or the second could unlink the winner.
  const release = tryAcquireLock(`${lockPath}.reap`);
  if (!release) {
    return null;
  }
  try {
    const current = inspectLock(lockPath);
    if (current.stale && current.holder === holder) {
      fs.rmSync(lockPath, { force: true });
    }
    return createLock(lockPath);
  } finally {
    release();
  }
}

/** One nonblocking attempt. The caller releases the lock in its own finally block. */
export function tryAcquireLock(lockPath) {
  const token = takeLock(lockPath);
  return token ? () => releaseLock(lockPath, token) : null;
}

function lockError(lockPath, cause = undefined) {
  return Object.assign(new Error(`Could not acquire the plugin's state lock ${lockPath}. Try again in a moment.`, { cause }), {
    code: "ELOCKED"
  });
}

function acquireLock(lockPath, retryUntil) {
  const startedAt = Date.now();
  const deadline = Math.min(startedAt + LOCK_MAX_WAIT_MS, retryUntil);
  for (;;) {
    let token;
    try {
      token = takeLock(lockPath);
    } catch (error) {
      throw lockError(lockPath, error);
    }
    if (token) {
      return token;
    }
    const nextTry = Date.now() + LOCK_RETRY_MS;
    // A writer can release its lock between the failed claim and this check.
    // A missing lock gives the next attempt a chance to acquire it.
    if (nextTry > deadline || (nextTry > startedAt + LOCK_WAIT_MS && !inspectLock(lockPath).holder && fs.existsSync(lockPath))) {
      throw lockError(lockPath);
    }
    sleepSync(LOCK_RETRY_MS);
  }
}

/** Removes the lock only while it is still ours: one judged stale may belong to someone else by now. */
function releaseLock(lockPath, token) {
  try {
    if (readFileRetrying(lockPath, { retries: 1 }) === token) {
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
export function withStateLock(cwd, fn, { retryUntil = Infinity } = {}) {
  ensureStateDir(cwd);
  const lockPath = path.join(resolveStateDir(cwd), LOCK_FILE_NAME);
  if (heldLocks.has(lockPath)) {
    return fn();
  }

  const token = acquireLock(lockPath, retryUntil);
  heldLocks.set(lockPath, token);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockPath);
    releaseLock(lockPath, token);
  }
}

function checkStateLock(lockPath) {
  if (readLockContent(lockPath) !== heldLocks.get(lockPath)) {
    throw lockError(lockPath);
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

/** Temporarily select an existing history for a synchronous operation. */
export function withPinnedWorkspaceStateDir(workspaceRoot, stateDir, fn) {
  const previous = pinnedStateDirs.get(workspaceRoot);
  pinWorkspaceStateDir(workspaceRoot, stateDir);
  try {
    return fn();
  } finally {
    if (previous === undefined) {
      pinnedStateDirs.delete(workspaceRoot);
    } else {
      pinWorkspaceStateDir(workspaceRoot, previous);
    }
  }
}

function workspaceSlug(root) {
  return path.basename(root).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
}

function workspaceStateLocation(workspaceRoot) {
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slug = workspaceSlug(canonicalWorkspaceRoot);
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const stateRoot = resolveStateRoot();
  return { stateRoot, hash, canonicalWorkspaceRoot, canonicalDir: path.join(stateRoot, `${slug}-${hash}`) };
}

function readDirectoryIfPresent(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function existingWorkspaceStateDirs({ stateRoot, hash }) {
  // Older versions used the input path for the slug. All spellings of the same root shared its hash.
  return readDirectoryIfPresent(stateRoot)
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(`-${hash}`))
    .map((entry) => path.join(stateRoot, entry.name))
    .sort();
}

export function resolveStateDir(cwd) {
  if (pinnedStateDirs.has(cwd)) {
    return pinnedStateDirs.get(cwd);
  }
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  if (pinnedStateDirs.has(workspaceRoot)) {
    return pinnedStateDirs.get(workspaceRoot);
  }
  const location = workspaceStateLocation(workspaceRoot);
  if (fs.existsSync(location.canonicalDir)) {
    return location.canonicalDir;
  }
  return existingWorkspaceStateDirs(location)[0] ?? location.canonicalDir;
}

export function listWorkspaceStateDirs(cwd, stateDir = resolveStateDir(cwd)) {
  // The recorded hash still identifies sibling histories after an alias or
  // checkout has disappeared. Re-resolving the missing path would lose them.
  const hash = /-([a-f0-9]{16})$/.exec(path.basename(stateDir))?.[1];
  if (!hash) return [stateDir];
  const dirs = existingWorkspaceStateDirs({ stateRoot: path.dirname(stateDir), hash });
  // Use the on-disk spelling for comparisons with listWorkspaceStates. Case-only
  // variants can be distinct histories on a case-sensitive volume.
  if (dirs.length && !dirs.includes(stateDir) && fs.existsSync(stateDir)) {
    stateDir = dirs.find((dir) => dir.toLowerCase() === stateDir.toLowerCase()) ?? stateDir;
  }
  return [stateDir, ...dirs.filter((candidate) => candidate !== stateDir)];
}

export function listAlternateWorkspaceStateDirs(cwd, stateDir = resolveStateDir(cwd)) {
  return listWorkspaceStateDirs(cwd, stateDir).slice(1);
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

/** Drop an empty workspace only if it stayed empty since clear selected its jobs. */
export function removeWorkspaceState(cwd) {
  const stateDir = resolveStateDir(cwd);
  const removedDir = withStateLock(cwd, () => {
    const { state, corrupt } = readState(cwd);
    if (corrupt || state.jobs.length || state.keptProcessOwners?.length) {
      return null;
    }
    // Move the lock with the directory. A writer that comes next gets a
    // fresh directory and its own lock, both out of reach of the removal.
    const retired = `${stateDir}.removing-${generateJobId("state")}`;
    checkStateLock(path.join(stateDir, LOCK_FILE_NAME));
    fs.renameSync(stateDir, retired);
    return retired;
  });
  if (!removedDir) {
    return false;
  }
  fs.rmSync(removedDir, { recursive: true, force: true });
  for (const [workspaceRoot, pinned] of pinnedStateDirs) {
    if (pinned === stateDir) {
      pinnedStateDirs.delete(workspaceRoot);
    }
  }
  return true;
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
function readFileRetrying(filePath, { retryUntil = Infinity, retries = RENAME_RETRIES } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch (error) {
      const retryable = error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EBUSY";
      const pauseMs = LOCK_RETRY_MS * (attempt + 1);
      if (!retryable || attempt >= retries || Date.now() + pauseMs > retryUntil) {
        throw error;
      }
      sleepSync(pauseMs);
    }
  }
}

function normalizeState(parsed) {
  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
  for (const job of jobs) {
    // Until a worker claims its record, the child's PID came from the
    // launcher. An observer in another namespace must never signal it.
    if (job?.status === "queued" && job.pid && !job.worker && job.launcher?.pidNamespace) {
      job.worker = { pidNamespace: job.launcher.pidNamespace };
    }
  }
  return {
    ...defaultState(),
    ...parsed,
    config: {
      ...defaultState().config,
      ...(parsed.config ?? {})
    },
    jobs
  };
}

/**
 * Reads the state file as `{ state, corrupt }`. A file that is not there yet is the default state.
 * One that is there but cannot be read (Windows or a virus scanner still holds it after the
 * retries) throws: taking it for "no jobs yet" let the next save delete every job's files. One
 * that is not JSON is reported as `corrupt`, with the default state.
 */
function readState(cwd, options = {}) {
  return readStateFile(resolveStateFile(cwd), options);
}

function readStateFile(stateFile, options = {}) {
  let text;
  try {
    text = readFileRetrying(stateFile, options);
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
 * Runtime ownership outlives the command history. An active entry can also
 * have a finished record on disk when the worker missed its final index
 * update. Keep the worker details for the caller's independent liveness check.
 */
export function listRuntimeJobs(cwd, state = undefined, { endingSessionId = null, resumeThreadId = null } = {}) {
  if (!state) {
    const result = readState(cwd);
    if (result.corrupt) {
      throw new Error("Could not determine runtime owners from the plugin's state file.");
    }
    state = result.state;
  }
  const jobsDir = resolveJobsDir(cwd);
  const retryUntil = Date.now() + LOCK_RETRY_MS * 2;
  const jobs = state.jobs.map((job) => {
    if (job.status !== "running" && job.status !== "queued") {
      return job;
    }
    let stored;
    try {
      stored = readJobFile(path.join(jobsDir, `${job.id}.json`), { retryUntil });
    } catch (error) {
      if (error?.code === "ENOENT" || (endingSessionId && job.sessionId === endingSessionId)) {
        return job;
      }
      throw error;
    }
    // An older history can be reconciled read-only. Its final turn ids may
    // exist only in the job file, even after the resume source was selected.
    if (resumeThreadId && stored?.threadId === resumeThreadId && ["completed", "failed", "cancelled"].includes(stored.status)) {
      job = {
        ...job,
        threadId: resumeThreadId,
        turnId: stored.turnId ?? job.turnId,
        earlierTurnIds: stored.earlierTurnIds ?? job.earlierTurnIds
      };
    }
    if (!Array.isArray(stored?.keptProcessThreads) || stored.keptProcessThreads.length === 0) {
      return job;
    }
    return {
      ...job,
      sessionId: job.sessionId ?? stored.sessionId,
      keptProcessThreads: [...new Set([...(job.keptProcessThreads ?? []), ...stored.keptProcessThreads])]
    };
  });
  return jobs.concat(state.keptProcessOwners ?? []);
}

/**
 * The shared runtime confirmed this thread has no commands left. Remove old ownership
 * under the same lock as job completion before a new session starts commands on it.
 * The saved result still describes the run as it was when it finished.
 */
export function releaseKeptThread(cwd, threadId, { sessionId = null, retryUntil = Infinity } = {}) {
  updateState(cwd, (state) => {
    const matches = (owner) => !sessionId || owner.sessionId === sessionId;
    const withoutThread = (job) => (job.keptProcessThreads ?? []).filter((id) => id !== threadId);
    const owners = listRuntimeJobs(cwd, state).filter((job) => matches(job) && job.keptProcessThreads?.includes(threadId));
    const jobs = new Map(state.jobs.map((job) => [job.id, job]));
    for (const owner of owners) {
      const job = jobs.get(owner.id);
      if (!job) {
        continue;
      }
      let stored;
      try {
        stored = readJobFile(resolveJobFile(cwd, owner.id), { retryUntil });
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      }
      if (stored?.keptProcessThreads?.includes(threadId)) {
        writeJobFile(cwd, owner.id, { ...stored, keptProcessThreads: withoutThread(stored) }, { retryUntil });
      }
      job.keptProcessThreads = withoutThread(owner);
    }
    state.keptProcessOwners = (state.keptProcessOwners ?? [])
      .map((owner) => matches(owner) ? { ...owner, keptProcessThreads: withoutThread(owner) } : owner)
      .filter((owner) => owner.keptProcessThreads.length > 0);
  }, { retryUntil });
}

/**
 * The state to change and save. A state file that is not JSON is moved aside first, so the save
 * does not write over the only copy of what it held; the jobs' own files stay where they are.
 */
function loadStateForUpdate(cwd, options) {
  const { state, corrupt } = readState(cwd, options);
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

export function saveState(cwd, state) {
  return withStateLock(cwd, () => saveStateLocked(cwd, state, loadStateForUpdate(cwd)));
}

// Cleanup uses only plugin-owned names, never a path supplied by a job.
function removeJobArtifacts(jobsDir, id) {
  for (const ext of ["json", "log", "diff"]) {
    fs.rmSync(path.join(jobsDir, `${id}.${ext}`), { force: true });
  }
  fs.rmSync(path.join(jobsDir, `${id}.undo`), { recursive: true, force: true });
}

function saveStateLocked(cwd, state, previous, { retryUntil = Infinity } = {}) {
  const stateDir = resolveStateDir(cwd);
  const lockPath = path.join(stateDir, LOCK_FILE_NAME);
  const stateFile = path.join(stateDir, STATE_FILE_NAME);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const retainedIds = new Set(nextJobs.map((job) => job.id));
  const dropped = new Map();
  for (const job of [...previous.jobs, ...(state.jobs ?? [])]) {
    if (!retainedIds.has(job.id)) {
      dropped.set(job.id, job);
    }
  }

  // A command kept by a session can run long after its job falls off the
  // history or is cleared. Carry only the information needed to stop it.
  const owners = [...(state.keptProcessOwners ?? previous.keptProcessOwners ?? [])];
  for (const { id, sessionId, threadId, keptProcessThreads } of dropped.values()) {
    if (Array.isArray(keptProcessThreads) && keptProcessThreads.length) {
      owners.push({ id, sessionId, ...(threadId ? { threadId } : {}), status: "completed", keptProcessThreads });
    }
  }
  // Commit the cleanup list along with the index. Even after a crash in the
  // middle of cleanup a later save can retry, excluding IDs now in use again.
  const retainedNames = new Set(nextJobs.map((job) => String(job.id).toLowerCase()));
  const pending = [...new Set([...(previous.pendingJobCleanup ?? []), ...dropped.keys()])].filter(
    (id) => typeof id === "string" && /^[\w.-]+$/.test(id) && !retainedNames.has(id.toLowerCase())
  );
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const { canonicalDir, canonicalWorkspaceRoot } = workspaceStateLocation(workspaceRoot);
  const recordedRoot = typeof state.workspaceRoot === "string" && state.workspaceRoot ? state.workspaceRoot : workspaceRoot;
  // The real-path history has its own lookup key even when this command was run through a legacy alias.
  const useCanonicalRoot = stateDir === canonicalDir && path.basename(recordedRoot) !== path.basename(canonicalWorkspaceRoot);
  const nextState = {
    version: STATE_VERSION,
    workspaceRoot: useCanonicalRoot ? canonicalWorkspaceRoot : recordedRoot,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs,
    ...(owners.length ? { keptProcessOwners: owners } : {}),
    ...(pending.length ? { pendingJobCleanup: pending } : {})
  };

  const beforeRename = () => checkStateLock(lockPath);
  writeFileAtomic(stateFile, `${JSON.stringify(nextState, null, 2)}\n`, { beforeRename, retryUntil });

  const remaining = pending.filter((id) => {
    // A SessionEnd hook may be out of time. Leave the remaining files for
    // the next writer instead of delaying the shutdown of its runtime.
    if (Date.now() >= retryUntil) {
      return true;
    }
    try {
      checkStateLock(lockPath);
      removeJobArtifacts(path.join(stateDir, JOBS_DIR_NAME), id);
      return false;
    } catch {
      return true;
    }
  });
  if (remaining.length < pending.length) {
    const cleaned = { ...nextState, pendingJobCleanup: remaining };
    if (!remaining.length) {
      delete cleaned.pendingJobCleanup;
    }
    try {
      writeFileAtomic(stateFile, `${JSON.stringify(cleaned, null, 2)}\n`, { beforeRename, retryUntil: 0 });
      return cleaned;
    } catch {
      // The index is already committed. Repeating cleanup on the next save is safe.
    }
  }
  return nextState;
}

export function updateState(cwd, mutate, options = {}) {
  return withStateLock(cwd, () => {
    // One read serves both the change and the list of jobs that were there before it: a second
    // read that saw more jobs than the first would delete the files of every job the first missed.
    const state = loadStateForUpdate(cwd, options);
    const previous = { ...state, jobs: [...state.jobs] };
    mutate(state);
    return saveStateLocked(cwd, state, previous, options);
  }, options);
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

function findTaskRequestInStateDir(stateDir, prefix) {
  const { state } = readStateFile(path.join(stateDir, STATE_FILE_NAME));
  return state.jobs.find((entry) => entry.id.startsWith(prefix))?.id ??
    readDirectoryIfPresent(path.join(stateDir, JOBS_DIR_NAME))
      .find(({ name }) => name.startsWith(prefix) && /^task-[a-z0-9-]+\.(log|json|diff|undo)$/.test(name))?.name.split(".")[0];
}

export function findTaskRequestJobId(cwd, key) {
  const prefix = `${key}-`;
  const stateDir = resolveStateDir(cwd);
  const current = findTaskRequestInStateDir(stateDir, prefix);
  if (current) {
    return current;
  }
  // Older versions could split one physical workspace across multiple state directories. A
  // request recorded in any of them was already claimed, even if only an artifact survived.
  for (const candidate of listAlternateWorkspaceStateDirs(cwd, stateDir)) {
    const previous = findTaskRequestInStateDir(candidate, prefix);
    if (previous) {
      return previous;
    }
  }
  return null;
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

function withConfigRoot(cwd, operation) {
  const root = resolveConfigRoot(cwd);
  const { stateRoot, hash, canonicalDir } = workspaceStateLocation(root);
  // Existing aliases can have their own stop gate setting from before job
  // storage was shared. Keep reading and updating that same configuration.
  const legacy = path.join(stateRoot, `${workspaceSlug(root)}-${hash}`);
  if (legacy !== canonicalDir && fs.existsSync(path.join(legacy, STATE_FILE_NAME))) {
    return withPinnedWorkspaceStateDir(root, legacy, () => operation(root));
  }
  return operation(root);
}

export function setConfig(cwd, key, value) {
  return withConfigRoot(cwd, (root) => updateState(root, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  }));
}

export function getConfig(cwd) {
  return withConfigRoot(cwd, (root) => loadState(root).config);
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

export function readJobFile(jobFile, { retryUntil = Infinity } = {}) {
  return JSON.parse(readFileRetrying(jobFile, { retryUntil, retries: 1 }));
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
