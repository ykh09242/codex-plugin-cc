// How the repository's shared Codex runtime is shared: between clients that come and go, between
// jobs that run at once, and between Claude sessions that end at different times.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { PLUGIN_ROOT, SCRIPT, SESSION_HOOK, deadPid, initTaskRepo, readFakeState, resolveStateDirFor, waitFor } from "./runtime-helpers.mjs";
import {
  BROKER_ENDPOINT_ENV,
  CLAUDE_PROCESS_NOTIFICATION,
  CodexAppServerClient,
  RUN_SETTLED_NOTIFICATION,
  isBrokerBusyError,
  isCodexOverloadError,
  requestWithin
} from "../plugins/codex/scripts/lib/app-server.mjs";
import { createBrokerEndpoint, parseBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { runAppServerReview, runAppServerTurn } from "../plugins/codex/scripts/lib/codex.mjs";
import {
  brokerPidToSignal,
  ensureBrokerSession,
  isBrokerProcess,
  loadBrokerSession,
  readBrokerCode,
  runsOutdatedCode,
  saveBrokerSession,
  sendBrokerRetire,
  sendBrokerShutdown,
  waitForBrokerEndpoint
} from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { isProcessAlive, isWorkerInAnotherNamespace, readPidNamespace } from "../plugins/codex/scripts/lib/process.mjs";
import { listJobs, listRuntimeJobs, saveState, upsertJob } from "../plugins/codex/scripts/lib/state.mjs";

const BROKER_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "app-server-broker.mjs");
const BUSY = -32001;

async function startBroker(behavior, extraEnv = {}, extraArgs = []) {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), ...extraEnv };
  const dir = makeTempDir("cxb-");
  const endpoint = createBrokerEndpoint(dir);
  const child = spawn(process.execPath, [BROKER_SCRIPT, "serve", "--endpoint", endpoint, "--cwd", repo, "--pid-file", path.join(dir, "broker.pid"), ...extraArgs], {
    cwd: repo,
    env,
    stdio: "ignore",
    windowsHide: true
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  assert.ok(await waitForBrokerEndpoint(endpoint, 15000), "the broker did not start");
  return {
    repo,
    binDir,
    endpoint,
    exited,
    stop: async () => {
      await sendBrokerShutdown(endpoint);
      // The broker answers first, then closes Codex and removes its pid file: let it go by itself.
      // A kill right after the answer ends it at once on Windows, and the pid file it leaves
      // names a number the system soon gives to another process.
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    }
  };
}

/** A bare JSON-RPC client of the broker: requests resolve with the whole reply, error or not. */
async function openClient(endpoint, { claudePid = null } = {}) {
  const socket = net.createConnection({ path: parseBrokerEndpoint(endpoint).path });
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) {
        continue;
      }
      const message = JSON.parse(line);
      if (message.id !== undefined && !message.method) {
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      } else {
        notifications.push(message);
      }
    }
  });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  // A request that only waits its turn: the broker takes one client's request at a time.
  const requestWhenFree = async (method, params) => {
    for (;;) {
      const reply = await request(method, params);
      if (reply.error?.code !== BUSY) {
        return reply;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const client = {
    socket,
    notifications,
    request,
    requestWhenFree,
    turnCompleted: (threadId) =>
      waitFor(() => notifications.find((message) => message.method === "turn/completed" && message.params.threadId === threadId) ?? null, {
        timeoutMs: 5000
      }),
    notified: (matches) => waitFor(() => notifications.find(matches) ?? null, { timeoutMs: 5000 }),
    startThread: async (cwd) => {
      const reply = await requestWhenFree("thread/start", { cwd });
      assert.ok(reply.result?.thread?.id, JSON.stringify(reply));
      return reply.result.thread.id;
    }
  };
  const initialized = await request("initialize", { clientInfo: { name: "test", title: "test", version: "0" }, capabilities: { experimentalApi: true } });
  assert.ok(initialized.result, JSON.stringify(initialized));
  client.initialized = initialized.result;
  if (claudePid) {
    socket.write(`${JSON.stringify({ method: CLAUDE_PROCESS_NOTIFICATION, params: { pid: claudePid } })}\n`);
  }
  return client;
}

const text = (value) => [{ type: "text", text: value }];

const turnsListedFor = (binDir, threadId) => (readFakeState(binDir).turnsListed ?? []).filter((id) => id === threadId).length;

// Matches the notification in which a turn on `parentThreadId` names `threadId` as its subagent's
// thread. Codex also announces a thread when a client starts it, without a parent, and the
// runtime passes that on to the client only when it arrives together with the answer to the
// start: a wait for any announcement of the thread was over at once on some runs, before the
// turn had named the subagent.
const subagentNamed = (threadId, parentThreadId) => (message) =>
  message.method === "thread/started" && message.params.thread?.id === threadId && message.params.thread.parentThreadId === parentThreadId;

/**
 * A step for a scripted turn that waits until the test calls `goOn`. The runtime notes for a
 * stream what the stream's turn says of its subagents, and it has the stream only once its answer
 * to the turn's start is out. A test that calls `goOn` when it has that answer knows the runtime
 * is past it, which a fixed pause in the script leaves to how busy the machine is.
 */
function scriptGate() {
  const file = path.join(makeTempDir(), "go-on");
  return { step: { waitFor: file }, goOn: () => fs.writeFileSync(file, "") };
}

/**
 * Has the client leave: the way one that was stopped does, or with `settled` the way a run that
 * came to its end does, which says so first. Returns once Codex has told the runtime how the turn
 * of each thread in `asked` stands. The runtime asks for what it does about a thread as that
 * answer comes, so a request that is sent after this returns reaches Codex after it.
 */
async function leaveAndLetTheRuntimeLook(client, binDir, asked, { settled = false } = {}) {
  const before = new Map(asked.map((threadId) => [threadId, turnsListedFor(binDir, threadId)]));
  if (settled) {
    client.socket.end(`${JSON.stringify({ method: RUN_SETTLED_NOTIFICATION, params: {} })}\n`);
  } else {
    client.socket.destroy();
  }
  await waitFor(() => asked.every((threadId) => turnsListedFor(binDir, threadId) > before.get(threadId)));
}

test("the broker answers initialize with every field Codex's own answer has", async () => {
  const broker = await startBroker("review-ok");
  try {
    const client = await openClient(broker.endpoint);
    // Its own name, and the Codex home and platform of the Codex it fronts.
    assert.equal(client.initialized.userAgent, "codex-companion-broker");
    assert.equal(typeof client.initialized.codexHome, "string");
    assert.ok(path.isAbsolute(client.initialized.codexHome), client.initialized.codexHome);
    assert.equal(client.initialized.platformFamily, process.platform === "win32" ? "windows" : "unix");
    assert.match(client.initialized.platformOs, /^(windows|macos|linux)$/);
    client.socket.destroy();
  } finally {
    await broker.stop();
  }
});

test("a client that left before Codex answered its turn start does not take the stream from the next client", async () => {
  const broker = await startBroker("slow-task");
  try {
    const first = await openClient(broker.endpoint);
    const firstThread = await first.startThread(broker.repo);
    void first.request("turn/start", { threadId: firstThread, input: text("answer the start late") });
    await new Promise((resolve) => setTimeout(resolve, 50));
    first.socket.destroy();

    const second = await openClient(broker.endpoint);
    const secondThread = await second.startThread(broker.repo);
    const started = await second.requestWhenFree("turn/start", { threadId: secondThread, input: text("quick work") });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));
    // Codex answers the first client's start now, while the second client's turn runs.
    await second.turnCompleted(secondThread);

    const third = await openClient(broker.endpoint);
    await third.startThread(broker.repo);
    // Nobody is left to follow the turn the first client started: it is stopped.
    await waitFor(() => (readFakeState(broker.binDir).interrupts ?? []).some((entry) => entry.threadId === firstThread));
  } finally {
    await broker.stop();
  }
});

test("the broker refuses a late queue add when no job follows that thread anymore", async () => {
  const releaseFile = path.join(makeTempDir(), "release");
  const broker = await startBroker("queue-task", { FAKE_CODEX_TURN_RELEASE: releaseFile });
  try {
    const owner = await openClient(broker.endpoint);
    const threadId = await owner.startThread(broker.repo);
    const started = await owner.request("turn/start", { threadId, input: text("finish before queueing") });
    assert.ok(started.result?.turn?.id);
    fs.writeFileSync(releaseFile, "");
    await owner.turnCompleted(threadId);
    // The worker may still be saving the end of this run. Its job can look active.
    const other = await openClient(broker.endpoint);
    const late = await other.request("thread/queue/add", { threadId, clientUserMessageId: "late", input: text("do not start") });
    assert.deepEqual(readFakeState(broker.binDir).queueAdds ?? [], []);
    assert.match(late.error?.message ?? "", /no longer following/i);
  } finally {
    await broker.stop();
  }
});

test("a refused queue add does not tell older workers an accepted follow-up was deleted", async (t) => {
  const releaseFile = path.join(makeTempDir(), "release");
  const broker = await startBroker("queue-task", { FAKE_CODEX_TURN_RELEASE: releaseFile });
  t.after(broker.stop);
  const owner = await openClient(broker.endpoint);
  const threadId = await owner.startThread(broker.repo);
  const started = await owner.request("turn/start", { threadId, input: text("first turn") });
  assert.ok(started.result?.turn?.id, JSON.stringify(started));
  const other = await openClient(broker.endpoint);
  const accepted = await other.request("thread/queue/add", { threadId, clientUserMessageId: "accepted", input: text("follow up") });
  assert.ok(accepted.result?.queuedSubmission?.id, JSON.stringify(accepted));
  await owner.notified((message) => message.method === "codexCompanion/followUpQueued");

  // Send malformed input on the raw connection to make Codex explicitly refuse the second add.
  const refused = await other.request("thread/queue/add", { threadId, clientUserMessageId: "refused", input: [null] });
  assert.equal(refused.error?.code, -32000, JSON.stringify(refused));
  assert.equal(refused.error.data?.deliveryUnknown, undefined);
  // A reply on the owner's socket arrives after any notification for the refusal.
  const listed = await owner.request("thread/queue/list", { threadId });
  assert.deepEqual(listed.result?.data.map((item) => item.id), [accepted.result.queuedSubmission.id]);
  const isDrop = (message) => message.method === "codexCompanion/followUpDropped";
  assert.equal(owner.notifications.some(isDrop), false, "the refusal was announced as a deletion");

  const removed = await other.request("thread/queue/delete", { threadId, queuedSubmissionId: accepted.result.queuedSubmission.id });
  assert.equal(removed.result?.deleted, true, JSON.stringify(removed));
  assert.equal((await owner.notified(isDrop)).params.threadId, threadId);
});

