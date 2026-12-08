// The shared app-server, model forwarding, thread names and jobs whose worker died.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { loadBrokerSession, saveBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import { SCRIPT, SESSION_HOOK, deadPid, writeStateWithJobs } from "./runtime-helpers.mjs";

test("commands lazily start and reuse one shared app-server after first use", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");

  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  const brokerSession = loadBrokerSession(repo);
  if (!brokerSession) {
    return;
  }

  const adversarial = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env
  });
  assert.equal(adversarial.status, 0, adversarial.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("setup reuses an existing shared app-server without starting another one", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");

  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  const brokerSession = loadBrokerSession(repo);
  if (!brokerSession) {
    return;
  }

  const setup = run("node", [SCRIPT, "setup", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(setup.status, 0, setup.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("status reports shared session runtime when a lazy broker is active", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(review.status, 0, review.stderr);

  if (!loadBrokerSession(repo)) {
    return;
  }

  const result = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Session runtime: shared session/);
});

test("setup and status honor --cwd when reading shared session runtime", () => {
  const targetWorkspace = makeTempDir();
  const invocationWorkspace = makeTempDir();

  saveBrokerSession(targetWorkspace, {
    endpoint: "unix:/tmp/fake-broker.sock"
  });

  const status = run("node", [SCRIPT, "status", "--cwd", targetWorkspace], {
    cwd: invocationWorkspace
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Session runtime: shared session/);

  const setup = run("node", [SCRIPT, "setup", "--cwd", targetWorkspace, "--json"], {
    cwd: invocationWorkspace
  });
  assert.equal(setup.status, 0, setup.stderr);
  const payload = JSON.parse(setup.stdout);
  assert.equal(payload.sessionRuntime.mode, "shared");
  assert.equal(payload.sessionRuntime.endpoint, "unix:/tmp/fake-broker.sock");
});

test("review forwards the requested model to the review thread", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--model", "gpt-6.2-astra"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastThreadStart.model, "gpt-6.2-astra");
});

test("adversarial review forwards the requested model the same way task does", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--model", "gpt-6.2-astra"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastThreadStart.model, "gpt-6.2-astra");
});

test("task names the thread after the <task> block of a structured prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  const promptPath = path.join(repo, "prompt.txt");
  fs.writeFileSync(
    promptPath,
    [
      "Stay read-only.",
      "<task>",
      "Fix the flaky login test",
      "</task>",
      "<structured_output_contract>",
      "Return a numbered list.",
      "</structured_output_contract>"
    ].join("\n"),
    "utf8"
  );

  const result = run("node", [SCRIPT, "task", "--prompt-file", promptPath], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads[0].name, "Codex Companion Task: Fix the flaky login test");
});

test("task names the thread after the prompt when it has no <task> block", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  const promptPath = path.join(repo, "prompt.txt");
  fs.writeFileSync(promptPath, "check Map<string> typing in the auth module", "utf8");

  const result = run("node", [SCRIPT, "task", "--prompt-file", promptPath], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads[0].name, "Codex Companion Task: check Map<string> typing in the auth module");
});

test("task keeps -m in free-form prompt text instead of treating it as --model", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "run python -m pytest and fix failures"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.model, null);
  assert.equal(fakeState.lastTurnStart.prompt, "run python -m pytest and fix failures");
});

test("status marks a job whose process is gone as failed instead of leaving it running", () => {
  const workspace = makeTempDir();
  const pid = deadPid();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const logFile = path.join(jobsDir, "task-lost.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  writeStateWithJobs(
    workspace,
    [
      {
        id: "task-lost",
        status: "running",
        phase: "investigating",
        title: "Codex Task",
        jobClass: "task",
        summary: "Investigate flaky test",
        threadId: "thr_lost",
        pid,
        logFile,
        createdAt: "2026-03-18T15:30:00.000Z",
        startedAt: "2026-03-18T15:30:01.000Z",
        updatedAt: "2026-03-18T15:30:02.000Z"
      }
    ],
    { "task-lost": { id: "task-lost", status: "running", title: "Codex Task", pid, logFile } }
  );

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: workspace });
  assert.equal(status.status, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.deepEqual(report.running, []);
  assert.equal(report.latestFinished.id, "task-lost");
  assert.equal(report.latestFinished.status, "failed");
  assert.match(report.latestFinished.errorMessage, new RegExp(`pid ${pid}\\) exited before the job recorded a result`));

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "failed");
  assert.equal(state.jobs[0].pid, null);
  const stored = JSON.parse(fs.readFileSync(path.join(jobsDir, "task-lost.json"), "utf8"));
  assert.equal(stored.status, "failed");
  assert.match(fs.readFileSync(logFile, "utf8"), /exited before the job recorded a result/);

  const text = run("node", [SCRIPT, "status"], { cwd: workspace });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Error: The Codex job process \(pid \d+\) exited before the job recorded a result/);

  const result = run("node", [SCRIPT, "result", "task-lost"], { cwd: workspace });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /exited before the job recorded a result/);

  const cancel = run("node", [SCRIPT, "cancel", "task-lost"], { cwd: workspace });
  assert.equal(cancel.status, 1);
  assert.match(cancel.stderr, /Job task-lost is no longer running \(failed\)/);
});

