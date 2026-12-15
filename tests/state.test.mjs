import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { spawn, spawnSync } from "node:child_process";

import { makeTempDir } from "./helpers.mjs";
import { readPidNamespace } from "../plugins/codex/scripts/lib/process.mjs";
import {
  inspectLock,
  listRuntimeJobs,
  listWorkspaceStates,
  loadState,
  removeWorkspaceState,
  resolveJobDiffFile,
  resolveJobFile,
  resolveJobLogFile,
  resolveJobUndoDir,
  resolveStateDir,
  resolveStateFile,
  saveState,
  tryAcquireLock,
  updateState,
  upsertJob,
  withStateLock,
  writeFileAtomic,
  writeJobFile
} from "../plugins/codex/scripts/lib/state.mjs";

const stateModule = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;

test("resolveStateDir uses a temp-backed per-workspace directory", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);

  assert.equal(stateDir.startsWith(os.tmpdir()), true);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  assert.match(stateDir, new RegExp(`^${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("resolveStateDir uses CLAUDE_PLUGIN_DATA when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
    assert.match(
      stateDir,
      new RegExp(`^${path.join(pluginDataDir, "state").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
    );
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  const workspace = makeTempDir();
  const stateFile = resolveStateFile(workspace);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });

  const jobs = Array.from({ length: 51 }, (_, index) => {
    const jobId = `job-${index}`;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
    const logFile = resolveJobLogFile(workspace, jobId);
    const jobFile = resolveJobFile(workspace, jobId);
    fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
    fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }, null, 2), "utf8");
    return {
      id: jobId,
      status: "completed",
      logFile,
      updatedAt,
      createdAt: updatedAt
    };
  });

  fs.writeFileSync(
    stateFile,
    `${JSON.stringify(
      {
        version: 1,
        config: { stopReviewGate: false },
        jobs
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  saveState(workspace, {
    version: 1,
    config: { stopReviewGate: false },
    jobs
  });

  const prunedJobFile = resolveJobFile(workspace, "job-0");
  const prunedLogFile = resolveJobLogFile(workspace, "job-0");
  const retainedJobFile = resolveJobFile(workspace, "job-50");
  const retainedLogFile = resolveJobLogFile(workspace, "job-50");
  const jobsDir = path.dirname(prunedJobFile);

  assert.equal(fs.existsSync(retainedJobFile), true);
  assert.equal(fs.existsSync(retainedLogFile), true);

  const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(savedState.jobs.length, 50);
  assert.deepEqual(
    savedState.jobs.map((job) => job.id),
    Array.from({ length: 50 }, (_, index) => `job-${50 - index}`)
  );
  assert.deepEqual(
    fs.readdirSync(jobsDir).sort(),
    Array.from({ length: 50 }, (_, index) => `job-${index + 1}`)
      .flatMap((jobId) => [`${jobId}.json`, `${jobId}.log`])
      .sort()
  );
});

function recordArtifacts(workspace, id) {
  const logFile = resolveJobLogFile(workspace, id);
  const diffFile = resolveJobDiffFile(workspace, id);
  const undoDir = resolveJobUndoDir(workspace, id);
  const backup = path.join(undoDir, "original.txt");
  const record = { id, status: "completed", logFile, updatedAt: "2026-01-01T00:00:00Z" };
  const jobFile = writeJobFile(workspace, id, record);
  fs.mkdirSync(undoDir, { recursive: true });
  for (const file of [logFile, diffFile, backup]) {
    fs.writeFileSync(file, id);
  }
  return { record, files: [jobFile, logFile, diffFile, backup] };
}

test("a failed state replacement preserves every file of a job selected for pruning or clear", (t) => {
  const workspace = makeTempDir();
  const { record, files } = recordArtifacts(workspace, "oldest");
  const jobs = [record, ...Array.from({ length: 49 }, (_, i) => ({ id: `finished-${i}`, status: "completed", updatedAt: "2026-02-01" }))];
  saveState(workspace, { jobs });
  files.push(resolveStateFile(workspace));
  const contents = () => files.map((file) => fs.readFileSync(file, "utf8"));
  const before = contents();
  const rename = fs.renameSync;
  let refused = 0;
  t.mock.method(fs, "renameSync", (source, destination) => {
    if (destination === files.at(-1)) {
      refused++;
      throw Object.assign(new Error("held state file"), { code: "EBUSY" });
    }
    return rename(source, destination);
  });
  assert.throws(() => upsertJob(workspace, { id: "new", status: "completed" }), /held state file/);
  assert.equal(refused, 6);
  assert.deepEqual(contents(), before);
  assert.throws(() => saveState(workspace, { jobs: [] }), /held state file/);
  assert.deepEqual(contents(), before);
});

test("a crash during cleanup leaves a usable index and cleanup retries skip jobs that came back", () => {
  const workspace = makeTempDir();
  const dropped = recordArtifacts(workspace, "dropped");
  const returning = recordArtifacts(workspace, "returning");
  const live = recordArtifacts(workspace, "live");
  saveState(workspace, { jobs: [dropped.record, returning.record, live.record] });
  const stopped = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    const { updateState } = await import(${JSON.stringify(stateModule)});
    const [workspace, log] = process.argv.slice(1);
    const remove = fs.rmSync;
    fs.rmSync = (file, ...args) => {
      if (file === log) process.exit(93);
      remove(file, ...args);
    };
    updateState(workspace, state => { state.jobs = state.jobs.filter(job => job.id === "live"); });
  `, workspace, dropped.record.logFile], { encoding: "utf8", windowsHide: true });
  assert.equal(stopped.status, 93, stopped.stderr);
  assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["live"]);
  assert.ok(live.files.every((file) => fs.existsSync(file)));
  assert.equal(fs.existsSync(dropped.files[0]), false);
  assert.equal(fs.existsSync(dropped.files[1]), true);

  upsertJob(workspace, returning.record);
  assert.ok([...live.files, ...returning.files].every((file) => fs.existsSync(file)));
  assert.ok(dropped.files.every((file) => !fs.existsSync(file)));
  assert.equal(loadState(workspace).pendingJobCleanup, undefined);
});

