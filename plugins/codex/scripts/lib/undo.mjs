// Undoing a rescue job's file changes. When a run that could write ends, the plugin keeps the
// earlier version of each file that changed while it ran (from the snapshot it took before the
// run) along with a manifest of what each file was before and after, and whether Codex reported
// editing it. Undo puts back the files that are still as the run left them and leaves alone the
// ones changed since, so later edits are never lost. A file Codex did not report editing changed
// for another reason (a command Codex ran, or someone else working in the same checkout), so undo
// puts it back only when asked to.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { exportSnapshotFiles, readWorkingTreeFileStates, replaySnapshotPatch, snapshotFileStates } from "./git.mjs";
import { writeFileAtomic } from "./state.mjs";

const MANIFEST_NAME = "manifest.json";
const SAVED_FILES_DIR = "files";
const SUBMODULE_MODE = "160000";

/**
 * Records what changed during a run so `/codex:undo` can put it back: the earlier version of each
 * changed file, saved under `undoDir`, and the manifest. `reportedPaths` holds the repository
 * paths Codex reported editing. Without it every file counts as Codex's. A single task patch
 * can also identify a verified addition. Returns the manifest's path, or null when nothing
 * changed or git could not compare the snapshots.
 */
export function recordUndoSnapshot(before, after, undoDir, options = {}) {
  const states = snapshotFileStates(before, after);
  if (!states || states.length === 0) {
    return null;
  }
  const paths = states.map((entry) => entry.path);
  const reported = options.reportedPaths ? matchReportedPaths(before.root, paths, options.reportedPaths) : null;
  const ignored = before.ignored ? new Set(before.ignored.map(comparablePath)) : null;
  const patch = options.turnDiff?.trim() ? options.turnDiff : null;
  // Git can split a heavily rewritten move into a deletion and an addition. Only
  // infer a missing notification when neither the checkout nor the patch lost a source.
  const checkDeletions = Boolean(reported && states.some((entry) => !entry.before && !reported.has(entry.path)));
  const replay = patch ? replaySnapshotPatch(before, patch, paths, { checkDeletions }) : null;
  const expected = replay?.files;
  const deleted = new Set(states.filter((entry) => !entry.after).map((entry) => entry.path));
  // A path reclaimed before the final snapshot is a prerequisite, never a file to overwrite.
  const patchSources = replay?.deletions.filter((entry) => !deleted.has(entry.path)) ?? [];
  const inferAddition = options.singleTaskPatch && !deleted.size && !patchSources.length;
  fs.rmSync(undoDir, { recursive: true, force: true });
  const savedDir = path.join(undoDir, SAVED_FILES_DIR);
  const toSave = states.filter((entry) => entry.before && entry.before.mode !== SUBMODULE_MODE).map((entry) => entry.path);
  if (!exportSnapshotFiles(before, toSave, savedDir)) {
    throw new Error("Git could not export a complete set of original files. No undo manifest was published.");
  }
  const files = states.map((entry) => {
    const wasReported = !reported || reported.has(entry.path);
    const movedFrom = options.reportedMoves?.get(entry.path) ?? entry.movedFrom;
    // The file-change notification may have been lost even when we received a patch.
    const checkPatch = patch && (wasReported || !expected || !sameState(expected.get(entry.path), entry.before));
    const patchVerified = checkPatch ? Boolean(expected && sameState(expected.get(entry.path), entry.after)) : null;
    let unsafeReason = null;
    if (before.unverifiedPaths?.has(entry.path) || after.unverifiedPaths?.has(entry.path)) {
      unsafeReason = "an index flag may have hidden the file's contents during the job";
    } else if (!entry.before && (!ignored || wasIgnored(ignored, entry.path))) {
      unsafeReason = "it may have existed before the job under an ignore rule";
    } else if (entry.movedFrom && entry.movedFrom !== movedFrom) {
      unsafeReason = "Git and Codex disagree about the original path of this move";
    } else if (patchVerified === false) {
      unsafeReason = "the reported patch could not account for its changes, possibly due to concurrent edits";
    }
    return {
      ...entry,
      ...(movedFrom ? { movedFrom } : {}),
      saved: entry.before?.mode !== SUBMODULE_MODE,
      ...(entry.before && entry.before.mode !== SUBMODULE_MODE ? { savedDigest: savedDigest(path.join(savedDir, entry.path)) } : {}),
      // A new file can be identified by the task's patch alone when applying it to
      // the original tree reproduces this exact path, mode and blob. A snapshot alone
      // cannot distinguish a shell write from someone else's concurrent creation.
      reported: wasReported || Boolean(inferAddition && !entry.before && !movedFrom && patchVerified),
      patchVerified,
      unsafeReason,
      restored: false
    };
  });
  const manifestFile = path.join(undoDir, MANIFEST_NAME);
  fs.mkdirSync(undoDir, { recursive: true });
  writeManifest(manifestFile, { version: 3, root: before.root, files, ...(patchSources.length ? { patchSources } : {}) });
  return manifestFile;
}

