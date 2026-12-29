import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, SESSION_HOOK, initTaskRepo, isolatedEnv, readFakeState, waitFor } from "./runtime-helpers.mjs";

function setUp(behavior) {
  const repo = initTaskRepo();
  const config = run("git", ["config", "core.autocrlf", "false"], { cwd: repo });
  assert.equal(config.status, 0, config.stderr);
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...isolatedEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-before-reset" };
  return { repo, binDir, env, readme: path.join(repo, "README.md") };
}

function companion(repo, env, ...args) {
  const result = run(process.execPath, [SCRIPT, ...args, "--json"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function endSession(repo, env) {
  const result = run(process.execPath, [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo, session_id: env.CODEX_COMPANION_SESSION_ID })
  });
  assert.equal(result.status, 0, result.stderr);
}

test("a stopped writing worker leaves partial edits available for inspection without starting another run", async () => {
  const { repo, env, binDir, readme } = setUp("queue-task");
  env.FAKE_CODEX_TURN_RELEASE = path.join(binDir, "release-turn");
  const child = spawn(process.execPath, [SCRIPT, "task", "--write", "update the readme and add a test"], {
    cwd: repo,
    env,
    stdio: "ignore",
    windowsHide: true
  });
  const exited = once(child, "exit");

  try {
    const running = await waitFor(() => {
      const job = companion(repo, env, "status").running[0];
      return job?.turnId && job;
    }, { timeoutMs: 20000 });
    assert.equal(running.pid, child.pid);

    // Stand in for the first write a Codex shell command made before the held turn finished.
    const write = run(process.execPath, ["-e", 'require("node:fs").appendFileSync(process.argv[1], "partial edit\\n")', readme], { cwd: repo, env });
    assert.equal(write.status, 0, write.stderr);
    assert.equal(child.kill("SIGKILL"), true);
    const [exitCode] = await exited;
    assert.notEqual(exitCode, 0);

    const lost = companion(repo, env, "result", running.id);
    assert.equal(lost.job.status, "failed");
    assert.match(lost.job.errorMessage, /exited before the job recorded a result/);
    assert.ok(!lost.storedJob?.result);

    const patch = run("git", ["diff", "--", "README.md"], { cwd: repo });
    assert.equal(patch.status, 0, patch.stderr);
    assert.match(patch.stdout, /^\+partial edit$/m);
    assert.equal(fs.readFileSync(readme, "utf8"), "hello\npartial edit\n");
    assert.equal(readFakeState(binDir).turnStartCount, 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    endSession(repo, env);
  }
});

test("a new session reads an undelivered result by ID before explicitly continuing the old job", async () => {
  const { repo, env, binDir, readme } = setUp("mixed-edits");
  const nextEnv = { ...env, CODEX_COMPANION_SESSION_ID: "sess-after-reset" };
  // A background launch delivers the job ID. The session ends without collecting the answer.
  const { jobId } = companion(repo, env, "task", "--background", "--write", "format the readme");
  const done = await waitFor(() => {
    const { job } = companion(repo, env, "status", jobId);
    return job.status === "completed" && job;
  }, { timeoutMs: 20000 });
  endSession(repo, env);

  try {
    const beforeRead = readFakeState(binDir);
    const original = companion(repo, nextEnv, "result", jobId);
    assert.equal(original.job.id, jobId);
    assert.equal(original.job.sessionId, env.CODEX_COMPANION_SESSION_ID);
    assert.equal(original.storedJob.status, "completed");
    assert.equal(original.storedJob.threadId, done.threadId);
    assert.match(original.storedJob.result.rawOutput, /Handled the requested task/);
    const originalUndo = original.storedJob.result.undoFile;
    assert.ok(originalUndo);
    const originalManifest = fs.readFileSync(originalUndo, "utf8");
    assert.equal(fs.readFileSync(readme, "utf8"), "hello\nformatted\n");
    const originalPreview = companion(repo, nextEnv, "undo", jobId, "--dry-run");
    assert.deepEqual(originalPreview.wouldRestore, [{ path: "README.md", change: "modified" }]);
    const afterRead = readFakeState(binDir);
    assert.equal(beforeRead.turnStartCount, 1);
    assert.equal(afterRead.turnStartCount, beforeRead.turnStartCount);
    assert.equal(afterRead.appServerStarts, beforeRead.appServerStarts);

    const rework = companion(repo, nextEnv, "task", "--write", "--resume", jobId, "format the readme again");
    const followup = companion(repo, nextEnv, "status").latestFinished;
    assert.notEqual(followup.id, jobId);
    assert.equal(followup.sessionId, nextEnv.CODEX_COMPANION_SESSION_ID);
    assert.deepEqual(followup.resumedFrom, { jobId, threadId: done.threadId });
    assert.equal(rework.threadId, done.threadId);
    assert.notEqual(rework.undoFile, originalUndo);
    assert.deepEqual(companion(repo, nextEnv, "undo", followup.id, "--dry-run").wouldRestore, [
      { path: "README.md", change: "modified" }
    ]);
    assert.deepEqual(companion(repo, nextEnv, "undo", jobId, "--dry-run").changedSince, ["README.md"]);
    assert.equal(companion(repo, nextEnv, "result", jobId).storedJob.result.undoFile, originalUndo);
    assert.equal(fs.readFileSync(originalUndo, "utf8"), originalManifest);
    for (const [manifest, before] of [[originalUndo, "hello\n"], [rework.undoFile, "hello\nformatted\n"]]) {
      assert.equal(fs.readFileSync(path.join(path.dirname(manifest), "files", "README.md"), "utf8"), before);
    }
    assert.equal(fs.readFileSync(readme, "utf8"), "hello\nformatted\nformatted\n");
    assert.equal(readFakeState(binDir).turnStartCount, 2);
  } finally {
    endSession(repo, nextEnv);
  }
});
