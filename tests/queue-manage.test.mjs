import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CodexAppServerClient } from "../plugins/codex/scripts/lib/app-server.mjs";
import { manageQueuedFollowUps } from "../plugins/codex/scripts/lib/codex.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp(behavior, extraEnv = {}) {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir(), CODEX_COMPANION_SESSION_ID: "sess-queue-manage", ...extraEnv };
  const statePath = path.join(binDir, "fake-codex-state.json");
  const readFakeState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  return { repo, env, readFakeState, statePath };
}

/** Runs the companion without waiting for it, for commands that have to overlap. */
function start(args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd, env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

// A job whose first turn runs until the test stops the job: the file that turn waits for is never
// written, so no command of the test finds the turn over, however long the ones before it took.
async function startQueueJob(extraEnv = {}) {
  const setup = setUp("queue-task-slow", { FAKE_CODEX_TURN_RELEASE: path.join(makeTempDir(), "never-released"), ...extraEnv });
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--json", "fix the parser"], { cwd: setup.repo, env: setup.env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const running = await waitFor(() => {
    const job = readJob(setup.repo, setup.env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });
  return { ...setup, jobId, running };
}

async function waitFor(predicate, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for condition.");
}

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

test("steer --queued lists a job's queued messages and --unqueue takes them off before Codex starts them", async () => {
  // The first turn runs until this file exists, so each of the commands below finds it running,
  // however long they take when the whole suite runs at once.
  const releaseFile = path.join(makeTempDir(), "release-turn");
  const { repo, env, readFakeState } = setUp("queue-task-slow", { FAKE_CODEX_TURN_RELEASE: releaseFile });
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--json", "fix the parser"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  const running = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });

  const empty = run("node", [SCRIPT, "steer", "--queued"], { cwd: repo, env });
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, new RegExp(`Nothing is queued for ${jobId}\\.`));

  for (const message of ["update the docs", "add a changelog entry", "run the linter"]) {
    assert.equal(run("node", [SCRIPT, "steer", "--queue", message], { cwd: repo, env }).status, 0);
  }
  const listed = run("node", [SCRIPT, "steer", jobId, "--queued"], { cwd: repo, env });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(
    listed.stdout,
    new RegExp(`Queued for ${jobId}, in the order Codex starts them as new turns:\\n1\\. update the docs\\n2\\. add a changelog entry\\n3\\. run the linter\\n\\nRemove one with /codex:steer ${jobId} --unqueue <number> \\(or all with --unqueue all\\), change one with --edit <number> <message>, or send one into the running turn now with --send-now <number>\\.`)
  );

  const dropped = JSON.parse(run("node", [SCRIPT, "steer", "--unqueue", "2", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(dropped, {
    jobId,
    threadId: running.threadId,
    queued: [
      { id: "queued_1", text: "update the docs" },
      { id: "queued_3", text: "run the linter" }
    ],
    dropped: [{ id: "queued_2", text: "add a changelog entry" }]
  });

  const byId = run("node", [SCRIPT, "steer", "--unqueue", "queued_3"], { cwd: repo, env });
  assert.equal(byId.status, 0, byId.stderr);
  assert.match(byId.stdout, new RegExp(`Removed from ${jobId}'s queue: run the linter\\n\\nQueued for ${jobId}, in the order Codex starts them as new turns:\\n1\\. update the docs\\n`));

  const missing = run("node", [SCRIPT, "steer", "--unqueue", "5"], { cwd: repo, env });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, new RegExp(`Could not remove the queued messages of ${jobId}: there is no queued message 5; 1 is queued`));

  assert.deepEqual(readFakeState().queueDeletes, ["queued_2", "queued_3"]);

  // The job runs the one message left and ends after it, instead of waiting for the removed ones.
  const releasedAt = Date.now();
  fs.writeFileSync(releaseFile, "");
  const finished = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  }, 20000);
  const result = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(result.stdout, /^Follow-up handled: update the docs\n/);
  const log = fs.readFileSync(finished.logFile, "utf8");
  assert.match(log, /Follow-up removed by user: add a changelog entry/);
  assert.match(log, /Follow-up removed by user: run the linter/);
  assert.match(log, /A queued follow-up message was removed; Codex will not start a turn for it\./);
  assert.doesNotMatch(log, /Follow-up handled: (add a changelog entry|run the linter)/);
  // Well short of the 30 seconds it would wait for a turn that never starts.
  const sinceRelease = Date.parse(finished.completedAt) - releasedAt;
  assert.ok(sinceRelease < 20000, `${sinceRelease} ms`);
});

