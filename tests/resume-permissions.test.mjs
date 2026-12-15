// What a run is allowed to do, checked against what Codex says it runs with: the permissions of a
// resumed thread, a profile whose name looks like a built-in one, and the model a thread kept.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { describePermissionMismatch } from "../plugins/codex/scripts/lib/resume-permissions.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, initCommittedRepo } from "./runtime-helpers.mjs";

function setUp(behavior = "review-ok", extraEnv = {}) {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  // One session, so the commands share a runtime and the thread stays loaded between them.
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-resume-permissions", ...extraEnv };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

function latestJob(repo, env) {
  return JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
}

test("a read-only run continued with --write gets a thread that can write", () => {
  const { repo, env, readFakeState } = setUp();
  const planned = run("node", [SCRIPT, "task", "--json", "plan the fix"], { cwd: repo, env });
  assert.equal(planned.status, 0, planned.stderr);
  const { threadId } = JSON.parse(planned.stdout);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--write", "now make the fix"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  const state = readFakeState();
  // Codex kept the loaded thread read-only, so the run let go of it and resumed it again.
  assert.deepEqual(state.unsubscribes, [threadId]);
  assert.equal(state.threadResumes, 2);
  assert.equal(state.lastThreadResume.sandbox, "workspace-write");
  assert.equal(state.turnStartCount, 2);
});

test("a resume that asks for what the thread already has leaves it loaded", () => {
  const { repo, env, readFakeState } = setUp();
  assert.equal(run("node", [SCRIPT, "task", "plan the fix"], { cwd: repo, env }).status, 0);
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "and the tests"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFakeState().unsubscribes, undefined);
  assert.equal(readFakeState().threadResumes, 1);
});

test("a resume stops before its turn when Codex keeps the thread's old permissions", () => {
  // Another client still has the thread open, so letting go of it does not unload it.
  const { repo, env, readFakeState } = setUp("review-ok", { FAKE_CODEX_OTHER_SUBSCRIBER: "1" });
  assert.equal(run("node", [SCRIPT, "task", "plan the fix"], { cwd: repo, env }).status, 0);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--write", "now make the fix"], { cwd: repo, env });
  assert.notEqual(resumed.status, 0);
  assert.match(
    resumed.stderr,
    /Codex kept thread thr_1 on a readOnly sandbox instead of the workspace-write sandbox: the thread is still open with the permissions it was started with, most likely because another Codex client has it open\. Nothing was started\. Close that client, or continue in a copy that takes the new permissions with --fork\./
  );
  // Only the first run's turn: none started with permissions the run would have misreported.
  assert.equal(readFakeState().turnStartCount, 1);
  assert.equal(latestJob(repo, env).status, "failed");

  // The other way round matters as much: a run that asked for read-only on a thread that can write.
  const other = setUp("review-ok", { FAKE_CODEX_OTHER_SUBSCRIBER: "1" });
  assert.equal(run("node", [SCRIPT, "task", "--write", "make the fix"], { cwd: other.repo, env: other.env }).status, 0);
  const readOnly = run("node", [SCRIPT, "task", "--resume-last", "only look"], { cwd: other.repo, env: other.env });
  assert.notEqual(readOnly.status, 0);
  assert.match(readOnly.stderr, /Codex kept thread thr_1 on a workspaceWrite sandbox instead of the read-only sandbox/);
  assert.equal(other.readFakeState().turnStartCount, 1);
});

test("a resume under another permission profile reports the profile Codex runs with", () => {
  const { repo, env, readFakeState } = setUp();
  assert.equal(run("node", [SCRIPT, "task", "--permissions", ":read-only", "plan the fix"], { cwd: repo, env }).status, 0);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--permissions", "workspace", "--json", "now make the fix"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).permissions, ":workspace");
  assert.equal(readFakeState().unsubscribes.length, 1);
  assert.equal(latestJob(repo, env).permissions, ":workspace");

  const kept = setUp("review-ok", { FAKE_CODEX_OTHER_SUBSCRIBER: "1" });
  assert.equal(run("node", [SCRIPT, "task", "--permissions", ":read-only", "plan the fix"], { cwd: kept.repo, env: kept.env }).status, 0);
  const refused = run("node", [SCRIPT, "task", "--resume-last", "--permissions", ":workspace", "now make the fix"], { cwd: kept.repo, env: kept.env });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Codex kept thread thr_1 on the :read-only permission profile instead of the :workspace profile/);
});

