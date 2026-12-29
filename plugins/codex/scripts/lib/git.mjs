import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;
// Includes headings, paths, metadata and JSON escaping even when no patch is inlined.
const REVIEW_CONTEXT_MAX_BYTES = 256 * 1024;
// Up to this many changed paths have their content hashed; the ones after it are told apart by
// size and times alone, and past the second number the tree is too large to describe at all.
const FINGERPRINT_MAX_HASHED_PATHS = 5000;
const FINGERPRINT_MAX_PATHS = 100000;
const FINGERPRINT_MAX_BUFFER = 64 * 1024 * 1024;
const FINGERPRINT_MAX_HASHED_FILE_BYTES = 2 * 1024 * 1024;

// Print non-ASCII paths as they are; with the default core.quotePath, git shows café.js as
// "caf\303\251.js", which neither matches the file on disk nor reads well in a prompt.
const GIT_CONFIG_ARGS = ["-c", "core.quotePath=false"];

// Git is directly executable on Windows. Repository-derived arguments must never pass through a shell.
function git(cwd, args, options = {}) {
  return runCommand("git", [...GIT_CONFIG_ARGS, ...args], { cwd, ...options, shell: false });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", [...GIT_CONFIG_ARGS, ...args], { cwd, ...options, shell: false });
}

// Each state read and write needs the repository root, so one command asked git for it dozens of
// times: slow on Windows, where starting a process costs far more. A folder's repository root
// does not change while a command runs, so each process asks git once per folder. Lookups git
// could not run for (not installed, say) are not kept.
const topLevelLookups = new Map();

/** `git rev-parse --show-toplevel` for the folder: `root` is null outside a repository. */
function lookUpTopLevel(cwd) {
  const key = path.resolve(cwd ?? process.cwd());
  const cached = topLevelLookups.get(key);
  if (cached) {
    return cached;
  }
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  const lookup = { root: !result.error && result.status === 0 ? result.stdout.trim() : null, errorCode };
  if (!result.error) {
    topLevelLookups.set(key, lookup);
  }
  return lookup;
}

// NUL-separated output keeps every file name intact, whatever characters it contains.
function listFilesZ(cwd, args) {
  return String(gitChecked(cwd, [...args, "-z"], { maxBuffer: 64 * 1024 * 1024 }).stdout).split("\0").filter(Boolean);
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

/**
 * git's output when it fits in `maxBytes`, as `{ bytes, stdout }`; past that git is stopped and
 * stdout is null. A diff small enough to inline is then used as read instead of asked for again.
 */
function readGitOutputWithin(cwd, args, maxBytes) {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1 });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    return { bytes: maxBytes + 1, stdout: null };
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return { bytes: Buffer.byteLength(result.stdout, "utf8"), stdout: result.stdout };
}

/** Like readGitOutputWithin for several commands sharing the budget; `outputs` is null past it. */
function readCombinedGitOutputWithin(cwd, argSets, maxBytes) {
  let totalBytes = 0;
  const outputs = [];
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return { bytes: maxBytes + 1, outputs: null };
    }
    const output = readGitOutputWithin(cwd, args, remainingBytes);
    totalBytes += output.bytes;
    if (totalBytes > maxBytes) {
      return { bytes: totalBytes, outputs: null };
    }
    outputs.push(output.stdout);
  }
  return { bytes: totalBytes, outputs };
}

const STAGED_DIFF_ARGS = ["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"];
const UNSTAGED_DIFF_ARGS = ["diff", "--binary", "--no-ext-diff", "--submodule=diff"];

function buildBranchComparison(cwd, baseRef) {
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseRef}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const { root, errorCode } = lookUpTopLevel(cwd);
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (root === null) {
    throw new Error("This command must run inside a Git repository.");
  }
  return root;
}

/**
 * The repository's git directories (for a worktree, its own and the shared one), as absolute
 * paths. Codex's workspace-write sandbox keeps them read-only, so a run that has to commit needs
 * them as extra writable roots.
 */
export function getGitDirectories(cwd) {
  const result = git(cwd, ["rev-parse", "--absolute-git-dir", "--git-common-dir"]);
  if (result.status !== 0) {
    throw new Error("--allow-git needs a Git repository.");
  }
  const [gitDir, commonDir] = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return [...new Set([gitDir, commonDir && path.resolve(cwd, commonDir)].filter(Boolean))].map((dir) => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return dir;
    }
  });
}

const SNAPSHOT_MAX_BUFFER = 64 * 1024 * 1024;
const SNAPSHOT_CHANGE_KINDS = { A: "added", D: "deleted", M: "modified", T: "modified", R: "moved" };

