// Undoing a rescue job's file changes. When a run that could write ends, the plugin keeps the
// earlier version of each file the run changed (from the snapshot it took before the run) along
// with a manifest of what each file was before and after. Undo puts back the files that are still
// as the run left them and leaves alone the ones changed since, so later edits are never lost.

import fs from "node:fs";
import path from "node:path";

import { exportSnapshotFiles, readSnapshotFiles, snapshotFileStates, snapshotWorkingTree } from "./git.mjs";
import { writeFileAtomic } from "./state.mjs";

const MANIFEST_NAME = "manifest.json";
const SAVED_FILES_DIR = "files";
const SUBMODULE_MODE = "160000";

/**
 * Records what a run changed so `/codex:undo` can put it back: the earlier version of each file it
 * changed, saved under `undoDir`, and the manifest. Returns the manifest's path, or null when the
 * run changed nothing or git could not compare the snapshots.
 */
export function recordUndoSnapshot(before, after, undoDir) {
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
    restored: false
  }));
  const manifestFile = path.join(undoDir, MANIFEST_NAME);
  fs.mkdirSync(undoDir, { recursive: true });
  writeManifest(manifestFile, { version: 1, root: before.root, files });
  return manifestFile;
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
 */
export function planUndo(manifest) {
  const pending = pendingUndoFiles(manifest);
  const plan = { restore: [], unchanged: [], changedSince: [], notRestorable: [] };
  if (pending.length === 0) {
    return plan;
  }
  if (!fs.existsSync(manifest.root)) {
    throw new Error(`The repository the job ran in is gone: ${manifest.root}.`);
  }
  const current = snapshotWorkingTree(manifest.root);
  const currentFiles = current ? readSnapshotFiles(current, pending.map((entry) => entry.path)) : null;
  if (!currentFiles) {
    throw new Error(`Git could not read the working tree of ${manifest.root}.`);
  }
  for (const entry of pending) {
    const now = currentFiles.get(entry.path) ?? null;
    if (sameState(now, entry.before)) {
      plan.unchanged.push(entry);
    } else if (entry.before?.mode === SUBMODULE_MODE || entry.after?.mode === SUBMODULE_MODE) {
      plan.notRestorable.push({ ...entry, reason: "a submodule, which undo does not change" });
    } else if (!entry.saved) {
      plan.notRestorable.push({ ...entry, reason: "the plugin could not save its earlier version" });
    } else if (sameState(now, entry.after)) {
      plan.restore.push(entry);
    } else {
      plan.changedSince.push(entry);
    }
  }
  return plan;
}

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

function writeSavedFile(source, target) {
  const existing = lstatOrNull(target);
  if (existing?.isDirectory()) {
    throw new Error("a folder is in its place now");
  }
  if (existing) {
    fs.rmSync(target, { force: true });
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const saved = fs.lstatSync(source);
  if (saved.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), target);
    return;
  }
  fs.copyFileSync(source, target);
  fs.chmodSync(target, saved.mode & 0o777);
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