test("cleanup can be deferred past a hook's deadline and retried after an I/O error", (t) => {
  const workspace = makeTempDir();
  const dropped = recordArtifacts(workspace, "old");
  const live = recordArtifacts(workspace, "live");
  saveState(workspace, { jobs: [dropped.record, live.record] });
  updateState(workspace, (state) => { state.jobs = [live.record]; }, { retryUntil: 0 });
  assert.ok(dropped.files.every((file) => fs.existsSync(file)));
  const remove = fs.rmSync;
  const refusal = t.mock.method(fs, "rmSync", (file, ...options) => {
    if (file === dropped.record.logFile) {
      throw Object.assign(new Error("log file held"), { code: "EBUSY" });
    }
    return remove(file, ...options);
  });
  upsertJob(workspace, { id: "added", status: "running" });
  assert.deepEqual(loadState(workspace).pendingJobCleanup, ["old"]);
  assert.equal(fs.existsSync(dropped.record.logFile), true);
  refusal.mock.restore();
  upsertJob(workspace, { id: "added", status: "completed" });
  assert.ok(dropped.files.every((file) => !fs.existsSync(file)));
  assert.ok(live.files.every((file) => fs.existsSync(file)));
});

test("commands kept by a session outlive both a history clear and the fifty-job cap", () => {
  for (const clear of [true, false]) {
    const workspace = makeTempDir();
    const owner = { id: "task-kept", status: "completed", sessionId: "a", keptProcessThreads: ["parent", "child"] };
    const { record, files } = recordArtifacts(workspace, owner.id);
    upsertJob(workspace, { ...record, ...owner, title: "finished task" });
    assert.equal(removeWorkspaceState(workspace), false);
    updateState(workspace, (state) => {
      if (clear) {
        state.jobs = [];
      } else {
        state.jobs.push(...Array.from({ length: 50 }, (_, i) => ({ id: `new-${i}`, status: "completed", updatedAt: "9999" })));
      }
    });
    assert.equal(loadState(workspace).jobs.length, clear ? 0 : 50);
    assert.ok(files.every((file) => !fs.existsSync(file)));
    saveState(workspace, { jobs: [] });
    assert.deepEqual(listRuntimeJobs(workspace), [owner]);
    assert.equal(removeWorkspaceState(workspace), false);
    updateState(workspace, (state) => { state.keptProcessOwners = []; });
    assert.deepEqual(listRuntimeJobs(workspace), []);
    assert.equal(removeWorkspaceState(workspace), true);
    assert.equal(fs.existsSync(resolveStateDir(workspace)), false);
  }
});

