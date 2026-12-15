import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { snapshotWorkingTree } from "../plugins/codex/scripts/lib/git.mjs";
import { applyUndo, planUndo, readUndoManifest, recordUndoSnapshot } from "../plugins/codex/scripts/lib/undo.mjs";

function setup() {
  const repo = makeTempDir();
  initGitRepo(repo);
  const git = (...args) => {
    const result = run("git", args, { cwd: repo });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("config", "core.autocrlf", "false");
  const file = (name) => path.join(repo, name);
  const write = (name, text) => fs.writeFileSync(file(name), text);
  const read = (name) => fs.readFileSync(file(name), "utf8");
  const record = (change, options) => {
    const before = snapshotWorkingTree(repo);
    change();
    const after = snapshotWorkingTree(repo);
    const manifestFile = recordUndoSnapshot(before, after, path.join(makeTempDir(), "undo"), options);
    assert.ok(manifestFile);
    const manifest = readUndoManifest(manifestFile);
    const plan = (all = false) => planUndo(manifest, { manifestFile, all });
    const apply = (steps = plan()) => applyUndo(manifestFile, manifest, steps);
    return { before, manifest, plan, apply, backup: (name) => path.join(path.dirname(manifestFile), "files", name) };
  };
  return { file, git, read, write, record };
}

for (const all of [false, true]) {
  test(`undo preserves existing ignored files after unignoring them${all ? " with --all" : " and editing them"}`, () => {
    const { file, git, read, write, record } = setup();
    fs.mkdirSync(file("private"));
    write(".gitignore", "notes.txt\nprivate/\n");
    write("notes.txt", "original\n");
    write("private/data", "existing\n");
    const { before, apply, plan } = record(() => {
      write(".gitignore", "");
      if (!all) {
        write("notes.txt", "edited\n");
      }
      write("new.txt", "actually new\n");
    }, { reportedPaths: all ? [] : [".gitignore", "notes.txt", "private/data", "new.txt"] });
    assert.equal(git("ls-tree", "-r", "--name-only", before.tree), ".gitignore\n");
    const steps = plan(all);
    assert.deepEqual(steps.notRestorable.map((entry) => entry.path), ["notes.txt", "private/data"]);
    assert.deepEqual(apply(steps).failed, []);
    assert.equal(read("notes.txt"), all ? "original\n" : "edited\n");
    assert.equal(read("private/data"), "existing\n");
    assert.equal(read(".gitignore"), "notes.txt\nprivate/\n");
    assert.equal(fs.existsSync(file("new.txt")), false);
  });
}

for (const failure of ["missing backup", "occupied source", "write failure", "source occupied after preview"]) {
  test(`undo keeps a rename destination until the source is restored and can retry after ${failure}`, () => {
    const { file, read, write, record } = setup();
    write("notes.txt", "only copy\n");
    const { backup, apply, plan } = record(() => fs.renameSync(file("notes.txt"), file("new.txt")));
    const saved = backup("notes.txt");
    if (failure === "missing backup") {
      fs.renameSync(saved, saved + ".away");
    } else if (failure === "occupied source") {
      write("notes.txt", "other work\n");
    }
    const steps = plan();
    if (failure === "write failure") {
      fs.renameSync(saved, saved + ".away");
    } else if (failure === "source occupied after preview") {
      write("notes.txt", "other work\n");
    } else {
      assert.equal(steps.restore.length, 0);
    }
    assert.deepEqual(apply(steps).restored, []);
    assert.equal(read("new.txt"), "only copy\n");
    if (fs.existsSync(saved + ".away")) {
      fs.renameSync(saved + ".away", saved);
    } else {
      assert.equal(read("notes.txt"), "other work\n");
      fs.rmSync(file("notes.txt"));
    }
    assert.equal(apply().restored.length, 2);
    assert.equal(read("notes.txt"), "only copy\n");
    assert.equal(fs.existsSync(file("new.txt")), false);
  });
}

test("undo honors an explicit move even when the destination bears no resemblance to the source", () => {
  const { file, write, read, record } = setup();
  write("old.txt", "before\n");
  const { apply } = record(() => {
    fs.rmSync(file("old.txt"));
    write("new.txt", "different\n");
  }, { reportedMoves: new Map([["new.txt", "old.txt"]]) });
  write("old.txt", "unrelated\n");
  assert.deepEqual(apply().restored, []);
  assert.equal(read("new.txt"), "different\n");
  assert.equal(read("old.txt"), "unrelated\n");
});

for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
  test(`undo reads the actual file despite ${flag} and leaves the index intact`, () => {
    const { git, file, write, read, record } = setup();
    write("file", "base\n");
    git("add", "file");
    const { plan, apply } = record(() => write("file", "task\n"));
    git("add", "file");
    git("update-index", flag, "file");
    write("file", "user\n");
    const index = fs.readFileSync(file(".git/index"));
    const steps = plan();
    assert.deepEqual(steps.changedSince.map((entry) => entry.path), ["file"]);
    assert.deepEqual(apply(steps).restored, []);
    assert.equal(read("file"), "user\n");
    assert.deepEqual(fs.readFileSync(file(".git/index")), index);
  });

  test(`undo cannot replace an unrecorded draft when the job clears ${flag}`, () => {
    const { git, file, write, read, record } = setup();
    write("anchor", "other tracked file\n");
    write("file", "index version\n");
    git("add", ".");
    git("update-index", flag, "file");
    write("file", "personal draft\n");
    const index = fs.readFileSync(file(".git/index"));
    const { apply, plan } = record(() => {
      assert.deepEqual(fs.readFileSync(file(".git/index")), index);
      git("update-index", flag.replace("--", "--no-"), "file");
      write("file", "task\n");
    });
    const steps = plan(true);
    assert.deepEqual(steps.notRestorable.map((entry) => entry.path), ["file"]);
    assert.deepEqual(apply(steps).restored, []);
    assert.equal(read("file"), "task\n");
  });
}

