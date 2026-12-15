import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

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

async function waitFor(predicate, timeoutMs = 15000) {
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
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

async function startJob(behavior, extraEnv = {}) {
  const repo = initRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-steer-settings", ...extraEnv };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const jobId = JSON.parse(launched.stdout).jobId;
  const running = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });
  return { repo, env, jobId, running, readFakeState };
}

test("steer changes the model, effort and speed of the running turn and the job reports them", async () => {
  // The turn runs until this file exists: the change reaches it while it runs, and the job is
  // seen reporting the change before the turn ends, however long the commands take.
  const releaseFile = path.join(makeTempDir(), "release-turn");
  const { repo, env, jobId, running, readFakeState } = await startJob("interruptible-slow-task", { FAKE_CODEX_TURN_RELEASE: releaseFile });

  const changed = run("node", [SCRIPT, "steer", "--model", "gpt-6.2-astra", "--effort", "high", "--speed", "fast"], { cwd: repo, env });
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, new RegExp(`Changed for ${jobId}: model gpt-6\\.2-astra, effort high, fast speed\\.`));
  assert.match(changed.stdout, /Codex uses them from the running turn's next step/);
  assert.doesNotMatch(changed.stdout, /Sent to/);

  const expected = { model: "gpt-6.2-astra", effort: "high", serviceTier: "priority" };
  const state = readFakeState();
  assert.deepEqual(state.turnSettingsUpdates, [{ threadId: running.threadId, turnId: running.turnId, changed: expected, applied: true }]);
  assert.deepEqual(state.threadSettingsUpdates, [{ threadId: running.threadId, changed: expected }]);
  assert.equal(state.steers, undefined);

  // The running job hears of the change and reports it right away, and again when it ends.
  await waitFor(() =>
    fs.readFileSync(running.logFile, "utf8").includes("Settings changed by user for the running turn: model gpt-6.2-astra, effort high, fast speed.")
  );
  const live = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.model === "gpt-6.2-astra" ? job : null;
  });
  assert.equal(live.status, "running");
  assert.equal(live.effort, "high");
  assert.equal(live.speed, "fast");

  fs.writeFileSync(releaseFile, "");
  const done = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  });
  assert.equal(done.model, "gpt-6.2-astra");
  assert.equal(done.effort, "high");
  assert.equal(done.speed, "fast");
});

