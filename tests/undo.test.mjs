import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

import { snapshotWorkingTree } from "../plugins/codex/scripts/lib/git.mjs";
import { applyUndo, planUndo, readUndoManifest, recordUndoSnapshot } from "../plugins/codex/scripts/lib/undo.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const IMAGE_BYTES = Buffer.from([1, 2, 3, 0, 4]);

function setUp(behavior = "undo-edits") {
  const repo = makeTempDir();
  initGitRepo(repo);
  // Undo writes files back the way git checks them out; keep line endings as written on every platform.
  run("git", ["config", "core.autocrlf", "false"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  fs.writeFileSync(path.join(repo, "old.txt"), "old\n");
  fs.writeFileSync(path.join(repo, "image.bin"), IMAGE_BYTES);
  fs.writeFileSync(path.join(repo, "run.sh"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "*.log\n");
  run("git", ["add", "-A"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  // Untracked, so only the snapshot holds its earlier version.
  fs.writeFileSync(path.join(repo, "notes.txt"), "my notes\n");
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-undo" };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

function companion(repo, env, args) {
  return run("node", [SCRIPT, ...args], { cwd: repo, env });
}

function runWritingTask(repo, env) {
  const result = companion(repo, env, ["task", "--write", "--json", "clean everything up"]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function latestJobId(repo, env) {
  return JSON.parse(companion(repo, env, ["status", "--json"]).stdout).latestFinished.id;
}

function read(repo, file) {
  return fs.readFileSync(path.join(repo, file), "utf8");
}

test("/codex:undo puts back every file a writing run changed and tells the job's Codex thread", () => {
  const { repo, env, readFakeState } = setUp();
  const statusBefore = run("git", ["status", "--porcelain"], { cwd: repo }).stdout;
  const indexBefore = run("git", ["diff", "--cached"], { cwd: repo }).stdout;

  const task = runWritingTask(repo, env);
  const id = latestJobId(repo, env);
  assert.ok(fs.existsSync(task.undoFile));
  assert.match(read(repo, "README.md"), /formatted/);

  const shown = companion(repo, env, ["result"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes(`Full diff: /codex:result ${id} --diff\nUndo: /codex:undo ${id}\n`), shown.stdout);

  const dryRun = companion(repo, env, ["undo", "--dry-run"]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /\/codex:undo would put back the files task-[\w-]+ \([^)]*\) changed:\n/);
  assert.match(dryRun.stdout, /removed {2}gen\/deep\/out\.txt \(Codex added it\)/);
  assert.match(dryRun.stdout, /restored old\.txt \(Codex deleted it\)/);
  assert.match(dryRun.stdout, /Nothing was changed: this was a dry run\./);
  assert.match(read(repo, "README.md"), /formatted/);
  assert.equal(readFakeState().injectedItems, undefined);

  const undone = companion(repo, env, ["undo"]);
  assert.equal(undone.status, 0, undone.stderr);
  assert.match(undone.stdout, /^# Codex Undo\n\nUndid the file changes of task-[\w-]+ \([^)]*\):\n/);
  assert.match(undone.stdout, /restored README\.md\n/);
  assert.match(undone.stdout, /restored notes\.txt\n/);
  assert.match(undone.stdout, /restored image\.bin\n/);
  assert.match(undone.stdout, /Codex's thread now says these changes were undone/);

  assert.equal(read(repo, "README.md"), "hello\n");
  assert.equal(read(repo, "old.txt"), "old\n");
  assert.equal(read(repo, "notes.txt"), "my notes\n");
  assert.deepEqual(fs.readFileSync(path.join(repo, "image.bin")), IMAGE_BYTES);
  assert.equal(fs.existsSync(path.join(repo, "gen")), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(repo, "run.sh")).mode & 0o111, 0);
  }
  // Ignored files are outside the snapshots, so undo leaves them.
  assert.ok(fs.existsSync(path.join(repo, "build.log")));
  assert.equal(run("git", ["status", "--porcelain"], { cwd: repo }).stdout, statusBefore);
  assert.equal(run("git", ["diff", "--cached"], { cwd: repo }).stdout, indexBefore);

  const injected = readFakeState().injectedItems;
  assert.equal(injected.length, 1);
  assert.equal(injected[0].threadId, task.threadId);
  const note = injected[0].items[0];
  assert.equal(note.role, "user");
  assert.match(note.content[0].text, /^The user undid file changes you made earlier in this thread \(with \/codex:undo\)\./);
  assert.match(note.content[0].text, /back to how they were before you changed them: [^\n]*README\.md/);
  assert.match(note.content[0].text, /These files you added were removed: gen\/deep\/out\.txt\./);

  const log = fs.readFileSync(JSON.parse(companion(repo, env, ["status", id, "--json"]).stdout).job.logFile, "utf8");
  assert.match(log, /Undone by user: /);

  const again = companion(repo, env, ["undo"]);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /No rescue job of this session has file changes left to undo\./);
  const againById = companion(repo, env, ["undo", id]);
  assert.equal(againById.status, 0, againById.stderr);
  assert.match(againById.stdout, /The file changes of task-[\w-]+ \([^)]*\) are already undone\./);

  const undoDir = path.dirname(task.undoFile);
  assert.equal(companion(repo, env, ["clear"]).status, 0);
  assert.equal(fs.existsSync(undoDir), false);
});

test("/codex:undo leaves files changed after the job as they are", () => {
  const { repo, env } = setUp();
  runWritingTask(repo, env);
  fs.appendFileSync(path.join(repo, "README.md"), "my later edit\n");

  const undone = companion(repo, env, ["undo", "--json"]);
  assert.equal(undone.status, 0, undone.stderr);
  const payload = JSON.parse(undone.stdout);
  assert.deepEqual(payload.changedSince, ["README.md"]);
  assert.ok(payload.restored.some((entry) => entry.path === "old.txt" && entry.change === "deleted"));
  assert.ok(payload.restored.some((entry) => entry.path === "gen/deep/out.txt" && entry.change === "added"));
  assert.equal(payload.threadNoted, true);
  assert.equal(read(repo, "README.md"), "hello\nformatted\nmy later edit\n");
  assert.equal(read(repo, "old.txt"), "old\n");

  const text = companion(repo, env, ["undo", payload.jobId]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Put back none of the files task-[\w-]+ \([^)]*\) changed\.\n/);
  assert.match(text.stdout, /Left as they are, since they changed after the job:\n {2}README\.md\nUndo those by hand if you want; \/codex:result task-[\w-]+ --diff shows what the job changed\./);

  // Undone by hand, the file counts as done.
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  const byHand = companion(repo, env, ["undo", payload.jobId]);
  assert.equal(byHand.status, 0, byHand.stderr);
  assert.match(byHand.stdout, /Already back to how they were before the job:\n {2}README\.md\n/);
  assert.match(companion(repo, env, ["undo", payload.jobId]).stdout, /are already undone\./);
});

test("/codex:undo still puts the files back when it cannot tell the Codex thread", () => {
  const { repo, env } = setUp("inject-fails");
  runWritingTask(repo, env);

  const undone = companion(repo, env, ["undo"]);
  assert.equal(undone.status, 0, undone.stderr);
  assert.equal(read(repo, "README.md"), "hello\n");
  assert.match(
    undone.stdout,
    /Could not tell the job's Codex thread that the changes were undone: thread not found: [\w-]+\. Mention it if you continue the thread with \/codex:rescue --resume\./
  );
});

test("/codex:undo explains when a job has nothing it can put back", () => {
  const { repo, env } = setUp("shell-edits");
  const none = companion(repo, env, ["undo"]);
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /No finished Codex rescue job to undo yet\./);

  // A read-only run takes no snapshot (the fake still writes, but Codex's sandbox would not let it).
  const readOnly = companion(repo, env, ["task", "--json", "look around"]);
  assert.equal(readOnly.status, 0, readOnly.stderr);
  const jobId = latestJobId(repo, env);
  const refused = companion(repo, env, ["undo", jobId]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, new RegExp(`${jobId} changed no files the plugin recorded\\. Only rescue runs that could write \\(--write\\) in a Git repository can be undone\\.`));
});

test("Git rescue asks for trackable edits only during a writable task", () => {
  const { repo, env, readFakeState } = setUp("review-ok");
  for (const args of [[], ["--write", "--plan"], ["--write"]]) {
    const task = companion(repo, env, ["task", ...args, "--json", "create a source file"]);
    assert.equal(task.status, 0, task.stderr);
    const { prompt } = readFakeState().lastTurnStart;
    if (args.length === 1) {
      assert.match(prompt, /apply_patch.*new files/);
      assert.match(prompt, /create a source file/);
    } else {
      assert.equal(prompt, "create a source file");
    }
  }
});

test("/codex:undo puts back only the files Codex reported editing unless --all is given", () => {
  const { repo, env } = setUp("mixed-edits");
  const task = runWritingTask(repo, env);
  const id = latestJobId(repo, env);
  assert.deepEqual(task.undoUnreported, ["gen/out.txt", "notes.txt"]);
  assert.equal(task.undoUnverified, true);
  const shown = companion(repo, env, ["result"]);
  assert.ok(shown.stdout.includes(`Undo: /codex:undo ${id}\n`), shown.stdout);
  assert.match(shown.stdout, /no Codex patch is available.*edits made to those files by others during the run/);
  assert.ok(
    shown.stdout.includes(
      `Undo leaves 2 of these, which changed during the run without an edit Codex reported (gen/out.txt, notes.txt); /codex:undo ${id} --all puts them back too.\n`
    ),
    shown.stdout
  );

  const dryRun = companion(repo, env, ["undo", "--dry-run"]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /would put back the files task-[\w-]+ \([^)]*\) changed:\n {2}restored README\.md\n/);
  assert.match(dryRun.stdout, /no Codex patch is available:\n {2}README\.md\nUndo also reverts any edits/);
  assert.match(
    dryRun.stdout,
    new RegExp(
      `Would leave as they are, since Codex did not report editing them \\(a command it ran changed them, or someone else did while the job ran\\):\\n {2}gen/out\\.txt\\n {2}notes\\.txt\\nPut those back too with /codex:undo ${id} --all\\.`
    )
  );

  const undone = companion(repo, env, ["undo", "--json"]);
  assert.equal(undone.status, 0, undone.stderr);
  const payload = JSON.parse(undone.stdout);
  assert.deepEqual(payload.restored, [{ path: "README.md", change: "modified" }]);
  assert.deepEqual(payload.notReported, ["gen/out.txt", "notes.txt"]);
  assert.equal(read(repo, "README.md"), "hello\n");
  assert.equal(read(repo, "notes.txt"), "edited by someone else meanwhile\n");
  assert.equal(read(repo, "gen/out.txt"), "generated\n");

  const all = companion(repo, env, ["undo", id, "--all", "--json"]);
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(
    JSON.parse(all.stdout).restored.map((entry) => entry.path),
    ["gen/out.txt", "notes.txt"]
  );
  assert.equal(read(repo, "notes.txt"), "my notes\n");
  assert.equal(fs.existsSync(path.join(repo, "gen")), false);
});

function recordDeletionOf(repo, file) {
  const before = snapshotWorkingTree(repo);
  fs.rmSync(path.join(repo, file));
  const after = snapshotWorkingTree(repo);
  const undoDir = path.join(makeTempDir(), "undo");
  const manifestFile = recordUndoSnapshot(before, after, undoDir);
  return { manifestFile, manifest: readUndoManifest(manifestFile) };
}

test("undo leaves a file that was made again after the job and is ignored now", () => {
  const { repo } = setUp();
  const { manifestFile, manifest } = recordDeletionOf(repo, "notes.txt");
  // Made again later, at a path git ignores by now: a snapshot of the tree does not see it.
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "notes.txt\n");
  fs.writeFileSync(path.join(repo, "notes.txt"), "written after the job\n");

  const plan = planUndo(manifest);
  assert.deepEqual(plan.restore.map((entry) => entry.path), []);
  assert.deepEqual(plan.changedSince.map((entry) => entry.path), ["notes.txt"]);
  applyUndo(manifestFile, manifest, plan);
  assert.equal(read(repo, "notes.txt"), "written after the job\n");
});

test("working out what undo would do writes nothing into the repository", () => {
  const { repo } = setUp();
  const { manifest } = recordDeletionOf(repo, "notes.txt");
  fs.writeFileSync(path.join(repo, "unrelated.txt"), `nothing to do with the job ${Date.now()}\n`);
  const blob = run("git", ["hash-object", "unrelated.txt"], { cwd: repo }).stdout.trim();
  const objectsBefore = run("git", ["count-objects", "-v"], { cwd: repo }).stdout;
  const statusBefore = run("git", ["status", "--porcelain"], { cwd: repo }).stdout;

  const plan = planUndo(manifest);

  assert.deepEqual(plan.restore.map((entry) => entry.path), ["notes.txt"]);
  assert.notEqual(run("git", ["cat-file", "-e", blob], { cwd: repo }).status, 0, "the unrelated file became a git object");
  assert.equal(run("git", ["count-objects", "-v"], { cwd: repo }).stdout, objectsBefore);
  assert.equal(run("git", ["status", "--porcelain"], { cwd: repo }).stdout, statusBefore);
});

test("a file whose saved earlier version is missing stays as it is", () => {
  const { repo } = setUp();
  const before = snapshotWorkingTree(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "what the job wrote\n");
  const after = snapshotWorkingTree(repo);
  const undoDir = path.join(makeTempDir(), "undo");
  const manifestFile = recordUndoSnapshot(before, after, undoDir);
  const manifest = readUndoManifest(manifestFile);
  fs.rmSync(path.join(undoDir, "files", "README.md"));

  const outcome = applyUndo(manifestFile, manifest, planUndo(manifest));

  assert.deepEqual(outcome.restored, []);
  assert.equal(outcome.failed.length, 1);
  assert.match(outcome.failed[0].reason, /saved earlier version/);
  assert.equal(read(repo, "README.md"), "what the job wrote\n");
  assert.equal(readUndoManifest(manifestFile).files[0].restored, false);
});

test("undo tells a changed mode and a symlink from the file it replaced", { skip: process.platform === "win32" }, () => {
  const { repo } = setUp();
  const before = snapshotWorkingTree(repo);
  fs.chmodSync(path.join(repo, "run.sh"), 0o755);
  fs.rmSync(path.join(repo, "old.txt"));
  fs.symlinkSync("README.md", path.join(repo, "old.txt"));
  const after = snapshotWorkingTree(repo);
  const manifestFile = recordUndoSnapshot(before, after, path.join(makeTempDir(), "undo"));
  const manifest = readUndoManifest(manifestFile);

  const plan = planUndo(manifest);
  assert.deepEqual(plan.restore.map((entry) => entry.path).sort(), ["old.txt", "run.sh"]);
  applyUndo(manifestFile, manifest, plan);
  assert.equal(fs.statSync(path.join(repo, "run.sh")).mode & 0o111, 0);
  assert.equal(fs.lstatSync(path.join(repo, "old.txt")).isSymbolicLink(), false);
  assert.equal(read(repo, "old.txt"), "old\n");
  assert.deepEqual(planUndo(readUndoManifest(manifestFile)), { restore: [], unchanged: [], changedSince: [], notRestorable: [], notReported: [] });
});
