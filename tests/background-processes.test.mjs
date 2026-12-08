import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, workspaceRootOf } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp(behavior) {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-background" };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

async function waitFor(predicate, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for condition.");
}

test("a rescue run stops the background processes Codex left running", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--write", "--json", "start the dev server and check the page"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  // Codex runs in the repository's root as git reports it (forward slashes on Windows too).
  const root = workspaceRootOf(repo);
  assert.deepEqual(payload.backgroundProcesses, {
    stopped: [{ command: "npm run dev", processId: "4242", cwd: root }],
    running: []
  });
  assert.deepEqual(readFakeState().backgroundCleaned, [payload.threadId]);

  const rendered = run("node", [SCRIPT, "task", "--write", "start the dev server again"], { cwd: repo, env });
  assert.match(rendered.stdout, /\nStopped the background processes Codex left running:\n- npm run dev \(process 4242\)\n/);
});

test("--keep-processes leaves them running and lists them", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--write", "--keep-processes", "start the dev server"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /\nStill running in the background \(they stop when this Claude Code session ends, or with \/codex:cancel while a job runs on the thread\):\n- npm run dev \(process 4242\)\n/
  );
  assert.equal(readFakeState().backgroundCleaned, undefined);
});

test("a run that leaves nothing running adds no footer and stops nothing", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--write", "fix the typo"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /background/);
  assert.equal(readFakeState().backgroundCleaned, undefined);
});

test("cancel stops the background processes of the job it interrupts", async () => {
  const { repo, env, readFakeState } = setUp("interruptible-long-task");
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--json", "start the dev server and keep working"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const job = await waitFor(() => {
    const current = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
    return current.status === "running" && current.turnId ? current : null;
  });

  const cancelled = run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /- Stopped the commands it started in the background\./);
  assert.ok(readFakeState().backgroundCleaned.includes(job.threadId));
});

test("cancel stops the job's background processes while the run is still settling its turn", async () => {
  const { repo, env, readFakeState } = setUp("interruptible-long-task");
  const slowEnv = { ...env, FAKE_CODEX_SLOW_SETTLE: "1" };
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--json", "start the dev server and keep working"], {
    cwd: repo,
    env: slowEnv
  });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const job = await waitFor(() => {
    const current = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env: slowEnv }).stdout).job;
    return current.status === "running" && current.turnId ? current : null;
  });

  // The interrupted turn ends first, and the run's own question about its background commands
  // holds the shared runtime when the cancel asks it to stop them: that request was refused.
  const cancelled = run("node", [SCRIPT, "cancel", jobId, "--json"], { cwd: repo, env: slowEnv });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  const payload = JSON.parse(cancelled.stdout);
  assert.equal(payload.turnInterrupted, true);
  assert.equal(payload.backgroundStopped, true);
  assert.ok(readFakeState().backgroundCleaned.includes(job.threadId));
});

test("a shared runtime that takes a few seconds to start is still the one the run uses", () => {
  const { repo, env } = setUp();
  // Busy machines (Windows CI runners) can take seconds to start the broker's Node process; a run
  // that stopped waiting after 2 seconds fell back to a one-off app-server.
  const slowStart = path.join(makeTempDir(), "slow-broker.cjs");
  fs.writeFileSync(
    slowStart,
    'if (process.argv.some((arg) => arg.endsWith("app-server-broker.mjs"))) {\n  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);\n}\n'
  );
  const result = run("node", [SCRIPT, "task", "--write", "--json", "start the dev server and check the page"], {
    cwd: repo,
    // NODE_OPTIONS reads backslashes as escapes, so the Windows path goes in with forward slashes.
    env: { ...env, NODE_OPTIONS: `--require "${slowStart.split(path.sep).join("/")}"` }
  });
  assert.equal(result.status, 0, result.stderr);
  // Only the shared runtime keeps background processes for the run to stop.
  assert.equal(JSON.parse(result.stdout).backgroundProcesses?.stopped.length, 1, result.stdout);
});
