import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBrokerEndpoint, parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { isJobWorkerAlive, isLockHolderGone, isWorkerInAnotherNamespace, pidNamespaceSuffix, readPidNamespace } from "./process.mjs";
import { listRuntimeJobs, resolveStateDir } from "./state.mjs";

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
// How long a command waits for a runtime that runs other plugin scripts to say whether it makes way.
const BROKER_RETIRE_TIMEOUT_MS = 1000;
// What the shared runtime and Codex refuse a request with when they cannot take it right now
// (BROKER_BUSY_RPC_CODE in app-server.mjs, which loads this module and so cannot lend it the name).
const NOT_NOW_RPC_CODE = -32001;
const DEFAULT_BROKER_SCRIPT = fileURLToPath(new URL("../app-server-broker.mjs", import.meta.url));
// The scripts a script loads from beside it: `from "./x.mjs"`, `import "./x.mjs"`, `import("./x.mjs")`.
const RELATIVE_IMPORT = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"'\n]+?\.mjs)["']/g;

// Claude Code gives the SessionEnd hooks of a session 1.5 seconds together. The user can raise
// that with CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS, which the hook reads from its environment, or
// with a longer timeout on a hook in their own settings, which it cannot see; the timeout a
// plugin's hook declares does not raise it. A hook that is still waiting when the time is up is
// cut off with whatever it had left to do.
const DEFAULT_SESSION_END_BUDGET_MS = 1500;
const SESSION_END_BUDGET_ENV = "CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS";
// Claude Code's clock starts before the hook's own: it starts a shell, and the shell starts node.
// Measured on Windows, that takes about 50 ms through Git Bash and about 150 ms through PowerShell.
const SESSION_END_START_ALLOWANCE_MS = 150;
const SHORTEST_SESSION_END_WAIT_MS = 100;
// What the hook keeps back, while it waits for the runtime's answer to its request to stop, for
// stopping the runtime's process and removing its files after that.
export const SESSION_END_STOP_RESERVE_MS = 350;
// How long the hook waits, at the most, for a runtime that stays for another session to stop
// what this session's jobs run in it, and what it keeps back of its time to exit after that.
export const SESSION_END_STAYING_RUNTIME_WAIT_MS = 800;
export const SESSION_END_EXIT_RESERVE_MS = 100;
// The wait one write gets anywhere for a file that another program holds (see writeFileAtomic).
const RECORD_WAIT_MS = 250;

/**
 * How long the session-end hook may wait on the runtime: `limitMs`, or less when that would not
 * leave `reserveMs` of the hook's time for the kills and the state update that follow the wait.
 * `elapsedMs` is how long the hook has been running by its own clock, which the time it took to
 * start the hook is added to.
 */
export function sessionEndWaitMs(limitMs, reserveMs, { env = process.env, elapsedMs = process.uptime() * 1000 } = {}) {
  const raised = Number(env[SESSION_END_BUDGET_ENV]);
  const budgetMs = Number.isFinite(raised) && raised > 0 ? raised : DEFAULT_SESSION_END_BUDGET_MS;
  const leftMs = budgetMs - SESSION_END_START_ALLOWANCE_MS - reserveMs - elapsedMs;
  return Math.max(SHORTEST_SESSION_END_WAIT_MS, Math.min(limitMs, leftMs));
}

/**
 * How long the session-end hook may wait, all in all, for the job records it writes while another
 * program holds them: the wait one write gets anywhere at the least, and more where the hook's
 * time leaves it once the runtime's part, which comes after the records, is allowed for.
 *
 * A runtime that stops with the session is kept its shortest wait and the stopping of its
 * process. One that works answers at once, so a longer wait only serves one that does not answer,
 * and that wait takes what is left of the hook's time: with a fixed quarter of a second for the
 * records, those that were held for a moment each were given up, and the time that saved went
 * into waiting for a silent runtime.
 *
 * A runtime that stays for another session (`runtimeStays`) is kept its whole wait. In that time
 * this session's turns are stopped there, which is worth more than a record whose job the list
 * has right either way. With the time Claude Code gives by default the records then have the
 * wait of one write, and more only where the user raised that time.
 */