// A normalized spelling is only a hint. Two differently composed names can coexist on disk.
function comparablePath(filePath) {
  return filePath.normalize("NFC").toLowerCase();
}

function wasIgnored(ignored, filePath) {
  const key = comparablePath(filePath);
  if (ignored.has(key) || ignored.has(key + "/")) {
    return true;
  }
  for (let slash = key.indexOf("/"); slash >= 0; slash = key.indexOf("/", slash + 1)) {
    if (ignored.has(key.slice(0, slash + 1))) {
      return true;
    }
  }
  return false;
}

function matchReportedPaths(root, paths, reportedPaths) {
  const exact = new Set(paths);
  const unique = new Map();
  for (const filePath of paths) {
    const key = comparablePath(filePath);
    unique.set(key, unique.has(key) ? null : filePath);
  }
  const reported = new Set();
  for (const filePath of reportedPaths) {
    if (exact.has(filePath)) {
      reported.add(filePath);
      continue;
    }
    const candidate = unique.get(comparablePath(filePath));
    if (candidate) {
      try {
        // Do not conflate two hard links, symlink targets, or names we cannot check anymore.
        const left = fs.lstatSync(path.join(root, filePath), { bigint: true });
        const right = fs.lstatSync(path.join(root, candidate), { bigint: true });
        if (left.nlink === 1n && left.ino !== 0n && left.ino === right.ino && left.dev === right.dev) {
          reported.add(candidate);
        }
      } catch {
        // Without evidence of identity only the exact spelling qualifies.
      }
    }
  }
  return reported;
}

export function readUndoManifest(manifestFile) {
  if (!manifestFile || !fs.existsSync(manifestFile)) {
    return null;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    return manifest && Array.isArray(manifest.files) ? manifest : null;
  } catch {
    return null;
  }
}

/** The files of a manifest that undo has not put back yet. */
export function pendingUndoFiles(manifest) {
  return (manifest?.files ?? []).filter((entry) => !entry.restored);
}

function sameState(left, right) {
  if (!left || !right) {
    return !left && !right;
  }
  return left.mode === right.mode && left.blob === right.blob;
}

function unreportedAddition(entry) {
  return !entry.before && !entry.movedFrom && entry.reported === false;
}

// There is no reliable pairing for a rewritten move that Git saw as D+A.
// Only unreported additions have to wait for all otherwise unpaired sources.
function possibleMoveSources(manifest, entries) {
  if (!entries.some(unreportedAddition)) {
    return [];
  }
  const paired = new Set(manifest.files.map((entry) => entry.movedFrom));
  return [...manifest.files.filter((entry) => entry.before && !entry.after), ...(manifest.patchSources ?? [])]
    .filter((entry) => !paired.has(entry.path));
}

/**
 * Compares each file not yet put back with the working tree now:
 * - `restore`: still as the run left it, so undo can put back the earlier version
 * - `unchanged`: already back to the earlier version (undone by hand)
 * - `changedSince`: changed after the run; undo leaves it alone
 * - `notRestorable`: a submodule or a file whose earlier version or attribution is unsafe
 * - `notReported`: still as the run left it, but Codex did not report editing it; `options.all`
 *   puts these under `restore` instead. Manifests written before the plugin recorded this count
 *   every file as reported.
 *
 * It reads only these files, ignored ones included, and writes nothing into the repository.
 * `options.manifestFile` lets it check that each earlier version is still saved.
 */