test("steer --unqueue all empties the queue, and the queue flags stand alone", async () => {
  const { repo, env, jobId } = await startQueueJob();
  run("node", [SCRIPT, "steer", "--queue", "one"], { cwd: repo, env });
  run("node", [SCRIPT, "steer", "--queue", "two"], { cwd: repo, env });

  const all = run("node", [SCRIPT, "steer", "--unqueue", "all"], { cwd: repo, env });
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, new RegExp(`Removed from ${jobId}'s queue: one\\nRemoved from ${jobId}'s queue: two\\n\\nNothing else is queued for ${jobId}\\.`));

  const mixed = run("node", [SCRIPT, "steer", "--queued", "also", "this"], { cwd: repo, env });
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /--queued, --unqueue, --edit and --send-now only manage queued messages/);

  const nothing = run("node", [SCRIPT, "steer", "--unqueue", "1"], { cwd: repo, env });
  assert.notEqual(nothing.status, 0);
  assert.match(nothing.stderr, /nothing is queued/);

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("steer --edit changes a queued message and --send-now sends one into the running turn", async () => {
  // The first turn runs until this file exists, so each of the commands below finds it running.
  const releaseFile = path.join(makeTempDir(), "release-turn");
  const { repo, env, readFakeState } = setUp("queue-task-slow", { FAKE_CODEX_TURN_RELEASE: releaseFile });
  const launched = run("node", [SCRIPT, "task", "--background", "--write", "--json", "fix the parser"], { cwd: repo, env });
  const { jobId } = JSON.parse(launched.stdout);
  const running = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });
  for (const message of ["update the docs", "add a changelog entry", "run the linter"]) {
    assert.equal(run("node", [SCRIPT, "steer", "--queue", message], { cwd: repo, env }).status, 0);
  }

  const edited = run("node", [SCRIPT, "steer", "--edit", "2", "add", "a", "CHANGELOG", "entry", "under", "Unreleased"], { cwd: repo, env });
  assert.equal(edited.status, 0, edited.stderr);
  assert.match(
    edited.stdout,
    new RegExp(`Edited in ${jobId}'s queue: add a CHANGELOG entry under Unreleased\\nIt said before: add a changelog entry\\n\\nQueued for ${jobId}, in the order Codex starts them as new turns:\\n1\\. update the docs\\n2\\. add a CHANGELOG entry under Unreleased\\n3\\. run the linter\\n`)
  );
  assert.deepEqual(readFakeState().queueUpdates, [{ id: "queued_2", text: "add a CHANGELOG entry under Unreleased" }]);

  const sent = JSON.parse(run("node", [SCRIPT, "steer", jobId, "--send-now", "3", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(sent, {
    jobId,
    threadId: running.threadId,
    queued: [
      { id: "queued_1", text: "update the docs" },
      { id: "queued_2", text: "add a CHANGELOG entry under Unreleased" }
    ],
    sent: [{ id: "queued_3", text: "run the linter" }]
  });
  const state = readFakeState();
  assert.deepEqual(state.steers, [{ threadId: running.threadId, turnId: running.turnId, text: "run the linter" }]);
  assert.deepEqual(state.queueDeletes, ["queued_3"]);

  const releasedAt = Date.now();
  fs.writeFileSync(releaseFile, "");
  const finished = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "completed" ? job : null;
  }, 20000);
  const result = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(result.stdout, /^Follow-up handled: add a CHANGELOG entry under Unreleased\n/);
  const log = fs.readFileSync(finished.logFile, "utf8");
  assert.match(log, /Follow-up edited by user: add a changelog entry -> add a CHANGELOG entry under Unreleased/);
  assert.match(log, /Follow-up sent into the running turn by user: run the linter/);
  assert.doesNotMatch(log, /Follow-up handled: run the linter/);
  // It does not wait for a turn the sent message will never start, which would take 30 seconds.
  const sinceRelease = Date.parse(finished.completedAt) - releasedAt;
  assert.ok(sinceRelease < 20000, `${sinceRelease} ms`);
});