test("a worker's final job file contributes kept threads without changing the active index", () => {
  const workspace = makeTempDir();
  const id = "task-active";
  upsertJob(workspace, { id, status: "running", sessionId: "a", pid: 1234, keptProcessThreads: ["parent"] });
  writeJobFile(workspace, id, { id, status: "completed", keptProcessThreads: ["parent", "child"] });
  const state = loadState(workspace);
  const [owner] = listRuntimeJobs(workspace, state);
  assert.deepEqual(owner.keptProcessThreads, ["parent", "child"]);
  assert.equal(owner.status, "running");
  assert.equal(owner.sessionId, "a");
  assert.deepEqual(state.jobs[0].keptProcessThreads, ["parent"]);
  const file = resolveJobFile(workspace, id);
  fs.writeFileSync(file, "{");
  assert.throws(() => listRuntimeJobs(workspace, state, { endingSessionId: "b" }), SyntaxError);
  assert.deepEqual(listRuntimeJobs(workspace, state, { endingSessionId: "a" }), state.jobs);
});

test("concurrent processes updating the same state keep every job", async () => {
  const workspace = makeTempDir();
  const workers = 4;
  const jobsPerWorker = 10;
  const script = `
    const { upsertJob } = await import(${JSON.stringify(stateModule)});
    const [workspace, worker, count] = process.argv.slice(1);
    for (let index = 0; index < Number(count); index += 1) {
      upsertJob(workspace, { id: \`job-\${worker}-\${index}\`, status: "completed" });
    }
  `;

  await Promise.all(
    Array.from({ length: workers }, (_, worker) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, workspace, String(worker), String(jobsPerWorker)], {
          stdio: ["ignore", "ignore", "pipe"]
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(stderr || `exit ${code}`))));
      })
    )
  );

  const ids = loadState(workspace).jobs.map((job) => job.id).sort();
  assert.equal(ids.length, workers * jobsPerWorker);
  assert.equal(fs.existsSync(path.join(resolveStateDir(workspace), "state.lock")), false);
});

test("a lock left behind by a dead process does not block state updates", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, "state.lock");
  const finished = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  fs.writeFileSync(lockPath, finished.stdout, "utf8");

  const startedAt = Date.now();
  upsertJob(workspace, { id: "job-after-stale-lock", status: "completed" });

  assert.ok(Date.now() - startedAt < 4000, "a stale lock should be broken instead of waited out");
  assert.deepEqual(
    loadState(workspace).jobs.map((job) => job.id),
    ["job-after-stale-lock"]
  );
  assert.equal(fs.existsSync(lockPath), false);
});

test("a lock is not taken from a holder in another process namespace because its number is free here", () => {
  const lockPath = path.join(makeTempDir(), "state.lock");
  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  const seenFrom = (pidNamespace) => ({ platform: "linux", readLink: () => pidNamespace });

  // Nobody has the number here. Written by a process of this namespace, the lock is a dead owner's.
  fs.writeFileSync(lockPath, `${gone}:k3j9x2ab:pid:[4026531836]`, "utf8");
  assert.equal(inspectLock(lockPath, seenFrom("pid:[4026531836]")).stale, true);
  // Written in another namespace, the number says nothing: its owner may be at work there (a
  // session's end on the host, say, seen from a command that Claude Code runs in a namespace of
  // its own). Taken for stale, the lock was removed under a process that was still writing.
  const held = inspectLock(lockPath, seenFrom("pid:[4026532281]"));
  assert.equal(held.stale, false);
  // A slow or suspended writer in another namespace can still resume.
  const longAgo = new Date(Date.now() - 120000);
  fs.utimesSync(lockPath, longAgo, longAgo);
  assert.equal(inspectLock(lockPath, seenFrom("pid:[4026532281]")).stale, false);

  // A lock without a namespace (an earlier version's, or a system that has none) is as before.
  fs.writeFileSync(lockPath, `${gone}:k3j9x2ab`, "utf8");
  assert.equal(inspectLock(lockPath, seenFrom("pid:[4026532281]")).stale, true);
  fs.writeFileSync(lockPath, gone, "utf8");
  assert.equal(inspectLock(lockPath, seenFrom("pid:[4026532281]")).stale, true);
});