test("a turn whose client went away while it ran is stopped, and what was queued behind it is dropped", async () => {
  const releaseFile = path.join(makeTempDir(), "release");
  const broker = await startBroker("queue-task", { FAKE_CODEX_TURN_RELEASE: releaseFile });
  try {
    const owner = await openClient(broker.endpoint);
    const threadId = await owner.startThread(broker.repo);
    const started = await owner.request("turn/start", { threadId, input: text("start the dev server, then long work") });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));
    // A message for after the turn, as /codex:steer --queue adds one.
    const other = await openClient(broker.endpoint);
    const queued = await other.request("thread/queue/add", { threadId, clientUserMessageId: "message-1", input: text("then tidy up") });
    assert.equal(queued.error, undefined, JSON.stringify(queued.error));
    other.socket.destroy();

    // Claude Code stopped the command that followed the turn. Nobody would hear of the turn's end,
    // its job is taken for lost, and /codex:cancel no longer reaches it.
    owner.socket.destroy();
    await waitFor(() => (readFakeState(broker.binDir).interrupts ?? []).length > 0);
    const stopped = readFakeState(broker.binDir);
    assert.deepEqual(stopped.interrupts, [{ threadId, turnId: started.result.turn.id }]);
    // Left queued, the message would start a turn of its own when the thread is resumed.
    assert.deepEqual(stopped.queueDeletes, [queued.result.queuedSubmission.id]);
    // The dev server the turn left running goes with it, as it does with /codex:cancel: the job is
    // recorded as lost, so no later command and no session's end would stop it in this runtime.
    await waitFor(() => (readFakeState(broker.binDir).backgroundCleaned ?? []).length > 0);
    assert.deepEqual(readFakeState(broker.binDir).backgroundCleaned, [threadId]);

    // The runtime takes the next run, and a client that leaves after its turn has ended stops nothing.
    const next = await openClient(broker.endpoint);
    const nextThread = await next.startThread(broker.repo);
    const nextTurn = await next.requestWhenFree("turn/start", { threadId: nextThread, input: text("next work") });
    assert.ok(nextTurn.result?.turn?.id, JSON.stringify(nextTurn));
    fs.writeFileSync(releaseFile, "");
    await next.turnCompleted(nextThread);
    next.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(readFakeState(broker.binDir).interrupts.length, 1);
  } finally {
    await broker.stop();
  }
});

test("a goal whose client went away is paused as its running turn is stopped", async () => {
  const broker = await startBroker("goal-slow");
  try {
    const owner = await openClient(broker.endpoint);
    const threadId = await owner.startThread(broker.repo);
    const started = await owner.request("turn/start", { threadId, input: text("migrate the store") });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));
    const goal = await owner.request("thread/goal/set", { threadId, objective: "migrate the store", status: "active" });
    assert.equal(goal.error, undefined, JSON.stringify(goal.error));

    owner.socket.destroy();
    await waitFor(() => (readFakeState(broker.binDir).interrupts ?? []).length > 0);
    const stopped = readFakeState(broker.binDir);
    // Codex starts an active goal's next turn as soon as one stops: the pause is what ends it.
    assert.equal(stopped.goalSets.at(-1).status, "paused");
    assert.equal(stopped.interrupts[0].threadId, threadId);
  } finally {
    await broker.stop();
  }
});

test("a client that left after a turn whose end Codex never reported has nothing stopped", async () => {
  const broker = await startBroker("with-subagent-no-main-turn-completed");
  try {
    const owner = await openClient(broker.endpoint);
    const threadId = await owner.startThread(broker.repo);
    const started = await owner.request("turn/start", { threadId, input: text("ask the subagent to start the dev server") });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));
    // A run takes such a turn as over once Codex confirms that it no longer runs, and leaves while
    // the broker still has its stream. The broker asks Codex too, rather than stop the turn it saw start.
    await leaveAndLetTheRuntimeLook(owner, broker.binDir, [threadId]);
    const next = await openClient(broker.endpoint);
    const nextThread = await next.startThread(broker.repo);
    assert.ok(nextThread);
    assert.deepEqual(readFakeState(broker.binDir).interrupts ?? [], []);
    // The run settled its background commands itself, and may have kept them (--keep-processes).
    assert.deepEqual(readFakeState(broker.binDir).backgroundCleaned ?? [], []);
  } finally {
    await broker.stop();
  }
});

test("a turn whose client went away takes its subagents' turns and background commands with it", () => checkAbandonedSubagents(false));
test("subagent notifications already in hand when the start is answered belong to that stream too", () => checkAbandonedSubagents(true));

async function checkAbandonedSubagents(early) {
  const scriptFile = path.join(makeTempDir(), "turn-script.json");
  const earlyFile = path.join(makeTempDir(), "early.json");
  fs.writeFileSync(earlyFile, "[]");
  const broker = await startBroker("review-ok", { FAKE_CODEX_TURN_SCRIPT: scriptFile, ...(early ? { FAKE_CODEX_EARLY_TURN_SCRIPT: earlyFile } : {}) });
  try {
    const owner = await openClient(broker.endpoint);
    const threadId = await owner.startThread(broker.repo);
    // The threads below stand for the ones Codex starts for subagents: the test starts them, and
    // the run's turn names them the way Codex does.
    const runUntilStopped = async (thread, work = "") => {
      fs.writeFileSync(scriptFile, JSON.stringify([{ started: true }]));
      const reply = await owner.request("turn/start", { threadId: thread, input: text(`follow the script${work}`) });
      assert.ok(reply.result?.turn?.id, JSON.stringify(reply));
      return reply.result.turn.id;
    };
    const leaveDevServer = async (thread) => {
      const reply = await owner.request("turn/start", { threadId: thread, input: text("start the dev server") });
      assert.ok(reply.result?.turn?.id, JSON.stringify(reply));
      await owner.turnCompleted(thread);
    };
    // A subagent that is at work, with a dev server running.
    const working = await owner.startThread(broker.repo);
    const workingTurn = await runUntilStopped(working, " and start the dev server");
    // One whose turn is over and has left a dev server.
    const done = await owner.startThread(broker.repo);
    await leaveDevServer(done);
    // One that works for the first subagent.
    const nested = await owner.startThread(broker.repo);
    const nestedTurn = await runUntilStopped(nested);
    // And a thread that is nobody's subagent here: another job's, which kept its dev server.
    const unrelated = await owner.startThread(broker.repo);
    await leaveDevServer(unrelated);

    const item = (method, thread, turn, fields) => ({ notify: { method, params: { threadId: thread, turnId: turn, item: fields } } });
    const gate = scriptGate();
    fs.writeFileSync(scriptFile, "[]");
    fs.writeFileSync(
      early ? earlyFile : scriptFile,
      JSON.stringify([
        { started: true },
        ...(early ? [] : [gate.step]),
        // An old turn on this same thread named a different subagent.
        item("item/started", "$thread", "previous-turn", { type: "collabAgentToolCall", receiverThreadIds: [unrelated] }),
        // Codex says of a thread it starts whose subagent it is,
        { notify: { method: "thread/started", params: { thread: { id: working, parentThreadId: "$thread" } } } },
        { notify: { method: "thread/started", params: { thread: { id: unrelated, parentThreadId: null } } } },
        // names the threads a collaboration tool call goes to,
        item("item/completed", "$thread", "$turn", {
          type: "collabAgentToolCall",
          id: "collab_1",
          tool: "spawnAgent",
          status: "completed",
          senderThreadId: "$thread",
          receiverThreadIds: [done],
          prompt: null
        }),
        // and reports what a subagent's own subagent does on that subagent's thread.
        item("item/started", working, workingTurn, { type: "subAgentActivity", id: "activity_1", kind: "started", agentThreadId: nested, agentPath: "/root/working/nested" })
      ])
    );
    const started = await owner.request("turn/start", { threadId, input: text("follow the script") });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));
    if (!early) gate.goOn();
    await owner.notified((message) => message.method === "item/started" && message.params.item?.type === "subAgentActivity");

    // Claude Code stopped the command that followed the turn.
    owner.socket.destroy();
    await waitFor(() => (readFakeState(broker.binDir).backgroundCleaned ?? []).includes(nested));
    const stopped = readFakeState(broker.binDir);
    // The run's own turn first, then the turns its subagents still ran: left alone, those would go
    // on editing files and using Codex for a job that is recorded as lost.
    assert.deepEqual(stopped.interrupts, [
      { threadId, turnId: started.result.turn.id },
      { threadId: working, turnId: workingTurn },
      { threadId: nested, turnId: nestedTurn }
    ]);
    // What the subagents left running in the background goes like what the run's own thread
    // left, whether their turns were over or not. A run that ends in good order looks at every
    // thread it worked with.
    assert.deepEqual(stopped.backgroundCleaned, [threadId, working, done, nested]);
    // The thread nothing tied to the turn keeps its dev server.
    const other = await openClient(broker.endpoint);
    const kept = await other.requestWhenFree("thread/backgroundTerminals/list", { threadId: unrelated });
    assert.deepEqual(
      kept.result?.data?.map((entry) => entry.command),
      ["npm run dev"],
      JSON.stringify(kept)
    );
  } finally {
    await broker.stop();
  }
}

test("a failed turn lookup and another turn's completion do not give up the owner's stream", async () => {
  const scriptFile = path.join(makeTempDir(), "turn-script.json");
  const broker = await startBroker("review-ok", { FAKE_CODEX_TURN_SCRIPT: scriptFile, FAKE_CODEX_TURN_LOOKUP: "error" });
  try {
    const owner = await openClient(broker.endpoint);
    const other = await openClient(broker.endpoint);
    const threadId = await owner.startThread(broker.repo);
    const stale = scriptGate();
    const finish = scriptGate();
    fs.writeFileSync(scriptFile, JSON.stringify([
      { started: true },
      stale.step,
      { notify: { method: "turn/completed", params: { threadId, turn: { id: "previous-turn", status: "completed" } } } },
      finish.step,
      { end: "failed", error: { message: "late failure" } }
    ]));
    const start = await owner.request("turn/start", { threadId, input: text("follow the script") });
    assert.ok(start.result?.turn?.id);
    assert.match((await owner.request("thread/turns/list", { threadId })).error?.message, /turn lookup failed/);
    assert.equal((await other.request("thread/start", { cwd: broker.repo })).error?.code, BUSY);
    stale.goOn();
    await owner.notified((message) => message.method === "turn/completed" && message.params.turn.id === "previous-turn");
    assert.equal((await other.request("thread/start", { cwd: broker.repo })).error?.code, BUSY);
    finish.goOn();
    const final = await owner.notified((message) => message.method === "turn/completed" && message.params.turn.id === start.result.turn.id);
    assert.equal(final.params.turn.status, "failed");
    assert.ok((await other.request("thread/start", { cwd: broker.repo })).result?.thread?.id);
  } finally {
    await broker.stop();
  }
});

