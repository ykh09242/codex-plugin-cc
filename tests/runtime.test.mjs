import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, withPath, workspaceRootOf } from "./helpers.mjs";
import { loadBrokerSession, saveBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

test("setup reports ready when fake codex is installed and authenticated", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.match(payload.codex.detail, /advanced runtime available/);
  assert.equal(payload.sessionRuntime.mode, "direct");
});

test("setup is ready without npm when Codex is already installed and authenticated", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  // Only node, which the fake Codex runs with, and no npm next to it.
  fs.symlinkSync(process.execPath, path.join(binDir, process.platform === "win32" ? "node.exe" : "node"));

  const result = run(process.execPath, [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: withPath(process.env, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.npm.available, false);
  assert.equal(payload.codex.available, true);
  assert.equal(payload.auth.loggedIn, true);
});

test("setup trusts app-server API key auth even when login status alone would fail", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "api-key-account-only");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, "apiKey");
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /API key configured \(unverified\)/);
});

test("setup is ready when the active provider does not require OpenAI login", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "provider-no-auth");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, null);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /configured and does not require OpenAI authentication/i);
});

test("setup treats custom providers with app-server-ready config as ready", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "env-key-provider");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.auth.authMethod, null);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /configured and does not require OpenAI authentication/i);
});

test("setup reports not ready when app-server config read fails", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "config-read-fails");

  const result = run("node", [SCRIPT, "setup", "--json"], {
    cwd: ROOT,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.auth.loggedIn, false);
  assert.equal(payload.auth.source, "app-server");
  assert.match(payload.auth.detail, /config\/read failed for cwd/);
});

test("review renders a no-findings result from app-server review/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Reviewed uncommitted changes/);
  assert.match(result.stdout, /No material issues found/);
});

test("task runs when the active provider does not require OpenAI login", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "provider-no-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check auth preflight"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
});

test("task survives fileChange started items that omit changes", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "file-change-started-without-changes");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "apply the patch"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
  assert.doesNotMatch(result.stderr, /Cannot read properties of undefined/);
});

test("task runs without auth preflight so Codex can refresh an expired session", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "refreshable-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check refreshable auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
});

test("task does not split an emoji when shortening the prompt for the thread name and job summary", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  // The thread name keeps the first 53 UTF-16 code units of the prompt and the job summary
  // the first 93, so put an emoji (a surrogate pair) across each cut.
  const promptPath = path.join(repo, "prompt.txt");
  fs.writeFileSync(promptPath, `${"a".repeat(52)}\u{1F534}${"b".repeat(38)}\u{1F534} review the change`, "utf8");

  const result = run("node", [SCRIPT, "task", "--prompt-file", promptPath], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads[0].name, `Codex Companion Task: ${"a".repeat(52)}...`);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const job = JSON.parse(fs.readFileSync(path.join(stateDir, "jobs", `${state.jobs[0].id}.json`), "utf8"));
  assert.equal(job.summary, `${"a".repeat(52)}\u{1F534}${"b".repeat(38)}...`);
});

test("transfer delegates the current Claude session directly to native import", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const sessionId = "sess-native-transfer";
  fs.mkdirSync(repo, { recursive: true });
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, `${sessionId}.jsonl`);
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir);
  initGitRepo(repo);

  fs.writeFileSync(
    sourcePath,
    [
      { type: "custom-title", customTitle: "Native transfer" },
      { type: "user", cwd: repo, message: { role: "user", content: "Initial request" } },
      { type: "assistant", cwd: repo, message: { role: "assistant", content: "Initial answer" } },
      { type: "user", cwd: repo, message: { role: "user", content: "/codex:transfer" } }
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    "utf8"
  );
  const result = run("node", [SCRIPT, "transfer", "--json"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, ".codex"),
      CODEX_COMPANION_TRANSCRIPT_PATH: sourcePath
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  const canonicalSourcePath = fs.realpathSync(sourcePath);
  assert.equal(payload.threadId, "thr_1");
  assert.equal(payload.resumeCommand, "codex resume thr_1");
  assert.equal(payload.sourcePath, canonicalSourcePath);
  assert.equal(payload.sessionId, sessionId);

  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads.length, 1);
  assert.equal(fakeState.threads[0].ephemeral, false);
  assert.equal(fakeState.threads[0].name, "Native transfer");
  assert.equal(fakeState.lastExternalAgentImport.sourcePath, canonicalSourcePath);
  assert.deepEqual(
    fakeState.threads[0].visibleMessages.map((message) => message.text),
    ["Initial request", "Initial answer", "/codex:transfer"]
  );
});

test("transfer reports an actionable upgrade error when native import is unsupported", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir, "external-import-unsupported");
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Continue this work." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--source", sourcePath, "--json"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, ".codex")
    }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not support Claude session transfer/);
  assert.match(result.stderr, /@openai\/codex@latest/);
});

test("transfer fails visibly when native import completes without a ledger record", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir, "external-import-fails");
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Do not lose this request." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--source", sourcePath], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, ".codex")
    }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /did not record an imported thread/);
});

test("transfer rejects sources outside the Claude projects directory", () => {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const sourcePath = path.join(home, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(home, ".claude", "projects"), { recursive: true });
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "Outside source." } })}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "transfer", "--source", sourcePath], {
    cwd: repo,
    env: { ...buildEnv(binDir), HOME: home, USERPROFILE: home }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /only from .*\.claude.*projects/);
});

test("task reports the actual Codex auth error when the run is rejected", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "auth-run-fails");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "check failed auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /authentication expired; run codex login/);
});

test("review accepts the quoted raw argument style for built-in base-branch review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--base main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Reviewed changes against main/);
  assert.match(result.stdout, /No material issues found/);
});

test("adversarial review renders structured findings over app-server turn/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Missing empty-state guard/);
});

test("adversarial review accepts the same base-branch targeting as review", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--base", "main"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Branch review against main|against main/i);
  assert.match(result.stdout, /Missing empty-state guard/);
});

test("adversarial review asks Codex to inspect larger diffs itself", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(repo, "src", name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "src/a.js", "src/b.js", "src/c.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "a.js"), 'export const value = "PROMPT_SELF_COLLECT_A";\n');
  fs.writeFileSync(path.join(repo, "src", "b.js"), 'export const value = "PROMPT_SELF_COLLECT_B";\n');
  fs.writeFileSync(path.join(repo, "src", "c.js"), 'export const value = "PROMPT_SELF_COLLECT_C";\n');

  const result = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.match(state.lastTurnStart.prompt, /lightweight summary/i);
  assert.match(state.lastTurnStart.prompt, /read-only git commands/i);
  assert.doesNotMatch(state.lastTurnStart.prompt, /PROMPT_SELF_COLLECT_[ABC]/);
});

test("review includes reasoning output when the app server returns it", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reasoning:/);
  assert.match(result.stdout, /Reviewed the changed files and checked the likely regression paths first|Reviewed the changed files and checked the likely regression paths/i);
});

