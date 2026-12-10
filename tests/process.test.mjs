import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";

import {
  isJobWorkerAlive,
  spawnInvocation,
  startedBeforeLastBoot,
  terminateProcessTree,
  terminateProcessTrees
} from "../plugins/codex/scripts/lib/process.mjs";

const PROCESS_MODULE_URL = new URL("../plugins/codex/scripts/lib/process.mjs", import.meta.url).href;

test("spawnInvocation passes arguments as an array when there is no shell", () => {
  assert.deepEqual(spawnInvocation("codex", ["app-server"], false), {
    file: "codex",
    args: ["app-server"]
  });
});

test("spawnInvocation joins the command line itself when a shell runs the command", () => {
  // Node 24+ warns (DEP0190) whenever arguments go alongside the shell option.
  assert.deepEqual(spawnInvocation("codex", ["app-server", "--help"], true), {
    file: "codex app-server --help",
    args: []
  });
  assert.deepEqual(spawnInvocation("npm", ["--version"], "C:\\Program Files\\Git\\bin\\bash.exe"), {
    file: "npm --version",
    args: []
  });
});

test("spawnInvocation refuses words a shell would read as syntax", () => {
  for (const word of ["two words", "a&b", "x|y", "$(id)", "`id`", "%PATH%", "a;b", "it's", "\"q\"", "C:\\dir", ""]) {
    assert.throws(() => spawnInvocation("codex", [word], true), /through a shell/, word);
  }
  assert.throws(() => spawnInvocation("co dex", [], true), /through a shell/);
});

test("runCommand through a shell does not trigger the DEP0190 warning", () => {
  const script = `
    import { runCommand } from ${JSON.stringify(PROCESS_MODULE_URL)};
    const result = runCommand("echo", ["ok"], { shell: true });
    process.stdout.write(result.stdout);
  `;
  const result = spawnSync(process.execPath, ["--throw-deprecation", "--input-type=module", "-e", script], {
    encoding: "utf8"
  });

  assert.equal(result.stderr, "");
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), "ok");
});

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args, options) {
      captured = { command, args, shell: options?.shell };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"],
    // Not through a shell: under Git Bash, MSYS path conversion turns the /PID
    // switch into C:/Program Files/Git/PID and taskkill rejects it.
    shell: false
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

test("terminateProcessTree leaves the processes below the target alone on Windows when asked", () => {
  let captured = null;
  terminateProcessTree(1234, {
    platform: "win32",
    tree: false,
    runCommandImpl(command, args) {
      captured = args;
      return { command, args, status: 0, signal: null, stdout: "", stderr: "", error: null };
    }
  });
  assert.deepEqual(captured, ["/PID", "1234", "/F"]);
});

test("terminateProcessTree counts a Windows kill as done once the process is gone, whatever happened below it", () => {
  const failure = (command, args) => ({
    command,
    args,
    status: 128,
    signal: null,
    stdout: "SUCCESS: The process with PID 1234 (child process of PID 99) has been terminated.",
    stderr: "ERROR: The process with PID 5678 (child process of PID 1234) could not be terminated.\nReason: The operation attempted is not supported.",
    error: null
  });

  const gone = terminateProcessTree(1234, { platform: "win32", runCommandImpl: failure, isAliveImpl: () => false });
  assert.equal(gone.delivered, true);
  assert.equal(gone.method, "taskkill");

  // While the process itself still runs, the failure stands.
  assert.throws(
    () => terminateProcessTree(1234, { platform: "win32", runCommandImpl: failure, isAliveImpl: () => true }),
    /taskkill \/PID 1234 \/T \/F: exit=128: ERROR: The process with PID 5678/
  );
});

test("terminateProcessTree signals the process when it does not lead a process group", () => {
  const calls = [];
  const outcome = terminateProcessTree(1234, {
    platform: "linux",
    killImpl(pid, signal) {
      calls.push([pid, signal]);
      if (pid < 0) {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      }
    }
  });

  assert.deepEqual(calls, [
    [-1234, "SIGTERM"],
    [1234, "SIGTERM"]
  ]);
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "process");
});

test("terminateProcessTree treats missing POSIX processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "linux",
    killImpl() {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, false);
});

