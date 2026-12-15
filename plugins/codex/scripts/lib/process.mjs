import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import process from "node:process";

/**
 * The shell a command runs through when the caller does not choose: none on POSIX. On Windows,
 * `codex` (installed by npm) and `npm` itself are .cmd shims, and Node starts those only through a
 * shell. Git Bash's SHELL is preferred over cmd.exe there. PowerShell's `-Command` returns 1
 * instead of a native command's actual nonzero exit code, so use cmd.exe in that environment.
 */
export function defaultShell() {
  if (process.platform !== "win32") {
    return false;
  }
  const shell = process.env.SHELL;
  return shell && !/(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(shell) ? shell : true;
}

// Words that mean the same to cmd.exe and to a POSIX shell when left unquoted.
const PLAIN_SHELL_WORD = /^[\w.:=@+\/-]+$/;

/**
 * The file and arguments to give spawn or spawnSync for `command args...` under `shell`.
 *
 * With a shell, Node only joins the arguments with spaces, and Node 24+ warns about that (DEP0190)
 * whenever arguments come with the shell option. So the command line is joined here and handed
 * over without arguments. Only plain
 * words are accepted: anything a shell would read as syntax (spaces, quotes, &, |, $, %, ...) is
 * refused, so a command whose arguments carry such values must run with `shell: false`.
 */
export function spawnInvocation(command, args, shell) {
  if (!shell) {
    return { file: command, args };
  }
  for (const word of [command, ...args]) {
    if (!PLAIN_SHELL_WORD.test(word)) {
      throw new Error(`Refusing to pass ${JSON.stringify(word)} through a shell: it is not a plain word.`);
    }
  }
  return { file: [command, ...args].join(" "), args: [] };
}

export function runCommand(command, args = [], options = {}) {
  const shell = options.shell ?? defaultShell();
  const invocation = spawnInvocation(command, args, shell);
  const result = spawnSync(invocation.file, invocation.args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    maxBuffer: options.maxBuffer,
    stdio: options.stdio ?? "pipe",
    shell,
    windowsHide: true
  });

  return {
    command,
    args,
    // A process ended by a signal has no exit status; it did not succeed.
    status: result.status ?? (result.signal ? 1 : 0),
    signal: result.signal ?? null,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null
  };
}

export function runCommandChecked(command, args = [], options = {}) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs = ["--version"], options = {}) {
  const result = runCommand(command, versionArgs, options);
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return { available: false, detail: "not found" };
  }
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

/**
 * Signal 0 only checks that the pid exists. EPERM means it exists but belongs to someone else.
 * A recycled pid reads as alive, which errs on the side of leaving a job alone.
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// A restart takes longer than this, and it allows for a clock that was set in between.
const BOOT_MARGIN_MS = 30000;

function systemUptimeSeconds() {
  try {
    return os.uptime();
  } catch {
    // Some sandboxes refuse it: then nothing is concluded from it.
    return Number.NaN;
  }
}

/**
 * Whether something that started at `startedAt` (an ISO time) started before the system last
 * did, going by the clock and the system's uptime. A process cannot outlive a restart, while its
 * process id can be in use again by one that has nothing to do with it.
 *
 * This is the rule for where nothing better is recorded, and it has two limits. The uptime does
 * not start over where the system keeps its kernel while every process goes: a Windows shutdown
 * with Fast Startup, a container that is restarted. And a clock that was set forward by more
 * than the margin (a guest that was paused with its host) makes what started before that look
 * older than the system. `matchesProcessIdentity` has neither limit.
 */
export function startedBeforeLastBoot(startedAt, { now = Date.now(), uptimeSeconds = systemUptimeSeconds() } = {}) {
  const started = Date.parse(startedAt ?? "");
  if (!Number.isFinite(started) || !Number.isFinite(uptimeSeconds) || uptimeSeconds <= 0) {
    return false;
  }
  return started < now - uptimeSeconds * 1000 - BOOT_MARGIN_MS;
}

const PIPE_DIRECTORY = "\\\\.\\pipe\\";
const WORKER_PIPE_PREFIX = "codex-companion-worker-";
// The pipes this process holds as a job's worker, by name. They go with the process.
/** @type {Map<string, import("node:net").Server>} */
const workerPipes = new Map();

function readTextFile(file) {
  return fs.readFileSync(file, "utf8");
}