test("review logs reasoning summaries and review output to the job log", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Reasoning summary/);
  assert.match(log, /Reviewed the changed files and checked the likely regression paths/);
  assert.match(log, /Review output/);
  assert.match(log, /Reviewed uncommitted changes\./);
});

test("task --resume-last resumes the latest persisted task thread", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const result = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Resumed the prior run.\nFollow-up prompt accepted.\n");
});

test("task-resume-candidate returns the latest rescue thread from the current session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-current",
            status: "completed",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Investigate the flaky test",
            updatedAt: "2026-03-24T20:00:00.000Z"
          },
          {
            id: "task-other-session",
            status: "completed",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Old rescue run",
            updatedAt: "2026-03-24T20:05:00.000Z"
          },
          {
            id: "review-current",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-current",
            threadId: "thr_review",
            summary: "Review main...HEAD",
            updatedAt: "2026-03-24T20:10:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.available, true);
  assert.equal(payload.sessionId, "sess-current");
  assert.equal(payload.candidate.id, "task-current");
  assert.equal(payload.candidate.threadId, "thr_current");
});

test("task --resume-last does not resume a task from another Claude session", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const otherEnv = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-other"
  };
  const currentEnv = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: otherEnv
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const candidate = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: repo,
    env: currentEnv
  });
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout).available, false);

  const resume = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env: currentEnv
  });
  assert.equal(resume.status, 1);
  assert.match(resume.stderr, /No previous Codex task thread was found for this repository\./);

  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, "thr_1");
  assert.equal(fakeState.lastTurnStart.prompt, "initial task");
});

test("task --resume-last ignores running tasks from other Claude sessions", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other-running",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Other session active task",
            updatedAt: "2026-03-24T20:05:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const status = run("node", [SCRIPT, "status", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).running, []);

  const resume = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env
  });
  assert.equal(resume.status, 1);
  assert.match(resume.stderr, /No previous Codex task thread was found for this repository\./);
});

test("session start hook exports the Claude session id, transcript path, and plugin data dir", () => {
  const repo = makeTempDir();
  const envFile = path.join(makeTempDir(), "claude-env.sh");
  fs.writeFileSync(envFile, "", "utf8");
  const pluginDataDir = makeTempDir();
  const transcriptPath = path.join(repo, "session.jsonl");

  const result = run("node", [SESSION_HOOK, "SessionStart"], {
    cwd: repo,
    env: {
      ...process.env,
      CLAUDE_ENV_FILE: envFile,
      CLAUDE_PLUGIN_DATA: pluginDataDir
    },
    input: JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: "sess-current",
      transcript_path: transcriptPath,
      cwd: repo
    })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    fs.readFileSync(envFile, "utf8"),
    `export CODEX_COMPANION_SESSION_ID='sess-current'\nexport CODEX_COMPANION_TRANSCRIPT_PATH='${transcriptPath}'\nexport CLAUDE_PLUGIN_DATA='${pluginDataDir}'\n`
  );
});

test("session start hook does not repeat its exports on resume or compaction", () => {
  const repo = makeTempDir();
  const envFile = path.join(makeTempDir(), "claude-env.sh");
  fs.writeFileSync(envFile, "export OTHER_PLUGIN=1", "utf8");
  const pluginDataDir = makeTempDir();
  const input = JSON.stringify({ hook_event_name: "SessionStart", session_id: "sess-current", transcript_path: path.join(repo, "s.jsonl"), cwd: repo });
  const env = { ...process.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: pluginDataDir };

  // SessionStart runs again on resume and after compaction.
  for (let start = 0; start < 3; start += 1) {
    const result = run("node", [SESSION_HOOK, "SessionStart"], { cwd: repo, env, input });
    assert.equal(result.status, 0, result.stderr);
  }

  const lines = fs.readFileSync(envFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 4, lines.join("\n"));
  assert.equal(lines[0], "export OTHER_PLUGIN=1");
  assert.equal(new Set(lines).size, lines.length);
});

test("write task output focuses on the Codex result without generic follow-up hints", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--write", "fix the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task --resume acts like --resume-last without leaking the flag into the prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const firstRun = run("node", [SCRIPT, "task", "initial task"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);

  const result = run("node", [SCRIPT, "task", "--resume", "follow up"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.threadId, "thr_1");
  assert.equal(fakeState.lastTurnStart.prompt, "follow up");
});

test("task --fresh is treated as routing control and does not leak into the prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--fresh", "diagnose the flaky test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.prompt, "diagnose the flaky test");
});

test("task forwards model selection and reasoning effort to app-server turn/start", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--model", "gpt-6-luna", "--effort", "low", "diagnose the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.model, "gpt-6-luna");
  assert.equal(fakeState.lastTurnStart.effort, "low");
});

test("task accepts max and ultra reasoning efforts", () => {
  for (const effort of ["max", "ultra"]) {
    const repo = makeTempDir();
    const binDir = makeTempDir();
    const statePath = path.join(binDir, "fake-codex-state.json");
    installFakeCodex(binDir);
    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
    run("git", ["add", "README.md"], { cwd: repo });
    run("git", ["commit", "-m", "init"], { cwd: repo });

    const result = run("node", [SCRIPT, "task", "--model", "gpt-6-astra", "--effort", effort, "diagnose the failing test"], {
      cwd: repo,
      env: buildEnv(binDir)
    });

    assert.equal(result.status, 0, result.stderr);
    const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(fakeState.lastTurnStart.model, "gpt-6-astra");
    assert.equal(fakeState.lastTurnStart.effort, effort);
  }
});

test("task rejects unknown reasoning efforts locally", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "--effort", "bogus", "diagnose the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported reasoning effort "bogus"/);
  assert.match(result.stderr, /max, ultra/);
});

test("task logs reasoning summaries and assistant messages to the job log", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "investigate the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Reasoning summary/);
  assert.match(log, /Inspected the prompt, gathered evidence, and checked the highest-risk paths first/);
  assert.match(log, /Assistant message/);
  assert.match(log, /Handled the requested task/);
});

test("task logs subagent reasoning and messages with a subagent prefix", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const stateDir = resolveStateDir(repo);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const log = fs.readFileSync(state.jobs[0].logFile, "utf8");
  assert.match(log, /Starting subagent design-challenger via collaboration tool: wait\./);
  assert.match(log, /Subagent design-challenger reasoning:/);
  assert.match(log, /Questioned the retry strategy and the cache invalidation boundaries\./);
  assert.match(log, /Subagent design-challenger:/);
  assert.match(
    log,
    /The design assumes retries are harmless, but they can duplicate side effects without stronger idempotency guarantees\./
  );
});

test("task waits for the main thread to complete before returning the final result", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task ignores later subagent messages when choosing the final returned output", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-late-subagent-message");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task can finish after subagent work even if the parent turn/completed event is missing", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent-no-main-turn-completed");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task using the shared broker still completes when Codex spawns subagents", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-subagent");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);
  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  if (!loadBrokerSession(repo)) {
    return;
  }

  const result = run("node", [SCRIPT, "task", "challenge the current design"], {
    cwd: repo,
    env
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Handled the requested task.\nTask prompt accepted.\n");
});

