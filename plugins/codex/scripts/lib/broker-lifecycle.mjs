import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { isProcessAlive } from "./process.mjs";
import { resolveStateDir } from "./state.mjs";

export const PID_FILE_ENV = "CODEX_COMPANION_APP_SERVER_PID_FILE";
export const LOG_FILE_ENV = "CODEX_COMPANION_APP_SERVER_LOG_FILE";
const BROKER_STATE_FILE = "broker.json";
const BROKER_LOCK_FILE = "broker.lock";
const LOCK_BUSY_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

export function createBrokerSessionDir(prefix = "cxc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function connectToEndpoint(endpoint) {
  const target = parseBrokerEndpoint(endpoint);
  return net.createConnection({ path: target.path });
}

// How long a command waits for the session's shared runtime to start listening. Starting Node
// takes well over the old 2 seconds on a busy Windows machine, and a command that gave up ran on
// a one-off app-server instead, without the shared runtime's follow-ups, steering and cleanup. A
// broker that crashes ends the wait at once.
const BROKER_STARTUP_TIMEOUT_MS = 15000;
// Longer than a start can take, so a start still under way is never taken for an abandoned one.
const BROKER_LOCK_STALE_MS = BROKER_STARTUP_TIMEOUT_MS + 15000;
// How long a session's end waits for its broker to confirm it is stopping.
const BROKER_SHUTDOWN_TIMEOUT_MS = 2000;

// Claude Code gives the SessionEnd hooks of a session 1.5 seconds together. The user can raise
// that with CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS, which the hook reads from its environment, or
// with a longer timeout on a hook in their own settings, which it cannot see; the timeout a
// plugin's hook declares does not raise it. A hook that is still waiting when the time is up is
// cut off with whatever it had left to do.
const DEFAULT_SESSION_END_BUDGET_MS = 1500;
const SESSION_END_BUDGET_ENV = "CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS";
const SHORTEST_SESSION_END_WAIT_MS = 100;

/**
 * How long the session-end hook may wait on the runtime: `limitMs`, or less when that would not
 * leave `reserveMs` of the hook's time for the kills and the state update that follow the wait.
 * `elapsedMs` is how long the hook has been running.
 */
export function sessionEndWaitMs(limitMs, reserveMs, { env = process.env, elapsedMs = process.uptime() * 1000 } = {}) {
  const raised = Number(env[SESSION_END_BUDGET_ENV]);
  const budgetMs = Number.isFinite(raised) && raised > 0 ? raised : DEFAULT_SESSION_END_BUDGET_MS;
  return Math.max(SHORTEST_SESSION_END_WAIT_MS, Math.min(limitMs, budgetMs - reserveMs - elapsedMs));
}

/**
 * Waits for a broker to accept connections. `isAlive`, when given, ends the wait early once the
 * broker process is known to have exited.
 */
export async function waitForBrokerEndpoint(endpoint, timeoutMs = 2000, { isAlive = null } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (isAlive && !isAlive()) {
      return false;
    }
    const remainingMs = timeoutMs - (Date.now() - start);
    if (remainingMs <= 0) {
      break;
    }
    const ready = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };

      const socket = connectToEndpoint(endpoint);
      const attemptTimeoutMs = Math.max(1, Math.min(100, remainingMs));
      const timer = setTimeout(() => {
        socket.destroy();
        finish(false);
      }, attemptTimeoutMs);

      const onDone = (value) => {
        clearTimeout(timer);
        if (value) {
          socket.end();
        } else {
          socket.destroy();
        }
        finish(value);
      };

      socket.setTimeout(attemptTimeoutMs, () => onDone(false));
      socket.on("connect", () => onDone(true));
      socket.on("error", () => onDone(false));
    });
    if (ready) {
      return true;
    }
    const waitMs = Math.min(50, Math.max(0, timeoutMs - (Date.now() - start)));
    if (waitMs <= 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return false;
}

/**
 * Asks a broker to stop. A broker that takes the connection but never answers (hung) would
 * otherwise use up the whole time Claude Code gives the session-end hook, leaving the rest of the
 * cleanup undone; after `timeoutMs` the caller goes on and stops its process instead.
 * Resolves with `{ connected, answered }`: whether anything took the connection at the endpoint,
 * which only a broker that is still running does, and whether it confirmed it is stopping.
 */
