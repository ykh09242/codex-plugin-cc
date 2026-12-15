import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { resolveStateRoot, tryAcquireLock, upsertJob } from "../plugins/codex/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env: buildEnv(binDir), readFakeState };
}

test("clear --delete-threads deletes the Codex threads of cleared rescue jobs for good", () => {
  const { repo, env, readFakeState } = setUp();

  const first = JSON.parse(run("node", [SCRIPT, "task", "--json", "first task"], { cwd: repo, env }).stdout);
  const second = JSON.parse(run("node", [SCRIPT, "task", "--fresh", "--json", "second task"], { cwd: repo, env }).stdout);
  run("node", [SCRIPT, "review"], { cwd: repo, env });

  const cleared = run("node", [SCRIPT, "clear", "--delete-threads"], { cwd: repo, env });
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.match(
    cleared.stdout,
    new RegExp(`Deleted 2 Codex threads \\((${second.threadId}, ${first.threadId}|${first.threadId}, ${second.threadId})\\); they are gone from \`codex resume\` and cannot be restored\\.`)
  );
  assert.deepEqual([...readFakeState().deletedThreads].sort(), [first.threadId, second.threadId].sort());
  assert.equal(readFakeState().archivedThreads, undefined);

  const json = JSON.parse(run("node", [SCRIPT, "clear", "--delete-threads", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(json.deletion, { deleted: [], failed: [], skipped: [] });
  assert.match(run("node", [SCRIPT, "clear", "--delete-threads"], { cwd: repo, env }).stdout, /No finished Codex jobs to clear\./);
});

test("clear --delete-threads keeps a thread a kept job still uses, and refuses --archive-threads with it", () => {
  const { repo, env, readFakeState } = setUp();

  run("node", [SCRIPT, "task", "start the work"], { cwd: repo, env });
  const firstJob = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout).job.id;
  const resumed = JSON.parse(run("node", [SCRIPT, "task", "--resume-last", "--json", "keep going"], { cwd: repo, env }).stdout);

  const one = run("node", [SCRIPT, "clear", firstJob, "--delete-threads"], { cwd: repo, env });
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, new RegExp(`Kept 1 Codex thread because a job that was kept still uses it \\(${resumed.threadId}\\)\\.`));
  assert.equal(readFakeState().deletedThreads, undefined);

  const both = run("node", [SCRIPT, "clear", "--archive-threads", "--delete-threads"], { cwd: repo, env });
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /Choose --archive-threads \(reversible with `codex unarchive`\) or --delete-threads \(permanent\), not both\./);
});

test("clear protects a resume source before the worker records its own thread", () => {
  const { repo, env, readFakeState } = setUp();
  const started = run("node", [SCRIPT, "task", "--json", "start the work"], { cwd: repo, env });
  assert.equal(started.status, 0, started.stderr);
  const { threadId } = JSON.parse(started.stdout);
  upsertJob(repo, { id: "task-resuming", jobClass: "task", status: "running", pid: process.pid, resumedFrom: { threadId } });
  const cleared = run("node", [SCRIPT, "clear", "--delete-threads", "--json"], { cwd: repo, env });
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.deepEqual(JSON.parse(cleared.stdout).deletion, { deleted: [], failed: [], skipped: [threadId] });
  assert.equal(readFakeState().deletedThreads, undefined);
});

test("clear holds back a thread claimed for resume after candidate selection", () => {
  const { repo, env, readFakeState } = setUp();
  const started = run("node", [SCRIPT, "task", "--json", "start the work"], { cwd: repo, env });
  assert.equal(started.status, 0, started.stderr);
  const { threadId } = JSON.parse(started.stdout);
  const lock = path.join(resolveStateRoot(), "thread-locks", createHash("sha256").update(threadId).digest("hex") + ".run.lock");
  const release = tryAcquireLock(lock);
  assert.ok(release);
  try {
    const cleared = run("node", [SCRIPT, "clear", "--archive-threads", "--json"], { cwd: repo, env });
    const outcome = JSON.parse(cleared.stdout);
    assert.deepEqual(outcome.archive.failed.map((entry) => entry.threadId), [threadId]);
    assert.equal(outcome.workspaces[0].retry.length, 1);
    assert.equal(readFakeState().archivedThreads, undefined);
  } finally {
    release();
  }
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--json", "carry on"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  const latest = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  assert.equal(latest.resumedFrom.threadId, threadId);
});

test("a job whose Codex thread could not be archived stays, so the same clear can be run again", () => {
  const { repo, env, readFakeState } = setUp();
  const done = JSON.parse(run("node", [SCRIPT, "task", "--json", "first task"], { cwd: repo, env }).stdout);
  const jobId = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout).job.id;
  // Stop the runtime the task left, so each clear starts its own Codex with the environment below.
  run("node", [path.join(ROOT, "plugins", "codex", "scripts", "session-lifecycle-hook.mjs"), "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo, session_id: "other-session" })
  });

  const failed = run("node", [SCRIPT, "clear", jobId, "--archive-threads", "--json"], {
    cwd: repo,
    env: { ...env, FAKE_CODEX_THREAD_CLEANUP_FAILS: "1" }
  });
  assert.equal(failed.status, 1);
  const report = JSON.parse(failed.stdout);
  assert.deepEqual(report.workspaces[0].removed, []);
  assert.deepEqual(report.workspaces[0].retry, [jobId]);
  assert.equal(report.archive.failed[0].threadId, done.threadId);

  const text = run("node", [SCRIPT, "clear", jobId, "--archive-threads"], { cwd: repo, env: { ...env, FAKE_CODEX_THREAD_CLEANUP_FAILS: "1" } });
  assert.match(text.stdout, new RegExp(`kept 1 finished job whose Codex thread could not be archived \\(${jobId}\\); run the same command again once the thread is free`));

  const retried = run("node", [SCRIPT, "clear", jobId, "--archive-threads", "--json"], { cwd: repo, env });
  assert.equal(retried.status, 0, retried.stderr);
  const second = JSON.parse(retried.stdout);
  assert.deepEqual(second.workspaces[0].removed, [jobId]);
  assert.deepEqual(second.archive.archived, [done.threadId]);
  assert.deepEqual(readFakeState().archivedThreads, [done.threadId]);
});

test("clearing another repository's job asks that repository's Codex to archive its thread", () => {
  const { repo, env, readFakeState } = setUp();
  const other = makeTempDir();
  initGitRepo(other);
  fs.writeFileSync(path.join(other, "README.md"), "other\n");
  run("git", ["add", "README.md"], { cwd: other });
  run("git", ["commit", "-m", "init"], { cwd: other });

  const done = JSON.parse(run("node", [SCRIPT, "task", "--json", "work in the other repository"], { cwd: other, env }).stdout);
  const jobId = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: other, env }).stdout).job.id;

  const cleared = run("node", [SCRIPT, "clear", jobId, "--archive-threads", "--json"], { cwd: repo, env });
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.deepEqual(JSON.parse(cleared.stdout).archive.archived, [done.threadId]);
  // The thread is open in the runtime of the repository that ran the job; only it may archive it.
  assert.deepEqual(readFakeState().threadCleanupCwds.map((cwd) => fs.realpathSync.native(cwd)), [fs.realpathSync.native(other)]);
});
