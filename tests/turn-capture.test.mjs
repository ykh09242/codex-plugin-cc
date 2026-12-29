// How a run reads a turn's events: where the turn ends, which turn the run reports, and what its
// answer is. The turns are played from a script by the fake Codex.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, deadPid, initCommittedRepo, waitFor } from "./runtime-helpers.mjs";
import { createJobProgressUpdater, pickFinishedJobFields, readStoredJobOrNull, runTrackedJob } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";
import { loadBrokerSession } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { resolveStateFile } from "../plugins/codex/scripts/lib/state.mjs";

const PROMPT = "follow the script";

function setUp(steps, behavior = "review-ok") {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const scriptFile = path.join(binDir, "turn-script.json");
  fs.writeFileSync(scriptFile, JSON.stringify(steps));
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-turn-capture", FAKE_CODEX_TURN_SCRIPT: scriptFile };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

const STREAM_ERROR = { message: "stream disconnected before completion", codexErrorInfo: null, additionalDetails: null };

for (const lookup of ["error", "empty", "other"]) {
  test(`a late failure still ends the turn after an inconclusive lookup (${lookup})`, () => {
    const { repo, env } = setUp([
      { started: true },
      { message: "Looks done." },
      { wait: 700 },
      { end: "failed", error: STREAM_ERROR }
    ]);
    env.FAKE_CODEX_TURN_LOOKUP = lookup;
    const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeout: 15000 });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, /stream disconnected before completion[\s\S]*Looks done\./);
    const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
    assert.equal(job.status, "failed");
  });
}

test("a final answer without a verifiable turn outcome is preserved as unconfirmed", () => {
  const { repo, env } = setUp([{ started: true }, { message: "Still a draft." }, { end: "completed", silent: true }]);
  env.FAKE_CODEX_TURN_LOOKUP = "other";
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeout: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /could not confirm[\s\S]*Still a draft\./i);
});

test("a turn that fails after its final answer fails the run", () => {
  const { repo, env } = setUp([
    { started: true },
    { message: "Looks done." },
    { wait: 700 },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 1, result.stdout);
  assert.equal(result.stdout, "stream disconnected before completion. What Codex had written by then:\n\nLooks done.\n");

  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  assert.equal(job.status, "failed");
  assert.equal(job.errorMessage, "stream disconnected before completion");
  const stored = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.match(stored.stdout, /^stream disconnected before completion\. What Codex had written by then:\n\nLooks done\.\n/);
});

test("a turn still running after its final answer is not taken as finished", () => {
  // A Stop hook, or more work, can follow the final answer: the turn ends when Codex says so.
  const { repo, env } = setUp([
    { started: true },
    { message: "First draft." },
    { wait: 700 },
    { message: "Checked again: the second draft stands." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Checked again: the second draft stands.\n");
});

test("a turn whose completion never arrives takes the outcome Codex reports for it", () => {
  const { repo, env } = setUp([
    { started: true },
    { message: "Half an answer." },
    { end: "failed", error: STREAM_ERROR, silent: true }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeout: 15000 });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /^stream disconnected before completion\. What Codex had written by then:\n\nHalf an answer\.\n/);
});

const queuedFollowUp = { notify: { method: "codexCompanion/followUpQueued", params: { threadId: "$thread" } } };

test("a missing follow-up stream cannot report the previous turn as success", () => {
  const { repo, env, readFakeState } = setUp([
    { started: true }, queuedFollowUp, { message: "Earlier answer." }, { end: "completed" }
  ]);
  // An older broker can drop the stream between two turns. Advance only
  // the worker's 30-second wait, leaving the mock runtime untouched.
  const preload = path.join(makeTempDir(), "follow-up-timeout.mjs");
  fs.writeFileSync(preload, `
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 30000 ? 50 : ms, ...args);
  `);
  const result = run(process.execPath, ["--import", pathToFileURL(preload).href, SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /could not confirm.*queued follow-up[\s\S]*Earlier answer/i);
  assert.equal(readFakeState().turnStartCount, 1);
});

test("a confirmed interruption ends the run even with a follow-up queued", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "Partial work." },
    { end: "interrupted", silent: true }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /interrupted[\s\S]*Partial work\./);
});

test("removing the last follow-up before confirmation preserves a failed turn", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "First answer." },
    { notify: { method: "codexCompanion/followUpDropped", params: { threadId: "$thread" } } },
    { end: "failed", error: STREAM_ERROR, silent: true }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /stream disconnected before completion[\s\S]*First answer\./);
});

