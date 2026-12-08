import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import {
  PLUGIN_ROOT,
  SCRIPT,
  SESSION_HOOK,
  initTaskRepo,
  readFakeState,
  resolveStateDirFor,
  waitFor
} from "./runtime-helpers.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { sendBrokerShutdown, waitForBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { isProcessAlive } from "../plugins/codex/scripts/lib/process.mjs";

const BROKER_LIFECYCLE = path.join(PLUGIN_ROOT, "scripts", "lib", "broker-lifecycle.mjs");

function runAsync(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

// Windows hands a freed pid to the next process within seconds, so there a live pid can be
// another process's; elsewhere the pid has to go (a container's init can take a moment to reap it).
async function waitForPidGone(pid) {
  if (process.platform !== "win32") {
    await waitFor(() => !isProcessAlive(pid), { timeoutMs: 10000 });
  }
}

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

async function launchRunningJob(repo, env) {
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  return waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" && job.turnId ? job : null;
    },
    { timeoutMs: 20000 }
  );
}

function endSession(repo, env, sessionId) {
  const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo, session_id: sessionId })
  });
  assert.equal(ended.status, 0, ended.stderr);
}

test("commands that start together share one runtime instead of each starting their own", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  // A temp folder of their own, to count the runtimes they start.
  const tmp = makeTempDir();
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir(), TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  const script = [
    `import { ensureBrokerSession } from ${JSON.stringify(pathToFileURL(BROKER_LIFECYCLE).href)};`,
    "const session = await ensureBrokerSession(process.cwd());",
    "process.stdout.write(JSON.stringify(session));"
  ].join("\n");

  const runs = await Promise.all(
    Array.from({ length: 4 }, () => runAsync(process.execPath, ["--input-type=module", "-e", script], { cwd: repo, env }))
  );

  for (const result of runs) {
    assert.equal(result.status, 0, result.stderr);
  }
  const endpoints = new Set(runs.map((result) => JSON.parse(result.stdout).endpoint));
  assert.equal(endpoints.size, 1, `each command started its own runtime: ${[...endpoints].join(", ")}`);
  assert.deepEqual(
    fs.readdirSync(tmp).filter((name) => name.startsWith("cxc-")),
    [path.basename(path.dirname(JSON.parse(runs[0].stdout).pidFile))]
  );
  assert.equal(fs.existsSync(path.join(resolveStateDirFor(repo, env), "broker.lock")), false);
});

test("a session that ends keeps the shared runtime while another session's job runs in it", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-long-task");
  const base = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };
  const envA = { ...base, CODEX_COMPANION_SESSION_ID: "sess-a" };
  const brokerFile = path.join(resolveStateDirFor(repo, base), "broker.json");

  const job = await launchRunningJob(repo, envA);
  const broker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));

  // Another Claude session in the same repository ends; it used to stop the runtime under A's job.
  endSession(repo, base, "sess-b");
  assert.ok(fs.existsSync(brokerFile));
  assert.ok(await waitForBrokerEndpoint(broker.endpoint, 1000));
  assert.equal(readJob(repo, envA, job.id).status, "running");

  // The job is still reachable there.
  const cancelled = run("node", [SCRIPT, "cancel", job.id, "--json"], { cwd: repo, env: envA });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).turnInterrupted, true);

  // The last session to end stops it.
  endSession(repo, base, "sess-a");
  assert.equal(fs.existsSync(brokerFile), false);
  await waitFor(async () => !(await waitForBrokerEndpoint(broker.endpoint, 150)), { timeoutMs: 10000 });
  await waitForPidGone(broker.pid);
});

test("a session that ends while the runtime stays up still stops its own job's turn there", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-long-task");
  const base = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };
  const envA = { ...base, CODEX_COMPANION_SESSION_ID: "sess-a" };
  const envB = { ...base, CODEX_COMPANION_SESSION_ID: "sess-b" };

  // B's job streams in the shared runtime; A's, started while it is busy, runs on its own.
  const jobB = await launchRunningJob(repo, envB);
  const jobA = await launchRunningJob(repo, envA);

  endSession(repo, base, "sess-b");

  // B's worker is gone, and Codex no longer works on its turn for a session that ended.
  assert.deepEqual(readFakeState(binDir).lastInterrupt, { threadId: jobB.threadId, turnId: jobB.turnId });
  await waitForPidGone(jobB.pid);
  assert.equal(readJob(repo, envA, jobA.id).status, "running");

  const cancelled = run("node", [SCRIPT, "cancel", jobA.id, "--json"], { cwd: repo, env: envA });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  endSession(repo, base, "sess-a");
});

test("a session's end does not wait on a runtime that takes the connection but never answers", async () => {
  const endpoint = createBrokerEndpoint(makeTempDir());
  const server = net.createServer(() => {});
  await new Promise((resolve) => server.listen(parseBrokerEndpoint(endpoint).path, resolve));
  try {
    const started = Date.now();
    const outcome = await Promise.race([
      sendBrokerShutdown(endpoint, { timeoutMs: 300 }).then(() => "returned"),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 5000))
    ]);
    assert.equal(outcome, "returned");
    assert.ok(Date.now() - started < 3000);
  } finally {
    server.close();
  }
});