export async function sendBrokerShutdown(endpoint, { timeoutMs = BROKER_SHUTDOWN_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const socket = connectToEndpoint(endpoint);
    let connected = false;
    let settled = false;
    const finish = (answered) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ connected, answered });
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish(false);
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify({ id: 1, method: "broker/shutdown", params: {} })}\n`);
    });
    socket.on("data", () => {
      socket.end();
      finish(true);
    });
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
  });
}

/**
 * Whether the process with this id is the broker that serves `endpoint`, going by its command
 * line. A broker's recorded process id says nothing once the broker has exited: the system hands
 * the number to the next process that starts. Windows has no quick way to read a command line,
 * and there a pipe nobody answers on means the broker is gone.
 */
export function isBrokerProcess(pid, endpoint, { platform = process.platform, runPs = null } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !endpoint || platform === "win32") {
    return false;
  }
  try {
    const read = runPs ?? ((target) => spawnSync("ps", ["-ww", "-o", "args=", "-p", String(target)], { encoding: "utf8" }).stdout);
    const commandLine = String(read(pid) ?? "");
    return commandLine.includes("app-server-broker.mjs") && commandLine.includes(endpoint);
  } catch {
    return false;
  }
}

/**
 * Starts a runtime of its own for one job, for when the shared one is taken by another job's
 * turn: a broker like the shared one, so the job can still be asked, steered and stopped while it
 * runs, which a Codex reached only through the job's own pipes cannot be. It is not recorded as
 * the repository's runtime, and it stops when `stop()` is called or its owner exits. Returns
 * `{ endpoint, pid, stop }`, or null when it did not come up.
 */
export async function startOwnedBroker(cwd, options = {}) {
  const sessionDir = createBrokerSessionDir("cxo-");
  const endpoint = (options.createBrokerEndpoint ?? createBrokerEndpoint)(sessionDir, options.platform);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const scriptPath = options.scriptPath ?? fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));
  const logFd = fs.openSync(logFile, "a");
  let child;
  try {
    // The broker reads nothing from stdin; it watches it close, which happens when this process
    // exits for any reason, a kill included.
    child = spawn(
      process.execPath,
      [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile, "--exit-with-owner"],
      { cwd, env: options.env ?? process.env, stdio: ["pipe", logFd, logFd], windowsHide: true }
    );
  } finally {
    fs.closeSync(logFd);
  }
  child.stdin.on("error", () => {});
  const exit = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  let exited = false;
  void exit.then(() => {
    exited = true;
  });

  const stop = async () => {
    if (!exited) {
      child.stdin.end();
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      }, BROKER_SHUTDOWN_TIMEOUT_MS + 2000);
      await exit;
      clearTimeout(timer);
    }
    teardownBrokerSession({ endpoint, pidFile, logFile, sessionDir });
  };

  const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? BROKER_STARTUP_TIMEOUT_MS, { isAlive: () => !exited });
  if (!ready) {
    await stop();
    return null;
  }
  return { endpoint, pid: child.pid ?? null, stop };
}

export function spawnBrokerProcess({ scriptPath, cwd, endpoint, pidFile, logFile, env = process.env }) {
  const logFd = fs.openSync(logFile, "a");
  const child = spawn(process.execPath, [scriptPath, "serve", "--endpoint", endpoint, "--cwd", cwd, "--pid-file", pidFile], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", logFd, logFd]
  });
  child.unref();
  fs.closeSync(logFd);
  return child;
}

function resolveBrokerStateFile(cwd) {
  return path.join(resolveStateDir(cwd), BROKER_STATE_FILE);
}

export function loadBrokerSession(cwd) {
  const stateFile = resolveBrokerStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return null;
  }
}

export function saveBrokerSession(cwd, session) {
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(resolveBrokerStateFile(cwd), `${JSON.stringify(session, null, 2)}\n`, "utf8");
}

function removeQuietly(filePath) {
  if (!filePath) {
    return;
  }
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // See teardownBrokerSession.
  }
}

export function clearBrokerSession(cwd) {
  removeQuietly(resolveBrokerStateFile(cwd));
}

async function isBrokerEndpointReady(endpoint) {
  if (!endpoint) {
    return false;
  }
  try {
    return await waitForBrokerEndpoint(endpoint, 150);
  } catch {
    return false;
  }
}

function brokerLockIsStale(lockPath) {
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs > BROKER_LOCK_STALE_MS) {
      return true;
    }
    const owner = Number.parseInt(fs.readFileSync(lockPath, "utf8"), 10);
    return Number.isInteger(owner) && owner !== process.pid && !isProcessAlive(owner);
  } catch {
    // Released between the failed create and this look, or Windows is still deleting it.
    return false;
  }
}

/**
 * Lets one process at a time start the repository's broker. Commands that start together (two
 * background rescue jobs, a review beside a task) each found no broker and started their own; the
 * last one saved hid the others, which kept running for good, unreachable by the session's end,
 * with their jobs' threads out of reach of /codex:steer, /codex:ask and /codex:cancel. A start that
 * cannot get the lock in time goes ahead without it rather than fail the command.
 */
async function withBrokerStartLock(cwd, fn) {
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, BROKER_LOCK_FILE);
  const deadline = Date.now() + BROKER_LOCK_STALE_MS;
  let acquired = false;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { encoding: "utf8", flag: "wx" });
      acquired = true;
      break;
    } catch (error) {
      if (!LOCK_BUSY_CODES.has(error?.code)) {
        break;
      }
    }
    if (brokerLockIsStale(lockPath)) {
      fs.rmSync(lockPath, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      fs.rmSync(lockPath, { force: true });
    }
  }
}

export async function ensureBrokerSession(cwd, options = {}) {
  const existing = loadBrokerSession(cwd);
  if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
    return existing;
  }
  return withBrokerStartLock(cwd, () => startBrokerSession(cwd, options));
}

async function startBrokerSession(cwd, options) {
  // Another command may have started one while this one waited for the lock.
  const existing = loadBrokerSession(cwd);
  if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
    return existing;
  }

  if (existing) {
    teardownBrokerSession({
      endpoint: existing.endpoint ?? null,
      pidFile: existing.pidFile ?? null,
      logFile: existing.logFile ?? null,
      sessionDir: existing.sessionDir ?? null,
      pid: existing.pid ?? null,
      killProcess: options.killProcess ?? null
    });
    clearBrokerSession(cwd);
  }

  const sessionDir = createBrokerSessionDir();
  const endpointFactory = options.createBrokerEndpoint ?? createBrokerEndpoint;
  const endpoint = endpointFactory(sessionDir, options.platform);
  const pidFile = path.join(sessionDir, "broker.pid");
  const logFile = path.join(sessionDir, "broker.log");
  const scriptPath =
    options.scriptPath ??
    fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));

  const child = spawnBrokerProcess({
    scriptPath,
    cwd,
    endpoint,
    pidFile,
    logFile,
    env: options.env ?? process.env
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  const ready = await waitForBrokerEndpoint(endpoint, options.timeoutMs ?? BROKER_STARTUP_TIMEOUT_MS, {
    isAlive: () => !exited
  });
  if (!ready) {
    // A broker that is still starting would otherwise come up later with no session pointing at it.
    teardownBrokerSession({
      endpoint,
      pidFile,
      logFile,
      sessionDir,
      pid: exited ? null : (child.pid ?? null),
      killProcess: options.killProcess ?? ((pid) => process.kill(pid))
    });
    return null;
  }

  const session = {
    endpoint,
    pidFile,
    logFile,
    sessionDir,
    pid: child.pid ?? null
  };
  saveBrokerSession(cwd, session);
  return session;
}

export function teardownBrokerSession({ endpoint = null, pidFile, logFile, sessionDir = null, pid = null, killProcess = null }) {
  if (Number.isFinite(pid) && killProcess) {
    try {
      killProcess(pid);
    } catch {
      // Ignore missing or already-exited broker processes.
    }
  }

  // The broker removes some of these itself as it stops, and Windows can refuse to delete a file
  // the exiting process still holds: neither may fail the command or the hook doing the teardown.
  removeQuietly(pidFile);
  removeQuietly(logFile);

  if (endpoint) {
    try {
      const target = parseBrokerEndpoint(endpoint);
      if (target.kind === "unix") {
        removeQuietly(target.path);
      }
    } catch {
      // Ignore malformed or already-removed broker endpoints during teardown.
    }
  }

  const resolvedSessionDir = sessionDir ?? (pidFile ? path.dirname(pidFile) : logFile ? path.dirname(logFile) : null);
  if (resolvedSessionDir && fs.existsSync(resolvedSessionDir)) {
    try {
      fs.rmdirSync(resolvedSessionDir);
    } catch {
      // Ignore non-empty or missing directories.
    }
  }
}
