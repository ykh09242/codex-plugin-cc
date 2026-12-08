import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { declineServerRequest } from "../plugins/codex/scripts/lib/app-server.mjs";
import { buildSandboxOverride } from "../plugins/codex/scripts/lib/codex.mjs";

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

test("buildSandboxOverride widens the thread's own policy and keeps its settings", () => {
  const workspace = { type: "workspaceWrite", writableRoots: ["/extra"], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: false };
  assert.equal(buildSandboxOverride(workspace, {}), null);
  assert.deepEqual(buildSandboxOverride(workspace, { network: true }), { ...workspace, networkAccess: true });
  assert.deepEqual(buildSandboxOverride(workspace, { writableRoots: ["/repo/.git", "/extra"] }), {
    ...workspace,
    writableRoots: ["/extra", "/repo/.git"]
  });
  assert.deepEqual(buildSandboxOverride({ type: "readOnly", networkAccess: false }, { network: true }), { type: "readOnly", networkAccess: true });
  assert.throws(() => buildSandboxOverride({ type: "readOnly", networkAccess: false }, { writableRoots: ["/repo/.git"] }), /readOnly sandbox/);
  assert.equal(buildSandboxOverride({ type: "dangerFullAccess" }, { network: true }), null);
});

test("declineServerRequest answers requests meant for a person with a refusal", () => {
  assert.deepEqual(declineServerRequest("item/commandExecution/requestApproval"), { decision: "decline" });
  assert.deepEqual(declineServerRequest("item/fileChange/requestApproval"), { decision: "decline" });
  assert.deepEqual(declineServerRequest("item/permissions/requestApproval"), { permissions: {}, scope: "turn" });
  assert.deepEqual(declineServerRequest("mcpServer/elicitation/request"), { action: "decline", content: null, _meta: null });
  assert.deepEqual(declineServerRequest("item/tool/requestUserInput"), { answers: {} });
  assert.equal(declineServerRequest("item/tool/call"), null);
});

test("--network opens the network and keeps the rest of the sandbox", () => {
  const { repo, env, readFakeState } = setUp();
  const write = run("node", [SCRIPT, "task", "--write", "--network", "install the deps"], { cwd: repo, env });
  assert.equal(write.status, 0, write.stderr);
  assert.deepEqual(readFakeState().lastTurnStart.sandboxPolicy, {
    type: "workspaceWrite",
    writableRoots: ["/configured/extra"],
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false
  });
  assert.equal(readFakeState().lastThreadStart.approvalPolicy, "never");

  const readOnly = run("node", [SCRIPT, "task", "--network", "check the docs site"], { cwd: repo, env });
  assert.equal(readOnly.status, 0, readOnly.stderr);
  assert.deepEqual(readFakeState().lastTurnStart.sandboxPolicy, { type: "readOnly", networkAccess: true });

  const plain = run("node", [SCRIPT, "task", "--write", "fix it"], { cwd: repo, env });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(readFakeState().lastTurnStart.sandboxPolicy, null);
});

test("--allow-git makes the repository's git directories writable, worktrees included", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--write", "--allow-git", "commit the fix"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const policy = readFakeState().lastTurnStart.sandboxPolicy;
  assert.equal(policy.networkAccess, false);
  assert.deepEqual(policy.writableRoots, ["/configured/extra", fs.realpathSync.native(path.join(repo, ".git"))]);

  const worktree = path.join(makeTempDir(), "wt");
  run("git", ["worktree", "add", "-b", "feature", worktree], { cwd: repo });
  const fromWorktree = run("node", [SCRIPT, "task", "--write", "--allow-git", "commit the fix"], { cwd: worktree, env });
  assert.equal(fromWorktree.status, 0, fromWorktree.stderr);
  assert.deepEqual(readFakeState().lastTurnStart.sandboxPolicy.writableRoots, [
    "/configured/extra",
    fs.realpathSync.native(path.join(repo, ".git", "worktrees", "wt")),
    fs.realpathSync.native(path.join(repo, ".git"))
  ]);
});

test("access flags that cannot apply are rejected before anything runs", () => {
  const { repo, env } = setUp();
  const full = run("node", [SCRIPT, "task", "--sandbox", "danger-full-access", "--network", "--auto-review", "x"], { cwd: repo, env });
  assert.equal(full.status, 1);
  assert.match(full.stderr, /already lifts every restriction, so --network and --auto-review would change nothing/);

  const readOnlyGit = run("node", [SCRIPT, "task", "--allow-git", "x"], { cwd: repo, env });
  assert.equal(readOnlyGit.status, 1);
  assert.match(readOnlyGit.stderr, /--allow-git lets Codex write the repository's \.git, which a read-only run cannot/);
});

test("--auto-review routes Codex's requests to the reviewer and lists its decisions", () => {
  const { repo, env, readFakeState } = setUp("auto-review-escalation");
  const result = run("node", [SCRIPT, "task", "--write", "--auto-review", "--json", "commit and share"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const fakeState = readFakeState();
  assert.equal(fakeState.lastThreadStart.approvalPolicy, "on-request");
  assert.equal(fakeState.lastThreadStart.approvalsReviewer, "auto_review");
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.autoReviews, [
    { status: "approved", riskLevel: "low", action: "git commit -am fix", rationale: "A local commit the user asked for." },
    {
      status: "denied",
      riskLevel: "high",
      action: "network access to paste.example:443",
      rationale: "Automatic approval review denied (risk: high): Sends the repository to an unknown host."
    }
  ]);
  // The reviewer's verdicts are decisions, not warnings.
  assert.deepEqual(payload.warnings, []);

  const text = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(
    text.stdout,
    /Auto-review decisions:\n- approved, low risk: git commit -am fix\n  A local commit the user asked for\.\n- denied, high risk: network access to paste\.example:443\n/
  );

  const status = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(status.latestFinished.access, ["autoReview"]);
});

test("an approval request Codex sends mid-run is declined instead of failing the request", () => {
  const { repo, env, readFakeState } = setUp("asks-approval");
  const result = run("node", [SCRIPT, "task", "--write", "fetch the page"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFakeState().serverRequestResponses, [{ result: { decision: "decline" }, error: null }]);
});

test("a background task keeps its access flags", async () => {
  const { repo, env, readFakeState } = setUp();
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--network", "--json", "install the deps"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => {
    const status = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout);
    return status.job.status === "completed";
  });
  assert.equal(readFakeState().lastTurnStart.sandboxPolicy.networkAccess, true);
});
