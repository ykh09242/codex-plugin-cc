// Background jobs: status, result, cancel, session end and the stop hook.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { readPidNamespace } from "../plugins/codex/scripts/lib/process.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import {
  SCRIPT,
  STOP_HOOK,
  SESSION_HOOK,
  WORKERS_ARE_TOLD_APART,
  deadPid,
  startStandInWorker,
  waitFor,
  workerThatIsGone
} from "./runtime-helpers.mjs";

test("task --background enqueues a detached worker and exposes per-job status", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "slow-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");
  assert.match(launchPayload.jobId, /^task-/);

  const waitedStatus = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    {
      cwd: repo,
      env: buildEnv(binDir)
    }
  );

  assert.equal(waitedStatus.status, 0, waitedStatus.stderr);
  const waitedPayload = JSON.parse(waitedStatus.stdout);
  assert.equal(waitedPayload.job.id, launchPayload.jobId);
  assert.equal(waitedPayload.job.status, "completed");

  const resultPayload = await waitFor(() => {
    const result = run("node", [SCRIPT, "result", launchPayload.jobId, "--json"], {
      cwd: repo,
      env: buildEnv(binDir)
    });
    if (result.status !== 0) {
      return null;
    }
    return JSON.parse(result.stdout);
  });

  assert.equal(resultPayload.job.id, launchPayload.jobId);
  assert.equal(resultPayload.job.status, "completed");
  assert.match(resultPayload.storedJob.rendered, /Handled the requested task/);
});

test("review rejects focus text because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review", "--scope working-tree focus on auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /does not support custom focus text/i);
  assert.match(result.stderr, /\/codex:adversarial-review focus on auth/i);
});

test("review rejects staged-only scope because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run("node", [SCRIPT, "review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("adversarial review rejects staged-only scope to match review target selection", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run("node", [SCRIPT, "adversarial-review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("review accepts --background while still running as a tracked review job", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const launched = run("node", [SCRIPT, "review", "--background", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.review, "Review");
  assert.match(launchPayload.codex.stdout, /No material issues found/);

  const status = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /# Codex Status/);
  assert.match(status.stdout, /Codex Review/);
  assert.match(status.stdout, /completed/);
});

test("status shows phases, hints, and the latest finished job", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "review-live.log");
  fs.writeFileSync(
    logFile,
    [
      "[2026-03-18T15:30:00.000Z] Starting Codex Review.",
      "[2026-03-18T15:30:01.000Z] Thread ready (thr_1).",
      "[2026-03-18T15:30:02.000Z] Turn started (turn_1).",
      "[2026-03-18T15:30:03.000Z] Reviewer started: current changes"
    ].join("\n"),
    "utf8"
  );

  const finishedJobFile = path.join(jobsDir, "review-done.json");
  fs.writeFileSync(
    finishedJobFile,
    JSON.stringify(
      {
        id: "review-done",
        status: "completed",
        title: "Codex Review",
        rendered: "# Codex Review\n\nReviewed uncommitted changes.\nNo material issues found.\n"
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-live",
            kind: "review",
            kindLabel: "review",
            status: "running",
            title: "Codex Review",
            jobClass: "review",
            phase: "reviewing",
            threadId: "thr_1",
            summary: "Review working tree diff",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:03.000Z"
          },
          {
            id: "review-done",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            threadId: "thr_done",
            summary: "Review main...HEAD",
            createdAt: "2026-03-18T15:10:00.000Z",
            startedAt: "2026-03-18T15:10:05.000Z",
            completedAt: "2026-03-18T15:11:10.000Z",
            updatedAt: "2026-03-18T15:11:10.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Active jobs:/);
  assert.match(result.stdout, /\| Job \| Kind \| Status \| Phase \| Elapsed \| Codex Session ID \| Summary \| Actions \|/);
  assert.match(result.stdout, /\| review-live \| review \| running \| reviewing \| .* \| thr_1 \| Review working tree diff \|/);
  assert.match(result.stdout, /`\/codex:status review-live`<br>`\/codex:cancel review-live`/);
  assert.match(result.stdout, /Live details:/);
  assert.match(result.stdout, /Latest finished:/);
  assert.match(result.stdout, /Progress:/);
  assert.match(result.stdout, /Session runtime: direct startup/);
  assert.match(result.stdout, /Phase: reviewing/);
  assert.match(result.stdout, /Codex session ID: thr_1/);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_1/);
  assert.match(result.stdout, /Thread ready \(thr_1\)\./);
  assert.match(result.stdout, /Reviewer started: current changes/);
  assert.match(result.stdout, /Duration: 1m 5s/);
  assert.match(result.stdout, /Codex session ID: thr_done/);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_done/);
});

test("status without a job id only shows jobs from the current Claude session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const currentLog = path.join(jobsDir, "review-current.log");
  const otherLog = path.join(jobsDir, "review-other.log");
  fs.writeFileSync(currentLog, "[2026-03-18T15:30:00.000Z] Reviewer started: current changes\n", "utf8");
  fs.writeFileSync(otherLog, "[2026-03-18T15:31:00.000Z] Reviewer started: old changes\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-current",
            kind: "review",
            kindLabel: "review",
            status: "running",
            title: "Codex Review",
            jobClass: "review",
            phase: "reviewing",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Current session review",
            logFile: currentLog,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:00.000Z"
          },
          {
            id: "review-other",
            kind: "review",
            kindLabel: "review",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Previous session review",
            createdAt: "2026-03-18T15:20:00.000Z",
            startedAt: "2026-03-18T15:20:05.000Z",
            completedAt: "2026-03-18T15:21:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    [...new Set(result.stdout.match(/review-(?:current|other)/g) ?? [])],
    ["review-current"]
  );
});