test("steer --edit and --send-now check what they are given", async () => {
  const { repo, env, jobId } = await startQueueJob();
  run("node", [SCRIPT, "steer", "--queue", "one"], { cwd: repo, env });

  const noText = run("node", [SCRIPT, "steer", "--edit", "1"], { cwd: repo, env });
  assert.notEqual(noText.status, 0);
  assert.match(noText.stderr, /--edit takes the number \/codex:steer --queued shows for a message, followed by its new text/);

  const editAll = run("node", [SCRIPT, "steer", "--edit", "all", "two"], { cwd: repo, env });
  assert.notEqual(editAll.status, 0);
  assert.match(editAll.stderr, /--edit changes one queued message; give the number \/codex:steer --queued shows for it\./);

  const both = run("node", [SCRIPT, "steer", "--unqueue", "1", "--send-now", "1"], { cwd: repo, env });
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /Use one of --unqueue, --edit and --send-now at a time\./);

  const withMessage = run("node", [SCRIPT, "steer", "--send-now", "1", "and", "more"], { cwd: repo, env });
  assert.notEqual(withMessage.status, 0);
  assert.match(withMessage.stderr, /only manage queued messages/);

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("--send-now preserves the delivery receipt if refreshing the queue fails", async () => {
  const { repo, env, jobId, readFakeState } = await startQueueJob({ FAKE_CODEX_QUEUE_LIST_FAILS: "after-delete" });
  const steer = (...args) => run("node", [SCRIPT, "steer", jobId, ...args], { cwd: repo, env });
  try {
    for (const message of ["first", "second"]) {
      assert.equal(steer("--queue", message).status, 0);
    }
    const sent = steer("--send-now", "1", "--json");
    assert.deepEqual(readFakeState().steers.map((entry) => entry.text), ["first"]);
    assert.equal(sent.status, 0, sent.stderr);
    const report = JSON.parse(sent.stdout);
    assert.deepEqual(report.sent.map((entry) => entry.text), ["first"]);
    assert.deepEqual(report.queued.map((entry) => entry.text), ["second"]);
    assert.match(report.warning, /could not refresh/i);
  } finally {
    run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
  }
});

test("the broker preserves uncertainty if a refused steer was requeued but lost its reply", async () => {
  const preload = path.join(makeTempDir(), "lose-requeue.mjs");
  fs.writeFileSync(preload, `
    import { CodexAppServerClient } from "${new URL("../plugins/codex/scripts/lib/app-server.mjs", import.meta.url)}";
    if (process.argv[1]?.endsWith("app-server-broker.mjs")) {
      const connect = CodexAppServerClient.connect.bind(CodexAppServerClient);
      CodexAppServerClient.connect = async (...args) => {
        const client = await connect(...args);
        const request = client.request.bind(client);
        let adds = 0;
        client.request = async (method, params, ...args) => {
          if (method === "thread/queue/add" && ++adds === 2) {
            await request(method, params);
            throw new Error("Lost restore response");
          }
          return request(method, params, ...args);
        };
        return client;
      };
    }
  `);
  const { repo, env, jobId, readFakeState, running } = await startQueueJob({
    NODE_OPTIONS: `--import=${pathToFileURL(preload)}`, FAKE_CODEX_STEER_FAILS: "1"
  });
  try {
    assert.equal(run("node", [SCRIPT, "steer", jobId, "--queue", "once"], { cwd: repo, env }).status, 0);
    const result = run("node", [SCRIPT, "steer", jobId, "--send-now", "1"], { cwd: repo, env });
    assert.deepEqual(readFakeState().threads.find((thread) => thread.id === running.threadId).queued, ["once"]);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /send it again/i);
    assert.match(result.stderr, /could not confirm/i);
    fs.writeFileSync(env.FAKE_CODEX_TURN_RELEASE, "");
    const finished = await waitFor(() => {
      const job = readJob(repo, env, jobId);
      return job.status === "running" ? null : job;
    });
    assert.equal(finished.status, "completed");
    assert.equal(finished.turnId, "turn_2");
    const answer = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
    assert.equal(JSON.parse(answer.stdout).storedJob.result.rawOutput, "Follow-up handled: once");
    assert.equal(readFakeState().turnStartCount, 1);
  } finally {
    run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
  }
});

