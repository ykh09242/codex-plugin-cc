import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { isProcessAlive, runCommand } from "./process.mjs";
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
const LOCK_RETRY_MS = 15;
const LOCK_STALE_MS = 30000;
const RENAME_RETRIES = 5;
const MAX_STOP_GATE_SESSIONS = 20;
export const DEFAULT_STOP_REVIEW_MAX_BLOCKS = 3;

// Re-entrancy depth per state file, so updateState can call saveState under the same lock.
const heldLocks = new Map();

function nowIso() {
  return new Date().toISOString();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Writes through a temp file and a rename, so a reader never sees a half-written file. Several
 * companion processes (background workers, status, hooks) read these files while others write.
 */
export function writeFileAtomic(filePath, content) {
  const tempPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tempPath, content, "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (error) {
      // Windows refuses to replace a file another process has open; that clears quickly.
      const retryable = error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EBUSY";
      if (!retryable || attempt >= RENAME_RETRIES) {
        fs.rmSync(tempPath, { force: true });
        throw error;
      }
      sleepSync(LOCK_RETRY_MS * (attempt + 1));
    }
  }
}

function lockIsStale(lockPath) {
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
      return true;
    }
    const owner = Number.parseInt(fs.readFileSync(lockPath, "utf8"), 10);
    return Number.isInteger(owner) && owner !== process.pid && !isProcessAlive(owner);
  } catch {
    // The lock vanished between the failed create and this check; just retry.
    return false;
  }
}

function acquireLock(lockPath) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, String(process.pid));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        return false;
      }
    }
    if (lockIsStale(lockPath)) {
      fs.rmSync(lockPath, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      // Never wedge a command on a lock: fall back to the unlocked read-modify-write.
      return false;
    }
    sleepSync(LOCK_RETRY_MS);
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

  const acquired = acquireLock(lockPath);
  heldLocks.set(lockPath, 1);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockPath);
    if (acquired) {
      fs.rmSync(lockPath, { force: true });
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

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
  return path.join(stateRoot, `${slug}-${hash}`);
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

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState();
  }
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => saveStateLocked(cwd, state));
}

function saveStateLocked(cwd, state) {
  const previousJobs = loadState(cwd).jobs;
  ensureStateDir(cwd);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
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
  }

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  return nextState;
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    mutate(state);
    return saveStateLocked(cwd, state);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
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

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`);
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

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
