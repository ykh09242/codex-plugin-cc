import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import {
  PLUGIN_ROOT,
  ROOT,
  SCRIPT,
  SESSION_HOOK,
  initTaskRepo,
  readFakeState,
  resolveStateDirFor,
  waitFor
} from "./runtime-helpers.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { sendBrokerShutdown, waitForBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { isProcessAlive, terminateProcessTree } from "../plugins/codex/scripts/lib/process.mjs";

const BROKER_LIFECYCLE = path.join(PLUGIN_ROOT, "scripts", "lib", "broker-lifecycle.mjs");
const HOLD_FILES = path.join(ROOT, "tests", "hold-files.mjs");

function runAsync(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

// Windows hands a freed pid to the next process within seconds, so there a live pid can be
// another process's; elsewhere the pid has to go (a container's init can take a moment to reap it).
async function waitForPidGone(pid) {
  if (process.platform !== "win32") {
    await waitFor(() => !isProcessAlive(pid), { timeoutMs: 10000 });
  }
}

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

// The job's own record as it is on disk, or null where none was written.
function readJobRecord(repo, env, jobId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(resolveStateDirFor(repo, env), "jobs", `${jobId}.json`), "utf8"));
  } catch {
    return null;
  }
}

async function launchRunningJob(repo, env) {
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  return waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" && job.turnId ? job : null;
    },
    { timeoutMs: 20000 }
  );
}

function endSession(repo, env, sessionId) {
  const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo, session_id: sessionId })
  });
  assert.equal(ended.status, 0, ended.stderr);
}

test("commands that start together share one runtime instead of each starting their own", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  // A temp folder of their own, to count the runtimes they start.
  const tmp = makeTempDir();
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir(), TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  const script = [
    `import { ensureBrokerSession } from ${JSON.stringify(pathToFileURL(BROKER_LIFECYCLE).href)};`,
    "const session = await ensureBrokerSession(process.cwd());",
    "process.stdout.write(JSON.stringify(session));"
  ].join("\n");

  const runs = await Promise.all(
    Array.from({ length: 4 }, () => runAsync(process.execPath, ["--input-type=module", "-e", script], { cwd: repo, env }))
  );

  for (const result of runs) {
    assert.equal(result.status, 0, result.stderr);
  }
  const endpoints = new Set(runs.map((result) => JSON.parse(result.stdout).endpoint));
  assert.equal(endpoints.size, 1, `each command started its own runtime: ${[...endpoints].join(", ")}`);
  assert.deepEqual(
    fs.readdirSync(tmp).filter((name) => name.startsWith("cxc-")),
    [path.basename(path.dirname(JSON.parse(runs[0].stdout).pidFile))]
  );
  assert.equal(fs.existsSync(path.join(resolveStateDirFor(repo, env), "broker.lock")), false);
});

test("a session that ends keeps the shared runtime while another session's job runs in it", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-long-task");
  const base = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };
  const envA = { ...base, CODEX_COMPANION_SESSION_ID: "sess-a" };
  const brokerFile = path.join(resolveStateDirFor(repo, base), "broker.json");

  const job = await launchRunningJob(repo, envA);
  const broker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));

  // Another Claude session in the same repository ends; it used to stop the runtime under A's job.
  endSession(repo, base, "sess-b");
  assert.ok(fs.existsSync(brokerFile));
  assert.ok(await waitForBrokerEndpoint(broker.endpoint, 1000));
  assert.equal(readJob(repo, envA, job.id).status, "running");

  // The job is still reachable there.
  const cancelled = run("node", [SCRIPT, "cancel", job.id, "--json"], { cwd: repo, env: envA });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).turnInterrupted, true);

  // The last session to end stops it.
  endSession(repo, base, "sess-a");
  assert.equal(fs.existsSync(brokerFile), false);
  await waitFor(async () => !(await waitForBrokerEndpoint(broker.endpoint, 150)), { timeoutMs: 10000 });
  await waitForPidGone(broker.pid);
});