// A run whose own turn Codex ended without saying so, and the subagents that turn named. The
// broker still has the run's stream when the run's client leaves, and what it finds running
// tells it how the client left.
async function startRunThatEndsUnreported(owner, broker, scriptFile, subagents, work = "") {
  const threadId = await owner.startThread(broker.repo);
  const gate = scriptGate();
  fs.writeFileSync(
    scriptFile,
    JSON.stringify([
      { started: true },
      // Past the answer to the turn's start: the broker notes what a stream is told, and it has
      // the stream only once that answer is out.
      gate.step,
      ...subagents.map((id) => ({ notify: { method: "thread/started", params: { thread: { id, parentThreadId: "$thread" } } } })),
      { message: "done" },
      { end: "completed", silent: true }
    ])
  );
  const started = await owner.request("turn/start", { threadId, input: text(`follow the script${work}`) });
  assert.ok(started.result?.turn?.id, JSON.stringify(started));
  gate.goOn();
  await owner.notified(subagentNamed(subagents.at(-1), threadId));
  // Codex has the turn down as over, and has not said so.
  await waitFor(async () => {
    const turns = await owner.request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc" });
    return turns.result?.data?.[0]?.status === "completed";
  });
  return threadId;
}

const backgroundCommands = async (client, threadId) =>
  (await client.requestWhenFree("thread/backgroundTerminals/list", { threadId })).result?.data?.map((entry) => entry.command);

test("a run that came to its end has its subagents left as it left them, also one whose turn still runs", async () => {
  const scriptFile = path.join(makeTempDir(), "turn-script.json");
  const broker = await startBroker("review-ok", { FAKE_CODEX_TURN_SCRIPT: scriptFile });
  try {
    const owner = await openClient(broker.endpoint);
    // A subagent that was given more work: a later turn on its thread, which a run does not wait
    // for, with a dev server that the run kept (--keep-processes).
    const working = await owner.startThread(broker.repo);
    fs.writeFileSync(scriptFile, JSON.stringify([{ started: true }]));
    const workingStart = await owner.request("turn/start", { threadId: working, input: text("follow the script and start the dev server") });
    assert.ok(workingStart.result?.turn?.id, JSON.stringify(workingStart));
    const threadId = await startRunThatEndsUnreported(owner, broker, scriptFile, [working]);

    // The run asked Codex, heard that its turn is over, settled what it left, said so and went.
    await leaveAndLetTheRuntimeLook(owner, broker.binDir, [threadId], { settled: true });
    const other = await openClient(broker.endpoint);
    assert.deepEqual(await backgroundCommands(other, working), ["npm run dev"]);
    const state = readFakeState(broker.binDir);
    // The runtime does not take the subagent's turn for one the run was stopped while waiting
    // for: it does not ask about it, and the job's report of a kept dev server stays true.
    assert.equal(turnsListedFor(broker.binDir, working), 0);
    assert.deepEqual(state.interrupts ?? [], []);
    assert.deepEqual(state.backgroundCleaned ?? [], []);
  } finally {
    await broker.stop();
  }
});

test("a client that does not say how it left has the threads of subagents whose turns are over left alone", async () => {
  const scriptFile = path.join(makeTempDir(), "turn-script.json");
  const broker = await startBroker("review-ok", { FAKE_CODEX_TURN_SCRIPT: scriptFile });
  try {
    const owner = await openClient(broker.endpoint);
    // A subagent whose turn is over, with a dev server that the run kept (--keep-processes).
    const done = await owner.startThread(broker.repo);
    const left = await owner.request("turn/start", { threadId: done, input: text("start the dev server") });
    assert.ok(left.result?.turn?.id, JSON.stringify(left));
    await owner.turnCompleted(done);
    await startRunThatEndsUnreported(owner, broker, scriptFile, [done]);

    // A client of a plugin from before the notice, which left in good order all the same.
    await leaveAndLetTheRuntimeLook(owner, broker.binDir, [done]);
    assert.deepEqual(await backgroundCommands(await openClient(broker.endpoint), done), ["npm run dev"]);
    const state = readFakeState(broker.binDir);
    assert.deepEqual(state.interrupts ?? [], []);
    assert.deepEqual(state.backgroundCleaned ?? [], []);
  } finally {
    await broker.stop();
  }
});

test("a subagent's turn that still runs is stopped though the turn it worked for had ended unreported", async () => {
  const scriptFile = path.join(makeTempDir(), "turn-script.json");
  const broker = await startBroker("review-ok", { FAKE_CODEX_TURN_SCRIPT: scriptFile });
  try {
    const owner = await openClient(broker.endpoint);
    // A subagent that is at work, with a dev server running.
    const working = await owner.startThread(broker.repo);
    fs.writeFileSync(scriptFile, JSON.stringify([{ started: true }]));
    const workingStart = await owner.request("turn/start", { threadId: working, input: text("follow the script and start the dev server") });
    assert.ok(workingStart.result?.turn?.id, JSON.stringify(workingStart));
    // And one whose turn is over, which left a dev server.
    const done = await owner.startThread(broker.repo);
    const left = await owner.request("turn/start", { threadId: done, input: text("start the dev server") });
    assert.ok(left.result?.turn?.id, JSON.stringify(left));
    await owner.turnCompleted(done);
    const threadId = await startRunThatEndsUnreported(owner, broker, scriptFile, [working, done], " and start the dev server");

    // A run takes such a turn as over only once the subagent turns it follows have ended. This one
    // was still waiting for the first subagent when Claude Code stopped its command.
    await leaveAndLetTheRuntimeLook(owner, broker.binDir, [done]);
    // What the turns that were over left is not touched: a run that ended in good order with a
    // client from before the notice looks the same from here, and may have kept those commands.
    const other = await openClient(broker.endpoint);
    assert.deepEqual(await backgroundCommands(other, threadId), ["npm run dev"]);
    assert.deepEqual(await backgroundCommands(other, done), ["npm run dev"]);
    const stopped = readFakeState(broker.binDir);
    // Left alone, the subagent would go on editing files and using Codex for a job that is
    // recorded as lost, and its dev server would stay with it.
    assert.deepEqual(stopped.interrupts, [{ threadId: working, turnId: workingStart.result.turn.id }]);
    assert.deepEqual(stopped.backgroundCleaned, [working]);
  } finally {
    await broker.stop();
  }
});

test("a turn that Codex says is running only after the runtime stopped waiting is stopped when it says so", async () => {
  const scriptFile = path.join(makeTempDir(), "turn-script.json");
  // Codex takes half a second to list a thread's turns here, and the runtime waits a fifth of that.
  const broker = await startBroker("review-ok", { FAKE_CODEX_TURN_SCRIPT: scriptFile, FAKE_CODEX_SLOW_TURNS_LIST: "500" }, ["--answer-wait-ms", "100"]);
  try {
    const owner = await openClient(broker.endpoint);
    // A subagent whose turn is over, which left a dev server.
    const done = await owner.startThread(broker.repo);
    const left = await owner.request("turn/start", { threadId: done, input: text("start the dev server") });
    assert.ok(left.result?.turn?.id, JSON.stringify(left));
    await owner.turnCompleted(done);
    const threadId = await owner.startThread(broker.repo);
    const gate = scriptGate();
    fs.writeFileSync(
      scriptFile,
      JSON.stringify([{ started: true }, gate.step, { notify: { method: "thread/started", params: { thread: { id: done, parentThreadId: "$thread" } } } }])
    );
    const started = await owner.request("turn/start", { threadId, input: text("follow the script and start the dev server") });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));
    gate.goOn();
    await owner.notified(subagentNamed(done, threadId));

    // Claude Code stopped the command that followed the turn, which goes on running.
    owner.socket.destroy();
    // Dropped, the late answer left the turn at work for a job that is recorded as lost.
    await waitFor(() => (readFakeState(broker.binDir).backgroundCleaned ?? []).includes(done));
    const stopped = readFakeState(broker.binDir);
    assert.deepEqual(stopped.interrupts, [{ threadId, turnId: started.result.turn.id }]);
    // Its dev server goes with it, and so does the one its subagent left, as when Codex answers in time.
    assert.deepEqual(stopped.backgroundCleaned, [threadId, done]);
  } finally {
    await broker.stop();
  }
});

test("what a later run started on the thread is not stopped for the client that left it before", async () => {
  const scriptFile = path.join(makeTempDir(), "turn-script.json");
  // Codex is slow to say how the thread's turn stands: by then the next run has a turn there.
  const broker = await startBroker("review-ok", { FAKE_CODEX_TURN_SCRIPT: scriptFile, FAKE_CODEX_SLOW_TURNS_LIST: "1500" });
  try {
    const owner = await openClient(broker.endpoint);
    const threadId = await owner.startThread(broker.repo);
    fs.writeFileSync(scriptFile, JSON.stringify([{ started: true }, { message: "done" }, { end: "completed", silent: true }]));
    const first = await owner.request("turn/start", { threadId, input: text("follow the script") });
    assert.ok(first.result?.turn?.id, JSON.stringify(first));
    await owner.notified((message) => message.method === "item/completed" && message.params.threadId === threadId);
    // The run's turn is over, which Codex did not say, and its client is gone without a word.
    owner.socket.destroy();

    // The next run resumes the thread at once, as `--resume` does, and its turn starts a dev server.
    const next = await openClient(broker.endpoint);
    fs.writeFileSync(scriptFile, JSON.stringify([{ started: true }]));
    const second = await next.requestWhenFree("turn/start", { threadId, input: text("follow the script and start the dev server") });
    assert.ok(second.result?.turn?.id, JSON.stringify(second));
    assert.equal(turnsListedFor(broker.binDir, threadId), 0, "Codex answered before the next run's turn had started");

    // Codex now tells the runtime that a turn runs on the thread: the next run's.
    await waitFor(() => turnsListedFor(broker.binDir, threadId) > 0);
    const other = await openClient(broker.endpoint);
    assert.deepEqual(await backgroundCommands(other, threadId), ["npm run dev"]);
    const state = readFakeState(broker.binDir);
    assert.deepEqual(state.interrupts ?? [], []);
    assert.deepEqual(state.backgroundCleaned ?? [], []);
  } finally {
    await broker.stop();
  }
});