export function sessionEndRecordWaitMs({ runtimeStays = false } = {}, options = {}) {
  const runtimeMs = runtimeStays
    ? SESSION_END_STAYING_RUNTIME_WAIT_MS + SESSION_END_EXIT_RESERVE_MS
    : SHORTEST_SESSION_END_WAIT_MS + SESSION_END_STOP_RESERVE_MS;
  return Math.max(RECORD_WAIT_MS, sessionEndWaitMs(Infinity, runtimeMs, options));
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
 * The process id to signal so that the runtime `session` records stops, or null to signal
 * nobody. The recorded number is the runtime's only while the runtime runs: once it has exited,
 * the system gives the number to another process, which a kill would take down (with its
 * children, on Windows). Something answering at the endpoint (`connected`) is the runtime;
 * failing that, the process has to look like it. And the number of a runtime that a command
 * started in another process namespace than this process is a number of that namespace (see
 * isWorkerInAnotherNamespace): here it is another process's or nobody's whoever answers at the
 * endpoint, and it is never signalled. Such a runtime stops because it is asked to, and one that
 * does not answer stays.
 *
 * @param {{ pid?: number | null, endpoint?: string | null, pidNamespace?: string } | null | undefined} session
 * @param {{ connected?: boolean, isBroker?: (pid: number, endpoint: string | null) => boolean, isElsewhere?: (identity: { pidNamespace?: string }) => boolean }} [options]
 * @returns {number | null}
 */
export function brokerPidToSignal(session, { connected = false, isBroker = isBrokerProcess, isElsewhere = isWorkerInAnotherNamespace } = {}) {
  const pid = session?.pid ?? null;
  if (!Number.isFinite(pid) || isElsewhere({ pidNamespace: session?.pidNamespace })) {
    return null;
  }
  return connected || isBroker(pid, session?.endpoint ?? null) ? pid : null;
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
    // `<process id>`, and `:<process namespace>` where the owner could read one: an owner in
    // another namespace is not asked about by its number (see isLockHolderGone).
    const [ownerText, ...ownerNamespace] = fs.readFileSync(lockPath, "utf8").split(":");
    return isLockHolderGone(Number.parseInt(ownerText, 10), ownerNamespace.join(":") || null);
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
      fs.writeFileSync(lockPath, `${process.pid}${pidNamespaceSuffix()}`, { encoding: "utf8", flag: "wx" });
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

/**
 * Names the code a runtime started from `scriptPath` runs: the plugin's version, and a digest of
 * the broker script with every script it loads. A runtime keeps the code it started with for as
 * long as it runs, while each command reads the plugin's scripts anew, so after an update, or an
 * edit where the plugin is loaded from a folder, the two are no longer the same code. Null when
 * the script cannot be read.
 */
export function readBrokerCode(scriptPath = DEFAULT_BROKER_SCRIPT) {
  const root = path.dirname(scriptPath);
  const sources = new Map();
  const pending = [scriptPath];
  while (pending.length > 0) {
    const file = pending.pop();
    if (sources.has(file)) {
      continue;
    }
    let source;
    try {
      source = fs.readFileSync(file, "utf8");
    } catch {
      if (file === scriptPath) {
        return null;
      }
      continue;
    }
    // A checkout can hand the same script out with other line endings.
    sources.set(file, source.replace(/\r\n/g, "\n"));
    for (const match of source.matchAll(RELATIVE_IMPORT)) {
      pending.push(path.resolve(path.dirname(file), match[1]));
    }
  }
  const hash = createHash("sha256");
  for (const file of [...sources.keys()].sort()) {
    // By the path below the scripts folder: the same scripts in another folder are the same code.
    hash.update(`${path.relative(root, file).split(path.sep).join("/")}\0${sources.get(file)}\0`);
  }
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(root, "..", ".claude-plugin", "plugin.json"), "utf8")).version;
  } catch {
    // A broker script outside a plugin folder has no version; its digest still tells it apart.
  }
  return { version: typeof version === "string" ? version : null, digest: hash.digest("hex").slice(0, 16) };
}

let ownBrokerCode;

/** The code this process would start a runtime with, read once: early, so it is what the process itself loaded. */
function brokerCodeFor(scriptPath) {
  if (scriptPath !== DEFAULT_BROKER_SCRIPT) {
    return readBrokerCode(scriptPath);
  }
  if (ownBrokerCode === undefined) {
    ownBrokerCode = readBrokerCode(scriptPath);
  }
  return ownBrokerCode;
}

/** -1, 0 or 1 for two dotted versions; 0 when either is not one. */
function compareVersions(left, right) {
  const parse = (value) => (typeof value === "string" && /^\d+(\.\d+)*$/.test(value) ? value.split(".").map(Number) : null);
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) {
    return 0;
  }
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return difference < 0 ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Whether a runtime that runs `theirs` should make way for one that runs `mine`: other code, from
 * the same plugin version or an older one. A runtime of a newer version stays, so two sessions
 * that have different versions loaded do not take the runtime from each other in turns. A runtime
 * whose record does not say what it runs was started before runtimes could make way.
 */
export function runsOutdatedCode(theirs, mine) {
  if (!theirs?.digest || !mine?.digest || theirs.digest === mine.digest) {
    return false;
  }
  return compareVersions(theirs.version, mine.version) <= 0;
}

/**
 * What the repository's jobs still count on in the runtime it has. `busy` when a job of another
 * process is under way, or the job list cannot be read. `keptThreads` are the threads a finished
 * job left commands running in with --keep-processes, going by its record. The record outlasts
 * those commands: nothing takes it back when they end by themselves, or when the runtime they ran
 * in is gone (Claude Code was killed, or its session ended in another folder), so only the
 * runtime can say whether anything of them still runs.
 */
