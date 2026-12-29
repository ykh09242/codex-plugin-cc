import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, SESSION_HOOK, deadPid, initTaskRepo, readFakeState, startStandInWorker, waitFor, writeStateWithJobs } from "./runtime-helpers.mjs";
import { createBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import {
  clearFinishedJobs,
  readStoredJob,
  reconcileStaleJobs,
  resolveTaskSourceJob
} from "../plugins/codex/scripts/lib/job-control.mjs";
import { loadState, resolveJobFile, resolveStateDir, resolveStateRoot, tryAcquireLock, upsertJob } from "../plugins/codex/scripts/lib/state.mjs";
import { createJobProgressUpdater, runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

const task = (id, status, fields = {}) => ({ id, status, sessionId: "session-a", jobClass: "task", ...fields });
const asImport = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

function endSession(cwd, id, env = process.env, preload = []) {
  return run("node", [...preload, SESSION_HOOK, "SessionEnd"], {
    cwd,
    env,
    input: JSON.stringify({ cwd, session_id: id, hook_event_name: "SessionEnd" })
  });
}

function fileHashes(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const file = path.join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? fileHashes(file) : createHash("sha256").update(fs.readFileSync(file)).digest("hex")];
  }));
}

test("undo --dry-run with a named or automatic target never prunes a stale job's neighbours", () => {
  const repo = initTaskRepo();
  const stateDir = resolveStateDir(repo);
  const file = (id, ext) => path.join(stateDir, "jobs", `${id}.${ext}`);
  const finished = Array.from({ length: 50 }, (_, i) => task(`task-${i + 1}`, "completed", {
    updatedAt: new Date(1_000_000 + i).toISOString(),
    logFile: file(`task-${i + 1}`, "log")
  }));
  const stale = task("task-stale", "running", { updatedAt: new Date(0).toISOString(), pid: deadPid(), logFile: file("task-stale", "log") });
  const undoFile = path.join(file("task-50", "undo"), "manifest.json");
  const jobs = [stale, ...finished];
  writeStateWithJobs(repo, jobs, Object.fromEntries(jobs.map((job) => [job.id, job.id === "task-50" ? { ...job, result: { undoFile } } : job])));
  for (const job of [stale, finished[0], finished[49]]) {
    fs.writeFileSync(job.logFile, "log");
    fs.writeFileSync(file(job.id, "diff"), "patch");
    fs.mkdirSync(file(job.id, "undo"));
    fs.writeFileSync(path.join(file(job.id, "undo"), "backup"), "keep");
  }
  fs.writeFileSync(undoFile, JSON.stringify({ root: repo, files: [{ path: "new.txt", before: null, saved: true }] }));
  const before = fileHashes(stateDir);
  for (const args of [["task-50"], []]) {
    const preview = run("node", [SCRIPT, "undo", ...args, "--dry-run", "--json"], { cwd: repo });
    assert.equal(preview.status, 0, preview.stderr);
    const report = JSON.parse(preview.stdout);
    assert.equal(report.dryRun, true);
    assert.equal(report.jobId, "task-50");
    assert.deepEqual(fileHashes(stateDir), before);
  }
});

test("undo --dry-run does not create a missing jobs directory", () => {
  const repo = makeTempDir();
  const stateDir = resolveStateDir(repo);
  const job = task("task-missing", "completed");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ jobs: [job] }));
  const preview = run("node", [SCRIPT, "undo", job.id, "--dry-run", "--json"], { cwd: repo });
  assert.notEqual(preview.status, 0);
  assert.match(preview.stderr, /changed no files/);
  assert.deepEqual(fs.readdirSync(stateDir), ["state.json"]);
});

function incompleteIndex(repo, fields = {}) {
  const job = task("task-done", "queued", { pid: null, ...fields });
  const stored = { ...job, status: "completed", result: { rawOutput: "The answer.", undoFile: "manifest.json" } };
  writeStateWithJobs(repo, [job], { [job.id]: stored });
  return stored;
}

test("an unavailable log cannot prevent cancellation or hide a recovered job", () => {
  const repo = makeTempDir();
  const logFile = path.join(repo, "missing", "job.log");
  const queued = task("task-waiting", "queued", { pid: null, logFile });
  const lost = task("task-lost", "running", { pid: deadPid(), logFile });
  writeStateWithJobs(repo, [queued, lost], { [queued.id]: queued, [lost.id]: lost });
  const status = run("node", [SCRIPT, "status", lost.id, "--json"], { cwd: repo });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).job.status, "failed");
  const cancel = run("node", [SCRIPT, "cancel", queued.id, "--json"], { cwd: repo });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).cancelled, true);
  assert.equal(readStoredJob(repo, queued.id).status, "cancelled");
});

const failActionLog = asImport(`
  import fs from "node:fs";
  const append = fs.appendFileSync;
  fs.appendFileSync = (file, ...rest) => {
    if (String(file).endsWith(".log")) throw new Error("cannot append");
    return append(file, ...rest);
  };
`);

