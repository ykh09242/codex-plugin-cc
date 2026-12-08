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
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env: buildEnv(binDir), readFakeState };
}

test("clear --delete-threads deletes the Codex threads of cleared rescue jobs for good", () => {
  const { repo, env, readFakeState } = setUp();

  const first = JSON.parse(run("node", [SCRIPT, "task", "--json", "first task"], { cwd: repo, env }).stdout);
  const second = JSON.parse(run("node", [SCRIPT, "task", "--fresh", "--json", "second task"], { cwd: repo, env }).stdout);
  run("node", [SCRIPT, "review"], { cwd: repo, env });

  const cleared = run("node", [SCRIPT, "clear", "--delete-threads"], { cwd: repo, env });
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.match(
    cleared.stdout,
    new RegExp(`Deleted 2 Codex threads \\((${second.threadId}, ${first.threadId}|${first.threadId}, ${second.threadId})\\); they are gone from \`codex resume\` and cannot be restored\\.`)
  );
  assert.deepEqual([...readFakeState().deletedThreads].sort(), [first.threadId, second.threadId].sort());
  assert.equal(readFakeState().archivedThreads, undefined);

  const json = JSON.parse(run("node", [SCRIPT, "clear", "--delete-threads", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(json.deletion, { deleted: [], failed: [], skipped: [] });
  assert.match(run("node", [SCRIPT, "clear", "--delete-threads"], { cwd: repo, env }).stdout, /No finished Codex jobs to clear\./);
});

test("clear --delete-threads keeps a thread a kept job still uses, and refuses --archive-threads with it", () => {
  const { repo, env, readFakeState } = setUp();

  run("node", [SCRIPT, "task", "start the work"], { cwd: repo, env });
  const firstJob = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout).job.id;
  const resumed = JSON.parse(run("node", [SCRIPT, "task", "--resume-last", "--json", "keep going"], { cwd: repo, env }).stdout);

  const one = run("node", [SCRIPT, "clear", firstJob, "--delete-threads"], { cwd: repo, env });
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, new RegExp(`Kept 1 Codex thread because a job that was kept still uses it \\(${resumed.threadId}\\)\\.`));
  assert.equal(readFakeState().deletedThreads, undefined);

  const both = run("node", [SCRIPT, "clear", "--archive-threads", "--delete-threads"], { cwd: repo, env });
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /Choose --archive-threads \(reversible with `codex unarchive`\) or --delete-threads \(permanent\), not both\./);
});