test("terminateProcessTrees ends several Windows processes with one taskkill", () => {
  const calls = [];
  const taskkill = (command, args, options) => {
    calls.push({ command, args, shell: options.shell });
    // One of the ids named no process any more: taskkill says so, and ends the others.
    return { command, args, status: 128, signal: null, stdout: "", stderr: 'ERROR: The process "99" not found.', error: null };
  };

  terminateProcessTrees([1234, null, 5678, 1234, undefined, 0, 99], { platform: "win32", runCommandImpl: taskkill });
  assert.deepEqual(calls, [{ command: "taskkill", args: ["/PID", "1234", "/PID", "5678", "/PID", "99", "/T", "/F"], shell: false }]);

  calls.length = 0;
  terminateProcessTrees([1234, 5678], { platform: "win32", tree: false, runCommandImpl: taskkill });
  assert.deepEqual(calls[0].args, ["/PID", "1234", "/PID", "5678", "/F"]);

  // One process, or none, goes the way a single kill does.
  calls.length = 0;
  terminateProcessTrees([1234], { platform: "win32", runCommandImpl: taskkill, isAliveImpl: () => false });
  assert.deepEqual(calls[0].args, ["/PID", "1234", "/T", "/F"]);
  calls.length = 0;
  terminateProcessTrees([null, undefined], { platform: "win32", runCommandImpl: taskkill });
  assert.deepEqual(calls, []);
});

test("terminateProcessTrees never throws, and goes one by one where taskkill cannot be started", () => {
  const killed = [];
  const noTaskkill = (command, args) => ({
    command,
    args,
    status: 0,
    signal: null,
    stdout: "",
    stderr: "",
    error: Object.assign(new Error("spawnSync taskkill ENOENT"), { code: "ENOENT" })
  });
  terminateProcessTrees([1234, 5678], { platform: "win32", runCommandImpl: noTaskkill, killImpl: (pid) => killed.push(pid) });
  assert.deepEqual(killed, [1234, 5678]);

  // Elsewhere each process group gets its signal; one that cannot be signaled does not stop the rest.
  const signaled = [];
  terminateProcessTrees([1234, 5678], {
    platform: "linux",
    killImpl(pid, signal) {
      signaled.push([pid, signal]);
      if (Math.abs(pid) === 1234) {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      }
    }
  });
  assert.deepEqual(signaled, [
    [-1234, "SIGTERM"],
    [1234, "SIGTERM"],
    [-5678, "SIGTERM"]
  ]);
});

test("something that started before the system last did cannot be running any more", () => {
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  // The system started at 11:00.
  const before = (startedAt) => startedBeforeLastBoot(startedAt, { now, uptimeSeconds: 3600 });
  assert.equal(before("2026-12-09T10:00:00.000Z"), true);
  assert.equal(before("2026-12-09T11:30:00.000Z"), false);
  // Within what a restart takes and a reset clock can account for, nothing is concluded.
  assert.equal(before("2026-12-09T10:59:45.000Z"), false);
  assert.equal(before("2026-12-09T10:59:15.000Z"), true);
  // No start time, or no uptime to go by: nothing is concluded.
  assert.equal(before(undefined), false);
  assert.equal(before("not a time"), false);
  assert.equal(startedBeforeLastBoot("2026-12-09T10:00:00.000Z", { now, uptimeSeconds: Number.NaN }), false);
  assert.equal(startedBeforeLastBoot("2026-12-09T10:00:00.000Z", { now, uptimeSeconds: 0 }), false);
});

test("a job's worker counts as running only while its process id is in use and the job started after the system did", () => {
  const options = { now: Date.parse("2026-12-09T12:00:00.000Z"), uptimeSeconds: 3600, isAlive: (pid) => pid === 4242 };
  assert.equal(isJobWorkerAlive({ pid: 4242, startedAt: "2026-12-09T11:30:00.000Z" }, options), true);
  // The process id is in use, but by a process that started after the restart that ended the job.
  assert.equal(isJobWorkerAlive({ pid: 4242, startedAt: "2026-12-09T09:00:00.000Z" }, options), false);
  // A queued job has no start time yet: when it was created is what counts.
  assert.equal(isJobWorkerAlive({ pid: 4242, createdAt: "2026-12-09T09:00:00.000Z" }, options), false);
  assert.equal(isJobWorkerAlive({ pid: 4242 }, options), true);
  assert.equal(isJobWorkerAlive({ pid: 1, startedAt: "2026-12-09T11:30:00.000Z" }, options), false);
});