test("a log failure cannot turn an accepted queue change into a retry", () => {
  const repo = initTaskRepo();
  const bin = makeTempDir();
  const requests = path.join(bin, "requests");
  const job = task("task-steered", "running", {
    threadId: "owner", turnId: "active", runtimeEndpoint: "fixture", logFile: path.join(bin, "test.log")
  });
  writeStateWithJobs(repo, [job], { [job.id]: job });
  const preload = asImport(`
    import fs from "node:fs";
    import { CodexAppServerClient } from "${new URL("../plugins/codex/scripts/lib/app-server.mjs", import.meta.url)}";
    CodexAppServerClient.connect = async () => ({
      async close() {},
      async request(method) {
        fs.appendFileSync(${JSON.stringify(requests)}, method + "\\n");
        return { queuedSubmission: { id: "q1" } };
      }
    });
  `);
  const result = run("node", ["--import", failActionLog, "--import", preload, SCRIPT, "steer", job.id, "--queue", "--json", "do once"], { cwd: repo });
  assert.equal(fs.readFileSync(requests, "utf8"), "thread/queue/add\n");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).queued, true);
  assert.match(result.stderr, /cannot append/);
});

test("a log failure after undo still reports the restored job and notifies its thread", () => {
  const repo = initTaskRepo();
  run("git", ["config", "core.autocrlf", "false"], { cwd: repo });
  const bin = makeTempDir();
  installFakeCodex(bin, "mixed-edits");
  const env = buildEnv(bin);
  const task = run("node", [SCRIPT, "task", "--write", "--json", "format once"], { cwd: repo, env });
  assert.equal(task.status, 0, task.stderr);
  const result = run("node", ["--import", failActionLog, SCRIPT, "undo", "--json"], { cwd: repo, env });
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "hello\n");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.jobId, JSON.parse(task.stdout).jobId);
  assert.equal(report.threadNoted, true);
  assert.match(result.stderr, /cannot append/);
});

test("an unreadable progress tail cannot hide the job's final state", () => {
  const repo = makeTempDir();
  const logFile = path.join(repo, "job.log");
  fs.writeFileSync(logFile, "final line\n");
  const job = task("task-stopped", "failed", { logFile });
  writeStateWithJobs(repo, [job], { [job.id]: job });
  const preload = asImport(`
    import fs from "node:fs";
    const open = fs.openSync;
    const read = fs.readSync;
    let bad;
    fs.openSync = (file, ...args) => {
      const fd = open(file, ...args);
      if (file === ${JSON.stringify(logFile)}) bad = fd;
      return fd;
    };
    fs.readSync = (fd, ...args) => {
      if (bad === fd) throw new Error("log read error");
      return read(fd, ...args);
    };
  `);
  const result = run("node", ["--import", preload, SCRIPT, "status", job.id, "--json"], { cwd: repo });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).job.status, "failed");
});

test("a launcher lost before registering the worker leaves a recoverable job, never a second launch", () => {
  const repo = initTaskRepo();
  const bin = makeTempDir();
  installFakeCodex(bin);
  const env = buildEnv(bin);
  const abort = asImport(`
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const spawn = child.spawn;
    child.spawn = (command, args, options) => {
      if (args?.[1] === "task-worker") process.exit(73);
      return spawn(command, args, options);
    };
    syncBuiltinESMExports();
  `);
  const launch = run("node", ["--import", abort, SCRIPT, "task", "--background", "--write", "edit files"], { cwd: repo, env });
  assert.equal(launch.status, 73, launch.stderr);
  const [job] = loadState(repo).jobs;
  assert.equal(job.status, "queued");
  assert.equal(job.pid, null);
  assert.equal(reconcileStaleJobs(repo, { isAlive: () => true })[0].status, "queued");
  const status = run("node", [SCRIPT, "status", job.id, "--json"], { cwd: repo, env });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).job.status, "failed");
  assert.match(readStoredJob(repo, job.id).errorMessage, /launcher/i);
  const late = run("node", [SCRIPT, "task-worker", "--job-id", job.id], { cwd: repo, env });
  assert.notEqual(late.status, 0);
  assert.equal(fs.existsSync(path.join(bin, "fake-codex-state.json")), false);
});

test("a queued child PID stays in its launcher's namespace before the first worker update", () => {
  const repo = makeTempDir();
  const queued = task("task-elsewhere", "queued", { pid: 7654321, launcher: { pid: 123, pidNamespace: "other" } });
  writeStateWithJobs(repo, [queued], { [queued.id]: queued });
  let checkedLocally = false;
  const [job] = reconcileStaleJobs(repo, {
    isElsewhere: (worker) => worker?.pidNamespace === "other",
    isAlive: () => { checkedLocally = true; return false; }
  });
  assert.equal(checkedLocally, false);
  assert.equal(job.status, "queued");
  assert.equal(job.worker.pidNamespace, "other");
});

