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
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-permissions" };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

test("--permissions starts the thread under the profile instead of a sandbox mode", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--write", "--permissions", "docs-only", "update the docs"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const start = readFakeState().lastThreadStart;
  assert.equal(start.permissions, "docs-only");
  assert.equal(start.sandbox, null);
});

test("a built-in profile can be named without its colon", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--permissions", "workspace", "fix it"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().lastThreadStart.permissions, ":workspace");
});

test("a partial profile list cannot authorize a built-in alias with a later namesake", () => {
  const { repo, env, readFakeState } = setUp("long-permission-list");
  const result = run("node", [SCRIPT, "task", "--permissions", "workspace", "fix it"], { cwd: repo, env });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /incomplete list for permissionProfile\/list/);
  assert.equal(readFakeState().lastThreadStart, undefined);
});

test("--permissions applies when resuming a thread", () => {
  const { repo, env, readFakeState } = setUp();
  assert.equal(run("node", [SCRIPT, "task", "look around"], { cwd: repo, env }).status, 0);
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--permissions", ":workspace", "now fix it"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  const resume = readFakeState().lastThreadResume;
  assert.equal(resume.permissions, ":workspace");
  assert.equal(resume.sandbox, null);
});

test("an unknown or disallowed profile fails before Codex starts a thread", () => {
  const { repo, env, readFakeState } = setUp();
  const unknown = run("node", [SCRIPT, "task", "--permissions", "nope", "fix it"], { cwd: repo, env });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown permission profile "nope"\. Codex offers: :read-only, :workspace, :danger-full-access, docs-only, locked\./);
  const locked = run("node", [SCRIPT, "task", "--permissions", "locked", "fix it"], { cwd: repo, env });
  assert.notEqual(locked.status, 0);
  assert.match(locked.stderr, /Permission profile "locked" is not allowed by your Codex requirements\./);
  assert.equal(readFakeState().lastThreadStart, undefined);
});

test("when Codex cannot list profiles the name goes through unchecked", () => {
  const { repo, env, readFakeState } = setUp("permission-list-unsupported");
  const result = run("node", [SCRIPT, "task", "--permissions", "custom", "fix it"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().lastThreadStart.permissions, "custom");
});

test("--permissions refuses the flags that change the sandbox", () => {
  const { repo, env } = setUp();
  const withSandbox = run("node", [SCRIPT, "task", "--permissions", ":workspace", "--sandbox", "workspace-write", "fix it"], { cwd: repo, env });
  assert.notEqual(withSandbox.status, 0);
  assert.match(withSandbox.stderr, /Pass --permissions or --sandbox, not both\./);
  const withNetwork = run("node", [SCRIPT, "task", "--permissions", ":workspace", "--network", "--allow-git", "fix it"], { cwd: repo, env });
  assert.notEqual(withNetwork.status, 0);
  assert.match(withNetwork.stderr, /so --network and --allow-git would change nothing\./);
});

test("the job records the profile and status shows it", () => {
  const { repo, env } = setUp();
  const launched = run("node", [SCRIPT, "task", "--json", "--permissions", ":read-only", "--write", "look around"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const status = run("node", [SCRIPT, "status", "--json"], { cwd: repo, env });
  const job = JSON.parse(status.stdout).latestFinished;
  assert.equal(job.permissions, ":read-only");
  assert.equal(job.write, false);
  const details = run("node", [SCRIPT, "status", job.id], { cwd: repo, env });
  assert.match(details.stdout, /Permissions: :read-only/);
});