test("a session that ends while the runtime stays up still stops its own job's turn there", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "interruptible-long-task");
  const base = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };
  const envA = { ...base, CODEX_COMPANION_SESSION_ID: "sess-a" };
  const envB = { ...base, CODEX_COMPANION_SESSION_ID: "sess-b" };

  // B's job streams in the shared runtime; A's, started while it is busy, runs on its own.
  const jobB = await launchRunningJob(repo, envB);
  const jobA = await launchRunningJob(repo, envA);

  endSession(repo, base, "sess-b");

  // B's worker is gone, and Codex no longer works on its turn for a session that ended.
  assert.deepEqual(readFakeState(binDir).lastInterrupt, { threadId: jobB.threadId, turnId: jobB.turnId });
  await waitForPidGone(jobB.pid);
  assert.equal(readJob(repo, envA, jobA.id).status, "running");

  const cancelled = run("node", [SCRIPT, "cancel", jobA.id, "--json"], { cwd: repo, env: envA });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  endSession(repo, base, "sess-a");
});

test("a session's end does not wait on a runtime that takes the connection but never answers", async () => {
  const endpoint = createBrokerEndpoint(makeTempDir());
  const server = net.createServer(() => {});
  await new Promise((resolve) => server.listen(parseBrokerEndpoint(endpoint).path, resolve));
  try {
    const started = Date.now();
    const outcome = await Promise.race([
      sendBrokerShutdown(endpoint, { timeoutMs: 300 }).then(() => "returned"),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 5000))
    ]);
    assert.equal(outcome, "returned");
    assert.ok(Date.now() - started < 3000);
  } finally {
    server.close();
  }
});

// Runs the session-end hook without blocking this process, which plays the runtime in the tests below.
// `heldFiles` names files that another program holds for a moment while the hook writes them, and
// how many tries each is refused: see hold-files.mjs.
function endSessionAsync(repo, env, sessionId, { heldFiles = null } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [...(heldFiles ? ["--import", pathToFileURL(HOLD_FILES).href] : []), SESSION_HOOK, "SessionEnd"], {
      cwd: repo,
      env: heldFiles ? { ...env, CODEX_TEST_HELD_FILES: JSON.stringify(heldFiles) } : env,
      windowsHide: true
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => resolve({ status, stderr, elapsedMs: Date.now() - startedAt }));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo, session_id: sessionId }));
  });
}

// A repository whose recorded runtime takes connections and stays silent, the way a blocked or
// suspended one does. `runtime` stands for the runtime's process, which the record names.
// `connections` has, for each connection the hook made, what the job list said when it arrived
// and how long the hook then waited for an answer.
async function setUpSilentRuntime(t, jobs, aliasOf = null) {
  const repo = aliasOf?.repo ?? initTaskRepo();
  const env = aliasOf?.env ?? { ...process.env, CLAUDE_PLUGIN_DATA: makeTempDir(), CODEX_COMPANION_SESSION_ID: "sess-a" };
  delete env.CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS;
  const primary = resolveStateDirFor(repo, env);
  const stateDir = aliasOf ? path.join(path.dirname(primary), `alias-${path.basename(primary)}`) : primary;
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  const stateFile = path.join(stateDir, "state.json");
  const readJobs = () => JSON.parse(fs.readFileSync(stateFile, "utf8")).jobs;

  const sleepers = [];
  const sleeper = () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    sleepers.push(child);
    return child;
  };
  t.after(() => {
    for (const child of sleepers) {
      child.kill("SIGKILL");
    }
  });

  const sessionDir = makeTempDir("cxb-");
  const endpoint = createBrokerEndpoint(sessionDir);
  const connections = [];
  const server = net.createServer((socket) => {
    const connection = { statuses: Object.fromEntries(readJobs().map((job) => [job.id, job.status])), waitedMs: null };
    const connectedAt = Date.now();
    connections.push(connection);
    socket.on("data", () => {});
    socket.on("error", () => {});
    socket.on("close", () => {
      connection.waitedMs = Date.now() - connectedAt;
    });
  });
  await new Promise((resolve) => server.listen(parseBrokerEndpoint(endpoint).path, resolve));
  t.after(() => server.close());

  const runtime = sleeper();
  const brokerFile = path.join(stateDir, "broker.json");
  fs.writeFileSync(
    brokerFile,
    JSON.stringify({ endpoint, pidFile: path.join(sessionDir, "broker.pid"), logFile: path.join(sessionDir, "broker.log"), sessionDir, pid: runtime.pid })
  );
  const written = jobs(sleeper).map((job) => ({
    status: "running",
    jobClass: "task",
    title: "Codex Task",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...job
  }));
  fs.writeFileSync(stateFile, `${JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs: written }, null, 2)}\n`);
  return { repo, env, runtime, brokerFile, connections, readJobs };
}

