import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, initTaskRepo, isolatedEnv, readFakeState, resolveStateDirFor } from "./runtime-helpers.mjs";
import { withoutProgressLines } from "../plugins/codex/scripts/lib/command-output.mjs";

function setup() {
  const cwd = initTaskRepo();
  const bin = makeTempDir();
  installFakeCodex(bin, "mixed-edits");
  const env = { ...isolatedEnv(bin), CODEX_COMPANION_SESSION_ID: "first" };
  const invoke = (...args) => run(process.execPath, [SCRIPT, ...args], { cwd, env });
  return { cwd, bin, env, invoke };
}

test("a foreground task exposes its job and final turn without changing the command's answer", () => {
  const { invoke, env } = setup();
  const response = invoke("task", "--json", "inspect");
  assert.equal(response.status, 0, response.stderr);
  const payload = JSON.parse(response.stdout);
  assert.match(payload.jobId, /^task-/);
  assert.equal(payload.status, 0);
  const { job, storedJob } = JSON.parse(invoke("result", payload.jobId, "--json").stdout);
  assert.equal(job.sessionId, "first");
  assert.ok(job.turnId && job.threadId);
  assert.equal(payload.turnId, job.turnId);
  assert.equal(payload.threadId, job.threadId);
  assert.deepEqual(storedJob.result, payload);

  env.CLAUDE_PID = String(process.pid);
  const plain = invoke("task", "second request");
  assert.equal(plain.status, 0, plain.stderr);
  const latest = JSON.parse(invoke("status", "--json").stdout).latestFinished;
  assert.notEqual(latest.id, job.id);
  assert.ok(plain.stderr.split("\n")[0].includes(latest.id), plain.stderr);
  assert.equal(withoutProgressLines(plain.stderr + plain.stdout), plain.stdout);
});

test("the job receipt survives forwarding and saved output without changing the answer", () => {
  const { invoke, env, cwd, bin } = setup();
  env.CLAUDE_PID = String(process.pid);
  const answer = "Received.\n[codex] quoted progress\nCodex job ID: task-quoted-example";
  env.FAKE_CODEX_TURN_SCRIPT = path.join(bin, "turn.json");
  fs.writeFileSync(env.FAKE_CODEX_TURN_SCRIPT, JSON.stringify([{ started: true }, { message: answer }, { end: "completed" }]));
  const args = ["task", "--job-receipt", "--fresh", "--sandbox", "read-only", "--request-id", "handoff-1"];
  const task = run(process.execPath, [SCRIPT, ...args], { cwd, env, input: "follow the script\n" });
  assert.equal(task.status, 0, task.stderr);
  const { id } = JSON.parse(invoke("status", "--json").stdout).latestFinished;
  assert.match(id, /^task-r[a-f0-9]{24}-[a-z0-9]+-[a-z0-9]+$/);
  assert.ok(task.stderr.includes(`Job ${id} is running`), task.stderr);
  const receipt = `Codex job ID: ${id}\n`;
  assert.equal(task.stdout, receipt + answer + "\n");
  const capture = task.stderr + task.stdout;
  assert.equal(withoutProgressLines(capture), task.stdout);
  const file = path.join(bin, "command.output");
  fs.writeFileSync(file, capture);
  assert.equal(invoke("command-output", file).stdout, task.stdout);
  fs.appendFileSync(file, "\n[exited with code 0]\n");
  assert.equal(invoke("command-output", "--wait", file).stdout, task.stdout);
  fs.writeFileSync(file, receipt + task.stderr + "\n[killed]\n");
  const stopped = invoke("command-output", "--wait", file);
  assert.ok(stopped.stdout.startsWith(receipt));
  assert.match(stopped.stdout, /stopped this command before Codex finished/);
  const { storedJob } = JSON.parse(invoke("result", id, "--json").stdout);
  assert.equal(storedJob.result.rawOutput, answer);
  assert.equal(storedJob.rendered, answer + "\n");
  assert.equal(storedJob.result.jobId, id);
  const retry = invoke(...args, "retry");
  assert.equal(retry.status, 1);
  assert.equal(retry.stdout, "");
  assert.ok(retry.stderr.includes(`already used for ${id}`), retry.stderr);
  assert.equal(readFakeState(bin).turnStartCount, 1);
});

