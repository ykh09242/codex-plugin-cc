/**
 * @typedef {Error & { data?: unknown, rpcCode?: number }} ProtocolError
 * @typedef {import("./app-server-protocol").AppServerMethod} AppServerMethod
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").AppServerNotificationHandler} AppServerNotificationHandler
 * @typedef {import("./app-server-protocol").ClientInfo} ClientInfo
 * @typedef {import("./app-server-protocol").CodexAppServerClientOptions} CodexAppServerClientOptions
 * @typedef {import("./app-server-protocol").InitializeCapabilities} InitializeCapabilities
 */
import fs from "node:fs";
import net from "node:net";
import process from "node:process";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { parseBrokerEndpoint } from "./broker-endpoint.mjs";
import { ensureBrokerSession, loadBrokerSession } from "./broker-lifecycle.mjs";
import { defaultShell, spawnInvocation, terminateProcessTree } from "./process.mjs";

const PLUGIN_MANIFEST_URL = new URL("../../.claude-plugin/plugin.json", import.meta.url);
const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(PLUGIN_MANIFEST_URL, "utf8"));

export const BROKER_ENDPOINT_ENV = "CODEX_COMPANION_APP_SERVER_ENDPOINT";
export const BROKER_BUSY_RPC_CODE = -32001;
/** Marks an error as the broker's own (`error.data.source`), not one it passes on from Codex. */
export const BROKER_ERROR_SOURCE = "codex-companion-broker";
const BROKER_BUSY_MESSAGE = "Shared Codex broker is busy.";

/**
 * Whether the shared broker refused a request because another client's request or turn holds it.
 * Codex answers with the same code when its own input queue is full ("Server overloaded; retry
 * later."), which the broker passes on: that one is retried where it was sent, never taken as a
 * reason to run somewhere else. A broker of an older plugin version does not name its source, so
 * its message is matched instead.
 */
export function isBrokerBusyError(error) {
  if (error?.rpcCode !== BROKER_BUSY_RPC_CODE) {
    return false;
  }
  const detail = error.data?.data ?? null;
  return detail?.source === BROKER_ERROR_SOURCE ? detail.reason === "busy" : error.data?.message === BROKER_BUSY_MESSAGE;
}

/** Codex turned the request away unread because its input queue was full: it can be sent again. */
export function isCodexOverloadError(error) {
  return error?.rpcCode === BROKER_BUSY_RPC_CODE && !isBrokerBusyError(error);
}

// How long to wait before sending an overloaded Codex the same request again.
const OVERLOAD_RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000];
// Requests that start a turn: once Codex accepts one, the run exists there and must not be started again elsewhere.
const TURN_STARTING_METHODS = new Set(["turn/start", "review/start"]);

/** @type {ClientInfo} */
const DEFAULT_CLIENT_INFO = {
  title: "Codex Plugin",
  name: "Claude Code",
  version: PLUGIN_MANIFEST.version ?? "0.0.0"
};

/** @type {InitializeCapabilities} */
const DEFAULT_CAPABILITIES = {
  // Plan mode, permission profiles, the follow-up queue and background terminal cleanup are only
  // served to clients that opt into Codex's experimental API. Opting in changes nothing else: the
  // stable requests and notifications the plugin uses look the same either way.
  experimentalApi: true,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta"
  ]
};

// Notifications that carry a warning for the user, such as a model or setting Codex is retiring.
// They can arrive outside any turn (on initialize or thread/start), so every client keeps them.
const WARNING_NOTIFICATIONS = new Set(["deprecationNotice", "configWarning", "warning", "windows/worldWritableWarning"]);

/** One line for a Codex warning notification, or null when it has no text. */
export function describeCodexWarning(message) {
  const params = message?.params ?? {};
  if (message?.method === "windows/worldWritableWarning") {
    return describeWorldWritableWarning(params);
  }
  const summary = String(params.summary ?? params.message ?? "").trim();
  if (!summary) {
    return null;
  }
  const details = String(params.details ?? "").trim();
  const where = typeof params.path === "string" && params.path ? ` (${params.path})` : "";
  return `${summary}${where}${details ? ` ${details}` : ""}`.replace(/\s+/g, " ");
}