test("a custom profile must be applied even when the old sandbox has the same type", () => {
  const { repo, env, readFakeState } = setUp();
  assert.equal(run("node", [SCRIPT, "task", "--write", "start"], { cwd: repo, env }).status, 0);
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--permissions", "docs-only", "--json", "continue"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).permissions, "docs-only");
  const state = readFakeState();
  assert.deepEqual(state.unsubscribes, ["thr_1"]);
  assert.equal(state.threadResumes, 2);
  assert.equal(state.turnStartCount, 2);
});

test("a resume stops when the thread still reports no custom profile after reloading", () => {
  const { repo, env, readFakeState } = setUp("review-ok", { FAKE_CODEX_OTHER_SUBSCRIBER: "1" });
  assert.equal(run("node", [SCRIPT, "task", "--sandbox", "danger-full-access", "start"], { cwd: repo, env }).status, 0);
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--permissions", "docs-only", "continue"], { cwd: repo, env });
  assert.notEqual(resumed.status, 0);
  assert.match(resumed.stderr, /dangerFullAccess sandbox.*instead of the docs-only profile/);
  assert.equal(readFakeState().threadResumes, 2);
  assert.equal(readFakeState().turnStartCount, 1);
});

test("a resume stops when another subscriber keeps approvals enabled", () => {
  const { repo, env, readFakeState } = setUp("review-ok", { FAKE_CODEX_OTHER_SUBSCRIBER: "1" });
  assert.equal(run("node", [SCRIPT, "task", "--auto-review", "start"], { cwd: repo, env }).status, 0);
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "continue"], { cwd: repo, env });
  assert.notEqual(resumed.status, 0);
  assert.match(resumed.stderr, /on-request approval policy instead of never/);
  assert.equal(readFakeState().threadResumes, 2);
  assert.equal(readFakeState().turnStartCount, 1);
});

test("auto-review cannot resume with the right policy but a different reviewer", () => {
  const { repo, env, readFakeState } = setUp("review-ok", { FAKE_CODEX_RESUME_REVIEWER: "user" });
  assert.equal(run("node", [SCRIPT, "task", "start"], { cwd: repo, env }).status, 0);
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--auto-review", "continue"], { cwd: repo, env });
  assert.notEqual(resumed.status, 0);
  assert.match(resumed.stderr, /user approvals reviewer instead of auto_review/);
  const state = readFakeState();
  assert.equal(state.lastThreadResume.approvalPolicy, "on-request");
  assert.equal(state.lastThreadResume.approvalsReviewer, "auto_review");
  assert.equal(state.threadResumes, 2);
  assert.equal(state.turnStartCount, 1);
});

test("only a built-in profile can be inferred from an older server's sandbox", () => {
  const legacy = { sandbox: { type: "readOnly" }, approvalPolicy: "never" };
  const builtin = { permissions: ":read-only" };
  const custom = { permissions: "docs-only" };
  assert.equal(describePermissionMismatch(legacy, builtin).access, null);
  assert.match(describePermissionMismatch(legacy, { permissions: ":workspace" }).access, /readOnly sandbox/);
  assert.match(describePermissionMismatch({}, builtin).access, /unreported sandbox/);
  assert.match(describePermissionMismatch(legacy, custom).access, /no reported profile/);

  const current = { ...legacy, activePermissionProfile: null };
  assert.deepEqual(describePermissionMismatch(current), { access: null, approval: null });
  assert.deepEqual(describePermissionMismatch(legacy), { access: null, approval: null });
  assert.match(describePermissionMismatch(current, builtin).access, /no reported profile/);
  assert.match(describePermissionMismatch(current, custom).access, /no reported profile/);
  const applied = { ...legacy, activePermissionProfile: { id: "docs-only", extends: ":read-only" } };
  assert.equal(describePermissionMismatch(applied, custom).access, null);
  assert.match(describePermissionMismatch(applied, builtin).access, /docs-only permission profile/);
  const conflicting = { sandbox: { type: "workspaceWrite" }, activePermissionProfile: { id: ":read-only" } };
  assert.match(describePermissionMismatch(conflicting, builtin).access, /workspaceWrite sandbox/);
});