test("a lost job keeps the final status its job file already recorded", () => {
  const workspace = makeTempDir();
  const pid = deadPid();
  writeStateWithJobs(
    workspace,
    [
      {
        id: "review-finished",
        status: "running",
        title: "Codex Review",
        jobClass: "review",
        pid,
        updatedAt: "2026-03-18T15:30:02.000Z"
      }
    ],
    {
      "review-finished": {
        id: "review-finished",
        status: "completed",
        phase: "done",
        completedAt: "2026-03-18T15:31:00.000Z",
        rendered: "# Codex Review\n\nNo material issues found.\n"
      }
    }
  );

  const status = run("node", [SCRIPT, "status", "review-finished", "--json"], { cwd: workspace });
  assert.equal(status.status, 0, status.stderr);
  const snapshot = JSON.parse(status.stdout);
  assert.equal(snapshot.job.status, "completed");
  assert.equal(snapshot.job.completedAt, "2026-03-18T15:31:00.000Z");
  assert.equal(snapshot.job.errorMessage, undefined);
});

test("task --resume-last continues the thread of a task whose worker died", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const firstRun = run("node", [SCRIPT, "task", "initial task", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);
  const { threadId } = JSON.parse(firstRun.stdout);

  const stateFile = path.join(resolveStateDir(repo), "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const pid = deadPid();
  Object.assign(state.jobs[0], { status: "running", phase: "investigating", pid, completedAt: null });
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  const jobFile = path.join(resolveStateDir(repo), "jobs", `${state.jobs[0].id}.json`);
  const stored = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  fs.writeFileSync(jobFile, `${JSON.stringify({ ...stored, status: "running", phase: "investigating", pid }, null, 2)}\n`, "utf8");

  const candidate = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(candidate.status, 0, candidate.stderr);
  const payload = JSON.parse(candidate.stdout);
  assert.equal(payload.available, true);
  assert.equal(payload.candidate.status, "failed");
  assert.equal(payload.candidate.threadId, threadId);

  const resume = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(resume.status, 0, resume.stderr);
  assert.equal(resume.stdout, "Resumed the prior run.\nFollow-up prompt accepted.\n");
});

test("a task whose turn fails on the Codex side stores the readable reason", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "turn-fails-with-error");
  initGitRepo(repo);

  const task = run("node", [SCRIPT, "task", "investigate the flaky test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(task.status, 1);
  assert.equal(
    task.stdout,
    "unexpected status 400 Bad Request: Unsupported value: ultra is not supported with this model.\n"
  );
  assert.match(task.stderr, /\[codex\] Codex error: unexpected status 400 Bad Request: Unsupported value: ultra/);

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(status.status, 0, status.stderr);
  const job = JSON.parse(status.stdout).latestFinished;
  assert.equal(job.status, "failed");
  assert.equal(job.summary, "unexpected status 400 Bad Request: Unsupported value: ultra is not supported with this model.");
  assert.equal(job.errorMessage, "unexpected status 400 Bad Request: Unsupported value: ultra is not supported with this model.");

  const text = run("node", [SCRIPT, "status"], { cwd: repo, env: buildEnv(binDir) });
  assert.match(text.stdout, /Error: unexpected status 400 Bad Request: Unsupported value: ultra is not supported with this model\./);
});

test("an error Codex will retry does not mark the task as failed", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "retry-then-complete");
  initGitRepo(repo);

  const task = run("node", [SCRIPT, "task", "investigate the flaky test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(task.status, 0, task.stderr);
  assert.match(task.stderr, /Codex is retrying after an error: stream disconnected before completion/);
  assert.doesNotMatch(task.stderr, /Codex error:/);

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: repo, env: buildEnv(binDir) });
  const job = JSON.parse(status.stdout).latestFinished;
  assert.equal(job.status, "completed");
  assert.equal(job.errorMessage, undefined);
});