/**
 * Codex's Windows sandbox runs commands as a restricted user, which can still write wherever every
 * user may: Codex names such folders it found (a sample, and how many more).
 */
function describeWorldWritableWarning(params) {
  if (params.failedScan) {
    return "Codex could not check for folders every Windows user can write, which sandboxed commands could still change.";
  }
  const paths = (Array.isArray(params.samplePaths) ? params.samplePaths : []).filter(Boolean);
  if (paths.length === 0) {
    return null;
  }
  const more = Number(params.extraCount) > 0 ? ` and ${params.extraCount} more` : "";
  return `Every Windows user can write ${paths.join(", ")}${more}, so commands Codex sandboxes can still change them.`;
}

/**
 * Codex asks its questions for a person (request_user_input, mostly in plan mode) only as a server
 * request, which the client answers itself. It passes each one on to its notification handler
 * under this name, so a run can report what Codex asked; the broker forwards it like any other.
 */
export const CODEX_QUESTIONS_NOTIFICATION = "codexCompanion/questionsAsked";

/**
 * The broker tells the client whose turn a queued follow-up message (`thread/queue/add` from
 * `/codex:steer --queue`) belongs to, so it waits for the turn Codex starts with it.
 */
export const FOLLOW_UP_QUEUED_NOTIFICATION = "codexCompanion/followUpQueued";
export const FOLLOW_UP_PENDING_NOTIFICATION = "codexCompanion/followUpPending";
// Only clients that count pending adds should release one when Codex refuses it.
export const FOLLOW_UP_REJECTED_NOTIFICATION = "codexCompanion/followUpRejected";

/**
 * The broker tells the same client that a queued follow-up message was taken off the queue
 * (`thread/queue/delete` from `/codex:steer --unqueue`), so it stops waiting for that turn.
 */
export const FOLLOW_UP_DROPPED_NOTIFICATION = "codexCompanion/followUpDropped";

/**
 * The broker tells the client whose turn is running that another client changed the thread's
 * model, effort or speed (`thread/settings/update` from `/codex:steer --model/--effort/--speed`),
 * with the fields that changed, so the job reports the settings it ends with.
 */
export const SETTINGS_CHANGED_NOTIFICATION = "codexCompanion/settingsChanged";

/**
 * The broker tells every client why it is stopping when its Codex exits, so a run cut off mid-turn
 * can say what happened instead of only that the connection closed.
 */
export const RUNTIME_STOPPED_NOTIFICATION = "codexCompanion/runtimeStopped";

/**
 * A client tells the shared runtime which Claude Code process its command runs for: Claude Code
 * names itself to every command and hook it runs in CLAUDE_PID. The runtime stops by itself once
 * none of the processes it has worked for is left, which is what a session's end would have done
 * had its hook run there.
 */
export const CLAUDE_PROCESS_NOTIFICATION = "codexCompanion/claudeProcess";

/**
 * A client tells the runtime, as the last thing before it leaves, that its run is over: it has
 * taken the turn it started as ended and has dealt with what the turn left. Codex does not always
 * report a turn's end, so the runtime can still have the run's stream then, and could not tell
 * such a client from one that was stopped while it waited for a subagent. A client that was
 * stopped never says it, and a runtime that does not know the notification passes over it.
 */
export const RUN_SETTLED_NOTIFICATION = "codexCompanion/runSettled";
// The worker has stopped collecting turns but still owns cleanup until runSettled.
export const CAPTURE_ENDED_NOTIFICATION = "codexCompanion/captureEnded";
export const RESUMED_TURNS_NOTIFICATION = "codexCompanion/resumedTurns";