const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

// Claude Code gives a session's SessionEnd hooks 1.5 seconds together, and cuts off what is still
// running then. Its clock starts before it starts the hook's shell; the time taken here starts
// with node itself, so a hook that passes has that much less to spare in a session.
const SESSION_END_BUDGET_MS = 1500;

// The hook keeps that time on two assumptions about the machine, which it has built in as the
// allowance it makes for its own start and as the time it keeps back for stopping the runtime:
// that starting a process takes no more than 150 ms, and stopping one no more than 350.
const START_ALLOWANCE_MS = 150;
const STOP_RESERVE_MS = 350;
const BUDGET_RUNS = 3;

// How long this machine takes right now to start a process and to stop one the way the hook does:
// the slower of two tries each.
async function measureMachine() {
  const machine = { startMs: 0, stopMs: 0 };
  for (let sample = 0; sample < 2; sample += 1) {
    const startedAt = Date.now();
    await new Promise((resolve) => {
      spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true }).on("close", resolve);
    });
    machine.startMs = Math.max(machine.startMs, Date.now() - startedAt);

    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    const closed = new Promise((resolve) => child.on("close", resolve));
    await new Promise((resolve) => child.on("spawn", resolve));
    const stopAt = Date.now();
    try {
      terminateProcessTree(child.pid);
    } catch {
      child.kill("SIGKILL");
    }
    machine.stopMs = Math.max(machine.stopMs, Date.now() - stopAt);
    await closed;
  }
  return machine;
}

// A test that also times the hook. What a hook takes in a test run is its own time plus what the
// other test files' processes take from the machine at that moment: with every file running on
// Windows, taskkill needed 0.4 to 0.7 seconds to stop a process and the hook 1.6 to 2.0, where
// alone it needs 0.85. So everything else the scenario checks has to hold on every run, and the
// time is judged like this: a scenario whose hook ran over is set up and run again, three times
// at most, and one run within the time is enough, since a hook that waits too long by its own
// rules is over on every run. Right after each run that was over, the two assumptions are
// measured, while the machine is still as it was for that run: measured once after all the
// runs, a machine that had been busy for them could be found quiet, and one that was quiet
// busy. When no run was within the time and the machine met both assumptions after every one,
// the hook is at fault and the test fails. When it did not after any of them, the runs say
// nothing about the hook, and the test is skipped with the figures.
function testWithinBudget(name, scenario) {
  test(name, async (t) => {
    const over = [];
    for (let run = 0; run < BUDGET_RUNS; run += 1) {
      let elapsedMs = null;
      await scenario(t, (ended) => {
        elapsedMs = ended.elapsedMs;
      });
      assert.notEqual(elapsedMs, null, "the scenario did not say what its hook took");
      if (elapsedMs < SESSION_END_BUDGET_MS) {
        return;
      }
      over.push({ elapsedMs, machine: await measureMachine() });
    }
    const figures =
      `the hook was over the ${SESSION_END_BUDGET_MS} ms Claude Code gives it on every run: ` +
      over
        .map(({ elapsedMs, machine }) => `${elapsedMs} ms (starting a process then took ${machine.startMs} ms and stopping one ${machine.stopMs} ms)`)
        .join(", ");
    if (over.some(({ machine }) => machine.startMs > START_ALLOWANCE_MS || machine.stopMs > STOP_RESERVE_MS)) {
      t.skip(`this machine is too busy to time the hook: ${figures}`);
      return;
    }
    assert.fail(figures);
  });
}

