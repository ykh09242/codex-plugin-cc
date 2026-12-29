#!/usr/bin/env node

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import {
  BROKER_BUSY_RPC_CODE,
  BROKER_ERROR_SOURCE,
  CLAUDE_PROCESS_NOTIFICATION,
  CodexAppServerClient,
  CAPTURE_ENDED_NOTIFICATION,
  FOLLOW_UP_DROPPED_NOTIFICATION,
  FOLLOW_UP_PENDING_NOTIFICATION,
  FOLLOW_UP_QUEUED_NOTIFICATION,
  FOLLOW_UP_REJECTED_NOTIFICATION,
  RESUMED_TURNS_NOTIFICATION,
  RUNTIME_STOPPED_NOTIFICATION,
  RUN_SETTLED_NOTIFICATION,
  SETTINGS_CHANGED_NOTIFICATION,
  requestWithin
} from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import { isProcessAlive } from "./lib/process.mjs";

const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);
// How often the shared runtime looks whether a Claude Code process it has worked for is still there.
const CLAUDE_PROCESS_CHECK_MS = 60 * 1000;
// How long the shared runtime waits for one answer from Codex while it stops what a client that
// went away was following.
const ABANDONED_STREAM_ANSWER_MS = 10 * 1000;
// Warnings about the Codex setup as a whole (a deprecated setting, a config problem). Codex sends
// them once, often when no client is listening, so the broker keeps them and hands them to every
// client that connects.
const SESSION_WARNING_METHODS = new Set(["deprecationNotice", "configWarning", "windows/worldWritableWarning"]);
const MAX_REMEMBERED_WARNINGS = 20;

