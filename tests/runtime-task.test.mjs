// Task results: changed files, sandbox, prompts from stdin, tokens and usage limits.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { ROOT, SCRIPT, waitFor, repoWithTwoCommits, initTaskRepo, readFakeState } from "./runtime-helpers.mjs";

test("task lists the files Codex changed after its answer and in /codex:result", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-file-changes");

  const result = run("node", [SCRIPT, "task", "--write", "fix the id access"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  const footer = [
    "",
    "Files changed by Codex:",
    "  M src/app.js",
    "  A src/new.js",
    "  R old.md -> docs/old.md",
    "  D legacy.js",
    ""
  ].join("\n");
  assert.ok(result.stdout.endsWith(footer), result.stdout);
  assert.doesNotMatch(result.stdout, /never\.txt|scratch\.txt/);

  const json = run("node", [SCRIPT, "task", "--write", "--json", "fix it again"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(json.status, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.deepEqual(payload.fileChanges, [
    { path: "src/app.js", change: "modified" },
    { path: "src/new.js", change: "added" },
    { path: "old.md", change: "moved", movedTo: "docs/old.md" },
    { path: "legacy.js", change: "deleted" }
  ]);
  assert.ok(!payload.touchedFiles.some((file) => file.endsWith("never.txt")));

  const stored = run("node", [SCRIPT, "result"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(stored.status, 0, stored.stderr);
  assert.match(stored.stdout, /Files changed by Codex:\n {2}M src\/app\.js\n/);
  assert.match(stored.stdout, /Codex session ID: /);
});

test("task leaves the file list out when Codex changed nothing", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run("node", [SCRIPT, "task", "--write", "look around"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Files changed by Codex/);
});

test("task --sandbox picks the Codex sandbox and is kept for background runs", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);

  assert.equal(run("node", [SCRIPT, "task", "look around"], { cwd: repo, env }).status, 0);
  assert.equal(readFakeState(binDir).lastThreadStart.sandbox, "read-only");

  assert.equal(run("node", [SCRIPT, "task", "--write", "fix it"], { cwd: repo, env }).status, 0);
  assert.equal(readFakeState(binDir).lastThreadStart.sandbox, "workspace-write");

  const full = run("node", [SCRIPT, "task", "--sandbox", "danger-full-access", "--json", "commit the fix"], { cwd: repo, env });
  assert.equal(full.status, 0, full.stderr);
  assert.equal(readFakeState(binDir).lastThreadStart.sandbox, "danger-full-access");

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--sandbox=Workspace-Write", "keep going"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFakeState(binDir).lastThreadResume.sandbox, "workspace-write");

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "--sandbox", "danger-full-access", "push the branch"], {
    cwd: repo,
    env
  });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const waited = run("node", [SCRIPT, "status", jobId, "--wait", "--timeout-ms", "15000", "--json"], { cwd: repo, env });
  assert.equal(waited.status, 0, waited.stderr);
  const stored = await waitFor(() => {
    const result = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  });
  assert.equal(stored.storedJob.sandbox, "danger-full-access");
  assert.equal(stored.storedJob.write, true);
  assert.equal(stored.storedJob.request.sandbox, "danger-full-access");
  assert.equal(readFakeState(binDir).lastThreadStart.sandbox, "danger-full-access");
});

test("task --sandbox rejects unknown modes and a read-only sandbox with --write", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const bogus = run("node", [SCRIPT, "task", "--sandbox", "full", "fix it"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(bogus.status, 1);
  assert.match(bogus.stderr, /Unsupported sandbox "full"\. Use read-only, workspace-write, danger-full-access\./);

  const conflict = run("node", [SCRIPT, "task", "--write", "--sandbox", "read-only", "fix it"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /--write lets Codex edit files, which --sandbox read-only does not allow/);
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")) ? readFakeState(binDir).lastThreadStart : undefined, undefined);
});

test("task reads a heredoc prompt from stdin with quotes, backticks and $ intact", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const text = "Fix the `parse` call in \"src/app.js\" so $HOME isn't expanded; it's urgent.";
  const script = `node ${JSON.stringify(SCRIPT)} task --write <<'CODEX_TASK'\n${text}\nCODEX_TASK\n`;

  // Windows has no POSIX shell to run the heredoc with for sure; there the prompt goes to stdin as
  // the heredoc would send it.
  const result =
    process.platform === "win32"
      ? run("node", [SCRIPT, "task", "--write"], { cwd: repo, env: buildEnv(binDir), input: `${text}\n` })
      : run("bash", ["-c", script], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  const fakeState = readFakeState(binDir);
  assert.equal(fakeState.lastTurnStart.textInputs[0], text);
  assert.equal(fakeState.lastTurnStart.textInputs.length, 2);
  assert.equal(fakeState.lastThreadStart.sandbox, "workspace-write");
});

test("task records the model, effort and tokens of the run and shows them in status and result", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-token-usage");
  const env = buildEnv(binDir);

  const first = run("node", [SCRIPT, "task", "--json", "look around"], { cwd: repo, env });
  assert.equal(first.status, 0, first.stderr);
  const payload = JSON.parse(first.stdout);
  // The thread resolved gpt-6.2-sol at effort medium from the user's config.
  assert.equal(payload.model, "gpt-6.2-sol");
  assert.equal(payload.effort, "medium");
  assert.deepEqual(payload.tokenUsage, {
    totalTokens: 2400,
    inputTokens: 2000,
    cachedInputTokens: 800,
    cacheWriteInputTokens: 0,
    outputTokens: 400,
    reasoningOutputTokens: 100
  });

  const status = run("node", [SCRIPT, "status"], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /\n {2}Model: gpt-6\.2-sol, effort medium\n/);
  assert.match(status.stdout, /\n {2}Tokens: 2\.4k total, 2k input \(800 cached\), 400 output \(100 reasoning\)\n/);

  // A resumed thread reports totals that include its earlier turn; the job keeps only its own.
  const resumed = run("node", [SCRIPT, "task", "--resume-last", "--model", "gpt-6-luna", "--effort", "high", "--json", "keep going"], {
    cwd: repo,
    env
  });
  assert.equal(resumed.status, 0, resumed.stderr);
  const resumedPayload = JSON.parse(resumed.stdout);
  assert.equal(resumedPayload.model, "gpt-6-luna");
  assert.equal(resumedPayload.effort, "high");
  assert.equal(resumedPayload.tokenUsage?.totalTokens, 2400, resumed.stdout);

  const result = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_1\nModel: gpt-6-luna, effort high\nTokens: 2\.4k total/);

  const statusJson = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout);
  assert.equal(statusJson.latestFinished.model, "gpt-6-luna");
  assert.equal(statusJson.latestFinished.tokenUsage.totalTokens, 2400);
});

test("a running task shows its model in status before it finishes", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-long-task");
  const env = buildEnv(binDir);

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "--model", "gpt-6-luna", "--effort", "low", "slow work"], {
    cwd: repo,
    env
  });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const running = await waitFor(() => {
    const snapshot = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout);
    return snapshot.job.status === "running" && snapshot.job.model ? snapshot.job : null;
  }, { timeoutMs: 10000 });
  assert.equal(running.model, "gpt-6-luna");
  assert.equal(running.effort, "low");
  const text = run("node", [SCRIPT, "status", jobId], { cwd: repo, env });
  assert.match(text.stdout, /Model: gpt-6-luna, effort low/);
  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("native review records the configured review model and a reroute replaces the model", () => {
  const repo = repoWithTwoCommits();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-model-configured");

  const review = run("node", [SCRIPT, "review", "--commit", "HEAD", "--json"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(review.status, 0, review.stderr);
  const payload = JSON.parse(review.stdout);
  assert.equal(payload.model, "gpt-6.2-astra");
  assert.equal(payload.effort, null);
  assert.equal(payload.tokenUsage.totalTokens, 2400);
  const statePath = path.join(binDir, "fake-codex-state.json");
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).lastThreadStart.config, null);

  // --model wins over the configured review_model: the built-in reviewer only reads review_model.
  const pinned = run("node", [SCRIPT, "review", "--commit", "HEAD", "--model", "gpt-6-luna", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.equal(JSON.parse(pinned.stdout).model, "gpt-6-luna");
  const pinnedStart = JSON.parse(fs.readFileSync(statePath, "utf8")).lastThreadStart;
  assert.equal(pinnedStart.model, "gpt-6-luna");
  assert.deepEqual(pinnedStart.config, { review_model: "gpt-6-luna" });

  // A separate repository, so the run does not reuse the first fake's app-server.
  const rerouteRepo = initTaskRepo();
  const rerouteBin = makeTempDir();
  installFakeCodex(rerouteBin, "model-rerouted");
  const task = run("node", [SCRIPT, "task", "--json", "look around"], { cwd: rerouteRepo, env: buildEnv(rerouteBin) });
  assert.equal(task.status, 0, task.stderr);
  assert.equal(JSON.parse(task.stdout).model, "gpt-6-luna");
  const plain = run("node", [SCRIPT, "task", "look again"], { cwd: rerouteRepo, env: buildEnv(rerouteBin) });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stderr, /Codex switched the model from gpt-6\.2-sol to gpt-6-luna \(highRiskCyberActivity\)\./);
});

test("setup shows the account's usage limits", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run("node", [SCRIPT, "setup"], { cwd: ROOT, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Usage limits:\n- 23% of the 5h limit used \(resets in 2h 1[01]m\), 41\.5% of the weekly limit used \(resets in 3d 1h\)\n/
  );

  const json = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: ROOT, env: buildEnv(binDir) }).stdout);
  assert.equal(json.rateLimits.available, true);
  assert.equal(json.rateLimits.limits[0].primary.usedPercent, 23);
  assert.equal(json.auth.rateLimits, undefined);
});

