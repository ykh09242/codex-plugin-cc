import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { collectReviewContext, getWorkingTreeFingerprint, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, `refs/heads/${branchName}`);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);

  // The same name where only the remote has the branch (see the next test): it reaches git as
  // `refs/remotes/origin/<name>`, still as one argument that no shell reads.
  run("git", ["branch", "-D", branchName], { cwd, shell: false });
  const remoteOnly = resolveReviewTarget(cwd, {});
  assert.equal(remoteOnly.baseRef, `refs/remotes/origin/${branchName}`);
  assert.deepEqual(collectReviewContext(cwd, remoteOnly).changedFiles, ["app.js"]);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("a default branch that only the remote has is compared with as origin/<name>", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  // As after `git clone -b feature/test <url>`: origin/HEAD names main, the remote's main is
  // there, and no local branch has that name.
  run("git", ["update-ref", "refs/remotes/origin/main", "main"], { cwd });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  run("git", ["branch", "-D", "main"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });
  assert.equal(run("git", ["rev-parse", "--verify", "--quiet", "main"], { cwd }).status, 1);

  // The bare name is no revision here: the review failed with "Not a valid object name main".
  const target = resolveReviewTarget(cwd, {});
  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "refs/remotes/origin/main");
  assert.equal(target.label, "branch diff against origin/main");
  assert.equal(resolveReviewTarget(cwd, { scope: "branch" }).baseRef, "refs/remotes/origin/main");
  const context = collectReviewContext(cwd, target);
  assert.match(context.summary, /^Reviewing branch feature\/test against origin\/main from merge-base [0-9a-f]+\.$/);
  assert.deepEqual(context.changedFiles, ["app.js"]);
  assert.match(context.content, /Branch Diff/);

  // A local branch of the name is what the review compares with, as it always was.
  run("git", ["branch", "--no-track", "main", "refs/remotes/origin/main"], { cwd });
  assert.equal(resolveReviewTarget(cwd, {}).baseRef, "refs/heads/main");

  // origin/HEAD can name a branch that is gone, pruned on the remote: the usual names are tried.
  run("git", ["branch", "-D", "main"], { cwd });
  run("git", ["update-ref", "-d", "refs/remotes/origin/main"], { cwd });
  assert.equal(run("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], { cwd }).stdout.trim(), "refs/remotes/origin/main");
  assert.throws(() => resolveReviewTarget(cwd, {}), /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./);
  run("git", ["update-ref", "refs/remotes/origin/master", "feature/test~1"], { cwd });
  assert.equal(resolveReviewTarget(cwd, {}).baseRef, "refs/remotes/origin/master");
  run("git", ["branch", "--no-track", "master", "feature/test~1"], { cwd });
  assert.equal(resolveReviewTarget(cwd, {}).baseRef, "refs/heads/master");
});

test("a default branch with a slash in its name that only the remote has keeps its whole name", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["update-ref", "refs/remotes/origin/release/v1", "main"], { cwd });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release/v1"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  run("git", ["branch", "-D", "main"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  assert.equal(target.baseRef, "refs/remotes/origin/release/v1");
  assert.equal(target.label, "branch diff against origin/release/v1");
  assert.deepEqual(collectReviewContext(cwd, target).changedFiles, ["app.js"]);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.claude\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext skips broken untracked symlinks instead of crashing", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link\n\(skipped: symlink\)/);
});

test("collectReviewContext never inlines the target of an untracked symlink", { skip: process.platform === "win32" }, () => {
  const root = makeTempDir();
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(root, "outside.txt"), "OUTSIDE_SECRET_MARKER\n");
  fs.symlinkSync(path.join("..", "outside.txt"), path.join(cwd, "notes.txt"));
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});
  // The lightweight path (includeDiff: false) still inlines untracked files.
  for (const options of [{ includeDiff: true }, { includeDiff: false }]) {
    const context = collectReviewContext(cwd, target, options);
    assert.match(context.content, /### notes\.txt\n\(skipped: symlink\)/);
    assert.doesNotMatch(context.content, /OUTSIDE_SECRET_MARKER/);
  }
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 128 });

  assert.equal(context.fileCount, 1);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(context.diffBytes > 128);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

