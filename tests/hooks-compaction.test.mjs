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
  return { repo, env: buildEnv(binDir) };
}

test("a rescue run reports the Codex hooks that blocked or failed and how often Codex compacted its context", () => {
  const { repo, env } = setUp("hooks-and-compaction");

  const json = run("node", [SCRIPT, "task", "--json", "clean up the build"], { cwd: repo, env });
  assert.equal(json.status, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  // A hook that ran and let things be is not worth a line.
  assert.deepEqual(payload.hookRuns, [
    { event: "PreToolUse", status: "blocked", message: "rm is not allowed here", source: "/home/me/.codex/hooks.json" },
    { event: "Stop", status: "failed", message: "hook exited with code 1", source: "/home/me/.codex/hooks.json" }
  ]);
  assert.equal(payload.compactions, 2);

  const text = run("node", [SCRIPT, "task", "clean up the build"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(
    text.stdout,
    /\nCodex hooks that blocked, stopped or failed:\n- PreToolUse hook blocked: rm is not allowed here \(\/home\/me\/\.codex\/hooks\.json\)\n- Stop hook failed: hook exited with code 1 \(\/home\/me\/\.codex\/hooks\.json\)\n/
  );
  assert.match(text.stdout, /\nCodex compacted its context 2 times during this run: it went on from a summary of the conversation before that\.\n/);

  // The job's log has them as they happened, and /codex:result shows the footer again.
  const status = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout);
  const log = fs.readFileSync(status.latestFinished.logFile, "utf8");
  assert.match(log, /Codex PreToolUse hook blocked: rm is not allowed here/);
  assert.match(log, /Codex Stop hook failed: hook exited with code 1/);
  assert.match(log, /Codex compacted the conversation to stay within its context window\./);
  const result = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.match(result.stdout, /Codex hooks that blocked, stopped or failed:\n- PreToolUse hook blocked/);
  assert.match(result.stdout, /Codex compacted its context 2 times/);
});

test("a run without hook trouble or compaction adds neither footer", () => {
  const { repo, env } = setUp();
  const json = JSON.parse(run("node", [SCRIPT, "task", "--json", "look around"], { cwd: repo, env }).stdout);
  assert.equal(json.hookRuns, undefined);
  assert.equal(json.compactions, undefined);
  const text = run("node", [SCRIPT, "task", "look around"], { cwd: repo, env }).stdout;
  assert.doesNotMatch(text, /Codex hooks|compacted/);
});