test("status preserves adversarial review kind labels", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "review-adv.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Reviewer started: adversarial review\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-adv-live",
            kind: "adversarial-review",
            status: "running",
            title: "Codex Adversarial Review",
            jobClass: "review",
            phase: "reviewing",
            threadId: "thr_adv_live",
            summary: "Adversarial review current changes",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:00.000Z"
          },
          {
            id: "review-adv",
            kind: "adversarial-review",
            status: "completed",
            title: "Codex Adversarial Review",
            jobClass: "review",
            threadId: "thr_adv_done",
            summary: "Adversarial review working tree diff",
            createdAt: "2026-03-18T15:10:00.000Z",
            startedAt: "2026-03-18T15:10:05.000Z",
            completedAt: "2026-03-18T15:11:10.000Z",
            updatedAt: "2026-03-18T15:11:10.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| review-adv-live \| adversarial-review \| running \| reviewing \|/);
  assert.match(result.stdout, /- review-adv \| completed \| adversarial-review \| Codex Adversarial Review/);
  assert.match(result.stdout, /Codex session ID: thr_adv_live/);
  assert.match(result.stdout, /Codex session ID: thr_adv_done/);
});

test("status --wait times out cleanly when a job is still active", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-live.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    path.join(jobsDir, "task-live.json"),
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "25", "--json"], {
    cwd: workspace
  });

  // With --json the wait that ran out is told by the exit status too: 1, not any failure.
  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.job.id, "task-live");
  assert.equal(payload.job.status, "running");
  assert.equal(payload.waitTimedOut, true);
});

test("status --wait reports a timeout in text output when the job is still active", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-live.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    path.join(jobsDir, "task-live.json"),
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "25"], {
    cwd: workspace
  });

  assert.match(result.stdout, /Timed out after \d+s while the job was still running/i);
  // The text report is what /codex:status shows. Claude Code runs the command as the slash
  // command's own line and takes a non-zero exit there for a failed command: it would show
  // `Shell command failed` in place of the status. With --json the exit status still says so.
  assert.equal(result.status, 0, result.stderr);
});

