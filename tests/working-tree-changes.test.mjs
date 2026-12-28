import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function initRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "*.log\n");
  fs.writeFileSync(path.join(repo, "staged.txt"), "one\n");
  run("git", ["add", "-A"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "staged.txt"), "one\ntwo\n");
  run("git", ["add", "staged.txt"], { cwd: repo });
  return repo;
}

test("a writing task lists the files Codex changed with shell commands and keeps the patch", () => {
  const repo = initRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "shell-edits");
  const env = buildEnv(binDir);
  const indexBefore = run("git", ["diff", "--cached"], { cwd: repo }).stdout;

  const result = run("node", [SCRIPT, "task", "--write", "--json", "format everything"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.fileChanges, [
    { path: "README.md", change: "modified" },
    { path: "gen/out.txt", change: "added" }
  ]);
  assert.ok(payload.touchedFiles.some((file) => file.endsWith(path.join("gen", "out.txt"))));
  assert.ok(fs.existsSync(payload.diffFile));

  // The snapshots leave the user's index alone and add nothing to git status.
  assert.equal(run("git", ["diff", "--cached"], { cwd: repo }).stdout, indexBefore);
  assert.equal(run("git", ["stash", "list"], { cwd: repo }).stdout, "");

  const shown = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Files changed during the Codex run:\n {2}M README\.md\n {2}A gen\/out\.txt\nFull diff: \/codex:result task-[\w-]+ --diff\n/);

  const diff = run("node", [SCRIPT, "result", "--diff"], { cwd: repo, env });
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(diff.stdout, /^# Diff of task-/);
  assert.match(diff.stdout, /```diff\ndiff --git a\/README\.md b\/README\.md\n/);
  assert.match(diff.stdout, /\+formatted\n/);
  assert.match(diff.stdout, /new file mode 100644\n[^\n]*\n--- \/dev\/null\n\+\+\+ b\/gen\/out\.txt\n/);
  assert.doesNotMatch(diff.stdout, /build\.log|staged\.txt/);

  const diffJson = JSON.parse(run("node", [SCRIPT, "result", "--diff", "--json"], { cwd: repo, env }).stdout);
  assert.equal(diffJson.diff, fs.readFileSync(payload.diffFile, "utf8"));
});

test("a patch write failure leaves the answer, the worker's status and its undo backup usable", () => {
  const repo = initRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "mixed-edits");
  run("git", ["config", "core.autocrlf", "false"], { cwd: repo });
  const env = buildEnv(binDir);
  const fault = path.join(binDir, "busy-patch.cjs");
  fs.writeFileSync(fault, `
    const fs = require("node:fs");
    const write = fs.writeFileSync;
    fs.writeFileSync = function(file, ...args) {
      if (typeof file === "string" && file.endsWith(".diff")) {
        throw Object.assign(new Error("patch file busy"), { code: "EBUSY" });
      }
      return write(file, ...args);
    };
  `);
  const result = run("node", ["--require", fault, SCRIPT, "task", "--write", "--json", "format files"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.ok(answer.rawOutput.trim());
  assert.equal(answer.diffFile, null);
  assert.match(answer.warnings.join("\n"), /patch file busy/);
  assert.ok(fs.existsSync(answer.undoFile));
  const stored = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout);
  assert.equal(stored.job.status, "completed");
  assert.equal(stored.storedJob.result.rawOutput, answer.rawOutput);
  const undo = run("node", [SCRIPT, "undo"], { cwd: repo, env });
  assert.equal(undo.status, 0, undo.stderr);
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "hello\n");
  assert.equal(fs.readFileSync(path.join(repo, "notes.txt"), "utf8"), "edited by someone else meanwhile\n");
});

test("a failed checkout cannot advertise a missing or partial backup as safe to restore", () => {
  for (const partial of [false, true]) {
    const repo = initRepo();
    const binDir = makeTempDir();
    installFakeCodex(binDir, "mixed-edits");
    const env = buildEnv(binDir);
    const fault = path.join(binDir, "partial-checkout.cjs");
    fs.writeFileSync(fault, `
      const cp = require("node:child_process");
      const spawn = cp.spawnSync;
      cp.spawnSync = (file, args, options) => {
        if (file === "git" && args.includes("checkout-index")) {
          const dest = args.find((arg) => arg.startsWith("--prefix=")).slice(9);
          if (${partial}) require("node:fs").writeFileSync(dest + "README.md", "truncated");
          return { status: 1, stdout: "", stderr: "checkout failed" };
        }
        return spawn(file, args, options);
      };
      require("node:module").syncBuiltinESMExports();
    `);
    const result = run("node", ["--require", fault, SCRIPT, "task", "--write", "--json", "format files"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const answer = JSON.parse(result.stdout);
    assert.ok(answer.rawOutput.trim());
    assert.ok(fs.existsSync(answer.diffFile));
    assert.match(answer.warnings.join("\n"), /could not save the undo backup/i);
    assert.ok(!answer.undoFile);
    const edited = fs.readFileSync(path.join(repo, "README.md"), "utf8");
    run("node", [SCRIPT, "undo", "--all"], { cwd: repo, env });
    assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), edited);
  }
});

test("result --diff explains when a run saved no diff", () => {
  const repo = initRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "shell-edits");
  const env = buildEnv(binDir);

  // A read-only run takes no snapshot (the fake still writes, but Codex's sandbox would not let it).
  const readOnly = run("node", [SCRIPT, "task", "--json", "look around"], { cwd: repo, env });
  assert.equal(readOnly.status, 0, readOnly.stderr);
  assert.equal(JSON.parse(readOnly.stdout).diffFile, null);

  const diff = run("node", [SCRIPT, "result", "--diff"], { cwd: repo, env });
  assert.equal(diff.status, 0, diff.stderr);
  assert.match(diff.stdout, /^No diff was saved for task-[\w-]+\. A diff is saved for rescue runs that could write and changed files: in a Git repository every change in the working tree, elsewhere the edits Codex made with its patch tool\.\n$/);
});

test("Codex's own file list still counts for files the snapshot cannot see", () => {
  const repo = initRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-file-changes");

  const result = run("node", [SCRIPT, "task", "--write", "--json", "fix the id access"], { cwd: repo, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  // The fake reports patches without writing them, so only Codex's list knows about them.
  assert.deepEqual(payload.fileChanges.map((entry) => entry.path), ["src/app.js", "src/new.js", "old.md", "legacy.js"]);
  assert.equal(payload.diffFile, null);
});