test("a launcher lost as the queued request file is published leaves a discoverable failed job", () => {
  const repo = initTaskRepo();
  const bin = makeTempDir();
  installFakeCodex(bin);
  const env = buildEnv(bin);
  const abort = asImport(`
    import fs from "node:fs";
    import path from "node:path";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (path.basename(to).startsWith("task-") && to.endsWith(".json")) process.exit(73);
    };
  `);
  const args = [SCRIPT, "task", "--background", "--request-id", "cut-off", "--write", "--json", "edit files"];
  const launch = run("node", ["--import", abort, ...args], { cwd: repo, env });
  assert.equal(launch.status, 73, launch.stderr);
  const retry = run("node", args, { cwd: repo, env });
  assert.equal(retry.status, 1, retry.stderr);
  const { jobId, duplicate } = JSON.parse(retry.stdout);
  assert.equal(duplicate, true);
  const result = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).job.status, "failed");
  assert.equal(readStoredJob(repo, jobId).status, "failed");
  assert.equal(fs.existsSync(path.join(bin, "fake-codex-state.json")), false);
});

test("cancel follows the worker that claimed a queued job after the initial lookup", async () => {
  const repo = initTaskRepo();
  const queued = task("task-claimed", "queued", { pid: null });
  writeStateWithJobs(repo, [queued], { [queued.id]: queued });
  const { child, pid, worker } = await startStandInWorker(queued.id);
  try {
    // Let the child claim the job immediately after cancel selects a queued entry.
    const running = { ...queued, status: "running", pid, worker, startedAt: new Date().toISOString() };
    const preload = asImport(`
      import fs from "node:fs";
      const read = fs.readFileSync;
      fs.readFileSync = (file, ...args) => {
        const text = read(file, ...args);
        if (file === ${JSON.stringify(path.join(resolveStateDir(repo), "state.json"))}) {
          fs.readFileSync = read;
          const state = JSON.parse(text);
          state.jobs[0] = ${JSON.stringify(running)};
          fs.writeFileSync(${JSON.stringify(resolveJobFile(repo, queued.id))}, JSON.stringify(state.jobs[0]));
          fs.writeFileSync(file, JSON.stringify(state));
        }
        return text;
      };
    `);
    const cancel = run("node", ["--import", preload, SCRIPT, "cancel", queued.id, "--json"], { cwd: repo });
    assert.equal(cancel.status, 0, cancel.stderr);
    assert.equal(JSON.parse(cancel.stdout).cancelled, true);
    assert.equal(loadState(repo).jobs[0].status, "cancelled");
    // The parent must return to the event loop to reap its child on Unix.
    await waitFor(() => child.exitCode !== null || child.signalCode !== null);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a cancel that finds a completed job keeps the ownership recorded only in its result file", () => {
  const repo = makeTempDir();
  const stored = incompleteIndex(repo);
  const keptProcessThreads = ["retained-child"];
  fs.writeFileSync(resolveJobFile(repo, stored.id), JSON.stringify({ ...stored, keptProcessThreads }));
  const cancel = run("node", [SCRIPT, "cancel", stored.id, "--json"], { cwd: repo });
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).cancelled, false);
  assert.equal(loadState(repo).jobs[0].status, "completed");
  assert.deepEqual(loadState(repo).jobs[0].keptProcessThreads, keptProcessThreads);
});

function delayedControl({
  finished = false, lock = null, disconnected = false, pid = null, worker = null, command = "cancel", args = [],
  keeper = null, queueOnClose = false, kept = false, brieflyBusy = false
} = {}) {
  const repo = initTaskRepo();
  const bin = makeTempDir();
  installFakeCodex(bin);
  const original = task("task-before", kept ? "completed" : "running", {
    pid, worker, threadId: "shared", turnId: "first", goal: command === "steer" || queueOnClose ? null : { status: "active" },
    ...(kept ? { keptProcessThreads: ["shared"] } : {})
  });
  writeStateWithJobs(repo, keeper ? [original, keeper] : [original], { [original.id]: original });
  const requests = path.join(bin, "requests");
  const locks = path.join(resolveStateRoot(), "thread-locks");
  fs.mkdirSync(locks, { recursive: true });
  const key = createHash("sha256").update(original.threadId).digest("hex");
  const lib = new URL("../plugins/codex/scripts/lib/", import.meta.url);
  const preload = asImport(`
    import fs from "node:fs";
    import { CodexAppServerClient } from "${lib}app-server.mjs";
    import { upsertJob, writeJobFile, tryAcquireLock } from "${lib}state.mjs";
    import { queueAppServerFollowUp } from "${lib}codex.mjs";
    let racing = false;
    CodexAppServerClient.connect = async (cwd) => {
      if (${finished}) {
        // The old job finished and its replacement started during the handshake.
        const ended = { ...${JSON.stringify(original)}, status: "completed", result: { rawOutput: "done" } };
        writeJobFile(cwd, ended.id, ended);
        upsertJob(cwd, ended);
        upsertJob(cwd, { id: "task-after", sessionId: "session-b", threadId: ended.threadId, turnId: "second", status: "running" });
      }
      if (!racing) fs.writeFileSync(${JSON.stringify(requests)}, "");
      if (${brieflyBusy}) {
        const release = tryAcquireLock(${JSON.stringify(path.join(locks, key + ".queue.lock"))});
        setTimeout(release, 60);
      }
      if (${disconnected}) throw new Error("Lost connection");
      return {
        transport: "broker",
        async close() {
          if (${queueOnClose} && !racing) {
            racing = true;
            const queued = await queueAppServerFollowUp(cwd, { threadId: "shared", message: "late", endpoint: "fixture" });
            fs.appendFileSync(${JSON.stringify(requests)}, queued.sent ? "accepted" : queued.detail);
          }
        },
        async request(method, params) {
          fs.appendFileSync(${JSON.stringify(requests)}, method + " " + (params.turnId || "") + "\\n");
          return { data: method === "thread/turns/list" ? [{ id: "second", status: "inProgress" }] : [] };
        }
      };
    };
  `);
  const release = lock && tryAcquireLock(path.join(locks, `${key}.${lock}.lock`));
  if (lock) assert.ok(release);
  try {
    const env = { ...buildEnv(bin), CODEX_COMPANION_APP_SERVER_ENDPOINT: "fixture" };
    const result = command === "SessionEnd"
      ? endSession(repo, original.sessionId, env, ["--import", preload])
      : run("node", ["--import", preload, SCRIPT, command, original.id, "--json", ...args], { cwd: repo, env });
    return { result, requests: fs.readFileSync(requests, "utf8"), jobs: loadState(repo).jobs };
  } finally {
    release?.();
  }
}