test("status --wait without --timeout-ms ends inside the time Claude Code gives the command", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify({
      version: 1,
      config: { stopReviewGate: false },
      jobs: [
        {
          id: "task-done",
          status: "completed",
          title: "Codex Task",
          jobClass: "task",
          summary: "Investigate flaky test",
          createdAt: "2026-03-18T15:30:00.000Z",
          startedAt: "2026-03-18T15:30:01.000Z",
          completedAt: "2026-03-18T15:31:00.000Z",
          updatedAt: "2026-03-18T15:31:00.000Z"
        }
      ]
    })}\n`,
    "utf8"
  );
  // The job is over, so the command answers at once and says how long it would have waited.
  const waitMs = (args, callTimeoutMs) => {
    const result = run("node", [SCRIPT, "status", "task-done", "--wait", ...args, "--json"], {
      cwd: workspace,
      env: { ...process.env, BASH_DEFAULT_TIMEOUT_MS: callTimeoutMs }
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).timeoutMs;
  };

  // /codex:status runs the command while the slash command loads, with the Bash tool's default
  // two minutes. A wait that outlasts them is moved to the background, or stopped where background
  // tasks are off, and the user gets no status either way.
  assert.equal(waitMs([], ""), 100000);
  assert.equal(waitMs([], "60000"), 40000);
  // Where a command may run for longer: four minutes at most, as before.
  assert.equal(waitMs([], "600000"), 240000);
  // A wait the user asked for is the user's.
  assert.equal(waitMs(["--timeout-ms", "300000"], ""), 300000);
});

test("result returns the stored output for the latest finished job by default", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jobsDir, "review-finished.json"),
    JSON.stringify(
      {
        id: "review-finished",
        status: "completed",
        title: "Codex Review",
        rendered: "# Codex Review\n\nReviewed uncommitted changes.\nNo material issues found.\n",
        result: {
          codex: {
            stdout: "Reviewed uncommitted changes.\nNo material issues found."
          }
        },
        threadId: "thr_review_finished"
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-finished",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            threadId: "thr_review_finished",
            summary: "Review working tree diff",
            createdAt: "2026-03-18T15:00:00.000Z",
            updatedAt: "2026-03-18T15:01:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "result"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Reviewed uncommitted changes.\nNo material issues found.\n\nCodex session ID: thr_review_finished\nResume in Codex: codex resume thr_review_finished\n"
  );
});

test("result without a job id prefers the latest finished job from the current Claude session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jobsDir, "review-current.json"),
    JSON.stringify(
      {
        id: "review-current",
        status: "completed",
        title: "Codex Review",
        threadId: "thr_current",
        result: {
          codex: {
            stdout: "Current session output."
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(jobsDir, "review-other.json"),
    JSON.stringify(
      {
        id: "review-other",
        status: "completed",
        title: "Codex Review",
        threadId: "thr_other",
        result: {
          codex: {
            stdout: "Old session output."
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-current",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Current session review",
            createdAt: "2026-03-18T15:10:00.000Z",
            updatedAt: "2026-03-18T15:11:00.000Z"
          },
          {
            id: "review-other",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Old session review",
            createdAt: "2026-03-18T15:20:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "result"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Current session output.\n\nCodex session ID: thr_current\nResume in Codex: codex resume thr_current\n"
  );
});

test("result for a finished write-capable task returns the raw Codex final response", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const taskRun = run("node", [SCRIPT, "task", "--write", "fix the flaky integration test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(taskRun.status, 0, taskRun.stderr);

  const result = run("node", [SCRIPT, "result"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Handled the requested task\.\nTask prompt accepted\.\n/);
  assert.match(result.stdout, /Codex session ID: thr_[a-z0-9]+/i);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_[a-z0-9]+/i);
});

test("cancel stops an active background job and marks it cancelled", async (t) => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: workspace,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();

  t.after(() => {
    try {
      process.kill(-sleeper.pid, "SIGTERM");
    } catch {
      try {
        process.kill(sleeper.pid, "SIGTERM");
      } catch {
        // Ignore missing process.
      }
    }
  });

  const logFile = path.join(jobsDir, "task-live.log");
  const jobFile = path.join(jobsDir, "task-live.json");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    jobFile,
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            pid: sleeper.pid,
            logFile,
            // A job from before the system last started counts as lost, whatever has its pid now.
            createdAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const cancelResult = run("node", [SCRIPT, "cancel", "task-live", "--json"], {
    cwd: workspace
  });

  assert.equal(cancelResult.status, 0, cancelResult.stderr);
  assert.equal(JSON.parse(cancelResult.stdout).status, "cancelled");

  await waitFor(() => {
    try {
      process.kill(sleeper.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const cancelled = state.jobs.find((job) => job.id === "task-live");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.pid, null);

  const stored = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  assert.equal(stored.status, "cancelled");
  assert.match(fs.readFileSync(logFile, "utf8"), /Cancelled by user/);
});

test("cancel without a job id ignores active jobs from other Claude sessions", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-other.log");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            summary: "Other session run",
            updatedAt: "2026-03-24T20:05:00.000Z",
            logFile
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...process.env,
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const status = run("node", [SCRIPT, "status", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).running, []);

  const cancel = run("node", [SCRIPT, "cancel", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(cancel.status, 1);
  assert.match(cancel.stderr, /No active Codex jobs to cancel for this session\./);

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "running");
});

test("cancel with a job id can still target an active job from another Claude session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-other.log");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            summary: "Other session run",
            updatedAt: "2026-03-24T20:05:00.000Z",
            logFile
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...process.env,
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const cancel = run("node", [SCRIPT, "cancel", "task-other", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).jobId, "task-other");

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "cancelled");
});

test("cancel sends turn interrupt to the shared app-server before killing a brokered task", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir, "interruptible-long-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const env = buildEnv(binDir);
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the flaky worker timeout"], {
    cwd: repo,
    env
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  const jobId = launchPayload.jobId;
  assert.ok(jobId);

  const stateDir = resolveStateDir(repo);
  const runningJob = await waitFor(() => {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
    const job = state.jobs.find((candidate) => candidate.id === jobId);
    if (job?.status === "running" && job.threadId && job.turnId) {
      return job;
    }
    return null;
  }, { timeoutMs: 15000 });

  const cancelResult = run("node", [SCRIPT, "cancel", jobId, "--json"], {
    cwd: repo,
    env
  });

  assert.equal(cancelResult.status, 0, cancelResult.stderr);
  const cancelPayload = JSON.parse(cancelResult.stdout);
  assert.equal(cancelPayload.status, "cancelled");
  assert.equal(cancelPayload.turnInterruptAttempted, true);
  assert.equal(cancelPayload.turnInterrupted, true);

  await waitFor(() => {
    const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
    return fakeState.lastInterrupt ?? null;
  });

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.deepEqual(fakeState.lastInterrupt, {
    threadId: runningJob.threadId,
    turnId: runningJob.turnId
  });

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

test("session end stops the ending session's running jobs and keeps every job's record", async (t) => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const completedLog = path.join(jobsDir, "completed.log");
  const runningLog = path.join(jobsDir, "running.log");
  const otherSessionLog = path.join(jobsDir, "other.log");
  const completedJobFile = path.join(jobsDir, "review-completed.json");
  const runningJobFile = path.join(jobsDir, "review-running.json");
  const keptJobFile = path.join(jobsDir, "task-kept.json");
  const otherJobFile = path.join(jobsDir, "review-other.json");
  fs.writeFileSync(completedLog, "completed\n", "utf8");
  fs.writeFileSync(runningLog, "running\n", "utf8");
  fs.writeFileSync(otherSessionLog, "other\n", "utf8");
  fs.writeFileSync(completedJobFile, JSON.stringify({ id: "review-completed", status: "completed" }, null, 2), "utf8");
  fs.writeFileSync(keptJobFile, JSON.stringify({ id: "task-kept", status: "completed", keptProcessThreads: ["thread-kept"] }, null, 2), "utf8");
  fs.writeFileSync(otherJobFile, JSON.stringify({ id: "review-other" }, null, 2), "utf8");

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: repo,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();
  fs.writeFileSync(runningJobFile, JSON.stringify({ id: "review-running", status: "running", threadId: "thr-running" }, null, 2), "utf8");

  t.after(() => {
    try {
      process.kill(-sleeper.pid, "SIGTERM");
    } catch {
      try {
        process.kill(sleeper.pid, "SIGTERM");
      } catch {
        // Ignore missing process.
      }
    }
  });

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-completed",
            status: "completed",
            title: "Codex Review",
            sessionId: "sess-current",
            logFile: completedLog,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:31:00.000Z"
          },
          {
            id: "review-running",
            status: "running",
            title: "Codex Review",
            sessionId: "sess-current",
            pid: sleeper.pid,
            logFile: runningLog,
            // A job from before the system last started is not signaled: see the test below.
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          },
          {
            id: "task-kept",
            status: "completed",
            title: "Codex Task",
            sessionId: "sess-current",
            keptProcessThreads: ["thread-kept"],
            createdAt: "2026-03-18T15:20:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          },
          {
            id: "review-other",
            status: "completed",
            title: "Codex Review",
            sessionId: "sess-other",
            logFile: otherSessionLog,
            createdAt: "2026-03-18T15:34:00.000Z",
            updatedAt: "2026-03-18T15:35:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...process.env,
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const result = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      session_id: "sess-current",
      cwd: repo
    })
  });

  assert.equal(result.status, 0, result.stderr);

  await waitFor(() => {
    try {
      process.kill(sleeper.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });

  // The records stay. A resumed session has the same id and goes on with its jobs, and a job
  // that leaves the list takes its result, log, diff and undo backup with it.
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.deepEqual(state.jobs.map((job) => job.id).sort(), ["review-completed", "review-other", "review-running", "task-kept"]);
  for (const file of [completedLog, runningLog, otherSessionLog, completedJobFile, runningJobFile, keptJobFile, otherJobFile]) {
    assert.equal(fs.existsSync(file), true, `${path.basename(file)} is gone`);
  }
  const byId = (id) => state.jobs.find((job) => job.id === id);

  // The job that was running is recorded as stopped, in the list, in its own file and in its log.
  const running = byId("review-running");
  assert.equal(running.status, "cancelled");
  assert.equal(running.phase, "cancelled");
  assert.equal(running.pid, null);
  assert.equal(running.errorMessage, "Stopped when the Claude Code session ended.");
  assert.ok(running.completedAt);
  const runningStored = JSON.parse(fs.readFileSync(runningJobFile, "utf8"));
  assert.equal(runningStored.status, "cancelled");
  assert.equal(runningStored.errorMessage, "Stopped when the Claude Code session ended.");
  assert.equal(runningStored.threadId, "thr-running");
  assert.match(fs.readFileSync(runningLog, "utf8"), /Stopped when the Claude Code session ended\./);

  // A finished job is left as it was, apart from the commands it had left running: those stopped
  // with the session, so no later session's end has to ask the runtime about them.
  assert.equal(byId("review-completed").updatedAt, "2026-03-18T15:31:00.000Z");
  assert.deepEqual(byId("task-kept").keptProcessThreads, []);
  assert.equal(byId("task-kept").status, "completed");
  assert.deepEqual(JSON.parse(fs.readFileSync(keptJobFile, "utf8")).keptProcessThreads, []);
  assert.equal(byId("review-other").logFile, otherSessionLog);
  assert.equal(byId("review-other").status, "completed");

  // The session is resumed under its id: its jobs are there to look at.
  const status = run("node", [SCRIPT, "status", "review-running", "--json"], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).job.status, "cancelled");
});

test("session end keeps what a job's worker recorded before it was stopped", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobFile = (id) => path.join(jobsDir, `${id}.json`);
  const writeJob = (id, record) => fs.writeFileSync(jobFile(id), `${JSON.stringify({ id, ...record }, null, 2)}\n`, "utf8");
  // Each of these is still running by the list: its worker ended between its own file and the list.
  writeJob("task-done", { status: "completed", phase: "done", completedAt: "2026-03-18T15:40:00.000Z", rendered: "The answer.\n" });
  writeJob("task-failed", {
    status: "failed",
    phase: "failed",
    completedAt: "2026-03-18T15:41:00.000Z",
    errorMessage: "Codex ran out of usage.",
    rendered: "Codex ran out of usage.\n"
  });
  // A failure recorded once the session was ending is the ending itself: stopping one job's
  // worker can take the runtime of another job's turn with it.
  writeJob("task-cut-off", {
    status: "failed",
    phase: "failed",
    completedAt: "2099-01-01T00:00:00.000Z",
    errorMessage: "The Codex runtime stopped.",
    rendered: "The Codex runtime stopped.\n",
    threadId: "thr-cut-off"
  });
  // A job the list knows and no file tells of gets its record from the list.
  const startedAt = new Date().toISOString();
  const listed = (id) => ({ id, status: "running", title: "Codex Task", sessionId: "sess-current", createdAt: startedAt, updatedAt: startedAt });
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [listed("task-done"), listed("task-failed"), listed("task-cut-off"), listed("task-unfiled")]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env: { ...process.env, CODEX_COMPANION_SESSION_ID: "sess-current" },
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-current", cwd: repo })
  });
  assert.equal(result.status, 0, result.stderr);

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const byId = (id) => state.jobs.find((job) => job.id === id);
  const stored = (id) => JSON.parse(fs.readFileSync(jobFile(id), "utf8"));

  assert.equal(byId("task-done").status, "completed");
  assert.equal(byId("task-done").phase, "done");
  assert.equal(byId("task-done").completedAt, "2026-03-18T15:40:00.000Z");
  assert.equal(stored("task-done").status, "completed");
  assert.equal(stored("task-done").rendered, "The answer.\n");

  assert.equal(byId("task-failed").status, "failed");
  assert.equal(byId("task-failed").errorMessage, "Codex ran out of usage.");
  assert.equal(stored("task-failed").status, "failed");
  assert.equal(stored("task-failed").rendered, "Codex ran out of usage.\n");

  assert.equal(byId("task-cut-off").status, "cancelled");
  assert.equal(byId("task-cut-off").errorMessage, "Stopped when the Claude Code session ended.");
  assert.equal(stored("task-cut-off").status, "cancelled");
  assert.equal(stored("task-cut-off").errorMessage, "Stopped when the Claude Code session ended.");
  assert.equal(stored("task-cut-off").threadId, "thr-cut-off");
  assert.equal("rendered" in stored("task-cut-off"), false);

  assert.equal(byId("task-unfiled").status, "cancelled");
  assert.equal(stored("task-unfiled").status, "cancelled");
  assert.equal(stored("task-unfiled").title, "Codex Task");
});

test("a job from before the system last started is recorded as lost, and whatever has its process id now is left alone", async (t) => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  // The machine restarted under a running job. Its record still says "running", and the system
  // has given its process id to a program that has nothing to do with it.
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => bystander.kill("SIGKILL"));
  const cutOff = (id, sessionId) => ({
    id,
    status: "running",
    title: "Codex Task",
    jobClass: "task",
    sessionId,
    pid: bystander.pid,
    createdAt: "2020-01-01T00:00:00.000Z",
    startedAt: "2020-01-01T00:00:01.000Z",
    updatedAt: "2020-01-01T00:00:02.000Z"
  });
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      { version: 1, config: { stopReviewGate: false }, jobs: [cutOff("task-ended-with", "sess-current"), cutOff("task-cancelled", "sess-current")] },
      null,
      2
    )}\n`,
    "utf8"
  );
  const env = { ...process.env, CODEX_COMPANION_SESSION_ID: "sess-current" };
  const stillRuns = () => bystander.exitCode === null && bystander.signalCode === null;

  // The session is resumed and ends: its jobs are stopped, but this one has no worker to stop.
  const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-current", cwd: repo })
  });
  assert.equal(ended.status, 0, ended.stderr);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(stillRuns(), "the session's end stopped a process that is not the job's");

  // Neither does a cancel reach it: the job is no longer running.
  const cancelled = run("node", [SCRIPT, "cancel", "task-cancelled", "--json"], { cwd: repo, env });
  assert.notEqual(cancelled.status, 0);
  assert.match(cancelled.stderr, /task-cancelled is no longer running \(failed\)/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(stillRuns(), "the cancel stopped a process that is not the job's");

  const status = run("node", [SCRIPT, "status", "task-ended-with", "--json"], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  const job = JSON.parse(status.stdout).job;
  assert.equal(job.status, "failed");
  assert.match(job.errorMessage, /exited before the job recorded a result/);
});

