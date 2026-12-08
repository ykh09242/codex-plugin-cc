import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";

import { spawnInvocation, terminateProcessTree } from "../plugins/codex/scripts/lib/process.mjs";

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