test("auto-review requires the requested reviewer, while never disables a retained reviewer", () => {
  const auto = { approvalPolicy: "on-request", approvalsReviewer: "auto_review" };
  const response = { sandbox: { type: "readOnly" }, ...auto };
  assert.equal(describePermissionMismatch(response, auto).approval, null);
  for (const approvalsReviewer of ["user", null, undefined]) {
    assert.match(describePermissionMismatch({ ...response, approvalsReviewer }, auto).approval, /reviewer instead of auto_review/);
  }
  assert.equal(describePermissionMismatch({ ...response, approvalPolicy: "never" }).approval, null);
  for (const approvalPolicy of [{ granular: {} }, null, undefined]) {
    assert.match(describePermissionMismatch({ ...response, approvalPolicy }).approval, /approval policy instead of never/);
  }
});

test("a profile of the user's own named read-only has its edits recorded", () => {
  const { repo, env } = setUp("shell-edits", { FAKE_CODEX_USER_READ_ONLY_PROFILE: "1" });
  const result = run("node", [SCRIPT, "task", "--permissions", "read-only", "--json", "format the docs"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  // Codex resolved the name to the user's profile, not to its built-in :read-only.
  assert.equal(payload.permissions, "read-only");
  assert.deepEqual(payload.fileChanges.map((entry) => entry.path).sort(), ["README.md", "build.log", "gen/out.txt"]);
  assert.ok(payload.diffFile && fs.existsSync(payload.diffFile));
  assert.ok(payload.undoFile && fs.existsSync(payload.undoFile));
  const job = latestJob(repo, env);
  assert.equal(job.permissions, "read-only");
  assert.equal(job.write, true);
});

test("the built-in read-only profile, by its name or its alias, records nothing", () => {
  for (const name of ["read-only", ":read-only"]) {
    const { repo, env } = setUp("review-ok");
    const result = run("node", [SCRIPT, "task", "--permissions", name, "--json", "look around"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.permissions, ":read-only");
    assert.equal(payload.diffFile, null);
    assert.equal(payload.undoFile, undefined);
    const job = latestJob(repo, env);
    assert.equal(job.permissions, ":read-only");
    assert.equal(job.write, false);
  }
});

test("--resume checks effort and speed against the model the thread kept", () => {
  // The config's model takes neither the ultra effort nor a fast tier; the thread's model takes both.
  const { repo, env, readFakeState } = setUp("luna-config-model");
  assert.equal(run("node", [SCRIPT, "task", "--model", "gpt-6.2-sol", "start the work"], { cwd: repo, env }).status, 0);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--effort", "ultra", "--speed", "fast", "go on"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  const turn = readFakeState().lastTurnStart;
  assert.equal(turn.effort, "ultra");
  assert.equal(turn.serviceTierForTurn, "priority");
});

test("--resume refuses an effort the thread's model does not take, before starting a turn", () => {
  // The other way round: the configured default takes ultra, the thread's model does not.
  const { repo, env, readFakeState } = setUp("review-ok");
  assert.equal(run("node", [SCRIPT, "task", "--model", "gpt-6-luna", "start the work"], { cwd: repo, env }).status, 0);

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--effort", "ultra", "go on"], { cwd: repo, env });
  assert.notEqual(resumed.status, 0);
  assert.match(resumed.stderr, /gpt-6-luna does not take the "ultra" reasoning effort\. It takes: low, medium, high, xhigh, max\./);
  assert.equal(readFakeState().turnStartCount, 1);

  // Naming a model checks against that one, as before.
  const renamed = run("node", [SCRIPT, "task", "--resume-last", "--model", "gpt-6.2-sol", "--effort", "ultra", "go on"], { cwd: repo, env });
  assert.equal(renamed.status, 0, renamed.stderr);
});