test("a queued message that Codex will not remove does not keep the ones after it on the thread", async () => {
  const releaseFile = path.join(makeTempDir(), "release");
  const broker = await startBroker("queue-task", { FAKE_CODEX_TURN_RELEASE: releaseFile, FAKE_CODEX_QUEUE_DELETE_REFUSES_FIRST: "1" });
  try {
    const owner = await openClient(broker.endpoint);
    const threadId = await owner.startThread(broker.repo);
    const started = await owner.request("turn/start", { threadId, input: text("long work") });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));
    // Two messages for after the turn, as /codex:steer --queue adds them.
    const other = await openClient(broker.endpoint);
    const first = await other.request("thread/queue/add", { threadId, clientUserMessageId: "message-1", input: text("then tidy up") });
    const second = await other.request("thread/queue/add", { threadId, clientUserMessageId: "message-2", input: text("then run the tests") });
    assert.equal(first.error ?? second.error, undefined, JSON.stringify([first.error, second.error]));
    other.socket.destroy();

    owner.socket.destroy();
    await waitFor(() => (readFakeState(broker.binDir).interrupts ?? []).length > 0);
    const stopped = readFakeState(broker.binDir);
    // Codex turned the first removal down. The second message is taken off all the same: left
    // queued, it would start a turn of its own when the thread is resumed.
    assert.deepEqual(stopped.queueDeletes, [second.result.queuedSubmission.id]);
    assert.deepEqual(stopped.interrupts, [{ threadId, turnId: started.result.turn.id }]);
  } finally {
    await broker.stop();
  }
});

test("a request that is not answered is waited for no longer than its caller allows", async () => {
  const sent = [];
  const client = (answer) => ({
    request: (method, params) => {
      sent.push({ method, params });
      return answer();
    }
  });
  // The request goes out, and the caller is free again when its time is up.
  const startedAt = Date.now();
  await assert.rejects(
    requestWithin(client(() => new Promise(() => {})), "turn/interrupt", { threadId: "thr_1" }, 60),
    /Codex did not answer turn\/interrupt within 60 ms\./
  );
  assert.ok(Date.now() - startedAt < 2000);
  assert.deepEqual(sent, [{ method: "turn/interrupt", params: { threadId: "thr_1" } }]);
  // An answer or a refusal that comes in time is passed on as it is, also from a request that
  // fails before it is sent.
  assert.deepEqual(await requestWithin(client(async () => ({ ok: true })), "thread/turns/list", {}, 5000), { ok: true });
  await assert.rejects(requestWithin(client(async () => Promise.reject(new Error("refused"))), "thread/turns/list", {}, 5000), /refused/);
  await assert.rejects(
    requestWithin(
      client(() => {
        throw new Error("closed");
      }),
      "thread/turns/list",
      {},
      5000
    ),
    /closed/
  );

  // An answer that comes after the wait goes to the caller that still has something to do with
  // it, and one that came in time does not.
  const late = [];
  let answerNow;
  const slow = client(() => new Promise((resolve) => (answerNow = resolve)));
  await assert.rejects(requestWithin(slow, "thread/turns/list", {}, 30, (answer) => late.push(answer)), /within 30 ms/);
  answerNow({ data: [{ id: "turn_1", status: "inProgress" }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(late, [{ data: [{ id: "turn_1", status: "inProgress" }] }]);
  assert.deepEqual(await requestWithin(client(async () => ({ ok: true })), "thread/turns/list", {}, 5000, (answer) => late.push(answer)), { ok: true });
  assert.equal(late.length, 1);
  // A refusal that comes late is nobody's, and what the caller's own handling throws stays there.
  let refuseNow;
  const refusing = client(() => new Promise((_resolve, reject) => (refuseNow = reject)));
  await assert.rejects(requestWithin(refusing, "thread/turns/list", {}, 30, (answer) => late.push(answer)), /within 30 ms/);
  refuseNow(new Error("refused"));
  await assert.rejects(
    requestWithin(slow, "thread/turns/list", {}, 30, () => {
      throw new Error("the caller's own mistake");
    }),
    /within 30 ms/
  );
  answerNow({ data: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late.length, 1);
});

test("a run that just ended can list and stop its background commands while the next run's turn streams", async () => {
  const broker = await startBroker("slow-task");
  try {
    const ended = await openClient(broker.endpoint);
    const endedThread = await ended.startThread(broker.repo);
    await ended.request("turn/start", { threadId: endedThread, input: text("start the dev server") });
    await ended.turnCompleted(endedThread);

    const next = await openClient(broker.endpoint);
    const nextThread = await next.startThread(broker.repo);
    const started = await next.requestWhenFree("turn/start", { threadId: nextThread, input: text("next work") });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));

    const listed = await ended.request("thread/backgroundTerminals/list", { threadId: endedThread });
    assert.equal(listed.error, undefined, JSON.stringify(listed.error));
    assert.deepEqual(listed.result.data.map((entry) => entry.command), ["npm run dev"]);
    const cleaned = await ended.request("thread/backgroundTerminals/clean", { threadId: endedThread });
    assert.equal(cleaned.error, undefined, JSON.stringify(cleaned.error));
    await next.turnCompleted(nextThread);
  } finally {
    await broker.stop();
  }
});

test("the broker says a refusal is its own, and Codex's overload is not taken for it", async () => {
  const broker = await startBroker("slow-task");
  try {
    const holder = await openClient(broker.endpoint);
    const thread = await holder.startThread(broker.repo);
    await holder.request("turn/start", { threadId: thread, input: text("work") });
    const other = await openClient(broker.endpoint);
    const refused = await other.request("thread/start", { cwd: broker.repo });
    assert.equal(refused.error?.code, BUSY);
    assert.deepEqual(refused.error.data, { source: "codex-companion-broker", reason: "busy" });
    await holder.turnCompleted(thread);
  } finally {
    await broker.stop();
  }

  const asError = (error) => ({ rpcCode: error.code, data: error });
  assert.equal(isBrokerBusyError(asError({ code: BUSY, message: "Shared Codex broker is busy.", data: { source: "codex-companion-broker", reason: "busy" } })), true);
  // A broker of an older plugin version, still running in this session.
  assert.equal(isBrokerBusyError(asError({ code: BUSY, message: "Shared Codex broker is busy." })), true);
  const overload = asError({ code: BUSY, message: "Server overloaded; retry later." });
  assert.equal(isBrokerBusyError(overload), false);
  assert.equal(isCodexOverloadError(overload), true);
  assert.equal(isCodexOverloadError(asError({ code: -32000, message: "nope" })), false);
});

test("a Codex that is overloaded for a moment is asked again instead of the run starting a second time", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "goal-run");
  // Codex has accepted the turn when it turns the goal away.
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir(), FAKE_CODEX_OVERLOAD_ONCE: "thread/goal/set" };

  const result = run("node", [SCRIPT, "task", "--goal", "ship the parser fix"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Goal: Codex marked the goal complete/);

  const state = readFakeState(binDir);
  assert.equal(state.overloads, 1);
  assert.equal(state.turnStartCount, 1, "the turn was started again");
  assert.equal(state.appServerStarts, 1, "the run was moved to a second Codex");
  assert.equal(state.goalSets.length, 1);
});

test("connecting gives up when the runtime takes the connection and never answers", { timeout: 15000 }, async () => {
  const endpoint = createBrokerEndpoint(makeTempDir("cxb-"));
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(parseBrokerEndpoint(endpoint).path, resolve));
  try {
    const started = Date.now();
    const outcome = await Promise.race([
      CodexAppServerClient.connect(process.cwd(), { brokerEndpoint: endpoint, connectTimeoutMs: 100 }).then(
        () => "connected",
        (error) => error
      ),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 3000))
    ]);
    assert.equal(outcome?.code, "ETIMEDOUT", String(outcome));
    assert.equal(outcome.transport, "broker");
    assert.equal(outcome.turnAccepted, false);
    assert.ok(Date.now() - started < 2500);
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
  }
});

for (const explicit of [false, true]) {
  test(`a silent ${explicit ? "configured" : "discovered"} broker falls back to one direct turn`, async (t) => {
    const repo = initTaskRepo();
    const binDir = makeTempDir();
    installFakeCodex(binDir, "review-ok");
    const stub = await startScriptedRuntime(() => null);
    t.after(stub.close);
    saveBrokerSession(repo, { endpoint: stub.endpoint, pid: process.pid });
    const env = buildEnv(binDir);
    if (explicit) env[BROKER_ENDPOINT_ENV] = stub.endpoint;
    const connect = CodexAppServerClient.connect;
    t.mock.method(CodexAppServerClient, "connect", (cwd, options) => connect(cwd, { ...options, env, connectTimeoutMs: 250 }));
    await runAppServerTurn(repo, { prompt: "work" });
    assert.deepEqual(stub.methods(), ["initialize"]);
    const state = readFakeState(binDir);
    assert.equal(state.appServerStarts, 1);
    assert.equal(state.turnStartCount, 1);
  });
}

for (const method of ["turn/start", "review/start"]) {
  test(`a timeout that loses the ${method} reply does not repeat the run directly`, async (t) => {
    const broker = await startBroker("review-ok");
    t.after(broker.stop);
    saveBrokerSession(broker.repo, { endpoint: broker.endpoint, pid: process.pid });
    const connect = CodexAppServerClient.connect;
    t.mock.method(CodexAppServerClient, "connect", async (cwd, options) => {
      const client = await connect(cwd, { ...options, env: buildEnv(broker.binDir) });
      if (client.transport === "broker") {
        // Codex has acted on the request, but the reply never reaches the request handler.
        const handleLine = client.handleLine.bind(client);
        t.mock.method(client, "handleLine", (line) => {
          if (JSON.parse(line).result?.turn) {
            client.socket.destroy(Object.assign(new Error("lost start reply"), { code: "ETIMEDOUT" }));
            return;
          }
          handleLine(line);
        });
      }
      return client;
    });
    const outcome = await (method === "turn/start"
      ? runAppServerTurn(broker.repo, { prompt: "work", sandbox: "workspace-write" })
      : runAppServerReview(broker.repo, { target: { type: "uncommittedChanges" } })).catch((error) => error);
    const state = readFakeState(broker.binDir);
    assert.equal(state.nextTurnId, 2, "only turn_1 should have started");
    assert.equal(state.appServerStarts, 1);
    assert.equal(outcome.code, "ETIMEDOUT");
  });
}

