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
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-queue-manage" };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

async function waitFor(predicate, timeoutMs = 20000) {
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

test("steer --queued lists a job's queued messages and --unqueue takes them off before Codex starts them", async () => {
  const { repo, env, readFakeState } = setUp("queue-task-slow");
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--json", "fix the parser"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const running = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });

  const empty = run("node", [SCRIPT, "steer", "--queued"], { cwd: repo, env });
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, new RegExp(`Nothing is queued for ${jobId}\\.`));

  for (const message of ["update the docs", "add a changelog entry", "run the linter"]) {
    assert.equal(run("node", [SCRIPT, "steer", "--queue", message], { cwd: repo, env }).status, 0);
  }
  const listed = run("node", [SCRIPT, "steer", jobId, "--queued"], { cwd: repo, env });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(
    listed.stdout,
    new RegExp(`Queued for ${jobId}, in the order Codex starts them as new turns:\\n1\\. update the docs\\n2\\. add a changelog entry\\n3\\. run the linter\\n\\nRemove one with /codex:steer ${jobId} --unqueue <number>, or all of them with --unqueue all\\.`)
  );

  const dropped = JSON.parse(run("node", [SCRIPT, "steer", "--unqueue", "2", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(dropped, {
    jobId,
    threadId: running.threadId,
    queued: [
      { id: "queued_1", text: "update the docs" },
      { id: "queued_3", text: "run the linter" }
    ],
    dropped: [{ id: "queued_2", text: "add a changelog entry" }]
  });

  const byId = run("node", [SCRIPT, "steer", "--unqueue", "queued_3"], { cwd: repo, env });
  assert.equal(byId.status, 0, byId.stderr);
  assert.match(byId.stdout, new RegExp(`Removed from ${jobId}'s queue: run the linter\\n\\nQueued for ${jobId}, in the order Codex starts them as new turns:\\n1\\. update the docs\\n`));

  const missing = run("node", [SCRIPT, "steer", "--unqueue", "5"], { cwd: repo, env });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, new RegExp(`Could not remove the queued messages of ${jobId}: there is no queued message 5; 1 is queued`));

  assert.deepEqual(readFakeState().queueDeletes, ["queued_2", "queued_3"]);

  // The job runs the one message left and ends after it, instead of waiting for the removed ones.
  const finished = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  }, 20000);
  const result = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(result.stdout, /^Follow-up handled: update the docs\n/);
  const log = fs.readFileSync(finished.logFile, "utf8");
  assert.match(log, /Follow-up removed by user: add a changelog entry/);
  assert.match(log, /Follow-up removed by user: run the linter/);
  assert.match(log, /A queued follow-up message was removed; Codex will not start a turn for it\./);
  assert.doesNotMatch(log, /Follow-up handled: (add a changelog entry|run the linter)/);
  const completedAt = Date.parse(finished.completedAt);
  const startedAt = Date.parse(finished.startedAt);
  // Well short of the 30 seconds it would wait for a turn that never starts.
  assert.ok(completedAt - startedAt < 20000, `${completedAt - startedAt} ms`);
});

test("steer --unqueue all empties the queue, and the queue flags stand alone", async () => {
  const { repo, env } = setUp("queue-task-slow");
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--json", "fix the parser"], { cwd: repo, env });
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });
  run("node", [SCRIPT, "steer", "--queue", "one"], { cwd: repo, env });
  run("node", [SCRIPT, "steer", "--queue", "two"], { cwd: repo, env });

  const all = run("node", [SCRIPT, "steer", "--unqueue", "all"], { cwd: repo, env });
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, new RegExp(`Removed from ${jobId}'s queue: one\\nRemoved from ${jobId}'s queue: two\\n\\nNothing else is queued for ${jobId}\\.`));

  const mixed = run("node", [SCRIPT, "steer", "--queued", "also", "this"], { cwd: repo, env });
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /--queued and --unqueue only list or remove queued messages/);

  const nothing = run("node", [SCRIPT, "steer", "--unqueue", "1"], { cwd: repo, env });
  assert.notEqual(nothing.status, 0);
  assert.match(nothing.stderr, /nothing is queued/);

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});
