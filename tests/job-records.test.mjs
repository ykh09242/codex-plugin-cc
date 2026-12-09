import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, STOP_HOOK, initCommittedRepo, readFakeState } from "./runtime-helpers.mjs";
import { runCommand } from "../plugins/codex/scripts/lib/process.mjs";
import { loadState, resolveJobFile, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";
import { createProgressReporter } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

test("a stop-gate review is not the rescue thread that --resume continues or the resume prompt offers", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir(), CODEX_COMPANION_SESSION_ID: "sess-gate-resume" };

  assert.equal(run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env }).status, 0);
  const task = run("node", [SCRIPT, "task", "--write", "--json", "fix the issue"], { cwd: repo, env });
  assert.equal(task.status, 0, task.stderr);
  const taskThreadId = JSON.parse(task.stdout).threadId;

  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");
  const gate = run("node", [STOP_HOOK], {
    cwd: repo,
    env,
    input: JSON.stringify({ cwd: repo, session_id: "sess-gate-resume", last_assistant_message: "I fixed it." })
  });
  assert.equal(gate.status, 0, gate.stderr);
  // The gate's review ran on a thread of its own, one Codex does not keep.
  const gateThread = readFakeState(binDir).threads.find((thread) => thread.id === readFakeState(binDir).lastTurnStart.threadId);
  assert.notEqual(gateThread.id, taskThreadId);
  assert.equal(gateThread.ephemeral, true);

  const candidate = JSON.parse(run("node", [SCRIPT, "task-resume-candidate", "--json"], { cwd: repo, env }).stdout);
  assert.equal(candidate.candidate.threadId, taskThreadId);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--json", "keep going"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFakeState(binDir).lastTurnStart.threadId, taskThreadId);

  // /codex:ask without a job id asks the rescue job, not the gate's review.
  const asked = run("node", [SCRIPT, "ask", "--json", "what changed?"], { cwd: repo, env });
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(JSON.parse(asked.stdout).threadId, taskThreadId);
});

test("keeping the job list short never drops a job that is still running", () => {
  const workspace = makeTempDir();
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir();
  try {
    // A long run, older than the 50 jobs that finished since it started.
    upsertJob(workspace, { id: "task-long", status: "running", pid: process.pid, updatedAt: "2026-01-01T00:00:00.000Z" });
    writeJobFile(workspace, "task-long", { id: "task-long", status: "running" });
    for (let index = 0; index < 51; index += 1) {
      upsertJob(workspace, { id: `review-${index}`, status: "completed" });
    }

    const jobs = loadState(workspace).jobs;
    assert.ok(jobs.some((job) => job.id === "task-long"));
    assert.equal(jobs.filter((job) => job.status === "completed").length, 50);
    assert.ok(fs.existsSync(resolveJobFile(workspace, "task-long")));
  } finally {
    if (previous === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previous;
    }
  }
});

test("a progress update that cannot be recorded does not stop the run", () => {
  const logFile = path.join(makeTempDir(), "job.log");
  const report = createProgressReporter({
    logFile,
    onEvent: () => {
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    }
  });

  assert.doesNotThrow(() => report({ message: "Turn started (turn_1).", phase: "starting" }));
  assert.match(fs.readFileSync(logFile, "utf8"), /Turn started \(turn_1\)\./);
});

test("a command ended by a signal does not count as a success", { skip: process.platform === "win32" }, () => {
  const result = runCommand(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"], { shell: false });
  assert.equal(result.signal, "SIGKILL");
  assert.notEqual(result.status, 0);
});