test("a job receipt identifies a registered failure but never invents an ID before registration", () => {
  const { invoke } = setup();
  const invalid = invoke("task", "--job-receipt", "--image", "absent.png", "inspect");
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  const crash = invoke("task", "--job-receipt", "crash the app server");
  assert.equal(crash.status, 1, crash.stderr);
  assert.match(crash.stderr, /exited unexpectedly/);
  const job = JSON.parse(invoke("status", "--json").stdout).latestFinished;
  assert.equal(job.status, "failed");
  assert.equal(crash.stdout, `Codex job ID: ${job.id}\n`);
});

test("a job receipt on resume names the new job and never prefixes JSON", () => {
  const { invoke } = setup();
  const first = invoke("task", "--job-receipt", "--json", "inspect");
  assert.equal(first.status, 0, first.stderr);
  const original = JSON.parse(first.stdout);
  const next = invoke("task", "--job-receipt", "--resume-last", original.jobId, "continue");
  assert.equal(next.status, 0, next.stderr);
  const latest = JSON.parse(invoke("status", "--json").stdout).latestFinished;
  assert.equal(latest.threadId, original.threadId);
  assert.notEqual(latest.id, original.jobId);
  assert.equal(next.stdout.split("\n")[0], `Codex job ID: ${latest.id}`);
  // A preview of the first answer may reach the caller after the second job.
  assert.equal(JSON.parse(invoke("result", "--json").stdout).job.id, latest.id);
  assert.equal(JSON.parse(invoke("result", original.jobId, "--json").stdout).job.id, original.jobId);
});

test("a repeated request ID refuses a second write across sessions and preserves the first result", () => {
  const { env, bin, cwd, invoke } = setup();
  const args = ["task", "--write", "--request-id", "attempt-1", "--json", "format once"];
  const first = invoke(...args);
  assert.equal(first.status, 0, first.stderr);
  const original = JSON.parse(first.stdout);
  const undo = fs.readFileSync(original.undoFile);
  env.CODEX_COMPANION_SESSION_ID = "second";
  for (const prompt of ["format once", "a different prompt"]) {
    const duplicate = invoke(...args.slice(0, -1), prompt);
    assert.equal(duplicate.status, 1, duplicate.stderr);
    assert.deepEqual(JSON.parse(duplicate.stdout), { jobId: original.jobId, duplicate: true });
    assert.ok(duplicate.stderr.includes("/codex:status " + original.jobId));
  }
  const recovered = JSON.parse(invoke("result", original.jobId, "--json").stdout);
  assert.deepEqual(recovered.storedJob.result, original);
  assert.deepEqual(fs.readFileSync(original.undoFile), undo);
  assert.equal(readFakeState(bin).turnStartCount, 1);
  assert.equal(fs.readFileSync(path.join(cwd, "README.md"), "utf8"), "hello\nformatted\n");
  const another = run(process.execPath, [SCRIPT, ...args], { cwd: initTaskRepo(), env });
  assert.equal(another.status, 0, another.stderr);
  assert.notEqual(JSON.parse(another.stdout).jobId, original.jobId);
});

function setupAliasedWorkspace() {
  const cwd = makeTempDir("real-workspace-");
  const alias = path.join(makeTempDir(), "workspace-alias");
  fs.symlinkSync(cwd, alias, process.platform === "win32" ? "junction" : "dir");
  fs.writeFileSync(path.join(cwd, "README.md"), "hello\n");
  const bin = makeTempDir();
  installFakeCodex(bin, "mixed-edits");
  const env = { ...isolatedEnv(bin), CODEX_COMPANION_SESSION_ID: "first" };
  const runTask = (target, ...args) => run(process.execPath, [
    SCRIPT, "task", "--cwd", target, "--json", ...args
  ], { cwd, env });
  const invoke = (target) => runTask(target, "--write", "--request-id", "attempt-1", "format once");
  return { cwd, alias, bin, env, invoke, runTask };
}