test("an explicit busy refusal of review/start allows direct fallback and overload retry", async (t) => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  const stub = await startScriptedRuntime(({ method }) => {
    if (method === "review/start") {
      return { error: { code: BUSY, message: "Shared Codex broker is busy.", data: { source: "codex-companion-broker", reason: "busy" } } };
    }
    if (method === "thread/start") return { result: { thread: { id: "thr_review" } } };
    if (method === "model/list") return { result: { data: [], nextCursor: null } };
    return { result: {} };
  });
  t.after(stub.close);
  saveBrokerSession(repo, { endpoint: stub.endpoint, pid: process.pid });
  const env = { ...buildEnv(binDir), [BROKER_ENDPOINT_ENV]: stub.endpoint, FAKE_CODEX_OVERLOAD_ONCE: "review/start" };
  const connect = CodexAppServerClient.connect;
  t.mock.method(CodexAppServerClient, "connect", (cwd, options) => connect(cwd, { ...options, env }));
  const result = await runAppServerReview(repo, { target: { type: "uncommittedChanges" } });
  assert.equal(result.status, 0);
  assert.equal(stub.methods().filter((method) => method === "review/start").length, 1);
  const state = readFakeState(binDir);
  assert.equal(state.overloads, 1);
  assert.equal(state.appServerStarts, 1);
  assert.equal(result.turnId, "turn_1");
});

test("a timeout after the broker accepted a turn does not start another turn", async (t) => {
  const broker = await startBroker("review-ok");
  t.after(broker.stop);
  saveBrokerSession(broker.repo, { endpoint: broker.endpoint, pid: process.pid });
  const connect = CodexAppServerClient.connect;
  const attempts = [];
  t.mock.method(CodexAppServerClient, "connect", async (cwd, options) => {
    const client = await connect(cwd, { ...options, env: buildEnv(broker.binDir) });
    attempts.push(client.transport);
    const request = client.request.bind(client);
    t.mock.method(client, "request", async (method, params) => {
      const result = await request(method, params);
      if (method === "turn/start") {
        assert.equal(client.turnAccepted, true);
        throw Object.assign(new Error("late timeout"), { code: "ETIMEDOUT" });
      }
      return result;
    });
    return client;
  });
  await assert.rejects(runAppServerTurn(broker.repo, { prompt: "work" }), /late timeout/);
  assert.deepEqual(attempts, ["broker"]);
  assert.equal(readFakeState(broker.binDir).turnStartCount, 1);
});

function endSession(repo, env, sessionId) {
  const ended = run("node", [SESSION_HOOK, "SessionEnd"], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo, session_id: sessionId })
  });
  assert.equal(ended.status, 0, ended.stderr);
}

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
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

async function endpointGone(endpoint) {
  await waitFor(async () => !(await waitForBrokerEndpoint(endpoint, 150)), { timeoutMs: 10000 });
}

function setUpSessions(behavior = "interruptible-long-task") {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const base = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };
  return {
    repo,
    binDir,
    base,
    envA: { ...base, CODEX_COMPANION_SESSION_ID: "sess-a" },
    envB: { ...base, CODEX_COMPANION_SESSION_ID: "sess-b" },
    brokerFile: path.join(resolveStateDirFor(repo, base), "broker.json")
  };
}

test("a session's end does not stop whatever process has a gone runtime's process id by now", async () => {
  const { repo, base, brokerFile } = setUpSessions();
  // The runtime crashed some time ago, leaving its record; the system gave its number away since.
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const sessionDir = makeTempDir("cxb-");
  fs.mkdirSync(path.dirname(brokerFile), { recursive: true });
  fs.writeFileSync(
    brokerFile,
    JSON.stringify({
      endpoint: createBrokerEndpoint(sessionDir),
      pidFile: path.join(sessionDir, "broker.pid"),
      logFile: path.join(sessionDir, "broker.log"),
      sessionDir,
      pid: bystander.pid
    })
  );
  try {
    endSession(repo, base, "sess-a");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(bystander.exitCode, null);
    assert.equal(bystander.signalCode, null);
    assert.ok(isProcessAlive(bystander.pid));
    assert.equal(fs.existsSync(brokerFile), false);
  } finally {
    bystander.kill("SIGKILL");
  }
});

test("a process is the runtime only when its command line is the broker serving that endpoint", () => {
  const endpoint = "unix:/tmp/cxc-1/broker.sock";
  const seen = (commandLine, platform = "linux") => ({ platform, runPs: () => commandLine });
  assert.equal(isBrokerProcess(123, endpoint, seen(`node /p/scripts/app-server-broker.mjs serve --endpoint ${endpoint} --cwd /r`)), true);
  assert.equal(isBrokerProcess(123, endpoint, seen("node /p/scripts/app-server-broker.mjs serve --endpoint unix:/tmp/cxc-2/broker.sock")), false);
  assert.equal(isBrokerProcess(123, endpoint, seen("vim notes.txt")), false);
  assert.equal(isBrokerProcess(123, endpoint, seen("")), false);
  assert.equal(isBrokerProcess(123, endpoint, seen(`node app-server-broker.mjs serve --endpoint ${endpoint}`, "win32")), false);
  assert.equal(isBrokerProcess(Number.NaN, endpoint, seen(`node app-server-broker.mjs serve --endpoint ${endpoint}`)), false);
});

test("a runtime's recorded process id is signalled only where it is known to be the runtime's", () => {
  const session = { endpoint: "unix:/tmp/cxc-1/broker.sock", pid: 4242 };
  const here = { isElsewhere: () => false };
  const asked = [];
  const looksLike = (answer) => (pid, endpoint) => {
    asked.push([pid, endpoint]);
    return answer;
  };
  // Something answers at its endpoint: the runtime runs, and its command line is not asked for.
  assert.equal(brokerPidToSignal(session, { ...here, connected: true, isBroker: looksLike(false) }), 4242);
  assert.deepEqual(asked, []);
  // Nothing answers there: the process with the number has to look like the runtime.
  assert.equal(brokerPidToSignal(session, { ...here, connected: false, isBroker: looksLike(true) }), 4242);
  assert.equal(brokerPidToSignal(session, { ...here, connected: false, isBroker: looksLike(false) }), null);
  assert.deepEqual(asked, [
    [4242, session.endpoint],
    [4242, session.endpoint]
  ]);

  // A runtime that a command started in another process namespace (the one Claude Code runs a
  // Bash command in while it scrubs its environment, a container's) recorded a number of that
  // namespace. Here the number is another process's or nobody's, whoever answers at the
  // endpoint: a session's end that signalled it stopped a process that is not the runtime.
  const recorded = { ...session, pidNamespace: "pid:[4026532281]" };
  const seenFrom = (pidNamespace) => ({
    isElsewhere: (identity) => isWorkerInAnotherNamespace(identity, { platform: "linux", readLink: () => pidNamespace })
  });
  assert.equal(brokerPidToSignal(recorded, { ...seenFrom("pid:[4026531836]"), connected: true, isBroker: looksLike(true) }), null);
  assert.equal(brokerPidToSignal(recorded, { ...seenFrom("pid:[4026531836]"), connected: false, isBroker: looksLike(true) }), null);
  assert.equal(asked.length, 2);
  // From its own namespace it is signalled like any other.
  assert.equal(brokerPidToSignal(recorded, { ...seenFrom("pid:[4026532281]"), connected: true }), 4242);
  // A record without a namespace (an earlier version's, a system that has none) is as before.
  assert.equal(brokerPidToSignal(session, { ...seenFrom("pid:[4026531836]"), connected: true }), 4242);
  // No number, no signal.
  assert.equal(brokerPidToSignal({ ...session, pid: null }, { ...here, connected: true }), null);
  assert.equal(brokerPidToSignal(null, { ...here, connected: true }), null);
});

test("a runtime that no longer answers at its socket is still stopped by its session's end", { skip: process.platform === "win32" }, async () => {
  const { repo, base, envA, brokerFile } = setUpSessions("task-ok");
  const result = run("node", [SCRIPT, "task", "--json", "hello"], { cwd: repo, env: envA });
  assert.equal(result.status, 0, result.stderr);
  const broker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));
  assert.ok(isProcessAlive(broker.pid));
  // A temp folder cleaner took the socket file; the process is still there.
  fs.rmSync(parseBrokerEndpoint(broker.endpoint).path, { force: true });

  endSession(repo, base, "sess-a");
  await waitFor(() => !isProcessAlive(broker.pid), { timeoutMs: 10000 });
});

function keepDevServer(repo, env) {
  const result = run("node", [SCRIPT, "task", "--write", "--keep-processes", "--json", "start the dev server and finish at once"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.backgroundProcesses.running.map((entry) => entry.command), ["npm run dev"]);
  return payload;
}

const cleanedThreads = (binDir) => readFakeState(binDir).backgroundCleaned ?? [];

/** The dev server of a thread exited, or was stopped by hand: Codex no longer lists it. */
function endDevServer(binDir, threadId) {
  const statePath = path.join(binDir, "fake-codex-state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.threads.find((thread) => thread.id === threadId).backgroundTerminals = [];
  fs.writeFileSync(statePath, JSON.stringify(state));
}

test("resuming another session's thread cannot stop its kept commands", () => {
  const { repo, binDir, base, envA, envB } = setUpSessions();
  try {
    const kept = keepDevServer(repo, envA);
    const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env: envA }).stdout).latestFinished;
    const runFromB = (mode) => run("node", [SCRIPT, "task", mode, job.id, "--json", "check and finish at once"], { cwd: repo, env: envB });
    const conflict = runFromB("--resume");
    assert.equal(conflict.status, 1, conflict.stdout);
    assert.match(conflict.stderr, /another session.*--fork/i);
    assert.equal(readFakeState(binDir).lastThreadResume, undefined);
    const fork = runFromB("--fork");
    assert.equal(fork.status, 0, fork.stderr);
    assert.notEqual(JSON.parse(fork.stdout).threadId, kept.threadId);
    assert.ok(!cleanedThreads(binDir).includes(kept.threadId));
    endSession(repo, base, "sess-b");
    assert.ok(!cleanedThreads(binDir).includes(kept.threadId));
    endDevServer(binDir, kept.threadId);
    const retry = run("node", [
      SCRIPT, "task", "--resume", job.id, "--keep-processes", "--write", "--json", "start the dev server and finish at once"
    ], { cwd: repo, env: envB });
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(JSON.parse(retry.stdout).threadId, kept.threadId);
    assert.equal(JSON.parse(retry.stdout).backgroundProcesses.running.length, 1);
    endSession(repo, base, "sess-a");
    assert.ok(!cleanedThreads(binDir).includes(kept.threadId), "A stopped B's replacement server");
    assert.equal(readFakeState(binDir).threads.find((thread) => thread.id === kept.threadId).backgroundTerminals.length, 1);
  } finally {
    endSession(repo, base, "sess-b");
    endSession(repo, base, "sess-a");
  }
});

