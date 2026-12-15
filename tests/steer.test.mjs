import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function initRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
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

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

test("steer adds a message to the turn a background rescue job is running", async () => {
  const repo = initRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-long-task");
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-steer" };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));

  const noJob = run("node", [SCRIPT, "steer", "also check the docs"], { cwd: repo, env });
  assert.notEqual(noJob.status, 0);
  assert.match(noJob.stderr, /No active Codex jobs to steer for this session\./);

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const jobId = JSON.parse(launched.stdout).jobId;
  const running = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });

  // Without a job id it steers the session's only active job; the message keeps its words.
  const steered = run("node", [SCRIPT, "steer", "also", "check", "the", "docs"], { cwd: repo, env });
  assert.equal(steered.status, 0, steered.stderr);
  assert.match(steered.stdout, new RegExp(`Sent to ${jobId}: also check the docs`));
  assert.match(steered.stdout, new RegExp(`/codex:status ${jobId}`));

  const named = run("node", [SCRIPT, "steer", jobId, "skip", "the", "tests", "--json"], { cwd: repo, env });
  assert.equal(named.status, 0, named.stderr);
  assert.deepEqual(JSON.parse(named.stdout), {
    jobId,
    threadId: running.threadId,
    turnId: running.turnId,
    message: "skip the tests",
    sent: true
  });

  assert.deepEqual(readFakeState().steers, [
    { threadId: running.threadId, turnId: running.turnId, text: "also check the docs" },
    { threadId: running.threadId, turnId: running.turnId, text: "skip the tests" }
  ]);
  const log = fs.readFileSync(running.logFile, "utf8");
  assert.match(log, /Steered by user: also check the docs/);
  assert.match(log, /Steered by user: skip the tests/);

  const quoted = run("node", [SCRIPT, "steer", "--args-stdin"], {
    cwd: repo,
    env,
    input: String.raw`${jobId} --json 'check \'foo\'  under C:\Space Name'`
  });
  assert.equal(quoted.status, 0, quoted.stderr);
  const message = String.raw`check 'foo'  under C:\Space Name`;
  assert.equal(JSON.parse(quoted.stdout).message, message);
  assert.deepEqual(readFakeState().steers.at(-1), { threadId: running.threadId, turnId: running.turnId, text: message });

  // The job keeps running: steering is not a cancel.
  assert.equal(readJob(repo, env, jobId).status, "running");

  const empty = run("node", [SCRIPT, "steer", jobId], { cwd: repo, env });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /Say what Codex should do differently/);

  const cancel = run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
  assert.equal(cancel.status, 0, cancel.stderr);

  const late = run("node", [SCRIPT, "steer", jobId, "too", "late"], { cwd: repo, env });
  assert.notEqual(late.status, 0);
  assert.match(late.stderr, new RegExp(`Job ${jobId} is no longer running \\(cancelled\\)`));
});