for (const legacyBroker of [false, true]) {
  const runtime = legacyBroker ? " through a legacy broker" : "";
  const lostReply = () => legacyBroker
    ? Object.assign(new Error("reply lost"), { rpcCode: -32000, data: { code: -32000, message: "reply lost" } })
    : Object.assign(new Error("reply lost"), { code: "ETIMEDOUT" });

  test(`--send-now does not suggest a retry when restoring a refused steer loses its reply${runtime}`, async (t) => {
    const entry = { id: "item", input: [{ type: "text", text: "only once" }] };
    const queue = [entry];
    t.mock.method(CodexAppServerClient, "connect", async () => ({
      transport: legacyBroker ? "broker" : "direct",
      close: async () => {},
      async request(method) {
        if (method === "thread/turns/list") return { data: [{ id: "turn", status: "inProgress" }] };
        if (method === "thread/queue/list") return { data: [...queue] };
        if (method === "thread/queue/delete") return { deleted: Boolean(queue.pop()) };
        if (method === "turn/steer") throw Object.assign(new Error("refused"), { rpcCode: -32602 });
        if (method === "thread/queue/add") {
          queue.push({ ...entry, id: "restored" });
          throw lostReply();
        }
        throw new Error(method);
      }
    }));
    const result = await manageQueuedFollowUps(makeTempDir(), { threadId: "lost-requeue", endpoint: "mock", sendNow: "1" });
    assert.equal(result.ok, false);
    assert.deepEqual(result.queued, [{ id: "restored", text: "only once" }]);
    assert.doesNotMatch(result.detail, /send it again/i);
    assert.match(result.detail, /could not confirm/i);
  });

  test(`--send-now never requeues a steer whose acknowledgement was lost${runtime}`, async (t) => {
    const queued = [{ id: "item", input: [{ type: "text", text: "apply once" }] }];
    const writes = [];
    t.mock.method(CodexAppServerClient, "connect", async () => ({
      transport: legacyBroker ? "broker" : "direct",
      close: async () => {},
      async request(method) {
        if (method === "thread/turns/list") return { data: [{ id: "turn", status: "inProgress" }] };
        if (method === "thread/queue/list") return { data: [...queued] };
        writes.push(method);
        if (method === "thread/queue/delete") return { deleted: Boolean(queued.pop()) };
        if (method === "turn/steer") throw lostReply();
        return {};
      }
    }));
    const result = await manageQueuedFollowUps(makeTempDir(), { threadId: "lost-reply", endpoint: "mock", sendNow: "1" });
    assert.deepEqual(writes, ["thread/queue/delete", "turn/steer"]);
    assert.equal(result.ok, false);
    assert.match(result.detail, /could not confirm/i);
    assert.doesNotMatch(result.detail, /send it again/i);
  });
}

test("an edit cannot succeed after --send-now has already read the previous text", async (t) => {
  const cwd = makeTempDir();
  const options = { threadId: "edit-race", endpoint: "mock" };
  const sent = [];
  let queued = [{ id: "q1", input: [{ type: "text", text: "original" }] }];
  let edit;
  t.mock.method(CodexAppServerClient, "connect", async () => ({
    close: async () => {},
    async request(method, params) {
      switch (method) {
        case "thread/queue/list":
          return { data: queued };
        case "thread/turns/list":
          edit = await manageQueuedFollowUps(cwd, { ...options, edit: { target: "1", message: "new" } });
          return { data: [{ id: "turn", status: "inProgress" }] };
        case "thread/queue/update":
          queued = [{ id: "q1", input: params.input }];
          return { queuedSubmission: queued[0] };
        case "thread/queue/delete":
          queued = [];
          return { deleted: true };
        case "turn/steer":
          sent.push(params.input[0].text);
          return {};
        default:
          throw new Error(method);
      }
    }
  }));
  const result = await manageQueuedFollowUps(cwd, { ...options, sendNow: "1" });
  assert.equal(result.ok, true, result.detail);
  assert.equal(edit.ok, false);
  assert.match(edit.detail, /another command is changing the queue/i);
  assert.deepEqual(sent, ["original"]);
  assert.deepEqual(queued, []);
});