function seedLegacyAliasHistory({ cwd, alias, env, invoke }) {
  // Seed the pre-fix directory name, which combined the alias basename with the real path hash.
  const stateRoot = path.join(env.CLAUDE_PLUGIN_DATA, "state");
  const real = fs.realpathSync.native(cwd);
  const hash = createHash("sha256").update(real).digest("hex").slice(0, 16);
  const legacyDir = path.join(stateRoot, `workspace-alias-${hash}`);
  fs.mkdirSync(legacyDir, { recursive: true });
  const first = invoke(alias);
  assert.equal(first.status, 0, first.stderr);
  const original = JSON.parse(first.stdout);
  assert.ok(fs.existsSync(path.join(legacyDir, "jobs", `${original.jobId}.json`)));
  const canonicalDir = path.join(stateRoot, `${path.basename(real)}-${hash}`);
  return { original, legacyDir, canonicalDir };
}

test("a repeated request ID refuses a second write through a directory alias outside Git", () => {
  const { cwd, alias, bin, env, invoke } = setupAliasedWorkspace();
  const first = invoke(cwd);
  assert.equal(first.status, 0, first.stderr);
  const { jobId } = JSON.parse(first.stdout);
  assert.match(jobId, /^task-/);

  env.CODEX_COMPANION_SESSION_ID = "second";
  const duplicate = invoke(alias);
  assert.equal(readFakeState(bin).turnStartCount, 1, duplicate.stdout);
  assert.equal(duplicate.status, 1, duplicate.stderr);
  assert.deepEqual(JSON.parse(duplicate.stdout), { jobId, duplicate: true });
  assert.equal(fs.readFileSync(path.join(cwd, "README.md"), "utf8"), "hello\nformatted\n");
});

for (const hasCanonicalState of [false, true]) {
  const history = hasCanonicalState ? "alongside state under the real path" : "by itself";
  test(`a request stored under an old alias ${history} still blocks a repeat from the real path`, () => {
    const workspace = setupAliasedWorkspace();
    const { cwd, bin, env, invoke } = workspace;
    const { original: { jobId }, canonicalDir } = seedLegacyAliasHistory(workspace);
    if (hasCanonicalState) {
      fs.mkdirSync(canonicalDir);
    }

    env.CODEX_COMPANION_SESSION_ID = "second";
    const duplicate = invoke(cwd);
    assert.equal(readFakeState(bin).turnStartCount, 1, duplicate.stdout);
    assert.equal(duplicate.status, 1, duplicate.stderr);
    assert.deepEqual(JSON.parse(duplicate.stdout), { jobId, duplicate: true });
    const result = run(process.execPath, [SCRIPT, "result", jobId, "--json"], { cwd, env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).job.id, jobId);
  });
}