export function planUndo(manifest, options = {}) {
  const pending = pendingUndoFiles(manifest);
  const plan = { restore: [], unchanged: [], changedSince: [], notRestorable: [], notReported: [] };
  if (pending.length === 0) {
    return plan;
  }
  if (!fs.existsSync(manifest.root)) {
    throw new Error(`The repository the job ran in is gone: ${manifest.root}.`);
  }
  const sources = new Map(manifest.files.filter((entry) => entry.before && !entry.after).map((entry) => [entry.path, entry]));
  const candidates = pending.filter((entry) => {
    // Legacy snapshots have no record of initially ignored files. Avoid reading their
    // contents just to determine whether we can remove them.
    const legacyAddition = !entry.before && (manifest.version ?? 0) < 3;
    if (entry.unsafeReason || legacyAddition) {
      plan.notRestorable.push({ ...entry, reason: entry.unsafeReason || "the old snapshot cannot establish that it was absent" });
      return false;
    }
    return true;
  });
  const possible = options.all ? possibleMoveSources(manifest, candidates) : [];
  const paths = candidates.flatMap((entry) =>
    entry.movedFrom && sources.has(entry.movedFrom) ? [entry.path, entry.movedFrom] : [entry.path]
  );
  const currentFiles = readWorkingTreeFileStates(manifest.root, paths.concat(possible.map((entry) => entry.path)));
  if (!currentFiles) {
    throw new Error(`Git could not read the working tree of ${manifest.root}.`);
  }
  const savedDir = options.manifestFile ? path.join(path.dirname(options.manifestFile), SAVED_FILES_DIR) : null;
  for (const entry of candidates) {
    const now = currentFiles.get(entry.path) ?? null;
    if (sameState(now, entry.before)) {
      plan.unchanged.push(entry);
    } else if (entry.before?.mode === SUBMODULE_MODE || entry.after?.mode === SUBMODULE_MODE) {
      plan.notRestorable.push({ ...entry, reason: "a submodule, which undo does not change" });
    } else if (!entry.saved) {
      plan.notRestorable.push({ ...entry, reason: "the plugin could not save its earlier version" });
    } else if (!sameState(now, entry.after)) {
      plan.changedSince.push(entry);
    } else {
      const reason = savedDir && entry.before && savedVersionProblem(path.join(savedDir, entry.path), entry);
      if (reason) {
        plan.notRestorable.push({ ...entry, reason });
      } else if (entry.reported === false && !options.all) {
        plan.notReported.push(entry);
      } else {
        plan.restore.push(entry);
      }
    }
  }
  // A held parent can block a child, which can in turn block other move
  // destinations. Only a file still on disk can prevent recreating its folder.
  const selected = new Set(plan.restore.map((entry) => entry.path));
  const available = (source) => source && !source.unsafeReason &&
    ((source.after === null && selected.has(source.path)) || sameState(currentFiles.get(source.path), source.before));
  let previous;
  do {
    previous = selected.size;
    const blocked = possible.find((source) => !available(source));
    plan.restore = plan.restore.filter((entry) => {
      let reason;
      if (blocked && unreportedAddition(entry)) {
        reason = moveBlocked(blocked.path);
      } else if (entry.movedFrom && !available(sources.get(entry.movedFrom))) {
        reason = moveBlocked(entry.movedFrom);
      } else if (entry.before && !entry.after) {
        const parent = parentPaths(entry.path).find((name) =>
          !selected.has(name) && lstatOrNull(path.join(manifest.root, name))?.isDirectory() === false);
        if (parent) reason = `the parent file ${parent} must stay in place`;
      }
      if (!reason) return true;
      selected.delete(entry.path);
      plan.notRestorable.push({ ...entry, reason });
      return false;
    });
  } while (selected.size < previous);
  return plan;
}