function readLinkTarget(link) {
  return fs.readlinkSync(link);
}

function listPipes() {
  return fs.readdirSync(PIPE_DIRECTORY);
}

/**
 * Whether a pipe of that name is there, going by the name itself: an end of it is opened and
 * closed again. True, false, or null where the answer says neither.
 */
function openPipe(name) {
  let end;
  try {
    end = fs.openSync(`${PIPE_DIRECTORY}${name}`, "r");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    // Every end of it is taken for the moment: it is there. Any other refusal does not say.
    return error?.code === "EBUSY" ? true : null;
  }
  try {
    fs.closeSync(end);
  } catch {
    // It was there, which is what was asked.
  }
  return true;
}

/**
 * What Linux keeps of a running process that no later process with the same id shares: the boot
 * it runs in, and when within that boot it started. Null where that cannot be read: on another
 * system, without a `/proc`, or for a process that is gone.
 *
 * @param {number} pid
 * @param {{ platform?: string, readFile?: (file: string) => string }} [options]
 * @returns {{ bootId: string, startTicks: string } | null}
 */
export function readProcessBirth(pid, { platform = process.platform, readFile = readTextFile } = {}) {
  if (platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const stat = readFile(`/proc/${pid}/stat`);
    // The fields after the command name, which can itself hold spaces and parentheses. The start
    // time, in clock ticks since the boot, is field 22 of the line: the 20th after the name.
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
    const bootId = readFile("/proc/sys/kernel/random/boot_id").trim();
    return /^\d+$/.test(startTicks) && bootId ? { bootId, startTicks } : null;
  } catch {
    return null;
  }
}

/**
 * The process namespace this process runs in, the way Linux names it (`pid:[4026531836]`), or
 * null where there is none to read. A process id is a number within its namespace. A container
 * has a namespace of its own, and on Linux Claude Code runs its Bash commands in an isolated one
 * while it scrubs their environment (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).
 *
 * @param {{ platform?: string, readLink?: (link: string) => string }} [options]
 * @returns {string | null}
 */