// The process namespace the tests run in. Only Linux tells, so only there can a job's worker
// have recorded another one than the command that looks at the job.
const OWN_PID_NAMESPACE = readPidNamespace();

test(
  "a worker in another process namespace is neither looked up nor signalled by its number, and a cancel and the session's end say so",
  { skip: OWN_PID_NAMESPACE === null && "this system does not tell a process which process namespace it runs in" },
  async (t) => {
    const repo = makeTempDir();
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
    run("git", ["add", "README.md"], { cwd: repo });
    run("git", ["commit", "-m", "init"], { cwd: repo });

    const stateDir = resolveStateDir(repo);
    const jobsDir = path.join(stateDir, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    // The workers of these jobs run where process ids are counted separately: in a container,
    // or in the namespace Claude Code gives its commands while it scrubs their environment.
    // Here the number of two of them is some other program's, and nobody has the third's.
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    t.after(() => bystander.kill("SIGKILL"));
    const otherNamespace = "pid:[1]";
    assert.notEqual(OWN_PID_NAMESPACE, otherNamespace);
    const startedAt = new Date().toISOString();
    const logOf = (id) => path.join(jobsDir, `${id}.log`);
    const elsewhere = (id, pid) => ({
      id,
      status: "running",
      title: "Codex Task",
      jobClass: "task",
      sessionId: "sess-current",
      pid,
      worker: { bootId: "boot", startTicks: "1", pidNamespace: otherNamespace },
      logFile: logOf(id),
      createdAt: startedAt,
      startedAt,
      updatedAt: startedAt
    });
    const jobs = [
      elsewhere("task-number-taken", bystander.pid),
      elsewhere("task-number-free", deadPid()),
      elsewhere("task-cancelled", bystander.pid)
    ];
    for (const job of jobs) {
      fs.writeFileSync(logOf(job.id), "", "utf8");
    }
    fs.writeFileSync(path.join(stateDir, "state.json"), `${JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs }, null, 2)}\n`, "utf8");
    const env = { ...process.env, CODEX_COMPANION_SESSION_ID: "sess-current" };
    const stillRuns = () => bystander.exitCode === null && bystander.signalCode === null;
    const notSignalled = /The job's worker runs in another process namespace and was not signalled\./;

    // Nobody having the number here does not make a lost job of it: its worker may well run.
    const listed = run("node", [SCRIPT, "status", "--json"], { cwd: repo, env });
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(
      JSON.parse(listed.stdout)
        .running.map((job) => job.id)
        .sort(),
      ["task-cancelled", "task-number-free", "task-number-taken"]
    );

    // A cancel records the job as cancelled, and says that it signalled nothing.
    const cancelled = run("node", [SCRIPT, "cancel", "task-cancelled"], { cwd: repo, env });
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.match(cancelled.stdout, /^Cancelled task-cancelled\.$/m);
    assert.match(
      cancelled.stdout,
      /^- Its worker runs in another process namespace and was not signalled from here, and Codex did not confirm that its turn was interrupted/m
    );
    assert.match(fs.readFileSync(logOf("task-cancelled"), "utf8"), notSignalled);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(stillRuns(), "the cancel stopped a process that is not the job's worker");

    // So does the session's end: in each job's log, and on its own stderr.
    const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
      cwd: repo,
      env,
      input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-current", cwd: repo })
    });
    assert.equal(ended.status, 0, ended.stderr);
    assert.match(
      ended.stderr,
      /Recorded (task-number-taken, task-number-free|task-number-free, task-number-taken) as stopped with the session without a signal to their workers, which run in another process namespace than this hook\./
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(stillRuns(), "the session's end stopped a process that is not the job's worker");
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
    for (const id of ["task-number-taken", "task-number-free"]) {
      const job = state.jobs.find((candidate) => candidate.id === id);
      assert.equal(job.status, "cancelled", id);
      assert.equal(job.errorMessage, "Stopped when the Claude Code session ended.", id);
      const log = fs.readFileSync(logOf(id), "utf8");
      assert.match(log, /Stopped when the Claude Code session ended\./, id);
      assert.match(log, notSignalled, id);
    }
  }
);