test("a resume protects a kept command running only on another session's child thread", async () => {
  const { repo, binDir, base, envA, envB, brokerFile } = setUpSessions();
  try {
    const parent = keepDevServer(repo, envA);
    endDevServer(binDir, parent.threadId);
    const child = await leaveDevServerRunning(JSON.parse(fs.readFileSync(brokerFile, "utf8")).endpoint, repo, "start the dev server and finish at once");
    const dir = resolveStateDirFor(repo, base);
    const file = path.join(dir, "state.json");
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    const job = state.jobs.find((item) => item.threadId === parent.threadId);
    job.keptProcessThreads = [child];
    fs.writeFileSync(file, JSON.stringify(state));
    const result = run("node", [SCRIPT, "task", "--resume", job.id, "--json", "check and finish at once"], { cwd: repo, env: envB });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /another session.*--fork/i);
    assert.ok(!cleanedThreads(binDir).includes(child));
  } finally {
    endSession(repo, base, "sess-b");
    endSession(repo, base, "sess-a");
  }
});

test("a session's end stops what its finished --keep-processes job left running, while the runtime stays up for another session's job", async () => {
  const { repo, binDir, base, envA, envB, brokerFile } = setUpSessions();
  const kept = keepDevServer(repo, envA);
  const other = await launchRunningJob(repo, envB);

  endSession(repo, base, "sess-a");

  assert.ok(cleanedThreads(binDir).includes(kept.threadId), "the dev server of the session that ended still runs");
  assert.ok(fs.existsSync(brokerFile));
  assert.equal(readJob(repo, envB, other.id).status, "running");

  assert.equal(run("node", [SCRIPT, "cancel", other.id, "--json"], { cwd: repo, env: envB }).status, 0);
  endSession(repo, base, "sess-b");
});

test("a session's end also stops the kept commands that only the job's own file names", async () => {
  const { repo, binDir, base, envA, envB, brokerFile } = setUpSessions();
  const kept = keepDevServer(repo, envA);
  // The other session's dev server keeps the runtime up, with no job that writes the list meanwhile.
  const otherKept = keepDevServer(repo, envB);
  // A subagent of the first run left a dev server running on a thread of its own.
  const subagentThread = await leaveDevServerRunning(
    JSON.parse(fs.readFileSync(brokerFile, "utf8")).endpoint,
    repo,
    "start the dev server and finish at once"
  );

  // The run wrote its own file and could not write the job list, which another program held:
  // the list still has the job as running, with its worker's number and nothing of what the
  // run left. No command has listed the jobs since, which would have brought it in line.
  const stateDir = resolveStateDirFor(repo, base);
  const stateFile = path.join(stateDir, "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const listed = state.jobs.find((job) => job.threadId === kept.threadId);
  const jobFile = path.join(stateDir, "jobs", `${listed.id}.json`);
  const stored = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  assert.equal(stored.status, "completed");
  assert.deepEqual(stored.keptProcessThreads, [kept.threadId]);
  fs.writeFileSync(jobFile, JSON.stringify({ ...stored, keptProcessThreads: [kept.threadId, subagentThread], model: "gpt-of-the-run", effort: "low" }, null, 2));
  for (const key of ["keptProcessThreads", "completedAt", "model", "effort", "tokenUsage"]) {
    delete listed[key];
  }
  Object.assign(listed, { status: "running", phase: "running", pid: deadPid() });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  endSession(repo, base, "sess-a");

  // Both of its dev servers are stopped in the runtime, which stays for the other session's.
  assert.ok(cleanedThreads(binDir).includes(kept.threadId), "the dev server of the session that ended still runs");
  assert.ok(cleanedThreads(binDir).includes(subagentThread), "the dev server on the subagent's thread still runs");
  assert.equal(cleanedThreads(binDir).includes(otherKept.threadId), false);
  assert.ok(fs.existsSync(brokerFile));
  // The list has the run as the job's own file has it, and neither names the threads any more.
  const after = JSON.parse(fs.readFileSync(stateFile, "utf8")).jobs.find((job) => job.id === listed.id);
  assert.equal(after.status, "completed");
  assert.equal(after.pid, null);
  assert.equal(after.completedAt, stored.completedAt);
  assert.equal(after.model, "gpt-of-the-run");
  assert.equal(after.effort, "low");
  assert.deepEqual(after.keptProcessThreads, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(jobFile, "utf8")).keptProcessThreads, []);

  endSession(repo, base, "sess-b");
  assert.equal(fs.existsSync(brokerFile), false);
});

test("another session's end leaves the runtime, and the dev server in it, to the session that kept it", async () => {
  const { repo, binDir, base, envA, brokerFile } = setUpSessions();
  const kept = keepDevServer(repo, envA);
  const broker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));

  endSession(repo, base, "sess-b");

  assert.ok(fs.existsSync(brokerFile), "the runtime was stopped under the other session's dev server");
  assert.ok(await waitForBrokerEndpoint(broker.endpoint, 1000));
  assert.equal(cleanedThreads(binDir).includes(kept.threadId), false);

  // The session that kept it ends: now it goes, with the runtime.
  endSession(repo, base, "sess-a");
  assert.equal(fs.existsSync(brokerFile), false);
  await endpointGone(broker.endpoint);
});

test("a kept command that has ended by itself no longer holds the runtime for its session", async () => {
  const { repo, binDir, base, envA, brokerFile } = setUpSessions();
  const kept = keepDevServer(repo, envA);
  const broker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));
  endDevServer(binDir, kept.threadId);

  endSession(repo, base, "sess-b");

  assert.equal(fs.existsSync(brokerFile), false);
  await endpointGone(broker.endpoint);
});

test("a job that started while the shared runtime was taken can be asked, steered and stopped like any other", async () => {
  const { repo, binDir, base, envA } = setUpSessions();
  const first = await launchRunningJob(repo, envA);
  const second = await launchRunningJob(repo, envA);
  assert.equal(first.runtimeEndpoint ?? null, null);
  assert.ok(second.runtimeEndpoint, "the second job does not say where its Codex runs");

  const asked = run("node", [SCRIPT, "ask", second.id, "--json", "how far along are you?"], { cwd: repo, env: envA });
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(JSON.parse(asked.stdout).answer, "Side answer: how far along are you?");

  const steered = run("node", [SCRIPT, "steer", second.id, "--json", "look at the tests first"], { cwd: repo, env: envA });
  assert.equal(steered.status, 0, steered.stderr);
  assert.deepEqual(
    readFakeState(binDir).steers.map((entry) => entry.threadId),
    [second.threadId]
  );

  // Both turns go on.
  assert.equal(readJob(repo, envA, first.id).status, "running");
  assert.equal(readJob(repo, envA, second.id).status, "running");

  const cancelled = run("node", [SCRIPT, "cancel", second.id, "--json"], { cwd: repo, env: envA });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).turnInterrupted, true);
  assert.ok((readFakeState(binDir).interrupts ?? []).some((entry) => entry.threadId === second.threadId && entry.turnId === second.turnId));
  // Its runtime goes with it; the shared one and the first job stay.
  await endpointGone(second.runtimeEndpoint);
  assert.equal(readJob(repo, envA, first.id).status, "running");

  assert.equal(run("node", [SCRIPT, "cancel", first.id, "--json"], { cwd: repo, env: envA }).status, 0);
  endSession(repo, base, "sess-a");
});

test("a foreground task that was stopped mid-turn does not leave its Codex turn running", async () => {
  const releaseFile = path.join(makeTempDir(), "release");
  const { repo, binDir, envA } = setUpSessions("queue-task");
  const env = { ...envA, FAKE_CODEX_TURN_RELEASE: releaseFile };
  const child = spawn(process.execPath, [SCRIPT, "task", "--write", "fix the parser"], { cwd: repo, env, stdio: "ignore", windowsHide: true });
  try {
    const job = await waitFor(
      () => {
        const running = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).running[0];
        return running?.turnId ? running : null;
      },
      { timeoutMs: 20000 }
    );
    // What Claude Code does to the command at Esc, at a timeout it cannot move to the background,
    // and when the subagent that ran it gives its answer. No handler in the command runs.
    child.kill("SIGKILL");
    await waitFor(() => (readFakeState(binDir).interrupts ?? []).some((entry) => entry.turnId === job.turnId), { timeoutMs: 10000 });
    assert.deepEqual(readFakeState(binDir).interrupts, [{ threadId: job.threadId, turnId: job.turnId }]);
    // The job is recorded as lost, as before; what changed is that Codex no longer works on it.
    assert.equal(readJob(repo, env, job.id).status, "failed");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    fs.writeFileSync(releaseFile, "");
    endSession(repo, env, "sess-a");
  }
});

