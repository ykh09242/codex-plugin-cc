// Jobs across workspaces and clearing them.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run, workspaceRootOf } from "./helpers.mjs";
import { SCRIPT, waitFor, initTaskRepo, readFakeState, resolveStateDirFor, isolatedEnv, removeRepository, latestJobId } from "./runtime-helpers.mjs";

test("status --all-workspaces lists jobs from every repository, including deleted folders", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir);
  const repoA = initTaskRepo();
  const repoB = initTaskRepo();
  const repoGone = initTaskRepo();
  for (const repo of [repoA, repoB, repoGone]) {
    assert.equal(run("node", [SCRIPT, "task", `look around ${path.basename(repo)}`], { cwd: repo, env }).status, 0);
  }
  const [rootA, rootB, rootGone] = [repoA, repoB, repoGone].map(workspaceRootOf);
  removeRepository(repoGone, env);

  const result = run("node", [SCRIPT, "status", "--all-workspaces"], { cwd: repoA, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^# Codex Jobs In All Workspaces\n/);
  assert.ok(result.stdout.includes(`- ${rootA}: 1 job\n`), result.stdout);
  assert.ok(result.stdout.includes(`- ${rootB}: 1 job\n`), result.stdout);
  assert.ok(result.stdout.includes(`- ${rootGone} (folder no longer exists): 1 job\n`), result.stdout);
  assert.ok(result.stdout.includes(`| ${path.basename(repoGone)} | task-`), result.stdout);
  assert.match(result.stdout, /\| completed \| gpt-6\.2-sol \| just now \|/);

  const json = JSON.parse(run("node", [SCRIPT, "status", "--all-workspaces", "--json"], { cwd: repoB, env }).stdout);
  assert.equal(json.workspaces.length, 3);
  assert.equal(json.totalJobs, 3);
  assert.deepEqual(new Set(json.jobs.map((job) => job.workspaceRoot)), new Set([rootA, rootB, rootGone]));
});

test("result, status and cancel accept a job id recorded in another repository", async () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-slow-task");
  const env = isolatedEnv(binDir);
  const repoA = initTaskRepo();
  const repoB = initTaskRepo();

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work in A"], { cwd: repoA, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => {
    const snapshot = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repoA, env }).stdout);
    return snapshot.job.status === "running" && snapshot.job.turnId;
  }, { timeoutMs: 10000 });

  const status = run("node", [SCRIPT, "status", jobId.slice(0, -2)], { cwd: repoB, env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, new RegExp(`${jobId} \\| running`));

  const cancelled = run("node", [SCRIPT, "cancel", jobId, "--json"], { cwd: repoB, env });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).turnInterrupted, true);
  assert.equal(JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repoA, env }).stdout).job.status, "cancelled");

  const result = run("node", [SCRIPT, "result", jobId], { cwd: repoB, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Cancelled by user\./);

  const unknown = run("node", [SCRIPT, "result", "task-nope"], { cwd: repoB, env });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /No job found for "task-nope"/);
});

test("clear removes finished jobs, keeps running ones and archives their task threads", async () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-slow-task");
  const env = isolatedEnv(binDir);
  const repo = initTaskRepo();

  const slow = JSON.parse(run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env }).stdout);
  await waitFor(() => {
    const snapshot = JSON.parse(run("node", [SCRIPT, "status", slow.jobId, "--json"], { cwd: repo, env }).stdout);
    return snapshot.job.status === "running" && snapshot.job.threadId;
  }, { timeoutMs: 10000 });
  run("node", [SCRIPT, "cancel", slow.jobId], { cwd: repo, env });
  const cancelledThread = JSON.parse(run("node", [SCRIPT, "status", slow.jobId, "--json"], { cwd: repo, env }).stdout).job.threadId;

  const running = JSON.parse(run("node", [SCRIPT, "task", "--background", "--json", "more slow work"], { cwd: repo, env }).stdout);
  await waitFor(() => {
    const snapshot = JSON.parse(run("node", [SCRIPT, "status", running.jobId, "--json"], { cwd: repo, env }).stdout);
    return snapshot.job.status === "running" && snapshot.job.threadId;
  }, { timeoutMs: 10000 });

  const jobsDir = path.join(resolveStateDirFor(repo, env), "jobs");
  assert.ok(fs.existsSync(path.join(jobsDir, `${slow.jobId}.json`)));

  const cleared = run("node", [SCRIPT, "clear", "--archive-threads", "--json"], { cwd: repo, env });
  assert.equal(cleared.status, 0, cleared.stderr || cleared.stdout);
  const report = JSON.parse(cleared.stdout);
  assert.deepEqual(report.workspaces[0].removed, [slow.jobId]);
  assert.deepEqual(report.workspaces[0].kept, [running.jobId]);
  assert.deepEqual(report.archive.archived, [cancelledThread]);
  assert.deepEqual(readFakeState(binDir).archivedThreads, [cancelledThread]);
  assert.ok(!fs.existsSync(path.join(jobsDir, `${slow.jobId}.json`)));
  assert.ok(!fs.existsSync(path.join(jobsDir, `${slow.jobId}.log`)));
  assert.ok(fs.existsSync(path.join(jobsDir, `${running.jobId}.json`)));

  const text = run("node", [SCRIPT, "clear"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes(`kept 1 active job (${running.jobId})`), text.stdout);

  run("node", [SCRIPT, "cancel", running.jobId], { cwd: repo, env });
  const again = run("node", [SCRIPT, "clear"], { cwd: repo, env });
  assert.ok(again.stdout.includes(`removed 1 finished job (${running.jobId})`), again.stdout);
  assert.match(run("node", [SCRIPT, "clear"], { cwd: repo, env }).stdout, /No finished Codex jobs to clear\./);
});