test("steer checks a settings change against the model catalog before making it", async () => {
  const { repo, env, jobId, readFakeState } = await startJob("interruptible-long-task");

  const unknownModel = run("node", [SCRIPT, "steer", jobId, "--model", "gpt-9-nova"], { cwd: repo, env });
  assert.notEqual(unknownModel.status, 0);
  assert.match(unknownModel.stderr, /Codex does not offer the model "gpt-9-nova"/);

  const wrongEffort = run("node", [SCRIPT, "steer", jobId, "--model", "gpt-6-luna", "--effort", "minimal"], { cwd: repo, env });
  assert.notEqual(wrongEffort.status, 0);
  assert.match(wrongEffort.stderr, /gpt-6-luna does not take the "minimal" reasoning effort/);

  const wrongSpeed = run("node", [SCRIPT, "steer", jobId, "--speed", "warp"], { cwd: repo, env });
  assert.notEqual(wrongSpeed.status, 0);
  assert.match(wrongSpeed.stderr, /gpt-6\.2-sol has no "warp" speed/);

  const badEffort = run("node", [SCRIPT, "steer", jobId, "--effort", "huge"], { cwd: repo, env });
  assert.notEqual(badEffort.status, 0);
  assert.match(badEffort.stderr, /gpt-6\.2-sol does not take the "huge" reasoning effort\. It takes: low, medium, high, xhigh, max, ultra\./);

  const queueAlone = run("node", [SCRIPT, "steer", jobId, "--queue", "--effort", "high"], { cwd: repo, env });
  assert.notEqual(queueAlone.status, 0);
  assert.match(queueAlone.stderr, /--queue needs a message/);

  const nothing = run("node", [SCRIPT, "steer", jobId], { cwd: repo, env });
  assert.notEqual(nothing.status, 0);
  assert.match(nothing.stderr, /or change its model, effort or speed with --model, --effort or --speed/);

  const state = readFakeState();
  assert.equal(state.turnSettingsUpdates, undefined);
  assert.equal(state.threadSettingsUpdates, undefined);

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("steer sets the next turns when Codex keeps the running turn's settings, and still sends a message", async () => {
  const { repo, env, jobId, running, readFakeState } = await startJob("interruptible-long-task", {
    FAKE_CODEX_STEP_SWITCHING: "off"
  });

  const changed = run("node", [SCRIPT, "steer", jobId, "--effort", "low", "--speed", "standard", "keep", "it", "short", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(changed.status, 0, changed.stderr);
  const payload = JSON.parse(changed.stdout);
  assert.deepEqual(payload, {
    jobId,
    threadId: running.threadId,
    turnId: running.turnId,
    message: "keep it short",
    sent: true,
    settings: {
      effort: "low",
      speed: "standard",
      runningTurn: "notApplied",
      runningTurnDetail:
        "Codex changes a turn that is already running only when its step_model_switching feature (under development) is on",
      nextTurns: "applied"
    }
  });

  // Codex's default tier is cleared rather than named.
  const state = readFakeState();
  assert.equal(state.turnSettingsUpdates, undefined);
  assert.deepEqual(state.threadSettingsUpdates, [{ threadId: running.threadId, changed: { effort: "low", serviceTier: null } }]);
  assert.deepEqual(state.steers, [{ threadId: running.threadId, turnId: running.turnId, text: "keep it short" }]);

  const text = run("node", [SCRIPT, "steer", jobId, "--model", "gpt-6.2-astra"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /The running turn keeps its settings \(Codex changes a turn that is already running only when its step_model_switching feature \(under development\) is on\); Codex uses the new ones from the next turn it starts\./);
  assert.match(text.stdout, new RegExp(`This job runs one turn, so they reach Codex with a follow-up: /codex:steer ${jobId} --queue <message>`));

  await waitFor(() => fs.readFileSync(running.logFile, "utf8").includes("Settings changed by user for the turns Codex starts next: model gpt-6.2-astra."));
  assert.match(fs.readFileSync(running.logFile, "utf8"), /Settings changed by user for the turns Codex starts next: effort low, standard speed\./);
  // The turn that is running was not changed, so the job still reports what it runs with.
  assert.equal(readJob(repo, env, jobId).model, running.model);

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("a change that reaches the running turn but not the next turns is reported as that", async () => {
  const { repo, env, jobId, readFakeState } = await startJob("interruptible-long-task", { FAKE_CODEX_THREAD_SETTINGS_FAIL: "1" });

  const changed = run("node", [SCRIPT, "steer", jobId, "--model", "gpt-6.2-astra", "--json"], { cwd: repo, env });
  assert.equal(changed.status, 0, changed.stderr);
  assert.deepEqual(JSON.parse(changed.stdout).settings, {
    model: "gpt-6.2-astra",
    runningTurn: "applied",
    nextTurns: "notApplied",
    nextTurnsDetail: "failed to persist thread settings"
  });
  assert.equal(readFakeState().turnSettingsUpdates.length, 1);
  assert.equal(readFakeState().threadSettingsUpdates, undefined);

  // The job runs on the new model from here, and says so.
  const live = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.model === "gpt-6.2-astra" ? job : null;
  });
  assert.match(fs.readFileSync(live.logFile, "utf8"), /Settings changed by user for the running turn: model gpt-6\.2-astra\./);

  const text = run("node", [SCRIPT, "steer", jobId, "--effort", "high"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(
    text.stdout,
    /Codex uses them from the running turn's next step\. The turns it starts after this one keep the earlier settings \(failed to persist thread settings\); send the change again to set those too\./
  );

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("a follow-up goes back to the thread's model, effort and speed after a turn-only change", async () => {
  const releaseFile = path.join(makeTempDir(), "release-turn");
  const { repo, env, jobId, running } = await startJob("queue-task", {
    FAKE_CODEX_THREAD_SETTINGS_FAIL: "1",
    FAKE_CODEX_TURN_RELEASE: releaseFile
  });
  const changed = run("node", [
    SCRIPT, "steer", jobId, "--model", "gpt-6.2-astra", "--effort", "high", "--speed", "fast", "--queue", "update the docs"
  ], { cwd: repo, env });
  assert.equal(changed.status, 0, changed.stderr);
  await waitFor(() => {
    const live = readJob(repo, env, jobId);
    return live.model === "gpt-6.2-astra" && live.effort === "high" && live.speed === "fast";
  });
  fs.writeFileSync(releaseFile, "");
  const done = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  });
  const stored = JSON.parse(run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env }).stdout).storedJob;
  assert.equal(stored.result.rawOutput, "Follow-up handled: update the docs");
  for (const field of ["model", "effort", "speed"]) {
    assert.equal(done[field] ?? null, running[field] ?? null, `job.${field}`);
    assert.equal(stored.result[field] ?? null, running[field] ?? null, `result.${field}`);
  }
  assert.equal(stored.result.nextTurnSettings, undefined);
});

test("a change that only reaches the next turns leaves the job on the settings its turn ran with", async () => {
  // The turn runs until this file exists, so the change is made while it runs.
  const releaseFile = path.join(makeTempDir(), "release-turn");
  const { repo, env, jobId, running } = await startJob("queue-task", { FAKE_CODEX_STEP_SWITCHING: "off", FAKE_CODEX_TURN_RELEASE: releaseFile });

  const changed = run("node", [SCRIPT, "steer", jobId, "--model", "gpt-6.2-astra", "--effort", "high"], { cwd: repo, env });
  assert.equal(changed.status, 0, changed.stderr);

  fs.writeFileSync(releaseFile, "");
  const done = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  });
  // The one turn the job ran kept its model: reporting the new one would misstate the run.
  assert.equal(done.model, running.model);
  assert.notEqual(done.model, "gpt-6.2-astra");
  const stored = JSON.parse(run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env }).stdout).storedJob;
  assert.deepEqual(stored.result.nextTurnSettings, { model: "gpt-6.2-astra", effort: "high" });
  const text = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(
    text.stdout,
    /This run's last turn kept its settings; the next turn on this thread \(\/codex:rescue --resume\) uses the ones set with \/codex:steer: model gpt-6\.2-astra, effort high\./
  );
});

test("a change for the next turns takes effect in the job's follow-up turn", async () => {
  // The turn runs until this file exists, so the change and the message reach it while it runs.
  const releaseFile = path.join(makeTempDir(), "release-turn");
  const { repo, env, jobId } = await startJob("queue-task", { FAKE_CODEX_STEP_SWITCHING: "off", FAKE_CODEX_TURN_RELEASE: releaseFile });

  const changed = run("node", [SCRIPT, "steer", jobId, "--model", "gpt-6.2-astra", "--queue", "then", "update", "the", "docs"], { cwd: repo, env });
  assert.equal(changed.status, 0, changed.stderr);

  fs.writeFileSync(releaseFile, "");
  const done = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  });
  assert.equal(done.model, "gpt-6.2-astra");
  assert.match(fs.readFileSync(done.logFile, "utf8"), /This turn runs with the settings changed earlier: model gpt-6\.2-astra\./);
  const stored = JSON.parse(run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env }).stdout).storedJob;
  assert.equal(stored.result.nextTurnSettings, undefined);
});