for (const [action, relation] of [["resume", "resumedFrom"], ["fork", "forkedFrom"]]) {
  test(`a named ${action} can use an old alias job after state exists under the real path`, () => {
    const workspace = setupAliasedWorkspace();
    const { alias, bin, runTask } = workspace;
    const { original, canonicalDir } = seedLegacyAliasHistory(workspace);
    fs.mkdirSync(canonicalDir);
    const args = [`--${action}`, original.jobId, "--request-id", "follow-up", "inspect again"];
    const response = runTask(alias, ...args);
    assert.equal(response.status, 0, response.stderr);
    const { jobId, threadId } = JSON.parse(response.stdout);
    if (action === "resume") {
      assert.equal(threadId, original.threadId);
    } else {
      assert.notEqual(threadId, original.threadId);
    }
    const { jobs } = JSON.parse(fs.readFileSync(path.join(canonicalDir, "state.json"), "utf8"));
    assert.deepEqual(jobs.find((job) => job.id === jobId)[relation], {
      jobId: original.jobId, threadId: original.threadId
    });
    const elsewhere = runTask(makeTempDir(), ...args);
    assert.equal(elsewhere.status, 1, elsewhere.stderr);
    assert.match(elsewhere.stderr, /No rescue job found/);
    assert.equal(readFakeState(bin).turnStartCount, 2);
  });

  test(`an implicit ${action} selects the latest same-session job across real and old alias paths`, () => {
    const workspace = setupAliasedWorkspace();
    const { cwd, alias, env, runTask } = workspace;
    const { original, canonicalDir } = seedLegacyAliasHistory(workspace);
    fs.mkdirSync(canonicalDir);
    assert.equal(runTask(cwd, "earlier work").status, 0);
    const stateFile = path.join(canonicalDir, "state.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    state.jobs[0].updatedAt = "2000-01-01T00:00:00.000Z";
    fs.writeFileSync(stateFile, JSON.stringify(state));
    env.CODEX_COMPANION_SESSION_ID = "other";
    assert.equal(runTask(cwd, "newer work in another session").status, 0);
    env.CODEX_COMPANION_SESSION_ID = "first";

    const response = runTask(alias, `--${action}`, "inspect again");
    assert.equal(response.status, 0, response.stderr);
    const { jobId } = JSON.parse(response.stdout);
    const { jobs } = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.deepEqual(jobs.find((job) => job.id === jobId)[relation], {
      jobId: original.jobId, threadId: original.threadId
    });
  });
}

test("a resume cannot clear another session's kept commands in a legacy runtime", () => {
  const workspace = setupAliasedWorkspace();
  const { alias, env, bin, runTask } = workspace;
  const { original, legacyDir, canonicalDir } = seedLegacyAliasHistory(workspace);
  fs.mkdirSync(canonicalDir);
  const stateFile = path.join(legacyDir, "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.jobs[0].keptProcessThreads = [original.threadId];
  fs.writeFileSync(stateFile, JSON.stringify(state));
  env.CODEX_COMPANION_SESSION_ID = "other";
  const response = runTask(alias, "--resume", original.jobId, "inspect again");
  assert.equal(response.status, 1, response.stderr);
  assert.match(response.stderr, /another session.*previous runtime/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")).jobs[0].keptProcessThreads, [original.threadId]);
  assert.equal(readFakeState(bin).turnStartCount, 1);
});

test("an implicit resume waits for a running task in the old alias history", () => {
  const workspace = setupAliasedWorkspace();
  const { alias, bin, runTask } = workspace;
  const { original, legacyDir, canonicalDir } = seedLegacyAliasHistory(workspace);
  fs.mkdirSync(canonicalDir);
  const stateFile = path.join(legacyDir, "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  Object.assign(state.jobs[0], { status: "running", pid: process.pid, worker: null });
  fs.writeFileSync(stateFile, JSON.stringify(state));

  const response = runTask(alias, "--resume", "inspect again");
  assert.equal(response.status, 1, response.stderr);
  assert.match(response.stderr, new RegExp(`Task ${original.jobId} is still running`));
  assert.equal(readFakeState(bin).turnStartCount, 1);
});

for (const [command, checkResult] of [
  ["task-resume-candidate", (payload, original) => assert.equal(payload.candidate?.id, original.jobId)],
  ["status", (payload, original) => {
    assert.equal(payload.latestFinished?.id, original.jobId);
    assert.equal(payload.elsewhere.otherWorkspaceCount, 0);
  }],
  ["result", (payload, original) => assert.deepEqual(payload.storedJob?.result, original)]
]) {
  test(`${command} without a job ID finds a same-session job in the old alias history`, () => {
    const workspace = setupAliasedWorkspace();
    const { cwd, alias, env, runTask } = workspace;
    const { original, canonicalDir } = seedLegacyAliasHistory(workspace);
    fs.mkdirSync(canonicalDir);
    env.CODEX_COMPANION_SESSION_ID = "other";
    assert.equal(runTask(cwd, "newer work in another session").status, 0);
    env.CODEX_COMPANION_SESSION_ID = "first";

    const response = run(process.execPath, [SCRIPT, command, "--cwd", alias, "--json"], { cwd, env });
    assert.equal(response.status, 0, response.stderr);
    checkResult(JSON.parse(response.stdout), original);
  });
}

// The old worker predates this boot and its PID now belongs to the test runner.
// A PID from a freshly exited child could be reused by any concurrent command.
const previousWorker = { status: "running", pid: process.pid, worker: null, startedAt: new Date(0).toISOString() };

function setupInterruptedAliasFinish() {
  const workspace = setupAliasedWorkspace();
  const { cwd, runTask } = workspace;
  const { original, legacyDir, canonicalDir } = seedLegacyAliasHistory(workspace);
  fs.mkdirSync(canonicalDir);
  const newer = runTask(cwd, "complete a newer task");
  assert.equal(newer.status, 0, newer.stderr);
  const latest = JSON.parse(newer.stdout);

  // The legacy worker wrote its finished result and exited before updating its index.
  const legacyIndex = path.join(legacyDir, "state.json");
  const legacy = JSON.parse(fs.readFileSync(legacyIndex, "utf8"));
  const finished = JSON.parse(fs.readFileSync(path.join(legacyDir, "jobs", `${original.jobId}.json`), "utf8"));
  Object.assign(legacy.jobs[0], previousWorker, { completedAt: null });
  const initialIndex = JSON.stringify(legacy);
  fs.writeFileSync(legacyIndex, initialIndex);
  return { ...workspace, original, latest, finished, legacyIndex, initialIndex };
}

test("reconciling an old alias job preserves its completion order and index", () => {
  const { cwd, alias, env, runTask, original, latest, finished, legacyIndex, initialIndex } = setupInterruptedAliasFinish();
  const inspect = (command) => {
    const response = run(process.execPath, [SCRIPT, command, "--cwd", alias, "--json"], { cwd, env });
    assert.equal(response.status, 0, response.stderr);
    return JSON.parse(response.stdout);
  };
  const status = inspect("status");
  assert.equal(status.latestFinished.id, latest.jobId);
  assert.equal(status.recent.find((job) => job.id === original.jobId).updatedAt, finished.completedAt);
  assert.equal(inspect("task-resume-candidate").candidate.id, latest.jobId);
  assert.deepEqual(inspect("result").storedJob.result, latest);
  const resumed = runTask(alias, "--resume", "continue the latest work");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).threadId, latest.threadId);
  assert.equal(fs.readFileSync(legacyIndex, "utf8"), initialIndex);
});

for (const [view, statusOptions] of [
  ["all-workspaces status", () => ["--all-workspaces"]],
  ["status from a different workspace", () => ["--cwd", makeTempDir()]]
]) {
  test(`${view} preserves task order when it records a completed alias job`, () => {
    const { cwd, alias, env, runTask, latest, finished, legacyIndex } = setupInterruptedAliasFinish();
    const invoke = (...args) => run(process.execPath, [SCRIPT, ...args, "--json"], { cwd, env });
    const status = invoke("status", ...statusOptions());
    assert.equal(status.status, 0, status.stderr);

    const candidate = invoke("task-resume-candidate", "--cwd", alias);
    assert.equal(candidate.status, 0, candidate.stderr);
    assert.equal(JSON.parse(candidate.stdout).candidate.id, latest.jobId);
    const { jobs } = JSON.parse(fs.readFileSync(legacyIndex, "utf8"));
    assert.equal(jobs[0].status, "completed");
    assert.equal(jobs[0].updatedAt, finished.completedAt);
    const result = invoke("result", "--cwd", alias);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).storedJob.result, latest);
    const resumed = runTask(alias, "--resume", "continue the latest work");
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).threadId, latest.threadId);
  });
}