test("collectReviewContext keeps the first status column and non-ASCII file names", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.js"), "one\n");
  run("git", ["add", "a.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), "two\n");
  fs.writeFileSync(path.join(cwd, "café.js"), "const café = 1;\n");

  const context = collectReviewContext(cwd, { mode: "working-tree", label: "working tree diff" });

  // The index column of the first entry is blank; trimming the section used to drop it.
  assert.match(context.content, /## Git Status\n\n M a\.js\n\?\? café\.js\n/);
  assert.ok(context.changedFiles.includes("café.js"), JSON.stringify(context.changedFiles));
  assert.match(context.content, /const café = 1;/);
});

test("getWorkingTreeFingerprint changes with edits, staging and commits, and is stable otherwise", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const clean = getWorkingTreeFingerprint(repo);
  assert.match(clean, /^[a-f0-9]{64}$/);
  assert.equal(getWorkingTreeFingerprint(repo), clean);

  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  const edited = getWorkingTreeFingerprint(repo);
  assert.notEqual(edited, clean);
  fs.writeFileSync(path.join(repo, "a.txt"), "six\n");
  const sameSizeEdit = getWorkingTreeFingerprint(repo);
  assert.notEqual(sameSizeEdit, edited);

  run("git", ["add", "a.txt"], { cwd: repo });
  const staged = getWorkingTreeFingerprint(repo);
  assert.notEqual(staged, sameSizeEdit);

  run("git", ["commit", "-m", "edit"], { cwd: repo });
  const committed = getWorkingTreeFingerprint(repo);
  assert.notEqual(committed, clean);
  assert.notEqual(committed, staged);

  assert.equal(getWorkingTreeFingerprint(makeTempDir()), null);
});

test("resolveReviewTarget picks the same scope from a subfolder as from the root", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.mkdirSync(path.join(cwd, "docs"));
  fs.mkdirSync(path.join(cwd, "src"));
  fs.writeFileSync(path.join(cwd, "docs", "guide.md"), "guide\n");
  fs.writeFileSync(path.join(cwd, "src", "app.js"), "console.log('v1');\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  // The only change is a new file in a folder beside the one the review starts in.
  fs.writeFileSync(path.join(cwd, "src", "new-risk.js"), "export const value = 'SIBLING_MARKER';\n");

  const fromRoot = resolveReviewTarget(cwd, {});
  const fromSubfolder = resolveReviewTarget(path.join(cwd, "docs"), {});

  assert.equal(fromRoot.mode, "working-tree");
  assert.deepEqual(fromSubfolder, fromRoot);
  const context = collectReviewContext(path.join(cwd, "docs"), fromSubfolder);
  assert.deepEqual(context.changedFiles, ["src/new-risk.js"]);
  assert.match(context.content, /SIBLING_MARKER/);
});

test("collectReviewContext inlines a new file larger than the old per-file limit", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const body = `export const value = "NEW_FILE_MARKER";\n${"// filler line of the new module\n".repeat(940)}`;
  assert.ok(body.length > 30 * 1024);
  fs.writeFileSync(path.join(cwd, "new-module.js"), body);

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.diffBytes, 0);
  assert.equal(context.untrackedBytes, body.length);
  assert.deepEqual(context.omittedUntrackedFiles, []);
  assert.match(context.content, /NEW_FILE_MARKER/);
  assert.doesNotMatch(context.collectionGuidance, /untracked/);
});

test("collectReviewContext keeps new files within the input budget and names the ones left out", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const fileBytes = 20 * 1024;
  for (let index = 0; index < 100; index += 1) {
    const name = `new-${String(index).padStart(3, "0")}.js`;
    fs.writeFileSync(path.join(cwd, name), `// ${name}\n`.padEnd(fileBytes, "x"));
  }

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 100);
  // Twelve 20 KiB files fit in the 256 KiB budget; the prompt used to carry all 2 MB.
  assert.equal(context.untrackedBytes, 12 * fileBytes);
  assert.equal(context.omittedUntrackedFiles.length, 88);
  assert.ok(Buffer.byteLength(context.content) < 320 * 1024, `content is ${Buffer.byteLength(context.content)} bytes`);
  assert.match(context.content, /### new-000\.js\n```\n\/\/ new-000\.js/);
  assert.match(context.content, /### new-099\.js\n\(not included: 20480 bytes\. Read this file directly\.\)/);
  assert.match(
    context.collectionGuidance,
    /88 new \(untracked\) file\(s\) are listed under "Untracked Files" without their content because of their size, and no git diff shows a new file: read each of them directly/
  );
});

