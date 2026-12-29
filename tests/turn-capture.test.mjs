// How a run reads a turn's events: where the turn ends, which turn the run reports, and what its
// answer is. The turns are played from a script by the fake Codex.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, initCommittedRepo, waitFor } from "./runtime-helpers.mjs";

const PROMPT = "follow the script";

function setUp(steps, behavior = "review-ok") {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const scriptFile = path.join(binDir, "turn-script.json");
  fs.writeFileSync(scriptFile, JSON.stringify(steps));
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-turn-capture", FAKE_CODEX_TURN_SCRIPT: scriptFile };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

const STREAM_ERROR = { message: "stream disconnected before completion", codexErrorInfo: null, additionalDetails: null };

for (const lookup of ["error", "empty", "other"]) {
  test(`a late failure still ends the turn after an inconclusive lookup (${lookup})`, () => {
    const { repo, env } = setUp([
      { started: true },
      { message: "Looks done." },
      { wait: 700 },
      { end: "failed", error: STREAM_ERROR }
    ]);
    env.FAKE_CODEX_TURN_LOOKUP = lookup;
    const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeout: 15000 });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /stream disconnected before completion[\s\S]*Looks done\./);
    const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
    assert.equal(job.status, "failed");
  });
}

test("a final answer without a verifiable turn outcome is preserved as unconfirmed", () => {
  const { repo, env } = setUp([{ started: true }, { message: "Still a draft." }, { end: "completed", silent: true }]);
  env.FAKE_CODEX_TURN_LOOKUP = "other";
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeout: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /could not confirm[\s\S]*Still a draft\./i);
});

test("a turn that fails after its final answer fails the run", () => {
  const { repo, env } = setUp([
    { started: true },
    { message: "Looks done." },
    { wait: 700 },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, "stream disconnected before completion. What Codex had written by then:\n\nLooks done.\n");

  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  assert.equal(job.status, "failed");
  assert.equal(job.errorMessage, "stream disconnected before completion");
  const stored = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.match(stored.stdout, /^stream disconnected before completion\. What Codex had written by then:\n\nLooks done\.\n/);
});

test("a turn still running after its final answer is not taken as finished", () => {
  // A Stop hook, or more work, can follow the final answer: the turn ends when Codex says so.
  const { repo, env } = setUp([
    { started: true },
    { message: "First draft." },
    { wait: 700 },
    { message: "Checked again: the second draft stands." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Checked again: the second draft stands.\n");
});

test("a turn whose completion never arrives takes the outcome Codex reports for it", () => {
  const { repo, env } = setUp([
    { started: true },
    { message: "Half an answer." },
    { end: "failed", error: STREAM_ERROR, silent: true }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeout: 15000 });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /^stream disconnected before completion\. What Codex had written by then:\n\nHalf an answer\.\n/);
});

const queuedFollowUp = { notify: { method: "codexCompanion/followUpQueued", params: { threadId: "$thread" } } };

test("a confirmed interruption ends the run even with a follow-up queued", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "Partial work." },
    { end: "interrupted", silent: true }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /interrupted[\s\S]*Partial work\./);
});

test("removing the last follow-up before confirmation preserves a failed turn", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "First answer." },
    { notify: { method: "codexCompanion/followUpDropped", params: { threadId: "$thread" } } },
    { end: "failed", error: STREAM_ERROR, silent: true }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /stream disconnected before completion[\s\S]*First answer\./);
});

test("removing the last follow-up after confirmation ends the wait for its start", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "First answer." },
    { end: "completed", silent: true },
    { wait: 700 },
    { notify: { method: "codexCompanion/followUpDropped", params: { threadId: "$thread" } } }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "First answer.\n");
});

test("a queued turn can start even if the previous completion was lost", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "First answer." },
    { started: true },
    { end: "completed", silent: true },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Second answer.\n");
});

test("confirming a completed turn still waits for its queued turn", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "First answer." },
    { end: "completed", silent: true },
    { wait: 700 },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /stream disconnected before completion[\s\S]*Second answer\./);
});