test("cancel keeps the queue closed until the cancellation is recorded", () => {
  const { result, requests, jobs } = delayedControl({ queueOnClose: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(jobs[0].status, "cancelled");
  assert.match(requests, /turn\/interrupt/);
  assert.doesNotMatch(requests, /queue\/add|accepted/);
  assert.match(requests, /another command is changing the queue/i);
});

test("SessionEnd retries a briefly busy kept thread and reports an unresolved lock", async () => {
  const { child, pid, worker } = await startStandInWorker("task-keeper");
  try {
    const keeper = task("task-keeper", "running", { sessionId: "session-b", threadId: "other", pid, worker });
    const options = { command: "SessionEnd", keeper, kept: true };
    const retried = delayedControl({ ...options, brieflyBusy: true });
    assert.equal(retried.result.status, 0, retried.result.stderr);
    assert.match(retried.requests, /thread\/backgroundTerminals\/clean/);
    assert.deepEqual(retried.jobs.find((job) => job.id === "task-before").keptProcessThreads, []);
    const busy = delayedControl({ ...options, lock: "queue" });
    assert.equal(busy.requests, "");
    assert.match(busy.result.stderr, /could not confirm cleanup.*shared/i);
    assert.deepEqual(busy.jobs.find((job) => job.id === "task-before").keptProcessThreads, ["shared"]);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a delayed cancel cannot interrupt a new job that resumed the same thread", () => {
  const { result: cancel, requests, jobs } = delayedControl({ finished: true });
  assert.equal(cancel.status, 0, cancel.stderr);
  const report = JSON.parse(cancel.stdout);
  assert.equal(report.status, "completed");
  assert.equal(report.cancelled, false);
  assert.equal(requests, "");
  assert.equal(report.turnInterrupted, false);
  assert.equal(jobs.find((entry) => entry.id === "task-after").status, "running");
});

test("cancel refuses a busy queue or another worker's run lock while the old job is still finalizing", () => {
  for (const lock of ["queue", "run"]) {
    const { result: cancel, requests, jobs } = delayedControl({ lock });
    assert.equal(cancel.status, 1, cancel.stderr);
    assert.equal(requests, "");
    assert.equal(jobs[0].status, "running");
  }
});

test("cancel still interrupts the goal's next turn while the same job owns the thread", () => {
  const { result: cancel, requests } = delayedControl();
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(JSON.parse(cancel.stdout).turnInterrupted, true);
  assert.match(requests, /turn\/interrupt second/);
});

test("a failed connection cannot bypass the cancel ownership check or disable an uncontested cancel", async () => {
  const { child, pid, worker } = await startStandInWorker("task-before");
  try {
    for (const lock of ["queue", "run", null]) {
      const { result: cancel, requests, jobs } = delayedControl({ lock, disconnected: true, pid, worker });
      assert.equal(cancel.status, lock ? 1 : 0, cancel.stderr);
      assert.equal(requests, "");
      assert.equal(jobs[0].status, lock ? "running" : "cancelled");
      if (lock) assert.equal(process.kill(pid, 0), true);
    }
  } finally {
    child.kill("SIGKILL");
  }
});

for (const args of [["redirect"], ["--queue", "do once"], ["--unqueue", "all"], ["--model", "gpt-6.2-sol"]]) {
  test(`a delayed steer ${args[0]} cannot change a successor on the same thread`, () => {
    const { result, requests, jobs } = delayedControl({ command: "steer", args, finished: true });
    assert.equal(requests, "");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no longer active/);
    assert.equal(jobs.find((entry) => entry.id === "task-after").status, "running");
  });
}

test("SessionEnd rechecks ownership if a new session resumes while connecting to the shared runtime", async () => {
  const { child, pid, worker } = await startStandInWorker("task-keeper");
  try {
    const keeper = task("task-keeper", "running", { sessionId: "session-b", threadId: "other", pid, worker });
    const { result, requests, jobs } = delayedControl({ command: "SessionEnd", finished: true, keeper });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(requests, "");
    assert.equal(jobs.find((entry) => entry.id === "task-after").status, "running");
  } finally {
    child.kill("SIGKILL");
  }
});

test("SessionEnd retries a busy job record, and preserves it and the index while it cannot be read", () => {
  const repo = makeTempDir();
  const stored = incompleteIndex(repo);
  for (const persistent of [true, false]) {
    const preload = asImport(`
      import fs from "node:fs";
      import path from "node:path";
      const read = fs.readFileSync;
      let busy = true;
      fs.readFileSync = (file, ...args) => {
        if (busy && path.basename(String(file)) === "task-done.json") {
          busy = ${persistent};
          throw Object.assign(new Error("job held"), { code: "EBUSY" });
        }
        return read(file, ...args);
      };
    `);
    const ended = endSession(repo, "session-a", process.env, ["--import", preload]);
    assert.equal(ended.status, persistent ? 1 : 0, ended.stderr);
    assert.equal(loadState(repo).jobs[0].status, persistent ? "queued" : "completed");
    assert.deepEqual(readStoredJob(repo, stored.id), stored);
  }
});

test("stale-job reconciliation never turns a busy result file into a failed run", (t) => {
  const repo = makeTempDir();
  const stored = incompleteIndex(repo, { pid: deadPid() });
  const file = resolveJobFile(repo, stored.id);
  const read = fs.readFileSync;
  let remaining = Infinity;
  t.mock.method(fs, "readFileSync", (target, ...args) => {
    if (target === file && remaining-- > 0) {
      throw Object.assign(new Error("job held"), { code: "EBUSY" });
    }
    return read(target, ...args);
  });
  const reconcile = () => reconcileStaleJobs(repo, { isAlive: () => false });
  assert.throws(reconcile, /job held/);
  assert.equal(loadState(repo).jobs[0].status, "queued");
  remaining = 1;
  assert.equal(reconcile()[0].status, "completed");
  assert.deepEqual(readStoredJob(repo, stored.id), stored);
});

test("a worker holds one state lock across its file and index writes at start, progress and completion", async (t) => {
  const repo = makeTempDir();
  const dir = resolveStateDir(repo);
  const job = task("task-worker", "queued", { workspaceRoot: repo });
  writeStateWithJobs(repo, [job], { [job.id]: job });
  const writes = [];
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    const name = path.basename(to);
    if (name === "task-worker.json" || name === "state.json") {
      const lock = path.join(dir, "state.lock");
      writes.push([name, fs.existsSync(lock) ? fs.readFileSync(lock, "utf8") : null]);
    }
    return rename(from, to);
  });
  const progress = createJobProgressUpdater(repo, job.id);
  await runTrackedJob(job, async () => {
    progress({ phase: "working", threadId: "thr-1" });
    return { exitStatus: 0, payload: { rawOutput: "saved" }, rendered: "saved", threadId: "thr-1" };
  }, { requireQueued: true });
  assert.equal(writes.length, 6);
  for (let i = 0; i < writes.length; i += 2) {
    const token = writes[i][1];
    assert.ok(token);
    assert.deepEqual(writes.slice(i, i + 2), [["task-worker.json", token], ["state.json", token]]);
  }
  progress({ phase: "late" });
  assert.equal(readStoredJob(repo, job.id).result.rawOutput, "saved");
  assert.equal(readStoredJob(repo, job.id).phase, "done");
  assert.equal(loadState(repo).jobs[0].phase, "done");
});