// Codex's own guidance for request_user_input puts the recommended option first; this answer lets
// it go on with that choice and keep it visible, instead of leaving the question blank.
export const UNANSWERED_QUESTION_REPLY =
  "Nobody can answer during this run. Go with the option you recommend and state that choice as an assumption in your answer, so it can be changed later.";

/**
 * The answer that turns down a request Codex sends for a person to answer (an approval, an MCP
 * form, a question). Nobody can answer one in the middle of a plugin run, so the plugin declines
 * it the way a person would, and Codex carries on, instead of failing the request outright. A
 * question gets a reply that tells Codex to take its recommended option and say so.
 * Returns null for requests that are not questions for a person.
 */
export function declineServerRequest(method, params = null) {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "decline" };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null };
    case "item/tool/requestUserInput": {
      const questions = Array.isArray(params?.questions) ? params.questions : [];
      const answers = {};
      for (const question of questions) {
        if (question?.id) {
          answers[question.id] = { answers: [UNANSWERED_QUESTION_REPLY] };
        }
      }
      return { answers };
    }
    case "applyPatchApproval":
    case "execCommandApproval":
      return { decision: { denied: { rejection: "Nobody can approve this during a Codex plugin run." } } };
    default:
      return null;
  }
}

/**
 * A shared runtime started by an older plugin version did not opt into Codex's experimental API,
 * so Codex refuses the options that need it. It lives as long as the Claude Code session that
 * started it, so say how to get one that serves them.
 */
export function explainStaleRuntimeError(text) {
  if (!/requires experimentalApi capability/i.test(String(text ?? ""))) {
    return text;
  }
  return `${text}. The shared Codex runtime of this Claude Code session was started by an older version of the plugin; start a new Claude Code session to use this option.`;
}

/**
 * Sends a request and waits for its answer no longer than `timeoutMs`. The request has gone out
 * either way, and Codex acts on it: only the waiting ends, the way a refusal ends it, so that a
 * caller with more steps to take is not held by an answer that never comes. An answer that
 * comes later goes to `onLate`, for a caller that still has something to do with it, and is
 * dropped otherwise; a refusal that comes later is dropped. The timer does not keep the process
 * running.
 *
 * @param {{ request: (method: string, params: object) => Promise<any> }} client
 * @param {string} method
 * @param {object} params
 * @param {number} timeoutMs
 * @param {((answer: any) => void) | null} [onLate]
 * @returns {Promise<any>}
 */