test("a delayed start and completion cannot use another queued message", async () => {
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env } = setUp([
    { started: true },
    { waitFor: turnMayEnd },
    { message: "First answer." },
    { end: "completed", silent: true },
    { nextTurn: true },
    { message: "Second answer." },
    { notify: { method: "turn/started", params: { threadId: "$thread", turn: { id: "turn_1", status: "inProgress" } } } },
    { notify: { method: "turn/completed", params: { threadId: "$thread", turn: { id: "turn_1", status: "completed" } } } },
    { end: "completed", silent: true },
    { nextTurn: true },
    { message: "Third answer." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished, jobId } = await queueAndFinish(repo, env, turnMayEnd, ["second turn", "third turn"]);
  assert.equal(finished.status, "failed");
  assert.equal(finished.errorMessage, "stream disconnected before completion");
  const result = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
  assert.equal(JSON.parse(result.stdout).storedJob.result.rawOutput, "Third answer.");
});

test("replayed messages between queued turns cannot replace the last answer", async () => {
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env } = setUp([
    { started: true },
    { waitFor: turnMayEnd },
    { message: "First answer." },
    { end: "completed" },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed" },
    { notify: { method: "item/completed", params: {
      threadId: "$thread", turnId: "turn_1",
      item: { type: "agentMessage", id: "msg_1_turn_1", text: "First answer.", phase: "final_answer" }
    } } },
    { nextTurn: true },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished, jobId } = await queueAndFinish(repo, env, turnMayEnd, ["second turn", "third turn"]);
  assert.equal(finished.status, "failed");
  const result = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
  assert.equal(JSON.parse(result.stdout).storedJob.result.earlierOutput, "Second answer.");
});

test("a follow-up queued after the final answer still runs as part of the job", async () => {
  // The turn goes on after its final answer until this file exists: the follow-up is queued while
  // the turn still runs, however long the commands before it take on a busy machine.
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env } = setUp([
    { started: true },
    { message: "First answer." },
    { waitFor: turnMayEnd },
    { end: "completed" },
    // A replay of the first turn cannot consume the follow-up while the job awaits the second.
    { started: true },
    { notify: { method: "turn/completed", params: { threadId: "$thread", turn: { id: "$turn", status: "completed" } } } },
    { wait: 300 },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed" }
  ]);
  const launched = run("node", [SCRIPT, "task", "--background", "--json", PROMPT], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const running = await waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.logFile && fs.existsSync(job.logFile) && /First answer\./.test(fs.readFileSync(job.logFile, "utf8")) ? job : null;
    },
    { timeoutMs: 20000 }
  );
  assert.equal(running.status, "running");
  // Well past the quarter second after which the run used to take the turn as over.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const queued = run("node", [SCRIPT, "steer", jobId, "--queue", "one more thing"], { cwd: repo, env });
  assert.equal(queued.status, 0, queued.stderr);
  fs.writeFileSync(turnMayEnd, "");

  const finished = await waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" || job.status === "queued" ? null : job;
    },
    { timeoutMs: 30000 }
  );
  assert.equal(finished.status, "completed");
  const result = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(result.stdout, /^Second answer\.\n/);
});

async function queueAndFinish(repo, env, turnMayEnd, messages) {
  const launched = run("node", [SCRIPT, "task", "--background", "--json", PROMPT], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" && job.turnId ? job : null;
    },
    { timeoutMs: 20000 }
  );
  for (const message of messages) {
    const queued = run("node", [SCRIPT, "steer", jobId, "--queue", message], { cwd: repo, env });
    assert.equal(queued.status, 0, queued.stderr);
  }
  fs.writeFileSync(turnMayEnd, "");

  const finished = await waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" || job.status === "queued" ? null : job;
    },
    { timeoutMs: 30000 }
  );
  return { finished, jobId };
}

test("a follow-up turn that fails without an answer says so, with the earlier turn's answer", async () => {
  // The first turn answers and ends once this file exists: the follow-up is queued while it runs.
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env } = setUp([
    { started: true },
    { waitFor: turnMayEnd },
    { message: "The parser is fixed." },
    { end: "completed" },
    { wait: 100 },
    { nextTurn: true },
    { wait: 100 },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished, jobId } = await queueAndFinish(repo, env, turnMayEnd, ["also update the docs"]);
  assert.equal(finished.status, "failed");
  assert.equal(finished.errorMessage, "stream disconnected before completion");
  const result = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(
    result.stdout,
    /^stream disconnected before completion\n\nAn earlier turn of this run had answered:\n\nThe parser is fixed\.\n/
  );
  const stored = JSON.parse(run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env }).stdout);
  assert.equal(stored.storedJob.result.rawOutput, "");
  assert.equal(stored.storedJob.result.earlierOutput, "The parser is fixed.");
});