const MISSING_SAVED_VERSION = "its saved earlier version is missing";

// Fingerprint the exported bytes: checkout filters and CRLF conversion can
// legitimately make them differ from the Git blob. Never follow a saved link.
function savedDigest(source) {
  const stat = fs.lstatSync(source);
  const hash = createHash("sha256");
  if (stat.isSymbolicLink()) {
    return hash.update("link:").update(fs.readlinkSync(source, { encoding: "buffer" })).digest("hex");
  }
  if (!stat.isFile()) {
    throw new Error("the saved version is not a file");
  }
  hash.update(`file:${stat.mode & 0o777}:`);
  const fd = fs.openSync(source, "r");
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let size;
    while ((size = fs.readSync(fd, chunk)) > 0) {
      hash.update(chunk.subarray(0, size));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

function savedVersionProblem(source, entry) {
  if (!lstatOrNull(source)) {
    return MISSING_SAVED_VERSION;
  }
  try {
    return entry.savedDigest && savedDigest(source) !== entry.savedDigest ? "its saved earlier version changed" : null;
  } catch {
    return "its saved earlier version could not be verified";
  }
}

function moveBlocked(sourcePath) {
  return `the original path ${sourcePath} must be restored first`;
}

function parentPaths(filePath) {
  const parents = [];
  for (let i = filePath.indexOf("/"); i >= 0; i = filePath.indexOf("/", i + 1)) {
    parents.push(filePath.slice(0, i));
  }
  return parents;
}

function unrestoredSource(sources, current, done) {
  return sources.find((source) => !current || (source.after === null && !source.restored && !done.has(source.path))
    || !sameState(current.get(source.path), source.before));
}

function checkParentFolders(root, target) {
  const relative = path.relative(root, target).split(path.sep).join("/");
  if (parentPaths(relative).some((parent) => !lstatOrNull(path.join(root, parent))?.isDirectory())) {
    throw new Error(`the parent path of ${relative} changed during undo`);
  }
}

// Prepare every child before vacating any parent. A failed copy must leave the
// original checkout and the manifest in agreement so the next undo can retry.
function installDirectories(root, savedDir, groups, possible, done) {
  const children = new Set();
  for (const group of groups.values()) {
    const { entry } = group;
    group.target = path.join(root, entry.path);
    checkParentFolders(root, group.target);
    group.digest = savedDigest(group.target);
    group.temp = fs.mkdtempSync(path.join(path.dirname(group.target), ".codex-undo-"));
    group.folder = path.join(group.temp, "folder");
    group.copies = new Map();
    for (const child of group.children) {
      const copy = path.join(group.folder, child.path.slice(entry.path.length + 1));
      group.copies.set(copy, null);
      writeSavedFile(path.join(savedDir, child.path), copy, child);
      group.copies.set(copy, child.savedDigest ?? savedDigest(copy));
      children.add(child.path);
    }
  }

  // Check outside sources after their writes, and parents at their original paths
  // so Git still applies the right checkout filters. A rename can race an edit.
  const outside = possible.filter((source) => !children.has(source.path));
  const current = readWorkingTreeFileStates(root, [...groups.keys(), ...outside.map((source) => source.path)]);
  const blocked = unrestoredSource(outside, current, done);
  if (blocked) throw new Error(moveBlocked(blocked.path));
  for (const group of groups.values()) {
    const { entry, target, temp, digest } = group;
    if (!current || !sameState(current.get(entry.path), entry.after)) {
      throw new Error(`the parent path ${entry.path} changed during undo`);
    }
    const staged = path.join(temp, "file");
    fs.renameSync(target, staged);
    group.staged = staged;
    if (savedDigest(staged) !== digest) {
      throw new Error(`the parent path ${entry.path} changed during undo`);
    }
  }
  for (const group of groups.values()) {
    fs.renameSync(group.folder, group.target);
    group.installed = true;
  }
}

function cancelDirectory(group, root, undoDir, reason) {
  if (!group.temp) return reason;
  const preserved = () => `${reason}; the file was preserved at ${group.staged}`;
  let recovery;
  try {
    // An editor can replace a checked file before unlink. Move the directory
    // back first so cleanup never deletes by a published path.
    checkParentFolders(root, group.folder);
    if (group.installed) {
      if (lstatOrNull(group.folder) || !lstatOrNull(group.target)?.isDirectory()) return preserved();
      fs.renameSync(group.target, group.folder);
    }
    for (const [copy, digest] of group.copies) {
      if (!lstatOrNull(path.dirname(copy))) continue;
      checkParentFolders(root, copy);
      if (!digest) {
        removeEmptyFolders(path.dirname(copy), group.temp);
        continue;
      }
      if (savedDigest(copy) !== digest) continue;
      if (group.installed) {
        // Moving the directory does not invalidate an editor's open file
        // handle. Keep the actual inode on this volume, even after rollback.
        if (!recovery) {
          const base = fs.statSync(undoDir).dev === fs.statSync(group.temp).dev ? undoDir : group.temp;
          recovery = fs.mkdtempSync(path.join(base, "recovered-"));
          reason += `; published copies remain at ${recovery}`;
        }
        const target = path.join(recovery, path.relative(group.folder, copy));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(copy, target);
      } else {
        fs.unlinkSync(copy);
      }
      removeEmptyFolders(path.dirname(copy), group.temp);
    }
  } catch { /* Preserve unverified copies. */ }
  try {
    if (group.staged) {
      checkParentFolders(root, group.staged);
      if (group.installed && lstatOrNull(group.folder) && !lstatOrNull(group.target)) {
        fs.renameSync(group.folder, group.target);
        return preserved();
      }
      // Restore the exact file we moved, without overwriting a new arrival.
      fs.linkSync(group.staged, group.target);
      fs.unlinkSync(group.staged);
    }
  } catch {
    reason = preserved();
  }
  if (lstatOrNull(group.folder)) reason += `; temporary copies remain at ${group.folder}`;
  removeEmptyFolders(group.temp, root);
  return reason;
}

/**
 * Removes independent additions, restores saved files, then handles move destinations. Marks each
 * file it put back, and each one already back by hand, in the manifest. Returns
 * `{ restored, failed }`.
 */
export function applyUndo(manifestFile, manifest, plan) {
  const root = manifest.root;
  const savedDir = path.join(path.dirname(manifestFile), SAVED_FILES_DIR);
  const restored = [];
  const failed = [];
  const done = new Set(plan.unchanged.map((entry) => entry.path));
  const possible = possibleMoveSources(manifest, plan.restore);
  const deferred = (entry) => entry.movedFrom || (possible.length && unreportedAddition(entry));
  const parents = new Set(possible.flatMap((source) => parentPaths(source.path)));
  const groups = new Map();
  for (const entry of plan.restore) {
    if (unreportedAddition(entry) && parents.has(entry.path)) {
      groups.set(entry.path, { entry, children: [] });
    }
  }

  const restore = (entry) => {
    const group = groups.get(entry.path);
    const target = group?.staged ?? path.join(root, entry.path);
    try {
      if (entry.before) {
        writeSavedFile(path.join(savedDir, entry.path), target, entry);
      } else {
        if (group) {
          checkParentFolders(root, target);
          if (savedDigest(target) !== group.digest) {
            throw new Error(`the file changed during undo and was preserved at ${target}`);
          }
        }
        fs.rmSync(target, { force: true });
        removeEmptyFolders(path.dirname(target), root);
      }
      restored.push(entry);
      done.add(entry.path);
    } catch (error) {
      failed.push({ ...entry, reason: error.message });
    }
  };

  // A later edit can invalidate even a --all plan. Recheck the selected paths
  // before removing additions or replacing files, just as for moves below.
  const selected = plan.restore.filter((entry) => !deferred(entry) || groups.has(entry.path));
  const currentFiles = readWorkingTreeFileStates(root, selected.map((entry) => entry.path));
  let problem = null;
  const independent = selected.filter((entry) => {
    const parent = groups.size && entry.before && parentPaths(entry.path).find((name) => groups.has(name));
    const changed = !currentFiles || !sameState(currentFiles.get(entry.path), entry.after);
    if (parent || groups.has(entry.path)) {
      if (parent) groups.get(parent).children.push(entry);
      if (changed) problem = `the path ${entry.path} changed during undo`;
      return false;
    }
    if (!changed) return true;
    failed.push({ ...entry, reason: currentFiles ? "the file changed during undo" : "Git could not read the working tree" });
    return false;
  });
  independent.filter((entry) => !entry.before).forEach(restore);
  independent.filter((entry) => entry.before).forEach(restore);

  if (groups.size && !problem) {
    try {
      installDirectories(root, savedDir, groups, possible, done);
    } catch (error) {
      problem = error.message;
    }
  }
  for (const group of groups.values()) {
    if (!problem) {
      for (const child of group.children) {
        restored.push(child);
        done.add(child.path);
      }
      continue;
    }
    failed.push({ ...group.entry, reason: cancelDirectory(group, root, path.dirname(manifestFile), problem) });
    for (const child of group.children) failed.push({ ...child, reason: problem });
  }

  // Never delete the only copy of a move. Verify the write succeeded and both paths still
  // match, even on retry or when a file appeared between planning and applying.
  const destinations = plan.restore.filter((entry) => deferred(entry) && !(problem && groups.has(entry.path)));
  if (destinations.length) {
    const sources = new Map(manifest.files.map((entry) => [entry.path, entry]));
    const paths = destinations.flatMap((entry) => entry.movedFrom ? [entry.movedFrom, entry.path] : [entry.path]);
    const current = readWorkingTreeFileStates(root, paths.concat(possible.map((entry) => entry.path)));
    const blocked = unrestoredSource(possible, current, done);
    for (const entry of destinations) {
      const source = sources.get(entry.movedFrom);
      const group = groups.get(entry.path);
      if (!entry.movedFrom && blocked) {
        const reason = moveBlocked(blocked.path) + (group ? `; the file was preserved at ${group.staged}` : "");
        failed.push({ ...entry, reason });
      } else if (entry.movedFrom && (!current || !source?.before || (!done.has(source.path) && !source.restored) || !sameState(current.get(source.path), source.before))) {
        failed.push({ ...entry, reason: moveBlocked(entry.movedFrom) });
      } else if (!group && !sameState(current.get(entry.path), entry.after)) {
        failed.push({ ...entry, reason: "the move destination changed during undo" });
      } else {
        restore(entry);
      }
    }
  }

  for (const entry of manifest.files) {
    if (done.has(entry.path)) {
      entry.restored = true;
    }
  }
  writeManifest(manifestFile, manifest);
  return { restored, failed };
}

let stagedFiles = 0;

// Create a deleted file exclusively. For a replacement, keep the current file in place
// until its replacement is complete.
function writeSavedFile(source, target, entry) {
  const reason = savedVersionProblem(source, entry);
  if (reason) {
    throw new Error(reason);
  }
  const saved = fs.lstatSync(source);
  if (lstatOrNull(target)?.isDirectory()) {
    throw new Error("a folder is in its place now");
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (!entry.after) {
    if (saved.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), target);
    } else {
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(target, saved.mode & 0o777);
    }
    return;
  }
  const staged = path.join(path.dirname(target), `.codex-undo-${process.pid}-${Date.now().toString(36)}-${stagedFiles++}`);
  try {
    if (saved.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), staged);
    } else {
      fs.copyFileSync(source, staged, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(staged, saved.mode & 0o777);
    }
    fs.renameSync(staged, target);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    throw error;
  }
}

// Folders the removed files leave empty go too, up to the repository root.
function removeEmptyFolders(folder, root) {
  const resolvedRoot = path.resolve(root);
  let current = path.resolve(folder);
  while (current !== resolvedRoot && current.startsWith(resolvedRoot + path.sep)) {
    try {
      if (fs.readdirSync(current).length > 0) {
        return;
      }
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function writeManifest(manifestFile, manifest) {
  writeFileAtomic(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
}