export function requestWithin(client, method, params, timeoutMs, onLate = null) {
  return new Promise((resolve, reject) => {
    let waiting = true;
    const timer = setTimeout(() => {
      waiting = false;
      reject(new Error(`Codex did not answer ${method} within ${timeoutMs} ms.`));
    }, timeoutMs);
    timer.unref?.();
    // The request can also throw before it is sent, as one on a closed connection does.
    Promise.resolve()
      .then(() => client.request(method, params))
      .then(
        (answer) => {
          clearTimeout(timer);
          if (waiting) {
            resolve(answer);
          } else {
            onLate?.(answer);
          }
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      )
      // Nothing waits for what a caller does with a late answer, so nothing is there to take
      // what it throws.
      .catch(() => {});
  });
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function createProtocolError(message, data) {
  const error = /** @type {ProtocolError} */ (new Error(message));
  error.data = data;
  if (data?.code !== undefined) {
    error.rpcCode = data.code;
  }
  return error;
}

class AppServerClientBase {
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.closed = false;
    this.exitError = null;
    /** @type {AppServerNotificationHandler | null} */
    this.notificationHandler = null;
    this.lineBuffer = "";
    this.transport = "unknown";
    /** A lost reply cannot tell us whether the turn started. */
    this.turnStartSent = false;
    /** Whether Codex accepted a turn this client asked it to start. */
    this.turnAccepted = false;
    /** Whether this client sends a request again when Codex answers that it is overloaded. */
    this.retriesOverload = false;
    /** Whether this client talks to a runtime started for its job alone. */
    this.ownedRuntime = false;
    /**
     * What the server answered to `initialize`: its user agent, Codex home and platform.
     * @type {(import("./app-server-protocol").InitializeResponse & { codexCompanionDeliveryStatus?: boolean }) | null}
     */
    this.serverInfo = null;
    /** @type {string[]} */
    this.warnings = [];
    /** @type {string[]} */
    this.declinedRequests = [];

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /** The message a failed request reports. The shared runtime adds why an option it predates fails. */
  explainRequestError(text) {
    return text;
  }

  /**
   * @template {AppServerMethod} M
   * @param {M} method
   * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
   * @param {(result: import("./app-server-protocol").AppServerResponse<M>) => void} [onResult] Observes success before the next protocol line.
   * @param {() => void} [beforeRetry] Rechecks ownership after an overload delay.
   * @returns {Promise<import("./app-server-protocol").AppServerResponse<M>>}
   */
  async request(method, params, onResult, beforeRetry) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await this.requestOnce(method, params, onResult);
        if (TURN_STARTING_METHODS.has(method)) {
          this.turnAccepted = true;
        }
        return result;
      } catch (error) {
        // The client that talks to Codex itself sends the request again; one behind the shared
        // broker leaves that to the broker, which is that client.
        if (!this.retriesOverload || !isCodexOverloadError(error) || attempt >= OVERLOAD_RETRY_DELAYS_MS.length || this.closed) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, OVERLOAD_RETRY_DELAYS_MS[attempt]));
        beforeRetry?.();
      }
    }
  }

  requestOnce(method, params, onResult) {
    if (this.closed) {
      throw new Error("codex app-server client is closed.");
    }
    // Nothing answers once the connection is gone: a request sent then would wait forever.
    if (this.exitResolved) {
      return Promise.reject(this.exitError ?? new Error(this.describeLostConnection()));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method, onResult });
      this.sendMessage({ id, method, params });
      if (TURN_STARTING_METHODS.has(method)) {
        this.turnStartSent = true;
      }
    });
  }

  notify(method, params = {}) {
    if (this.closed) {
      return;
    }
    this.sendMessage({ method, params });
  }

  handleChunk(chunk) {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      this.handleLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(createProtocolError(`Failed to parse codex app-server JSONL: ${error.message}`, { line }));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);

      if (message.error) {
        const text = this.explainRequestError(message.error.message ?? `codex app-server ${pending.method} failed.`);
        pending.reject(createProtocolError(text, message.error));
      } else {
        const result = message.result ?? {};
        pending.resolve(result);
        // Resolving schedules the caller after this whole chunk. A broker tracking
        // a queue change must see it before the very next line in that chunk.
        try {
          pending.onResult?.(result);
        } catch {
          // The request already succeeded. Never retry it or lose later lines.
          process.stderr.write(`Failed to observe the response to ${pending.method}.\n`);
        }
      }
      return;
    }

    if (message.method === RUNTIME_STOPPED_NOTIFICATION) {
      this.runtimeStopReason = String(message.params?.message ?? "").trim() || null;
      return;
    }

    if (message.method && WARNING_NOTIFICATIONS.has(message.method)) {
      const warning = describeCodexWarning(message);
      if (warning && !this.warnings.includes(warning)) {
        this.warnings.push(warning);
      }
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(/** @type {AppServerNotification} */ (message));
    }
  }

  handleServerRequest(message) {
    const result = declineServerRequest(message.method, message.params);
    if (result) {
      this.declinedRequests.push(message.method);
      this.sendMessage({ id: message.id, result });
      if (message.method === "item/tool/requestUserInput" && this.notificationHandler) {
        const { threadId = null, turnId = null, questions = [] } = message.params ?? {};
        this.notificationHandler(
          /** @type {any} */ ({ method: CODEX_QUESTIONS_NOTIFICATION, params: { threadId, turnId, questions } })
        );
      }
      return;
    }
    this.sendMessage({
      id: message.id,
      error: buildJsonRpcError(-32601, `Unsupported server request: ${message.method}`)
    });
  }

  handleExit(error) {
    if (this.exitResolved) {
      return;
    }

    this.exitResolved = true;
    this.exitError = error ?? null;

    for (const pending of this.pending.values()) {
      pending.reject(this.exitError ?? new Error(this.describeLostConnection()));
    }
    this.pending.clear();
    this.resolveExit(undefined);
  }

  /** Why requests and a running turn stop getting answers once the connection is gone. */
  describeLostConnection() {
    return "codex app-server connection closed.";
  }

  sendMessage(_message) {
    throw new Error("sendMessage must be implemented by subclasses.");
  }
}

class SpawnedCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "direct";
    this.retriesOverload = true;
  }

  async initialize() {
    const shell = defaultShell();
    const invocation = spawnInvocation("codex", ["app-server"], shell);
    this.proc = spawn(invocation.file, invocation.args, {
      cwd: this.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell,
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    this.proc.on("error", (error) => {
      this.handleExit(error);
    });

    // Writing to a Codex that already exited fails with EPIPE on stdin; without a listener that
    // error would crash the companion instead of being reported as the exit it is.
    this.proc.stdin.on("error", () => {});

    const reportExit = (code, signal) => {
      const stderr = this.stderr.trim();
      const detail =
        code === 0
          ? null
          : createProtocolError(
              `codex app-server exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).${stderr ? `\n${stderr}` : ""}`
            );
      this.handleExit(detail);
    };
    // 'exit' can come before the last lines Codex wrote (a response, its error on stderr) are
    // read; 'close' comes after them. A process that left its pipes to a child never closes them,
    // so 'exit' still reports it shortly after.
    let exitTimer = null;
    this.proc.on("exit", (code, signal) => {
      exitTimer = setTimeout(() => reportExit(code, signal), 250);
    });
    this.proc.on("close", (code, signal) => {
      clearTimeout(exitTimer);
      reportExit(code, signal);
    });

    this.readline = readline.createInterface({ input: this.proc.stdout });
    this.readline.on("line", (line) => {
      this.handleLine(line);
    });

    this.serverInfo = await this.request("initialize", {
      clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
    });
    this.notify("initialized", {});
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }

    this.closed = true;

    if (this.readline) {
      this.readline.close();
    }

    if (this.proc && !this.proc.killed) {
      this.proc.stdin.end();
      setTimeout(() => {
        if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
          // On Windows with shell: true, the direct child is cmd.exe.
          // Use terminateProcessTree to kill the entire tree including
          // the grandchild node process.
          if (process.platform === "win32") {
            try {
              terminateProcessTree(this.proc.pid);
            } catch {
              // Best-effort cleanup inside an unref'd timer — swallow errors
              // to avoid crashing the host process during shutdown.
            }
          } else {
            this.proc.kill("SIGTERM");
          }
        }
      }, 50).unref?.();
    }

    await this.exitPromise;
  }

  describeLostConnection() {
    return "codex app-server exited before it answered.";
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const stdin = this.proc?.stdin;
    if (!stdin) {
      throw new Error("codex app-server stdin is not available.");
    }
    stdin.write(line);
  }
}

// Connecting and the broker's own answer to `initialize` take milliseconds; the rest is room for
// a machine under load.
const BROKER_HANDSHAKE_TIMEOUT_MS = 5000;

class BrokerCodexAppServerClient extends AppServerClientBase {
  constructor(cwd, options = {}) {
    super(cwd, options);
    this.transport = "broker";
    this.endpoint = options.brokerEndpoint;
  }

  explainRequestError(text) {
    return explainStaleRuntimeError(text);
  }

  describeLostConnection() {
    return this.runtimeStopReason
      ? `The shared Codex runtime stopped: ${this.runtimeStopReason}`
      : "The connection to the shared Codex runtime closed before it answered; it stopped or Codex in it exited.";
  }