test("a goal run reports its last turn, and a last turn without an answer does not pass off an earlier one", () => {
  const goal = (status) => ({
    method: "thread/goal/updated",
    params: { threadId: "$thread", turnId: "$turn", goal: { threadId: "$thread", objective: PROMPT, status, tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 1 } }
  });
  const { repo, env, readFakeState } = setUp(
    [
      { started: true },
      { message: "Working on it." },
      // The goal is set while the first turn runs, as it is with Codex.
      { wait: 500 },
      { end: "completed" },
      { nextTurn: true },
      { wait: 50 },
      { notify: goal("blocked") },
      { end: "interrupted" }
    ],
    "review-ok"
  );
  const result = run("node", [SCRIPT, "task", "--goal", "--json", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.goalTurns, 2);
  assert.equal(payload.rawOutput, "");
  assert.equal(payload.earlierOutput, "Working on it.");

  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  // The turn Codex ran last, not the one the run started with.
  assert.equal(job.turnId, readFakeState().threads[0].lastTurnId);
  assert.notEqual(job.turnId, readFakeState().lastTurnStart.turnId);
});

test("an earlier turn's delayed completion does not end the last turn of a goal", () => {
  const { repo, env } = setUp([
    { started: true },
    { wait: 300 },
    { end: "completed" },
    { nextTurn: true },
    { notify: { method: "thread/goal/updated", params: { threadId: "$thread", turnId: "$turn", goal: { objective: PROMPT, status: "complete" } } } },
    { notify: { method: "turn/completed", params: { threadId: "$thread", turn: { id: "earlier-turn", status: "completed" } } } },
    { wait: 100 },
    { message: "Final result." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const result = run("node", [SCRIPT, "task", "--goal", PROMPT], { cwd: repo, env, timeout: 15000 });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /stream disconnected before completion[\s\S]*Final result\./);
});

test("the parts of an answer Codex sends before its final message are kept, in order", () => {
  const { repo, env } = setUp([
    { started: true },
    { message: "Looking at the parser first.", phase: "commentary" },
    { message: "Part one: the parser drops the last token.", phase: "partial_answer" },
    { message: "Now the tests.", phase: "commentary" },
    { message: "Part two: no test covers an empty input.", phase: "partial_answer" },
    { message: "Both are fixed in src/parser.js." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Part one: the parser drops the last token.\n\nPart two: no test covers an empty input.\n\nBoth are fixed in src/parser.js.\n"
  );
});

test("a later turn's answer does not carry an earlier turn's parts, and a final answer that repeats a part shows it once", () => {
  const goal = (status) => ({
    method: "thread/goal/updated",
    params: { threadId: "$thread", turnId: "$turn", goal: { threadId: "$thread", objective: PROMPT, status, tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 1 } }
  });
  const { repo, env } = setUp([
    { started: true },
    { message: "From the first turn.", phase: "partial_answer" },
    { message: "First turn done." },
    { wait: 500 },
    { end: "completed" },
    { nextTurn: true },
    { message: "Summary so far.", phase: "partial_answer" },
    { notify: goal("complete") },
    { message: "Summary so far.\n\nAll of it is done." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", "--goal", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Summary so far\.\n\nAll of it is done\.\n/);
  assert.doesNotMatch(result.stdout, /first turn/i);
});

test("an answer keeps distinct partial results even when their text occurs in the final paragraph", () => {
  const repeated = {
    method: "item/completed",
    params: { threadId: "$thread", turnId: "$turn", item: { type: "agentMessage", id: "p1", phase: "partial_answer", text: "FAILED" } }
  };
  const { repo, env } = setUp([
    { started: true },
    { notify: repeated },
    { notify: repeated },
    { message: "Another failure.", phase: "partial_answer" },
    { message: "0 FAILED checks on module Y." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "FAILED\n\nAnother failure.\n\n0 FAILED checks on module Y.\n");
});

test("an auto-review warning without a review id is logged separately from every decision", () => {
  const review = (id, status, riskLevel, rationale, command) => ({
    method: "item/autoApprovalReview/completed",
    params: {
      threadId: "$thread",
      turnId: "$turn",
      startedAtMs: 1,
      completedAtMs: 2,
      reviewId: id,
      targetItemId: null,
      decisionSource: "agent",
      review: { status, riskLevel, userAuthorization: "high", rationale },
      action: { type: "command", source: "shell", command, cwd: "/work" }
    }
  });
  const warning = (message) => ({ method: "guardianWarning", params: { threadId: "$thread", message } });
  const { repo, env } = setUp([
    { started: true },
    { notify: warning("Automatic approval review denied (risk: high): Deletes files outside the workspace.") },
    { notify: review("rev_a", "denied", "high", null, "rm -rf ../other") },
    { notify: review("rev_b", "approved", "low", null, "npm test") },
    // Codex can also send a denial's warning after the decision it belongs to.
    { notify: review("rev_c", "denied", "high", "Pushes to a remote nobody named.", "git push mirror") },
    { notify: warning("Automatic approval review denied (risk: high): Pushes to a remote nobody named.") },
    { notify: review("rev_e", "denied", "medium", null, "other command") },
    { notify: review("rev_d", "approved", "low", "", "npm run lint") },
    { message: "Done." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", "--write", "--auto-review", "--json", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.autoReviews, [
    {
      status: "denied",
      riskLevel: "high",
      action: "rm -rf ../other",
      rationale: null
    },
    { status: "approved", riskLevel: "low", action: "npm test", rationale: null },
    { status: "denied", riskLevel: "high", action: "git push mirror", rationale: "Pushes to a remote nobody named." },
    { status: "denied", riskLevel: "medium", action: "other command", rationale: null },
    { status: "approved", riskLevel: "low", action: "npm run lint", rationale: null }
  ]);

  // Each warning is in the job's log as its own entry, whichever decision it came with.
  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  const log = fs.readFileSync(job.logFile, "utf8");
  assert.match(log, /Auto-review warning\n[^\n]*Deletes files outside the workspace\./);
  assert.match(log, /Auto-review warning\n[^\n]*Pushes to a remote nobody named\./);
  assert.equal((log.match(/Auto-review warning\n/g) ?? []).length, 2);
});