export function readPidNamespace({ platform = process.platform, readLink = readLinkTarget } = {}) {
  if (platform !== "linux") {
    return null;
  }
  try {
    return String(readLink("/proc/self/ns/pid") ?? "").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Whether the worker `identity` was recorded for runs in another process namespace than this
 * process. Its process id is then a number of that namespace: here it is nobody's or some other
 * process's, so it says nothing about the worker, and a signal to it would reach that other
 * process. False where either namespace is unknown, which leaves everything as it is without
 * this.
 *
 * @param {{ pidNamespace?: string } | null | undefined} identity
 * @param {{ platform?: string, readLink?: (link: string) => string }} [options]
 */
export function isWorkerInAnotherNamespace(identity, options = {}) {
  if (typeof identity?.pidNamespace !== "string" || !identity.pidNamespace) {
    return false;
  }
  const own = readPidNamespace(options);
  return own !== null && own !== identity.pidNamespace;
}

/**
 * What the holder of a lock file adds to its process id there: ":" and the process namespace
 * the id is a number of, or nothing where there is none to read. Without it a process in
 * another namespace takes the number for one of its own.
 *
 * @param {{ platform?: string, readLink?: (link: string) => string }} [options]
 */
export function pidNamespaceSuffix(options = {}) {
  const pidNamespace = readPidNamespace(options);
  return pidNamespace ? `:${pidNamespace}` : "";
}

/**
 * Whether the holder of a lock file is known to be gone. `pid` is the process id it wrote there,
 * and `pidNamespace` the namespace it added (pidNamespaceSuffix), if any. The number has to be
 * free, and a number of this process's own namespace: in another one it is some other process's
 * or nobody's (see isWorkerInAnotherNamespace), so the hold of such a holder lasts until it lets
 * go or is too old to be a live one. Taken for a dead owner's, the lock of a process that was
 * still writing was removed, and two processes changed the same file at once.
 *
 * @param {number} pid
 * @param {string | null | undefined} pidNamespace
 * @param {{ isAlive?: (pid: number) => boolean, platform?: string, readLink?: (link: string) => string }} [options]
 */
export function isLockHolderGone(pid, pidNamespace, { isAlive = isProcessAlive, ...options } = {}) {
  return Number.isInteger(pid) && pid !== process.pid && !isWorkerInAnotherNamespace({ pidNamespace }, options) && !isAlive(pid);
}

/**
 * Whether the process `pid` is the one `identity` was recorded for (see claimWorkerIdentity and
 * readProcessBirth): true, false, or null where that cannot be told, because nothing was
 * recorded or it cannot be looked up here.
 *
 * @param {{ pipe?: string, bootId?: string, startTicks?: string, pidNamespace?: string } | null | undefined} identity
 * @param {number | null | undefined} pid
 * @param {{ platform?: string, readFile?: (file: string) => string, readLink?: (link: string) => string, listPipes?: () => string[], openPipe?: (name: string) => boolean | null }} [options]
 * @returns {boolean | null}
 */
export function matchesProcessIdentity(identity, pid, options = {}) {
  if (typeof identity?.pipe === "string" && identity.pipe) {
    // The name has the worker's process id and its job in it, and Windows takes a pipe away with
    // the process that opened it, however that process ends: a pipe of that name means that
    // worker runs.
    const wanted = identity.pipe.toLowerCase();
    if (!wanted.startsWith(`${WORKER_PIPE_PREFIX}${pid}-`)) {
      return false;
    }
    // The list of pipes is asked first, which leaves the worker alone. A name it shows is there.
    // A name it does not show may be there all the same: the list is not taken at one instant,
    // and one read while another process closes an older pipe can leave a pipe out. So the name
    // itself is asked before the worker counts as gone.
    let listed = null;
    try {
      listed = (options.listPipes ?? listPipes)().some((name) => String(name).toLowerCase() === wanted);
    } catch {
      // Not to be listed here: only a pipe that answers by its name says anything then.
    }
    if (listed) {
      return true;
    }
    const answers = (options.openPipe ?? openPipe)(identity.pipe);
    if (answers) {
      return true;
    }
    return listed === false && answers === false ? false : null;
  }
  if (typeof identity?.bootId === "string" && typeof identity?.startTicks === "string") {
    // Seen from another process namespace the number is a different process's, or nobody's:
    // what the system keeps under it here says nothing about that worker.
    if (isWorkerInAnotherNamespace(identity, options)) {
      return null;
    }
    const birth = readProcessBirth(Number(pid), options);
    return birth ? birth.bootId === identity.bootId && birth.startTicks === identity.startTicks : null;
  }
  return null;
}

/**
 * Makes this process recognisable as the worker of the job `jobId`, and returns what to record
 * with the job for `matchesProcessIdentity`, or null where the system offers nothing to go by.
 *
 * A process id alone does not say that a job's worker still runs: once the worker is gone, the
 * system hands its number to another process, and stopping the job would stop that one. On Linux
 * the record takes what the system keeps of the process (readProcessBirth), and the process
 * namespace that the worker's number belongs to (readPidNamespace). Windows keeps nothing a
 * script can read of another process without starting a program for it, so there the worker
 * holds a named pipe open, and only a name that is found again is returned.
 *
 * @param {string} jobId
 * @param {{ platform?: string, readFile?: (file: string) => string, readLink?: (link: string) => string }} [options]
 * @returns {Promise<{ pipe: string } | { bootId: string, startTicks: string, pidNamespace?: string } | null>}
 */
export async function claimWorkerIdentity(jobId, { platform = process.platform, readFile, readLink } = {}) {
  if (platform !== "win32") {
    const birth = readProcessBirth(process.pid, { platform, readFile });
    const pidNamespace = birth ? readPidNamespace({ platform, readLink }) : null;
    return birth && pidNamespace ? { ...birth, pidNamespace } : birth;
  }
  const pipe = `${WORKER_PIPE_PREFIX}${process.pid}-${String(jobId).replace(/[^\w.-]/g, "_")}`;
  if (!workerPipes.has(pipe)) {
    // Nobody talks over this pipe. A process that asks whether it is there may open an end of it
    // and close it at once (see matchesProcessIdentity), and nothing else ever arrives.
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.destroy();
    });
    const listening = await new Promise((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(`${PIPE_DIRECTORY}${pipe}`, () => resolve(true));
    });
    if (!listening) {
      return null;
    }
    server.on("error", () => {});
    // No reason for the process to stay: the pipe is there to go when the process does.
    server.unref();
    if (matchesProcessIdentity({ pipe }, process.pid) !== true) {
      server.close();
      return null;
    }
    workerPipes.set(pipe, server);
  }
  return { pipe };
}