function isSessionWarning(message) {
  return SESSION_WARNING_METHODS.has(message?.method) || (message?.method === "warning" && !message.params?.threadId);
}

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function forwardError(method, error) {
  // A synthesized RPC error must not look like Codex refused a message.
  const uncertain = error.rpcCode == null && (method === "turn/steer" || method === "thread/queue/add");
  return buildJsonRpcError(error.rpcCode ?? -32000, error.message, uncertain ? { deliveryUnknown: true } : error.data?.data);
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

// Requests that act on another client's running turn: stopping it, adding to it, queueing a
// message for after it (and listing, editing or removing those messages), pausing the goal that keeps starting new turns, stopping the background
// processes it started, asking it a side question that stays out of its thread, or changing its
// model, effort or speed (with the model catalog and config reads that check such a change).
// Listing and stopping a thread's background processes is also how a run that just ended cleans
// up after itself, by which time the next run's turn may already be streaming.
const TURN_CONTROL_METHODS = new Set([
  "turn/interrupt",
  "turn/steer",
  "thread/queue/add",
  "thread/queue/list",
  "thread/queue/update",
  "thread/queue/delete",
  "thread/goal/clear",
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/clean",
  "thread/turns/list",
  "thread/sample",
  "turn/settings/update",
  "thread/settings/update",
  "model/list",
  "config/read"
]);

const CHANGED_SETTING_FIELDS = ["model", "effort", "serviceTier"];

function isTurnControlRequest(message) {
  if (message?.method === "thread/goal/set") {
    return message.params?.status === "paused";
  }
  return TURN_CONTROL_METHODS.has(message?.method);
}

function isGoalStart(message) {
  return message?.method === "thread/goal/set" && Boolean(message.params?.threadId) && (message.params.status ?? "active") === "active";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint", "owner-check-ms", "answer-wait-ms"],
    booleanOptions: ["exit-with-owner"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;
  writePidFile(pidFile);

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequestSocket = null;
  let activeStreamSocket = null;
  let captureEnded = false;
  let activeStreamThreadIds = null;
  let activeTurnId = null;
  // A goal or queued follow-up keeps the stream between turns. The previous id remains
  // known in that gap, even though no completion can be accepted until the next start.
  let turnRunning = false;
  let earlierTurnIds = new Set();
  // A short first turn can end before this client sets its goal. Only that
  // connection's goal on the same thread can continue the finished turn.
  const finishedBeforeGoal = new WeakMap();
  const pendingStarts = new Set();
  // The threads of the subagents the stream's turn works with: see noteStreamSubagentThreads.
  let activeStreamSubagentThreadIds = new Set();
  // While a thread has an active goal, Codex starts turn after turn on its own; the client that set
  // the goal keeps the stream until the goal stops and its last turn ends.
  let activeGoal = null;
  const sockets = new Set();
  // The connections that have sent anything. One that has not is a command looking whether the
  // runtime is there: it connects, says nothing and leaves, and can still be on its way out when
  // the same command's next connection arrives.
  const spoken = new WeakSet();
  const rememberedWarnings = [];
  let lastRequestSocket = null;
  // The Claude Code processes this runtime has worked for. Claude Code names itself to every
  // command and hook it runs in CLAUDE_PID: the command that starts the runtime hands it down in
  // the environment, and every client says it as it connects.
  const claudeProcesses = new Set();
  let workedForClaude = false;
  // When a client last connected or left. One command opens several connections in a row.
  let lastConnectionAt = Date.now();

  function noteClaudeProcess(value) {
    const pid = Number(value);
    if (Number.isInteger(pid) && pid > 0) {
      claudeProcesses.add(pid);
      workedForClaude = true;
    }
  }

  noteClaudeProcess(process.env.CLAUDE_PID);

  function rememberWarning(message) {
    if (!isSessionWarning(message)) {
      return;
    }
    const key = JSON.stringify([message.method, message.params ?? {}]);
    if (rememberedWarnings.some((entry) => entry.key === key)) {
      return;
    }
    rememberedWarnings.push({ key, message });
    if (rememberedWarnings.length > MAX_REMEMBERED_WARNINGS) {
      rememberedWarnings.shift();
    }
  }

  // Warnings the app server sent while the broker itself was connecting.
  for (const text of appClient.warnings ?? []) {
    rememberWarning({ method: "warning", params: { threadId: null, message: text } });
  }

  // Follow-up messages queued for the stream's thread: Codex starts a turn for each when the
  // current one ends, so the stream stays open for them.
  let queuedFollowUps = 0;

  // When the last stream began on each thread. A turn that a later stream started on a thread
  // is for that stream's client to follow: the clean-up after an earlier stream leaves it alone.
  const streamsBegun = new Map();
  let streamNumber = 0;
  function noteStreamBegun(threadIds) {
    captureEnded = false;
    streamNumber += 1;
    for (const threadId of threadIds) {
      streamsBegun.set(threadId, streamNumber);
    }
  }
  /** Says of a thread, whenever asked later, whether no stream has begun on it since this call. */
  function noStreamSince() {
    const mark = streamNumber;
    return (threadId) => (streamsBegun.get(threadId) ?? 0) <= mark;
  }
  // The clients that said their run is over (RUN_SETTLED_NOTIFICATION) while they had the stream.
  const settledClients = new WeakSet();

  // How long stopAbandonedStream waits for one answer from Codex. The request has gone out by
  // then, so Codex still acts on an interrupt or a clean-up that it answers late or never. The
  // wait is for the order of the steps, and one answer that does not come must not keep the
  // steps after it from being taken. Nothing waits for stopAbandonedStream itself.
  const answerWaitMs = Number(options["answer-wait-ms"]) > 0 ? Number(options["answer-wait-ms"]) : ABANDONED_STREAM_ANSWER_MS;
  const askCodex = (method, params, onLate = null) => requestWithin(appClient, method, params, answerWaitMs, onLate);

  const runningTurnIdIn = (response) => {
    const turn = response?.data?.[0] ?? null;
    return turn?.id && turn.status === "inProgress" ? turn.id : null;
  };

  /**
   * The turn Codex is running on the thread, or null: also for a Codex that cannot say, or
   * does not say in time. For one that says only after that time that a turn runs, `whenLate`
   * is called with the turn, so that a slow answer does not leave the turn running.
   */
  async function readRunningTurnId(threadId, whenLate = null) {
    try {
      const response = await askCodex("thread/turns/list", { threadId, limit: 1, sortDirection: "desc" }, (late) => {
        const turnId = runningTurnIdIn(late);
        if (turnId) {
          whenLate?.(turnId);
        }
      });
      return runningTurnIdIn(response);
    } catch {
      return null;
    }
  }

  /** Takes the messages queued behind the thread's turn off its queue. Best effort. */
  async function dropQueuedFollowUps(threadId, untaken) {
    const queued = [];
    try {
      let cursor = null;
      for (let page = 0; page < 10; page += 1) {
        const response = await askCodex("thread/queue/list", { threadId, ...(cursor ? { cursor } : {}) });
        queued.push(...(response?.data ?? []));
        cursor = response?.nextCursor ?? null;
        if (!cursor) {
          break;
        }
      }
    } catch {
      // An older Codex without queues: nothing is queued there. Or one that stopped answering:
      // what it had listed by then is still taken off.
    }
    // Asked for together: a message that Codex refuses to remove, or does not answer about,
    // neither keeps the others on the queue nor adds its wait to theirs.
    if (untaken(threadId)) {
      await Promise.all(
        queued.map((submission) => askCodex("thread/queue/delete", { threadId, queuedSubmissionId: submission.id }).catch(() => {}))
      );
    }
  }

  /**
   * Stops what a stream's client was following when its connection went away before the stream
   * ended. The client was stopped mid-turn: Claude Code ends a command at Esc, at a timeout it
   * cannot move to the background, and with the subagent or session that ran it, and the stop
   * gate ends its review at its own limit. Nobody follows the turn any more. Left alone it goes
   * on editing files and using Codex, while its job is taken for lost and /codex:cancel no longer
   * reaches it. So the broker does what /codex:cancel would have: it pauses a goal, which would
   * start the next turn, takes the queued follow-up messages off the thread, which would start
   * turns of their own when the thread is resumed, interrupts the turn Codex says is running, and
   * stops the commands that turn left running in the background.
   * It asks Codex rather than remember the turn: Codex does not always report a turn's end (seen
   * after subagent work), so a client can leave in good order while the broker still has its
   * stream, and that turn is over. A Codex that cannot list a thread's turns keeps the turn.
   * The subagents such a turn worked with go with it. Each runs on a thread of its own, with a
   * turn of its own and background commands of its own. A run that ends in good order stops
   * the background commands of every thread it worked with; here nobody is left to do that.
   * And whether Codex ends a subagent's turn with the turn it works for is not relied on: a
   * subagent's turn that Codex still reports as running is interrupted as well.
   * That holds when the stream's own turn is over, too: Codex can have ended it without saying
   * so, and the run can have been stopped while it waited for a subagent. A run that came to
   * its end looks the same from here, though. It does not wait for every turn of a subagent (a
   * later turn on a subagent's thread is not one it follows), and it may have kept the commands
   * on that thread (--keep-processes). So such a run says that it is leaving in good order
   * (`settled`), and its subagents' threads are then left as it left them unless its own turn
   * is found running after all. A client that does not say so, as one from before that notice
   * does not, is taken for one that was stopped.
   * An answer about a running turn that comes after the wait is acted on when it comes: the
   * turn is stopped then, with what goes with it. And nothing is stopped on a thread on which
   * another stream has begun since (`untaken`): what runs there is that stream's.
   */
  async function stopAbandonedStream(threadIds, goal, subagentThreadIds, { settled = false, untaken, startedTurnId = null }) {
    if (goal && !goal.settled && untaken(goal.threadId)) {
      await askCodex("thread/goal/set", { threadId: goal.threadId, status: "paused", origin: "user" }).catch(() => {});
    }
    const clean = async (threadId) => {
      if (untaken(threadId)) {
        await askCodex("thread/backgroundTerminals/clean", { threadId }).catch(() => {});
      }
    };
    // Stops a turn found running, with what it started in the background (a dev server, a
    // watcher): that would go on in this runtime with nothing left to reach it, since the job is
    // recorded as lost, which /codex:cancel refuses and a session's end passes over. Returns
    // whether the turn was this stream's to stop.
    const stopTurn = async (threadId, turnId) => {
      if (!untaken(threadId)) {
        return false;
      }
      await askCodex("turn/interrupt", { threadId, turnId }).catch(() => {});
      await clean(threadId);
      return true;
    };
    // The subagents' threads: a turn that still runs there is stopped. A thread's background
    // commands go with a turn that was stopped: its own, or (`withOwn`) the one it worked for,
    // since a subagent can have ended its turn with a command left running. With neither
    // stopped, the thread is left as the run left it, like the run's own.
    const stopSubagents = async (withOwn) => {
      for (const threadId of subagentThreadIds) {
        const turnId = await readRunningTurnId(threadId, (late) => void stopTurn(threadId, late));
        if (turnId) {
          await stopTurn(threadId, turnId);
        } else if (withOwn) {
          await clean(threadId);
        }
      }
    };
    let stoppedTurn = false;
    for (const threadId of threadIds) {
      if (!untaken(threadId)) {
        continue;
      }
      // If the client left before the start response, that response itself names the turn to
      // interrupt. Otherwise Codex may already have finished it or started a queued follow-up.
      if (!startedTurnId) {
        await dropQueuedFollowUps(threadId, untaken);
      }
      const turnId =
        startedTurnId ??
        (await readRunningTurnId(threadId, (late) => {
          void stopTurn(threadId, late).then((stopped) => (stopped ? stopSubagents(true) : null));
        }));
      // Only a turn that was still running has its background commands stopped: a run that
      // ended in good order has dealt with its own, and may have kept them on purpose
      // (--keep-processes).
      if (turnId && (await stopTurn(threadId, turnId))) {
        stoppedTurn = true;
      }
    }
    if (stoppedTurn || !settled) {
      await stopSubagents(stoppedTurn);
    }
  }

  /**
   * Notes the threads of the subagents that the stream's turn works with. Codex says of a thread
   * it starts whose subagent it is, names the threads a collaboration tool call goes to, and
   * reports a subagent's activity on the thread it works for. A subagent's own subagents are
   * told of in the same ways on that subagent's thread. A thread that nothing ties to the
   * stream is not noted: it can be another job's, with background commands that job kept.
   */
  function streamEvent(message) {
    const { method, params } = message;
    if (method === "thread/started") {
      const thread = params?.thread;
      return thread?.parentThreadId ? { method, threadId: thread.parentThreadId, children: [thread.id] } : null;
    }
    const threadId = params?.threadId;
    if (method === "item/started" || method === "item/completed") {
      const item = params?.item;
      if (item?.type === "collabAgentToolCall" && Array.isArray(item.receiverThreadIds)) {
        return { method, threadId, turnId: params.turnId, children: item.receiverThreadIds };
      } else if (item?.type === "subAgentActivity") {
        return { method, threadId, turnId: params.turnId, children: [item.agentThreadId] };
      }
    }
    if (method === "turn/started" || method === "turn/completed") {
      return { method, threadId, turnId: params?.turn?.id, status: params?.turn?.status };
    }
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      return { method, threadId, turnId: params?.turnId, status: params?.goal?.status };
    }
    return null;
  }

  function noteStreamSubagentThreads(event, threads, subagents, turnId) {
    if (!event.children || (!threads.has(event.threadId) && !subagents.has(event.threadId))) {
      return;
    }
    if (threads.has(event.threadId) && turnId && event.turnId && event.turnId !== turnId) {
      return;
    }
    for (const threadId of event.children) {
      if (typeof threadId === "string" && threadId && !threads.has(threadId)) {
        subagents.add(threadId);
      }
    }
  }

  function clearSocketOwnership(socket) {
    for (const pending of pendingStarts) {
      if (pending.socket === socket) {
        pendingStarts.delete(pending);
      }
    }
    if (lastRequestSocket === socket) {
      lastRequestSocket = null;
    }
    if (activeRequestSocket === socket) {
      activeRequestSocket = null;
    }
    if (activeStreamSocket === socket) {
      const threadIds = [...(activeStreamThreadIds ?? [])];
      const subagentThreadIds = [...activeStreamSubagentThreadIds];
      const goal = activeGoal;
      endStream();
      // On its own way down the broker closes every connection itself, and Codex with them.
      if (!shuttingDown) {
        void stopAbandonedStream(threadIds, goal, subagentThreadIds, { settled: settledClients.has(socket), untaken: noStreamSince() });
      }
    }
  }

  function endStream() {
    earlierTurnIds = new Set();
    activeStreamSocket = null;
    activeStreamThreadIds = null;
    activeTurnId = null;
    turnRunning = false;
    activeStreamSubagentThreadIds = new Set();
    activeGoal = null;
    queuedFollowUps = 0;
  }

  function trackStreamEvent(event) {
    if (!activeStreamThreadIds) {
      return;
    }
    if (event.children) {
      noteStreamSubagentThreads(event, activeStreamThreadIds, activeStreamSubagentThreadIds, activeTurnId);
      return;
    }
    const { method, threadId, turnId, status } = event;
    if (!activeStreamThreadIds.has(threadId) || (activeGoal && threadId !== activeGoal.threadId) || earlierTurnIds.has(turnId)) {
      return;
    }
    if (method === "turn/started") {
      if (typeof turnId !== "string" || !turnId || turnId === activeTurnId) {
        return;
      }
      // Spend a queued message only when its distinct turn starts. A missing
      // completion must not keep the previous turn in charge of the stream.
      if (!activeGoal && (!turnRunning || activeTurnId)) {
        if (!queuedFollowUps) {
          return;
        }
        queuedFollowUps -= 1;
      }
      if (activeTurnId) {
        earlierTurnIds.add(activeTurnId);
      }
      activeTurnId = turnId;
      turnRunning = true;
    } else if (method === "turn/completed") {
      // A notification for a previous turn on this thread cannot release the current one.
      if (!turnRunning || (activeTurnId && activeTurnId !== turnId)) {
        return;
      }
      activeTurnId = turnId;
      turnRunning = false;
      if (!activeGoal && (!queuedFollowUps || status === "interrupted")) {
        finishedBeforeGoal.set(activeStreamSocket, { threadId, turnId, earlierTurnIds });
        endStream();
      }
    } else if (activeGoal && (!turnId || !activeTurnId || turnId === activeTurnId)) {
      activeGoal.settled = method === "thread/goal/cleared" || status !== "active";
    }
    if (activeGoal?.settled && !turnRunning) {
      endStream();
    }
  }

  function routeNotification(message) {
    rememberWarning(message);
    const target = activeRequestSocket ?? activeStreamSocket;
    if (!target) {
      // A setup warning that trails a request's response still belongs to that client.
      if (isSessionWarning(message) && lastRequestSocket && !lastRequestSocket.destroyed) {
        send(lastRequestSocket, message);
      }
      return;
    }
    send(target, message);
    const event = streamEvent(message);
    if (!event) {
      return;
    }
    // The line reader can deliver the answer and the first notifications before the awaiting
    // start request resumes. Keep only ownership information and never send a notification twice.
    for (const pending of pendingStarts) {
      if (pending.socket === target) {
        pending.events.push(event);
      }
    }
    if (activeStreamSocket === target) {
      trackStreamEvent(event);
    }
  }

  // A turn whose client disconnected before Codex answered its start request.
  function abandonStartedTurn(message, result, pending) {
    const turnId = result?.turn?.id ?? null;
    const threadId = result?.reviewThreadId ?? message.params?.threadId ?? null;
    if (!threadId || !pending || shuttingDown) {
      return;
    }
    const threads = buildStreamThreadIds(message.method, message.params, result);
    const subagents = new Set();
    for (const event of pending.events) {
      noteStreamSubagentThreads(event, threads, subagents, turnId);
    }
    const goal = isGoalStart(message) ? { threadId } : null;
    void stopAbandonedStream([threadId], goal, subagents, { untaken: pending.untaken, startedTurnId: turnId });
  }

  let shuttingDown = false;
  async function shutdown(server, onStoppedListening = null) {
    shuttingDown = true;
    // Stop listening first. A command that comes from here on finds no runtime and starts one,
    // in place of being taken in by one that is on its way out and cannot serve it.
    const listenerClosed = new Promise((resolve) => {
      server.close(() => resolve());
    });
    onStoppedListening?.();
    for (const socket of sockets) {
      socket.end();
    }
    await appClient.close().catch(() => {});
    // A client that never closes its end would hold the broker open forever.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      void listenerClosed.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      if (listenTarget.kind === "unix" && fs.existsSync(listenTarget.path)) {
        fs.unlinkSync(listenTarget.path);
      }
      if (pidFile && fs.existsSync(pidFile)) {
        fs.unlinkSync(pidFile);
      }
    } catch {
      // Already removed by the session's teardown.
    }
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    if (shuttingDown) {
      // Taken by the system just before the runtime stopped listening: its command looks again.
      socket.destroy();
      return;
    }
    sockets.add(socket);
    lastConnectionAt = Date.now();
    socket.setEncoding("utf8");
    let buffer = "";
    let resumedTurns = null;

    socket.on("data", async (chunk) => {
      spoken.add(socket);
      buffer += chunk;
      // Each pass takes the next whole line as the buffer stands then: a request is awaited below,
      // and more data, or the client's disconnect, can arrive in the meantime.
      for (;;) {
        if (!sockets.has(socket)) {
          // Requests a client sent before it left must not take the broker for a dead connection.
          buffer = "";
          return;
        }
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) {
          return;
        }
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);

        if (!line.trim()) {
          continue;
        }

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, {
            id: null,
            error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
          });
          continue;
        }

        if (message.id !== undefined && message.method === "initialize") {
          // The whole answer the protocol defines: the Codex home and platform are the ones of
          // the Codex this broker fronts, under the broker's own name.
          send(socket, {
            id: message.id,
            result: {
              ...(appClient.serverInfo ?? {}),
              userAgent: "codex-companion-broker",
              codexCompanionDeliveryStatus: true
            }
          });
          for (const { message: warning } of rememberedWarnings) {
            send(socket, warning);
          }
          continue;
        }

        if (message.method === "initialized" && message.id === undefined) {
          continue;
        }

        if (message.method === CLAUDE_PROCESS_NOTIFICATION && message.id === undefined) {
          noteClaudeProcess(message.params?.pid);
          continue;
        }

        if (message.method === RESUMED_TURNS_NOTIFICATION && message.id === undefined) {
          // Only the next stream on this connection can claim these previous job ids.
          resumedTurns = message.params;
          continue;
        }

        if (message.method === CAPTURE_ENDED_NOTIFICATION && message.id === undefined) {
          if (activeStreamSocket === socket) {
            captureEnded = true;
          }
          continue;
        }

        if (message.method === RUN_SETTLED_NOTIFICATION && message.id === undefined) {
          // Said of the stream the client has: a run whose turn's end Codex reported has none left.
          if (activeStreamSocket === socket) {
            settledClients.add(socket);
          }
          continue;
        }

        if (message.id !== undefined && message.method === "broker/shutdown") {
          send(socket, { id: message.id, result: {} });
          await shutdown(server);
          process.exit(0);
        }

        if (message.id !== undefined && message.method === "broker/retire") {
          // From a command whose plugin scripts are not the ones this runtime was started from
          // (the plugin was updated or edited since): it wants a runtime that runs its own. The
          // command has looked at the repository's jobs; only the runtime knows who is connected
          // to it right now, and it stays for them.
          const alone =
            !shuttingDown && !activeRequestSocket && !activeStreamSocket && [...sockets].every((other) => other === socket || !spoken.has(other));
          if (!alone) {
            send(socket, { id: message.id, result: { retired: false } });
            continue;
          }
          // A client can check the listener as soon as it sees the reply.
          process.stderr.write("A command that runs other plugin scripts asked for a new runtime; stopping.\n");
          await shutdown(server, () => send(socket, { id: message.id, result: { retired: true } }));
          process.exit(0);
        }

        if (message.id === undefined) {
          continue;
        }

        const allowTurnControlDuringActiveStream =
          isTurnControlRequest(message) && activeStreamSocket && activeStreamSocket !== socket && !activeRequestSocket;

        if (
          ((activeRequestSocket && activeRequestSocket !== socket) || (activeStreamSocket && activeStreamSocket !== socket)) &&
          !allowTurnControlDuringActiveStream
        ) {
          // Codex uses the same code when it is overloaded: the source says this refusal is the
          // broker's own, which is the one a client may answer by running elsewhere.
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.", { source: BROKER_ERROR_SOURCE, reason: "busy" })
          });
          continue;
        }

        // The job can still say "running" while its worker saves the result.
        // Without a stream there is nobody to collect another turn's outcome.
        if (message.method === "thread/queue/add" &&
            (!allowTurnControlDuringActiveStream || captureEnded || activeGoal || !activeStreamThreadIds?.has(message.params?.threadId))) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(-32000, "The job is no longer following this thread. Check its status.")
          });
          continue;
        }

        if (allowTurnControlDuringActiveStream) {
          const threadId = message.params?.threadId ?? null;
          const owner = streamNumber;
          const ownsStream = () => owner === streamNumber && activeStreamSocket && !captureEnded && !activeGoal && activeStreamThreadIds?.has(threadId);
          // A turn can finish while Codex considers the add or asks for a retry.
          // Hold its stream and the client's wait, but report success only on acceptance.
          let pendingAdd = message.method === "thread/queue/add" && ownsStream();
          if (pendingAdd) {
            queuedFollowUps += 1;
            send(activeStreamSocket, { method: FOLLOW_UP_PENDING_NOTIFICATION, params: { threadId } });
          }
          const beforeRetry = () => {
            if (pendingAdd && !ownsStream()) {
              throw new Error("The job ended before Codex could accept the queued message.");
            }
          };
          const dropFollowUp = (notification) => {
            queuedFollowUps = Math.max(0, queuedFollowUps - 1);
            send(activeStreamSocket, { method: notification, params: { threadId } });
            if (!turnRunning && !queuedFollowUps) {
              endStream();
            }
          };
          const observeQueueChange = (result) => {
            if (!ownsStream()) {
              return;
            }
            if (pendingAdd) {
              pendingAdd = false;
              send(activeStreamSocket, { method: FOLLOW_UP_QUEUED_NOTIFICATION, params: { threadId, reserved: true } });
            } else if (message.method === "thread/queue/delete" && result?.deleted) {
              dropFollowUp(FOLLOW_UP_DROPPED_NOTIFICATION);
            }
          };
          try {
            const result = await appClient.request(message.method, message.params ?? {}, observeQueueChange, beforeRetry);
            send(socket, { id: message.id, result });
            // The running job reports the model, effort and speed it runs with. The two requests
            // take or fail on their own: one changes the turn that is running, the other the turns
            // Codex starts next, and the job is told which.
            const settingsScope =
              message.method === "thread/settings/update" ? "thread" : message.method === "turn/settings/update" && result?.status === "applied" ? "turn" : null;
            if (settingsScope && activeStreamSocket && activeStreamThreadIds?.has(threadId)) {
              const changed = Object.fromEntries(
                CHANGED_SETTING_FIELDS.filter((field) => message.params[field] !== undefined).map((field) => [field, message.params[field]])
              );
              send(activeStreamSocket, { method: SETTINGS_CHANGED_NOTIFICATION, params: { threadId, scope: settingsScope, ...changed } });
            }
          } catch (error) {
            const forwarded = forwardError(message.method, error);
            if (pendingAdd && ownsStream()) {
              if (forwarded.data?.deliveryUnknown) {
                // Codex may still start this turn. Keep the reservation until its
                // start, a confirmed removal, or the client's usual follow-up timeout.
                send(activeStreamSocket, { method: FOLLOW_UP_QUEUED_NOTIFICATION, params: { threadId, reserved: true, deliveryUnknown: true } });
              } else {
                dropFollowUp(FOLLOW_UP_REJECTED_NOTIFICATION);
              }
            }
            send(socket, {
              id: message.id,
              error: forwarded
            });
          }
          continue;
        }

        const isStreaming = STREAMING_METHODS.has(message.method);
        const pending = isStreaming || isGoalStart(message) ? { socket, events: [], untaken: noStreamSince() } : null;
        if (pending) {
          pendingStarts.add(pending);
        }
        activeRequestSocket = socket;
        lastRequestSocket = socket;

        try {
          const result = await appClient.request(message.method, message.params ?? {});
          if (!sockets.has(socket)) {
            // The client left while Codex was answering. It must not get the stream: another
            // client may hold it by now, and would stop hearing from its own turn. Nobody is left
            // to follow the turn this request started either, so stop it.
            abandonStartedTurn(message, result, pending);
            continue;
          }
          // A worker can finish from this reply alone. Close admission before
          // releasing the request slot, even if the worker stalls saving its
          // result. A previously reserved follow-up still belongs to the job.
          if (message.method === "thread/turns/list" && activeStreamSocket === socket &&
              !activeGoal && activeTurnId && activeStreamThreadIds?.has(message.params?.threadId)) {
            const latest = result?.data?.[0];
            if (latest?.id === activeTurnId && ["completed", "failed", "interrupted"].includes(latest.status)) {
              turnRunning = false;
              if (!queuedFollowUps || latest.status === "interrupted") {
                captureEnded = true;
              }
            }
          }
          send(socket, { id: message.id, result });
          if (isStreaming) {
            finishedBeforeGoal.delete(socket);
            activeStreamSocket = socket;
            activeStreamThreadIds = buildStreamThreadIds(message.method, message.params ?? {}, result);
            earlierTurnIds = new Set(resumedTurns?.threadId === message.params?.threadId && Array.isArray(resumedTurns?.turnIds)
              ? resumedTurns.turnIds : []);
            resumedTurns = null;
            activeTurnId = result?.turn?.id ?? null;
            turnRunning = true;
            activeStreamSubagentThreadIds = new Set();
            noteStreamBegun(activeStreamThreadIds);
            settledClients.delete(socket);
          } else if (isGoalStart(message) && (!activeStreamSocket || activeStreamSocket === socket)) {
            // Set during the client's own turn, the goal takes over that turn; set on an idle
            // thread, it starts one.
            const hadStream = activeStreamSocket === socket;
            activeStreamSocket = socket;
            activeStreamThreadIds = activeStreamThreadIds ?? new Set();
            activeStreamThreadIds.add(message.params.threadId);
            activeGoal = { threadId: message.params.threadId, settled: false };
            if (!hadStream) {
              const previous = finishedBeforeGoal.get(socket);
              if (previous?.threadId === message.params.threadId) {
                activeTurnId = previous.turnId;
                earlierTurnIds = previous.earlierTurnIds;
              }
              finishedBeforeGoal.delete(socket);
              noteStreamBegun([message.params.threadId]);
              settledClients.delete(socket);
            }
          }
          for (const event of pending?.events ?? []) {
            trackStreamEvent(event);
          }
        } catch (error) {
          send(socket, {
            id: message.id,
            error: forwardError(message.method, error)
          });
        } finally {
          if (pending) {
            pendingStarts.delete(pending);
          }
          // A failed request (including a turn status lookup) does not end the stream.
          if (activeRequestSocket === socket && ![...pendingStarts].some((start) => start.socket === socket)) {
            activeRequestSocket = null;
          }
        }
      }
    });

    socket.on("close", () => {
      sockets.delete(socket);
      lastConnectionAt = Date.now();
      clearSocketOwnership(socket);
    });

    socket.on("error", () => {
      sockets.delete(socket);
      clearSocketOwnership(socket);
    });
  });

  // Without its Codex the broker can only fail requests, and the turns it streamed never end:
  // stop, so clients see the connection close and the next command starts a new runtime.
  void appClient.exitPromise.then(async () => {
    if (shuttingDown) {
      return;
    }
    const reason = appClient.exitError?.message ?? "codex app-server exited.";
    process.stderr.write(`${reason}\n`);
    for (const socket of sockets) {
      send(socket, { method: RUNTIME_STOPPED_NOTIFICATION, params: { message: reason } });
    }
    await shutdown(server);
    process.exit(1);
  });

  if (options["exit-with-owner"]) {
    // A runtime started for one job: its owner holds the other end of stdin, which closes when
    // the owner exits, however that happens.
    const stopWithOwner = async () => {
      if (shuttingDown) {
        return;
      }
      await shutdown(server);
      process.exit(0);
    };
    process.stdin.on("end", stopWithOwner);
    process.stdin.on("close", stopWithOwner);
    process.stdin.on("error", stopWithOwner);
    process.stdin.resume();
  } else {
    // The repository's shared runtime. Only a session's end stops it, and only the end of a
    // session whose hook ran in this folder: a Claude Code that was killed, or that ended its
    // session in another folder, left the runtime running (this process, Codex and what Codex
    // started) until the machine restarted. So the runtime also looks at who it has worked for.
    // Once none of those Claude Code processes is left and nothing has been connected for the
    // time between two looks, it stops, as the session's end would have stopped it. A job's
    // worker stays connected while it runs, so a job that is under way is finished first. A
    // runtime that was never told of a Claude Code process (a command run by hand, an older
    // Claude Code) stays, as before.
    const checkMs = Number(options["owner-check-ms"]) > 0 ? Number(options["owner-check-ms"]) : CLAUDE_PROCESS_CHECK_MS;
    setInterval(() => {
      for (const pid of claudeProcesses) {
        if (!isProcessAlive(pid)) {
          claudeProcesses.delete(pid);
        }
      }
      if (shuttingDown || !workedForClaude || claudeProcesses.size > 0 || sockets.size > 0 || Date.now() - lastConnectionAt < checkMs) {
        return;
      }
      process.stderr.write("No Claude Code process that used this runtime is left; stopping.\n");
      void shutdown(server).then(() => process.exit(0));
    }, checkMs).unref();
  }

  process.on("SIGTERM", async () => {
    await shutdown(server);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await shutdown(server);
    process.exit(0);
  });

  server.listen(listenTarget.path);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