test("task --background enqueues a detached worker and exposes per-job status", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "slow-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the failing test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.status, "queued");
  assert.match(launchPayload.jobId, /^task-/);

  const waitedStatus = run(
    "node",
    [SCRIPT, "status", launchPayload.jobId, "--wait", "--timeout-ms", "15000", "--json"],
    {
      cwd: repo,
      env: buildEnv(binDir)
    }
  );

  assert.equal(waitedStatus.status, 0, waitedStatus.stderr);
  const waitedPayload = JSON.parse(waitedStatus.stdout);
  assert.equal(waitedPayload.job.id, launchPayload.jobId);
  assert.equal(waitedPayload.job.status, "completed");

  const resultPayload = await waitFor(() => {
    const result = run("node", [SCRIPT, "result", launchPayload.jobId, "--json"], {
      cwd: repo,
      env: buildEnv(binDir)
    });
    if (result.status !== 0) {
      return null;
    }
    return JSON.parse(result.stdout);
  });

  assert.equal(resultPayload.job.id, launchPayload.jobId);
  assert.equal(resultPayload.job.status, "completed");
  assert.match(resultPayload.storedJob.rendered, /Handled the requested task/);
});

test("review rejects focus text because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const result = run("node", [SCRIPT, "review", "--scope working-tree focus on auth"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /does not support custom focus text/i);
  assert.match(result.stderr, /\/codex:adversarial-review focus on auth/i);
});

test("review rejects staged-only scope because it is native-review only", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run("node", [SCRIPT, "review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("adversarial review rejects staged-only scope to match review target selection", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");
  run("git", ["add", "README.md"], { cwd: repo });

  const result = run("node", [SCRIPT, "adversarial-review", "--scope", "staged"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status > 0, true);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("review accepts --background while still running as a tracked review job", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const launched = run("node", [SCRIPT, "review", "--background", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  assert.equal(launchPayload.review, "Review");
  assert.match(launchPayload.codex.stdout, /No material issues found/);

  const status = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /# Codex Status/);
  assert.match(status.stdout, /Codex Review/);
  assert.match(status.stdout, /completed/);
});

test("status shows phases, hints, and the latest finished job", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "review-live.log");
  fs.writeFileSync(
    logFile,
    [
      "[2026-03-18T15:30:00.000Z] Starting Codex Review.",
      "[2026-03-18T15:30:01.000Z] Thread ready (thr_1).",
      "[2026-03-18T15:30:02.000Z] Turn started (turn_1).",
      "[2026-03-18T15:30:03.000Z] Reviewer started: current changes"
    ].join("\n"),
    "utf8"
  );

  const finishedJobFile = path.join(jobsDir, "review-done.json");
  fs.writeFileSync(
    finishedJobFile,
    JSON.stringify(
      {
        id: "review-done",
        status: "completed",
        title: "Codex Review",
        rendered: "# Codex Review\n\nReviewed uncommitted changes.\nNo material issues found.\n"
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-live",
            kind: "review",
            kindLabel: "review",
            status: "running",
            title: "Codex Review",
            jobClass: "review",
            phase: "reviewing",
            threadId: "thr_1",
            summary: "Review working tree diff",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:03.000Z"
          },
          {
            id: "review-done",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            threadId: "thr_done",
            summary: "Review main...HEAD",
            createdAt: "2026-03-18T15:10:00.000Z",
            startedAt: "2026-03-18T15:10:05.000Z",
            completedAt: "2026-03-18T15:11:10.000Z",
            updatedAt: "2026-03-18T15:11:10.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Active jobs:/);
  assert.match(result.stdout, /\| Job \| Kind \| Status \| Phase \| Elapsed \| Codex Session ID \| Summary \| Actions \|/);
  assert.match(result.stdout, /\| review-live \| review \| running \| reviewing \| .* \| thr_1 \| Review working tree diff \|/);
  assert.match(result.stdout, /`\/codex:status review-live`<br>`\/codex:cancel review-live`/);
  assert.match(result.stdout, /Live details:/);
  assert.match(result.stdout, /Latest finished:/);
  assert.match(result.stdout, /Progress:/);
  assert.match(result.stdout, /Session runtime: direct startup/);
  assert.match(result.stdout, /Phase: reviewing/);
  assert.match(result.stdout, /Codex session ID: thr_1/);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_1/);
  assert.match(result.stdout, /Thread ready \(thr_1\)\./);
  assert.match(result.stdout, /Reviewer started: current changes/);
  assert.match(result.stdout, /Duration: 1m 5s/);
  assert.match(result.stdout, /Codex session ID: thr_done/);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_done/);
});

test("status without a job id only shows jobs from the current Claude session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const currentLog = path.join(jobsDir, "review-current.log");
  const otherLog = path.join(jobsDir, "review-other.log");
  fs.writeFileSync(currentLog, "[2026-03-18T15:30:00.000Z] Reviewer started: current changes\n", "utf8");
  fs.writeFileSync(otherLog, "[2026-03-18T15:31:00.000Z] Reviewer started: old changes\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-current",
            kind: "review",
            kindLabel: "review",
            status: "running",
            title: "Codex Review",
            jobClass: "review",
            phase: "reviewing",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Current session review",
            logFile: currentLog,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:00.000Z"
          },
          {
            id: "review-other",
            kind: "review",
            kindLabel: "review",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Previous session review",
            createdAt: "2026-03-18T15:20:00.000Z",
            startedAt: "2026-03-18T15:20:05.000Z",
            completedAt: "2026-03-18T15:21:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    [...new Set(result.stdout.match(/review-(?:current|other)/g) ?? [])],
    ["review-current"]
  );
});

test("status preserves adversarial review kind labels", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "review-adv.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Reviewer started: adversarial review\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-adv-live",
            kind: "adversarial-review",
            status: "running",
            title: "Codex Adversarial Review",
            jobClass: "review",
            phase: "reviewing",
            threadId: "thr_adv_live",
            summary: "Adversarial review current changes",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:30:00.000Z"
          },
          {
            id: "review-adv",
            kind: "adversarial-review",
            status: "completed",
            title: "Codex Adversarial Review",
            jobClass: "review",
            threadId: "thr_adv_done",
            summary: "Adversarial review working tree diff",
            createdAt: "2026-03-18T15:10:00.000Z",
            startedAt: "2026-03-18T15:10:05.000Z",
            completedAt: "2026-03-18T15:11:10.000Z",
            updatedAt: "2026-03-18T15:11:10.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| review-adv-live \| adversarial-review \| running \| reviewing \|/);
  assert.match(result.stdout, /- review-adv \| completed \| adversarial-review \| Codex Adversarial Review/);
  assert.match(result.stdout, /Codex session ID: thr_adv_live/);
  assert.match(result.stdout, /Codex session ID: thr_adv_done/);
});

test("status --wait times out cleanly when a job is still active", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-live.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    path.join(jobsDir, "task-live.json"),
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "25", "--json"], {
    cwd: workspace
  });

  assert.equal(result.status > 0, true, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.job.id, "task-live");
  assert.equal(payload.job.status, "running");
  assert.equal(payload.waitTimedOut, true);
});