test("a worker with the lock still saves a completed answer when the index cannot be read", async (t) => {
  const repo = makeTempDir();
  const job = { id: "task-held", workspaceRoot: repo };
  const stateFile = path.join(resolveStateDir(repo), "state.json");
  const read = fs.readFileSync;
  const messages = [];
  await runTrackedJob(job, async () => {
    t.mock.method(process.stderr, "write", (line) => messages.push(line));
    t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (file === stateFile) {
        throw Object.assign(new Error("index held"), { code: "EBUSY" });
      }
      return read(file, ...args);
    });
    return { exitStatus: 0, payload: { rawOutput: "saved", undoFile: "manifest.json" }, rendered: "saved" };
  });
  t.mock.restoreAll();
  assert.match(messages.join(""), /result is saved, but the job list could not be written/);
  assert.equal(loadState(repo).jobs[0].status, "running");
  assert.deepEqual(readStoredJob(repo, job.id).result, { rawOutput: "saved", undoFile: "manifest.json" });
});

test("a follow-up clears the previous turn's overrides in both job records, including at completion", async () => {
  const repo = makeTempDir();
  const job = task("task-follow", "queued", { workspaceRoot: repo });
  const progress = createJobProgressUpdater(repo, job.id);
  const check = () => {
    for (const record of [loadState(repo).jobs[0], readStoredJob(repo, job.id)]) {
      assert.equal(record.model, "original");
      assert.equal(record.effort, null);
      assert.equal(record.speed, null);
    }
  };
  await runTrackedJob(job, async () => {
    progress({ model: "temporary", effort: "high", speed: "fast" });
    progress({ resetTurnSettings: true, model: "original", effort: null, speed: null });
    check();
    return { exitStatus: 0, model: "original", effort: null, payload: { rawOutput: "saved" }, rendered: "saved" };
  });
  check();
});

