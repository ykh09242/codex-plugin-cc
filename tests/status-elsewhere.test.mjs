import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function initRepo(name) {
  const repo = path.join(makeTempDir(), name);
  fs.mkdirSync(repo);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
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

function startSlowTask(repo, env, prompt) {
  const launched = run("node", [SCRIPT, "task", "--background", "--json", prompt], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  return JSON.parse(launched.stdout).jobId;
}

function waitUntilRunning(repo, env, jobId) {
  return waitFor(() => JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job.status === "running");
}

test("status shows what runs in other repositories and other sessions", async () => {
  const here = initRepo("app-here");
  const other = initRepo("app-other");
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-slow-task");
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-me" };
  const otherSessionEnv = { ...env, CODEX_COMPANION_SESSION_ID: "sess-other" };

  const quiet = run("node", [SCRIPT, "status"], { cwd: here, env });
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stdout, /Also running/);
  assert.doesNotMatch(quiet.stdout, /other repositor/);

  const elsewhereJob = startSlowTask(other, env, "slow work in the other repository");
  const otherSessionJob = startSlowTask(here, otherSessionEnv, "slow work from another session");
  await waitUntilRunning(other, env, elsewhereJob);
  await waitUntilRunning(here, otherSessionEnv, otherSessionJob);

  const report = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: here, env }).stdout);
  assert.deepEqual(report.running, []);
  assert.deepEqual(
    report.elsewhere.active.map((job) => [job.id, job.otherSession, path.basename(job.workspaceRoot)]).sort(),
    [
      [elsewhereJob, false, "app-other"],
      [otherSessionJob, true, "app-here"]
    ].sort()
  );
  assert.equal(report.elsewhere.otherWorkspaceCount, 1);
  assert.equal(report.elsewhere.otherJobCount, 1);

  const text = run("node", [SCRIPT, "status"], { cwd: here, env }).stdout;
  assert.match(text, /Also running:\n\| Where \| Job \| Kind \| Status \| Elapsed \| Summary \|/);
  assert.match(text, new RegExp(`\\| app-other \\| ${elsewhereJob} \\| rescue \\| running \\|`));
  assert.match(text, new RegExp(`\\| this repository \\(another session\\) \\| ${otherSessionJob} \\| rescue \\| running \\|`));
  assert.match(text, /1 other repository has 1 Codex job: `\/codex:status --all-workspaces` lists them\./);

  // The ids work from here, as the hint says.
  run("node", [SCRIPT, "cancel", elsewhereJob], { cwd: here, env });
  run("node", [SCRIPT, "cancel", otherSessionJob], { cwd: here, env: otherSessionEnv });
  const after = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: here, env }).stdout);
  assert.deepEqual(after.elsewhere.active, []);
});