testWithinBudget("a session's end stops its job and a runtime that never answers within the time Claude Code gives the hook", async (t, withinBudget) => {
  let worker = null;
  const { repo, env, runtime, brokerFile, connections, readJobs } = await setUpSilentRuntime(t, (sleeper) => {
    worker = sleeper();
    return [{ id: "task-own", sessionId: "sess-a", pid: worker.pid }];
  });

  const ended = await endSessionAsync(repo, env, "sess-a");
  assert.equal(ended.status, 0, ended.stderr);
  withinBudget(ended);

  // Claude Code gives a session's SessionEnd hooks 1.5 seconds together. The hook used to wait two
  // for the runtime's answer before it stopped anything, so it was cut off with the job still
  // running. Now the job is stopped and recorded before the runtime is asked, and the answer gets
  // half a second.
  assert.equal(connections.length, 1);
  assert.equal(connections[0].statuses["task-own"], "cancelled");
  await waitFor(() => connections[0].waitedMs !== null, { timeoutMs: 10000 });
  assert.ok(connections[0].waitedMs < 1500, `waited ${connections[0].waitedMs} ms for the runtime's answer`);

  const [job] = readJobs();
  assert.equal(job.status, "cancelled");
  assert.equal(job.errorMessage, "Stopped when the Claude Code session ended.");
  await waitFor(() => hasExited(worker), { timeoutMs: 10000 });
  await waitFor(() => hasExited(runtime), { timeoutMs: 10000 });
  assert.equal(fs.existsSync(brokerFile), false);
});

testWithinBudget("a session's end does not wait out a silent runtime that stays up for another session's job", async (t, withinBudget) => {
  let ownWorker = null;
  let otherWorker = null;
  const { repo, env, runtime, brokerFile, connections, readJobs } = await setUpSilentRuntime(t, (sleeper) => {
    ownWorker = sleeper();
    otherWorker = sleeper();
    return [
      { id: "task-own", sessionId: "sess-a", pid: ownWorker.pid, threadId: "thr-own", turnId: "turn-own" },
      { id: "task-other", sessionId: "sess-b", pid: otherWorker.pid, threadId: "thr-other", turnId: "turn-other" }
    ];
  });

  const ended = await endSessionAsync(repo, env, "sess-a");
  assert.equal(ended.status, 0, ended.stderr);
  // Connecting to a runtime that takes the connection and stays silent takes five seconds by
  // itself, which is where the hook used to be when Claude Code cut it off.
  withinBudget(ended);

  // The session's own job is stopped and recorded before the hook asks the runtime for anything.
  assert.ok(connections.length >= 1);
  assert.equal(connections[0].statuses["task-own"], "cancelled");
  const jobs = readJobs();
  assert.equal(jobs.find((job) => job.id === "task-own").status, "cancelled");
  await waitFor(() => hasExited(ownWorker), { timeoutMs: 10000 });
  // The other session's job, and the runtime it runs in, are left alone.
  assert.equal(jobs.find((job) => job.id === "task-other").status, "running");
  assert.equal(hasExited(otherWorker), false);
  assert.equal(hasExited(runtime), false);
  assert.ok(fs.existsSync(brokerFile));
});

testWithinBudget("a session's end shares the time between two silent alias runtimes", async (t, withinBudget) => {
  const workers = [];
  const jobs = (sleeper) => {
    const worker = sleeper();
    workers.push(worker);
    return [
      { id: "task-own", sessionId: "sess-a", pid: worker.pid, threadId: "thr-own", turnId: "turn-own" },
      { id: "task-kept", sessionId: "sess-b", status: "completed", pid: null, keptProcessThreads: ["thr-kept"] }
    ];
  };
  const primary = await setUpSilentRuntime(t, jobs);
  const alias = await setUpSilentRuntime(t, jobs, primary);
  const ended = await endSessionAsync(primary.repo, primary.env, "sess-a");
  assert.equal(ended.status, 0, ended.stderr);
  withinBudget(ended);
  for (const history of [primary, alias]) {
    const records = history.readJobs();
    assert.equal(records.find((job) => job.id === "task-own").status, "cancelled");
    assert.deepEqual(records.find((job) => job.id === "task-kept").keptProcessThreads, ["thr-kept"]);
    assert.ok(fs.existsSync(history.brokerFile));
    assert.equal(hasExited(history.runtime), false);
    assert.ok(history.connections.length >= 2);
  }
  await waitFor(() => workers.every(hasExited), { timeoutMs: 10000 });
});

