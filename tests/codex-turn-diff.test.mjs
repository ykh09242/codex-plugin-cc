import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

const NOTES_DIFF = "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+new\n";
const ADDED_DIFF = "diff --git a/added.txt b/added.txt\nnew file mode 100644\n--- /dev/null\n+++ b/added.txt\n@@ -0,0 +1 @@\n+fresh\n";

function setUp({ git = false, behavior = "patch-diff" } = {}) {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, "notes.txt"), "old\n");
  if (git) {
    initGitRepo(dir);
    run("git", ["add", "-A"], { cwd: dir });
    run("git", ["commit", "-m", "init"], { cwd: dir });
  }
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  return { dir, env: { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-turn-diff" } };
}

test("outside a Git repository a writing run keeps Codex's own diff of its patch edits", () => {
  const { dir, env } = setUp();
  const result = run("node", [SCRIPT, "task", "--write", "--json", "update the notes"], { cwd: dir, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.diffSource, "codex");
  // The latest diff of the run's turn, without the diff of another thread's turn.
  assert.equal(fs.readFileSync(payload.diffFile, "utf8"), NOTES_DIFF + ADDED_DIFF);

  const shown = run("node", [SCRIPT, "result"], { cwd: dir, env });
  assert.match(shown.stdout, /Files changed by Codex:\n {2}M notes\.txt\n {2}A added\.txt\nFull diff: \/codex:result task-[\w-]+ --diff\n/);

  const diff = run("node", [SCRIPT, "result", "--diff"], { cwd: dir, env });
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(diff.stdout, /^# Diff of task-[\w-]+\n\nThis folder is not a Git repository, so this is Codex's own diff of the edits it made with its patch tool\. Changes its shell commands made are not in it\.\n\n```diff\ndiff --git a\/notes\.txt b\/notes\.txt\n/);
  assert.match(diff.stdout, /\+\+\+ b\/added\.txt\n@@ -0,0 \+1 @@\n\+fresh\n```\n$/);
  const diffJson = JSON.parse(run("node", [SCRIPT, "result", "--diff", "--json"], { cwd: dir, env }).stdout);
  assert.equal(diffJson.diffSource, "codex");
});

test("in a Git repository the working tree comparison decides, not Codex's diff", () => {
  const { dir, env } = setUp({ git: true });
  const result = run("node", [SCRIPT, "task", "--write", "--json", "update the notes"], { cwd: dir, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  // The fake reports edits it never wrote, so the working tree shows no change and no diff is kept.
  assert.equal(payload.diffFile, null);
  assert.equal(payload.diffSource, undefined);
});

test("default undo accepts an exact new file from the task turn even if fileChange was lost", () => {
  const { dir, env } = setUp({ git: true, behavior: "diff-only" });
  const result = run("node", [SCRIPT, "task", "--write", "--json", "create a source file"], { cwd: dir, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.undoUnreported, ["generated.txt", "notes.txt"]);
  const undone = run("node", [SCRIPT, "undo", "--json"], { cwd: dir, env });
  assert.equal(undone.status, 0, undone.stderr);
  assert.deepEqual(JSON.parse(undone.stdout).restored, [{ path: "added.txt", change: "added" }]);
  assert.equal(fs.existsSync(path.join(dir, "added.txt")), false);
  assert.equal(fs.readFileSync(path.join(dir, "notes.txt"), "utf8"), "new\n");
  assert.equal(fs.readFileSync(path.join(dir, "generated.txt"), "utf8"), "unrelated\n");
});

test("a patch without a matching turn/start response cannot claim an unreported file", () => {
  const { dir, env } = setUp({ git: true, behavior: "diff-only-no-id" });
  const result = run("node", [SCRIPT, "task", "--write", "--json", "create a source file"], { cwd: dir, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.undoUnreported, ["added.txt", "generated.txt", "notes.txt"]);
  const manifest = JSON.parse(fs.readFileSync(payload.undoFile, "utf8"));
  assert.equal(manifest.files.find((entry) => entry.path === "added.txt").patchVerified, true);
});

test("a read-only run outside a Git repository keeps no diff", () => {
  const { dir, env } = setUp();
  const result = run("node", [SCRIPT, "task", "--json", "look at the notes"], { cwd: dir, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).diffFile, null);
  const diff = run("node", [SCRIPT, "result", "--diff"], { cwd: dir, env });
  assert.match(diff.stdout, /No diff was saved for task-[\w-]+\. A diff is saved for rescue runs that could write and changed files: in a Git repository every change in the working tree, elsewhere the edits Codex made with its patch tool\./);
});
