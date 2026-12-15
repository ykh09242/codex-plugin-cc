// The stop-time review gate and review targets.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import { collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import { SCRIPT, STOP_HOOK, SESSION_HOOK, initCommittedRepo, runStopHook, countGateTurns, repoWithTwoCommits } from "./runtime-helpers.mjs";

test("stop hook reviews with the configured model and effort through a prompt file", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const setup = run(
    "node",
    [SCRIPT, "setup", "--enable-review-gate", "--review-gate-model", "gpt-6-luna", "--review-gate-effort", "low", "--json"],
    { cwd: repo, env: buildEnv(binDir) }
  );
  assert.equal(setup.status, 0, setup.stderr);
  const report = JSON.parse(setup.stdout);
  assert.deepEqual(report.reviewGate, { enabled: true, model: "gpt-6-luna", effort: "low", maxBlocks: 3 });

  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  const blocked = runStopHook(repo, binDir, { last_assistant_message: "Updated the README." });
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).decision, "block");

  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.lastTurnStart.model, "gpt-6-luna");
  assert.equal(fakeState.lastTurnStart.effort, "low");
  assert.match(fakeState.lastTurnStart.prompt, /Only review the work from the previous Claude turn/);
  assert.match(fakeState.lastTurnStart.prompt, /Updated the README\./);

  const cleared = run(
    "node",
    [SCRIPT, "setup", "--review-gate-model", "default", "--review-gate-effort", "default", "--json"],
    { cwd: repo, env: buildEnv(binDir) }
  );
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.deepEqual(JSON.parse(cleared.stdout).reviewGate, { enabled: true, model: null, effort: null, maxBlocks: 3 });

  const text = run("node", [SCRIPT, "setup"], { cwd: repo, env: buildEnv(binDir) });
  assert.match(text.stdout, /review gate: enabled \(model default, effort default, allows the stop after 3 blocks in a row\)/);
});

test("setup rejects invalid review gate values without changing anything", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const badEffort = run("node", [SCRIPT, "setup", "--enable-review-gate", "--review-gate-effort", "huge", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(badEffort.status, 1);
  assert.match(badEffort.stderr, /Unsupported reasoning effort "huge"/);

  const badCap = run("node", [SCRIPT, "setup", "--review-gate-max-blocks", "-1", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(badCap.status, 1);
  assert.match(badCap.stderr, /Invalid --review-gate-max-blocks/);

  const report = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: repo, env: buildEnv(binDir) }).stdout);
  assert.equal(report.reviewGateEnabled, false);
});

test("stop hook skips the Codex review when nothing changed since its last review", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env: buildEnv(binDir) });

  fs.writeFileSync(path.join(repo, "app.js"), "export const value = 1;\n");
  const first = runStopHook(repo, binDir, {});
  assert.equal(JSON.parse(first.stdout).decision, "block");
  const turnsAfterFirst = countGateTurns(binDir);

  // Claude answered without editing anything: no new review, no block.
  const unchanged = runStopHook(repo, binDir, { stop_hook_active: true });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.equal(unchanged.stdout.trim(), "");
  assert.match(unchanged.stderr, /skipped: nothing in the working tree changed since the last review/);
  assert.equal(countGateTurns(binDir), turnsAfterFirst);

  // Editing the untracked file again is a change, even though git status looks the same.
  fs.writeFileSync(path.join(repo, "app.js"), "export const value = 2; // a longer edit\n");
  const edited = runStopHook(repo, binDir, { stop_hook_active: true });
  assert.equal(JSON.parse(edited.stdout).decision, "block");
  assert.equal(countGateTurns(binDir), turnsAfterFirst + 1);

  // So is a commit that leaves the tree clean.
  run("git", ["add", "app.js"], { cwd: repo });
  run("git", ["commit", "-m", "add app"], { cwd: repo });
  const committed = runStopHook(repo, binDir, {});
  assert.equal(JSON.parse(committed.stdout).decision, "block");
  assert.equal(countGateTurns(binDir), turnsAfterFirst + 2);
});

test("stop hook announces each already-running job of the session once", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const state = resolveStateDir(repo);
  fs.mkdirSync(state, { recursive: true });
  const logFile = path.join(state, "active.log");
  fs.writeFileSync(logFile, "running\n");
  const jobs = ["older", "newer", "other"].map((id, index) => ({
    id, jobClass: "task", status: "running", sessionId: id === "other" ? "elsewhere" : "sess-gate",
    logFile, createdAt: new Date(1000 * index).toISOString(), updatedAt: new Date(1000 * index).toISOString()
  }));
  fs.writeFileSync(path.join(state, "state.json"), JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs }));
  const stop = () => {
    const result = runStopHook(repo, binDir, {});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.match(JSON.parse(stop()).systemMessage, /cancel newer/);
  assert.match(JSON.parse(stop()).systemMessage, /cancel older/);
  assert.equal(stop(), "");
});