test("a detached worker arriving after SessionEnd never starts a cancelled write request", () => {
  const repo = initTaskRepo();
  const bin = makeTempDir();
  installFakeCodex(bin, "undo-edits");
  const env = buildEnv(bin);
  const request = { prompt: "edit files", write: true, workspaceRoot: repo, cwd: repo, jobId: "task-late" };
  const queued = task(request.jobId, "queued", { pid: null, request, workspaceRoot: repo });
  fs.writeFileSync(path.join(repo, "old.txt"), "original");
  writeStateWithJobs(repo, [queued], { [queued.id]: queued });
  const ended = endSession(repo, queued.sessionId, env);
  assert.equal(ended.status, 0, ended.stderr);
  const worker = run("node", [SCRIPT, "task-worker", "--job-id", queued.id], { cwd: repo, env });
  assert.notEqual(worker.status, 0);
  assert.match(worker.stderr, /no longer queued/);
  assert.equal(fs.readFileSync(path.join(repo, "old.txt"), "utf8"), "original");
  assert.equal(loadState(repo).jobs[0].status, "cancelled");
  assert.equal(readStoredJob(repo, queued.id).status, "cancelled");
  assert.equal(fs.existsSync(path.join(bin, "fake-codex-state.json")), false);
});

test("a worker holding an old request rechecks both records before starting", async () => {
  const repo = makeTempDir();
  const queued = task("task-late", "queued", { workspaceRoot: repo });
  const cancelled = { ...queued, status: "cancelled" };
  let started = 0;
  for (const [entry, stored] of [[cancelled, queued], [queued, cancelled], [{ ...queued, status: "running" }, queued]]) {
    writeStateWithJobs(repo, [entry], { [queued.id]: stored });
    await assert.rejects(runTrackedJob(queued, () => { started += 1; }, { requireQueued: true }), /no longer queued/);
    assert.deepEqual(loadState(repo).jobs[0], entry);
    assert.deepEqual(readStoredJob(repo, queued.id), stored);
  }
  assert.equal(started, 0);
});

test("resuming a previous job checks the current owner of the thread across sessions", () => {
  const repo = makeTempDir();
  const first = task("task-source", "completed", { threadId: "shared" });
  for (const fields of [{ threadId: first.threadId }, { resumedFrom: { threadId: first.threadId } }]) {
    const active = task("task-owner", "running", { sessionId: "session-b", pid: process.pid, ...fields });
    writeStateWithJobs(repo, [first, active]);
    assert.throws(() => resolveTaskSourceJob(repo, first.id, { action: "resume" }), /task-owner is still running/);
    assert.equal(resolveTaskSourceJob(repo, first.id, { action: "fork" }).id, first.id);
    assert.equal(resolveTaskSourceJob(repo, first.id, { action: "resume", excludeJobId: active.id }).id, first.id);
  }
});

test("a clear plan never matches a replacement thread, a newly finished job or a new prefix match", () => {
  const repo = makeTempDir();
  const first = task("task-alpha", "completed", { threadId: "old" });
  const active = task("task-beta", "running", { threadId: "busy", pid: process.pid });
  writeStateWithJobs(repo, [first, active]);
  const all = clearFinishedJobs(repo, { dryRun: true });
  const one = clearFinishedJobs(repo, { dryRun: true, jobId: "task-al" });
  upsertJob(repo, { id: first.id, threadId: "replacement" });
  upsertJob(repo, { id: active.id, status: "completed" });
  upsertJob(repo, task("task-also", "completed"));
  assert.deepEqual(clearFinishedJobs(repo, { plan: all }).removed, []);
  assert.deepEqual(clearFinishedJobs(repo, { plan: one, jobId: "task-al" }).removed, []);
  assert.equal(loadState(repo).jobs.length, 3);
});