test("stop hook runs a stop-time review task and blocks on findings when the review gate is enabled", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);
  const setupPayload = JSON.parse(setup.stdout);
  assert.equal(setupPayload.reviewGateEnabled, true);

  const taskResult = run("node", [SCRIPT, "task", "--write", "fix the issue"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(taskResult.status, 0, taskResult.stderr);

  const blocked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({
      cwd: repo,
      session_id: "sess-stop-review",
      last_assistant_message: "I completed the refactor and updated the retry logic."
    })
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  const blockedPayload = JSON.parse(blocked.stdout);
  assert.equal(blockedPayload.decision, "block");
  assert.match(blockedPayload.reason, /Codex stop-time review found issues that still need fixes/i);
  assert.match(blockedPayload.reason, /Missing empty-state guard/i);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.match(fakeState.lastTurnStart.prompt, /<task>/i);
  assert.match(fakeState.lastTurnStart.prompt, /<compact_output_contract>/i);
  assert.match(fakeState.lastTurnStart.prompt, /Only review the work from the previous Claude turn/i);
  assert.match(fakeState.lastTurnStart.prompt, /I completed the refactor and updated the retry logic\./);

  const status = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      CODEX_COMPANION_SESSION_ID: "sess-stop-review"
    }
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Codex Stop Gate Review/);
});

