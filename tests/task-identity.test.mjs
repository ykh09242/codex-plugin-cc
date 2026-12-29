import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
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