test("removing the last follow-up after confirmation ends the wait for its start", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "First answer." },
    { end: "completed", silent: true },
    { wait: 700 },
    { notify: { method: "codexCompanion/followUpDropped", params: { threadId: "$thread" } } }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "First answer.\n");
});

test("a queued turn can start even if the previous completion was lost", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "First answer." },
    { started: true },
    { end: "completed", silent: true },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Second answer.\n");
});

test("confirming a completed turn still waits for its queued turn", () => {
  const { repo, env } = setUp([
    { started: true },
    queuedFollowUp,
    { message: "First answer." },
    { end: "completed", silent: true },
    { wait: 700 },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /stream disconnected before completion[\s\S]*Second answer\./);
});

test("a delayed start and completion cannot use another queued message", async () => {
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env } = setUp([
    { started: true },
    { waitFor: turnMayEnd },
    { message: "First answer." },
    { end: "completed", silent: true },
    { nextTurn: true },
    { message: "Second answer." },
    { notify: { method: "turn/started", params: { threadId: "$thread", turn: { id: "turn_1", status: "inProgress" } } } },
    { notify: { method: "turn/completed", params: { threadId: "$thread", turn: { id: "turn_1", status: "completed" } } } },
    { end: "completed", silent: true },
    { nextTurn: true },
    { message: "Third answer." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished, jobId } = await queueAndFinish(repo, env, turnMayEnd, ["second turn", "third turn"]);
  assert.equal(finished.status, "failed");
  assert.equal(finished.errorMessage, "stream disconnected before completion");
  const result = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
  assert.equal(JSON.parse(result.stdout).storedJob.result.rawOutput, "Third answer.");
});

test("a late collaboration result cannot block confirmation of the next queued turn", async () => {
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const collaboration = { type: "collabAgentToolCall", id: "c", tool: "wait", senderThreadId: "$thread", receiverThreadIds: ["child"] };
  const { repo, env } = setUp([
    { started: true },
    { waitFor: turnMayEnd },
    { notify: { method: "item/started", params: {
      threadId: "$thread", turnId: "$turn", item: { ...collaboration, status: "inProgress" }
    } } },
    { end: "completed" },
    { notify: { method: "item/completed", params: {
      threadId: "$thread", turnId: "$turn", item: { ...collaboration, status: "completed" }
    } } },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed", silent: true }
  ]);
  const { finished } = await queueAndFinish(repo, env, turnMayEnd, ["second turn"]);
  assert.equal(finished.status, "completed");
  assert.equal(finished.turnId, "turn_2");
});

const replayFirstTurn = [
  { notify: { method: "turn/started", params: { threadId: "$thread", turn: { id: "turn_1", status: "inProgress" } } } },
  { notify: { method: "turn/completed", params: { threadId: "$thread", turn: { id: "turn_1", status: "completed" } } } }
];

test("a replay between queued turns cannot close the stream before the final failed turn", async () => {
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env, readFakeState } = setUp([
    { started: true },
    { waitFor: turnMayEnd },
    { message: "First answer." },
    { end: "completed" },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed" },
    { notify: { method: "turn/completed", params: { threadId: "$thread", turn: { id: "$turn", status: "completed" } } } },
    ...replayFirstTurn,
    { nextTurn: true },
    { message: "Third answer." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished, jobId } = await queueAndFinish(repo, env, turnMayEnd, ["second turn", "third turn"]);
  assert.equal(finished.status, "failed");
  assert.equal(finished.turnId, "turn_3");
  assert.equal(finished.errorMessage, STREAM_ERROR.message);
  const result = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
  assert.equal(JSON.parse(result.stdout).storedJob.result.rawOutput, "Third answer.");
  assert.equal(readFakeState().turnStartCount, 1);
});

test("a queue reply and follow-up sent in one write keep the follow-up's result", async () => {
  const { repo, env, readFakeState } = setUp([{ started: true }]);
  env.FAKE_CODEX_ONE_WRITE = "1";
  env.FAKE_CODEX_TURNS_ON_QUEUE = JSON.stringify([
    { message: "First answer." },
    { end: "completed" },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished } = await queueAndFinish(repo, env, null, ["second turn"]);
  assert.equal(finished.status, "failed");
  assert.equal(finished.turnId, "turn_2");
  assert.equal(finished.errorMessage, STREAM_ERROR.message);
  assert.equal(readFakeState().turnStartCount, 1);
});

test("a job finalizing after a confirmed silent completion refuses another queue submission", () => refuseLateQueue("cleanup"));
test("the queue closes before the worker reports a confirmed silent completion", () => refuseLateQueue("lookup"));

async function refuseLateQueue(pauseAt) {
  const dir = makeTempDir();
  const cleanup = path.join(dir, "cleanup");
  const release = path.join(dir, "release");
  const preload = path.join(dir, "hold-cleanup.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import { CodexAppServerClient } from "${new URL("../plugins/codex/scripts/lib/app-server.mjs", import.meta.url)}";
    if (process.argv[2] === "task-worker") {
      const connect = CodexAppServerClient.connect.bind(CodexAppServerClient);
      CodexAppServerClient.connect = async (...args) => {
        const client = await connect(...args);
        const hold = () => {
          fs.writeFileSync(${JSON.stringify(cleanup)}, "");
          const until = Date.now() + 20000;
          const cell = new Int32Array(new SharedArrayBuffer(4));
          while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < until) {
            Atomics.wait(cell, 0, 0, 20);
          }
        };
        const request = client.request.bind(client);
        client.request = (method, ...args) => {
          if (${pauseAt === "cleanup"} && method === "thread/backgroundTerminals/list") hold();
          return request(method, ...args);
        };
        const notify = client.notify.bind(client);
        client.notify = (method, ...args) => {
          if (${pauseAt === "lookup"} && method === "codexCompanion/captureEnded") hold();
          return notify(method, ...args);
        };
        return client;
      };
    }
  `);
  const { repo, env, readFakeState } = setUp([
    { started: true },
    { message: "First answer." },
    { end: "completed", silent: true }
  ]);
  env.NODE_OPTIONS = `--import=${pathToFileURL(preload)}`;
  env.FAKE_CODEX_TURNS_ON_QUEUE = JSON.stringify([{ nextTurn: true }, { end: "failed", error: STREAM_ERROR }]);
  // Have the fake record a background command so cleanup has observable work.
  const jobId = await startQueueableTask(repo, env, ["start the dev server"]);
  let queued;
  try {
    await waitFor(() => fs.existsSync(cleanup), { timeoutMs: 20000 });
    queued = run("node", [SCRIPT, "steer", jobId, "--queue", "too late"], { cwd: repo, env });
  } finally {
    fs.writeFileSync(release, "");
  }
  const finished = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" ? null : job;
  }, { timeoutMs: 20000 });
  assert.equal(finished.status, "completed");
  assert.equal(finished.turnId, "turn_1");
  assert.equal(queued.status, 1, queued.stdout);
  assert.match(queued.stderr, /no longer following|no longer active/);
  assert.equal(readFakeState().queueAdds?.length ?? 0, 0);
  assert.deepEqual(readFakeState().backgroundCleaned, [finished.threadId]);
}

test("a turn ending during a queue retry still waits for the accepted follow-up", async () => {
  const { repo, env, readFakeState } = setUp([{ started: true }]);
  env.FAKE_CODEX_OVERLOAD_ONCE = "thread/queue/add";
  env.FAKE_CODEX_TURNS_ON_OVERLOAD = JSON.stringify([{ message: "First answer." }, { end: "completed" }]);
  env.FAKE_CODEX_TURNS_ON_QUEUE = JSON.stringify([
    { nextTurn: true },
    { message: "Second answer." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished } = await queueAndFinish(repo, env, null, ["second turn"]);
  assert.equal(finished.status, "failed");
  assert.equal(finished.turnId, "turn_2");
  assert.equal(finished.errorMessage, STREAM_ERROR.message);
  assert.equal(readFakeState().queueAdds.length, 1);
  assert.equal(readFakeState().turnStartCount, 1);
});

for (const interrupted of [false, true]) {
  test(interrupted ? "an interruption stops a pending queue retry" : "a refused queue retry releases the failed turn", async () => {
    const { repo, env, readFakeState } = setUp([{ started: true }]);
    env.FAKE_CODEX_OVERLOAD_ONCE = "thread/queue/add";
    env.FAKE_CODEX_TURNS_ON_OVERLOAD = JSON.stringify([
      { message: "First answer." },
      interrupted ? { end: "interrupted" } : { end: "failed", error: STREAM_ERROR }
    ]);
    if (!interrupted) {
      env.FAKE_CODEX_QUEUE_ADD_FAILS = "1";
    }
    const jobId = await startQueueableTask(repo, env);
    const queued = run("node", [SCRIPT, "steer", jobId, "--queue", "do not start"], { cwd: repo, env });
    assert.equal(queued.status, 1, queued.stdout);
    assert.match(queued.stderr, interrupted ? /ended|interrupted|no longer/i : /queue addition refused/);
    const finished = await waitFor(() => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" ? null : job;
    }, { timeoutMs: 10000 });
    assert.equal(finished.status, "failed");
    assert.equal(finished.turnId, "turn_1");
    assert.match(finished.errorMessage, interrupted ? /interrupted/ : /stream disconnected before completion/);
    assert.equal(readFakeState().queueAdds?.length ?? 0, 0);
  });
}

// A 1.5.4 job recorded only its final turn, in both the index and the job file.
function useLegacyTurnRecord(repo, jobId) {
  const index = resolveStateFile(repo);
  const state = JSON.parse(fs.readFileSync(index, "utf8"));
  delete state.jobs.find((job) => job.id === jobId).earlierTurnIds;
  fs.writeFileSync(index, JSON.stringify(state));
  const file = path.join(path.dirname(index), "jobs", jobId + ".json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  delete stored.earlierTurnIds;
  fs.writeFileSync(file, JSON.stringify(stored));
}

test("a resumed task cannot spend a queued message on a replay from its previous job", () => resumeOnReplay(false));
test("a resumed task also filters replays from an older alias history", () => resumeOnReplay(true));
test("resume filters the turn in a finished alias record even when the index write was lost", () => resumeOnReplay(true, true));

async function resumeOnReplay(splitHistory, missedIndex = false) {
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env, readFakeState } = setUp([{ started: true }, { message: "First answer." }, { end: "completed" }]);
  if (splitHistory) env.FAKE_CODEX_TURN_LOOKUP = "error";
  const initial = run("node", [SCRIPT, "task", "--json", PROMPT], { cwd: repo, env });
  assert.equal(initial.status, 0, initial.stderr);
  let legacyIndex;
  let originalIndex;
  if (splitHistory) {
    // Simulate the old alias directory name while keeping the active broker
    // in place. Only the legacy history now knows the previous turn id.
    if (missedIndex) useLegacyTurnRecord(repo, JSON.parse(initial.stdout).jobId);
    const file = resolveStateFile(repo);
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    const legacy = path.join(path.dirname(path.dirname(file)), "old-alias-" + path.basename(path.dirname(file)).slice(-16));
    fs.mkdirSync(legacy);
    if (missedIndex) {
      const job = state.jobs[0];
      fs.mkdirSync(path.join(legacy, "jobs"));
      const name = job.id + ".json";
      fs.copyFileSync(path.join(path.dirname(file), "jobs", name), path.join(legacy, "jobs", name));
      Object.assign(job, { status: "running", pid: deadPid(), turnId: null });
    }
    legacyIndex = path.join(legacy, "state.json");
    originalIndex = JSON.stringify(state);
    fs.writeFileSync(legacyIndex, originalIndex);
    fs.writeFileSync(file, JSON.stringify({ ...state, jobs: [] }));
  }
  fs.writeFileSync(env.FAKE_CODEX_TURN_SCRIPT, JSON.stringify([
    { started: true },
    { waitFor: turnMayEnd },
    ...replayFirstTurn,
    { message: "Second answer." },
    { end: "completed" },
    { nextTurn: true },
    { message: "Third answer." },
    { end: "failed", error: STREAM_ERROR }
  ]));
  const { finished } = await queueAndFinish(repo, env, turnMayEnd, ["third turn"], ["--resume", JSON.parse(initial.stdout).jobId]);
  assert.equal(finished.status, "failed");
  assert.equal(finished.turnId, "turn_3");
  assert.equal(finished.errorMessage, STREAM_ERROR.message);
  assert.equal(readFakeState().turnStartCount, 2);
  if (!splitHistory) assert.equal(readFakeState().turnsListed?.length ?? 0, 0);
  if (missedIndex) assert.match(fs.readFileSync(finished.logFile, "utf8"), /Warning: .*turn history/i);
  if (legacyIndex) assert.equal(fs.readFileSync(legacyIndex, "utf8"), originalIndex);
}

test("a resumed task remembers nonfinal turns of its previous job without recording them again", () => resumeAfterQueuedTurn(false));
test("a replay from before the previous job's final turn cannot hide a queued failure after upgrade", () => resumeAfterQueuedTurn(true));
test("a replay on a later history page cannot hide a queued failure after upgrade", () => resumeAfterQueuedTurn(true, "paged"));
test("an older job's log protects queued turns when the history lookup fails", () => resumeAfterQueuedTurn(true, "error"));
test("an older job's log protects queued turns when the history omits its last turn", () => resumeAfterQueuedTurn(true, "other"));

async function resumeAfterQueuedTurn(legacy, lookup = "") {
  const firstMayEnd = path.join(makeTempDir(), "first-may-end");
  const { repo, env, readFakeState } = setUp([
    { started: true },
    { waitFor: firstMayEnd },
    { end: "completed" },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed" }
  ]);
  env.FAKE_CODEX_TURN_LOOKUP = lookup;
  const first = await queueAndFinish(repo, env, firstMayEnd, ["second turn"]);
  assert.equal(first.finished.status, "completed");
  assert.equal(first.finished.turnId, "turn_2");
  assert.deepEqual(first.finished.earlierTurnIds, ["turn_1"]);
  if (legacy) {
    useLegacyTurnRecord(repo, first.jobId);
    if (lookup !== "error" && lookup !== "other") {
      fs.truncateSync(first.finished.logFile);
    }
  }

  const thirdMayEnd = path.join(makeTempDir(), "third-may-end");
  fs.writeFileSync(env.FAKE_CODEX_TURN_SCRIPT, JSON.stringify([
    { started: true },
    { waitFor: thirdMayEnd },
    ...replayFirstTurn,
    { message: "Third answer." },
    { end: "completed" },
    { nextTurn: true },
    { message: "Fourth answer." },
    { end: "failed", error: STREAM_ERROR }
  ]));
  const resumed = await queueAndFinish(repo, env, thirdMayEnd, ["fourth turn"], ["--resume", first.jobId]);
  assert.equal(resumed.finished.status, "failed");
  assert.equal(resumed.finished.turnId, "turn_4");
  assert.equal(resumed.finished.errorMessage, STREAM_ERROR.message);
  assert.equal(readFakeState().turnStartCount, 2);
  assert.deepEqual(resumed.finished.earlierTurnIds, ["turn_3"]);
  for (const [job, previous] of [[first, legacy ? undefined : ["turn_1"]], [resumed, ["turn_3"]]]) {
    const result = run("node", [SCRIPT, "result", job.jobId, "--json"], { cwd: repo, env });
    assert.deepEqual(JSON.parse(result.stdout).storedJob.earlierTurnIds, previous);
  }
}

for (const missAll of [false, true]) {
  test(`a missed first progress write preserves the turn history at ${missAll ? "completion" : "the next update"}`, async (t) => {
    const repo = makeTempDir();
    const job = { id: "task-missed-first", workspaceRoot: repo, jobClass: "task" };
    const turnHistory = {};
    const update = createJobProgressUpdater(repo, job.id, turnHistory);
    await runTrackedJob(job, async () => {
      update({ threadId: "root" });
      const rename = fs.renameSync;
      t.mock.method(fs, "renameSync", (from, to) => {
        if (path.basename(to) === job.id + ".json") throw new Error("progress write failed");
        return rename(from, to);
      });
      for (const id of ["a", "b"]) {
        assert.throws(() => update({ threadId: "root", turnId: id }), /progress write failed/);
      }
      t.mock.restoreAll();
      if (!missAll) {
        update({ threadId: "root", turnId: "c" });
        assert.deepEqual(readStoredJobOrNull(repo, job.id).earlierTurnIds, ["a", "b"]);
      }
      return { exitStatus: 0, threadId: "root", turnId: "c", payload: {}, rendered: "ok", summary: "ok" };
    }, { turnHistory });
    const state = JSON.parse(fs.readFileSync(resolveStateFile(repo), "utf8"));
    for (const record of [state.jobs[0], readStoredJobOrNull(repo, job.id)]) {
      assert.equal(record.turnId, "c");
      assert.deepEqual(record.earlierTurnIds, ["a", "b"]);
    }
  });
}

test("the final record preserves the previous turn when the last progress write was missed", async () => {
  const repo = makeTempDir();
  const job = { id: "task-missed-progress", workspaceRoot: repo, jobClass: "task" };
  const update = createJobProgressUpdater(repo, job.id);
  await runTrackedJob(job, async () => {
    update({ threadId: "root", turnId: "a" });
    return { exitStatus: 0, threadId: "root", turnId: "b", payload: { rawOutput: "ok" }, rendered: "ok", summary: "ok" };
  });
  const state = JSON.parse(fs.readFileSync(resolveStateFile(repo), "utf8"));
  for (const record of [state.jobs[0], readStoredJobOrNull(repo, job.id)]) {
    assert.equal(record.turnId, "b");
    assert.deepEqual(record.earlierTurnIds, ["a"]);
  }
});

test("turn history follows the current root thread and survives rebuilding a finished job", async () => {
  const repo = makeTempDir();
  const job = { id: "task-turn-history", workspaceRoot: repo, jobClass: "task" };
  const update = createJobProgressUpdater(repo, job.id);
  await runTrackedJob(job, async () => {
    update({ threadId: "old", turnId: "a" });
    update({ threadId: "old", turnId: "b" });
    assert.deepEqual(readStoredJobOrNull(repo, job.id).earlierTurnIds, ["a"]);
    update({ threadId: "new" });
    assert.equal(readStoredJobOrNull(repo, job.id).turnId, null);
    update({ threadId: "new", turnId: "c" });
    update({ threadId: "new", turnId: "c" });
    update({ threadId: "new", turnId: "d" });
    return { exitStatus: 0, threadId: "new", turnId: "d", payload: { rawOutput: "ok" }, rendered: "ok", summary: "ok" };
  });
  const stored = readStoredJobOrNull(repo, job.id);
  assert.deepEqual(pickFinishedJobFields(stored).earlierTurnIds, ["c"]);
});

test("replayed messages between queued turns cannot replace the last answer", async () => {
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env } = setUp([
    { started: true },
    { waitFor: turnMayEnd },
    { message: "First answer." },
    { end: "completed" },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed" },
    { notify: { method: "item/completed", params: {
      threadId: "$thread", turnId: "turn_1",
      item: { type: "agentMessage", id: "msg_1_turn_1", text: "First answer.", phase: "final_answer" }
    } } },
    { nextTurn: true },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished, jobId } = await queueAndFinish(repo, env, turnMayEnd, ["second turn", "third turn"]);
  assert.equal(finished.status, "failed");
  const result = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
  assert.equal(JSON.parse(result.stdout).storedJob.result.earlierOutput, "Second answer.");
});

test("a follow-up queued after the final answer still runs as part of the job", async () => {
  // The turn goes on after its final answer until this file exists: the follow-up is queued while
  // the turn still runs, however long the commands before it take on a busy machine.
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env } = setUp([
    { started: true },
    { message: "First answer." },
    { waitFor: turnMayEnd },
    { end: "completed" },
    // A replay of the first turn cannot consume the follow-up while the job awaits the second.
    { started: true },
    { notify: { method: "turn/completed", params: { threadId: "$thread", turn: { id: "$turn", status: "completed" } } } },
    { wait: 300 },
    { nextTurn: true },
    { message: "Second answer." },
    { end: "completed" }
  ]);
  const launched = run("node", [SCRIPT, "task", "--background", "--json", PROMPT], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const running = await waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.logFile && fs.existsSync(job.logFile) && /First answer\./.test(fs.readFileSync(job.logFile, "utf8")) ? job : null;
    },
    { timeoutMs: 20000 }
  );
  assert.equal(running.status, "running");
  // Well past the quarter second after which the run used to take the turn as over.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const queued = run("node", [SCRIPT, "steer", jobId, "--queue", "one more thing"], { cwd: repo, env });
  assert.equal(queued.status, 0, queued.stderr);
  fs.writeFileSync(turnMayEnd, "");

  const finished = await waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" || job.status === "queued" ? null : job;
    },
    { timeoutMs: 30000 }
  );
  assert.equal(finished.status, "completed");
  const result = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(result.stdout, /^Second answer\.\n/);
});

async function startQueueableTask(repo, env, options = []) {
  const launched = run("node", [SCRIPT, "task", "--background", "--json", ...options, PROMPT], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" && job.turnId ? job : null;
    },
    { timeoutMs: 20000 }
  );
  return jobId;
}

async function queueAndFinish(repo, env, turnMayEnd, messages, options = []) {
  const jobId = await startQueueableTask(repo, env, options);
  for (const message of messages) {
    const queued = run("node", [SCRIPT, "steer", jobId, "--queue", message], { cwd: repo, env });
    assert.equal(queued.status, 0, queued.stderr);
  }
  if (turnMayEnd) {
    fs.writeFileSync(turnMayEnd, "");
  }

  const finished = await waitFor(
    () => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" || job.status === "queued" ? null : job;
    },
    { timeoutMs: 40000 }
  );
  return { finished, jobId };
}

test("a follow-up turn that fails without an answer says so, with the earlier turn's answer", async () => {
  // The first turn answers and ends once this file exists: the follow-up is queued while it runs.
  const turnMayEnd = path.join(makeTempDir(), "turn-may-end");
  const { repo, env } = setUp([
    { started: true },
    { waitFor: turnMayEnd },
    { message: "The parser is fixed." },
    { end: "completed" },
    { wait: 100 },
    { nextTurn: true },
    { wait: 100 },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const { finished, jobId } = await queueAndFinish(repo, env, turnMayEnd, ["also update the docs"]);
  assert.equal(finished.status, "failed");
  assert.equal(finished.errorMessage, "stream disconnected before completion");
  const result = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(
    result.stdout,
    /^stream disconnected before completion\n\nAn earlier turn of this run had answered:\n\nThe parser is fixed\.\n/
  );
  const stored = JSON.parse(run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env }).stdout);
  assert.equal(stored.storedJob.result.rawOutput, "");
  assert.equal(stored.storedJob.result.earlierOutput, "The parser is fixed.");
});

test("a goal run reports its last turn, and a last turn without an answer does not pass off an earlier one", () => {
  const goal = (status) => ({
    method: "thread/goal/updated",
    params: { threadId: "$thread", turnId: "$turn", goal: { threadId: "$thread", objective: PROMPT, status, tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 1 } }
  });
  const { repo, env, readFakeState } = setUp(
    [
      { started: true },
      { message: "Working on it." },
      // The goal is set while the first turn runs, as it is with Codex.
      { wait: 500 },
      { end: "completed" },
      { nextTurn: true },
      { wait: 50 },
      { notify: goal("blocked") },
      { end: "interrupted" }
    ],
    "review-ok"
  );
  const result = run("node", [SCRIPT, "task", "--goal", "--json", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.goalTurns, 2);
  assert.equal(payload.rawOutput, "");
  assert.equal(payload.earlierOutput, "Working on it.");

  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  // The turn Codex ran last, not the one the run started with.
  assert.equal(job.turnId, readFakeState().threads[0].lastTurnId);
  assert.notEqual(job.turnId, readFakeState().lastTurnStart.turnId);
});

test("an earlier turn's delayed completion does not end the last turn of a goal", () => {
  const { repo, env } = setUp([
    { started: true },
    { wait: 300 },
    { end: "completed" },
    { nextTurn: true },
    { notify: { method: "thread/goal/updated", params: { threadId: "$thread", turnId: "$turn", goal: { objective: PROMPT, status: "complete" } } } },
    { notify: { method: "turn/completed", params: { threadId: "$thread", turn: { id: "earlier-turn", status: "completed" } } } },
    { wait: 100 },
    { message: "Final result." },
    { end: "failed", error: STREAM_ERROR }
  ]);
  const result = run("node", [SCRIPT, "task", "--goal", PROMPT], { cwd: repo, env, timeout: 15000 });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /stream disconnected before completion[\s\S]*Final result\./);
});

function checkReplayedGoalTurn(firstEndsEarly) {
  const { repo, env, readFakeState } = setUp([
    { started: true },
    ...(!firstEndsEarly ? [{ wait: 300 }] : []),
    { message: "First answer." },
    { end: "completed" },
    ...(firstEndsEarly ? [{ wait: 300 }] : []),
    { nextTurn: true },
    { message: "Final answer." },
    { notify: { method: "thread/goal/updated", params: { threadId: "$thread", turnId: "$turn", goal: { objective: PROMPT, status: "complete" } } } },
    ...replayFirstTurn,
    { notify: { method: "item/completed", params: {
      threadId: "$thread", turnId: "turn_1",
      item: { type: "agentMessage", id: "msg_1_turn_1", text: "First answer.", phase: "final_answer" }
    } } },
    { end: "failed", error: STREAM_ERROR }
  ]);
  env.FAKE_CODEX_ONE_WRITE = "1";
  const result = run("node", [SCRIPT, "task", "--goal", "--json", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.ok(loadBrokerSession(repo)?.endpoint);
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.turnId, "turn_2");
  assert.equal(payload.goalTurns, 2);
  assert.equal(payload.rawOutput, "Final answer.");
  assert.equal(readJob(repo, env, payload.jobId).errorMessage, STREAM_ERROR.message);
  assert.equal(readFakeState().turnStartCount, 1);
}

test("a replay during a goal turn cannot replace its answer or hide its failure", () => checkReplayedGoalTurn(false));
test("a replay after the first turn ended before goal setup cannot close the new stream", () => checkReplayedGoalTurn(true));

test("a stale goal update after a lost completion cannot end the next turn's stream", () => {
  const complete = (turnId) => ({
    notify: { method: "thread/goal/updated", params: { threadId: "$thread", turnId, goal: { objective: PROMPT, status: "complete" } } }
  });
  const { repo, env } = setUp([
    { started: true },
    { wait: 300 },
    { message: "First answer." },
    { end: "completed", silent: true },
    { nextTurn: true },
    complete("turn_1"),
    { message: "Second answer." },
    { end: "completed" },
    { nextTurn: true },
    { message: "Final answer." },
    complete("$turn"),
    { end: "failed", error: STREAM_ERROR }
  ]);
  const result = run("node", [SCRIPT, "task", "--goal", "--json", PROMPT], { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.goalTurns, 3);
  assert.equal(payload.rawOutput, "Final answer.");
});

test("the parts of an answer Codex sends before its final message are kept, in order", () => {
  const { repo, env } = setUp([
    { started: true },
    { message: "Looking at the parser first.", phase: "commentary" },
    { message: "Part one: the parser drops the last token.", phase: "partial_answer" },
    { message: "Now the tests.", phase: "commentary" },
    { message: "Part two: no test covers an empty input.", phase: "partial_answer" },
    { message: "Both are fixed in src/parser.js." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "Part one: the parser drops the last token.\n\nPart two: no test covers an empty input.\n\nBoth are fixed in src/parser.js.\n"
  );
});

test("a later turn's answer does not carry an earlier turn's parts, and a final answer that repeats a part shows it once", () => {
  const goal = (status) => ({
    method: "thread/goal/updated",
    params: { threadId: "$thread", turnId: "$turn", goal: { threadId: "$thread", objective: PROMPT, status, tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 1 } }
  });
  const { repo, env } = setUp([
    { started: true },
    { message: "From the first turn.", phase: "partial_answer" },
    { message: "First turn done." },
    { wait: 500 },
    { end: "completed" },
    { nextTurn: true },
    { message: "Summary so far.", phase: "partial_answer" },
    { notify: goal("complete") },
    { message: "Summary so far.\n\nAll of it is done." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", "--goal", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Summary so far\.\n\nAll of it is done\.\n/);
  assert.doesNotMatch(result.stdout, /first turn/i);
});

test("an answer keeps distinct partial results even when their text occurs in the final paragraph", () => {
  const repeated = {
    method: "item/completed",
    params: { threadId: "$thread", turnId: "$turn", item: { type: "agentMessage", id: "p1", phase: "partial_answer", text: "FAILED" } }
  };
  const { repo, env } = setUp([
    { started: true },
    { notify: repeated },
    { notify: repeated },
    { message: "Another failure.", phase: "partial_answer" },
    { message: "0 FAILED checks on module Y." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "FAILED\n\nAnother failure.\n\n0 FAILED checks on module Y.\n");
});

test("an auto-review warning without a review id is logged separately from every decision", () => {
  const review = (id, status, riskLevel, rationale, command) => ({
    method: "item/autoApprovalReview/completed",
    params: {
      threadId: "$thread",
      turnId: "$turn",
      startedAtMs: 1,
      completedAtMs: 2,
      reviewId: id,
      targetItemId: null,
      decisionSource: "agent",
      review: { status, riskLevel, userAuthorization: "high", rationale },
      action: { type: "command", source: "shell", command, cwd: "/work" }
    }
  });
  const warning = (message) => ({ method: "guardianWarning", params: { threadId: "$thread", message } });
  const { repo, env } = setUp([
    { started: true },
    { notify: warning("Automatic approval review denied (risk: high): Deletes files outside the workspace.") },
    { notify: review("rev_a", "denied", "high", null, "rm -rf ../other") },
    { notify: review("rev_b", "approved", "low", null, "npm test") },
    // Codex can also send a denial's warning after the decision it belongs to.
    { notify: review("rev_c", "denied", "high", "Pushes to a remote nobody named.", "git push mirror") },
    { notify: warning("Automatic approval review denied (risk: high): Pushes to a remote nobody named.") },
    { notify: review("rev_e", "denied", "medium", null, "other command") },
    { notify: review("rev_d", "approved", "low", "", "npm run lint") },
    { message: "Done." },
    { end: "completed" }
  ]);
  const result = run("node", [SCRIPT, "task", "--write", "--auto-review", "--json", PROMPT], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.autoReviews, [
    {
      status: "denied",
      riskLevel: "high",
      action: "rm -rf ../other",
      rationale: null
    },
    { status: "approved", riskLevel: "low", action: "npm test", rationale: null },
    { status: "denied", riskLevel: "high", action: "git push mirror", rationale: "Pushes to a remote nobody named." },
    { status: "denied", riskLevel: "medium", action: "other command", rationale: null },
    { status: "approved", riskLevel: "low", action: "npm run lint", rationale: null }
  ]);

  // Each warning is in the job's log as its own entry, whichever decision it came with.
  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  const log = fs.readFileSync(job.logFile, "utf8");
  assert.match(log, /Auto-review warning\n[^\n]*Deletes files outside the workspace\./);
  assert.match(log, /Auto-review warning\n[^\n]*Pushes to a remote nobody named\./);
  assert.equal((log.match(/Auto-review warning\n/g) ?? []).length, 2);
});