test("two --send-now of the same queued message send it once", async () => {
  // The slow steer keeps the first command between sending and finishing while the second runs.
  const { repo, env, jobId, running, readFakeState } = await startQueueJob({ FAKE_CODEX_SLOW_STEER: "1500" });
  assert.equal(run("node", [SCRIPT, "steer", "--queue", "bump the version"], { cwd: repo, env }).status, 0);

  const first = start(["steer", jobId, "--send-now", "1"], { cwd: repo, env });
  await waitFor(() => (readFakeState().steers ?? []).length > 0);
  const second = await start(["steer", jobId, "--send-now", "1"], { cwd: repo, env });
  const firstResult = await first;

  assert.deepEqual(readFakeState().steers, [{ threadId: running.threadId, turnId: running.turnId, text: "bump the version" }]);
  assert.equal(firstResult.status, 0, firstResult.stderr);
  assert.match(firstResult.stdout, new RegExp(`Sent into ${jobId}'s running turn: bump the version`));
  // The second either sees the first still working or finds the message gone.
  assert.doesNotMatch(second.stdout, /Sent into/);
  assert.match(`${second.stdout}${second.stderr}`, /another command is changing the queue|nothing is queued|No longer queued, so left alone: bump the version/i);

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("a message is either sent with --send-now or removed with --unqueue, not both", async () => {
  const { repo, env, jobId, readFakeState } = await startQueueJob({ FAKE_CODEX_SLOW_STEER: "1500" });
  assert.equal(run("node", [SCRIPT, "steer", "--queue", "bump the version"], { cwd: repo, env }).status, 0);

  const sending = start(["steer", jobId, "--send-now", "1"], { cwd: repo, env });
  await waitFor(() => (readFakeState().steers ?? []).length > 0);
  const removing = await start(["steer", jobId, "--unqueue", "1"], { cwd: repo, env });
  const sent = await sending;

  assert.equal(sent.status, 0, sent.stderr);
  assert.match(sent.stdout, new RegExp(`Sent into ${jobId}'s running turn: bump the version`));
  assert.doesNotMatch(removing.stdout, /Removed from/);
  assert.equal((readFakeState().steers ?? []).length, 1);

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("--send-now puts a message back in the queue when Codex will not take it into the turn", async () => {
  const { repo, env, jobId, running, readFakeState } = await startQueueJob({ FAKE_CODEX_STEER_FAILS: "1" });
  for (const message of ["bump the version", "update the docs"]) {
    assert.equal(run("node", [SCRIPT, "steer", "--queue", message], { cwd: repo, env }).status, 0);
  }

  const refused = run("node", [SCRIPT, "steer", jobId, "--send-now", "1"], { cwd: repo, env });
  assert.notEqual(refused.status, 0);
  assert.match(
    refused.stderr,
    new RegExp(`Could not send the queued messages of ${jobId}: the active turn cannot be steered right now\\. "bump the version" is back in the queue, as its last message`)
  );
  const thread = readFakeState().threads.find((candidate) => candidate.id === running.threadId);
  assert.deepEqual(thread.queued, ["update the docs", "bump the version"]);
  assert.equal(readFakeState().steers, undefined);

  run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
});

test("cancel takes the job's queued messages off the thread, so a later resume does not run them", async () => {
  const { repo, env, jobId, running, readFakeState } = await startQueueJob();
  for (const message of ["bump the version", "update the docs"]) {
    assert.equal(run("node", [SCRIPT, "steer", "--queue", message], { cwd: repo, env }).status, 0);
  }

  const cancelled = run("node", [SCRIPT, "cancel", jobId, "--json"], { cwd: repo, env });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.deepEqual(JSON.parse(cancelled.stdout).droppedFollowUps, ["bump the version", "update the docs"]);
  const state = readFakeState();
  assert.deepEqual(state.threads.find((candidate) => candidate.id === running.threadId).queued, []);
  assert.deepEqual(state.queueDeletes, ["queued_1", "queued_2"]);
  assert.match(fs.readFileSync(running.logFile, "utf8"), /Follow-up removed with the cancel, before Codex started it: update the docs/);
});

test("cancel says which queued messages it removed", async () => {
  const { repo, env, jobId } = await startQueueJob();
  assert.equal(run("node", [SCRIPT, "steer", "--queue", "bump the version"], { cwd: repo, env }).status, 0);
  const cancelled = run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env });
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /- Removed the message still queued for it, which Codex had not started:\n  - bump the version\n/);
});

test("a second worker cannot clear the running job's queue even when it bypasses job selection", async () => {
  const release = path.join(makeTempDir(), "release");
  const { repo, env, jobId, running, readFakeState } = await startQueueJob({ FAKE_CODEX_TURN_RELEASE: release });
  const queued = run("node", [SCRIPT, "steer", jobId, "--queue", "do this once"], { cwd: repo, env });
  assert.equal(queued.status, 0, queued.stderr);
  const module = new URL("../plugins/codex/scripts/lib/codex.mjs", import.meta.url);
  const probe = `import { runAppServerTurn } from ${JSON.stringify(module.href)};
    await runAppServerTurn(process.cwd(), { resumeThreadId: process.argv[1], prompt: "second job" });`;
  const second = run("node", ["--input-type=module", "-e", probe, running.threadId], { cwd: repo, env, timeout: 10000 });
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /another job is already using thread/i);
  const state = readFakeState();
  assert.deepEqual(state.threads.find((thread) => thread.id === running.threadId).queued, ["do this once"]);
  assert.equal(state.queueDeletes, undefined);
  fs.writeFileSync(release, "");
  await waitFor(() => readJob(repo, env, jobId).status === "completed");
  const result = JSON.parse(run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env }).stdout);
  assert.equal(result.storedJob.result.rawOutput, "Follow-up handled: do this once");
  assert.equal(readFakeState().nextTurnId, state.nextTurnId + 1);
});