test("stop hook reviews another edit inside an already dirty gitlink", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const nested = path.join(repo, "lib");
  fs.mkdirSync(nested);
  initGitRepo(nested);
  const file = path.join(nested, "file.txt");
  fs.writeFileSync(file, "initial\n");
  for (const cwd of [nested, repo]) {
    assert.equal(run("git", ["add", "."], { cwd }).status, 0);
    assert.equal(run("git", ["commit", "-m", "track"], { cwd }).status, 0);
  }
  assert.match(run("git", ["ls-files", "--stage", "lib"], { cwd: repo }).stdout, /^160000 /);
  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(setup.status, 0, setup.stderr);
  fs.writeFileSync(file, "edit\n");
  assert.equal(JSON.parse(runStopHook(repo, binDir, {}).stdout).decision, "block");
  const before = countGateTurns(binDir);
  fs.writeFileSync(file, "a longer edit\n");
  const second = runStopHook(repo, binDir, { stop_hook_active: true });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(countGateTurns(binDir), before + 1);
});

test("both review modes compare against the default branch even with a same-name tag", () => {
  const repo = repoWithTwoCommits();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const git = (...args) => {
    const result = run("git", args, { cwd: repo });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const base = git("rev-parse", "HEAD");
  git("checkout", "-b", "topic");
  git("tag", "main", "HEAD~1");
  fs.writeFileSync(path.join(repo, "topic.txt"), "topic\n");
  git("add", "topic.txt");
  git("commit", "-m", "topic");
  const state = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  const native = run("node", [SCRIPT, "review"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(native.status, 0, native.stderr);
  const branch = state().lastReviewStart.target.branch;
  assert.equal(branch, "refs/heads/main");
  assert.equal(git("merge-base", "HEAD", branch), base);
  const adversarial = run("node", [SCRIPT, "adversarial-review", "--scope", "branch"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(adversarial.status, 0, adversarial.stderr);
  assert.match(state().lastTurnStart.prompt, /topic\.txt/);
  assert.doesNotMatch(state().lastTurnStart.prompt, /src\/app\.js/);
  const context = collectReviewContext(repo, resolveReviewTarget(repo, { scope: "branch" }));
  assert.equal(context.comparison.mergeBase, base);
  assert.deepEqual(context.changedFiles, ["topic.txt"]);
});

test("stop hook stops blocking after the configured number of blocks in a row", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  run("node", [SCRIPT, "setup", "--enable-review-gate", "--review-gate-max-blocks", "2", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  const edit = (text) => fs.writeFileSync(path.join(repo, "README.md"), `${text}\n`);

  edit("one");
  assert.equal(JSON.parse(runStopHook(repo, binDir, {}).stdout).decision, "block");
  edit("two");
  assert.equal(JSON.parse(runStopHook(repo, binDir, { stop_hook_active: true }).stdout).decision, "block");

  edit("three");
  const capped = runStopHook(repo, binDir, { stop_hook_active: true });
  assert.equal(capped.status, 0, capped.stderr);
  const cappedPayload = JSON.parse(capped.stdout);
  assert.equal(cappedPayload.decision, undefined);
  assert.match(cappedPayload.systemMessage, /already blocked 2 time\(s\) in a row, so this stop was allowed/);
  assert.match(cappedPayload.systemMessage, /Missing empty-state guard/);

  // A new user turn starts counting again.
  edit("four");
  assert.equal(JSON.parse(runStopHook(repo, binDir, {}).stdout).decision, "block");
});

test("stop hook says again that the gate cannot run when Codex stops working a second time", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "adversarial-clean");
  run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env: buildEnv(binDir) });

  const stopWithoutCodex = () =>
    run(process.execPath, [STOP_HOOK], {
      cwd: repo,
      env: { ...buildEnv(binDir), PATH: "" },
      input: JSON.stringify({ cwd: repo, session_id: "sess-gate" })
    });

  const first = stopWithoutCodex();
  assert.equal(first.status, 0, first.stderr);
  assert.match(JSON.parse(first.stdout).systemMessage, /Codex is not set up for the review gate/);
  assert.equal(stopWithoutCodex().stdout.trim(), "");

  // Codex is back and the gate reviews: the earlier note is settled.
  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");
  const reviewed = runStopHook(repo, binDir, {});
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.equal(reviewed.stdout.trim(), "");
  assert.equal(countGateTurns(binDir), 1);

  // The review left a shared runtime up, which is Codex working; without it, Codex is gone again.
  const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo, session_id: "sess-gate" })
  });
  assert.equal(ended.status, 0, ended.stderr);

  // That is news, where a note remembered for the whole session would hide it.
  const second = stopWithoutCodex();
  assert.equal(second.status, 0, second.stderr);
  assert.match(JSON.parse(second.stdout).systemMessage, /Codex is not set up for the review gate/);
});