/**
 * Records the working tree as a git tree object: tracked and untracked files, ignored ones left
 * out. It stages into a temporary copy of the index, so the user's index, stash and refs stay as
 * they are. Returns the root, tree and path exclusions, or null outside a repository or on failure.
 */
export function snapshotWorkingTree(cwd) {
  const { root } = lookUpTopLevel(cwd);
  if (root === null) {
    return null;
  }
  const indexPath = git(root, ["rev-parse", "--git-path", "index"]);
  if (indexPath.status !== 0 || indexPath.error) {
    return null;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-snapshot-"));
  try {
    const tempIndex = path.join(tempDir, "index");
    const realIndex = path.resolve(root, indexPath.stdout.trim());
    // Starting from the real index lets git skip hashing every file it already knows unchanged.
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tempIndex);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
    // If the job changes an index flag, either snapshot may show the index's old blob in
    // place of a draft on disk. Never offer that blob as a trustworthy undo source.
    const tracked = git(root, ["ls-files", "-v", "-z"], { env, maxBuffer: SNAPSHOT_MAX_BUFFER });
    if (tracked.status !== 0 || tracked.error) {
      return null;
    }
    const unverifiedPaths = new Set();
    for (const line of tracked.stdout.split("\0")) {
      // S = skip-worktree. Lowercase tags indicate assume-unchanged.
      if (/^[Sa-z] /.test(line)) {
        unverifiedPaths.add(line.slice(2));
      }
    }
    // A later change to ignore rules can make an existing file look newly added. Keep names
    // only, collapsing ignored directories, and never infer absence from a failed listing.
    const excluded = git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], {
      env, maxBuffer: SNAPSHOT_MAX_BUFFER
    });
    const ignored = excluded.status === 0 && !excluded.error ? excluded.stdout.split("\0").filter(Boolean) : null;
    const added = git(root, ["add", "--all", "--", "."], { env, maxBuffer: SNAPSHOT_MAX_BUFFER });
    if (added.status !== 0 || added.error) {
      return null;
    }
    const tree = git(root, ["write-tree"], { env });
    return tree.status === 0 && !tree.error ? { root, tree: tree.stdout.trim(), ignored, unverifiedPaths } : null;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * The files that differ between two snapshots of the same repository, as
 * `{ path, change: "added" | "deleted" | "modified" | "moved", movedTo? }` with paths relative to
 * the repository root. Null when git cannot compare them.
 */
export function diffSnapshots(before, after) {
  if (!before || !after || before.root !== after.root) {
    return null;
  }
  const result = git(before.root, ["diff-tree", "-r", "-M", "--name-status", "-z", before.tree, after.tree], {
    maxBuffer: SNAPSHOT_MAX_BUFFER
  });
  if (result.status !== 0 || result.error) {
    return null;
  }
  const fields = result.stdout.split("\0").filter(Boolean);
  const changes = [];
  for (let index = 0; index < fields.length; ) {
    const code = fields[index++];
    const change = SNAPSHOT_CHANGE_KINDS[code[0]] ?? "modified";
    if (code[0] === "R" || code[0] === "C") {
      const from = fields[index++];
      const to = fields[index++];
      changes.push(code[0] === "R" ? { path: from, change: "moved", movedTo: to } : { path: to, change: "added" });
    } else {
      changes.push({ path: fields[index++], change });
    }
  }
  return changes;
}

/** The patch between two snapshots (renames detected, binary files noted), or null when git fails. */
export function snapshotPatch(before, after) {
  if (!before || !after || before.root !== after.root) {
    return null;
  }
  const result = git(before.root, ["diff", "--no-color", "--no-ext-diff", "-M", before.tree, after.tree], {
    maxBuffer: SNAPSHOT_MAX_BUFFER
  });
  return result.status === 0 && !result.error ? result.stdout : null;
}

const EMPTY_MODE = "000000";

/**
 * Each file that differs between two snapshots. Keep both sides of renames so the addition
 * can depend on restoring its source. Null when git cannot compare them.
 */
