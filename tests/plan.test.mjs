import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { summarizePlan } from "../plugins/codex/scripts/lib/render.mjs";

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
  const result = run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).job;
}

test("summarizePlan says how far the plan got and what runs now", () => {
  assert.equal(summarizePlan(null), null);
  assert.equal(summarizePlan([]), null);
  assert.equal(
    summarizePlan([
      { step: "Read", status: "completed" },
      { step: "Fix", status: "inProgress" },
      { step: "Test", status: "pending" }
    ]),
    "1 of 3 steps done, now: Fix"
  );
  assert.equal(summarizePlan([{ step: "Read", status: "pending" }]), "0 of 1 steps done, next: Read");
  assert.equal(summarizePlan([{ step: "Read", status: "completed" }]), "all 1 steps done");
});

test("status shows a background task's plan while it runs and after it finishes", async () => {
  const repo = initRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-plan");
  // The turn stays at its second step until this file exists. Three commands look at it there, and
  // when the whole suite runs at once they take longer than any fixed time the turn could last.
  const releaseFile = path.join(binDir, "release-turn");
  const env = { ...buildEnv(binDir), FAKE_CODEX_TURN_RELEASE: releaseFile };

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "fix the parser"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const jobId = JSON.parse(launched.stdout).jobId;

  const running = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.plan ? job : null;
  });
  assert.deepEqual(running.plan, [
    { step: "Read the parser", status: "completed" },
    { step: "Fix the off-by-one", status: "inProgress" },
    { step: "Run the tests", status: "pending" }
  ]);

  const overview = run("node", [SCRIPT, "status"], { cwd: repo, env });
  assert.equal(overview.status, 0, overview.stderr);
  assert.match(overview.stdout, /plan 1\/3/);
  assert.match(overview.stdout, /Plan: 1 of 3 steps done, now: Fix the off-by-one/);
  assert.doesNotMatch(overview.stdout, /Subagent private step/);

  const single = run("node", [SCRIPT, "status", jobId], { cwd: repo, env });
  assert.equal(single.status, 0, single.stderr);
  assert.match(single.stdout, /\[x\] Read the parser\n\s+\[>\] Fix the off-by-one\n\s+\[ \] Run the tests/);

  fs.writeFileSync(releaseFile, "");
  const finished = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  });
  assert.ok(finished.plan.every((entry) => entry.status === "completed"));

  const after = run("node", [SCRIPT, "status", jobId], { cwd: repo, env });
  assert.match(after.stdout, /Plan: all 3 steps done/);
  assert.match(after.stdout, /\[x\] Run the tests/);

  const log = fs.readFileSync(finished.logFile, "utf8");
  assert.match(log, /Codex plan/);
  assert.match(log, /Fix the parser first\./);
  assert.doesNotMatch(log, /Subagent private step/);
});

test("task runs turn on Codex's plan tool unless the user's config turns it off", () => {
  const repo = initRepo();

  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));

  const task = run("node", [SCRIPT, "task", "fix the parser"], { cwd: repo, env });
  assert.equal(task.status, 0, task.stderr);
  assert.deepEqual(readFakeState().lastThreadStart.config, { "tools.update_plan.enabled": true });

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "keep going"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(readFakeState().lastThreadResume.config, { "tools.update_plan.enabled": true });

  const review = run("node", [SCRIPT, "adversarial-review"], { cwd: repo, env });
  assert.equal(review.status, 0, review.stderr);
  assert.equal(readFakeState().lastThreadStart.config, null);

  const offBinDir = makeTempDir();
  installFakeCodex(offBinDir, "plan-tool-off");
  // Another repository, so the run starts its own Codex instead of reusing the first one.
  const offTask = run("node", [SCRIPT, "task", "fix the parser"], { cwd: initRepo(), env: buildEnv(offBinDir) });
  assert.equal(offTask.status, 0, offTask.stderr);
  const offState = JSON.parse(fs.readFileSync(path.join(offBinDir, "fake-codex-state.json"), "utf8"));
  assert.equal(offState.lastThreadStart.config, null);
});