testWithinBudget("a session's end with several running jobs stays within its time while a silent runtime holds another session's dev server", async (t, withinBudget) => {
  const workers = [];
  const { repo, env, runtime, brokerFile, connections, readJobs } = await setUpSilentRuntime(t, (sleeper) => {
    for (let index = 0; index < 5; index += 1) {
      workers.push(sleeper());
    }
    return [
      ...workers.map((worker, index) => ({ id: `task-own-${index}`, sessionId: "sess-a", pid: worker.pid, threadId: `thr-own-${index}`, turnId: `turn-own-${index}` })),
      // Finished, with a dev server kept running in the runtime, which never says whether it still runs.
      { id: "task-kept", sessionId: "sess-b", status: "completed", pid: null, keptProcessThreads: ["thr-kept"] }
    ];
  });

  const ended = await endSessionAsync(repo, env, "sess-a");
  assert.equal(ended.status, 0, ended.stderr);
  // Two waits on the runtime, and the five workers stopped in between. That they are stopped
  // with one taskkill on Windows is not what this run shows (tests/process.test.mjs does, for
  // the function that stops them): stopped one at a time they take about half a second, and
  // the wait after them shortens by as much, down to its shortest, so the hook mostly stays
  // within its time either way.
  withinBudget(ended);

  // The runtime was asked about the dev server first, and for the jobs' turns once they were stopped.
  assert.ok(connections.length >= 2, `${connections.length} connection(s)`);
  assert.equal(connections[0].statuses["task-own-0"], "running");
  assert.equal(connections.at(-1).statuses["task-own-4"], "cancelled");
  const jobs = readJobs();
  for (const [index, worker] of workers.entries()) {
    assert.equal(jobs.find((job) => job.id === `task-own-${index}`).status, "cancelled");
    await waitFor(() => hasExited(worker), { timeoutMs: 10000 });
  }
  // The other session's dev server, and the runtime it runs in, are left alone.
  assert.deepEqual(jobs.find((job) => job.id === "task-kept").keptProcessThreads, ["thr-kept"]);
  assert.equal(hasExited(runtime), false);
  assert.ok(fs.existsSync(brokerFile));
});