test("all-workspaces status and named results keep both old alias and real-path histories visible", () => {
  const workspace = setupAliasedWorkspace();
  const { cwd, alias, env, runTask } = workspace;
  const { original, canonicalDir } = seedLegacyAliasHistory(workspace);
  fs.mkdirSync(canonicalDir);
  const response = runTask(alias, "--request-id", "different-request", "inspect once");
  assert.equal(response.status, 0, response.stderr);
  const { jobId } = JSON.parse(response.stdout);
  const status = run(process.execPath, [SCRIPT, "status", "--all-workspaces", "--json"], { cwd, env });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).jobs.map((job) => job.id).sort(), [original.jobId, jobId].sort());
  for (const id of [original.jobId, jobId]) {
    const result = run(process.execPath, [SCRIPT, "result", id, "--json"], { cwd, env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).storedJob.result.jobId, id);
  }
});

for (const [flag, outcome, field] of [
  ["--delete-threads", "deletion", "deletedThreads"],
  ["--archive-threads", "archive", "archivedThreads"]
]) {
  test(`clear ${flag} protects threads retained across interrupted or missing alias histories`, () => {
    const workspace = setupAliasedWorkspace();
    const { cwd, alias, env, runTask, bin } = workspace;
    const { original, canonicalDir, legacyDir } = seedLegacyAliasHistory(workspace);
    fs.mkdirSync(canonicalDir);
    const resumed = JSON.parse(runTask(alias, "--resume", original.jobId, "more").stdout);
    assert.equal(resumed.threadId, original.threadId);
    const clearNew = field === "deletedThreads";
    if (clearNew) {
      // The index write was interrupted. Only the finished job file knows the thread.
      const file = path.join(legacyDir, "state.json");
      const state = JSON.parse(fs.readFileSync(file));
      Object.assign(state.jobs[0], previousWorker, { threadId: null });
      fs.writeFileSync(file, JSON.stringify(state));
    } else {
      // The old alias disappeared before a named clear from another repository.
      fs.unlinkSync(alias);
    }
    const target = clearNew ? resumed.jobId : original.jobId;
    const response = run(process.execPath, [SCRIPT, "clear", target, flag, "--json"], { cwd: clearNew ? cwd : makeTempDir(), env });
    assert.equal(response.status, 0, response.stderr);
    assert.deepEqual(JSON.parse(response.stdout)[outcome].skipped, [original.threadId]);
    assert.equal(readFakeState(bin)[field], undefined);
  });
}

