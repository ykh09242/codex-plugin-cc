import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, initTaskRepo, latestJobId, resolveStateDirFor, waitFor } from "./runtime-helpers.mjs";
import { waitForBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { isProcessAlive } from "../plugins/codex/scripts/lib/process.mjs";

// A broker endpoint nothing listens on: the run falls back to an app-server of its own.
const NO_BROKER = process.platform === "win32" ? "pipe:\\\\.\\pipe\\codex-plugin-test-no-broker" : "unix:/nonexistent/codex-plugin-test.sock";

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

test("a run fails with Codex's reason when its own app-server exits mid-turn", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir(), CODEX_COMPANION_APP_SERVER_ENDPOINT: NO_BROKER };

  const result = run("node", [SCRIPT, "task", "crash the app server"], { cwd: repo, env, timeoutMs: 30000 });

  // It used to wait for a turn/completed that never came, and exit 0 without a word once the
  // app-server's pipes closed.
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /codex app-server exited unexpectedly \(exit 3\)/);
  assert.match(result.stderr, /fatal: the model stream panicked/);
  const job = readJob(repo, env, latestJobId(repo, env));
  assert.equal(job.status, "failed");
  assert.match(job.errorMessage, /exited unexpectedly \(exit 3\)/);
});

test("a foreground JSON task identifies the registered job even if the connection dies", () => {
  const repo = initTaskRepo();
  const bin = makeTempDir();
  installFakeCodex(bin);
  const env = { ...buildEnv(bin), CLAUDE_PLUGIN_DATA: makeTempDir() };
  const crash = run("node", [SCRIPT, "task", "--json", "crash the app server"], { cwd: repo, env });
  assert.equal(crash.status, 1);
  assert.match(crash.stderr, /exited unexpectedly/);
  const payload = JSON.parse(crash.stdout);
  assert.equal(payload.status, 1);
  assert.match(payload.jobId, /^task-/);
  const job = readJob(repo, env, payload.jobId);
  assert.equal(job.status, "failed");
  assert.equal(payload.threadId, job.threadId ?? null);
  assert.equal(payload.turnId, job.turnId ?? null);
  assert.match(payload.errorMessage, /exited unexpectedly/);
});

test("a run in the shared runtime fails when its Codex exits mid-turn, and the next run gets a new runtime", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };

  const crashed = run("node", [SCRIPT, "task", "crash the app server"], { cwd: repo, env, timeoutMs: 30000 });

  // The broker kept listening without its Codex, so the run waited forever.
  assert.notEqual(crashed.status, 0);
  assert.match(crashed.stderr, /The shared Codex runtime stopped: codex app-server exited unexpectedly \(exit 3\)/);
  assert.match(crashed.stderr, /fatal: the model stream panicked/);
  const brokerFile = path.join(resolveStateDirFor(repo, env), "broker.json");
  const firstBroker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));

  const next = run("node", [SCRIPT, "task", "--json", "fix the bug"], { cwd: repo, env, timeoutMs: 30000 });
  assert.equal(next.status, 0, next.stderr);
  const secondBroker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));
  assert.notEqual(secondBroker.endpoint, firstBroker.endpoint);
  // The broker without its Codex stopped instead of serving errors. A named pipe stays open until
  // its broker closes it; a unix socket file is removed by the next run, so there the broker's
  // pid has to go too (a container's init can take a moment to reap it). Windows hands a freed
  // pid to the next process within seconds, so the pid says nothing there.
  await waitFor(async () => !(await waitForBrokerEndpoint(firstBroker.endpoint, 150)), { timeoutMs: 10000 });
  if (process.platform !== "win32") {
    await waitFor(() => !isProcessAlive(firstBroker.pid), { timeoutMs: 10000 });
  }
});

test("a background job whose Codex exits mid-turn is recorded as failed with the reason", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir(), CODEX_COMPANION_SESSION_ID: "sess-lost" };

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "crash the app server"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);

  const job = await waitFor(() => {
    const current = readJob(repo, env, jobId);
    return current.status === "failed" ? current : null;
  }, { timeoutMs: 30000 });
  // Not the generic "process exited before the job recorded a result" of a worker that vanished.
  assert.match(job.errorMessage, /The shared Codex runtime stopped: codex app-server exited unexpectedly/);
});
