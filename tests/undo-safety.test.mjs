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

for (const added of [false, true]) {
  test(`undo preserves edits made after planning to ${added ? "an unreported addition with --all" : "a modified file"}`, () => {
    const { file, read, write, record } = setup();
    if (!added) {
      write("shared.txt", "original\n");
    }
    const { apply, plan } = record(() => {
      write("shared.txt", "task\n");
      write("other.txt", "independent\n");
    }, { reportedPaths: added ? ["other.txt"] : ["other.txt", "shared.txt"] });
    const steps = plan(added);
    assert.deepEqual(steps.restore.map((entry) => entry.path), ["other.txt", "shared.txt"]);
    write("shared.txt", "user\n");

    const outcome = apply(steps);
    assert.equal(fs.existsSync(file("shared.txt")), true);
    assert.equal(read("shared.txt"), "user\n");
    assert.deepEqual(outcome.failed.map((entry) => entry.path), ["shared.txt"]);
    assert.deepEqual(outcome.restored.map((entry) => entry.path), ["other.txt"]);
    assert.equal(fs.existsSync(file("other.txt")), false);
    assert.deepEqual(plan(added).changedSince.map((entry) => entry.path), ["shared.txt"]);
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

test("only a verified creation in the task's own patch can replace a missing notification", () => {
  for (const ownTurn of [true, false]) {
    const { file, read, write, record } = setup();
    const turnDiff = ["own.txt", "changed.txt", "later.txt"].map((name) =>
      `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+task\n`
    ).join("");
    const { plan, apply } = record(() => {
      write("own.txt", "task\n");
      write("changed.txt", "other\n");
      write("later.txt", "task\n");
      write("unrelated.txt", "task\n");
    }, { reportedPaths: [], turnDiff, singleTaskPatch: ownTurn });
    write("later.txt", "later\n");
    const steps = plan();
    assert.deepEqual(steps.restore.map((entry) => entry.path), ownTurn ? ["own.txt"] : []);
    assert.deepEqual(steps.notRestorable.map((entry) => entry.path), ["changed.txt"]);
    assert.deepEqual(steps.changedSince.map((entry) => entry.path), ["later.txt"]);
    assert.deepEqual(apply(steps).failed, []);
    assert.equal(fs.existsSync(file("own.txt")), !ownTurn);
    assert.equal(read("changed.txt"), "other\n");
    assert.equal(read("later.txt"), "later\n");
    assert.equal(read("unrelated.txt"), "task\n");
  }
});

function rewrittenMove() {
  const { file, read, write, record } = setup();
  write("old.txt", "before\n");
  const turnDiff = "diff --git a/old.txt b/old.txt\ndeleted file mode 100644\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-before\n"
    + "diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+after\n";
  const undo = record(() => {
    fs.unlinkSync(file("old.txt"));
    write("new.txt", "after\n");
  }, { reportedPaths: [], turnDiff, singleTaskPatch: true });
  const added = undo.manifest.files.find((entry) => entry.path === "new.txt");
  assert.equal(added.patchVerified, true);
  assert.equal(added.movedFrom, undefined);
  return { file, read, ...undo };
}

test("a missing edit notification cannot drop the only copy of a rewritten move", () => {
  const { read, plan, apply } = rewrittenMove();
  assert.deepEqual(plan().restore, []);
  apply();
  assert.equal(read("new.txt"), "after\n");
});

for (const when of ["before", "after"]) {
  test(`undo --all retains a rewritten move if the backup disappears ${when} planning and allows retry`, () => {
    const { file, read, plan, apply, backup } = rewrittenMove();
    const saved = backup("old.txt");
    const preview = when === "after" ? plan(true) : null;
    fs.renameSync(saved, saved + ".away");
    const steps = preview ?? plan(true);
    const result = apply(steps);
    assert.equal(fs.existsSync(file("old.txt")), false);
    assert.equal(fs.existsSync(file("new.txt")), true);
    assert.equal(read("new.txt"), "after\n");
    const blocked = preview ? result.failed : steps.notRestorable;
    assert.deepEqual(blocked.map((entry) => entry.path).sort(), ["new.txt", "old.txt"]);
    fs.renameSync(saved + ".away", saved);
    assert.equal(apply(plan(true)).restored.length, 2);
    assert.equal(read("old.txt"), "before\n");
    assert.equal(fs.existsSync(file("new.txt")), false);
  });

  test(`undo does not replace a working file with a backup truncated ${when} planning`, () => {
    const { read, write, record } = setup();
    write("file", "before\n");
    const { plan, apply, backup, manifest } = record(() => write("file", "task\n"));
    const preview = when === "after" ? plan() : null;
    fs.truncateSync(backup("file"));
    const steps = preview ?? plan();
    const result = apply(steps);
    assert.equal(read("file"), "task\n");
    assert.equal(manifest.files[0].restored, false);
    assert.deepEqual((preview ? result.failed : steps.notRestorable).map((entry) => entry.path), ["file"]);
    fs.writeFileSync(backup("file"), "before\n");
    assert.equal(apply().restored.length, 1);
    assert.equal(read("file"), "before\n");
  });
}

for (const when of ["before", "after"]) {
  test(`undo preserves a rewritten rename when its source is reclaimed ${when} the snapshot`, () => {
    const { read, write, record, file } = setup();
    write("old.txt", "before\n");
    const turnDiff = "diff --git a/old.txt b/new.txt\nsimilarity index 0%\nrename from old.txt\nrename to new.txt\n"
      + "--- a/old.txt\n+++ b/new.txt\n@@ -1 +1 @@\n-before\n+after\n";
    const { manifest, plan, apply } = record(() => {
      fs.unlinkSync(file("old.txt"));
      write("new.txt", "after\n");
      write("old.txt", when === "before" ? "independent\n" : "before\n");
    }, { reportedPaths: [], turnDiff, singleTaskPatch: true });
    assert.equal(manifest.files.find((entry) => entry.path === "new.txt").patchVerified, true);
    if (when === "after") {
      assert.deepEqual(manifest.files.map((entry) => entry.path), ["new.txt"]);
      write("old.txt", "independent\n");
    }
    assert.deepEqual(plan().restore, []);
    apply();
    apply(plan(true));
    assert.equal(read("old.txt"), "independent\n");
    assert.equal(read("new.txt"), "after\n");
    write("old.txt", "before\n");
    assert.equal(apply(plan(true)).restored.length, 1);
    assert.equal(fs.existsSync(file("new.txt")), false);
  });
}

test("undo --all can still remove an unrelated reported addition and restore ordinary edits", () => {
  const { file, write, read, record } = setup();
  write("old.txt", "before\n");
  write("modified.txt", "original\n");
  const { apply, plan, backup } = record(() => {
    fs.unlinkSync(file("old.txt"));
    write("unreported.txt", "unknown\n");
    write("reported.txt", "new file\n");
    write("modified.txt", "edit\n");
  }, { reportedPaths: ["reported.txt"] });
  fs.unlinkSync(backup("old.txt"));
  assert.deepEqual(apply(plan(true)).failed, []);
  assert.equal(fs.existsSync(file("reported.txt")), false);
  assert.equal(read("modified.txt"), "original\n");
  assert.equal(fs.existsSync(file("unreported.txt")), true);
});

for (const [source, problem] of [
  ["data/b", "missing backup"], ["data/b", "corrupt backup"], ["other", "missing backup"],
  ["data/b", "copy failure"], ["data", "edit during rename"], ["data/b", "already missing backup"]
]) {
  test(`undo --all keeps a directory replacement intact after ${problem} at ${source}`, (t) => {
    const { file, write, read, record } = setup();
    fs.mkdirSync(file("data"));
    write("data/a", "first\n");
    write("data/b", "second\n");
    write("edit", "original\n");
    if (source === "other") {
      write("other", "separate\n");
    }
    const originalPaths = fs.readdirSync(file(".")).sort();
    const { apply, plan, backup, manifest } = record(() => {
      fs.unlinkSync(file("data/a"));
      fs.unlinkSync(file("data/b"));
      fs.rmdirSync(file("data"));
      write("data", "after\n");
      write("edit", "modified\n");
      if (source === "other") {
        fs.unlinkSync(file("other"));
      }
    }, { reportedPaths: [] });
    const paths = fs.readdirSync(file(".")).sort();
    const last = backup(source);
    if (problem === "already missing backup") {
      fs.unlinkSync(last);
    }
    const steps = plan(true);
    if (problem === "missing backup") {
      fs.unlinkSync(last);
    } else if (problem === "corrupt backup") {
      fs.truncateSync(last);
    } else if (problem === "copy failure") {
      const copy = fs.copyFileSync;
      t.mock.method(fs, "copyFileSync", (from, ...args) => {
        if (from === last) {
          fs.copyFileSync.mock.restore();
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        }
        return copy(from, ...args);
      });
    } else if (problem === "edit during rename") {
      const rename = fs.renameSync;
      t.mock.method(fs, "renameSync", (from, to) => {
        if (from === path.join(manifest.root, source)) {
          write(source, "user\n");
        }
        return rename(from, to);
      });
    }
    const result = apply(steps);
    t.mock.restoreAll();
    assert.deepEqual(fs.readdirSync(file(".")).sort(), paths);
    assert.equal(read("data"), problem === "edit during rename" ? "user\n" : "after\n");
    assert.equal(read("edit"), "original\n");
    assert.deepEqual(result.restored.map((entry) => entry.path), ["edit"]);
    const held = ["data", "data/a", "data/b"];
    if (source === "other") {
      held.push("other");
    }
    if (problem === "already missing backup") {
      assert.deepEqual(result.failed, []);
      assert.deepEqual(steps.notRestorable.map((entry) => entry.path).sort(), held);
    } else {
      assert.deepEqual(result.failed.map((entry) => entry.path).sort(), held);
    }
    if (problem === "edit during rename") {
      assert.deepEqual(plan(true).changedSince.map((entry) => entry.path), ["data"]);
      write("data", "after\n");
    } else if (problem.endsWith("backup")) {
      fs.writeFileSync(last, source === "other" ? "separate\n" : "second\n");
    }
    assert.deepEqual(apply(plan(true)).failed, []);
    assert.ok(manifest.files.every((entry) => entry.restored));
    assert.equal(read("data/a"), "first\n");
    assert.equal(read("data/b"), "second\n");
    if (source === "other") {
      assert.equal(read("other"), "separate\n");
    }
    assert.deepEqual(fs.readdirSync(file(".")).sort(), originalPaths);
  });
}

test("undo --all restores a missing child when the directory has been partially restored by hand", () => {
  const { file, write, read, record } = setup();
  fs.mkdirSync(file("data"));
  write("data/a", "first\n");
  write("data/b", "second\n");
  const { plan, apply } = record(() => {
    fs.unlinkSync(file("data/a"));
    fs.unlinkSync(file("data/b"));
    fs.rmdirSync(file("data"));
    write("data", "replacement\n");
  }, { reportedPaths: [] });
  fs.unlinkSync(file("data"));
  fs.mkdirSync(file("data"));
  write("data/a", "first\n");
  write("data/new", "user\n");
  const steps = plan(true);
  assert.deepEqual(steps.restore.map((entry) => entry.path), ["data/b"]);
  assert.deepEqual(apply(steps).failed, []);
  assert.equal(read("data/a"), "first\n");
  assert.equal(read("data/b"), "second\n");
  assert.equal(read("data/new"), "user\n");
});

function directoryReplacements(replaced = true) {
  const { file, write, read, record } = setup();
  fs.mkdirSync(file("data"));
  fs.mkdirSync(file("other"));
  write("data/a", "first\n");
  write("other/b", "second\n");
  const undo = record(() => {
    fs.unlinkSync(file("data/a"));
    fs.unlinkSync(file("other/b"));
    fs.rmdirSync(file("data"));
    fs.rmdirSync(file("other"));
    write("data", "replacement\n");
    if (replaced) write("other", "another\n");
  }, { reportedPaths: [] });
  return { file, write, read, ...undo };
}

test("undo --all holds dependent directory replacements when a parent was edited before preview", () => {
  const { read, write, plan, apply } = directoryReplacements();
  write("data", "user\n");
  const steps = plan(true);
  assert.deepEqual(steps.restore, []);
  assert.deepEqual(steps.notRestorable.map((entry) => entry.path).sort(), ["data/a", "other", "other/b"]);
  assert.deepEqual(apply(steps).failed, []);
  assert.equal(read("data"), "user\n");
  assert.equal(read("other"), "another\n");
});

test("undo --all can recover a legacy child after its replacement file was manually removed", () => {
  const { file, read, plan, apply, manifest } = directoryReplacements();
  manifest.version = 2;
  fs.unlinkSync(file("data"));
  const steps = plan(true);
  assert.deepEqual(steps.restore.map((entry) => entry.path), ["data/a"]);
  assert.deepEqual(apply(steps).failed, []);
  assert.equal(read("data/a"), "first\n");
  assert.equal(read("other"), "another\n");
});

test("undo rollback keeps a published file reachable for a writer with an open handle", (t) => {
  const { file, read, plan, apply, manifest } = directoryReplacements();
  const rename = fs.renameSync;
  let fd;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(manifest.root, "other") && fs.lstatSync(from).isDirectory()) {
      throw Object.assign(new Error("disk error"), { code: "EIO" });
    }
    const moved = rename(from, to);
    // Windows can block a directory rename while a child is open. Open the
    // moved inode here to model the handle that survives a POSIX rename.
    if (from === path.join(manifest.root, "data") && fs.lstatSync(to).isDirectory()) {
      fd = fs.openSync(path.join(to, "a"), "a");
    }
    return moved;
  });
  let result;
  try {
    result = apply(plan(true));
    assert.notEqual(fd, undefined);
    fs.writeSync(fd, "user\n");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const failure = result.failed.find((entry) => entry.path === "data");
  const location = failure.reason.match(/published copies remain at ([^;]+)/)?.[1];
  // Windows may also prevent renaming the directory while a file is open.
  const contents = location ? fs.readFileSync(path.join(location, "a"), "utf8") : read("data/a");
  assert.equal(contents, "first\nuser\n");
});

for (const edit of ["none", "concurrent edits", "atomic save"]) {
  test(`undo --all handles a second directory install failure ${edit === "none" ? "and can retry" : "without losing " + edit}`, (t) => {
    const { file, write, read, plan, apply, manifest } = directoryReplacements();
    const paths = fs.readdirSync(file(".")).sort();
    const steps = plan(true);
    const rename = fs.renameSync;
    const unlink = fs.unlinkSync;
    let rollingBack = false;
    const save = (target) => {
      if (rollingBack && edit === "atomic save" &&
          [path.join(manifest.root, "data"), path.join(manifest.root, "data/a")].includes(target)) {
        write("pending", "edited\n");
        rename(file("pending"), file("data/a"));
        rollingBack = false;
      }
    };
    t.mock.method(fs, "unlinkSync", (target) => {
      save(target);
      return unlink(target);
    });
    t.mock.method(fs, "renameSync", (from, to) => {
      save(from);
      if (to === path.join(manifest.root, "other") && fs.lstatSync(from).isDirectory()) {
        rollingBack = true;
        if (edit === "concurrent edits") {
          write("data/a", "edited\n");
          write("data/new", "user\n");
        }
        throw Object.assign(new Error("disk error"), { code: "EIO" });
      }
      return rename(from, to);
    });
    const result = apply(steps);
    t.mock.restoreAll();
    assert.equal(read("other"), "another\n");
    if (edit !== "none") {
      assert.equal(read("data/a"), "edited\n");
      if (edit === "concurrent edits") assert.equal(read("data/new"), "user\n");
      return;
    }
    assert.deepEqual(result.restored, []);
    assert.equal(read("data"), "replacement\n");
    assert.deepEqual(apply(plan(true)).failed, []);
    assert.equal(read("data/a"), "first\n");
    assert.equal(read("other/b"), "second\n");
    assert.deepEqual(fs.readdirSync(file(".")).sort(), paths);
    assert.ok(manifest.files.every((entry) => entry.restored));
  });
}

for (const replaced of [true, false]) {
  test(`undo --all keeps directory replacements retryable when another parent is ${replaced ? "edited" : "created"} after planning`, () => {
    const { file, write, read, plan, apply } = directoryReplacements(replaced);
    const steps = plan(true);
    write("other", "user\n");
    const paths = fs.readdirSync(file(".")).sort();
    const result = apply(steps);
    assert.equal(read("other"), "user\n");
    assert.deepEqual(fs.readdirSync(file(".")).sort(), paths);
    assert.equal(read("data"), "replacement\n");
    assert.deepEqual(result.restored, []);
    if (replaced) {
      write("other", "another\n");
    } else {
      fs.unlinkSync(file("other"));
    }
    assert.deepEqual(apply(plan(true)).failed, []);
    assert.equal(read("data/a"), "first\n");
    assert.equal(read("other/b"), "second\n");
    assert.deepEqual(fs.readdirSync(file(".")).sort(), paths);
  });
}

test("undo checks exported bytes, including CRLF and same-length changes to a backup", () => {
  const { git, write, read, record } = setup();
  git("config", "core.autocrlf", "true");
  write("file", "before\r\n");
  const { plan, apply, backup } = record(() => write("file", "task\r\n"));
  const steps = plan();
  assert.equal(steps.restore.length, 1);
  fs.writeFileSync(backup("file"), "mutate\r\n");
  assert.equal(apply(steps).failed.length, 1);
  assert.equal(read("file"), "task\r\n");
  fs.writeFileSync(backup("file"), "before\r\n");
  assert.equal(apply().restored.length, 1);
  assert.equal(read("file"), "before\r\n");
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
    delete entry.savedDigest;
    delete entry.patchVerified;
    delete entry.unsafeReason;
  }
  assert.deepEqual(plan(true).notRestorable.map((entry) => entry.path), ["existing.txt"]);
  assert.equal(apply(plan(true)).restored.length, 1);
  assert.equal(read("old.txt"), "base\n");
  assert.equal(read("existing.txt"), "possibly ignored\n");
});
