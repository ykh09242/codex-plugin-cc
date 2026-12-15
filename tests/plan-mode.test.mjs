import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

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
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-plan-mode" };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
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

test("--plan runs a read-only turn in plan mode and returns the proposed plan", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--plan", "fix the parser"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /^Explored the parser before planning\.\n\n# Fix the parser\n\n1\. Guard the empty input\.\n2\. Add a regression test\.\n/
  );
  const state = readFakeState();
  assert.equal(state.lastThreadStart.sandbox, "read-only");
  assert.deepEqual(state.lastTurnStart.collaborationMode, {
    mode: "plan",
    settings: { model: "gpt-6.2-sol", reasoning_effort: null, developer_instructions: null }
  });

  const planJob = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout).job;
  assert.ok(result.stdout.includes(`/codex:rescue --resume ${planJob.id} --write <go ahead, or what to change>.`));
  const other = run("node", [SCRIPT, "task", "--fresh", "review the docs"], { cwd: repo, env });
  assert.equal(other.status, 0, other.stderr);
  assert.notEqual(readFakeState().lastTurnStart.threadId, planJob.threadId);

  // Use the continuation shown by the saved result after another job has finished.
  const saved = run("node", [SCRIPT, "result", planJob.id], { cwd: repo, env });
  assert.equal(saved.status, 0, saved.stderr);
  const command = saved.stdout.match(/\/codex:rescue (--resume task-[a-z0-9-]+ --write) <go ahead, or what to change>/i)?.[1];
  assert.ok(command, saved.stdout);
  const resumed = run("node", [SCRIPT, "task", ...command.split(" "), "go ahead"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /Handled the requested task\./);
  assert.doesNotMatch(resumed.stdout, /To carry out this plan/);
  assert.equal(readFakeState().lastThreadResume.threadId, planJob.threadId);
  assert.equal(readFakeState().lastTurnStart.collaborationMode.mode, "default");

  // Once out of plan mode, later runs leave the mode alone.
  const again = run("node", [SCRIPT, "task", "--resume-last", "--write", "follow up"], { cwd: repo, env });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFakeState().lastTurnStart.collaborationMode, null);
});

test("--plan keeps the run's reasoning effort and refuses --goal", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--plan", "--effort", "high", "fix the parser"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().lastTurnStart.collaborationMode.settings.reasoning_effort, "high");

  const withGoal = run("node", [SCRIPT, "task", "--plan", "--goal", "fix the parser"], { cwd: repo, env });
  assert.notEqual(withGoal.status, 0);
  assert.match(withGoal.stderr, /--plan only plans, so it cannot work toward a --goal/);
});

test("a background planning job shows its mode, keeps the plan, and a fork of it leaves plan mode", async () => {
  const { repo, env, readFakeState } = setUp();
  const launched = run("node", [SCRIPT, "task", "--background", "--plan", "--json", "fix the parser"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job.status === "completed");

  const status = run("node", [SCRIPT, "status", jobId], { cwd: repo, env });
  assert.match(status.stdout, /Mode: plan \(Codex proposes a plan and edits nothing\)/);
  const stored = JSON.parse(run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env }).stdout);
  assert.match(stored.storedJob.result.proposedPlan, /^# Fix the parser/);
  const rendered = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(rendered.stdout, /# Fix the parser/);
  assert.ok(rendered.stdout.includes(`/codex:rescue --resume ${jobId} --write <go ahead, or what to change>.`));

  const forked = run("node", [SCRIPT, "task", "--fork", "--write", "implement it in the caller instead"], { cwd: repo, env });
  assert.equal(forked.status, 0, forked.stderr);
  assert.equal(readFakeState().lastTurnStart.collaborationMode.mode, "default");
});