test("a job record that cannot be written does not keep a session's end from stopping the runtime", async (t) => {
  let worker = null;
  const { repo, env, runtime, brokerFile, readJobs } = await setUpSilentRuntime(t, (sleeper) => {
    worker = sleeper();
    return [{ id: "task-own", sessionId: "sess-a", pid: worker.pid }];
  });
  // Nothing can be written over a folder: it stands for a record another program holds open, or a full disk.
  fs.mkdirSync(path.join(resolveStateDirFor(repo, env), "jobs", "task-own.json"));

  const ended = await endSessionAsync(repo, env, "sess-a");

  // The failure is reported, by the hook's exit too, after the rest of the cleanup.
  assert.equal(ended.status, 1, ended.stderr);
  assert.match(ended.stderr, /^\[codex\] Stopped this session's Codex jobs, but could not write the record of task-own \(.+\)\.$/m);
  // The job list has what became of the job, and its worker is stopped.
  const [job] = readJobs();
  assert.equal(job.status, "cancelled");
  assert.equal(job.errorMessage, "Stopped when the Claude Code session ended.");
  await waitFor(() => hasExited(worker), { timeoutMs: 10000 });
  // The runtime is stopped and its record removed: the hook used to end at the failed write,
  // with the worker stopped and the runtime left running for nobody.
  await waitFor(() => hasExited(runtime), { timeoutMs: 10000 });
  assert.equal(fs.existsSync(brokerFile), false);
});

testWithinBudget("a session's end with several records it cannot write still stops the runtime within its time", async (t, withinBudget) => {
  const workers = [];
  const { repo, env, runtime, brokerFile, readJobs } = await setUpSilentRuntime(t, (sleeper) => {
    for (let index = 0; index < 5; index += 1) {
      workers.push(sleeper());
    }
    return workers.map((worker, index) => ({ id: `task-own-${index}`, sessionId: "sess-a", pid: worker.pid }));
  });
  // Windows refuses a write over a folder the way it refuses one over a file that another program
  // holds, and every write waits that out for about a quarter of a second. Waited out for each of
  // the five, the hook was still writing records when its time was up, and the runtime stayed for
  // nobody. Now they have one wait between them, which is over in time for the runtime.
  for (let index = 0; index < workers.length; index += 1) {
    fs.mkdirSync(path.join(resolveStateDirFor(repo, env), "jobs", `task-own-${index}.json`));
  }

  const ended = await endSessionAsync(repo, env, "sess-a");
  assert.equal(ended.status, 1, ended.stderr);
  for (let index = 0; index < workers.length; index += 1) {
    assert.ok(ended.stderr.includes(`task-own-${index} (`), ended.stderr);
  }
  withinBudget(ended);

  for (const job of readJobs()) {
    assert.equal(job.status, "cancelled");
  }
  for (const worker of workers) {
    await waitFor(() => hasExited(worker), { timeoutMs: 10000 });
  }
  await waitFor(() => hasExited(runtime), { timeoutMs: 10000 });
  assert.equal(fs.existsSync(brokerFile), false);
});

testWithinBudget("a session's end gives records that are held for a while one wait between them, and writes those it reaches", async (t, withinBudget) => {
  const workers = [];
  const { repo, env, runtime, brokerFile, readJobs } = await setUpSilentRuntime(t, (sleeper) => {
    for (let index = 0; index < 5; index += 1) {
      workers.push(sleeper());
    }
    return workers.map((worker, index) => ({ id: `task-own-${index}`, sessionId: "sess-a", pid: worker.pid }));
  });
  // A virus scanner or a sync tool has each record open for a moment. The first is let go after
  // one refused write. For each of the others the write is refused five times and goes through
  // on the sixth try, about a quarter of a second later. Such a record is no failure, so each
  // was waited for in full, and the hook was still writing records when its time was up.
  const heldFiles = Object.fromEntries(workers.map((_, index) => [`task-own-${index}.json`, index === 0 ? 1 : 5]));

  const ended = await endSessionAsync(repo, env, "sess-a", { heldFiles });
  withinBudget(ended);
  // The four that are held longer take most of a second between them, which the hook's time does
  // not leave for the records. Those the wait did not reach are reported like any record that
  // could not be written, and the list has what became of every job.
  assert.equal(ended.status, 1, ended.stderr);
  assert.match(ended.stderr, /^\[codex\] Stopped this session's Codex jobs, but could not write the record of task-own-/m);
  for (const job of readJobs()) {
    assert.equal(job.status, "cancelled");
  }
  // The one that was held for a moment only is written: the records share a wait, they do not go without one.
  assert.equal(ended.stderr.includes("task-own-0 ("), false, ended.stderr);
  assert.equal(readJobRecord(repo, env, "task-own-0")?.status, "cancelled");
  for (const worker of workers) {
    await waitFor(() => hasExited(worker), { timeoutMs: 10000 });
  }
  await waitFor(() => hasExited(runtime), { timeoutMs: 10000 });
  assert.equal(fs.existsSync(brokerFile), false);
});

testWithinBudget("a session's end leaves a runtime that stays for another session its whole wait, whatever records are held", async (t, withinBudget) => {
  let otherWorker = null;
  const kept = [0, 1, 2].map((index) => ({ id: `task-kept-${index}`, threadId: `thr-kept-${index}`, keptProcessThreads: [`thr-kept-${index}`] }));
  const { repo, env, runtime, brokerFile, readJobs } = await setUpSilentRuntime(t, (sleeper) => {
    otherWorker = sleeper();
    return [
      // Each job needs a cancellation record. The runtime never answers, so
      // none of the dev servers can be confirmed stopped.
      ...kept.map((job) => ({ ...job, sessionId: "sess-a", status: "running", pid: null })),
      { id: "task-other", sessionId: "sess-b", pid: otherWorker.pid, threadId: "thr-other", turnId: "turn-other" }
    ];
  });
  for (const job of kept) {
    fs.writeFileSync(path.join(resolveStateDirFor(repo, env), "jobs", `${job.id}.json`), JSON.stringify({ ...job, status: "running" }));
  }
  // The first record is let go after one refused write, each of the others after five, about a
  // quarter of a second later. Where the runtime stops with the session, what its part does
  // not need of the hook's time goes to the records, and all three are written. Here the
  // runtime stays, and in its wait this session's turns and commands are stopped in it: the
  // records have the wait of one write between them, which cannot reach the third.
  const heldFiles = { "task-kept-0.json": 1, "task-kept-1.json": 5, "task-kept-2.json": 5 };

  const ended = await endSessionAsync(repo, env, "sess-a", { heldFiles });
  withinBudget(ended);

  assert.equal(ended.status, 1, ended.stderr);
  assert.match(ended.stderr, /^\[codex\] Stopped this session's Codex jobs, but could not write the record of .*task-kept-2 \(/m);
  assert.equal(readJobRecord(repo, env, "task-kept-2")?.status, "running");
  // The one that was held for a moment only is written, here as where the runtime stops.
  assert.equal(ended.stderr.includes("task-kept-0 ("), false, ended.stderr);
  assert.equal(readJobRecord(repo, env, "task-kept-0")?.status, "cancelled");
  assert.deepEqual(readJobRecord(repo, env, "task-kept-0")?.keptProcessThreads, ["thr-kept-0"]);
  // The list has what became of every job, and the other session's job and its runtime are left alone.
  const jobs = readJobs();
  for (const job of kept) {
    const recorded = jobs.find((candidate) => candidate.id === job.id);
    assert.equal(recorded.status, "cancelled");
    assert.deepEqual(recorded.keptProcessThreads, [job.threadId]);
  }
  assert.equal(jobs.find((job) => job.id === "task-other").status, "running");
  assert.equal(hasExited(otherWorker), false);
  assert.equal(hasExited(runtime), false);
  assert.ok(fs.existsSync(brokerFile));
});

test("a session's end that the user gave more time waits that much longer for its records", async (t) => {
  const workers = [];
  const { repo, env, runtime, brokerFile, readJobs } = await setUpSilentRuntime(t, (sleeper) => {
    for (let index = 0; index < 5; index += 1) {
      workers.push(sleeper());
    }
    return workers.map((worker, index) => ({ id: `task-own-${index}`, sessionId: "sess-a", pid: worker.pid }));
  });
  // Each record is let go after about a quarter of a second, the longest a write waits for one.
  // The five take over a second between them, more than the 1.5 seconds Claude Code gives by
  // default leave for the records. Here the user raised that time, and what the runtime's part
  // does not need of it goes to the records.
  const heldFiles = Object.fromEntries(workers.map((_, index) => [`task-own-${index}.json`, 5]));

  const ended = await endSessionAsync(repo, { ...env, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "8000" }, "sess-a", { heldFiles });

  assert.equal(ended.status, 0, ended.stderr);
  for (const [index, worker] of workers.entries()) {
    assert.equal(readJobRecord(repo, env, `task-own-${index}`)?.status, "cancelled");
    await waitFor(() => hasExited(worker), { timeoutMs: 10000 });
  }
  for (const job of readJobs()) {
    assert.equal(job.status, "cancelled");
  }
  await waitFor(() => hasExited(runtime), { timeoutMs: 10000 });
  assert.equal(fs.existsSync(brokerFile), false);
});