test("a task that came to its end leaves a subagent's later turn, and the command it kept there, alone", async () => {
  const scriptFile = path.join(makeTempDir(), "turn-script.json");
  const { repo, binDir, base, envA, brokerFile } = setUpSessions("task-ok");
  const env = { ...envA, FAKE_CODEX_TURN_SCRIPT: scriptFile };
  // A first task starts the shared runtime.
  const first = run("node", [SCRIPT, "task", "--json", "hello"], { cwd: repo, env });
  assert.equal(first.status, 0, first.stderr);
  try {
    const { endpoint } = JSON.parse(fs.readFileSync(brokerFile, "utf8"));
    // A thread that stands for a subagent's: at work on a later turn, with a dev server. The
    // client that sets it up hands the stream on to a turn that ends, and leaves.
    const setup = await openClient(endpoint);
    const sub = await setup.startThread(repo);
    fs.writeFileSync(scriptFile, JSON.stringify([{ started: true }]));
    const subTurn = await setup.request("turn/start", { threadId: sub, input: text("follow the script and start the dev server") });
    assert.ok(subTurn.result?.turn?.id, JSON.stringify(subTurn));
    const handOver = await setup.startThread(repo);
    assert.ok((await setup.request("turn/start", { threadId: handOver, input: text("hello") })).result?.turn?.id);
    await setup.turnCompleted(handOver);
    setup.socket.destroy();

    const turn = (id, status) => ({ id, status, items: [], error: null });
    fs.writeFileSync(
      scriptFile,
      JSON.stringify([
        { started: true },
        { wait: 100 },
        { notify: { method: "thread/started", params: { thread: { id: sub, parentThreadId: "$thread" } } } },
        { notify: { method: "turn/started", params: { threadId: sub, turn: turn("turn_sub_first", "inProgress") } } },
        { notify: { method: "turn/completed", params: { threadId: sub, turn: turn("turn_sub_first", "completed") } } },
        // The subagent is given more work, and that turn still runs when the task's answer comes.
        { notify: { method: "turn/started", params: { threadId: sub, turn: turn(subTurn.result.turn.id, "inProgress") } } },
        { message: "done" },
        // Codex does not say that the task's own turn has ended.
        { end: "completed", silent: true }
      ])
    );
    const result = run("node", [SCRIPT, "task", "--keep-processes", "--json", "follow the script"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(payload.backgroundProcesses.running.map((entry) => entry.command), ["npm run dev"]);

    // The task asked about its own turn once, and the runtime asks once more as the task leaves.
    await waitFor(() => turnsListedFor(binDir, payload.threadId) >= 2);
    const other = await openClient(endpoint);
    // What the task reported as kept is still there, and the subagent's turn was not taken for
    // one the task was stopped while waiting for.
    assert.deepEqual(await backgroundCommands(other, sub), ["npm run dev"]);
    assert.equal(turnsListedFor(binDir, sub), 0);
    const state = readFakeState(binDir);
    assert.deepEqual(state.interrupts ?? [], []);
    assert.deepEqual(state.backgroundCleaned ?? [], []);
    other.socket.destroy();
  } finally {
    endSession(repo, base, "sess-a");
  }
});

/** A process that stands in for a Claude Code process: it does nothing until it is stopped. */
function startStandIn() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return {
    pid: child.pid,
    stop: () => {
      child.kill("SIGKILL");
      return exited;
    }
  };
}

test("the shared runtime stops by itself once no Claude Code process it worked for is left", async () => {
  const first = startStandIn();
  const second = startStandIn();
  // The command that starts the runtime hands its Claude Code process down in the environment.
  const broker = await startBroker("review-ok", { CLAUDE_PID: String(first.pid) }, ["--owner-check-ms", "100"]);
  try {
    // A command of another Claude Code process says so as it connects.
    const other = await CodexAppServerClient.connect(broker.repo, {
      brokerEndpoint: broker.endpoint,
      env: { ...process.env, CLAUDE_PID: String(second.pid) }
    });
    await other.close();

    // Killed, or its session ended in another folder: no hook stopped the runtime for it.
    await first.stop();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(await waitForBrokerEndpoint(broker.endpoint, 500), "the runtime stopped while a Claude Code process it worked for was there");

    // With none of them left, what is still connected is served to its end: a job's worker stays
    // connected for as long as the job runs.
    const worker = await openClient(broker.endpoint, { claudePid: second.pid });
    await second.stop();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(await worker.startThread(broker.repo));

    worker.socket.destroy();
    const exitCode = await Promise.race([broker.exited, new Promise((resolve) => setTimeout(() => resolve("still running"), 10000))]);
    assert.equal(exitCode, 0);
    assert.equal(await waitForBrokerEndpoint(broker.endpoint, 150), false);
  } finally {
    await first.stop();
    await second.stop();
    await broker.stop();
  }
});

test("a shared runtime that was never told of a Claude Code process stays up", async () => {
  const broker = await startBroker("review-ok", {}, ["--owner-check-ms", "100"]);
  try {
    // A command run by hand, or by a Claude Code that does not name itself yet.
    const client = await openClient(broker.endpoint);
    client.socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(await waitForBrokerEndpoint(broker.endpoint, 500));
  } finally {
    await broker.stop();
  }
});

test("a command whose runtime stopped between the look at its record and the handshake looks again", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  // A runtime on its way out: it still takes the connection that looks whether it is there, and
  // it is gone by the time the command says hello.
  const endpoint = createBrokerEndpoint(makeTempDir("cxb-"));
  const leaving = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", () => {
      socket.destroy();
      leaving.close();
    });
  });
  await new Promise((resolve) => leaving.listen(parseBrokerEndpoint(endpoint).path, resolve));
  saveBrokerSession(repo, { endpoint, pidFile: null, logFile: null, sessionDir: null, pid: null });
  let client = null;
  try {
    client = await CodexAppServerClient.connect(repo, { env: buildEnv(binDir) });
    // Nothing had been asked of Codex yet, so the command started a runtime and goes on there.
    assert.equal(client.transport, "broker");
    assert.notEqual(client.endpoint, endpoint);
    const started = await client.request("thread/start", { cwd: repo });
    assert.ok(started.thread?.id, JSON.stringify(started));
  } finally {
    await client?.close().catch(() => {});
    leaving.close();
    const started = loadBrokerSession(repo);
    if (started?.endpoint && started.endpoint !== endpoint) {
      await sendBrokerShutdown(started.endpoint);
    }
  }
});

/** Records the repository's runtime as one that was started from other plugin scripts, as after an update or an edit. */
function recordOtherCode(repo, change = {}) {
  const session = loadBrokerSession(repo);
  saveBrokerSession(repo, { ...session, code: { ...session.code, digest: "0".repeat(16), ...change } });
}

async function stopRuntimes(endpoints) {
  for (const endpoint of endpoints) {
    await sendBrokerShutdown(endpoint);
  }
}

/**
 * Has Codex in the runtime at `endpoint` start a dev server that outlives its turn. Returns the
 * thread. `work` is what Codex is asked for: a Codex that goes on with a turn until it is
 * stopped has to be told to finish at once.
 */
async function leaveDevServerRunning(endpoint, repo, work = "start the dev server") {
  const client = await openClient(endpoint);
  try {
    const threadId = await client.startThread(repo);
    const started = await client.request("turn/start", { threadId, input: text(work) });
    assert.ok(started.result?.turn?.id, JSON.stringify(started));
    await client.turnCompleted(threadId);
    return threadId;
  } finally {
    // Also when the turn did not end: a connection left open keeps the test's process from exiting.
    client.socket.destroy();
  }
}

/**
 * A stand-in for a runtime: answers each request with what `answer(message)` returns, after the
 * lines `before(message)` gives, and keeps the requests it was sent in `asked`.
 */
async function startScriptedRuntime(answer, before = () => []) {
  const endpoint = createBrokerEndpoint(makeTempDir("cxb-"));
  const asked = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        asked.push(message);
        for (const line of before(message)) {
          socket.write(`${JSON.stringify(line)}\n`);
        }
        const reply = answer(message);
        if (reply) {
          socket.write(`${JSON.stringify({ id: message.id, ...reply })}\n`);
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(parseBrokerEndpoint(endpoint).path, resolve));
  return {
    endpoint,
    asked,
    methods: () => asked.map((message) => message.method),
    close: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    }
  };
}

test("a runtime started in a process namespace is recorded with it, and is not signalled from another", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  const env = buildEnv(binDir);
  const endpoints = new Set();
  try {
    const started = await ensureBrokerSession(repo, { env, readPidNamespace: () => "pid:[4026532281]" });
    endpoints.add(started.endpoint);
    const recorded = loadBrokerSession(repo);
    assert.equal(recorded.pidNamespace, "pid:[4026532281]");
    assert.ok(Number.isInteger(recorded.pid));
    const seenFrom = (pidNamespace) => ({
      connected: true,
      isElsewhere: (identity) => isWorkerInAnotherNamespace(identity, { platform: "linux", readLink: () => pidNamespace })
    });
    assert.equal(brokerPidToSignal(recorded, seenFrom("pid:[4026531836]")), null);
    assert.equal(brokerPidToSignal(recorded, seenFrom("pid:[4026532281]")), recorded.pid);
  } finally {
    await stopRuntimes(endpoints);
  }
});

test("an idle shared runtime that was started from other plugin scripts makes way for the next command", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  const env = buildEnv(binDir);
  const endpoints = new Set();
  try {
    const first = await ensureBrokerSession(repo, { env });
    endpoints.add(first.endpoint);
    assert.deepEqual(first.code, readBrokerCode());
    // Its record says which process namespace its process id is a number of, where the system
    // has any (see brokerPidToSignal).
    assert.equal(loadBrokerSession(repo).pidNamespace, readPidNamespace() ?? undefined);
    // Started from the scripts this command runs: it is the runtime to use.
    assert.equal((await ensureBrokerSession(repo, { env })).endpoint, first.endpoint);

    recordOtherCode(repo);
    const client = await CodexAppServerClient.connect(repo, { env });
    endpoints.add(client.endpoint);
    try {
      assert.notEqual(client.endpoint, first.endpoint);
      assert.equal(await waitForBrokerEndpoint(first.endpoint, 150), false);
      assert.deepEqual(loadBrokerSession(repo).code, readBrokerCode());
      assert.ok((await client.request("thread/start", { cwd: repo })).thread?.id);
    } finally {
      await client.close();
    }
  } finally {
    await stopRuntimes(endpoints);
  }
});

test("a shared runtime that was started from other plugin scripts stays while anything counts on it", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  const env = buildEnv(binDir);
  const worker = startStandIn();
  const endpoints = new Set();
  let first = null;
  const sameRuntime = async (why) => {
    const session = await ensureBrokerSession(repo, { env });
    endpoints.add(session.endpoint);
    assert.equal(session.endpoint, first, why);
  };
  try {
    first = (await ensureBrokerSession(repo, { env })).endpoint;
    endpoints.add(first);
    recordOtherCode(repo);

    // Another command is connected: a status question, or a job's worker in the middle of its turn.
    const other = await openClient(first);
    await sameRuntime("the runtime stopped under a client that was connected to it");
    other.socket.destroy();

    // A job of another process is under way, between two connections.
    upsertJob(repo, { id: "task-running", status: "running", pid: worker.pid, startedAt: new Date().toISOString() });
    await sameRuntime("the runtime stopped under a job that was running");
    upsertJob(repo, { id: "task-running", status: "completed", pid: null });

    // A finished job left a dev server running in it with --keep-processes.
    const keptThread = await leaveDevServerRunning(first, repo);
    upsertJob(repo, { id: "task-kept", status: "completed", pid: null, keptProcessThreads: [keptThread] });
    await sameRuntime("the runtime stopped with the commands a job kept running in it");
    upsertJob(repo, { id: "task-kept", status: "completed", pid: null, keptProcessThreads: [] });

    // A session that still has an older plugin version loaded does not take a newer runtime down.
    recordOtherCode(repo, { version: "999.0.0" });
    await sameRuntime("an older plugin version stopped a newer runtime");

    // The command's own job does not count: it is the one asking.
    recordOtherCode(repo, { version: readBrokerCode().version });
    upsertJob(repo, { id: "task-own", status: "running", pid: process.pid, startedAt: new Date().toISOString() });
    await waitFor(async () => {
      const session = await ensureBrokerSession(repo, { env });
      endpoints.add(session.endpoint);
      return session.endpoint !== first;
    });
    assert.equal(await waitForBrokerEndpoint(first, 150), false);
  } finally {
    await worker.stop();
    await stopRuntimes(endpoints);
  }
});