test("a resume removes what an earlier job left queued on the thread, and says so", () => {
  const { repo, env, readFakeState, statePath } = setUp("review-ok");
  const first = run("node", [SCRIPT, "task", "--json", "look at the parser"], { cwd: repo, env });
  assert.equal(first.status, 0, first.stderr);
  const { threadId } = JSON.parse(first.stdout);

  // What a job that was stopped without a word (its worker killed, an older plugin) leaves behind.
  const state = readFakeState();
  const thread = state.threads.find((candidate) => candidate.id === threadId);
  thread.queued = ["delete the old cache"];
  thread.queuedIds = ["queued_left"];
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "now fix it"], { cwd: repo, env });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(readFakeState().resumeExcludeTurns, true);
  assert.deepEqual(readFakeState().queueDeletes, ["queued_left"]);
  assert.match(
    resumed.stdout,
    /Removed 1 queued follow-up message \("delete the old cache"\) that an earlier job left on this thread: Codex would have started it on its own as the thread was resumed\. Send it again if still wanted\./
  );
});

function resumeWithQueue(extraEnv) {
  const { repo, env, readFakeState, statePath } = setUp("review-ok", extraEnv);
  const first = run("node", [SCRIPT, "task", "--json", "look at the parser"], { cwd: repo, env });
  assert.equal(first.status, 0, first.stderr);
  const { threadId } = JSON.parse(first.stdout);
  const state = readFakeState();
  const thread = state.threads.find((candidate) => candidate.id === threadId);
  thread.queued = ["keep this", "remove this"];
  thread.queuedIds = ["q1", "q2"];
  fs.writeFileSync(statePath, JSON.stringify(state));

  const resumed = run("node", [SCRIPT, "task", "--resume-last", "now fix it"], { cwd: repo, env });
  assert.notEqual(resumed.status, 0);
  assert.match(resumed.stderr, /cannot resume/i);
  const after = readFakeState();
  assert.equal(after.threadResumes, undefined);
  assert.equal(after.turnStartCount, state.turnStartCount);
  return { resumed, after, threadId };
}

test("a failed queue deletion still checks later entries and blocks resume with the remaining queue", () => {
  const { resumed, after, threadId } = resumeWithQueue({ FAKE_CODEX_QUEUE_DELETE_REFUSES_FIRST: "1" });
  assert.match(resumed.stderr, /q1/);
  assert.match(resumed.stderr, /remove this/);
  assert.match(resumed.stderr, /still queued: q1/);
  assert.deepEqual(after.queueDeletes, ["q2"]);
  assert.deepEqual(after.threads.find((entry) => entry.id === threadId).queuedIds, ["q1"]);
});

test("resume leaves the queue alone when the first lookup fails", () => {
  const { resumed, after, threadId } = resumeWithQueue({ FAKE_CODEX_QUEUE_LIST_FAILS: "always" });
  assert.match(resumed.stderr, /queue lookup failed/);
  assert.equal(after.queueDeletes, undefined);
  assert.deepEqual(after.threads.find((entry) => entry.id === threadId).queuedIds, ["q1", "q2"]);
});

test("resume reports successful removals when it cannot verify the empty queue", () => {
  const { resumed, after } = resumeWithQueue({ FAKE_CODEX_QUEUE_LIST_FAILS: "after-delete" });
  assert.match(resumed.stderr, /queue lookup failed/);
  assert.match(resumed.stderr, /keep this.*remove this/);
  assert.deepEqual(after.queueDeletes, ["q1", "q2"]);
});
