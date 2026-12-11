import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp(behavior, extraEnv = {}) {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-queue", ...extraEnv };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

async function waitFor(predicate, timeoutMs = 15000) {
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

test("steer --queue runs the message as the job's next turn and the job waits for it", async () => {
  // The first turn runs until this file exists, so the message is queued while that turn runs,
  // however long the commands before it take when the whole suite runs at once.
  const releaseFile = path.join(makeTempDir(), "release-turn");
  const { repo, env, readFakeState } = setUp("queue-task", { FAKE_CODEX_TURN_RELEASE: releaseFile });
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--json", "fix the parser"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const running = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });

  const queued = run("node", [SCRIPT, "steer", "--queue", "also", "update", "the", "docs"], { cwd: repo, env });
  assert.equal(queued.status, 0, queued.stderr);
  assert.match(queued.stdout, new RegExp(`Queued for ${jobId}: also update the docs`));
  assert.match(queued.stdout, /Codex starts a new turn with it when the current one ends/);
  assert.deepEqual(readFakeState().queueAdds.map((entry) => [entry.threadId, entry.text]), [[running.threadId, "also update the docs"]]);

  fs.writeFileSync(releaseFile, "");
  const finished = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  });
  assert.notEqual(finished.turnId, running.turnId);
  const result = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(result.stdout, /^Follow-up handled: also update the docs\n/);
  const log = fs.readFileSync(finished.logFile, "utf8");
  assert.match(log, /Follow-up queued by user: also update the docs/);
  assert.match(log, /A follow-up message is queued; Codex starts it when this turn ends\./);
});

test("steer --queue refuses a goal job, which starts its own turns", async () => {
  const { repo, env } = setUp("goal-slow");
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--goal", "--json", "make the tests pass"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });
  const queued = run("node", [SCRIPT, "steer", "--queue", jobId, "also lint"], { cwd: repo, env });
  assert.notEqual(queued.status, 0);
  assert.match(queued.stderr, /is working toward a goal, which starts its own turns; steer it without --queue/);
  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});