export function snapshotFileStates(before, after) {
  if (!before || !after || before.root !== after.root) {
    return null;
  }
  const result = git(before.root, ["diff-tree", "-r", "-M", "--raw", "--no-abbrev", "-z", before.tree, after.tree], {
    maxBuffer: SNAPSHOT_MAX_BUFFER
  });
  if (result.status !== 0 || result.error) {
    return null;
  }
  const fields = result.stdout.split("\0");
  const entries = [];
  for (let index = 0; index + 1 < fields.length; ) {
    // ":100644 100755 <old blob> <new blob> M", then the path (two paths for a rename).
    const [oldMode, newMode, oldBlob, newBlob, status] = fields[index++].replace(/^:/, "").split(" ");
    const filePath = fields[index++];
    const previous = oldMode === EMPTY_MODE ? null : { mode: oldMode, blob: oldBlob };
    const next = newMode === EMPTY_MODE ? null : { mode: newMode, blob: newBlob };
    if (status?.startsWith("R")) {
      const movedTo = fields[index++];
      entries.push({ path: filePath, before: previous, after: null, movedTo });
      entries.push({ path: movedTo, before: null, after: next, movedFrom: filePath });
    } else {
      entries.push({ path: filePath, before: previous, after: next });
    }
  }
  return entries;
}

/**
 * The mode and blob of each of the given paths in a snapshot, as a Map from path to `{ mode, blob }`;
 * a path the snapshot does not hold is left out. Null when git cannot read the snapshot.
 */
export function readSnapshotFiles(snapshot, paths) {
  const wanted = new Set(paths);
  const result = git(snapshot.root, ["ls-tree", "-r", "-z", "--full-tree", snapshot.tree], {
    maxBuffer: SNAPSHOT_MAX_BUFFER
  });
  if (result.status !== 0 || result.error) {
    return null;
  }
  const files = new Map();
  for (const line of result.stdout.split("\0")) {
    // "<mode> <type> <blob>\t<path>"
    const tab = line.indexOf("\t");
    if (tab < 0) {
      continue;
    }
    const filePath = line.slice(tab + 1);
    if (wanted.has(filePath)) {
      const [mode, , blob] = line.slice(0, tab).split(" ");
      files.set(filePath, { mode, blob });
    }
  }
  return files;
}

/**
 * What stands where a file's folder or the file itself should be: a folder above the path that is
 * a link now (git does not look through it, and a write would land outside the repository), or a
 * plain folder at the path. Null when the path can hold a file.
 */
function findPathObstacle(root, relativePath, linkCache) {
  const parts = relativePath.split("/");
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let isLink = linkCache.get(current);
    if (isLink === undefined) {
      try {
        isLink = fs.lstatSync(current).isSymbolicLink();
      } catch {
        isLink = false;
      }
      linkCache.set(current, isLink);
    }
    if (isLink) {
      return "a link stands where one of its folders was";
    }
  }
  const target = path.join(root, ...parts);
  // A folder that is a repository of its own is a submodule, which git records.
  return isDirectory(target) && !fs.existsSync(path.join(target, ".git")) ? "a folder is in its place now" : null;
}

