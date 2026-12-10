import { spawnSync } from "node:child_process";
import os from "node:os";
import process from "node:process";

/**
 * The shell a command runs through when the caller does not choose: none on POSIX. On Windows,
 * `codex` (installed by npm) and `npm` itself are .cmd shims, and Node starts those only through a
 * shell. Git Bash's SHELL is preferred over cmd.exe there.
 */
export function defaultShell() {
  return process.platform === "win32" ? (process.env.SHELL || true) : false;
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
 * did. A process cannot outlive a restart, while its process id can be in use again by one that
 * has nothing to do with it.
 */
export function startedBeforeLastBoot(startedAt, { now = Date.now(), uptimeSeconds = systemUptimeSeconds() } = {}) {
  const started = Date.parse(startedAt ?? "");
  if (!Number.isFinite(started) || !Number.isFinite(uptimeSeconds) || uptimeSeconds <= 0) {
    return false;
  }
  return started < now - uptimeSeconds * 1000 - BOOT_MARGIN_MS;
}

/**
 * Whether the worker a job record names can still be running: its process id is in use, and the
 * job started after the system last did. Without the second check, a job that a restart cut off
 * stays "running" for as long as some other process has its number, and stopping the job stops
 * that process.
 *
 * @param {{ pid?: number | null, startedAt?: string | null, createdAt?: string | null } | null | undefined} job
 * @param {{ isAlive?: (pid: number) => boolean, now?: number, uptimeSeconds?: number }} [options]
 */
export function isJobWorkerAlive(job, { isAlive = isProcessAlive, now, uptimeSeconds } = {}) {
  return isAlive(job?.pid) && !startedBeforeLastBoot(job?.startedAt ?? job?.createdAt, { now, uptimeSeconds });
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