  async initialize() {
    // One deadline for the whole handshake: a broker that takes the connection and then never
    // answers `initialize` (hung, or stopped mid-start) would otherwise hold the command for good.
    const timeoutMs = this.options.connectTimeoutMs ?? BROKER_HANDSHAKE_TIMEOUT_MS;
    let timer = null;
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = Object.assign(new Error("Timed out connecting to the Codex app-server broker."), {
          code: "ETIMEDOUT"
        });
        reject(error);
      }, timeoutMs);
    });
    const handshake = (async () => {
      await new Promise((resolve, reject) => {
        const target = parseBrokerEndpoint(this.endpoint);
        this.socket = net.createConnection({ path: target.path });
        this.socket.setEncoding("utf8");
        this.socket.on("connect", resolve);
        this.socket.on("data", (chunk) => {
          this.handleChunk(chunk);
        });
        this.socket.on("error", (error) => {
          if (!this.exitResolved) {
            reject(error);
          }
          this.handleExit(error);
        });
        this.socket.on("close", () => {
          this.handleExit(this.exitError);
        });
      });
      this.serverInfo = await this.request("initialize", {
        clientInfo: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
        capabilities: this.options.capabilities ?? DEFAULT_CAPABILITIES
      });
    })();
    // Whichever loses the race still settles; its outcome is already reported by the other.
    handshake.catch(() => {});
    try {
      await Promise.race([handshake, deadline]);
    } catch (error) {
      // connect() has no client to return yet. Carry the connection and acceptance state
      // back to the caller even when it found the broker through the repository record.
      this.socket?.destroy();
      this.handleExit(error);
      throw Object.assign(error, { transport: this.transport, turnAccepted: this.turnAccepted });
    } finally {
      clearTimeout(timer);
    }
    this.notify("initialized", {});
    const claudePid = Number((this.options.env ?? process.env).CLAUDE_PID);
    if (Number.isInteger(claudePid) && claudePid > 0) {
      this.notify(CLAUDE_PROCESS_NOTIFICATION, { pid: claudePid });
    }
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }

    this.closed = true;
    if (this.socket) {
      this.socket.end();
    }
    await this.exitPromise;
  }

  sendMessage(message) {
    const line = `${JSON.stringify(message)}\n`;
    const socket = this.socket;
    if (!socket) {
      throw new Error("codex app-server broker connection is not connected.");
    }
    socket.write(line);
  }
}

export class CodexAppServerClient {
  static async connect(cwd, options = {}) {
    let brokerEndpoint = null;
    // Whether the endpoint is the one the repository's record named, or one started just now.
    let lookedUp = false;
    if (!options.disableBroker) {
      brokerEndpoint = options.brokerEndpoint ?? options.env?.[BROKER_ENDPOINT_ENV] ?? process.env[BROKER_ENDPOINT_ENV] ?? null;
      if (!brokerEndpoint && options.reuseExistingBroker) {
        brokerEndpoint = loadBrokerSession(cwd)?.endpoint ?? null;
      }
      if (!brokerEndpoint && !options.reuseExistingBroker) {
        const brokerSession = await ensureBrokerSession(cwd, { env: options.env });
        brokerEndpoint = brokerSession?.endpoint ?? null;
        lookedUp = Boolean(brokerEndpoint);
      }
    }
    const open = (endpoint) =>
      endpoint ? new BrokerCodexAppServerClient(cwd, { ...options, brokerEndpoint: endpoint }) : new SpawnedCodexAppServerClient(cwd, options);
    const client = open(brokerEndpoint);
    try {
      await client.initialize();
      return client;
    } catch (error) {
      // The repository's runtime can stop between the look at its record and the handshake: its
      // session ended, or it stopped with the last Claude Code process it worked for. Nothing has
      // been asked of Codex yet, so look once more, which starts a runtime where none answers. A
      // runtime that took the connection and then said nothing is not asked a second time.
      if (!lookedUp || error?.code === "ETIMEDOUT") {
        throw error;
      }
      await client.close().catch(() => {});
    }
    const again = open((await ensureBrokerSession(cwd, { env: options.env }))?.endpoint ?? null);
    await again.initialize();
    return again;
  }
}