test("undo distinguishes two Korean spellings on filesystems that store them separately", (t) => {
  const { file, read, write, record } = setup();
  const composed = "가.txt";
  const decomposed = composed.normalize("NFD");
  write(composed, "check");
  const separate = !fs.existsSync(file(decomposed));
  fs.rmSync(file(composed));
  if (!separate) {
    return t.skip("these names refer to the same file on this volume");
  }
  const { apply, plan } = record(() => {
    write(composed, "task\n");
    write(decomposed, "user\n");
  }, { reportedPaths: [composed] });
  assert.deepEqual(plan().notReported.map((entry) => entry.path), [decomposed]);
  apply();
  assert.equal(fs.existsSync(file(composed)), false);
  assert.equal(read(decomposed), "user\n");
});

test("undo compares the reported patch to each path and preserves concurrent changes even with --all", () => {
  const { git, read, write, record } = setup();
  write("shared.txt", "first\nsecond\n");
  write("alone.txt", "first\nsecond\n");
  const turnDiff = ["shared.txt", "alone.txt"].map((name) =>
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,2 +1,2 @@\n-first\n+task\n second\n`
  ).join("");
  const { plan, apply } = record(() => {
    write("shared.txt", "task\nuser\n");
    write("alone.txt", "task\nsecond\n");
    write("earlier.txt", "absent from the patch\n");
  }, { reportedPaths: ["shared.txt", "alone.txt", "earlier.txt"], turnDiff });
  assert.equal(git("ls-files"), "");
  for (const all of [false, true]) {
    const steps = plan(all);
    assert.deepEqual(steps.restore.map((entry) => entry.path), ["alone.txt"]);
    assert.deepEqual(steps.notRestorable.map((entry) => entry.path), ["earlier.txt", "shared.txt"]);
  }
  assert.deepEqual(apply(plan(true)).failed, []);
  assert.equal(read("shared.txt"), "task\nuser\n");
  assert.equal(read("alone.txt"), "first\nsecond\n");
  assert.equal(read("earlier.txt"), "absent from the patch\n");
});

test("undo --all checks the patch even when the file's change notification is missing", () => {
  const { read, write, record } = setup();
  write("shared.txt", "first\nsecond\n");
  const turnDiff = "diff --git a/shared.txt b/shared.txt\n--- a/shared.txt\n+++ b/shared.txt\n@@ -1,2 +1,2 @@\n-first\n+task\n second\n";
  const { plan, apply } = record(() => {
    write("shared.txt", "task\nuser\n");
    write("generated.txt", "from a formatter\n");
  }, { reportedPaths: [], turnDiff });
  assert.deepEqual(plan(true).restore.map((entry) => entry.path), ["generated.txt"]);
  assert.deepEqual(plan(true).notRestorable.map((entry) => entry.path), ["shared.txt"]);
  apply(plan(true));
  assert.equal(read("shared.txt"), "task\nuser\n");
});

test("undo holds an unverifiable patch, but can still restore earlier versions recorded by legacy manifests", () => {
  const { write, read, record } = setup();
  write("old.txt", "base\n");
  const { plan, apply, manifest } = record(() => {
    write("old.txt", "task\n");
    write("existing.txt", "possibly ignored\n");
  }, { turnDiff: "invalid patch\n" });
  assert.equal(plan().notRestorable.length, 2);
  assert.equal(apply(plan(true)).restored.length, 0);
  assert.equal(read("old.txt"), "task\n");

  manifest.version = 2;
  for (const entry of manifest.files) {
    delete entry.patchVerified;
    delete entry.unsafeReason;
  }
  assert.deepEqual(plan(true).notRestorable.map((entry) => entry.path), ["existing.txt"]);
  assert.equal(apply(plan(true)).restored.length, 1);
  assert.equal(read("old.txt"), "base\n");
  assert.equal(read("existing.txt"), "possibly ignored\n");
});