test("stop hook tells the user once about a running task, without blocking, when the review gate is disabled", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const runningLog = path.join(jobsDir, "task-running.log");
  fs.writeFileSync(runningLog, "running\n", "utf8");

  const runningJob = (id, updatedAt) => ({
    id,
    status: "running",
    title: "Codex Task",
    jobClass: "task",
    sessionId: "sess-current",
    logFile: runningLog,
    createdAt: "2026-03-18T15:32:00.000Z",
    updatedAt
  });
  const writeJobs = (jobs) =>
    fs.writeFileSync(
      path.join(stateDir, "state.json"),
      `${JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs }, null, 2)}\n`,
      "utf8"
    );
  const stop = () =>
    run("node", [STOP_HOOK], {
      cwd: repo,
      env: {
        ...process.env,
        CODEX_COMPANION_SESSION_ID: "sess-current"
      },
      input: JSON.stringify({ cwd: repo })
    });

  writeJobs([runningJob("task-live", "2026-03-18T15:33:00.000Z")]);
  const first = stop();
  assert.equal(first.status, 0, first.stderr);
  // The user sees a hook's systemMessage; what a hook that exits 0 writes to stderr reaches nobody.
  const note = JSON.parse(first.stdout);
  assert.equal(note.decision, undefined);
  assert.match(note.systemMessage, /Codex task task-live is still running/i);
  assert.match(note.systemMessage, /\/codex:status/i);
  assert.match(note.systemMessage, /\/codex:cancel task-live/i);

  // Once per job: the same note at every stop of a long run would be noise.
  const second = stop();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), "");

  // Another task of the session is news again, once.
  writeJobs([runningJob("task-live", "2026-03-18T15:33:00.000Z"), runningJob("task-next", "2026-03-18T15:40:00.000Z")]);
  const third = stop();
  assert.equal(third.status, 0, third.stderr);
  assert.match(JSON.parse(third.stdout).systemMessage, /Codex task task-next is still running/i);
  assert.equal(stop().stdout.trim(), "");
});