test("the state lock names its holder's process namespace where the system has one", () => {
  const workspace = makeTempDir();
  const lockPath = path.join(resolveStateDir(workspace), "state.lock");
  const written = withStateLock(workspace, () => fs.readFileSync(lockPath, "utf8"));
  assert.match(written, new RegExp(`^${process.pid}:[a-z0-9]+`));
  assert.equal(written.split(":").slice(2).join(":"), readPidNamespace() ?? "");
  assert.equal(fs.existsSync(lockPath), false);
});

test("a contender cannot write through an unreadable or old live lock, and nested updates share it", () => {
  const workspace = makeTempDir();
  const lockPath = path.join(resolveStateDir(workspace), "state.lock");
  withStateLock(workspace, () => {
    const token = fs.readFileSync(lockPath, "utf8");
    upsertJob(workspace, { id: "first", status: "completed" });
    assert.equal(tryAcquireLock(lockPath), null);
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(lockPath, old, old);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      const { updateState, resolveStateFile } = await import(${JSON.stringify(stateModule)});
      const [workspace, lockPath] = process.argv.slice(1);
      resolveStateFile(workspace);
      const read = fs.readFileSync;
      for (const busy of [false, true]) {
        let called = false;
        fs.readFileSync = (file, ...args) => {
          if (busy && file === lockPath) throw Object.assign(new Error("busy"), { code: "EBUSY" });
          return read(file, ...args);
        };
        const started = Date.now();
        let clock = started;
        Date.now = () => (clock += 2000);
        assert.throws(() => updateState(workspace, state => {
          called = true;
          state.jobs.push({ id: "lost" });
        }), { code: "ELOCKED" });
        if (busy) assert.ok(clock < started + 30000);
        assert.equal(called, false);
      }
    `, workspace, lockPath], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(fs.readFileSync(lockPath, "utf8"), token);
    assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["first"]);
  });
  assert.equal(fs.existsSync(lockPath), false);
});

test("a failed lock create never runs the callback, and a displaced owner cannot publish", (t) => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "saved", status: "completed" });
  const lockPath = path.join(resolveStateDir(workspace), "state.lock");
  const link = fs.linkSync;
  const refusal = t.mock.method(fs, "linkSync", (candidate, file) => {
    if (file === lockPath) {
      throw Object.assign(new Error("unavailable"), { code: "EIO" });
    }
    return link(candidate, file);
  });
  let called = false;
  assert.throws(() => withStateLock(workspace, () => { called = true; }), { code: "ELOCKED" });
  assert.equal(called, false);
  refusal.mock.restore();
  assert.throws(() => updateState(workspace, (state) => {
    state.jobs = [];
    fs.writeFileSync(lockPath, "other:owner");
  }), { code: "ELOCKED" });
  assert.equal(fs.readFileSync(lockPath, "utf8"), "other:owner");
  assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["saved"]);
});

test("a process exiting while preparing the lock token leaves the lock available", () => {
  const lockPath = path.join(makeTempDir(), "state.lock");
  const module = new URL("../plugins/codex/scripts/lib/state.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { tryAcquireLock } from ${JSON.stringify(module)};
    fs.writeFileSync = () => process.exit(54);
    tryAcquireLock(process.argv[1]);
  `, lockPath], { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 54, child.stderr);
  const release = tryAcquireLock(lockPath);
  assert.equal(typeof release, "function");
  release();
  assert.equal(fs.existsSync(lockPath), false);
});

test("state and job files are replaced atomically without leftover temp files", () => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "job-a", status: "running" });
  writeJobFile(workspace, "job-a", { id: "job-a", status: "running" });
  upsertJob(workspace, { id: "job-a", status: "completed" });
  writeJobFile(workspace, "job-a", { id: "job-a", status: "completed" });

  const stateDir = resolveStateDir(workspace);
  const leftovers = [...fs.readdirSync(stateDir), ...fs.readdirSync(path.join(stateDir, "jobs"))].filter((name) =>
    name.endsWith(".tmp")
  );
  assert.deepEqual(leftovers, []);
  assert.equal(loadState(workspace).jobs[0].status, "completed");
  assert.equal(JSON.parse(fs.readFileSync(resolveJobFile(workspace, "job-a"), "utf8")).status, "completed");
});