test("clear leaves a thread a kept job still uses and skips review threads", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir);
  const repo = initTaskRepo();

  run("node", [SCRIPT, "task", "start the work"], { cwd: repo, env });
  const firstJob = latestJobId(repo, env);
  run("node", [SCRIPT, "task", "--resume-last", "keep going"], { cwd: repo, env });
  run("node", [SCRIPT, "review"], { cwd: repo, env });
  const reviewJob = latestJobId(repo, env);

  const one = JSON.parse(run("node", [SCRIPT, "clear", firstJob, "--archive-threads", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(one.workspaces[0].removed, [firstJob]);
  assert.deepEqual(one.archive.skipped, ["thr_1"]);
  assert.deepEqual(one.archive.archived, []);

  const review = run("node", [SCRIPT, "clear", reviewJob, "--archive-threads"], { cwd: repo, env });
  assert.equal(review.status, 0, review.stderr);
  assert.match(review.stdout, /No Codex task threads to archive\./);
});

test("clear --all-workspaces drops the state of deleted folders and clear takes a job id from another repository", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir);
  const repoA = initTaskRepo();
  const repoB = initTaskRepo();
  const repoGone = initTaskRepo();
  for (const repo of [repoA, repoB, repoGone]) {
    run("node", [SCRIPT, "task", "look around"], { cwd: repo, env });
  }
  const jobA = latestJobId(repoA, env);
  const goneStateDir = resolveStateDirFor(repoGone, env);
  const rootGone = workspaceRootOf(repoGone);
  removeRepository(repoGone, env);

  const one = JSON.parse(run("node", [SCRIPT, "clear", jobA, "--json"], { cwd: repoB, env }).stdout);
  assert.equal(one.workspaces[0].workspaceRoot, workspaceRootOf(repoA));
  assert.deepEqual(one.workspaces[0].removed, [jobA]);
  assert.equal(one.workspaces[0].stateRemoved, false);

  const both = run("node", [SCRIPT, "clear", jobA, "--all-workspaces"], { cwd: repoB, env });
  assert.equal(both.status, 1);
  assert.match(both.stderr, /Pass either a job id or --all-workspaces/);

  const all = run("node", [SCRIPT, "clear", "--all-workspaces"], { cwd: repoB, env });
  assert.equal(all.status, 0, all.stderr);
  assert.ok(all.stdout.includes(`- ${rootGone} (folder no longer exists): removed 1 finished job`), all.stdout);
  assert.match(all.stdout, /removed the plugin state of this missing folder/);
  assert.ok(!fs.existsSync(goneStateDir));

  const status = run("node", [SCRIPT, "status", "--all-workspaces"], { cwd: repoB, env });
  assert.match(status.stdout, /No Codex jobs are recorded in any workspace\./);
});

test("the retired spark shortcut stops with a pointer instead of starting a run", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);

  for (const args of [
    ["task", "--model", "spark", "fix it"],
    ["review", "--model", "Spark"],
    ["adversarial-review", "--model", "spark"],
    ["setup", "--review-gate-model", "spark"]
  ]) {
    const result = run("node", [SCRIPT, ...args], { cwd: repo, env });
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /`spark` stood for gpt-5\.3-codex-spark, which Codex retired on 2026-09-14\./);
    assert.match(result.stderr, /--model gpt-6-luna/);
  }
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")) ? readFakeState(binDir).lastTurnStart : undefined, undefined);
});