for (const named of [true, false]) {
  test(`clear ${named ? "by id" : "by workspace"} protects a thread known only to a job file while its PID is live`, () => {
    const workspace = setupAliasedWorkspace();
    const { cwd, env, runTask, bin } = workspace;
    const { original, canonicalDir, legacyDir } = seedLegacyAliasHistory(workspace);
    fs.mkdirSync(canonicalDir);
    const resumed = JSON.parse(runTask(cwd, "--resume", original.jobId, "more").stdout);
    assert.equal(resumed.threadId, original.threadId);
    const file = path.join(legacyDir, "state.json");
    const state = JSON.parse(fs.readFileSync(file));
    // The final file was saved before the index. We cannot tell if the worker is still finishing.
    Object.assign(state.jobs[0], { status: "running", pid: process.pid, worker: null, threadId: null, completedAt: null });
    fs.writeFileSync(file, JSON.stringify(state));
    const args = named ? [resumed.jobId, "--delete-threads"] : ["--archive-threads"];
    const response = run(process.execPath, [SCRIPT, "clear", ...args, "--json"], { cwd, env });
    assert.equal(response.status, 0, response.stderr);
    assert.deepEqual(JSON.parse(response.stdout)[named ? "deletion" : "archive"].skipped, [original.threadId]);
    assert.equal(readFakeState(bin)[named ? "deletedThreads" : "archivedThreads"], undefined);
    assert.equal(JSON.parse(fs.readFileSync(file)).jobs[0].status, "running");
  });
}

