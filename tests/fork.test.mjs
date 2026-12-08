import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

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
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-fork" };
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

test("--fork copies the latest rescue thread into a new one and leaves the original alone", () => {
  const { repo, env, readFakeState } = setUp();

  const first = run("node", [SCRIPT, "task", "--json", "--model", "gpt-6.2-astra", "find the bug"], { cwd: repo, env });
  assert.equal(first.status, 0, first.stderr);
  const original = JSON.parse(first.stdout);
  const originalJob = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout).job;

  const forked = run("node", [SCRIPT, "task", "--fork", "--json", "try a different fix"], { cwd: repo, env });
  assert.equal(forked.status, 0, forked.stderr);
  const forkPayload = JSON.parse(forked.stdout);
  const fork = readFakeState().lastThreadFork;
  assert.equal(fork.sourceThreadId, original.threadId);
  assert.equal(fork.threadId, forkPayload.threadId);
  assert.notEqual(forkPayload.threadId, original.threadId);
  // The copy keeps the original run's model, stays on disk and skips the history in the reply.
  assert.equal(fork.model, "gpt-6.2-astra");
  assert.equal(fork.ephemeral, false);
  assert.equal(fork.excludeTurns, true);
  assert.equal(readFakeState().lastTurnStart.threadId, forkPayload.threadId);

  const forkJob = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout).job;
  assert.match(fs.readFileSync(forkJob.logFile, "utf8"), new RegExp(`Forking thread ${original.threadId}\\.`));
  assert.deepEqual(forkJob.forkedFrom, { jobId: originalJob.id, threadId: original.threadId });
  assert.match(run("node", [SCRIPT, "status", forkJob.id], { cwd: repo, env }).stdout, new RegExp(`\\n {2}Forked from: ${originalJob.id}\\n`));

  // --resume then continues the copy, the latest rescue thread.
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--json", "keep going"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFakeState().lastThreadResume.threadId, forkPayload.threadId);
});

test("--fork can copy a rescue job that is still running", async () => {
  const { repo, env, readFakeState } = setUp("interruptible-long-task");

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const jobId = JSON.parse(launched.stdout).jobId;
  const running = await waitFor(() => {
    const job = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
    return job.status === "running" && job.threadId ? job : null;
  });

  const forked = run("node", [SCRIPT, "task", "--fork", "--background", "--json", "take another route"], { cwd: repo, env });
  assert.equal(forked.status, 0, forked.stderr);
  const forkJobId = JSON.parse(forked.stdout).jobId;
  await waitFor(() => readFakeState().lastThreadFork?.sourceThreadId === running.threadId);

  for (const id of [forkJobId, jobId]) {
    run("node", [SCRIPT, "cancel", id], { cwd: repo, env });
  }
});

test("--fork needs a prompt, a thread to copy, and no other routing flag", () => {
  const { repo, env } = setUp();

  const nothing = run("node", [SCRIPT, "task", "--fork", "try it"], { cwd: repo, env });
  assert.notEqual(nothing.status, 0);
  assert.match(nothing.stderr, /No previous Codex task thread was found for this repository to fork\./);

  const both = run("node", [SCRIPT, "task", "--fork", "--resume", "try it"], { cwd: repo, env });
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /Choose one of --fork, --resume\/--resume-last and --fresh\./);

  const noPrompt = run("node", [SCRIPT, "task", "--fork"], { cwd: repo, env });
  assert.notEqual(noPrompt.status, 0);
  assert.match(noPrompt.stderr, /--fork needs a prompt/);
});
