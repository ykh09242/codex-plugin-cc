import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";

import { makeTempDir, withPath } from "./helpers.mjs";
import { startStandInWorker, WORKERS_ARE_TOLD_APART } from "./runtime-helpers.mjs";
import {
  claimWorkerIdentity,
  isJobWorkerAlive,
  isLockHolderGone,
  isWorkerInAnotherNamespace,
  matchesProcessIdentity,
  pidNamespaceSuffix,
  readPidNamespace,
  readProcessBirth,
  releaseWorkerIdentity,
  spawnInvocation,
  startedBeforeLastBoot,
  terminateJobWorker,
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

test("Windows keeps native and .cmd exit codes when launched from PowerShell, cmd or Git Bash", { skip: process.platform !== "win32" }, () => {
  const cwd = makeTempDir();
  fs.writeFileSync(path.join(cwd, "status-probe.cjs"), 'process.stderr.write("probe failed\\n"); process.exitCode = 3;');
  fs.writeFileSync(path.join(cwd, "status-probe.cmd"), '@echo off\r\nnode "%~dp0status-probe.cjs"\r\n');
  const script = `
    import { runCommand } from ${JSON.stringify(PROCESS_MODULE_URL)};
    const results = [runCommand("node", ["status-probe.cjs"]), runCommand("status-probe.cmd")];
    process.stdout.write(JSON.stringify(results.map(({ status, stderr }) => [status, stderr.trim()])));
  `;
  const shells = ["powershell.exe", "C:/Program Files/PowerShell/7/pwsh.exe", "cmd.exe"];
  const gitBash = path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe");
  if (fs.existsSync(gitBash)) {
    shells.push(gitBash);
  }
  const env = withPath(process.env, `${cwd}${path.delimiter}${process.env.PATH}`);
  for (const shell of shells) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd,
      env: { ...env, SHELL: shell },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [[3, "probe failed"], [3, "probe failed"]], shell);
  }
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

test("a worker that recorded nothing of itself counts as running while its process id is in use and its job started after the system did", () => {
  const options = { now: Date.parse("2026-12-09T12:00:00.000Z"), uptimeSeconds: 3600, isAlive: (pid) => pid === 4242 };
  assert.equal(isJobWorkerAlive({ pid: 4242, startedAt: "2026-12-09T11:30:00.000Z" }, options), true);
  // The process id is in use, but by a process that started after the restart that ended the job.
  assert.equal(isJobWorkerAlive({ pid: 4242, startedAt: "2026-12-09T09:00:00.000Z" }, options), false);
  // A queued job has no start time yet: when it was created is what counts.
  assert.equal(isJobWorkerAlive({ pid: 4242, createdAt: "2026-12-09T09:00:00.000Z" }, options), false);
  assert.equal(isJobWorkerAlive({ pid: 4242 }, options), true);
  assert.equal(isJobWorkerAlive({ pid: 1, startedAt: "2026-12-09T11:30:00.000Z" }, options), false);
});

// What Linux keeps under /proc of the processes named, as `{ [pid]: { startTicks, name? } }`, and
// the process namespace of whoever reads it (null: not to be read).
function linuxProc(processes, bootId = "boot-1", pidNamespace = "pid:[4026531836]") {
  return {
    platform: "linux",
    readLink: (link) => {
      if (link !== "/proc/self/ns/pid" || !pidNamespace) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, readlink '${link}'`), { code: "ENOENT" });
      }
      return pidNamespace;
    },
    readFile: (file) => {
      if (file === "/proc/sys/kernel/random/boot_id") {
        return `${bootId}\n`;
      }
      const pid = /^\/proc\/(\d+)\/stat$/.exec(file)?.[1];
      if (!pid || !processes[pid]) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: "ENOENT" });
      }
      // The start time is the 22nd field, after a command name that is the program's to choose.
      const { startTicks, name = "node" } = processes[pid];
      return `${pid} (${name}) S 1 ${pid} ${pid} 0 -1 4194304 100 0 0 0 5 6 0 0 20 0 11 0 ${startTicks} 1000000 2000 18446744073709551615\n`;
    }
  };
}

test("Linux tells a process from a later one with its number by its boot and its start in it", () => {
  const proc = linuxProc({ 4242: { startTicks: "8812345" }, 77: { startTicks: "12", name: "a (b) c" } });
  assert.deepEqual(readProcessBirth(4242, proc), { bootId: "boot-1", startTicks: "8812345" });
  // Spaces and parentheses in the command name do not move the fields after it.
  assert.deepEqual(readProcessBirth(77, proc), { bootId: "boot-1", startTicks: "12" });
  // A process that is gone, a line that is not the system's, another system: nothing to go by.
  assert.equal(readProcessBirth(5, proc), null);
  assert.equal(readProcessBirth(4242, { platform: "linux", readFile: () => "4242 (node) S 1" }), null);
  assert.equal(readProcessBirth(4242, { ...proc, platform: "darwin" }), null);
  assert.equal(readProcessBirth(4242, { ...proc, platform: "win32" }), null);
  assert.equal(readProcessBirth(0, proc), null);
  assert.equal(readProcessBirth(Number.NaN, proc), null);
});

test("what was recorded of a process says whether the one with its number is still that process", () => {
  const recorded = { bootId: "boot-1", startTicks: "8812345" };
  const same = linuxProc({ 4242: { startTicks: "8812345" } });
  assert.equal(matchesProcessIdentity(recorded, 4242, same), true);
  // The number went to a process that started later, in the same boot or after a restart.
  assert.equal(matchesProcessIdentity(recorded, 4242, linuxProc({ 4242: { startTicks: "9900000" } })), false);
  assert.equal(matchesProcessIdentity(recorded, 4242, linuxProc({ 4242: { startTicks: "8812345" } }, "boot-2")), false);
  // Not to be looked up: no such process, or not a system that keeps this.
  assert.equal(matchesProcessIdentity(recorded, 4242, linuxProc({})), null);
  assert.equal(matchesProcessIdentity(recorded, 4242, { ...same, platform: "win32" }), null);

  // On Windows a worker holds a pipe named after its process id and its job.
  const pipe = "codex-companion-worker-4242-task-a";
  // The pipes there are: the list shows them, and each answers by its name.
  const pipes = (...names) => ({ listPipes: () => names, openPipe: (name) => names.some((listed) => listed.toLowerCase() === name.toLowerCase()) });
  assert.equal(matchesProcessIdentity({ pipe }, 4242, pipes("mojo.1234", "Codex-Companion-Worker-4242-task-a")), true);
  assert.equal(matchesProcessIdentity({ pipe }, 4242, pipes("mojo.1234", "codex-companion-worker-4242-task-b")), false);
  assert.equal(matchesProcessIdentity({ pipe }, 4242, pipes()), false);
  // A record whose process id is not the one the name was taken with.
  assert.equal(matchesProcessIdentity({ pipe }, 424, pipes(pipe)), false);
  assert.equal(matchesProcessIdentity({ pipe }, 42421, pipes(pipe)), false);
  assert.equal(matchesProcessIdentity({ pipe }, null, pipes(pipe)), false);
  // The pipes cannot be listed: a pipe that answers by its name is there, and one that does not
  // answer is not to be told from one that is gone.
  const unlistable = (answers) => ({
    listPipes: () => {
      throw new Error("EACCES");
    },
    openPipe: () => answers
  });
  assert.equal(matchesProcessIdentity({ pipe }, 4242, unlistable(true)), true);
  assert.equal(matchesProcessIdentity({ pipe }, 4242, unlistable(false)), null);
  assert.equal(matchesProcessIdentity({ pipe }, 4242, unlistable(null)), null);

  // Nothing recorded: an older record, or a system with nothing to go by.
  for (const nothing of [undefined, null, {}, { pipe: "" }, { bootId: "boot-1" }, { startTicks: "8812345" }, pipe]) {
    assert.equal(matchesProcessIdentity(nothing, 4242, { ...same, ...pipes(pipe) }), null);
  }
});

test("a pipe the list of pipes leaves out is asked for by its name before its worker counts as gone", () => {
  const pipe = "codex-companion-worker-4242-task-a";
  // Windows does not take the list at one instant: read while another process closes an older
  // pipe, it can leave out a pipe that is there.
  const asked = [];
  const leftOut = (answers) => ({
    listPipes: () => ["mojo.1234"],
    openPipe: (name) => {
      asked.push(name);
      return answers;
    }
  });
  assert.equal(matchesProcessIdentity({ pipe }, 4242, leftOut(true)), true);
  assert.equal(matchesProcessIdentity({ pipe }, 4242, leftOut(false)), false);
  // The name could not be asked for either (it may not be opened from here): not to be told.
  assert.equal(matchesProcessIdentity({ pipe }, 4242, leftOut(null)), null);
  assert.deepEqual(asked, [pipe, pipe, pipe]);

  // A pipe the list shows is not opened, and neither is one whose name another process took:
  // the worker is left alone wherever the answer is known without it.
  const untouched = { listPipes: () => [pipe], openPipe: () => assert.fail("the pipe was opened") };
  assert.equal(matchesProcessIdentity({ pipe }, 4242, untouched), true);
  assert.equal(matchesProcessIdentity({ pipe }, 4243, untouched), false);

  // So a running job is not taken for a lost one over a list that left its worker out.
  const job = { pid: 4242, startedAt: "2026-12-09T11:30:00.000Z", worker: { pipe } };
  const running = { isAlive: () => true, now: Date.parse("2026-12-09T12:00:00.000Z"), uptimeSeconds: 3600 };
  const going = (answers) => (identity, pid) => matchesProcessIdentity(identity, pid, leftOut(answers));
  assert.equal(isJobWorkerAlive(job, { ...running, matches: going(true) }), true);
  assert.equal(isJobWorkerAlive(job, { ...running, matches: going(false) }), false);
});

test("a worker that recorded who it is counts as running while it is that process, whatever the clock says", () => {
  // A guest that was paused with its host: it started at 08:00 and the job at 09:00. At 20:05 it
  // counts 4h05m of uptime, so by the clock it started at 16:00, hours after the job did.
  const pausedGuest = { now: Date.parse("2026-12-09T20:05:00.000Z"), uptimeSeconds: 4 * 3600 + 5 * 60, isAlive: (pid) => pid === 4242 };
  const job = { pid: 4242, startedAt: "2026-12-09T09:00:00.000Z", worker: { bootId: "boot-1", startTicks: "8812345" } };
  const stillThatProcess = (identity, pid) => matchesProcessIdentity(identity, pid, linuxProc({ 4242: { startTicks: "8812345" } }));
  assert.equal(isJobWorkerAlive(job, { ...pausedGuest, matches: stillThatProcess }), true);
  // With nothing recorded only the clock is left, and it takes the job for one a restart cut off.
  assert.equal(isJobWorkerAlive({ ...job, worker: undefined }, { ...pausedGuest, matches: stillThatProcess }), false);

  // A Windows shutdown with Fast Startup: every process went and the uptime ran on, so the job
  // still "started after the system did", and another process has its worker's number.
  const fastStartup = { now: Date.parse("2026-12-09T12:00:00.000Z"), uptimeSeconds: 9 * 24 * 3600, isAlive: () => true };
  const windowsJob = { pid: 4242, startedAt: "2026-12-07T10:00:00.000Z", worker: { pipe: "codex-companion-worker-4242-task-a" } };
  const pipeIsGone = (identity, pid) => matchesProcessIdentity(identity, pid, { listPipes: () => ["mojo.1234"], openPipe: () => false });
  assert.equal(isJobWorkerAlive(windowsJob, { ...fastStartup, matches: pipeIsGone }), false);
  assert.equal(isJobWorkerAlive({ ...windowsJob, worker: undefined }, { ...fastStartup, matches: pipeIsGone }), true);

  // Where what was recorded cannot be looked up, the clock decides as it does with nothing recorded.
  const cannotTell = () => null;
  assert.equal(isJobWorkerAlive(job, { ...pausedGuest, matches: cannotTell }), false);
  assert.equal(isJobWorkerAlive(windowsJob, { ...fastStartup, matches: cannotTell }), true);
  // A process id that is not in use is nobody's, whatever was recorded.
  assert.equal(isJobWorkerAlive({ ...job, pid: 1 }, { ...pausedGuest, matches: stillThatProcess }), false);
});

test("a worker says who it is with what its system keeps of it", async () => {
  const own = linuxProc({ [process.pid]: { startTicks: "777" } });
  // With the process namespace its number belongs to, where Linux names one.
  assert.deepEqual(await claimWorkerIdentity("task-a", own), { bootId: "boot-1", startTicks: "777", pidNamespace: "pid:[4026531836]" });
  assert.deepEqual(await claimWorkerIdentity("task-a", linuxProc({ [process.pid]: { startTicks: "777" } }, "boot-1", null)), {
    bootId: "boot-1",
    startTicks: "777"
  });
  // No /proc to read, or a system with neither that nor pipes: only the job's start is left to go by.
  assert.equal(await claimWorkerIdentity("task-a", linuxProc({})), null);
  assert.equal(await claimWorkerIdentity("task-a", { ...own, platform: "darwin" }), null);
});

test("a worker in another process namespace is not looked up by its number", () => {
  const recorded = { bootId: "boot-1", startTicks: "8812345", pidNamespace: "pid:[4026532281]" };
  // Read from the worker's own namespace, the number names the worker or a later process.
  const here = (processes) => linuxProc(processes, "boot-1", "pid:[4026532281]");
  assert.equal(isWorkerInAnotherNamespace(recorded, here({})), false);
  assert.equal(matchesProcessIdentity(recorded, 4242, here({ 4242: { startTicks: "8812345" } })), true);
  assert.equal(matchesProcessIdentity(recorded, 4242, here({ 4242: { startTicks: "9900000" } })), false);

  // Read from another one (the host's, that of another command Claude Code ran), the number is a
  // different process's or nobody's: whatever is found under it is not that worker's.
  const elsewhere = (processes) => linuxProc(processes, "boot-1", "pid:[4026531836]");
  assert.equal(isWorkerInAnotherNamespace(recorded, elsewhere({})), true);
  assert.equal(matchesProcessIdentity(recorded, 4242, elsewhere({ 4242: { startTicks: "9900000" } })), null);
  assert.equal(matchesProcessIdentity(recorded, 4242, elsewhere({ 4242: { startTicks: "8812345" } })), null);
  assert.equal(matchesProcessIdentity(recorded, 4242, elsewhere({})), null);

  // Nothing to compare: a record without a namespace, a namespace that cannot be read, a system
  // without any. Everything is then as it is without this.
  const unreadable = linuxProc({ 4242: { startTicks: "8812345" } }, "boot-1", null);
  assert.equal(isWorkerInAnotherNamespace({ bootId: "boot-1", startTicks: "8812345" }, elsewhere({})), false);
  assert.equal(isWorkerInAnotherNamespace(recorded, unreadable), false);
  assert.equal(matchesProcessIdentity(recorded, 4242, unreadable), true);
  assert.equal(isWorkerInAnotherNamespace(recorded, { ...elsewhere({}), platform: "win32" }), false);
  assert.equal(isWorkerInAnotherNamespace(null, elsewhere({})), false);
  assert.equal(readPidNamespace(elsewhere({})), "pid:[4026531836]");
  assert.equal(readPidNamespace(unreadable), null);
  assert.equal(readPidNamespace({ ...elsewhere({}), platform: "darwin" }), null);

  // So its job goes by the clock alone. The number is not asked about: a process that has it
  // here is not the worker, and nobody having it here does not mean that the worker is gone.
  const job = { pid: 4242, startedAt: "2026-12-09T11:30:00.000Z", worker: recorded };
  const notAsked = () => assert.fail("a worker in another namespace was looked up by its number");
  const clock = { now: Date.parse("2026-12-09T12:00:00.000Z"), uptimeSeconds: 3600 };
  const fromElsewhere = {
    ...clock,
    isAlive: notAsked,
    matches: notAsked,
    isElsewhere: (identity) => isWorkerInAnotherNamespace(identity, elsewhere({}))
  };
  assert.equal(isJobWorkerAlive(job, fromElsewhere), true);
  // From before the system last started, it is gone wherever it ran.
  assert.equal(isJobWorkerAlive({ ...job, startedAt: "2026-12-09T09:00:00.000Z" }, fromElsewhere), false);
  assert.equal(isJobWorkerAlive({ ...job, pid: null }, fromElsewhere), false);
  // Read in the worker's own namespace, the number decides as ever.
  const fromHere = { ...clock, isElsewhere: (identity) => isWorkerInAnotherNamespace(identity, here({})) };
  assert.equal(isJobWorkerAlive(job, { ...fromHere, isAlive: () => false, matches: notAsked }), false);
  assert.equal(isJobWorkerAlive(job, { ...fromHere, isAlive: () => true, matches: () => true }), true);
  assert.equal(isJobWorkerAlive(job, { ...fromHere, isAlive: () => true, matches: () => false }), false);
});

test("stopping a job's worker signals that worker and no other process", () => {
  const job = { pid: 4242, startedAt: "2026-12-09T11:30:00.000Z", worker: { pipe: "codex-companion-worker-4242-task-a" } };
  const signalled = [];
  const terminate = (pid, options) => {
    signalled.push([pid, options]);
    return { attempted: true, delivered: true, method: "test" };
  };
  const notSignalled = { attempted: false, delivered: false, method: null };

  // The worker runs: it is stopped, with what it started or without.
  const runs = { isElsewhere: () => false, isWorkerAlive: () => true, terminate };
  assert.deepEqual(terminateJobWorker(job, { ...runs, tree: false }), { attempted: true, delivered: true, method: "test" });
  assert.deepEqual(terminateJobWorker(job, runs), { attempted: true, delivered: true, method: "test" });
  assert.deepEqual(signalled, [
    [4242, { tree: false }],
    [4242, { tree: true }]
  ]);

  // The worker ended while the command was busy elsewhere (a cancel waits for Codex to interrupt
  // the turn first), and another process has its number: that process is left alone.
  assert.deepEqual(terminateJobWorker(job, { ...runs, isWorkerAlive: () => false }), notSignalled);
  // A worker in another process namespace: its number is another process's here, in use or not.
  // The answer says so: the caller has then stopped nothing, and cannot tell what still runs.
  assert.deepEqual(terminateJobWorker(job, { ...runs, isElsewhere: () => true }), { ...notSignalled, elsewhere: true });
  assert.deepEqual(terminateJobWorker(null, { terminate }), notSignalled);
  assert.equal(signalled.length, 2);

  // What it asks by default is what the job's record says of its worker.
  const asked = [];
  const recordedElsewhere = { bootId: "boot-1", startTicks: "8812345", pidNamespace: "pid:[4026532281]" };
  terminateJobWorker(
    { ...job, worker: recordedElsewhere },
    {
      isElsewhere: (identity) => {
        asked.push(identity);
        return isWorkerInAnotherNamespace(identity, linuxProc({}));
      },
      isWorkerAlive: () => assert.fail("a worker in another namespace was looked up by its number"),
      terminate
    }
  );
  assert.deepEqual(asked, [recordedElsewhere]);
  assert.equal(signalled.length, 2);
});

test("the holder of a lock in another process namespace is not taken for gone because its number is free here", () => {
  const host = linuxProc({}, "boot-1", "pid:[4026531836]");
  const sandbox = linuxProc({}, "boot-1", "pid:[4026532281]");
  const unreadable = linuxProc({}, "boot-1", null);
  // What a holder writes after its process id: the namespace the id is a number of.
  assert.equal(pidNamespaceSuffix(host), ":pid:[4026531836]");
  assert.equal(pidNamespaceSuffix(unreadable), "");
  assert.equal(pidNamespaceSuffix({ ...host, platform: "win32" }), "");

  const free = { isAlive: () => false };
  const taken = { isAlive: () => true };
  // In this process's own namespace a free number means that the holder is gone.
  assert.equal(isLockHolderGone(4242, "pid:[4026531836]", { ...host, ...free }), true);
  assert.equal(isLockHolderGone(4242, "pid:[4026531836]", { ...host, ...taken }), false);
  // A holder on the host, looked at from a command that Claude Code runs in a namespace of its
  // own, and the other way round: the number is free there while the holder still writes.
  assert.equal(isLockHolderGone(4242, "pid:[4026531836]", { ...sandbox, ...free }), false);
  assert.equal(isLockHolderGone(4242, "pid:[4026532281]", { ...host, ...free }), false);
  // Nothing to compare: a lock without a namespace, a namespace that cannot be read, a system
  // without any. Everything is then as it is without this.
  assert.equal(isLockHolderGone(4242, null, { ...sandbox, ...free }), true);
  assert.equal(isLockHolderGone(4242, "", { ...sandbox, ...free }), true);
  assert.equal(isLockHolderGone(4242, "pid:[4026531836]", { ...unreadable, ...free }), true);
  assert.equal(isLockHolderGone(4242, "pid:[4026531836]", { ...sandbox, platform: "win32", ...free }), true);
  // This process's own number, and what is no number, name nobody that is gone.
  assert.equal(isLockHolderGone(process.pid, null, free), false);
  assert.equal(isLockHolderGone(Number.NaN, null, free), false);
});

const NOTHING_TO_TELL_BY = WORKERS_ARE_TOLD_APART ? false : "this system has nothing to tell a worker by";

test("a worker gives up what it took for a job once the job is over", { skip: NOTHING_TO_TELL_BY }, async () => {
  const identity = await claimWorkerIdentity("task-own");
  assert.ok(identity, "nothing was recorded of this process");
  assert.equal(matchesProcessIdentity(identity, process.pid), true);
  assert.equal(isJobWorkerAlive({ pid: process.pid, worker: identity, startedAt: "2020-01-01T00:00:00.000Z" }), true);
  // Asked again for the same job, it is the same worker.
  assert.deepEqual(await claimWorkerIdentity("task-own"), identity);

  await releaseWorkerIdentity(identity);
  // A pipe is given up. What the system itself keeps of a process stays for as long as the process.
  assert.equal(matchesProcessIdentity(identity, process.pid), process.platform !== "win32");
  await releaseWorkerIdentity(identity);
  await releaseWorkerIdentity(null);
});

test("a job's worker is told from any other process, and is nobody once it is gone", { skip: NOTHING_TO_TELL_BY }, async (t) => {
  const stand = await startStandInWorker("task-stand-in");
  t.after(() => stand.child.kill("SIGKILL"));
  assert.ok(stand.worker, "the worker recorded nothing of itself");
  // By the clock this job started long before the system did.
  const job = { pid: stand.pid, worker: stand.worker, startedAt: "2020-01-01T00:00:00.000Z" };
  assert.equal(matchesProcessIdentity(stand.worker, stand.pid), true);
  assert.equal(isJobWorkerAlive(job), true);
  // Another process is not that worker, although it runs and could have started when the job did.
  assert.equal(isJobWorkerAlive({ ...job, pid: process.pid, startedAt: new Date().toISOString() }), false);

  // A list of pipes that leaves the worker's out, as one read while other pipes close can.
  const leftOut = { listPipes: () => ["mojo.1234"] };
  if (process.platform === "win32") {
    // The pipe is asked for by its name then, which opens an end of it in the worker, as often
    // as a job is looked at. The worker is still there after eight of them. No such ask was
    // ever seen to end a worker: this shows that asking leaves one running, and nothing about
    // what the worker does with an end that fails.
    for (let asked = 0; asked < 8; asked += 1) {
      assert.equal(matchesProcessIdentity(stand.worker, stand.pid, leftOut), true);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(stand.child.exitCode, null, "the worker was gone after it was asked for by its name");
    assert.equal(matchesProcessIdentity(stand.worker, stand.pid), true);
  }

  const gone = new Promise((resolve) => stand.child.once("exit", resolve));
  stand.child.kill("SIGKILL");
  await gone;
  assert.equal(isJobWorkerAlive(job), false);
  if (process.platform === "win32") {
    // Its pipe went with it: a process that is handed its number is not taken for it.
    assert.equal(matchesProcessIdentity(stand.worker, stand.pid), false);
    assert.equal(matchesProcessIdentity(stand.worker, stand.pid, leftOut), false);
    assert.equal(isJobWorkerAlive({ ...job, startedAt: new Date().toISOString() }, { isAlive: () => true }), false);
  }
});

const NO_PIPES = process.platform === "win32" ? false : "a worker holds a pipe only on Windows";

test("a worker too busy to answer for its pipe is still that worker", { skip: NO_PIPES }, async (t) => {
  // A worker's loop is held for as long as a command it runs takes (a git call, say), and it
  // answers nobody who opens an end of its pipe meanwhile.
  const stand = await startStandInWorker("task-busy", { busy: true });
  t.after(() => stand.child.kill("SIGKILL"));
  assert.ok(stand.worker?.pipe, "the worker recorded nothing of itself");
  // It holds its loop as soon as it has said who it is.
  await new Promise((resolve) => setTimeout(resolve, 150));

  // The list leaves its pipe out, so the pipe is asked for by its name. The ends of it that
  // were waiting are taken by the first asks, and every later one is refused as busy, which
  // says that the pipe is there.
  const leftOut = { listPipes: () => ["mojo.1234"] };
  for (let asked = 1; asked <= 12; asked += 1) {
    assert.equal(matchesProcessIdentity(stand.worker, stand.pid, leftOut), true, `ask ${asked}`);
  }
  // Busy is what the last of them were told, like anyone who opens the pipe now.
  const pipePath = ["", "", ".", "pipe", stand.worker.pipe].join(path.win32.sep);
  assert.throws(() => fs.closeSync(fs.openSync(pipePath, "r")), { code: "EBUSY" });
  const job = { pid: stand.pid, worker: stand.worker, startedAt: new Date().toISOString() };
  assert.equal(isJobWorkerAlive(job, { matches: (identity, pid) => matchesProcessIdentity(identity, pid, leftOut) }), true);
});
