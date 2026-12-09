#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { isProcessAlive, terminateProcessTree } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  clearBrokerSession,
  LOG_FILE_ENV,
  loadBrokerSession,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import { loadState, resolveStateFile, updateState } from "./lib/state.mjs";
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

/**
 * Whether a job another Claude session started in this repository is still running. The shared
 * Codex runtime belongs to the repository, not to one session, and such a job's turn runs in it:
 * stopping the runtime when this session ends would cut that job off mid-turn.
 */
function otherSessionHasActiveJobs(cwd, sessionId) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  if (!fs.existsSync(resolveStateFile(workspaceRoot))) {
    return false;
  }
  return loadState(workspaceRoot).jobs.some(
    (job) => isActiveJob(job) && (!sessionId || job.sessionId !== sessionId) && isProcessAlive(job.pid)
  );
}

function cleanupSessionJobs(cwd, sessionId, { keepSharedRuntime = false } = {}) {
  if (!cwd || !sessionId) {
    return;
  }

  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateFile = resolveStateFile(workspaceRoot);
  if (!fs.existsSync(stateFile)) {
    return;
  }

  if (!loadState(workspaceRoot).jobs.some((job) => job.sessionId === sessionId)) {
    return;
  }

  updateState(workspaceRoot, (state) => {
    for (const job of state.jobs) {
      const stillRunning = job.status === "queued" || job.status === "running";
      if (job.sessionId !== sessionId || !stillRunning) {
        continue;
      }
      try {
        // On Windows a tree kill also ends the shared runtime when this job's worker started it;
        // another session's jobs still run there.
        terminateProcessTree(job.pid ?? Number.NaN, { tree: !keepSharedRuntime });
      } catch {
        // Ignore teardown failures during session shutdown.
      }
    }
    state.jobs = state.jobs.filter((job) => job.sessionId !== sessionId);
  });
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
  appendEnvVar(PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]);
}

async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  const sessionId = input.session_id || process.env[SESSION_ID_ENV];
  if (otherSessionHasActiveJobs(cwd, sessionId)) {
    // The session that ends last stops the runtime. This one's jobs still stop: their workers
    // here, and what Codex runs for them in the runtime that stays.
    const ownJobs = sessionId ? loadState(resolveWorkspaceRoot(cwd)).jobs.filter((job) => isActiveJob(job) && job.sessionId === sessionId) : [];
    cleanupSessionJobs(cwd, sessionId, { keepSharedRuntime: true });
    // Loaded only here: every session start runs this hook too.
    const { stopJobsInSharedRuntime } = await import("./lib/codex.mjs");
    await stopJobsInSharedRuntime(cwd, process.env[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null, ownJobs);
    return;
  }

  const brokerSession =
    loadBrokerSession(cwd) ??
    (process.env[BROKER_ENDPOINT_ENV]
      ? {
          endpoint: process.env[BROKER_ENDPOINT_ENV],
          pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null
        }
      : null);
  const brokerEndpoint = brokerSession?.endpoint ?? null;
  const pidFile = brokerSession?.pidFile ?? null;
  const logFile = brokerSession?.logFile ?? null;
  const sessionDir = brokerSession?.sessionDir ?? null;
  const pid = brokerSession?.pid ?? null;

  if (brokerEndpoint) {
    await sendBrokerShutdown(brokerEndpoint);
  }

  cleanupSessionJobs(cwd, sessionId);
  teardownBrokerSession({
    endpoint: brokerEndpoint,
    pidFile,
    logFile,
    sessionDir,
    pid,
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
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