test("clear without an id clears both alias histories and keeps unrelated jobs", () => {
  const { cwd, alias, env, runTask, original, latest } = setupInterruptedAliasFinish();
  const elsewhere = JSON.parse(runTask(makeTempDir(), "separate").stdout);
  const result = run(process.execPath, [SCRIPT, "clear", "--cwd", alias, "--json"], { cwd, env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).workspaces.flatMap((entry) => entry.removed).sort(), [original.jobId, latest.jobId].sort());
  const remaining = run(process.execPath, [SCRIPT, "status", "--all-workspaces", "--json"], { cwd, env });
  assert.deepEqual(JSON.parse(remaining.stdout).jobs.map((job) => job.id), [elsewhere.jobId]);
});

function seedQueuedState(dir, workspaceRoot, id) {
  fs.mkdirSync(dir, { recursive: true });
  const job = { id, status: "queued", sessionId: "first", jobClass: "task", pid: null, workspaceRoot };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ workspaceRoot, jobs: [job] }));
}

test("implicit job control considers all alias histories and updates only the selected job", () => {
  const workspace = setupAliasedWorkspace();
  const { cwd, alias, env } = workspace;
  const { legacyDir, canonicalDir } = seedLegacyAliasHistory(workspace);
  seedQueuedState(legacyDir, alias, "task-shared-a");
  seedQueuedState(canonicalDir, cwd, "task-shared-b");
  const invoke = (...args) => run(process.execPath, [SCRIPT, ...args, "--cwd", alias, "--json"], { cwd, env });
  const running = () => JSON.parse(invoke("status").stdout).running.map(({ id }) => id).sort();
  assert.deepEqual(running(), ["task-shared-a", "task-shared-b"]);
  for (const args of [["steer", "--queued"], ["ask", "progress?"], ["cancel"]]) {
    assert.match(invoke(...args).stderr, /Multiple .*jobs/i);
  }
  for (const command of ["clear", "status", "cancel"]) {
    assert.match(invoke(command, "task-shared").stderr, /ambiguous/);
  }
  assert.deepEqual(running(), ["task-shared-a", "task-shared-b"]);
  fs.writeFileSync(path.join(canonicalDir, "state.json"), JSON.stringify({ workspaceRoot: cwd, jobs: [] }));
  const response = invoke("cancel");
  assert.equal(response.status, 0, response.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(legacyDir, "state.json"))).jobs[0].status, "cancelled");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(canonicalDir, "state.json"))).jobs, []);
});

test("an existing alias review gate survives creation of the canonical state directory", () => {
  const workspace = setupAliasedWorkspace();
  const { cwd, alias, env } = workspace;
  const { legacyDir, canonicalDir } = seedLegacyAliasHistory(workspace);
  const file = path.join(legacyDir, "state.json");
  const state = JSON.parse(fs.readFileSync(file));
  state.config = { stopReviewGate: true };
  fs.writeFileSync(file, JSON.stringify(state));
  const status = () => JSON.parse(run(process.execPath, [SCRIPT, "status", "--cwd", alias, "--json"], { cwd, env }).stdout);
  assert.equal(status().needsReview, true);
  fs.mkdirSync(canonicalDir);
  assert.equal(status().needsReview, true);
});

test("case-only alias histories are counted once per physical directory", () => {
  const { cwd, env } = setupAliasedWorkspace();
  const real = fs.realpathSync.native(cwd);
  const hash = createHash("sha256").update(real).digest("hex").slice(0, 16);
  const dir = (slug) => path.join(env.CLAUDE_PLUGIN_DATA, "state", `${slug}-${hash}`);
  const slug = path.basename(real);
  seedQueuedState(dir(slug.toUpperCase()), cwd, "task-old");
  const ids = ["task-old"];
  if (!fs.existsSync(dir(slug))) {
    seedQueuedState(dir(slug), cwd, "task-new");
    ids.unshift("task-new");
  }
  const response = run(process.execPath, [SCRIPT, "status", "--json"], { cwd, env });
  assert.deepEqual(JSON.parse(response.stdout).running.map(({ id }) => id).sort(), ids);
});

