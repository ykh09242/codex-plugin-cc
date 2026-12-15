import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp(behavior) {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env: buildEnv(binDir), readFakeState };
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

test("--goal keeps Codex going across turns until it marks the goal complete", () => {
  const { repo, env, readFakeState } = setUp("goal-run");

  const result = run("node", [SCRIPT, "task", "--goal", "--goal-budget", "50k", "ship the parser fix"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^All done\.\n/);
  assert.match(result.stdout, /\nGoal: Codex marked the goal complete after 3 turns \(3k tokens of 50k\)\.\n/);
  assert.doesNotMatch(result.stdout, /Continue it with/);
  assert.match(result.stderr, /Goal set with a budget of 50000 tokens\./);
  assert.match(result.stderr, /Goal complete\./);

  const [goalSet] = readFakeState().goalSets;
  assert.equal(goalSet.objective, "ship the parser fix");
  assert.equal(goalSet.status, "active");
  assert.equal(goalSet.tokenBudget, 50000);
  assert.equal(goalSet.origin, "user");

  const json = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout);
  assert.equal(json.storedJob.result.goal.status, "complete");
  assert.equal(json.storedJob.result.goalTurns, 3);
  assert.equal(json.job.goal.status, "complete");

  const stored = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.match(stored.stdout, /Goal: Codex marked the goal complete after 3 turns/);
  const status = run("node", [SCRIPT, "status", json.job.id], { cwd: repo, env });
  assert.match(status.stdout, /\n {2}Goal: complete, 3k tokens of 50k\n/);
});

test("a goal that stops short says why and how to continue", () => {
  const { repo, env } = setUp("goal-budget");

  const result = run("node", [SCRIPT, "task", "--goal", "ship the parser fix"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Out of budget\.\n/);
  assert.match(result.stdout, /\nGoal: the goal stopped at its token budget after 2 turns \(2k tokens\)\.\n/);
  const { job } = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout);
  const hint = `Continue it with /codex:rescue --resume ${job.id} --goal <what is left>.`;
  assert.ok(result.stdout.includes(hint), result.stdout);
  const saved = run("node", [SCRIPT, "result", job.id], { cwd: repo, env });
  assert.ok(saved.stdout.includes(hint), saved.stdout);
});

test("cancel pauses a background goal so Codex stops starting turns", async () => {
  const { repo, env, readFakeState } = setUp("goal-slow");

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "--goal", "keep improving the docs"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const jobId = JSON.parse(launched.stdout).jobId;

  const running = await waitFor(() => {
    const job = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
    return job.status === "running" && job.goal?.status === "active" && job.goal.tokensUsed >= 1000 ? job : null;
  });
  const shown = run("node", [SCRIPT, "status", jobId], { cwd: repo, env });
  assert.match(shown.stdout, /\n {2}Goal: active, \d+k tokens\n/);

  const cancel = run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
  assert.equal(cancel.status, 0, cancel.stderr);
  const state = readFakeState();
  assert.deepEqual(state.goalSets.at(-1), { threadId: running.threadId, status: "paused", origin: "user" });
  assert.ok(state.lastInterrupt);

  const turnsAfterCancel = readFakeState().goalTurns;
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(readFakeState().goalTurns, turnsAfterCancel);
});

test("--goal checks its budget and needs an objective", () => {
  const { repo, env } = setUp("goal-run");

  const badBudget = run("node", [SCRIPT, "task", "--goal-budget", "lots", "ship it"], { cwd: repo, env });
  assert.notEqual(badBudget.status, 0);
  assert.match(badBudget.stderr, /--goal-budget takes a positive number of tokens, such as 200000, 200k or 1\.5m; got "lots"\./);

  const noObjective = run("node", [SCRIPT, "task", "--goal", "--resume"], { cwd: repo, env });
  assert.notEqual(noObjective.status, 0);
  assert.match(noObjective.stderr, /--goal needs an objective/);
});

test("--goal takes an objective of 4,000 characters, counted the way Codex counts them", () => {
  const { repo, env, readFakeState } = setUp("goal-run");
  // 4,000 characters, though more than 4,000 UTF-16 units: Codex counts characters.
  const objective = `${"가".repeat(3990)}${"😀".repeat(10)}`;
  assert.equal([...objective].length, 4000);
  assert.ok(objective.length > 4000);

  const result = run("node", [SCRIPT, "task", "--goal", "--json", objective], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().goalSets[0].objective, objective);
});

test("--goal refuses a longer objective before anything starts", () => {
  const { repo, env, readFakeState } = setUp("goal-run");
  const objective = "x".repeat(4001);

  const foreground = run("node", [SCRIPT, "task", "--goal", objective], { cwd: repo, env });
  assert.notEqual(foreground.status, 0);
  assert.match(foreground.stderr, /A goal's objective can be at most 4,000 characters, and this one has 4,001\. Shorten it, or put the details in a file the objective names\./);

  const background = run("node", [SCRIPT, "task", "--background", "--goal-budget", "200k", objective], { cwd: repo, env });
  assert.notEqual(background.status, 0);
  assert.match(background.stderr, /at most 4,000 characters/);

  // No job was created and no turn was started for it.
  const status = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual([...status.running, ...status.recent], []);
  assert.equal(status.latestFinished, null);
  let fakeState = {};
  try {
    fakeState = readFakeState();
  } catch {
    // The fake Codex was never asked anything.
  }
  assert.equal(fakeState.turnStartCount, undefined);
});

test("a goal Codex refuses after the turn started stops that turn", () => {
  const { repo, env, readFakeState } = setUp("goal-slow");
  const result = run("node", [SCRIPT, "task", "--goal", "ship it"], { cwd: repo, env: { ...env, FAKE_CODEX_GOAL_SET_FAILS: "1" } });
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /Codex did not accept the goal \(goals are disabled by your Codex requirements\)\..*thread thr_1, turn turn_1 was stopped\. Run the task without --goal, or fix what the message names\./
  );
  const state = readFakeState();
  assert.deepEqual(state.interrupts, [{ threadId: state.lastTurnStart.threadId, turnId: state.lastTurnStart.turnId }]);
  // The turn did not go on as a plain task nobody follows.
  assert.equal(state.goalTurns, undefined);
});

for (const [lookup, status] of [["", "still running"], ["other", "status unknown"]]) {
  test(`a rejected goal and interrupt report the unconfirmed turn (${status})`, () => {
    const { repo, env, readFakeState } = setUp("goal-slow");
    const result = run("node", [SCRIPT, "task", "--goal", "ship it"], {
      cwd: repo,
      env: { ...env, FAKE_CODEX_GOAL_SET_FAILS: "1", FAKE_CODEX_INTERRUPT_FAILS: "1", FAKE_CODEX_TURN_LOOKUP: lookup }
    });
    assert.notEqual(result.status, 0);
    const { threadId, turnId } = readFakeState().lastTurnStart;
    const { latestFinished } = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout);
    assert.ok(result.stderr.includes(latestFinished.id), result.stderr);
    assert.ok(result.stderr.includes(`thread ${threadId}, turn ${turnId} (${status})`), result.stderr);
    assert.match(result.stderr, /interrupt refused/);
    assert.match(result.stderr, /could not confirm/i);
    assert.doesNotMatch(result.stderr, /was stopped|Run the task without --goal/);
  });
}