test("status --wait reports a timeout in text output when the job is still active", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-live.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    path.join(jobsDir, "task-live.json"),
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "status", "task-live", "--wait", "--timeout-ms", "25"], {
    cwd: workspace
  });

  assert.match(result.stdout, /Timed out after \d+s while the job was still running/i);
  assert.equal(result.status > 0, true);
});

test("result returns the stored output for the latest finished job by default", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jobsDir, "review-finished.json"),
    JSON.stringify(
      {
        id: "review-finished",
        status: "completed",
        title: "Codex Review",
        rendered: "# Codex Review\n\nReviewed uncommitted changes.\nNo material issues found.\n",
        result: {
          codex: {
            stdout: "Reviewed uncommitted changes.\nNo material issues found."
          }
        },
        threadId: "thr_review_finished"
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-finished",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            threadId: "thr_review_finished",
            summary: "Review working tree diff",
            createdAt: "2026-03-18T15:00:00.000Z",
            updatedAt: "2026-03-18T15:01:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "result"], {
    cwd: workspace
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Reviewed uncommitted changes.\nNo material issues found.\n\nCodex session ID: thr_review_finished\nResume in Codex: codex resume thr_review_finished\n"
  );
});

test("result without a job id prefers the latest finished job from the current Claude session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  fs.writeFileSync(
    path.join(jobsDir, "review-current.json"),
    JSON.stringify(
      {
        id: "review-current",
        status: "completed",
        title: "Codex Review",
        threadId: "thr_current",
        result: {
          codex: {
            stdout: "Current session output."
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(jobsDir, "review-other.json"),
    JSON.stringify(
      {
        id: "review-other",
        status: "completed",
        title: "Codex Review",
        threadId: "thr_other",
        result: {
          codex: {
            stdout: "Old session output."
          }
        }
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-current",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-current",
            threadId: "thr_current",
            summary: "Current session review",
            createdAt: "2026-03-18T15:10:00.000Z",
            updatedAt: "2026-03-18T15:11:00.000Z"
          },
          {
            id: "review-other",
            status: "completed",
            title: "Codex Review",
            jobClass: "review",
            sessionId: "sess-other",
            threadId: "thr_other",
            summary: "Old session review",
            createdAt: "2026-03-18T15:20:00.000Z",
            updatedAt: "2026-03-18T15:21:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SCRIPT, "result"], {
    cwd: workspace,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    }
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Current session output.\n\nCodex session ID: thr_current\nResume in Codex: codex resume thr_current\n"
  );
});

test("result for a finished write-capable task returns the raw Codex final response", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const taskRun = run("node", [SCRIPT, "task", "--write", "fix the flaky integration test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(taskRun.status, 0, taskRun.stderr);

  const result = run("node", [SCRIPT, "result"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Handled the requested task\.\nTask prompt accepted\.\n/);
  assert.match(result.stdout, /Codex session ID: thr_[a-z0-9]+/i);
  assert.match(result.stdout, /Resume in Codex: codex resume thr_[a-z0-9]+/i);
});

test("cancel stops an active background job and marks it cancelled", async (t) => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: workspace,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();

  t.after(() => {
    try {
      process.kill(-sleeper.pid, "SIGTERM");
    } catch {
      try {
        process.kill(sleeper.pid, "SIGTERM");
      } catch {
        // Ignore missing process.
      }
    }
  });

  const logFile = path.join(jobsDir, "task-live.log");
  const jobFile = path.join(jobsDir, "task-live.json");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  fs.writeFileSync(
    jobFile,
    JSON.stringify(
      {
        id: "task-live",
        status: "running",
        title: "Codex Task",
        logFile
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            summary: "Investigate flaky test",
            pid: sleeper.pid,
            logFile,
            createdAt: "2026-03-18T15:30:00.000Z",
            startedAt: "2026-03-18T15:30:01.000Z",
            updatedAt: "2026-03-18T15:30:02.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const cancelResult = run("node", [SCRIPT, "cancel", "task-live", "--json"], {
    cwd: workspace
  });

  assert.equal(cancelResult.status, 0, cancelResult.stderr);
  assert.equal(JSON.parse(cancelResult.stdout).status, "cancelled");

  await waitFor(() => {
    try {
      process.kill(sleeper.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  const cancelled = state.jobs.find((job) => job.id === "task-live");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.pid, null);

  const stored = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  assert.equal(stored.status, "cancelled");
  assert.match(fs.readFileSync(logFile, "utf8"), /Cancelled by user/);
});

test("cancel without a job id ignores active jobs from other Claude sessions", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-other.log");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            summary: "Other session run",
            updatedAt: "2026-03-24T20:05:00.000Z",
            logFile
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...process.env,
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const status = run("node", [SCRIPT, "status", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).running, []);

  const cancel = run("node", [SCRIPT, "cancel", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(cancel.status, 1);
  assert.match(cancel.stderr, /No active Codex jobs to cancel for this session\./);

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "running");
});

test("cancel with a job id can still target an active job from another Claude session", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const logFile = path.join(jobsDir, "task-other.log");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "task-other",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-other",
            summary: "Other session run",
            updatedAt: "2026-03-24T20:05:00.000Z",
            logFile
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const env = {
    ...process.env,
    CODEX_COMPANION_SESSION_ID: "sess-current"
  };
  const cancel = run("node", [SCRIPT, "cancel", "task-other", "--json"], {
    cwd: workspace,
    env
  });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).jobId, "task-other");

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "cancelled");
});

test("cancel sends turn interrupt to the shared app-server before killing a brokered task", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir, "interruptible-slow-task");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const env = buildEnv(binDir);
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "investigate the flaky worker timeout"], {
    cwd: repo,
    env
  });

  assert.equal(launched.status, 0, launched.stderr);
  const launchPayload = JSON.parse(launched.stdout);
  const jobId = launchPayload.jobId;
  assert.ok(jobId);

  const stateDir = resolveStateDir(repo);
  const runningJob = await waitFor(() => {
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
    const job = state.jobs.find((candidate) => candidate.id === jobId);
    if (job?.status === "running" && job.threadId && job.turnId) {
      return job;
    }
    return null;
  }, { timeoutMs: 15000 });

  const cancelResult = run("node", [SCRIPT, "cancel", jobId, "--json"], {
    cwd: repo,
    env
  });

  assert.equal(cancelResult.status, 0, cancelResult.stderr);
  const cancelPayload = JSON.parse(cancelResult.stdout);
  assert.equal(cancelPayload.status, "cancelled");
  assert.equal(cancelPayload.turnInterruptAttempted, true);
  assert.equal(cancelPayload.turnInterrupted, true);

  await waitFor(() => {
    const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
    return fakeState.lastInterrupt ?? null;
  });

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.deepEqual(fakeState.lastInterrupt, {
    threadId: runningJob.threadId,
    turnId: runningJob.turnId
  });

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("session end fully cleans up jobs for the ending session", async (t) => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const completedLog = path.join(jobsDir, "completed.log");
  const runningLog = path.join(jobsDir, "running.log");
  const otherSessionLog = path.join(jobsDir, "other.log");
  const completedJobFile = path.join(jobsDir, "review-completed.json");
  const runningJobFile = path.join(jobsDir, "review-running.json");
  const otherJobFile = path.join(jobsDir, "review-other.json");
  fs.writeFileSync(completedLog, "completed\n", "utf8");
  fs.writeFileSync(runningLog, "running\n", "utf8");
  fs.writeFileSync(otherSessionLog, "other\n", "utf8");
  fs.writeFileSync(completedJobFile, JSON.stringify({ id: "review-completed" }, null, 2), "utf8");
  fs.writeFileSync(otherJobFile, JSON.stringify({ id: "review-other" }, null, 2), "utf8");

  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: repo,
    detached: true,
    stdio: "ignore"
  });
  sleeper.unref();
  fs.writeFileSync(runningJobFile, JSON.stringify({ id: "review-running" }, null, 2), "utf8");

  t.after(() => {
    try {
      process.kill(-sleeper.pid, "SIGTERM");
    } catch {
      try {
        process.kill(sleeper.pid, "SIGTERM");
      } catch {
        // Ignore missing process.
      }
    }
  });

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs: [
          {
            id: "review-completed",
            status: "completed",
            title: "Codex Review",
            sessionId: "sess-current",
            logFile: completedLog,
            createdAt: "2026-03-18T15:30:00.000Z",
            updatedAt: "2026-03-18T15:31:00.000Z"
          },
          {
            id: "review-running",
            status: "running",
            title: "Codex Review",
            sessionId: "sess-current",
            pid: sleeper.pid,
            logFile: runningLog,
            createdAt: "2026-03-18T15:32:00.000Z",
            updatedAt: "2026-03-18T15:33:00.000Z"
          },
          {
            id: "review-other",
            status: "completed",
            title: "Codex Review",
            sessionId: "sess-other",
            logFile: otherSessionLog,
            createdAt: "2026-03-18T15:34:00.000Z",
            updatedAt: "2026-03-18T15:35:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const result = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    },
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      session_id: "sess-current",
      cwd: repo
    })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(otherSessionLog), true);
  assert.equal(fs.existsSync(otherJobFile), true);
  assert.deepEqual(
    fs.readdirSync(path.dirname(otherJobFile)).sort(),
    [path.basename(otherJobFile), path.basename(otherSessionLog)].sort()
  );

  await waitFor(() => {
    try {
      process.kill(sleeper.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.deepEqual(state.jobs.map((job) => job.id), ["review-other"]);
  const otherJob = state.jobs[0];
  assert.equal(otherJob.logFile, otherSessionLog);
});

test("stop hook runs a stop-time review task and blocks on findings when the review gate is enabled", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);
  const setupPayload = JSON.parse(setup.stdout);
  assert.equal(setupPayload.reviewGateEnabled, true);

  const taskResult = run("node", [SCRIPT, "task", "--write", "fix the issue"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(taskResult.status, 0, taskResult.stderr);

  const blocked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({
      cwd: repo,
      session_id: "sess-stop-review",
      last_assistant_message: "I completed the refactor and updated the retry logic."
    })
  });
  assert.equal(blocked.status, 0, blocked.stderr);
  const blockedPayload = JSON.parse(blocked.stdout);
  assert.equal(blockedPayload.decision, "block");
  assert.match(blockedPayload.reason, /Codex stop-time review found issues that still need fixes/i);
  assert.match(blockedPayload.reason, /Missing empty-state guard/i);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.match(fakeState.lastTurnStart.prompt, /<task>/i);
  assert.match(fakeState.lastTurnStart.prompt, /<compact_output_contract>/i);
  assert.match(fakeState.lastTurnStart.prompt, /Only review the work from the previous Claude turn/i);
  assert.match(fakeState.lastTurnStart.prompt, /I completed the refactor and updated the retry logic\./);

  const status = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: {
      ...buildEnv(binDir),
      CODEX_COMPANION_SESSION_ID: "sess-stop-review"
    }
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Codex Stop Gate Review/);
});