for (const replaced of [false, true]) {
  test(`a runtime still listening after it agreed to retire is not reused (${replaced ? "another command started one" : "no replacement yet"})`, async (t) => {
    const repo = initTaskRepo();
    const binDir = makeTempDir();
    installFakeCodex(binDir, "review-ok");
    const replacement = replaced ? await startScriptedRuntime(() => null) : null;
    if (replacement) t.after(replacement.close);
    // Hold the old listener open across the second check, even after the retirement reply.
    const old = await startScriptedRuntime(({ method }) => {
      if (method === "thread/backgroundTerminals/list") return { result: { data: [] } };
      if (method === "broker/retire") {
        if (replacement) saveBrokerSession(repo, { endpoint: replacement.endpoint, code: readBrokerCode() });
        return { result: { retired: true } };
      }
      return null;
    });
    t.after(old.close);
    saveBrokerSession(repo, { endpoint: old.endpoint, code: readBrokerCode() });
    recordOtherCode(repo);
    upsertJob(repo, { id: "task-gone", status: "completed", keptProcessThreads: ["gone"] });

    const current = await ensureBrokerSession(repo, { env: buildEnv(binDir) });
    if (current.endpoint !== old.endpoint && current.endpoint !== replacement?.endpoint) {
      t.after(() => sendBrokerShutdown(current.endpoint));
    }
    assert.deepEqual(old.methods(), ["thread/backgroundTerminals/list", "broker/retire"]);
    assert.notEqual(current.endpoint, old.endpoint);
    if (replacement) assert.equal(current.endpoint, replacement.endpoint);
    assert.equal(loadBrokerSession(repo).endpoint, current.endpoint);
  });
}

test("kept commands that no longer run do not hold a runtime that was started from other plugin scripts", async () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "review-ok");
  const env = buildEnv(binDir);
  const endpoints = new Set();
  const runtime = async () => {
    const session = await ensureBrokerSession(repo, { env });
    endpoints.add(session.endpoint);
    return session.endpoint;
  };
  try {
    const first = await runtime();
    recordOtherCode(repo);
    // The record of a job whose dev server went down with the runtime it ran in: Claude Code was
    // killed, that runtime stopped by itself, and nothing took the record back. The Codex of the
    // runtime that runs now has never heard of the thread.
    upsertJob(repo, { id: "task-gone", status: "completed", pid: null, keptProcessThreads: ["thr_of_a_runtime_that_is_gone"] });
    const second = await runtime();
    assert.notEqual(second, first, "a record of commands in a runtime that is gone kept the old scripts running");
    assert.equal(await waitForBrokerEndpoint(first, 150), false);

    // A dev server that runs holds the runtime, and no longer does once it has ended.
    const keptThread = await leaveDevServerRunning(second, repo);
    upsertJob(repo, { id: "task-kept", status: "completed", pid: null, keptProcessThreads: [keptThread] });
    recordOtherCode(repo);
    assert.equal(await runtime(), second, "the runtime stopped with a dev server running in it");
    endDevServer(binDir, keptThread);
    await waitFor(async () => (await runtime()) !== second);
    assert.equal(await waitForBrokerEndpoint(second, 150), false);
  } finally {
    await stopRuntimes(endpoints);
  }
});

for (const missing of ["clear", "pruned", "stale index"]) {
  test(`a runtime update and another session's end preserve kept commands outside the completed job list (${missing})`, async (t) => {
    const repo = initTaskRepo();
    const binDir = makeTempDir();
    installFakeCodex(binDir, "interruptible-long-task");
    const env = buildEnv(binDir);
    const kept = keepDevServer(repo, { ...env, CODEX_COMPANION_SESSION_ID: "sess-a" });
    const broker = loadBrokerSession(repo);
    t.after(() => sendBrokerShutdown(broker.endpoint));
    const [job] = listJobs(repo);
    assert.deepEqual(job.keptProcessThreads, [kept.threadId]);
    if (missing === "stale index") {
      // Only the worker's own file made it to disk with the completed result.
      saveState(repo, { jobs: [{ id: job.id, sessionId: job.sessionId, status: "running", pid: deadPid() }] });
    } else {
      if (missing === "clear") {
        const cleared = run("node", [SCRIPT, "clear", job.id, "--json"], { cwd: repo, env });
        assert.equal(cleared.status, 0, cleared.stderr);
      } else {
        const newer = Array.from({ length: 50 }, (_, index) => ({ id: `task-${index}`, updatedAt: "2021-01-01", status: "completed" }));
        saveState(repo, { jobs: [{ ...job, updatedAt: "2020-01-01" }, ...newer] });
      }
      assert.equal(listJobs(repo).some((entry) => entry.id === job.id), false);
    }
    recordOtherCode(repo);
    assert.equal((await ensureBrokerSession(repo, { env })).endpoint, broker.endpoint);
    endSession(repo, env, "sess-b");
    assert.equal(await waitForBrokerEndpoint(broker.endpoint, 1000), true);
    assert.equal(cleanedThreads(binDir).includes(kept.threadId), false);
    endSession(repo, env, "sess-a");
    await endpointGone(broker.endpoint);
    assert.equal(listRuntimeJobs(repo).some((entry) => entry.keptProcessThreads?.includes(kept.threadId)), false);
  });
}

test("a runtime is asked to make way only once it has said that no kept command still runs in it", async (t) => {
  const none = { result: { data: [], nextCursor: null } };
  const devServer = { itemId: "cmd_bg_1", processId: "4242", command: "npm run dev" };
  const retire = (message, otherwise) => (message.method === "broker/retire" ? { result: { retired: true } } : otherwise(message));
  const scripted = async (answer, before) => {
    const stub = await startScriptedRuntime((message) => retire(message, answer), before);
    t.after(stub.close);
    return stub;
  };
  const list = "thread/backgroundTerminals/list";

  // Nothing kept: the one question is whether it makes way.
  const idle = await scripted(() => none);
  assert.equal(await sendBrokerRetire(idle.endpoint), true);
  assert.deepEqual(idle.methods(), ["broker/retire"]);

  // Codex there does not have the first thread and lists nothing for the second.
  const stale = await scripted((message) =>
    message.params.threadId === "thr_gone" ? { error: { code: -32600, message: "thread not found: thr_gone" } } : none
  );
  assert.equal(await sendBrokerRetire(stale.endpoint, { keptThreads: ["thr_gone", "thr_ended"] }), true);
  assert.deepEqual(stale.methods(), [list, list, "broker/retire"]);

  // A command on a later page of the list, with what Codex reports in between passed on first.
  const running = await scripted(
    (message) => (message.params.cursor === "page-2" ? { result: { data: [devServer], nextCursor: null } } : { result: { data: [], nextCursor: "page-2" } }),
    () => [{ method: "warning", params: { threadId: null, message: "a setup warning" } }]
  );
  assert.equal(await sendBrokerRetire(running.endpoint, { keptThreads: ["thr_kept"] }), false);
  assert.deepEqual(running.methods(), [list, list]);
  assert.equal(running.asked[1].params.cursor, "page-2");

  // Taken by another client, which may be gone again by the time the runtime is asked to stop.
  const taken = await scripted(() => ({ error: { code: BUSY, message: "Shared Codex broker is busy.", data: { source: "codex-companion-broker", reason: "busy" } } }));
  assert.equal(await sendBrokerRetire(taken.endpoint, { keptThreads: ["thr_kept"] }), false);
  assert.deepEqual(taken.methods(), [list]);

  // Codex turned the question away unread.
  const overloaded = await scripted(() => ({ error: { code: BUSY, message: "Server overloaded; retry later." } }));
  assert.equal(await sendBrokerRetire(overloaded.endpoint, { keptThreads: ["thr_kept"] }), false);
  assert.deepEqual(overloaded.methods(), [list]);

  // A list that never ends was not read to its end.
  const endless = await scripted(() => ({ result: { data: [], nextCursor: "more" } }));
  assert.equal(await sendBrokerRetire(endless.endpoint, { keptThreads: ["thr_kept"] }), false);
  assert.equal(endless.methods().includes("broker/retire"), false);

  // No answer about the kept commands within the time the command waits.
  const quiet = net.createServer((socket) => socket.on("error", () => {}));
  const quietEndpoint = createBrokerEndpoint(makeTempDir("cxb-"));
  await new Promise((resolve) => quiet.listen(parseBrokerEndpoint(quietEndpoint).path, resolve));
  t.after(() => quiet.close());
  const started = Date.now();
  assert.equal(await sendBrokerRetire(quietEndpoint, { keptThreads: ["thr_kept"], timeoutMs: 200 }), false);
  assert.ok(Date.now() - started < 2000);
});

test("a runtime's code is named by the broker script and what it loads, not by where it is or its line endings", () => {
  const write = (root, files) => {
    for (const [name, source] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), source);
    }
    return path.join(root, "scripts", "app-server-broker.mjs");
  };
  const files = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "codex", version: "1.2.3" }),
    "scripts/app-server-broker.mjs": 'import { a } from "./lib/a.mjs";\nconsole.log(a);\n',
    "scripts/lib/a.mjs": 'export { b as a } from "./b.mjs";\n',
    "scripts/lib/b.mjs": "export const b = 1;\n",
    "scripts/lib/unrelated.mjs": "export const c = 1;\n"
  };
  const code = readBrokerCode(write(makeTempDir(), files));
  assert.equal(code.version, "1.2.3");
  assert.match(code.digest, /^[0-9a-f]{16}$/);

  const crlf = Object.fromEntries(Object.entries(files).map(([name, source]) => [name, source.replace(/\n/g, "\r\n")]));
  assert.deepEqual(readBrokerCode(write(makeTempDir(), crlf)), code);
  assert.deepEqual(readBrokerCode(write(makeTempDir(), { ...files, "scripts/lib/unrelated.mjs": "export const c = 2;\n" })), code);

  // A script the broker loads through another one counts.
  const changed = readBrokerCode(write(makeTempDir(), { ...files, "scripts/lib/b.mjs": "export const b = 2;\n" }));
  assert.notEqual(changed.digest, code.digest);
  assert.equal(readBrokerCode(path.join(makeTempDir(), "missing.mjs")), null);

  assert.equal(runsOutdatedCode(code, changed), true);
  assert.equal(runsOutdatedCode({ ...code, version: "1.2.2" }, changed), true);
  assert.equal(runsOutdatedCode({ ...code, version: "1.10.0" }, changed), false);
  assert.equal(runsOutdatedCode(code, code), false);
  // A runtime from before runtimes recorded their code cannot be asked to make way.
  assert.equal(runsOutdatedCode(undefined, changed), false);
});