test("setup lists each usage limit by name and survives a Codex without the limits call", () => {
  const multiBin = makeTempDir();
  installFakeCodex(multiBin, "rate-limits-multi");
  const multi = run("node", [SCRIPT, "setup"], { cwd: ROOT, env: buildEnv(multiBin) });
  assert.equal(multi.status, 0, multi.stderr);
  assert.match(multi.stdout, /\n- codex: 23% of the 5h limit used/);
  assert.match(multi.stdout, /\n- GPT-6\.2-Astra: limit reached, 100% of the 5h limit used \(resets in (29|30)m\)\n/);

  const oldBin = makeTempDir();
  installFakeCodex(oldBin, "rate-limits-unsupported");
  const old = run("node", [SCRIPT, "setup", "--json"], { cwd: ROOT, env: buildEnv(oldBin) });
  assert.equal(old.status, 0, old.stderr);
  const payload = JSON.parse(old.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.rateLimits.available, false);
  assert.match(payload.rateLimits.detail, /Unsupported method/);

  const loggedOutBin = makeTempDir();
  installFakeCodex(loggedOutBin, "logged-out");
  const loggedOut = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: ROOT, env: buildEnv(loggedOutBin) }).stdout);
  assert.equal(loggedOut.rateLimits, null);
});

test("a foreground run's progress lines about single items thin out where no terminal shows them", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-file-changes");
  const env = buildEnv(binDir);
  delete env.CODEX_COMPANION_PROGRESS;
  const progressLines = (stderr) => stderr.split(/\r?\n/).filter((line) => line.startsWith("[codex] "));

  // Claude Code's Bash tool hands these lines to Claude with the answer. The steps of the run are
  // all there; of the lines about single items (three file changes and Codex's message here), the
  // first one.
  const result = run("node", [SCRIPT, "task", "--write", "fix the id access"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(progressLines(result.stderr), [
    "[codex] Starting Codex task thread.",
    "[codex] Thread ready (thr_1).",
    "[codex] Turn started (turn_1).",
    "[codex] File changes completed.",
    "[codex] Turn completed."
  ]);

  // The job's log keeps every one, which is where /codex:status reads its preview from.
  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  const log = fs.readFileSync(job.logFile, "utf8");
  assert.equal(log.match(/File changes (completed|failed)\./g).length, 3);
  assert.match(log, /Assistant message captured: Handled the requested task\./);

  const all = run("node", [SCRIPT, "task", "--write", "fix it again"], { cwd: repo, env: { ...env, CODEX_COMPANION_PROGRESS: "all" } });
  assert.equal(all.status, 0, all.stderr);
  assert.equal(progressLines(all.stderr).filter((line) => /File changes (completed|failed)\./.test(line)).length, 3);
  assert.ok(progressLines(all.stderr).some((line) => line.startsWith("[codex] Assistant message captured: ")));
});