for (const action of ["archive", "delete"]) {
  test(`clear --${action}-threads keeps a job that finished during remote cleanup`, () => {
    const repo = initTaskRepo();
    const bin = makeTempDir();
    installFakeCodex(bin);
    const env = buildEnv(bin);
    const launched = run("node", [SCRIPT, "task", "--json", "first task"], { cwd: repo, env });
    assert.equal(launched.status, 0, launched.stderr);
    const [first] = loadState(repo).jobs;
    const other = task("task-later", "running", { threadId: "later", pid: process.pid });
    upsertJob(repo, other);

    // Publish the worker's completion on the first index read after the fake
    // Codex accepted the cleanup. This controls the order without timing sleeps.
    const resultKey = action === "archive" ? "archivedThreads" : "deletedThreads";
    const preload = asImport(`
      import fs from "node:fs";
      const read = fs.readFileSync;
      const stateFile = ${JSON.stringify(path.join(resolveStateDir(repo), "state.json"))};
      const remote = ${JSON.stringify(path.join(bin, "fake-codex-state.json"))};
      fs.readFileSync = (file, ...args) => {
        if (file === stateFile && JSON.parse(read(remote, "utf8")).${resultKey}?.length) {
          fs.readFileSync = read;
          const state = JSON.parse(read(file, "utf8"));
          const job = state.jobs.find((entry) => entry.id === "task-later");
          Object.assign(job, { status: "completed", pid: null });
          fs.writeFileSync(file, JSON.stringify(state));
        }
        return read(file, ...args);
      };
    `);
    const cleared = run("node", ["--import", preload, SCRIPT, "clear", `--${action}-threads`, "--json"], { cwd: repo, env });
    assert.equal(cleared.status, 0, cleared.stderr);
    assert.deepEqual(readFakeState(bin)[resultKey], [first.threadId]);
    assert.deepEqual(JSON.parse(cleared.stdout).workspaces[0].removed, [first.id]);
    assert.deepEqual(loadState(repo).jobs.map(({ id, status }) => [id, status]), [[other.id, "completed"]]);
  });
}

function splitWorkspace() {
  const repo = makeTempDir("real-workspace-");
  const primary = resolveStateDir(repo);
  const hash = createHash("sha256").update(fs.realpathSync.native(repo)).digest("hex").slice(0, 16);
  const legacy = path.join(resolveStateRoot(), `workspace-alias-${hash}`);
  // Until a canonical history appears, new jobs go to the existing alias history.
  fs.mkdirSync(legacy, { recursive: true });
  assert.equal(resolveStateDir(repo), legacy);
  return { repo, primary, legacy, hash };
}

test("SessionEnd stops only the ending session's workers across split alias histories", async (t) => {
  const { repo, primary, legacy } = splitWorkspace();
  const own = await startStandInWorker("task-old");
  t.after(() => own.child.kill("SIGKILL"));
  const other = await startStandInWorker("task-other");
  t.after(() => other.child.kill("SIGKILL"));
  const running = task("task-old", "running", { pid: own.pid, worker: own.worker });
  const keeper = task("task-other", "running", { pid: other.pid, worker: other.worker, sessionId: "session-b" });
  writeStateWithJobs(repo, [running, keeper], { [running.id]: running, [keeper.id]: keeper });
  fs.mkdirSync(primary);
  writeStateWithJobs(repo, [task("task-new", "queued")]);

  const ended = endSession(repo, "session-a");
  assert.equal(ended.status, 0, ended.stderr);
  assert.equal(loadState(repo).jobs[0].status, "cancelled");
  const { jobs } = JSON.parse(fs.readFileSync(path.join(legacy, "state.json"), "utf8"));
  assert.equal(jobs.find((job) => job.id === running.id).status, "cancelled");
  assert.equal(jobs.find((job) => job.id === keeper.id).status, "running");
  await waitFor(() => own.child.exitCode !== null || own.child.signalCode !== null);
  assert.equal(other.child.exitCode, null);
  assert.equal(other.child.signalCode, null);
});

test("SessionEnd retires the alias broker after the session's last ordinary task finished", () => {
  const { repo, primary, legacy } = splitWorkspace();
  const bin = makeTempDir();
  installFakeCodex(bin);
  const env = { ...buildEnv(bin), CODEX_COMPANION_SESSION_ID: "session-a" };
  const finished = run("node", [SCRIPT, "task", "--json", "finish at once"], { cwd: repo, env });
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(loadState(repo).jobs[0].status, "completed");
  const broker = path.join(legacy, "broker.json");
  assert.ok(fs.existsSync(broker));
  fs.mkdirSync(primary);
  const ended = endSession(repo, "session-a", env);
  assert.equal(ended.status, 0, ended.stderr);
  assert.equal(fs.existsSync(broker), false);
});

test("SessionEnd isolates an unreadable history and leaves unrelated alias brokers alone", () => {
  const { repo, primary, legacy, hash } = splitWorkspace();
  writeStateWithJobs(repo, [task("task-old", "queued")]);
  fs.mkdirSync(primary);
  fs.writeFileSync(path.join(primary, "state.json"), "{");
  const unrelated = path.join(resolveStateRoot(), `other-alias-${hash}`);
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(unrelated, "broker.json"), JSON.stringify({ endpoint: createBrokerEndpoint(makeTempDir()) }));
  const before = fileHashes(unrelated);

  const ended = endSession(repo, "session-a");
  assert.equal(ended.status, 0, ended.stderr);
  assert.match(ended.stderr, /could not read/i);
  assert.equal(JSON.parse(fs.readFileSync(path.join(legacy, "state.json"), "utf8")).jobs[0].status, "cancelled");
  assert.deepEqual(fileHashes(unrelated), before);
});

