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

function lastJob(repo, env) {
  return JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout).job;
}

test("--speed picks the model's service tier for that turn and shows it", () => {
  const { repo, env, readFakeState } = setUp();

  const fast = run("node", [SCRIPT, "task", "--speed", "fast", "fix it"], { cwd: repo, env });
  assert.equal(fast.status, 0, fast.stderr);
  assert.equal(readFakeState().lastTurnStart.serviceTierForTurn, "priority");
  assert.equal(readFakeState().lastTurnStart.serviceTier, null);
  const job = lastJob(repo, env);
  assert.equal(job.speed, "fast");
  assert.match(run("node", [SCRIPT, "status", job.id], { cwd: repo, env }).stdout, /\n {2}Model: gpt-6\.2-sol, fast speed\n/);
  assert.match(run("node", [SCRIPT, "result", job.id], { cwd: repo, env }).stdout, /\nModel: gpt-6\.2-sol, fast speed\n/);

  const other = run("node", [SCRIPT, "task", "--speed", "Ultrafast", "fix it"], { cwd: repo, env });
  assert.equal(other.status, 0, other.stderr);
  assert.equal(readFakeState().lastTurnStart.serviceTierForTurn, "ultrafast");

  const standard = run("node", [SCRIPT, "task", "--speed", "standard", "fix it"], { cwd: repo, env });
  assert.equal(standard.status, 0, standard.stderr);
  assert.equal(readFakeState().lastTurnStart.serviceTierForTurn, "default");
  assert.equal(lastJob(repo, env).speed, "standard");

  const plain = run("node", [SCRIPT, "task", "fix it"], { cwd: repo, env });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(readFakeState().lastTurnStart.serviceTierForTurn, null);
  assert.equal(lastJob(repo, env).speed, undefined);
});

test("--speed stops before the run when the model has no such speed", () => {
  const { repo, env, readFakeState } = setUp();

  const missing = run("node", [SCRIPT, "task", "--model", "gpt-6-astra", "--speed", "fast", "fix it"], { cwd: repo, env });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /gpt-6-astra has no "fast" speed\. It offers: standard\./);
  assert.equal(readFakeState().lastTurnStart, undefined);

  const malformed = run("node", [SCRIPT, "task", "--speed", "2x!", "fix it"], { cwd: repo, env });
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /--speed takes a speed name such as fast or standard; got "2x!"\./);
});

test("a model that runs fast by default shows it without --speed", () => {
  const { repo, env, readFakeState } = setUp("default-fast-tier");

  const result = run("node", [SCRIPT, "task", "fix it"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().lastTurnStart.serviceTierForTurn, null);
  assert.equal(lastJob(repo, env).speed, "fast");
});

test("a goal keeps its speed on the thread for the turns Codex starts itself", () => {
  const { repo, env, readFakeState } = setUp("goal-run");

  const result = run("node", [SCRIPT, "task", "--goal", "--speed", "fast", "ship it"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().lastTurnStart.serviceTier, "priority");
  assert.equal(readFakeState().lastTurnStart.serviceTierForTurn, null);
});

test("--speed passes through unchecked for another model provider, and setup lists speeds", () => {
  const custom = setUp("custom-provider");
  const result = run("node", [SCRIPT, "task", "--speed", "fast", "fix it"], { cwd: custom.repo, env: custom.env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(custom.readFakeState().lastTurnStart.serviceTierForTurn, "priority");

  const { repo, env } = setUp();
  const setup = run("node", [SCRIPT, "setup"], { cwd: repo, env });
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(setup.stdout, /- gpt-6\.2-sol \(default\): [^\n]*; speeds: standard, fast, ultrafast\n/);
  assert.match(setup.stdout, /- gpt-6-astra: low\*, medium, high, xhigh, max, ultra\n/);
});