test("stop hook allows the stop when the review gate is enabled and the stop-time review task is clean", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "adversarial-clean");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo, session_id: "sess-stop-clean" })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "");
});

test("stop hook does not block when Codex is unavailable even if the review gate is enabled, and says so once", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run(process.execPath, [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo
  });
  assert.equal(setup.status, 0, setup.stderr);

  const stop = () =>
    run(process.execPath, [STOP_HOOK], {
      cwd: repo,
      env: {
        ...process.env,
        PATH: ""
      },
      input: JSON.stringify({ cwd: repo })
    });

  const allowed = stop();
  assert.equal(allowed.status, 0, allowed.stderr);
  // The gate lets every stop through unreviewed, so the user has to see why: a hook's
  // systemMessage reaches them, and what it writes to stderr on exit 0 does not.
  const note = JSON.parse(allowed.stdout);
  assert.equal(note.decision, undefined);
  assert.match(note.systemMessage, /Codex is not set up for the review gate/i);
  assert.match(note.systemMessage, /Run \/codex:setup/i);

  // Not again at every stop of the session.
  const again = stop();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout.trim(), "");
});

test("stop hook runs the actual task when auth status looks stale", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "refreshable-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.doesNotMatch(allowed.stderr, /Codex is not set up for the review gate/i);
  const payload = JSON.parse(allowed.stdout);
  assert.equal(payload.decision, "block");
  assert.match(payload.reason, /Missing empty-state guard/i);
});

const NOTHING_TO_TELL_A_WORKER_BY = WORKERS_ARE_TOLD_APART ? false : "this system has nothing to tell a worker by";

