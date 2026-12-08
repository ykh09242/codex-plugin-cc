import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp(sessionId = "sess-resume-job") {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: sessionId };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

function startTask(repo, env, prompt) {
  const result = run("node", [SCRIPT, "task", "--json", prompt], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  return { threadId: JSON.parse(result.stdout).threadId, jobId: job.id };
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

test("--resume <job-id> continues that job's thread instead of the latest one", () => {
  const { repo, env, readFakeState } = setUp();
  const first = startTask(repo, env, "fix the parser");
  const second = startTask(repo, env, "update the docs");
  assert.notEqual(first.threadId, second.threadId);

  const resumed = run("node", [SCRIPT, "task", "--resume", first.jobId, "--json", "also", "add", "a", "test"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFakeState().lastThreadResume.threadId, first.threadId);
  assert.equal(readFakeState().lastTurnStart.prompt, "also add a test");
  assert.equal(JSON.parse(resumed.stdout).threadId, first.threadId);

  // A unique prefix works, and so does --resume-last with an id; the status shows which job it continues.
  const prefix = first.jobId.slice(0, -2);
  const byPrefix = run("node", [SCRIPT, "task", "--resume-last", prefix, "one more thing"], { cwd: repo, env });
  assert.equal(byPrefix.status, 0, byPrefix.stderr);
  assert.equal(readFakeState().lastThreadResume.threadId, first.threadId);
  const latest = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  assert.deepEqual(latest.resumedFrom, { jobId: first.jobId, threadId: first.threadId });
  assert.match(run("node", [SCRIPT, "status", latest.id], { cwd: repo, env }).stdout, new RegExp(`Continues: ${first.jobId}`));
});

test("--fork <job-id> copies that job's thread", () => {
  const { repo, env, readFakeState } = setUp();
  const first = startTask(repo, env, "fix the parser");
  startTask(repo, env, "update the docs");

  const forked = run("node", [SCRIPT, "task", "--fork", first.jobId, "--json", "try another approach"], { cwd: repo, env });
  assert.equal(forked.status, 0, forked.stderr);
  assert.equal(readFakeState().lastThreadFork.sourceThreadId, first.threadId);
  assert.equal(readFakeState().lastTurnStart.prompt, "try another approach");
  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  assert.deepEqual(job.forkedFrom, { jobId: first.jobId, threadId: first.threadId });
});

test("a job from another session of the repository can be named", () => {
  const { repo, env, readFakeState } = setUp("sess-a");
  const other = startTask(repo, env, "fix the parser");
  const mine = { ...env, CODEX_COMPANION_SESSION_ID: "sess-b" };
  const resumed = run("node", [SCRIPT, "task", "--resume", other.jobId, "keep going"], { cwd: repo, env: mine });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFakeState().lastThreadResume.threadId, other.threadId);
});

test("a background run checks the job id before it starts", async () => {
  const { repo, env, readFakeState } = setUp();
  const first = startTask(repo, env, "fix the parser");
  const unknown = run("node", [SCRIPT, "task", "--background", "--resume", "task-nope-123", "go on"], { cwd: repo, env });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /No rescue job found for "task-nope-123" in this repository\. Run \/codex:status to list them\./);

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "--resume", first.jobId, "go on"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job.status === "completed");
  assert.equal(readFakeState().lastThreadResume.threadId, first.threadId);
});

test("--resume <job-id> refuses a job that is still running", async () => {
  const { repo } = setUp();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-long-task");
  const slowEnv = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-resume-running" };
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env: slowEnv });
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => {
    const job = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env: slowEnv }).stdout).job;
    return job.status === "running" && job.threadId;
  });
  const busy = run("node", [SCRIPT, "task", "--resume", jobId, "more"], { cwd: repo, env: slowEnv });
  assert.notEqual(busy.status, 0);
  assert.match(busy.stderr, new RegExp(`Job ${jobId} is still running\\. Steer it with /codex:steer, or wait for it to finish before you resume it\\.`));
  assert.equal(run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env: slowEnv }).status, 0);
});