function readRuntimeUse(cwd) {
  let jobs;
  try {
    jobs = listRuntimeJobs(cwd);
  } catch {
    return { busy: true, keptThreads: [] };
  }
  const keptThreads = new Set();
  for (const job of jobs) {
    if (job?.status === "queued" || job?.status === "running") {
      // This process's own number is its own only within its process namespace.
      if ((job.pid !== process.pid || isWorkerInAnotherNamespace(job.worker)) && isJobWorkerAlive(job)) {
        return { busy: true, keptThreads: [] };
      }
      // Its own file may already name the commands the worker left running.
    }
    for (const threadId of Array.isArray(job?.keptProcessThreads) ? job.keptProcessThreads : []) {
      if (threadId) {
        keptThreads.add(threadId);
      }
    }
  }
  return { busy: false, keptThreads: [...keptThreads] };
}

/**
 * Whether Codex in a runtime still lists commands running in the background of `threadId`. `ask`
 * sends one request and resolves with the whole reply. A runtime that another client holds, or a
 * Codex that turned the request away unread, cannot say, and that counts as running. Any other
 * refusal means the Codex there does not have the thread, so nothing of it runs in that runtime.
 */
async function runsBackgroundCommands(ask, threadId) {
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const reply = await ask("thread/backgroundTerminals/list", { threadId, ...(cursor ? { cursor } : {}) });
    if (reply?.error) {
      return reply.error.code === NOT_NOW_RPC_CODE;
    }
    if ((reply?.result?.data ?? []).length > 0) {
      return true;
    }
    cursor = reply?.result?.nextCursor ?? null;
    if (!cursor) {
      return false;
    }
  }
  // A list that goes on past these pages was not read to its end: not known to be empty.
  return true;
}

/**
 * Asks a runtime to stop because the asking command runs other plugin scripts than it does.
 * `keptThreads` are the threads the repository's job records name as having commands kept running
 * in them. The runtime is asked about each first, on the same connection, and is left as it is
 * when one still has any. It stops only when nothing else is connected to it, and answers either
 * way. Resolves with whether it is stopping; a runtime that does not know the request, cannot be
 * reached or does not answer in time is not.
 */
export async function sendBrokerRetire(endpoint, { timeoutMs = BROKER_RETIRE_TIMEOUT_MS, keptThreads = [] } = {}) {
  return new Promise((resolve) => {
    const socket = connectToEndpoint(endpoint);
    let settled = false;
    let buffer = "";
    let nextId = 1;
    const waiting = new Map();
    const finish = (retired) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(retired);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const ask = (method, params) =>
      new Promise((answer) => {
        const id = nextId;
        nextId += 1;
        waiting.set(id, answer);
        socket.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    const askToRetire = async () => {
      for (const threadId of keptThreads) {
        if (await runsBackgroundCommands(ask, threadId)) {
          return false;
        }
      }
      return (await ask("broker/retire", {}))?.result?.retired === true;
    };
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      askToRetire().then(finish, () => finish(false));
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message = null;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        // Answers only: while it answers, the runtime also passes on what Codex reports.
        if (message?.id !== undefined && !message.method) {
          waiting.get(message.id)?.(message);
          waiting.delete(message.id);
        }
      }
    });
    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
  });
}

/**
 * Stops the repository's runtime when it runs other plugin scripts than this command and nothing
 * counts on it, so the command goes on with a runtime that runs its own. Without this the runtime
 * a session started before an update kept answering with the old code until that session ended.
 */
async function retireOutdatedBroker(cwd, session, options) {
  const scriptPath = options.scriptPath ?? DEFAULT_BROKER_SCRIPT;
  if (!runsOutdatedCode(session.code, brokerCodeFor(scriptPath))) {
    return false;
  }
  const use = readRuntimeUse(cwd);
  if (use.busy) {
    return false;
  }
  return sendBrokerRetire(session.endpoint, { keptThreads: use.keptThreads });
}

export async function ensureBrokerSession(cwd, options = {}) {
  const existing = loadBrokerSession(cwd);
  let retiredEndpoint = null;
  if (existing && (await isBrokerEndpointReady(existing.endpoint))) {
    if (!(await retireOutdatedBroker(cwd, existing, options))) {
      return existing;
    }
    retiredEndpoint = existing.endpoint;
  }
  return withBrokerStartLock(cwd, () => startBrokerSession(cwd, options, retiredEndpoint));
}

async function startBrokerSession(cwd, options, retiredEndpoint) {
  // Older brokers replied before closing their listener. Only a different endpoint
  // can belong to a replacement another command started while we waited for the lock.
  const existing = loadBrokerSession(cwd);
  if (existing && existing.endpoint !== retiredEndpoint && (await isBrokerEndpointReady(existing.endpoint))) {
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
  const scriptPath = options.scriptPath ?? DEFAULT_BROKER_SCRIPT;
  // Read before the start: what the runtime is about to load.
  const code = brokerCodeFor(scriptPath);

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

  const pidNamespace = (options.readPidNamespace ?? readPidNamespace)();
  const session = {
    endpoint,
    pidFile,
    logFile,
    sessionDir,
    pid: child.pid ?? null,
    // The process id is a number of this namespace (see brokerPidToSignal).
    ...(pidNamespace ? { pidNamespace } : {}),
    code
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