test(
  "a job whose worker still runs is not taken for lost, whatever the clock says of when it started",
  { skip: NOTHING_TO_TELL_A_WORKER_BY },
  async (t) => {
    const repo = makeTempDir();
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
    run("git", ["add", "README.md"], { cwd: repo });
    run("git", ["commit", "-m", "init"], { cwd: repo });

    const stateDir = resolveStateDir(repo);
    fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
    // A guest that was paused with its host has its clock set forward when it goes on. By the
    // clock and the uptime, the system then started after everything that ran before the pause.
    const stand = await startStandInWorker("task-running");
    t.after(() => stand.child.kill("SIGKILL"));
    assert.ok(stand.worker, "the worker recorded nothing of itself");
    fs.writeFileSync(
      path.join(stateDir, "state.json"),
      `${JSON.stringify(
        {
          version: 1,
          config: { stopReviewGate: false },
          jobs: [
            {
              id: "task-running",
              status: "running",
              title: "Codex Task",
              jobClass: "task",
              sessionId: "sess-current",
              pid: stand.pid,
              worker: stand.worker,
              createdAt: "2020-01-01T00:00:00.000Z",
              startedAt: "2020-01-01T00:00:01.000Z",
              updatedAt: "2020-01-01T00:00:02.000Z"
            }
          ]
        },
        null,
        2
      )}\n`,
      "utf8"
    );
    const env = { ...process.env, CODEX_COMPANION_SESSION_ID: "sess-current" };
    const jobNow = () => {
      const status = run("node", [SCRIPT, "status", "task-running", "--json"], { cwd: repo, env });
      assert.equal(status.status, 0, status.stderr);
      return JSON.parse(status.stdout).job;
    };

    // A command that lists jobs leaves it running: its worker is there.
    assert.equal(jobNow().status, "running");

    // And the session's end stops that worker, as it does for any job of the session that runs.
    const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
      cwd: repo,
      env,
      input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-current", cwd: repo })
    });
    assert.equal(ended.status, 0, ended.stderr);
    await waitFor(() => stand.child.exitCode !== null || stand.child.signalCode !== null);
    const job = jobNow();
    assert.equal(job.status, "cancelled");
    assert.equal(job.errorMessage, "Stopped when the Claude Code session ended.");
  }
);

test(
  "a job whose worker is gone is lost although the system's uptime ran on, and whatever has its process id now is left alone",
  { skip: NOTHING_TO_TELL_A_WORKER_BY },
  async (t) => {
    const repo = makeTempDir();
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
    run("git", ["add", "README.md"], { cwd: repo });
    run("git", ["commit", "-m", "init"], { cwd: repo });

    const stateDir = resolveStateDir(repo);
    fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
    // A Windows shutdown with Fast Startup, or a container that was restarted: every process
    // went, while the system counts its uptime on. By the clock the job started after the system
    // did, and its worker's process id is another program's now.
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    t.after(() => bystander.kill("SIGKILL"));
    const startedAt = new Date().toISOString();
    const worker = workerThatIsGone(bystander.pid);
    assert.ok(worker, "nothing could be recorded of a worker");
    const lost = (id) => ({
      id,
      status: "running",
      title: "Codex Task",
      jobClass: "task",
      sessionId: "sess-current",
      pid: bystander.pid,
      worker,
      createdAt: startedAt,
      startedAt,
      updatedAt: startedAt
    });
    fs.writeFileSync(
      path.join(stateDir, "state.json"),
      `${JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs: [lost("task-ended-with"), lost("task-cancelled")] }, null, 2)}\n`,
      "utf8"
    );
    const env = { ...process.env, CODEX_COMPANION_SESSION_ID: "sess-current" };
    const stillRuns = () => bystander.exitCode === null && bystander.signalCode === null;

    // The session ends: its jobs are stopped, but this one has no worker to stop.
    const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
      cwd: repo,
      env,
      input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: "sess-current", cwd: repo })
    });
    assert.equal(ended.status, 0, ended.stderr);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(stillRuns(), "the session's end stopped a process that is not the job's");

    // Neither does a cancel reach it: the job is no longer running.
    const cancelled = run("node", [SCRIPT, "cancel", "task-cancelled", "--json"], { cwd: repo, env });
    assert.notEqual(cancelled.status, 0);
    assert.match(cancelled.stderr, /task-cancelled is no longer running \(failed\)/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(stillRuns(), "the cancel stopped a process that is not the job's");

    const status = run("node", [SCRIPT, "status", "task-ended-with", "--json"], { cwd: repo, env });
    assert.equal(status.status, 0, status.stderr);
    const job = JSON.parse(status.stdout).job;
    assert.equal(job.status, "failed");
    assert.match(job.errorMessage, /exited before the job recorded a result/);
  }
);