test("serialized summaries stay bounded and expose a lossless way to recover omitted paths", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const git = (...args) => {
    const result = run("git", args, { cwd });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("commit", "--allow-empty", "-m", "init");
  git("checkout", "-b", "topic");
  const files = Array.from({ length: 1100 }, (_, i) => `${String(i).padStart(4, "0")} ${"경로".repeat(28)}.txt`);
  for (const name of files) {
    fs.writeFileSync(path.join(cwd, name), "");
  }
  const check = (target, command) => {
    const context = collectReviewContext(cwd, target);
    assert.equal(context.inputMode, "self-collect");
    assert.equal(context.fileCount, files.length);
    const bytes = Buffer.byteLength(JSON.stringify(context));
    assert.ok(bytes <= 256 * 1024, `context is ${bytes} bytes`);
    assert.ok(context.changedFiles.length < files.length);
    assert.ok(context.content.includes(`${files.length - context.changedFiles.length} paths omitted`));
    assert.ok(context.collectionGuidance.includes(`git ${command.join(" ")}`));
    assert.deepEqual(git(...command).split("\0").filter(Boolean), files);
  };
  check(resolveReviewTarget(cwd), ["ls-files", "--others", "--exclude-standard", "-z"]);
  git("add", ".");
  git("commit", "-q", "-m", "many paths");
  const base = git("rev-parse", "HEAD^1").trim();
  check(resolveReviewTarget(cwd), ["diff", "--name-only", "-z", base, "HEAD", "--"]);
  const commit = resolveReviewTarget(cwd, { commit: "HEAD" });
  check(commit, ["diff", "--name-only", "-z", base, commit.commit, "--"]);
});

test("an oversized commit title cannot overflow the compact self-collection fallback", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "first.txt"), "first\n");
  run("git", ["add", "."], { cwd });
  const commit = run("git", ["commit", "-F", "-"], { cwd, input: "제목".repeat(50000) });
  assert.equal(commit.status, 0, commit.stderr);
  const target = resolveReviewTarget(cwd, { commit: "HEAD" });
  const context = collectReviewContext(cwd, target);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 256 * 1024);
  assert.equal(context.target.commit, target.commit);
  assert.equal(context.target.commitTitle, null);
  assert.ok(context.collectionGuidance.includes(`git diff ${context.commitBase} ${target.commit} --`));
});

test("merge commit estimates and self-collection match the first-parent diff", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const git = (...args) => {
    const result = run("git", args, { cwd });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("commit", "--allow-empty", "-m", "init");
  git("checkout", "-b", "topic");
  const files = ["a", "b", "c"];
  for (const name of files) {
    fs.writeFileSync(path.join(cwd, name), "new\n");
  }
  git("add", ".");
  git("commit", "-m", "three files");
  git("checkout", "main");
  git("merge", "--no-ff", "topic", "-m", "merge");
  const target = resolveReviewTarget(cwd, { commit: "HEAD" });
  const context = collectReviewContext(cwd, target);
  const base = git("rev-parse", "HEAD^1");
  assert.equal(context.inputMode, "self-collect");
  assert.deepEqual(context.changedFiles, files);
  assert.equal(context.summary, `Reviewing commit ${target.commit} against ${base}.`);
  assert.ok(context.collectionGuidance.includes(`git diff ${base} ${target.commit} --`));
  assert.equal(git("diff", "--name-only", base, target.commit, "--"), files.join("\n"));
  assert.equal(git("show", "--diff-merges=first-parent", "--shortstat", "--format=", "HEAD", "--"),
    git("diff", "--shortstat", base, target.commit, "--"));
});

test("collectReviewContext gives a new file only what the inlined diff left of the budget", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  fs.writeFileSync(path.join(cwd, "big-new.js"), "x".repeat(600));

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), { maxInlineDiffBytes: 512 });

  assert.equal(context.inputMode, "inline-diff");
  assert.deepEqual(context.omittedUntrackedFiles, ["big-new.js"]);
  assert.match(context.content, /### big-new\.js\n\(not included: 600 bytes\. Read this file directly\.\)/);
  assert.match(context.collectionGuidance, /primary evidence\. 1 new \(untracked\) file\(s\) are listed/);
});

test("getWorkingTreeFingerprint still changes when a path past the hashing limit is edited again", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n");
  run("git", ["add", "seed.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  // One more changed path than the fingerprint hashes.
  fs.mkdirSync(path.join(repo, "many"));
  for (let index = 0; index <= 5000; index += 1) {
    fs.writeFileSync(path.join(repo, "many", `f${String(index).padStart(5, "0")}.txt`), "one\n");
  }
  const last = path.join(repo, "many", "f05000.txt");

  const before = getWorkingTreeFingerprint(repo);
  assert.equal(getWorkingTreeFingerprint(repo), before);
  // The same path edited again: the status is the same, so only the path's own description tells.
  fs.writeFileSync(last, "two, and longer\n");
  const after = getWorkingTreeFingerprint(repo);

  assert.ok(before);
  assert.ok(after);
  assert.notEqual(after, before);
});

test("getWorkingTreeFingerprint gives none when more paths changed than it can describe", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  for (const name of ["a.txt", "b.txt", "c.txt"]) {
    fs.writeFileSync(path.join(repo, name), "one\n");
  }

  assert.ok(getWorkingTreeFingerprint(repo, { maxHashedPaths: 1, maxPaths: 3 }));
  // Null makes the stop gate review again instead of trusting an identity that left paths out.
  assert.equal(getWorkingTreeFingerprint(repo, { maxHashedPaths: 1, maxPaths: 2 }), null);
});