/**
 * Gives up what claimWorkerIdentity took, once the job is over in this process. There is
 * something to give up only for a pipe: a process stays the one the system knows it as.
 *
 * @param {{ pipe?: string } | null | undefined} identity
 */
export async function releaseWorkerIdentity(identity) {
  const pipe = typeof identity?.pipe === "string" ? identity.pipe : "";
  const server = workerPipes.get(pipe);
  if (!server) {
    return;
  }
  workerPipes.delete(pipe);
  await new Promise((resolve) => server.close(() => resolve(undefined)));
}

/**
 * Whether the worker a job record names still runs. Its process id has to be in use, and by that
 * worker: going by what the worker recorded of itself (`worker`, see claimWorkerIdentity), and
 * where it recorded nothing or that cannot be looked up, by the job having started after the
 * system last did. Without the second check a job whose worker is gone stays "running" for as
 * long as some other process has its number, and stopping the job stops that process.
 *
 * The number of a worker in another process namespace (see isWorkerInAnotherNamespace) is not
 * asked about at all. Here it is some other process's or nobody's, and neither says anything
 * about that worker: taken for the worker's, a free number had a running job recorded as lost.
 * Such a job goes by the clock alone, so one whose worker is gone counts as running until the
 * system restarts. Whoever signals a worker asks terminateJobWorker, which leaves such a
 * number alone.
 *
 * @param {{ pid?: number | null, startedAt?: string | null, createdAt?: string | null, worker?: { pipe?: string, bootId?: string, startTicks?: string, pidNamespace?: string } | null } | null | undefined} job
 * @param {{ isAlive?: (pid: number) => boolean, now?: number, uptimeSeconds?: number, matches?: (identity: { pipe?: string, bootId?: string, startTicks?: string, pidNamespace?: string } | null | undefined, pid: number | null | undefined) => boolean | null, isElsewhere?: (identity: { pidNamespace?: string } | null | undefined) => boolean }} [options]
 */
export function isJobWorkerAlive(
  job,
  { isAlive = isProcessAlive, now, uptimeSeconds, matches = matchesProcessIdentity, isElsewhere = isWorkerInAnotherNamespace } = {}
) {
  const startedSinceBoot = () => !startedBeforeLastBoot(job?.startedAt ?? job?.createdAt, { now, uptimeSeconds });
  if (isElsewhere(job?.worker)) {
    return Number.isInteger(job?.pid) && job.pid > 0 && startedSinceBoot();
  }
  if (!isAlive(job?.pid)) {
    return false;
  }
  return matches(job?.worker, job?.pid) ?? startedSinceBoot();
}

/**
 * Stops the worker of a job, and no other process. The process id in a job's record is the
 * worker's only while the worker runs. A command that acts on it later, such as a cancel that
 * first waited for Codex to interrupt the turn, can find the worker gone and its number handed
 * to another process. And the number of a worker in another process namespace is another
 * process's here to begin with. Returns what terminateProcessTree returns, with
 * `attempted: false` where nothing was signalled, and with `elsewhere: true` where that was
 * because the worker runs in another process namespace: nothing is known here of whether it
 * still runs, and the caller has to say that it was not stopped.
 *
 * @param {{ pid?: number | null, startedAt?: string | null, createdAt?: string | null, worker?: { pipe?: string, bootId?: string, startTicks?: string, pidNamespace?: string } | null } | null | undefined} job
 * @param {{ tree?: boolean, isElsewhere?: (identity: { pidNamespace?: string } | null | undefined) => boolean, isWorkerAlive?: (job: object | null | undefined) => boolean, terminate?: (pid: number, options: { tree: boolean }) => { attempted: boolean, delivered: boolean, method: string | null } }} [options]
 * @returns {{ attempted: boolean, delivered: boolean, method: string | null, elsewhere?: boolean }}
 */
export function terminateJobWorker(
  job,
  { tree = true, isElsewhere = isWorkerInAnotherNamespace, isWorkerAlive = isJobWorkerAlive, terminate = terminateProcessTree } = {}
) {
  if (isElsewhere(job?.worker)) {
    return { attempted: false, delivered: false, method: null, elsewhere: true };
  }
  if (!isWorkerAlive(job)) {
    return { attempted: false, delivered: false, method: null };
  }
  return terminate(job.pid, { tree });
}

