// Undoing a rescue job's file changes. When a run that could write ends, the plugin keeps the
// earlier version of each file that changed while it ran (from the snapshot it took before the
// run) along with a manifest of what each file was before and after, and whether Codex reported
// editing it. Undo puts back the files that are still as the run left them and leaves alone the
// ones changed since, so later edits are never lost. A file Codex did not report editing changed
// for another reason (a command Codex ran, or someone else working in the same checkout), so undo
// puts it back only when asked to.

import fs from "node:fs";
import path from "node:path";

import { exportSnapshotFiles, readWorkingTreeFileStates, snapshotFileStates } from "./git.mjs";
import { writeFileAtomic } from "./state.mjs";

const MANIFEST_NAME = "manifest.json";
const SAVED_FILES_DIR = "files";
const SUBMODULE_MODE = "160000";

/**
 * Records what changed during a run so `/codex:undo` can put it back: the earlier version of each
 * changed file, saved under `undoDir`, and the manifest. `reportedPaths` holds the repository
 * paths Codex reported editing; without it every file counts as Codex's. Returns the manifest's
 * path, or null when nothing changed or git could not compare the snapshots.
 */
export function recordUndoSnapshot(before, after, undoDir, options = {}) {
  const reported = options.reportedPaths ? new Set([...options.reportedPaths].map(comparablePath)) : null;
  const states = snapshotFileStates(before, after);
  if (!states || states.length === 0) {
    return null;
  }
  fs.rmSync(undoDir, { recursive: true, force: true });
  const savedDir = path.join(undoDir, SAVED_FILES_DIR);
  const toSave = states.filter((entry) => entry.before && entry.before.mode !== SUBMODULE_MODE).map((entry) => entry.path);
  exportSnapshotFiles(before, toSave, savedDir);
  const files = states.map((entry) => ({
    path: entry.path,
    before: entry.before,
    after: entry.after,
    saved: entry.before ? pathExists(path.join(savedDir, entry.path)) : true,
    reported: reported ? reported.has(comparablePath(entry.path)) : true,
    restored: false
  }));
  const manifestFile = path.join(undoDir, MANIFEST_NAME);
  fs.mkdirSync(undoDir, { recursive: true });
  writeManifest(manifestFile, { version: 2, root: before.root, files });
  return manifestFile;
}

// Codex names a file the way its edit spelled it. Where file names ignore case, that can differ
// from the spelling git has; accented letters can be composed differently on any system.
function comparablePath(filePath) {
  const normalized = String(filePath).normalize("NFC");
  return process.platform === "win32" || process.platform === "darwin" ? normalized.toLowerCase() : normalized;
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

/**
 * Compares each file not yet put back with the working tree now:
 * - `restore`: still as the run left it, so undo can put back the earlier version
 * - `unchanged`: already back to the earlier version (undone by hand)
 * - `changedSince`: changed after the run; undo leaves it alone
 * - `notRestorable`: a submodule, or a file whose earlier version the plugin could not save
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
  const currentFiles = readWorkingTreeFileStates(manifest.root, pending.map((entry) => entry.path));
  if (!currentFiles) {
    throw new Error(`Git could not read the working tree of ${manifest.root}.`);
  }
  const savedDir = options.manifestFile ? path.join(path.dirname(options.manifestFile), SAVED_FILES_DIR) : null;
  for (const entry of pending) {
    const now = currentFiles.get(entry.path) ?? null;
    if (sameState(now, entry.before)) {
      plan.unchanged.push(entry);
    } else if (entry.before?.mode === SUBMODULE_MODE || entry.after?.mode === SUBMODULE_MODE) {
      plan.notRestorable.push({ ...entry, reason: "a submodule, which undo does not change" });
    } else if (!entry.saved) {
      plan.notRestorable.push({ ...entry, reason: "the plugin could not save its earlier version" });
    } else if (!sameState(now, entry.after)) {
      plan.changedSince.push(entry);
    } else if (savedDir && entry.before && !pathExists(path.join(savedDir, entry.path))) {
      plan.notRestorable.push({ ...entry, reason: MISSING_SAVED_VERSION });
    } else if (entry.reported === false && !options.all) {
      plan.notReported.push(entry);
    } else {
      plan.restore.push(entry);
    }
  }
  return plan;
}

const MISSING_SAVED_VERSION = "its saved earlier version is missing";

/**
 * Puts back the files the plan can restore: first it removes the files the run added (and the
 * folders that leaves empty), then it writes back the earlier version of the others. Marks each
 * file it put back, and each one already back by hand, in the manifest. Returns
 * `{ restored, failed }`.
 */
export function applyUndo(manifestFile, manifest, plan) {
  const root = manifest.root;
  const savedDir = path.join(path.dirname(manifestFile), SAVED_FILES_DIR);
  const restored = [];
  const failed = [];
  const done = new Set(plan.unchanged.map((entry) => entry.path));

  const removals = plan.restore.filter((entry) => !entry.before);
  const writes = plan.restore.filter((entry) => entry.before);
  for (const entry of removals) {
    const target = path.join(root, entry.path);
    try {
      fs.rmSync(target, { force: true });
      removeEmptyFolders(path.dirname(target), root);
      restored.push(entry);
      done.add(entry.path);
    } catch (error) {
      failed.push({ ...entry, reason: error.message });
    }
  }
  for (const entry of writes) {
    const target = path.join(root, entry.path);
    try {
      writeSavedFile(path.join(savedDir, entry.path), target);
      restored.push(entry);
      done.add(entry.path);
    } catch (error) {
      failed.push({ ...entry, reason: error.message });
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

// The earlier version is written beside the file and then moved over it, so the file as it is now
// stays until its replacement is complete: a missing saved copy or a failed write loses nothing.
function writeSavedFile(source, target) {
  const saved = lstatOrNull(source);
  if (!saved) {
    throw new Error(MISSING_SAVED_VERSION);
  }
  if (lstatOrNull(target)?.isDirectory()) {
    throw new Error("a folder is in its place now");
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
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

function pathExists(target) {
  return lstatOrNull(target) !== null;
}

function writeManifest(manifestFile, manifest) {
  writeFileAtomic(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
}