test("the review gate setting is shared by every worktree of a repository", () => {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const worktree = path.join(makeTempDir(), "feature-wt");
  const added = run("git", ["worktree", "add", "-b", "feature", worktree], { cwd: repo });
  assert.equal(added.status, 0, added.stderr);

  const enable = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(enable.status, 0, enable.stderr);

  const inWorktree = run("node", [SCRIPT, "setup", "--json"], { cwd: worktree, env: buildEnv(binDir) });
  assert.equal(inWorktree.status, 0, inWorktree.stderr);
  assert.equal(JSON.parse(inWorktree.stdout).reviewGateEnabled, true);

  const disable = run("node", [SCRIPT, "setup", "--disable-review-gate"], { cwd: worktree, env: buildEnv(binDir) });
  assert.equal(disable.status, 0, disable.stderr);
  assert.match(disable.stdout, /shared by every worktree of this repository/);

  const inRepo = run("node", [SCRIPT, "setup", "--json"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(JSON.parse(inRepo.stdout).reviewGateEnabled, false);
});

test("review --commit asks the built-in reviewer to review that commit", () => {
  const repo = repoWithTwoCommits();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const sha = run("git", ["rev-parse", "HEAD"], { cwd: repo }).stdout.trim();
  // An uncommitted change must not pull the review back to the working tree.
  fs.writeFileSync(path.join(repo, "notes.txt"), "scratch\n");

  const result = run("node", [SCRIPT, "review", "--commit HEAD"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Target: commit ${sha.slice(0, 12)} \\(read the id\\)`));
  assert.match(result.stdout, new RegExp(`Reviewed commit ${sha} \\(read the id\\)\\.`));

  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.deepEqual(fakeState.lastReviewStart.target, { type: "commit", sha, title: "read the id" });
});

test("review --commit rejects bad refs and conflicting targets", () => {
  const repo = repoWithTwoCommits();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const missing = run("node", [SCRIPT, "review", "--commit", "no-such-ref"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /"no-such-ref" is not a commit in this repository\./);

  const withBase = run("node", [SCRIPT, "review", "--commit", "HEAD", "--base", "main"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(withBase.status, 1);
  assert.match(withBase.stderr, /Choose either --base or --commit\./);

  const withScope = run("node", [SCRIPT, "review", "--commit", "HEAD", "--scope", "working-tree"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(withScope.status, 1);
  assert.match(withScope.stderr, /does not combine with --scope/);

  const optionLike = run("node", [SCRIPT, "review", "--commit=--output=/tmp/x"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(optionLike.status, 1);
  assert.match(optionLike.stderr, /is not a commit/);
});

test("adversarial review --commit reviews that commit's diff with the requested effort", () => {
  const repo = repoWithTwoCommits();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const sha = run("git", ["rev-parse", "HEAD"], { cwd: repo }).stdout.trim();

  const result = run("node", [SCRIPT, "adversarial-review", "--commit", "HEAD", "--effort", "high", "check the id access"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Target: commit ${sha.slice(0, 12)} \\(read the id\\)`));

  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.lastTurnStart.effort, "high");
  const prompt = fakeState.lastTurnStart.prompt;
  assert.match(prompt, /## Commit/);
  assert.match(prompt, /read the id/);
  assert.match(prompt, /## Commit Diff/);
  assert.match(prompt, /-export const value = items\[0\];/);
  assert.match(prompt, /\+export const value = items\[0\]\.id;/);
  assert.match(prompt, /check the id access/);
});

test("adversarial review --commit handles a root commit", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "first.txt"), "first line\n");
  run("git", ["add", "first.txt"], { cwd: repo });
  run("git", ["commit", "-m", "root"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run("node", [SCRIPT, "adversarial-review", "--commit", "HEAD"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.match(fakeState.lastTurnStart.prompt, /\+first line/);
});

test("review refuses --effort and unknown options instead of treating them as focus text", () => {
  const repo = repoWithTwoCommits();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const effort = run("node", [SCRIPT, "review", "--effort", "high"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(effort.status, 1);
  assert.match(effort.stderr, /does not take --effort/);

  const unknown = run("node", [SCRIPT, "review", "--bse main"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown option --bse for \/codex:review/);

  const badEffort = run("node", [SCRIPT, "adversarial-review", "--effort", "huge"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(badEffort.status, 1);
  assert.match(badEffort.stderr, /Unsupported reasoning effort "huge"/);
});

test("task warns about an unrecognized leading option but still runs", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "task", "--backgrund fix the flaky test --keep-going"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Warning: unrecognized option --backgrund; it was passed to Codex as prompt text\./);
  assert.doesNotMatch(result.stderr, /--keep-going/);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.lastTurnStart.prompt, "--backgrund fix the flaky test --keep-going");
});