test("state files record their workspace so every workspace can be listed", () => {
  const workspace = makeTempDir();
  const legacyWorkspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;

  try {
    saveState(workspace, { jobs: [] });
    assert.equal(JSON.parse(fs.readFileSync(resolveStateFile(workspace), "utf8")).workspaceRoot, workspace);

    // An older state file without the field is identified through its jobs.
    fs.mkdirSync(resolveStateDir(legacyWorkspace), { recursive: true });
    fs.writeFileSync(
      resolveStateFile(legacyWorkspace),
      JSON.stringify({ version: 1, config: {}, jobs: [{ id: "task-1", workspaceRoot: legacyWorkspace }] })
    );
    // A directory without a readable state file is skipped.
    fs.mkdirSync(path.join(pluginDataDir, "state", "stray-dir"), { recursive: true });

    const listed = listWorkspaceStates();
    assert.deepEqual(
      listed.map((entry) => entry.workspaceRoot).sort(),
      [workspace, legacyWorkspace].sort()
    );
    assert.ok(listed.every((entry) => entry.exists));
    assert.equal(listed.find((entry) => entry.workspaceRoot === workspace).stateDir, resolveStateDir(workspace));
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("a write waits for a lock a live process still holds instead of going ahead without it", async () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, "state.lock");
  const stateFile = resolveStateFile(workspace);
  const sawFile = path.join(workspace, "state-at-release.txt");
  // A holder that keeps the lock longer than the five seconds a writer used to wait, then notes
  // whether anything was written under its lock, and lets go.
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs");
       const [lockPath, stateFile, sawFile] = process.argv.slice(1);
       fs.writeFileSync(lockPath, String(process.pid));
       process.stdout.write("held\\n");
       setTimeout(() => {
         fs.writeFileSync(sawFile, fs.existsSync(stateFile) ? "written" : "untouched");
         fs.rmSync(lockPath, { force: true });
       }, 6500);`,
      lockPath,
      stateFile,
      sawFile
    ],
    { stdio: ["ignore", "pipe", "inherit"] }
  );
  await new Promise((resolve) => holder.stdout.once("data", resolve));

  upsertJob(workspace, { id: "job-behind-live-lock", status: "completed" });
  await new Promise((resolve) => holder.once("exit", resolve));

  assert.equal(fs.readFileSync(sawFile, "utf8"), "untouched");
  assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["job-behind-live-lock"]);
});

test("releasing the state lock leaves a lock another process took over in the meantime", () => {
  const workspace = makeTempDir();
  const lockPath = path.join(resolveStateDir(workspace), "state.lock");
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  try {
    withStateLock(workspace, () => {
      // What a process that judged this lock stale would do: remove it and take its own.
      fs.writeFileSync(lockPath, `${other.pid}:taken-over`, "utf8");
    });
    assert.equal(fs.readFileSync(lockPath, "utf8"), `${other.pid}:taken-over`);
  } finally {
    other.kill();
    fs.rmSync(lockPath, { force: true });
  }
});

test("a state file that cannot be read stops the update instead of deleting every job", () => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "job-kept", status: "completed", logFile: null });
  writeJobFile(workspace, "job-kept", { id: "job-kept", status: "completed", result: "answer" });
  const stateFile = resolveStateFile(workspace);
  const before = fs.readFileSync(stateFile, "utf8");

  // What Windows does while a virus scanner or a rename holds the file.
  const originalRead = fs.readFileSync;
  fs.readFileSync = (target, ...rest) => {
    if (target === stateFile) {
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    }
    return originalRead(target, ...rest);
  };
  try {
    assert.throws(() => upsertJob(workspace, { id: "job-new", status: "running" }), /state file/i);
    assert.throws(() => loadState(workspace), /state file/i);
  } finally {
    fs.readFileSync = originalRead;
  }

  assert.equal(fs.readFileSync(stateFile, "utf8"), before);
  assert.equal(fs.existsSync(resolveJobFile(workspace, "job-kept")), true);
});

test("a state file that is briefly unreadable while it is being saved costs no job its files", () => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "job-old", status: "completed", logFile: null });
  writeJobFile(workspace, "job-old", { id: "job-old", status: "completed", result: "answer" });
  const stateFile = resolveStateFile(workspace);

  // The read that loads the state for the update fails through all its retries; the reads after
  // it work again. Taking the failed read for "no jobs yet" deleted job-old's files on the save.
  const originalRead = fs.readFileSync;
  let failures = 0;
  fs.readFileSync = (target, ...rest) => {
    if (target === stateFile && failures < 6) {
      failures += 1;
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    }
    return originalRead(target, ...rest);
  };
  try {
    upsertJob(workspace, { id: "job-new", status: "running" });
  } catch {
    // Refusing the update is fine; losing job-old is not.
  } finally {
    fs.readFileSync = originalRead;
  }

  assert.equal(fs.existsSync(resolveJobFile(workspace, "job-old")), true);
  assert.equal(loadState(workspace).jobs.some((job) => job.id === "job-old"), true);
});

test("a state file that is not valid JSON is set aside, and the jobs' files stay", () => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "job-old", status: "completed", logFile: null });
  writeJobFile(workspace, "job-old", { id: "job-old", status: "completed", result: "answer" });
  const stateFile = resolveStateFile(workspace);
  fs.writeFileSync(stateFile, "{ not json", "utf8");

  assert.deepEqual(loadState(workspace).jobs, []);
  upsertJob(workspace, { id: "job-new", status: "running" });

  assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["job-new"]);
  assert.equal(fs.existsSync(resolveJobFile(workspace, "job-old")), true);
  const setAside = fs.readdirSync(path.dirname(stateFile)).filter((name) => name.startsWith("state.json.corrupt"));
  assert.equal(setAside.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(stateFile), setAside[0]), "utf8"), "{ not json");
});

test("a rename that is refused is tried again only for as long as the caller allows", (t) => {
  const workspace = makeTempDir();
  const file = path.join(workspace, "record.json");
  // A clock of the test's own, which every refused rename moves on by 20 ms: what the pauses
  // between the tries really take on this machine then makes no difference to the count.
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  let renames = 0;
  t.mock.method(fs, "renameSync", () => {
    renames += 1;
    clock += 20;
    throw Object.assign(new Error("the file is held"), { code: "EPERM" });
  });
  const triesUntil = (retryUntil, write = (options) => writeFileAtomic(file, "{}", options)) => {
    renames = 0;
    assert.throws(() => write(retryUntil === undefined ? undefined : { retryUntil }), /the file is held/);
    return renames;
  };

  // A session's end gives all its records together the wait of one: its hook has a second and
  // a half for everything. A record that comes when that time is used up is tried once.
  assert.equal(triesUntil(clock), 1);
  assert.equal(triesUntil(0), 1);
  // With time left, another try follows as long as the pause before it still ends in time. The
  // pauses are 15, 30, 45, 60 and 75 ms, and here the tries come 20, 40 and 60 ms after the
  // start: the first pause would end 35 ms in, and the third 105 ms in.
  assert.equal(triesUntil(clock + 34), 1);
  assert.equal(triesUntil(clock + 35), 2);
  assert.equal(triesUntil(clock + 100), 3);
  // Without a limit of the caller's, and with a generous one, it is five tries after the first.
  assert.equal(triesUntil(undefined), 6);
  assert.equal(triesUntil(clock + 60_000), 6);
  // A job's record takes the same limit.
  assert.equal(
    triesUntil(clock, (options) => writeJobFile(workspace, "job-held", { id: "job-held" }, options)),
    1
  );

  // However often it was tried, the temp file of a write that failed does not stay.
  assert.deepEqual(fs.readdirSync(workspace), []);
  assert.deepEqual(fs.readdirSync(path.dirname(resolveJobFile(workspace, "job-held"))), []);
});