test("simultaneous background submissions claim a request only once, even if its index is later lost", async () => {
  const { env, bin, cwd, invoke } = setup();
  const args = ["task", "--background", "--request-id", "issue-314", "--json", "inspect"];
  const launch = () => promisify(execFile)(process.execPath, [SCRIPT, ...args], { cwd, env, windowsHide: true, timeout: 30000 })
    .catch((error) => error);
  const responses = await Promise.all([launch(), launch()]);
  const accepted = responses.filter((response) => !response.code);
  assert.equal(accepted.length, 1);
  const { jobId } = JSON.parse(accepted[0].stdout);
  const rejected = responses.find((response) => response.code === 1);
  assert.deepEqual(JSON.parse(rejected.stdout), { jobId, duplicate: true });
  const done = invoke("status", jobId, "--wait", "--timeout-ms", "20000", "--json");
  assert.equal(JSON.parse(done.stdout).job.status, "completed", done.stderr);
  fs.writeFileSync(path.join(resolveStateDirFor(cwd, env), "state.json"), "{");
  const retry = invoke(...args);
  assert.equal(retry.status, 1);
  assert.deepEqual(JSON.parse(retry.stdout), { jobId, duplicate: true });
  assert.equal(readFakeState(bin).turnStartCount, 1);
});

test("a missing request ID cannot consume a flag and launch work", () => {
  const { bin, invoke } = setup();
  const invalid = invoke("task", "--request-id", "--write", "edit");
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /--request-id/);
  assert.equal(fs.existsSync(path.join(bin, "fake-codex-state.json")), false);
});

test("two request IDs do not silently choose a new attempt", () => {
  const { bin, invoke } = setup();
  const invalid = invoke("task", "--request-id=first", "--request-id", "second", "--write", "edit");
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /--request-id/);
  assert.equal(fs.existsSync(path.join(bin, "fake-codex-state.json")), false);
});

test("a duplicate rework still identifies its job after the brief and source index disappear", () => {
  const { cwd, env, bin, invoke } = setup();
  const first = JSON.parse(invoke("task", "--json", "inspect").stdout);
  fs.writeFileSync(path.join(cwd, "brief.md"), "apply the change");
  const args = ["task", "--resume", first.jobId, "--request-id", "rework-1", "--prompt-file", "brief.md", "--json"];
  const rework = invoke(...args);
  assert.equal(rework.status, 0, rework.stderr);
  const { jobId } = JSON.parse(rework.stdout);
  const index = path.join(resolveStateDirFor(cwd, env), "state.json");
  // The original source is busy while its rework owns the same thread.
  const state = JSON.parse(fs.readFileSync(index, "utf8"));
  Object.assign(state.jobs.find((job) => job.id === jobId), { status: "running", pid: process.pid, worker: null });
  fs.writeFileSync(index, JSON.stringify(state));
  const running = invoke(...args);
  assert.equal(running.status, 1);
  assert.deepEqual(JSON.parse(running.stdout), { jobId, duplicate: true });
  fs.renameSync(path.join(cwd, "brief.md"), path.join(cwd, "archived.md"));
  fs.writeFileSync(index, "{");
  const retry = invoke(...args);
  assert.equal(retry.status, 1);
  assert.deepEqual(JSON.parse(retry.stdout), { jobId, duplicate: true });
  assert.equal(readFakeState(bin).turnStartCount, 2);
});

test("disconnecting the result reader does not consume an answer or start another turn", async () => {
  const { cwd, env, bin, invoke } = setup();
  const answer = JSON.parse(invoke("task", "--json", "inspect").stdout);
  const reader = spawn(process.execPath, [SCRIPT, "result", answer.jobId, "--json"], {
    cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"]
  });
  const closed = once(reader, "close");
  reader.stdout.destroy();
  await closed;
  for (let i = 0; i < 2; i += 1) {
    const result = invoke("result", answer.jobId, "--json");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).storedJob.result, answer);
  }
  assert.equal(readFakeState(bin).turnStartCount, 1);
});