function looksLikeMissingProcessMessage(text) {
  return /not found|no running instance|cannot find|does not exist|no such process/i.test(text);
}

export function terminateProcessTree(pid, options = {}) {
  if (!Number.isFinite(pid)) {
    return { attempted: false, delivered: false, method: null };
  }

  const platform = options.platform ?? process.platform;
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const killImpl = options.killImpl ?? process.kill.bind(process);
  const isAliveImpl = options.isAliveImpl ?? isProcessAlive;

  if (platform === "win32") {
    // `/T` also ends every process the target started, following parent process ids. A job
    // worker that started the session's shared broker is that broker's parent, and the broker
    // must outlive the job, so callers pass `tree: false` for a worker whose Codex runs there.
    const treeArgs = options.tree === false ? [] : ["/T"];
    const result = runCommandImpl("taskkill", ["/PID", String(pid), ...treeArgs, "/F"], {
      cwd: options.cwd,
      env: options.env,
      // runCommand prefers process.env.SHELL on Windows, so under Git Bash this
      // ran as `bash -c "taskkill /PID ..."` and MSYS path conversion rewrote
      // the /PID switch into C:/Program Files/Git/PID, failing every kill with
      // "ERROR: Invalid argument/option". taskkill takes /-switches and an
      // argument array, so it does not need a shell.
      shell: false
    });

    if (!result.error && result.status === 0) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    const combinedOutput = `${result.stderr}\n${result.stdout}`.trim();
    if (!result.error && looksLikeMissingProcessMessage(combinedOutput)) {
      return { attempted: true, delivered: false, method: "taskkill", result };
    }

    // taskkill also fails when it ended the process but not every process below it ("The
    // operation attempted is not supported" for one that is exiting or out of its reach); the
    // process itself is what has to stop.
    if (!result.error && !isAliveImpl(pid)) {
      return { attempted: true, delivered: true, method: "taskkill", result };
    }

    if (result.error?.code === "ENOENT") {
      try {
        killImpl(pid);
        return { attempted: true, delivered: true, method: "kill" };
      } catch (error) {
        if (error?.code === "ESRCH") {
          return { attempted: true, delivered: false, method: "kill" };
        }
        throw error;
      }
    }

    if (result.error) {
      throw result.error;
    }

    throw new Error(formatCommandFailure(result));
  }

  try {
    killImpl(-pid, "SIGTERM");
    return { attempted: true, delivered: true, method: "process-group" };
  } catch {
    // The group kill also fails with ESRCH when the pid is alive but does not lead its
    // own process group (e.g. a companion started in the foreground of a shell).
    try {
      killImpl(pid, "SIGTERM");
      return { attempted: true, delivered: true, method: "process" };
    } catch (error) {
      if (error?.code === "ESRCH") {
        return { attempted: true, delivered: false, method: "process" };
      }
      throw error;
    }
  }
}

/**
 * Ends several process trees. Best effort: it does not throw, and an id that names no process is
 * no failure. On Windows one `taskkill` takes them all. Started once per process it costs over a
 * tenth of a second each, time a session's end does not have for more than a few jobs.
 */
export function terminateProcessTrees(pids, options = {}) {
  const targets = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  const oneByOne = () => {
    for (const pid of targets) {
      try {
        terminateProcessTree(pid, options);
      } catch {
        // Best effort.
      }
    }
  };
  if ((options.platform ?? process.platform) !== "win32" || targets.length < 2) {
    oneByOne();
    return;
  }
  const runCommandImpl = options.runCommandImpl ?? runCommand;
  const result = runCommandImpl("taskkill", [...targets.flatMap((pid) => ["/PID", String(pid)]), ...(options.tree === false ? [] : ["/T"]), "/F"], {
    cwd: options.cwd,
    env: options.env,
    // No shell, for the reason terminateProcessTree gives.
    shell: false
  });
  if (result.error) {
    // No taskkill to start: each on its own, which falls back to a plain kill.
    oneByOne();
  }
}

export function formatCommandFailure(result) {
  const parts = [`${result.command} ${result.args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const stderr = (result.stderr || "").trim();
  const stdout = (result.stdout || "").trim();
  if (stderr) {
    parts.push(stderr);
  } else if (stdout) {
    parts.push(stdout);
  }
  return parts.join(": ");
}