function isDirectory(target) {
  try {
    return fs.lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

// Paths in this variable are separated like PATH; one that holds the separator is quoted C-style.
function alternateObjectDirectories(objectsDir) {
  const quoted =
    objectsDir.includes(path.delimiter) || objectsDir.startsWith('"')
      ? `"${objectsDir.replace(/[\\"]/g, "\\$&")}"`
      : objectsDir;
  return [quoted, process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(path.delimiter);
}

function withTemporaryIndex(root, inspect) {
  const objects = git(root, ["rev-parse", "--git-path", "objects"]);
  if (objects.status !== 0 || objects.error || !objects.stdout.trim()) {
    return null;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-worktree-"));
  try {
    const tempObjects = path.join(tempDir, "objects");
    fs.mkdirSync(tempObjects);
    return inspect({
      ...process.env,
      GIT_INDEX_FILE: path.join(tempDir, "index"),
      GIT_OBJECT_DIRECTORY: tempObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectories(path.resolve(root, objects.stdout.trim()))
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function indexStates(root, env, wanted) {
  const listed = git(root, ["ls-files", "--stage", "-z"], { env, maxBuffer: SNAPSHOT_MAX_BUFFER });
  if (listed.status !== 0 || listed.error) {
    return null;
  }
  const states = new Map();
  for (const line of listed.stdout.split("\0")) {
    // "<mode> <blob> <stage>\t<path>"
    const tab = line.indexOf("\t");
    const filePath = line.slice(tab + 1);
    if (tab >= 0 && wanted.has(filePath)) {
      const [mode, blob, stage] = line.slice(0, tab).split(" ");
      states.set(filePath, stage === "0" ? { mode, blob } : { mode: null, blob: null, obstacle: "unmerged index entry" });
    }
  }
  return states;
}

/** Replay the reported patch against the starting tree without writing to the checkout or its object store. */
export function replaySnapshotPatch(before, patch, paths, { checkDeletions = false } = {}) {
  return withTemporaryIndex(before.root, (env) => {
    const read = git(before.root, ["read-tree", before.tree], { env });
    if (read.status !== 0 || read.error) {
      return null;
    }
    const applied = git(before.root, ["apply", "--cached", "--whitespace=nowarn"], {
      env, input: patch, maxBuffer: SNAPSHOT_MAX_BUFFER
    });
    if (applied.status !== 0 || applied.error) {
      return null;
    }
    const files = indexStates(before.root, env, new Set(paths));
    if (!files) {
      return null;
    }
    // A source restored before the final snapshot will be absent from paths. Look for
    // deletions across the entire replayed index, including the source of a rename.
    const deletions = [];
    if (checkDeletions) {
      const deleted = git(before.root, [
        "diff-index", "--cached", "--no-renames", "--diff-filter=D", "--raw", "--no-abbrev", "-z", before.tree, "--"
      ], { env, maxBuffer: SNAPSHOT_MAX_BUFFER });
      if (deleted.status !== 0 || deleted.error) {
        return null;
      }
      const fields = deleted.stdout.split("\0");
      for (let index = 0; index + 1 < fields.length; index += 2) {
        const [mode, , blob] = fields[index].slice(1).split(" ");
        deletions.push({ path: fields[index + 1], before: { mode, blob } });
      }
    }
    return { files, deletions };
  });
}

const STAGE_PATHS_ARGS = ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"];

/**
 * The mode and blob each of the given paths has in the working tree now, as a Map from path to
 * `{ mode, blob }`, recorded the way a snapshot records them (same line ending, mode and link
 * rules). A path with no file there is left out. Unlike a snapshot it reads these paths only,
 * sees files git ignores, and writes nothing into the repository: the paths are staged into a
 * temporary index, and the objects that makes go to a temporary folder. A path that
 * cannot hold a file now, or that git could not read, maps to `{ mode: null, blob: null, obstacle }`.
 * Null when git fails altogether.
 */
export function readWorkingTreeFileStates(root, paths) {
  const states = new Map();
  const linkCache = new Map();
  const readable = [];
  for (const filePath of new Set(paths)) {
    const obstacle = findPathObstacle(root, filePath, linkCache);
    if (obstacle) {
      states.set(filePath, { mode: null, blob: null, obstacle });
    } else {
      readable.push(filePath);
    }
  }
  if (readable.length === 0) {
    return states;
  }

  return withTemporaryIndex(root, (env) => {
    // Preserve git's mode/link interpretation on filesystems lacking those bits. Import only
    // mode and blob, never cached stat data, skip-worktree, or assume-unchanged from the index.
    const tracked = indexStates(root, process.env, new Set(readable));
    if (!tracked) {
      return null;
    }
    const seed = [];
    for (const [filePath, entry] of tracked) {
      if (entry.obstacle) {
        states.set(filePath, entry);
      } else {
        seed.push(`${entry.mode} ${entry.blob}\t${filePath}\0`);
      }
    }
    if (seed.length) {
      const seeded = git(root, ["update-index", "-z", "--index-info"], { env, input: seed.join("") });
      if (seeded.status !== 0 || seeded.error) {
        return null;
      }
    }
    const stage = (list) => {
      const result = git(root, STAGE_PATHS_ARGS, { env, input: `${list.join("\0")}\0`, maxBuffer: SNAPSHOT_MAX_BUFFER });
      return result.status === 0 && !result.error;
    };
    if (!stage(readable)) {
      // Git stops at the first path it cannot take (a file it may not read, say) and stages
      // none of them: take the paths one at a time, so one of them does not hide the others.
      for (const filePath of readable) {
        if (!stage([filePath])) {
          states.set(filePath, { mode: null, blob: null, obstacle: "git could not read it" });
        }
      }
    }
    const wanted = new Set(readable.filter((filePath) => !states.has(filePath)));
    const staged = indexStates(root, env, wanted);
    if (!staged) {
      return null;
    }
    for (const [filePath, entry] of staged) {
      states.set(filePath, entry);
    }
    for (const filePath of wanted) {
      // A folder git did not take as a submodule is still a folder in the file's place.
      if (!states.has(filePath) && isDirectory(path.join(root, ...filePath.split("/")))) {
        states.set(filePath, { mode: null, blob: null, obstacle: "a folder is in its place now" });
      }
    }
    return states;
  });
}

/**
 * Writes the given files of a snapshot under `destDir`, at their paths in the repository, the way
 * a checkout writes them (line endings and filters applied, the executable bit and symlinks kept).
 * It checks them out from a temporary index, so the user's index and working tree stay as they are.
 * On failure even a file present in destDir may have been only partly written.
 */
export function exportSnapshotFiles(snapshot, paths, destDir) {
  if (paths.length === 0) {
    return true;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-export-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(tempDir, "index") };
    const read = git(snapshot.root, ["read-tree", snapshot.tree], { env });
    if (read.status !== 0 || read.error) {
      return false;
    }
    fs.mkdirSync(destDir, { recursive: true });
    // Git takes the prefix as text to put before each path; forward slashes work on every platform.
    const prefix = `${destDir.split(path.sep).join("/")}/`;
    const written = git(snapshot.root, ["checkout-index", "--force", "-z", "--stdin", `--prefix=${prefix}`], {
      env,
      input: `${paths.join("\0")}\0`,
      maxBuffer: SNAPSHOT_MAX_BUFFER
    });
    return written.status === 0 && !written.error;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function getRepoRoot(cwd) {
  const { root } = lookUpTopLevel(cwd);
  // Outside a repository, git's own failure says why.
  return root ?? gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

/**
 * The ref a branch review compares with where none was named: the branch `origin/HEAD` names,
 * else the first of the usual names that the repository has. A local branch of the name comes
 * first. Keep the verified ref intact for both reviewers: git may resolve a short name to a tag.
 */
export function detectDefaultBranch(cwd) {
  const hasRef = (ref) => git(cwd, ["show-ref", "--verify", "--quiet", ref]).status === 0;
  const localOrRemote = (name) => {
    if (hasRef(`refs/heads/${name}`)) {
      return `refs/heads/${name}`;
    }
    return hasRef(`refs/remotes/origin/${name}`) ? `refs/remotes/origin/${name}` : null;
  };

  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      // `origin/HEAD` can outlive the branch it names (pruned on the remote): the usual names
      // are tried then.
      const named = localOrRemote(remoteHead.replace("refs/remotes/origin/", ""));
      if (named) {
        return named;
      }
    }
  }

  for (const candidate of ["main", "master", "trunk"]) {
    const found = localOrRemote(candidate);
    if (found) {
      return found;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

function displayBranch(ref) {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

export function getWorkingTreeState(cwd) {
  const staged = listFilesZ(cwd, ["diff", "--cached", "--name-only"]);
  const unstaged = listFilesZ(cwd, ["diff", "--name-only"]);
  const untracked = listFilesZ(cwd, ["ls-files", "--others", "--exclude-standard"]);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

/** Resolves a commit-ish to its full sha and subject line, or explains why it cannot. */
export function resolveCommit(cwd, ref) {
  const text = String(ref ?? "").trim();
  if (!text) {
    throw new Error("Missing commit for --commit. Pass a sha, a branch, or a ref such as HEAD~1.");
  }
  if (text.startsWith("-")) {
    throw new Error(`"${text}" is not a commit. Pass a sha, a branch, or a ref such as HEAD~1.`);
  }
  const result = git(cwd, ["rev-parse", "--verify", "--quiet", `${text}^{commit}`]);
  const sha = result.status === 0 ? result.stdout.trim() : "";
  if (!sha) {
    throw new Error(`"${text}" is not a commit in this repository.`);
  }
  const subject = gitChecked(cwd, ["log", "-1", "--format=%s", sha]).stdout.trim();
  return { sha, subject };
}

// The first parent, or the empty tree for a root commit, so every commit diffs the same way.
function resolveCommitBase(cwd, sha) {
  const parent = git(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^1`]);
  if (parent.status === 0 && parent.stdout.trim()) {
    return parent.stdout.trim();
  }
  return gitChecked(cwd, ["hash-object", "-t", "tree", "--stdin"], { input: "" }).stdout.trim();
}

export function resolveReviewTarget(cwd, options = {}) {
  const repoRoot = ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (options.commit != null) {
    if (baseRef) {
      throw new Error("Choose either --base or --commit.");
    }
    if (requestedScope !== "auto") {
      throw new Error("--commit reviews one commit, so it does not combine with --scope.");
    }
    const { sha, subject } = resolveCommit(cwd, options.commit);
    return {
      mode: "commit",
      label: `commit ${sha.slice(0, 12)}${subject ? ` (${subject})` : ""}`,
      commit: sha,
      commitTitle: subject || null,
      explicit: true
    };
  }

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${displayBranch(detectedBase)}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  // From the repository's root: git lists untracked files for the folder it runs in only, so a
  // review started in a subfolder took a new file beside that folder for a clean tree.
  if (getWorkingTreeState(repoRoot).isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${displayBranch(detectedBase)}`,
    baseRef: detectedBase,
    explicit: false
  };
}

function formatSection(title, body) {
  // Keep leading spaces: `git status --short` puts the index column first, and it is often blank.
  const text = String(body ?? "").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  return [`## ${title}`, "", text.trim() ? text : "(none)", ""].join("\n");
}

/** What an untracked path is, without reading it: `size` is set for a regular file only. */
function statUntrackedFile(cwd, relativePath) {
  try {
    // lstat: a symlink's target can live outside the repository, so never follow it.
    const stat = fs.lstatSync(path.join(cwd, relativePath));
    if (stat.isSymbolicLink()) {
      return { skipped: "symlink" };
    }
    if (stat.isDirectory()) {
      return { skipped: "directory" };
    }
    if (!stat.isFile()) {
      return { skipped: "not a regular file" };
    }
    return { size: stat.size };
  } catch {
    return { skipped: "unreadable file" };
  }
}

/**
 * The "Untracked Files" section: each new file's content while `budgetBytes` lasts. No git diff
 * shows a new file, so one that does not fit is listed with its size for the reviewer to read
 * itself (`omitted`) instead of being dropped without a word.
 */
function formatUntrackedFiles(cwd, files, budgetBytes) {
  let remaining = Math.max(0, budgetBytes);
  let bytes = 0;
  const omitted = [];
  const sections = files.map((relativePath) => {
    const described = statUntrackedFile(cwd, relativePath);
    if (described.skipped) {
      return `### ${relativePath}\n(skipped: ${described.skipped})`;
    }
    if (described.size > remaining) {
      omitted.push(relativePath);
      return `### ${relativePath}\n(not included: ${described.size} bytes. Read this file directly.)`;
    }
    let buffer;
    try {
      buffer = fs.readFileSync(path.join(cwd, relativePath));
    } catch {
      return `### ${relativePath}\n(skipped: unreadable file)`;
    }
    if (!isProbablyText(buffer)) {
      return `### ${relativePath}\n(skipped: binary file)`;
    }
    remaining -= buffer.length;
    bytes += buffer.length;
    return [`### ${relativePath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n");
  });
  return { body: sections.join("\n\n"), bytes, omitted };
}

function collectWorkingTreeContext(cwd, state, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);
  const summary = `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`;
  // Path names alone may exhaust the budget. Avoid opening thousands of files in that case.
  if (Buffer.byteLength(JSON.stringify(changedFiles)) > REVIEW_CONTEXT_MAX_BYTES / 2) {
    return { mode: "working-tree", summary, changedFiles, content: null };
  }
  const untracked = formatUntrackedFiles(cwd, state.untracked, options.untrackedBudgetBytes ?? DEFAULT_INLINE_DIFF_MAX_BYTES);

  let parts;
  if (includeDiff) {
    const status = gitChecked(cwd, ["status", "--short", "--untracked-files=all"]).stdout.trimEnd();
    const [stagedDiff, unstagedDiff] = options.diffs ?? [gitChecked(cwd, STAGED_DIFF_ARGS).stdout, gitChecked(cwd, UNSTAGED_DIFF_ARGS).stdout];
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", stagedDiff),
      formatSection("Unstaged Diff", unstagedDiff),
      formatSection("Untracked Files", untracked.body)
    ];
  } else {
    const stagedStat = gitChecked(cwd, ["diff", "--shortstat", "--cached"]).stdout.trim();
    const unstagedStat = gitChecked(cwd, ["diff", "--shortstat"]).stdout.trim();
    parts = [
      formatSection("Staged Diff Stat", stagedStat),
      formatSection("Unstaged Diff Stat", unstagedStat),
      formatSection("Changed Files", listUniqueFiles(state.staged, state.unstaged).join("\n")),
      formatSection("Untracked Files", untracked.body)
    ];
  }

  return {
    mode: "working-tree",
    summary,
    content: parts.join("\n"),
    changedFiles,
    untrackedBytes: untracked.bytes,
    omittedUntrackedFiles: untracked.omitted
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = options.currentBranch ?? getCurrentBranch(cwd);
  const changedFiles = options.changedFiles ?? listFilesZ(cwd, ["diff", "--name-only", comparison.commitRange]);
  const logOutput = readGitOutputWithin(cwd, ["log", "--oneline", "--decorate", comparison.commitRange], REVIEW_CONTEXT_MAX_BYTES).stdout;
  const diffStat = gitChecked(cwd, ["diff", includeDiff ? "--stat" : "--shortstat", comparison.commitRange]).stdout.trim();

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${displayBranch(baseRef)} from merge-base ${comparison.mergeBase}.`,
    content: logOutput === null ? null : includeDiff
      ? [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection(
            "Branch Diff",
            options.diff ?? gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange]).stdout
          )
        ].join("\n")
      : [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Changed Files", changedFiles.join("\n"))
        ].join("\n"),
    changedFiles,
    comparison
  };
}

function collectCommitContext(cwd, target, base, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const header = readGitOutputWithin(cwd, ["show", "-s", "--format=fuller", target.commit], REVIEW_CONTEXT_MAX_BYTES).stdout;
  const changedFiles = options.changedFiles ?? listFilesZ(cwd, ["diff", "--name-only", base, target.commit]);
  const diffStat = gitChecked(cwd, ["diff", includeDiff ? "--stat" : "--shortstat", base, target.commit]).stdout.trim();

  return {
    mode: "commit",
    commitBase: base,
    summary: `Reviewing commit ${target.commit} against ${base}.`,
    content: header === null ? null : includeDiff
      ? [
          formatSection("Commit", header),
          formatSection("Diff Stat", diffStat),
          formatSection(
            "Commit Diff",
            options.diff ?? gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff", base, target.commit]).stdout
          )
        ].join("\n")
      : [formatSection("Commit", header), formatSection("Diff Stat", diffStat), formatSection("Changed Files", changedFiles.join("\n"))].join(
          "\n"
        ),
    changedFiles
  };
}

function buildAdversarialCollectionGuidance(options = {}) {
  const omitted = options.omittedUntrackedFiles?.length ?? 0;
  // A new file is in no diff, so a reviewer told to read the diff would never open it.
  const untrackedNote = omitted
    ? ` ${omitted} new (untracked) file(s) are listed under "Untracked Files" without their content because of their size, and no git diff shows a new file: read each of them directly before finalizing findings.`
    : "";
  if (options.includeDiff !== false) {
    return `Use the repository context below as primary evidence.${untrackedNote}`;
  }

  if (options.range) {
    return `The repository context below is a lightweight summary. List all paths with \`git diff --name-only -z ${options.range} --\` and inspect the patch with \`git diff ${options.range} --\` before finalizing findings.`;
  }
  if (options.compact) {
    return "The repository context below is a lightweight summary. Enumerate changes with `git status --porcelain=v1 -z --untracked-files=all`. Inspect tracked changes with `git diff --cached --` and `git diff --`. List new files with `git ls-files --others --exclude-standard -z` and read regular files directly. Treat NUL-separated paths as data.";
  }

  return `The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.${untrackedNote}`;
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  let details;
  let includeDiff;
  let diffBytes;

  // Each diff is read once: to size it, and when small enough, as the diff the prompt inlines.
  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    const measured = readCombinedGitOutputWithin(repoRoot, [STAGED_DIFF_ARGS, UNSTAGED_DIFF_ARGS], maxInlineDiffBytes);
    diffBytes = measured.bytes;
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, {
      includeDiff,
      diffs: measured.outputs ?? undefined,
      // New files are input too, under the same limit as the diff: beside an inlined diff they
      // get what the diff left of it, and a summary leaves them all of it.
      untrackedBudgetBytes: includeDiff ? maxInlineDiffBytes - Math.min(diffBytes, maxInlineDiffBytes) : maxInlineDiffBytes
    });
  } else if (target.mode === "commit") {
    const base = resolveCommitBase(repoRoot, target.commit);
    const changedFiles = listFilesZ(repoRoot, ["diff", "--name-only", base, target.commit]);
    const measured = readGitOutputWithin(
      repoRoot,
      ["diff", "--binary", "--no-ext-diff", "--submodule=diff", base, target.commit],
      maxInlineDiffBytes
    );
    diffBytes = measured.bytes;
    includeDiff = options.includeDiff ?? (changedFiles.length <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectCommitContext(repoRoot, target, base, { includeDiff, changedFiles, diff: measured.stdout ?? undefined });
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef);
    const changedFiles = listFilesZ(repoRoot, ["diff", "--name-only", comparison.commitRange]);
    const measured = readGitOutputWithin(
      repoRoot,
      ["diff", "--binary", "--no-ext-diff", "--submodule=diff", comparison.commitRange],
      maxInlineDiffBytes
    );
    diffBytes = measured.bytes;
    includeDiff = options.includeDiff ?? (changedFiles.length <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectBranchContext(repoRoot, target.baseRef, {
      includeDiff,
      comparison,
      currentBranch,
      changedFiles,
      diff: measured.stdout ?? undefined
    });
  }

  const range = target.mode === "commit" ? `${details.commitBase} ${target.commit}`
    : target.mode === "branch" ? `${details.comparison.mergeBase} HEAD` : null;
  const context = {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    inputMode: includeDiff ? "inline-diff" : "self-collect",
    collectionGuidance: buildAdversarialCollectionGuidance({
      includeDiff,
      range,
      omittedUntrackedFiles: details.omittedUntrackedFiles
    }),
    untrackedBytes: 0,
    omittedUntrackedFiles: [],
    ...details
  };
  if (context.content !== null && Buffer.byteLength(JSON.stringify(context)) <= REVIEW_CONTEXT_MAX_BYTES) {
    return context;
  }

  // Discard whole sections rather than cutting through a path, patch or file body.
  // Even a small preview can exceed the limit with deep paths or a huge commit subject.
  for (const count of [20, 0]) {
    const changedFiles = context.changedFiles.slice(0, count);
    const omitted = context.fileCount - changedFiles.length;
    const compact = {
      ...context,
      target: count === 0 && target.mode === "commit"
        ? { ...target, label: `commit ${target.commit}`, commitTitle: null }
        : target,
      inputMode: "self-collect",
      changedFiles,
      untrackedBytes: 0,
      omittedUntrackedFiles: [],
      content: formatSection("Changed Files", [
        `${context.fileCount} changed paths, ${omitted} paths omitted. File contents and patches omitted for size.`,
        ...changedFiles.map((file) => JSON.stringify(file))
      ].join("\n")),
      collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff: false, range, compact: true })
    };
    if (Buffer.byteLength(JSON.stringify(compact)) <= REVIEW_CONTEXT_MAX_BYTES) {
      return compact;
    }
  }
  throw new Error("Review target metadata exceeds the 256 KiB context budget.");
}

function describePathForFingerprint(root, relativePath, hashContent = true) {
  const absolutePath = path.join(root, relativePath);
  try {
    const stat = fs.lstatSync(absolutePath);
    // A dirty gitlink still has the same directory times after another edit inside it.
    if (stat.isDirectory()) {
      return null;
    }
    if (stat.isSymbolicLink()) {
      return `link:${fs.readlinkSync(absolutePath)}`;
    }
    if (hashContent && stat.isFile() && stat.size <= FINGERPRINT_MAX_HASHED_FILE_BYTES) {
      // Hash small files: an mtime alone can miss two same-size edits within the clock's resolution.
      return `file:${createHash("sha256").update(fs.readFileSync(absolutePath)).digest("hex")}`;
    }
    return `stat:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return "missing";
  }
}

/**
 * A cheap identity for "what the working tree looks like now": HEAD, the index, the status, and
 * the content of every changed or untracked path (size and times for files over 2 MB, and for
 * every path after the first 5,000). It changes when a file is edited, staged, committed or
 * created, so the stop gate can tell whether anything happened since its last review. Returns
 * null outside a Git repository, when Git fails, or when more paths changed than it can describe:
 * the gate reviews again whenever it has no fingerprint, where an identity that left paths out
 * would have let it skip a review of new edits. `limits` is for tests.
 */
export function getWorkingTreeFingerprint(cwd, limits = {}) {
  const maxHashedPaths = limits.maxHashedPaths ?? FINGERPRINT_MAX_HASHED_PATHS;
  const maxPaths = limits.maxPaths ?? FINGERPRINT_MAX_PATHS;
  const { root } = lookUpTopLevel(cwd);
  if (root === null) {
    return null;
  }
  const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const index = git(root, ["diff", "--cached", "--raw", "-z", "--no-ext-diff"], { maxBuffer: FINGERPRINT_MAX_BUFFER });
  const status = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], {
    maxBuffer: FINGERPRINT_MAX_BUFFER
  });
  if (index.error || index.status !== 0 || status.error || status.status !== 0) {
    return null;
  }

  const hash = createHash("sha256");
  hash.update(`head\0${head.status === 0 ? head.stdout.trim() : "unborn"}\0`);
  hash.update(`index\0${index.stdout}\0`);
  hash.update(`status\0${status.stdout}\0`);

  // -z status entries are "XY path"; a rename or copy is followed by its original path.
  const entries = status.stdout.split("\0").filter(Boolean);
  const paths = [];
  for (let position = 0; position < entries.length; position += 1) {
    const entry = entries[position];
    paths.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") {
      position += 1;
    }
  }
  if (paths.length > maxPaths) {
    return null;
  }
  for (const [position, relativePath] of paths.entries()) {
    const description = describePathForFingerprint(root, relativePath, position < maxHashedPaths);
    if (description === null) {
      return null;
    }
    hash.update(`${relativePath}\0${description}\0`);
  }
  return hash.digest("hex");
}