test("stop hook logs running tasks to stderr without blocking when the review gate is disabled", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = resolveStateDir(repo);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const runningLog = path.join(jobsDir, "task-running.log");
  fs.writeFileSync(runningLog, "running\n", "utf8");

  fs.writeFileSync(
    path.join(stateDir, "state.json"),
    `${JSON.stringify(
      {
        version: 1,
        config: {
          stopReviewGate: false
        },
        jobs: [
          {
            id: "task-live",
            status: "running",
            title: "Codex Task",
            jobClass: "task",
            sessionId: "sess-current",
            logFile: runningLog,
            createdAt: "2026-03-18T15:32:00.000Z",
            updatedAt: "2026-03-18T15:33:00.000Z"
          }
        ]
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const blocked = run("node", [STOP_HOOK], {
    cwd: repo,
    env: {
      ...process.env,
      CODEX_COMPANION_SESSION_ID: "sess-current"
    },
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(blocked.status, 0, blocked.stderr);
  assert.equal(blocked.stdout.trim(), "");
  assert.match(blocked.stderr, /Codex task task-live is still running/i);
  assert.match(blocked.stderr, /\/codex:status/i);
  assert.match(blocked.stderr, /\/codex:cancel task-live/i);
});

test("stop hook allows the stop when the review gate is enabled and the stop-time review task is clean", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "adversarial-clean");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo, session_id: "sess-stop-clean" })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "");
});

test("stop hook does not block when Codex is unavailable even if the review gate is enabled", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run(process.execPath, [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run(process.execPath, [STOP_HOOK], {
    cwd: repo,
    env: {
      ...process.env,
      PATH: ""
    },
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "");
  assert.match(allowed.stderr, /Codex is not set up for the review gate/i);
  assert.match(allowed.stderr, /Run \/codex:setup/i);
});

test("stop hook runs the actual task when auth status looks stale", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "refreshable-auth");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(setup.status, 0, setup.stderr);

  const allowed = run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo })
  });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.doesNotMatch(allowed.stderr, /Codex is not set up for the review gate/i);
  const payload = JSON.parse(allowed.stdout);
  assert.equal(payload.decision, "block");
  assert.match(payload.reason, /Missing empty-state guard/i);
});

test("commands lazily start and reuse one shared app-server after first use", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");

  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  const brokerSession = loadBrokerSession(repo);
  if (!brokerSession) {
    return;
  }

  const adversarial = run("node", [SCRIPT, "adversarial-review"], {
    cwd: repo,
    env
  });
  assert.equal(adversarial.status, 0, adversarial.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("setup reuses an existing shared app-server without starting another one", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const fakeStatePath = path.join(binDir, "fake-codex-state.json");

  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const env = buildEnv(binDir);

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env
  });
  assert.equal(review.status, 0, review.stderr);

  const brokerSession = loadBrokerSession(repo);
  if (!brokerSession) {
    return;
  }

  const setup = run("node", [SCRIPT, "setup", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(setup.status, 0, setup.stderr);

  const fakeState = JSON.parse(fs.readFileSync(fakeStatePath, "utf8"));
  assert.equal(fakeState.appServerStarts, 1);

  const cleanup = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({
      hook_event_name: "SessionEnd",
      cwd: repo
    })
  });
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("status reports shared session runtime when a lazy broker is active", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const review = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(review.status, 0, review.stderr);

  if (!loadBrokerSession(repo)) {
    return;
  }

  const result = run("node", [SCRIPT, "status"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Session runtime: shared session/);
});

test("setup and status honor --cwd when reading shared session runtime", () => {
  const targetWorkspace = makeTempDir();
  const invocationWorkspace = makeTempDir();

  saveBrokerSession(targetWorkspace, {
    endpoint: "unix:/tmp/fake-broker.sock"
  });

  const status = run("node", [SCRIPT, "status", "--cwd", targetWorkspace], {
    cwd: invocationWorkspace
  });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Session runtime: shared session/);

  const setup = run("node", [SCRIPT, "setup", "--cwd", targetWorkspace, "--json"], {
    cwd: invocationWorkspace
  });
  assert.equal(setup.status, 0, setup.stderr);
  const payload = JSON.parse(setup.stdout);
  assert.equal(payload.sessionRuntime.mode, "shared");
  assert.equal(payload.sessionRuntime.endpoint, "unix:/tmp/fake-broker.sock");
});

test("review forwards the requested model to the review thread", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--model", "gpt-6.2-astra"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastThreadStart.model, "gpt-6.2-astra");
});

test("adversarial review forwards the requested model the same way task does", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--model", "gpt-6.2-astra"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastThreadStart.model, "gpt-6.2-astra");
});

test("task names the thread after the <task> block of a structured prompt", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  const promptPath = path.join(repo, "prompt.txt");
  fs.writeFileSync(
    promptPath,
    [
      "Stay read-only.",
      "<task>",
      "Fix the flaky login test",
      "</task>",
      "<structured_output_contract>",
      "Return a numbered list.",
      "</structured_output_contract>"
    ].join("\n"),
    "utf8"
  );

  const result = run("node", [SCRIPT, "task", "--prompt-file", promptPath], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads[0].name, "Codex Companion Task: Fix the flaky login test");
});

test("task names the thread after the prompt when it has no <task> block", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  const promptPath = path.join(repo, "prompt.txt");
  fs.writeFileSync(promptPath, "check Map<string> typing in the auth module", "utf8");

  const result = run("node", [SCRIPT, "task", "--prompt-file", promptPath], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads[0].name, "Codex Companion Task: check Map<string> typing in the auth module");
});

test("task keeps -m in free-form prompt text instead of treating it as --model", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const statePath = path.join(binDir, "fake-codex-state.json");
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "task", "run python -m pytest and fix failures"], {
    cwd: repo,
    env: buildEnv(binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const fakeState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(fakeState.lastTurnStart.model, null);
  assert.equal(fakeState.lastTurnStart.prompt, "run python -m pytest and fix failures");
});

function deadPid() {
  const finished = run("node", ["-e", "process.stdout.write(String(process.pid))"], {});
  return Number(finished.stdout);
}

function writeStateWithJobs(workspace, jobs, jobFiles = {}) {
  const jobsDir = path.join(resolveStateDir(workspace), "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  for (const [jobId, payload] of Object.entries(jobFiles)) {
    fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
  fs.writeFileSync(
    path.join(resolveStateDir(workspace), "state.json"),
    `${JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs }, null, 2)}\n`,
    "utf8"
  );
}

test("status marks a job whose process is gone as failed instead of leaving it running", () => {
  const workspace = makeTempDir();
  const pid = deadPid();
  const stateDir = resolveStateDir(workspace);
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  const logFile = path.join(jobsDir, "task-lost.log");
  fs.writeFileSync(logFile, "[2026-03-18T15:30:00.000Z] Starting Codex Task.\n", "utf8");
  writeStateWithJobs(
    workspace,
    [
      {
        id: "task-lost",
        status: "running",
        phase: "investigating",
        title: "Codex Task",
        jobClass: "task",
        summary: "Investigate flaky test",
        threadId: "thr_lost",
        pid,
        logFile,
        createdAt: "2026-03-18T15:30:00.000Z",
        startedAt: "2026-03-18T15:30:01.000Z",
        updatedAt: "2026-03-18T15:30:02.000Z"
      }
    ],
    { "task-lost": { id: "task-lost", status: "running", title: "Codex Task", pid, logFile } }
  );

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: workspace });
  assert.equal(status.status, 0, status.stderr);
  const report = JSON.parse(status.stdout);
  assert.deepEqual(report.running, []);
  assert.equal(report.latestFinished.id, "task-lost");
  assert.equal(report.latestFinished.status, "failed");
  assert.match(report.latestFinished.errorMessage, new RegExp(`pid ${pid}\\) exited before the job recorded a result`));

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.jobs[0].status, "failed");
  assert.equal(state.jobs[0].pid, null);
  const stored = JSON.parse(fs.readFileSync(path.join(jobsDir, "task-lost.json"), "utf8"));
  assert.equal(stored.status, "failed");
  assert.match(fs.readFileSync(logFile, "utf8"), /exited before the job recorded a result/);

  const text = run("node", [SCRIPT, "status"], { cwd: workspace });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Error: The Codex job process \(pid \d+\) exited before the job recorded a result/);

  const result = run("node", [SCRIPT, "result", "task-lost"], { cwd: workspace });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /exited before the job recorded a result/);

  const cancel = run("node", [SCRIPT, "cancel", "task-lost"], { cwd: workspace });
  assert.equal(cancel.status, 1);
  assert.match(cancel.stderr, /Job task-lost is no longer running \(failed\)/);
});

test("a lost job keeps the final status its job file already recorded", () => {
  const workspace = makeTempDir();
  const pid = deadPid();
  writeStateWithJobs(
    workspace,
    [
      {
        id: "review-finished",
        status: "running",
        title: "Codex Review",
        jobClass: "review",
        pid,
        updatedAt: "2026-03-18T15:30:02.000Z"
      }
    ],
    {
      "review-finished": {
        id: "review-finished",
        status: "completed",
        phase: "done",
        completedAt: "2026-03-18T15:31:00.000Z",
        rendered: "# Codex Review\n\nNo material issues found.\n"
      }
    }
  );

  const status = run("node", [SCRIPT, "status", "review-finished", "--json"], { cwd: workspace });
  assert.equal(status.status, 0, status.stderr);
  const snapshot = JSON.parse(status.stdout);
  assert.equal(snapshot.job.status, "completed");
  assert.equal(snapshot.job.completedAt, "2026-03-18T15:31:00.000Z");
  assert.equal(snapshot.job.errorMessage, undefined);
});

test("task --resume-last continues the thread of a task whose worker died", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const firstRun = run("node", [SCRIPT, "task", "initial task", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(firstRun.status, 0, firstRun.stderr);
  const { threadId } = JSON.parse(firstRun.stdout);

  const stateFile = path.join(resolveStateDir(repo), "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const pid = deadPid();
  Object.assign(state.jobs[0], { status: "running", phase: "investigating", pid, completedAt: null });
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  const jobFile = path.join(resolveStateDir(repo), "jobs", `${state.jobs[0].id}.json`);
  const stored = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  fs.writeFileSync(jobFile, `${JSON.stringify({ ...stored, status: "running", phase: "investigating", pid }, null, 2)}\n`, "utf8");

  const candidate = run("node", [SCRIPT, "task-resume-candidate", "--json"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(candidate.status, 0, candidate.stderr);
  const payload = JSON.parse(candidate.stdout);
  assert.equal(payload.available, true);
  assert.equal(payload.candidate.status, "failed");
  assert.equal(payload.candidate.threadId, threadId);

  const resume = run("node", [SCRIPT, "task", "--resume-last", "follow up"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(resume.status, 0, resume.stderr);
  assert.equal(resume.stdout, "Resumed the prior run.\nFollow-up prompt accepted.\n");
});

test("a task whose turn fails on the Codex side stores the readable reason", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "turn-fails-with-error");
  initGitRepo(repo);

  const task = run("node", [SCRIPT, "task", "investigate the flaky test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(task.status, 1);
  assert.equal(
    task.stdout,
    "unexpected status 400 Bad Request: Unsupported value: ultra is not supported with this model.\n"
  );
  assert.match(task.stderr, /\[codex\] Codex error: unexpected status 400 Bad Request: Unsupported value: ultra/);

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(status.status, 0, status.stderr);
  const job = JSON.parse(status.stdout).latestFinished;
  assert.equal(job.status, "failed");
  assert.equal(job.summary, "unexpected status 400 Bad Request: Unsupported value: ultra is not supported with this model.");
  assert.equal(job.errorMessage, "unexpected status 400 Bad Request: Unsupported value: ultra is not supported with this model.");

  const text = run("node", [SCRIPT, "status"], { cwd: repo, env: buildEnv(binDir) });
  assert.match(text.stdout, /Error: unexpected status 400 Bad Request: Unsupported value: ultra is not supported with this model\./);
});

test("an error Codex will retry does not mark the task as failed", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "retry-then-complete");
  initGitRepo(repo);

  const task = run("node", [SCRIPT, "task", "investigate the flaky test"], {
    cwd: repo,
    env: buildEnv(binDir)
  });
  assert.equal(task.status, 0, task.stderr);
  assert.match(task.stderr, /Codex is retrying after an error: stream disconnected before completion/);
  assert.doesNotMatch(task.stderr, /Codex error:/);

  const status = run("node", [SCRIPT, "status", "--json"], { cwd: repo, env: buildEnv(binDir) });
  const job = JSON.parse(status.stdout).latestFinished;
  assert.equal(job.status, "completed");
  assert.equal(job.errorMessage, undefined);
});

function initCommittedRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function runStopHook(repo, binDir, input) {
  return run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo, session_id: "sess-gate", ...input })
  });
}

function countGateTurns(binDir) {
  const statePath = path.join(binDir, "fake-codex-state.json");
  return JSON.parse(fs.readFileSync(statePath, "utf8")).nextTurnId - 1;
}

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

function repoWithTwoCommits() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");
  run("git", ["commit", "-am", "read the id"], { cwd: repo });
  return repo;
}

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

function initTaskRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function readFakeState(binDir) {
  return JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
}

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
  assert.equal(fakeState.lastTurnStart.prompt.trim(), text);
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
  installFakeCodex(binDir, "interruptible-slow-task");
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

function resolveStateDirFor(repo, env) {
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = env.CLAUDE_PLUGIN_DATA;
  try {
    return resolveStateDir(repo);
  } finally {
    if (previous === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previous;
    }
  }
}

function isolatedEnv(binDir) {
  return { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };
}

/**
 * Deletes a repository the way a user would after its Claude Code session ended: the session's
 * broker runs in the folder, and Windows does not delete a folder a process runs in.
 */
function removeRepository(repo, env) {
  run("node", [SESSION_HOOK, "SessionEnd"], { cwd: repo, env, input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo }) });
  fs.rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

function latestJobId(repo, env) {
  const snapshot = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout);
  return (snapshot.running[0] ?? snapshot.latestFinished).id;
}

test("status --all-workspaces lists jobs from every repository, including deleted folders", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir);
  const repoA = initTaskRepo();
  const repoB = initTaskRepo();
  const repoGone = initTaskRepo();
  for (const repo of [repoA, repoB, repoGone]) {
    assert.equal(run("node", [SCRIPT, "task", `look around ${path.basename(repo)}`], { cwd: repo, env }).status, 0);
  }
  const [rootA, rootB, rootGone] = [repoA, repoB, repoGone].map(workspaceRootOf);
  removeRepository(repoGone, env);

  const result = run("node", [SCRIPT, "status", "--all-workspaces"], { cwd: repoA, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^# Codex Jobs In All Workspaces\n/);
  assert.ok(result.stdout.includes(`- ${rootA}: 1 job\n`), result.stdout);
  assert.ok(result.stdout.includes(`- ${rootB}: 1 job\n`), result.stdout);
  assert.ok(result.stdout.includes(`- ${rootGone} (folder no longer exists): 1 job\n`), result.stdout);
  assert.ok(result.stdout.includes(`| ${path.basename(repoGone)} | task-`), result.stdout);
  assert.match(result.stdout, /\| completed \| gpt-6\.2-sol \| just now \|/);

  const json = JSON.parse(run("node", [SCRIPT, "status", "--all-workspaces", "--json"], { cwd: repoB, env }).stdout);
  assert.equal(json.workspaces.length, 3);
  assert.equal(json.totalJobs, 3);
  assert.deepEqual(new Set(json.jobs.map((job) => job.workspaceRoot)), new Set([rootA, rootB, rootGone]));
});

test("result, status and cancel accept a job id recorded in another repository", async () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-slow-task");
  const env = isolatedEnv(binDir);
  const repoA = initTaskRepo();
  const repoB = initTaskRepo();

  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work in A"], { cwd: repoA, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => {
    const snapshot = JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repoA, env }).stdout);
    return snapshot.job.status === "running" && snapshot.job.turnId;
  }, { timeoutMs: 10000 });

  const status = run("node", [SCRIPT, "status", jobId.slice(0, -2)], { cwd: repoB, env });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, new RegExp(`${jobId} \\| running`));

  const cancelled = run("node", [SCRIPT, "cancel", jobId, "--json"], { cwd: repoB, env });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).turnInterrupted, true);
  assert.equal(JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repoA, env }).stdout).job.status, "cancelled");

  const result = run("node", [SCRIPT, "result", jobId], { cwd: repoB, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Cancelled by user\./);

  const unknown = run("node", [SCRIPT, "result", "task-nope"], { cwd: repoB, env });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /No job found for "task-nope"/);
});

test("clear removes finished jobs, keeps running ones and archives their task threads", async () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-slow-task");
  const env = isolatedEnv(binDir);
  const repo = initTaskRepo();

  const slow = JSON.parse(run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env }).stdout);
  await waitFor(() => {
    const snapshot = JSON.parse(run("node", [SCRIPT, "status", slow.jobId, "--json"], { cwd: repo, env }).stdout);
    return snapshot.job.status === "running" && snapshot.job.threadId;
  }, { timeoutMs: 10000 });
  run("node", [SCRIPT, "cancel", slow.jobId], { cwd: repo, env });
  const cancelledThread = JSON.parse(run("node", [SCRIPT, "status", slow.jobId, "--json"], { cwd: repo, env }).stdout).job.threadId;

  const running = JSON.parse(run("node", [SCRIPT, "task", "--background", "--json", "more slow work"], { cwd: repo, env }).stdout);
  await waitFor(() => {
    const snapshot = JSON.parse(run("node", [SCRIPT, "status", running.jobId, "--json"], { cwd: repo, env }).stdout);
    return snapshot.job.status === "running" && snapshot.job.threadId;
  }, { timeoutMs: 10000 });

  const jobsDir = path.join(resolveStateDirFor(repo, env), "jobs");
  assert.ok(fs.existsSync(path.join(jobsDir, `${slow.jobId}.json`)));

  const cleared = run("node", [SCRIPT, "clear", "--archive-threads", "--json"], { cwd: repo, env });
  assert.equal(cleared.status, 0, cleared.stderr || cleared.stdout);
  const report = JSON.parse(cleared.stdout);
  assert.deepEqual(report.workspaces[0].removed, [slow.jobId]);
  assert.deepEqual(report.workspaces[0].kept, [running.jobId]);
  assert.deepEqual(report.archive.archived, [cancelledThread]);
  assert.deepEqual(readFakeState(binDir).archivedThreads, [cancelledThread]);
  assert.ok(!fs.existsSync(path.join(jobsDir, `${slow.jobId}.json`)));
  assert.ok(!fs.existsSync(path.join(jobsDir, `${slow.jobId}.log`)));
  assert.ok(fs.existsSync(path.join(jobsDir, `${running.jobId}.json`)));

  const text = run("node", [SCRIPT, "clear"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes(`kept 1 active job (${running.jobId})`), text.stdout);

  run("node", [SCRIPT, "cancel", running.jobId], { cwd: repo, env });
  const again = run("node", [SCRIPT, "clear"], { cwd: repo, env });
  assert.ok(again.stdout.includes(`removed 1 finished job (${running.jobId})`), again.stdout);
  assert.match(run("node", [SCRIPT, "clear"], { cwd: repo, env }).stdout, /No finished Codex jobs to clear\./);
});

test("clear leaves a thread a kept job still uses and skips review threads", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir);
  const repo = initTaskRepo();

  run("node", [SCRIPT, "task", "start the work"], { cwd: repo, env });
  const firstJob = latestJobId(repo, env);
  run("node", [SCRIPT, "task", "--resume-last", "keep going"], { cwd: repo, env });
  run("node", [SCRIPT, "review"], { cwd: repo, env });
  const reviewJob = latestJobId(repo, env);

  const one = JSON.parse(run("node", [SCRIPT, "clear", firstJob, "--archive-threads", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(one.workspaces[0].removed, [firstJob]);
  assert.deepEqual(one.archive.skipped, ["thr_1"]);
  assert.deepEqual(one.archive.archived, []);

  const review = run("node", [SCRIPT, "clear", reviewJob, "--archive-threads"], { cwd: repo, env });
  assert.equal(review.status, 0, review.stderr);
  assert.match(review.stdout, /No Codex task threads to archive\./);
});

test("clear --all-workspaces drops the state of deleted folders and clear takes a job id from another repository", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = isolatedEnv(binDir);
  const repoA = initTaskRepo();
  const repoB = initTaskRepo();
  const repoGone = initTaskRepo();
  for (const repo of [repoA, repoB, repoGone]) {
    run("node", [SCRIPT, "task", "look around"], { cwd: repo, env });
  }
  const jobA = latestJobId(repoA, env);
  const goneStateDir = resolveStateDirFor(repoGone, env);
  const rootGone = workspaceRootOf(repoGone);
  removeRepository(repoGone, env);

  const one = JSON.parse(run("node", [SCRIPT, "clear", jobA, "--json"], { cwd: repoB, env }).stdout);
  assert.equal(one.workspaces[0].workspaceRoot, workspaceRootOf(repoA));
  assert.deepEqual(one.workspaces[0].removed, [jobA]);
  assert.equal(one.workspaces[0].stateRemoved, false);

  const both = run("node", [SCRIPT, "clear", jobA, "--all-workspaces"], { cwd: repoB, env });
  assert.equal(both.status, 1);
  assert.match(both.stderr, /Pass either a job id or --all-workspaces/);

  const all = run("node", [SCRIPT, "clear", "--all-workspaces"], { cwd: repoB, env });
  assert.equal(all.status, 0, all.stderr);
  assert.ok(all.stdout.includes(`- ${rootGone} (folder no longer exists): removed 1 finished job`), all.stdout);
  assert.match(all.stdout, /removed the plugin state of this missing folder/);
  assert.ok(!fs.existsSync(goneStateDir));

  const status = run("node", [SCRIPT, "status", "--all-workspaces"], { cwd: repoB, env });
  assert.match(status.stdout, /No Codex jobs are recorded in any workspace\./);
});

test("the retired spark shortcut stops with a pointer instead of starting a run", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);

  for (const args of [
    ["task", "--model", "spark", "fix it"],
    ["review", "--model", "Spark"],
    ["adversarial-review", "--model", "spark"],
    ["setup", "--review-gate-model", "spark"]
  ]) {
    const result = run("node", [SCRIPT, ...args], { cwd: repo, env });
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /`spark` stood for gpt-5\.3-codex-spark, which Codex retired on 2026-09-14\./);
    assert.match(result.stderr, /--model gpt-6-luna/);
  }
  assert.equal(fs.existsSync(path.join(binDir, "fake-codex-state.json")) ? readFakeState(binDir).lastTurnStart : undefined, undefined);
});