function jobsWithKeptCommands(repo) {
  const bin = makeTempDir();
  installFakeCodex(bin);
  const env = buildEnv(bin);
  const launch = (sessionId) => {
    const result = run("node", [SCRIPT, "task", "--write", "--keep-processes", "--json", "start the dev server"], {
      cwd: repo,
      env: { ...env, CODEX_COMPANION_SESSION_ID: sessionId }
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).threadId;
  };
  const first = launch("session-a");
  const second = launch("session-b");
  return { env, bin, first, second };
}

test("SessionEnd preserves a busy kept command through resume and clear until cleanup succeeds", () => {
  const repo = initTaskRepo();
  const { env, bin, first, second } = jobsWithKeptCommands(repo);
  const original = loadState(repo).jobs.find((job) => job.threadId === first);
  const locks = path.join(resolveStateRoot(), "thread-locks");
  fs.mkdirSync(locks, { recursive: true });
  const key = createHash("sha256").update(first).digest("hex");
  const blockCleanup = () => {
    const release = tryAcquireLock(path.join(locks, `${key}.queue.lock`));
    assert.ok(release);
    try {
      const busy = endSession(repo, "session-a", env);
      assert.match(busy.stderr, /could not confirm cleanup/i);
    } finally {
      release();
    }
  };
  blockCleanup();
  assert.deepEqual(readStoredJob(repo, original.id).keptProcessThreads, [first]);
  const resumed = run("node", [SCRIPT, "task", "--resume", original.id, "--json", "continue"], {
    cwd: repo, env: { ...env, CODEX_COMPANION_SESSION_ID: "session-b" }
  });
  assert.equal(resumed.status, 1, resumed.stdout);
  assert.match(resumed.stderr, /another session.*--fork/i);
  clearFinishedJobs(repo);
  blockCleanup();
  assert.ok(loadState(repo).keptProcessOwners.some((owner) => owner.keptProcessThreads.includes(first)));
  const retried = endSession(repo, "session-a", env);
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(readFakeState(bin).backgroundCleaned, [first]);
  assert.deepEqual(loadState(repo).keptProcessOwners.map((owner) => owner.keptProcessThreads), [[second]]);
  assert.equal(endSession(repo, "session-b", env).status, 0);
});

test("SessionEnd stops a cleared job's kept commands while another session keeps the runtime", () => {
  const repo = initTaskRepo();
  const { env, bin, first, second } = jobsWithKeptCommands(repo);
  clearFinishedJobs(repo);
  assert.equal(loadState(repo).jobs.length, 0);
  // The shell still points to a dead runtime. Check the other session's
  // commands on the broker that would actually be shut down.
  const ended = endSession(repo, "session-a", { ...env, CODEX_COMPANION_APP_SERVER_ENDPOINT: createBrokerEndpoint(bin) });
  assert.equal(ended.status, 0, ended.stderr);
  assert.deepEqual(readFakeState(bin).backgroundCleaned, [first]);
  assert.deepEqual(loadState(repo).keptProcessOwners.map((owner) => owner.keptProcessThreads), [[second]]);
  const last = endSession(repo, "session-b", env);
  assert.equal(last.status, 0, last.stderr);
  assert.deepEqual(loadState(repo).keptProcessOwners ?? [], []);
});

test("SessionEnd stops a cleared job's kept commands on its original alias runtime while another session keeps it", () => {
  const { repo, primary, legacy } = splitWorkspace();
  const { env, bin, first, second } = jobsWithKeptCommands(repo);
  clearFinishedJobs(repo);
  fs.mkdirSync(primary);
  const owners = () => JSON.parse(fs.readFileSync(path.join(legacy, "state.json"), "utf8")).keptProcessOwners ?? [];
  // A shell from before the split can still name this broker. An empty primary
  // history must not shut it down on behalf of an unrelated session.
  const { endpoint } = JSON.parse(fs.readFileSync(path.join(legacy, "broker.json"), "utf8"));
  const unrelated = endSession(repo, "session-c", { ...env, CODEX_COMPANION_APP_SERVER_ENDPOINT: endpoint });
  assert.equal(unrelated.status, 0, unrelated.stderr);
  const ended = endSession(repo, "session-a", { ...env, CODEX_COMPANION_APP_SERVER_ENDPOINT: createBrokerEndpoint(bin) });
  assert.equal(ended.status, 0, ended.stderr);
  assert.deepEqual(readFakeState(bin).backgroundCleaned, [first]);
  assert.deepEqual(owners().map((owner) => owner.keptProcessThreads), [[second]]);
  const last = endSession(repo, "session-b", env);
  assert.equal(last.status, 0, last.stderr);
  assert.deepEqual(owners(), []);
});
