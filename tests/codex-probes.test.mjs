import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run, withPath } from "./helpers.mjs";
import { SCRIPT, deadPid, initTaskRepo, resolveStateDirFor } from "./runtime-helpers.mjs";

// Only git's folder: node's own folder can hold a globally installed Codex (it does on CI), and
// the run starts with node's full path.
function pathWithoutCodex() {
  const gitNames = process.platform === "win32" ? ["git.exe", "git.cmd"] : ["git"];
  const codexNames = ["codex", "codex.cmd", "codex.exe"];
  const holds = (dir, names) => names.some((name) => fs.existsSync(path.join(dir, name)));
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return dirs.find((dir) => holds(dir, gitNames) && !holds(dir, codexNames)) ?? "";
}

function readProbes(binDir) {
  const file = path.join(binDir, "fake-codex-state.json.probes");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

test("a run checks that Codex is installed once, and not at all once the shared runtime is up", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };

  const first = run("node", [SCRIPT, "task", "--write", "fix the bug"], { cwd: repo, env });
  assert.equal(first.status, 0, first.stderr);
  // It used to check before the run and again inside it: four extra Codex starts.
  assert.deepEqual(readProbes(binDir), ["--version", "app-server --help"]);

  for (const args of [["task", "fix it again"], ["review"], ["cancel"]]) {
    run("node", [SCRIPT, ...args], { cwd: repo, env });
  }
  assert.deepEqual(readProbes(binDir), ["--version", "app-server --help"]);

  // Setup still reports the installed CLI.
  const setup = run("node", [SCRIPT, "setup", "--json"], { cwd: repo, env });
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(JSON.parse(setup.stdout).codex.detail, /codex-cli test/);
});

test("a run without Codex installed still says how to install it", () => {
  const repo = initTaskRepo();
  const env = { ...withPath(process.env, pathWithoutCodex()), CLAUDE_PLUGIN_DATA: makeTempDir() };

  const result = run(process.execPath, [SCRIPT, "task", "fix the bug"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Codex CLI is not installed/);
});

test("a runtime record left by a runtime that is gone does not stand in for the check", () => {
  const repo = initTaskRepo();
  const env = { ...withPath(process.env, pathWithoutCodex()), CLAUDE_PLUGIN_DATA: makeTempDir() };
  // A runtime that crashed, or a machine that restarted, leaves its record behind.
  const stateDir = resolveStateDirFor(repo, env);
  fs.mkdirSync(stateDir, { recursive: true });
  const sessionDir = makeTempDir();
  fs.writeFileSync(
    path.join(stateDir, "broker.json"),
    JSON.stringify({
      endpoint: process.platform === "win32" ? "pipe:\\\\.\\pipe\\codex-plugin-test-gone" : `unix:${path.join(sessionDir, "broker.sock")}`,
      pid: deadPid(),
      pidFile: path.join(sessionDir, "broker.pid"),
      logFile: path.join(sessionDir, "broker.log"),
      sessionDir
    })
  );

  const result = run(process.execPath, [SCRIPT, "task", "fix the bug"], { cwd: repo, env });
  assert.notEqual(result.status, 0);
  // Not `spawn codex ENOENT`.
  assert.match(result.stderr, /Codex CLI is not installed/);
});
