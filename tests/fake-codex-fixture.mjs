import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { withPath, writeExecutable } from "./helpers.mjs";

export function installFakeCodex(binDir, behavior = "review-ok") {
  const statePath = path.join(binDir, "fake-codex-state.json");
  const scriptPath = path.join(binDir, "codex");
  const source = `#!/usr/bin/env node
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const readline = require("node:readline");

	const STATE_PATH = ${JSON.stringify(statePath)};
	const BEHAVIOR = ${JSON.stringify(behavior)};
	const interruptibleTurns = new Map();
let overloadedOnce = false;
let queueDeleteRefused = false;
	// Threads this app-server process has open: Codex adds to a thread's history only once it is loaded.
	const loadedThreads = new Set();
// How turns ended, for thread/turns/list.
const endedTurns = new Map();
// The permissions a loaded thread runs with. Like Codex, a thread that is already loaded keeps
// them when it is resumed again; only a thread loaded anew takes the ones the resume asks for.
const threadSettings = new Map();

	function loadState() {
	  if (!fs.existsSync(STATE_PATH)) {
	    return { nextThreadId: 1, nextTurnId: 1, appServerStarts: 0, threads: [], capabilities: null, lastInterrupt: null };
	  }
	  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
	}

// Tests read this file while a fake Codex runs, so it is replaced in one rename: written in place,
// a reader could catch it empty. Windows refuses the rename while a reader has the file open.
function saveState(state) {
  const tempPath = STATE_PATH + "." + process.pid + ".tmp";
  fs.writeFileSync(tempPath, JSON.stringify(state, null, 2));
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tempPath, STATE_PATH);
      return;
    } catch (error) {
      const busy = error && (error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY");
      if (!busy || attempt >= 50) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function requiresExperimental(field, message, state) {
  if (!(field in (message.params || {}))) {
    return false;
  }
  return !state.capabilities || state.capabilities.experimentalApi !== true;
}

function now() {
  return Math.floor(Date.now() / 1000);
}

function buildThread(thread) {
  return {
    id: thread.id,
    preview: thread.preview || "",
    ephemeral: Boolean(thread.ephemeral),
    modelProvider: "openai",
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    status: { type: "idle" },
    path: null,
    cwd: thread.cwd,
    cliVersion: "fake-codex",
    source: "appServer",
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: thread.name || null,
    turns: []
  };
}

function buildTurn(id, status = "inProgress", error = null) {
  return { id, status, items: [], error };
}

function buildAccountReadResult() {
  switch (BEHAVIOR) {
    case "logged-out":
    case "refreshable-auth":
    case "auth-run-fails":
      return { account: null, requiresOpenaiAuth: true };
    case "provider-no-auth":
    case "env-key-provider":
      return { account: null, requiresOpenaiAuth: false };
    case "api-key-account-only":
      return { account: { type: "apiKey" }, requiresOpenaiAuth: true };
    default:
      return {
        account: { type: "chatgpt", email: "test@example.com", planType: "plus" },
        requiresOpenaiAuth: true
      };
  }
}

function buildConfigReadResult() {
  switch (BEHAVIOR) {
    case "review-model-configured":
      return { config: { model_provider: "openai", review_model: "gpt-6.2-astra" }, origins: {} };
    case "retiring-config-model":
      return { config: { model_provider: "openai", model: "gpt-5.6-sol", review_model: "gpt-9-imaginary" }, origins: {} };
    case "custom-provider":
      return { config: { model_provider: "local-llm", model: "qwen-coder", model_providers: { "local-llm": { name: "Local LLM", requires_openai_auth: false } } }, origins: {} };
    case "luna-config-model":
      return { config: { model_provider: "openai", model: "gpt-6-luna" }, origins: {} };
    case "plan-tool-off":
      return { config: { model_provider: "openai", tools: { update_plan: { enabled: false } } }, origins: {} };
    case "mcp-servers":
      return {
        config: {
          model_provider: "openai",
          mcp_servers: {
            docs: { command: "docs-mcp", enabled: true },
            broken: { command: "/nonexistent/mcp", enabled: true },
            off: { command: "docs-mcp", enabled: false },
            tracker: { url: "https://tracker.example/mcp", enabled: true }
          }
        },
        origins: {}
      };
    case "provider-no-auth":
      return {
        config: { model_provider: "ollama" },
        origins: {}
      };
    case "env-key-provider":
      return {
        config: {
          model_provider: "openai-custom",
          model_providers: {
            "openai-custom": {
              name: "OpenAI custom",
              env_key: "OPENAI_API_KEY",
              requires_openai_auth: false
            }
          }
        },
        origins: {}
      };
    default:
      return {
        config: { model_provider: "openai" },
        origins: {}
      };
  }
}

// What a folder's own Codex config adds: Codex answers with it only when asked for a folder.
// FAKE_CODEX_FOLDER_CONFIG is JSON such as {"features":{"goals":false},"mcp_servers":{"x":{}}}.
function withFolderConfig(result, cwd) {
  if (!process.env.FAKE_CODEX_FOLDER_CONFIG || !cwd) {
    return result;
  }
  const folder = JSON.parse(process.env.FAKE_CODEX_FOLDER_CONFIG);
  return {
    ...result,
    config: {
      ...result.config,
      ...(folder.features ? { features: { ...(result.config.features || {}), ...folder.features } } : {}),
      ...(folder.mcp_servers ? { mcp_servers: { ...(result.config.mcp_servers || {}), ...folder.mcp_servers } } : {})
    }
  };
}

// Which folder each settings question was asked for, for tests of where setup looks.
function recordCwdRequest(state, method, cwd) {
  state.cwdRequests = (state.cwdRequests || []).concat([{ method, cwd: cwd ?? null }]);
  saveState(state);
}

function catalogModel(model, options = {}) {
  const efforts = options.efforts || ["low", "medium", "high", "xhigh", "max", "ultra"];
  return {
    id: model,
    model,
    upgrade: options.upgrade || null,
    upgradeInfo: options.upgrade ? { model: options.upgrade, upgradeCopy: null, modelLink: null, migrationMarkdown: null, retirementAt: options.retirementAt || null } : null,
    availabilityNux: null,
    displayName: model,
    description: "",
    modelSpecialty: null,
    hidden: Boolean(options.hidden),
    supportedReasoningEfforts: efforts.map((effort) => ({ reasoningEffort: effort, description: "" })),
    defaultReasoningEffort: options.defaultEffort || "medium",
    inputModalities: ["text"],
    supportsPersonality: false,
    multiAgentVersion: null,
    additionalSpeedTiers: [],
    serviceTiers: options.serviceTiers || [],
    defaultServiceTier: null,
    availableAccessPrograms: null,
    isDefault: Boolean(options.isDefault)
  };
}

function modelCatalog() {
  return [
    catalogModel("gpt-6.2-sol", { isDefault: true, serviceTiers: [{ id: "priority", name: "Fast", description: "" }, { id: "ultrafast", name: "Ultrafast", description: "" }] }),
    catalogModel("gpt-6.2-astra", { serviceTiers: [{ id: "priority", name: "Fast", description: "" }] }),
    catalogModel("gpt-6-astra", { defaultEffort: "low" }),
    catalogModel("gpt-6.1-sol"),
    catalogModel("gpt-6-luna", { efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" }),
    catalogModel("gpt-5.6-sol", { hidden: true, upgrade: "gpt-6.2-sol", retirementAt: 1798070400 }),
    // A model with efforts beyond the levels Codex names: "persistent", and one of its own.
    ...(process.env.FAKE_CODEX_PERSISTENT_MODEL ? [catalogModel("gpt-6.2-vigil", { efforts: ["medium", "high", "persistent", "deep-think"] })] : [])
  ];
}

const PERMISSION_PROFILES = [
  { id: ":read-only", description: "Read files only", allowed: true },
  { id: ":workspace", description: "Write in the workspace", allowed: true },
  { id: ":danger-full-access", description: "No sandbox", allowed: true },
  { id: "docs-only", description: "Write only under docs", allowed: true },
  { id: "locked", description: "Blocked by requirements", allowed: false }
];

function schemaPayload(schema) {
  if (BEHAVIOR === "schema-not-json") {
    return "Here is what I found: two files.";
  }
  const sample = { string: "value", number: 1, integer: 1, boolean: true, array: [], object: {} };
  const answer = {};
  for (const [name, property] of Object.entries(schema.properties || {})) {
    answer[name] = name === "summary" ? "Structured answer." : sample[property.type] ?? null;
  }
  return JSON.stringify(answer);
}

function checkPermissions(message, state) {
  if (message.params.permissions == null) {
    return;
  }
  if (!state.capabilities || state.capabilities.experimentalApi !== true) {
    throw new Error(message.method + ".permissions requires experimentalApi capability");
  }
  if (message.params.sandbox != null) {
    throw new Error("permissions cannot be combined with sandbox");
  }
}

function sandboxPolicyFor(mode) {
  if (mode === "workspace-write") {
    return { type: "workspaceWrite", writableRoots: ["/configured/extra"], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  }
  if (mode === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  return { type: "readOnly", networkAccess: false };
}

const BUILTIN_PROFILE_SANDBOX = { ":read-only": "read-only", ":workspace": "workspace-write", ":danger-full-access": "danger-full-access" };

function requestedSettings(params) {
  return {
    sandbox: params.sandbox ?? null,
    permissions: params.permissions ?? null,
    approvalPolicy: params.approvalPolicy ?? "never",
    approvalsReviewer: params.approvalsReviewer ?? "user"
  };
}

// The fields a thread response carries for the permissions the thread runs with.
function settingsFields(settings) {
  const mode = settings.permissions ? BUILTIN_PROFILE_SANDBOX[settings.permissions] || "workspace-write" : settings.sandbox;
  return {
    approvalPolicy: settings.approvalPolicy,
    approvalsReviewer: process.env.FAKE_CODEX_RESUME_REVIEWER ?? settings.approvalsReviewer ?? "user",
    sandbox: sandboxPolicyFor(mode),
    activePermissionProfile: settings.permissions ? { id: settings.permissions, extends: null } : null
  };
}

const pendingServerRequests = new Map();
let nextServerRequestId = 1000;

// Goal runs: Codex keeps starting turns while a thread's goal is active.
const goals = new Map();
const GOAL_SCRIPTS = {
  "goal-run": [
    { text: "Working on it." },
    { text: "Still working." },
    { text: "All done.", status: "complete" }
  ],
  "goal-budget": [
    { text: "Working on it." },
    { text: "Out of budget.", status: "budgetLimited" }
  ]
};

function sendGoalUpdate(threadId, turnId) {
  send({ method: "thread/goal/updated", params: { threadId, turnId, goal: goals.get(threadId) } });
}

// How far each thread's goal script has run.
const goalTurnIndex = new Map();

function runGoalTurn(threadId, turnId, index) {
  goalTurnIndex.set(threadId, index);
  const startState = loadState();
  const startThread = startState.threads.find((candidate) => candidate.id === threadId);
  if (startThread) {
    recordTurn(startThread, turnId);
    saveState(startState);
  }
  send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
  const delay = BEHAVIOR === "goal-slow" ? 300 : 60;
  const timer = setTimeout(() => {
    interruptibleTurns.delete(turnId);
    const goal = goals.get(threadId);
    const script = GOAL_SCRIPTS[BEHAVIOR] || [];
    const step = script[index] || { text: "Still working " + index + "." };
    if (goal) {
      goal.tokensUsed += 1000;
      if (step.status && goal.status === "active") {
        goal.status = step.status;
      }
      sendGoalUpdate(threadId, turnId);
    }
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "msg_" + turnId, text: step.text, phase: "final_answer" } } });
    send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
    const state = loadState();
    state.goalTurns = (state.goalTurns || 0) + 1;
    saveState(state);
    if (goal && goal.status === "active" && index < 50) {
      runGoalTurn(threadId, nextTurnId(state), index + 1);
    }
  }, delay);
  interruptibleTurns.set(turnId, { threadId, timer });
}

// With FAKE_CODEX_ONE_WRITE, what the handling of one request sends goes out as one write, so
// what follows an answer reaches the reader together with it: the way it does for a reader
// that was slow to look. Without it each message is a write of its own, and a reader mostly
// has the answer before the rest.
let unsent = "";
function send(message) {
  const line = JSON.stringify(message) + "\\n";
  if (!process.env.FAKE_CODEX_ONE_WRITE) {
    process.stdout.write(line);
    return;
  }
  if (!unsent) {
    queueMicrotask(() => {
      const lines = unsent;
      unsent = "";
      process.stdout.write(lines);
    });
  }
  unsent += line;
}

function nextThread(state, cwd, ephemeral) {
  const thread = {
    id: "thr_" + state.nextThreadId++,
    cwd: cwd || process.cwd(),
    name: null,
    preview: "",
    ephemeral: Boolean(ephemeral),
    createdAt: now(),
    updatedAt: now()
  };
  state.threads.unshift(thread);
  saveState(state);
  return thread;
}

function ensureThread(state, threadId) {
  const thread = state.threads.find((candidate) => candidate.id === threadId);
  if (!thread) {
    throw new Error("unknown thread " + threadId);
  }
  return thread;
}

function nextTurnId(state) {
  const turnId = "turn_" + state.nextTurnId++;
  saveState(state);
  return turnId;
}

function recordTurn(thread, turnId) {
  if (thread.lastTurnId && thread.lastTurnId !== turnId) {
    (thread.previousTurns ??= []).unshift(thread.lastTurnId);
  }
  thread.lastTurnId = turnId;
}

function importLedgerPath() {
  return path.join(process.env.CODEX_HOME || path.join(process.env.HOME, ".codex"), "external_agent_session_imports.json");
}

function loadImportLedger() {
  const ledgerPath = importLedgerPath();
  return fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, "utf8")) : { records: [] };
}

function saveImportLedger(ledger) {
  const ledgerPath = importLedgerPath();
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
}

// Two model requests per turn, each 1000 input (400 cached) and 200 output (50 reasoning) tokens,
// added to a per-thread running total the way Codex reports thread/tokenUsage/updated. The file
// work happens before the turn's items go out: the client infers a turn's end 250 ms after its
// final answer, and a slow file read (Windows scans a file written moments ago) could pass that.
function prepareTokenUsage(threadId, turnId) {
  const totalsPath = STATE_PATH + ".tokens.json";
  const totals = fs.existsSync(totalsPath) ? JSON.parse(fs.readFileSync(totalsPath, "utf8")) : {};
  const last = { totalTokens: 1200, inputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 50 };
  const updates = [];
  for (let request = 0; request < 2; request += 1) {
    const previous = totals[threadId] || { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
    const total = {};
    for (const key of Object.keys(last)) {
      total[key] = previous[key] + last[key];
    }
    totals[threadId] = total;
    updates.push({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { total, last, modelContextWindow: 272000 } } });
  }
  fs.writeFileSync(totalsPath, JSON.stringify(totals));
  return updates;
}

function emitTurnCompleted(threadId, turnId, item) {
  const items = Array.isArray(item) ? item : [item];
  const tokenUpdates = BEHAVIOR === "with-token-usage" || BEHAVIOR === "review-model-configured" ? prepareTokenUsage(threadId, turnId) : [];
  send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
  if (BEHAVIOR === "model-rerouted") {
    send({ method: "model/rerouted", params: { threadId, turnId, fromModel: "gpt-6.2-sol", toModel: "gpt-6-luna", reason: "highRiskCyberActivity" } });
  }
  if (BEHAVIOR === "hooks-and-compaction") {
    // Shaped like Codex 0.174's: a PreToolUse hook that exits 2, one that passes, a failing Stop
    // hook, and the item Codex adds when it compacts the thread.
    const hookRun = (id, eventName, status, entries) => ({ id, eventName, handlerType: "command", executionMode: "sync", scope: "turn", sourcePath: "/home/me/.codex/hooks.json", source: "user", displayOrder: 0, status, statusMessage: "Checking command", startedAt: 1, completedAt: 1, durationMs: 4, entries });
    send({ method: "hook/started", params: { threadId, turnId, run: hookRun("h1", "preToolUse", "running", []) } });
    send({ method: "hook/completed", params: { threadId, turnId, run: hookRun("h1", "preToolUse", "blocked", [{ kind: "feedback", text: "rm is not allowed here" }]) } });
    send({ method: "hook/completed", params: { threadId, turnId, run: hookRun("h2", "postToolUse", "completed", []) } });
    send({ method: "hook/completed", params: { threadId, turnId, run: hookRun("h3", "stop", "failed", [{ kind: "error", text: "hook exited with code 1" }]) } });
    for (let index = 0; index < 2; index += 1) {
      send({ method: "item/started", params: { threadId, turnId, item: { type: "contextCompaction", id: "compact_" + index } } });
      send({ method: "item/completed", params: { threadId, turnId, item: { type: "contextCompaction", id: "compact_" + index } } });
    }
  }
  for (const entry of items) {
    if (entry && entry.started) {
      send({ method: "item/started", params: { threadId, turnId, item: entry.started } });
    }
    if (entry && entry.completed) {
      send({ method: "item/completed", params: { threadId, turnId, item: entry.completed } });
    }
  }
  for (const update of tokenUpdates) {
    send(update);
  }
  send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
}

// No turn that a test holds lasts longer than this: far longer than a test's commands take on the
// most loaded machine, so in a test that runs to its end only the test ends such a turn. A test
// run that is stopped half-way (Ctrl+C on npm test) leaves its jobs running, and these turns then
// end by themselves, and the jobs' workers with them, as they did when such a turn lasted seconds.
const HELD_TURN_LIMIT_MS = 10 * 60 * 1000;

// A turn that stays running for a while, so that a test can look at it. A test that runs several
// commands against the running turn names a file in FAKE_CODEX_TURN_RELEASE: the turn then runs
// until that file exists, however long those commands take on a loaded machine, in place of a
// fixed time. A test that stops the job itself can name a file it never writes. clearTimeout
// stops either handle, and the check for the file does not keep a fake alive whose app-server
// connection has closed.
function holdTurn(delayMs, finish) {
  const releaseFile = process.env.FAKE_CODEX_TURN_RELEASE;
  if (!releaseFile) {
    return setTimeout(finish, delayMs);
  }
  const limit = Date.now() + HELD_TURN_LIMIT_MS;
  const poll = setInterval(() => {
    if (fs.existsSync(releaseFile) || Date.now() >= limit) {
      clearInterval(poll);
      finish();
    }
  }, 25);
  poll.unref();
  return poll;
}

// Like Codex: when a turn ends, each message queued on the thread starts a turn of its own.
function finishTurnThenQueued(threadId, turnId, items) {
  const running = interruptibleTurns.get(turnId);
  if (running) {
    clearTimeout(running.timer);
    interruptibleTurns.delete(turnId);
  }
  for (const entry of items) {
    if (entry && entry.completed) {
      send({ method: "item/completed", params: { threadId, turnId, item: entry.completed } });
    }
  }
  send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
  const state = loadState();
  const thread = state.threads.find((candidate) => candidate.id === threadId);
  const next = thread && thread.queued && thread.queued.shift();
  if (thread && thread.queuedIds) {
    thread.queuedIds.shift();
  }
  if (!next) {
    return;
  }
  const nextTurn = "turn_" + state.nextTurnId++;
  saveState(state);
  send({ method: "thread/queue/changed", params: { threadId } });
  setTimeout(() => {
    send({ method: "turn/started", params: { threadId, turn: buildTurn(nextTurn) } });
    setTimeout(() => {
      finishTurnThenQueued(threadId, nextTurn, [
        { completed: { type: "agentMessage", id: "msg_" + nextTurn, text: "Follow-up handled: " + next, phase: "final_answer" } }
      ]);
    }, 300);
  }, 50);
}

// A turn played from a list of steps, for sequences the fixed behaviors do not cover:
//   { wait: ms }                     a pause
//   { waitFor: file }                a pause until the file exists: the test says when to go on
//   { started: true }                turn/started for the current turn
//   { message: text, phase }         a completed agent message (phase defaults to final_answer)
//   { notify: { method, params } }   any notification; "$thread" and "$turn" are filled in
//   { end: status, error, silent }   the current turn ends; silent leaves out turn/completed
//   { nextTurn: true }               Codex starts another turn on the thread
function runTurnScript(threadId, firstTurnId, steps) {
  let turnId = firstTurnId;
  let stopped = false;
  let messageCount = 0;
  const markRunning = () => interruptibleTurns.set(turnId, { threadId, timer: null, onInterrupt: () => { stopped = true; } });
  const fill = (value) => JSON.parse(JSON.stringify(value).split("$thread").join(threadId).split("$turn").join(turnId));
  markRunning();
  const play = (index, limit) => {
    if (stopped || index >= steps.length) {
      return;
    }
    const step = steps[index];
    if (step.wait) {
      setTimeout(() => play(index + 1), step.wait);
      return;
    }
    if (step.waitFor) {
      // Like the check in holdTurn: it does not keep a fake alive whose connection has closed,
      // and the script goes on by itself once HELD_TURN_LIMIT_MS is over.
      const until = limit || Date.now() + HELD_TURN_LIMIT_MS;
      setTimeout(() => (fs.existsSync(step.waitFor) || Date.now() >= until ? play(index + 1) : play(index, until)), 10).unref();
      return;
    }
    if (step.started) {
      send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
    } else if (step.message !== undefined) {
      messageCount += 1;
      send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "msg_" + messageCount + "_" + turnId, text: step.message, phase: step.phase === undefined ? "final_answer" : step.phase } } });
    } else if (step.notify) {
      send(fill(step.notify));
    } else if (step.end) {
      interruptibleTurns.delete(turnId);
      endedTurns.set(turnId, { status: step.end, error: step.error || null });
      if (!step.silent) {
        send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, step.end, step.error || null) } });
      }
    } else if (step.nextTurn) {
      const state = loadState();
      turnId = nextTurnId(state);
      const thread = state.threads.find((candidate) => candidate.id === threadId);
      if (thread) {
        recordTurn(thread, turnId);
        saveState(state);
      }
      markRunning();
      send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
    }
    play(index + 1);
  };
  play(0);
}

function emitTurnCompletedLater(threadId, turnId, item, delayMs) {
  setTimeout(() => {
    emitTurnCompleted(threadId, turnId, item);
  }, delayMs);
}

function nativeReviewText(target) {
  if (target.type === "commit") {
    return "Reviewed commit " + target.sha + (target.title ? " (" + target.title + ")" : "") + ".\\nNo material issues found.";
  }
  if (target.type === "baseBranch") {
    return "Reviewed changes against " + target.branch + ".\\nNo material issues found.";
  }
  if (target.type === "custom") {
    return "Reviewed custom target.\\nNo material issues found.";
  }
  return "Reviewed uncommitted changes.\\nNo material issues found.";
}

function structuredReviewPayload(prompt) {
  if (prompt.includes("adversarial software review")) {
    if (BEHAVIOR === "adversarial-clean") {
      return JSON.stringify({
        verdict: "approve",
        summary: "No material issues found.",
        findings: [],
        next_steps: []
      });
    }

    return JSON.stringify({
      verdict: "needs-attention",
      summary: "One adversarial concern surfaced.",
      findings: [
        {
          severity: "high",
          title: "Missing empty-state guard",
          body: "The change assumes data is always present.",
          file: "src/app.js",
          line_start: 4,
          line_end: 6,
          confidence: 0.87,
          recommendation: "Handle empty collections before indexing."
        }
      ],
      next_steps: ["Add an empty-state test."]
    });
  }

  if (BEHAVIOR === "invalid-json") {
    return "not valid json";
  }

  return JSON.stringify({
    verdict: "approve",
    summary: "No material issues found.",
    findings: [],
    next_steps: []
  });
}

function taskPayload(prompt, resume) {
  if (prompt.includes("<task>") && prompt.includes("Only review the work from the previous Claude turn.")) {
    if (BEHAVIOR === "adversarial-clean") {
      return "ALLOW: No blocking issues found in the previous turn.";
    }
    return "BLOCK: Missing empty-state guard in src/app.js:4-6.";
  }

  if (resume || prompt.includes("Continue from the current thread state") || prompt.includes("follow up")) {
    return "Resumed the prior run.\\nFollow-up prompt accepted.";
  }

  return "Handled the requested task.\\nTask prompt accepted.";
}

const args = process.argv.slice(2);
// Tests count how often the plugin starts Codex only to check that it is installed.
if (args[0] === "--version" || args[1] === "--help") {
  fs.appendFileSync(STATE_PATH + ".probes", args.join(" ") + "\\n");
}
if (args[0] === "--version") {
  console.log("codex-cli test");
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--help") {
  console.log("fake app-server help");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (BEHAVIOR === "logged-out" || BEHAVIOR === "refreshable-auth" || BEHAVIOR === "auth-run-fails" || BEHAVIOR === "provider-no-auth" || BEHAVIOR === "env-key-provider" || BEHAVIOR === "api-key-account-only") {
    console.error("not authenticated");
    process.exit(1);
  }
  console.log("logged in");
  process.exit(0);
}
if (args[0] === "login") {
  process.exit(0);
}
if (args[0] !== "app-server") {
  process.exit(1);
}
const bootState = loadState();
bootState.appServerStarts = (bootState.appServerStarts || 0) + 1;
saveState(bootState);

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) {
    return;
  }

  const message = JSON.parse(line);
  const state = loadState();
  if (message.id !== undefined && !message.method && pendingServerRequests.has(message.id)) {
    state.serverRequestResponses = (state.serverRequestResponses || []).concat([{ result: message.result ?? null, error: message.error ?? null }]);
    saveState(state);
    const resume = pendingServerRequests.get(message.id);
    pendingServerRequests.delete(message.id);
    resume();
    return;
  }

  // Codex turns a request away unread when its input queue is full, with the code the plugin's
  // broker also uses for "busy".
  if (message.id !== undefined && process.env.FAKE_CODEX_OVERLOAD_ONCE === message.method && !overloadedOnce) {
    overloadedOnce = true;
    state.overloads = (state.overloads || 0) + 1;
    saveState(state);
    send({ id: message.id, error: { code: -32001, message: "Server overloaded; retry later." } });
    if (message.method === "thread/queue/add" && process.env.FAKE_CODEX_TURNS_ON_OVERLOAD) {
      const thread = ensureThread(state, message.params.threadId);
      runTurnScript(thread.id, thread.lastTurnId, JSON.parse(process.env.FAKE_CODEX_TURNS_ON_OVERLOAD));
    }
    return;
  }

  try {
    switch (message.method) {
      case "initialize":
        state.capabilities = message.params.capabilities || null;
        saveState(state);
        // Every field Codex's initialize answer has.
        send({
          id: message.id,
          result: {
            userAgent: "fake-codex-app-server",
            codexHome: path.resolve(process.env.CODEX_HOME || path.join(require("node:os").homedir(), ".codex")),
            platformFamily: process.platform === "win32" ? "windows" : "unix",
            platformOs: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
          }
        });
        break;

      case "initialized":
        break;

      case "account/read":
        send({ id: message.id, result: buildAccountReadResult() });
        break;

      case "account/rateLimits/read": {
        if (BEHAVIOR === "rate-limits-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: account/rateLimits/read" } });
          break;
        }
        const nowSeconds = Math.floor(Date.now() / 1000);
        const snapshot = {
          limitId: "codex",
          limitName: null,
          normalModelSlug: null,
          primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: nowSeconds + 2 * 3600 + 10 * 60 + 30 },
          secondary: { usedPercent: 41.5, windowDurationMins: 10080, resetsAt: nowSeconds + 3 * 86400 + 3600 },
          credits: null,
          individualLimit: null,
          spendControlReached: null,
          planType: "plus",
          rateLimitReachedType: null
        };
        if (BEHAVIOR === "rate-limits-no-reset") {
          // Codex leaves out a reset time it does not know.
          snapshot.primary = { usedPercent: 23, windowDurationMins: 300, resetsAt: null };
          snapshot.secondary = null;
        }
        if (BEHAVIOR === "rate-limits-usage-off") {
          snapshot.primary = null;
          snapshot.secondary = null;
        }
        send({
          id: message.id,
          result: {
            ordinaryUsageAllowed: BEHAVIOR !== "rate-limits-usage-off",
            rateLimits: snapshot,
            rateLimitsByLimitId: BEHAVIOR === "rate-limits-multi"
              ? {
                  codex: snapshot,
                  "codex-astra": { ...snapshot, limitId: "codex-astra", limitName: "GPT-6.2-Astra", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: nowSeconds + 1800 }, secondary: null, rateLimitReachedType: "rate_limit_reached" }
                }
              : null,
            rateLimitResetCredits: null,
            accountId: null,
            rateLimitUpsell: null
          }
        });
        break;
      }

      case "model/list": {
        if (BEHAVIOR === "models-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: model/list" } });
          break;
        }
        state.modelListCalls = (state.modelListCalls || 0) + 1;
        saveState(state);
        const models = modelCatalog().filter((model) => message.params.includeHidden || !model.hidden);
        if (process.env.FAKE_CODEX_MODEL_PAGES) {
          // A catalog longer than a client reads: one model a page, and "gpt-rare" on the last.
          const pages = Number(process.env.FAKE_CODEX_MODEL_PAGES);
          const page = message.params.cursor ? Number(String(message.params.cursor).replace("page-", "")) : 1;
          const data = page === 1 ? models : [catalogModel(page === pages ? "gpt-rare" : "gpt-filler-" + page)];
          send({ id: message.id, result: { data, nextCursor: page < pages ? "page-" + (page + 1) : null } });
          break;
        }
        // Two pages, so callers must follow nextCursor.
        const firstPage = !message.params.cursor;
        send({ id: message.id, result: { data: firstPage ? models.slice(0, 3) : models.slice(3), nextCursor: firstPage ? "page-2" : null } });
        break;
      }

      case "config/read":
        if (BEHAVIOR === "config-read-fails") {
          throw new Error("config/read failed for cwd");
        }
        recordCwdRequest(state, "config/read", message.params.cwd);
        send({ id: message.id, result: withFolderConfig(buildConfigReadResult(), message.params.cwd) });
        break;

      case "thread/start": {
        if (BEHAVIOR === "auth-run-fails") {
          throw new Error("authentication expired; run codex login");
        }
        if (requiresExperimental("persistExtendedHistory", message, state) || requiresExperimental("persistFullHistory", message, state)) {
          throw new Error("thread/start.persistFullHistory requires experimentalApi capability");
        }
        checkPermissions(message, state);
        if (BEHAVIOR === "world-writable") {
          send({ method: "windows/worldWritableWarning", params: { samplePaths: ["C:\\\\Users\\\\Public", "C:\\\\tools"], extraCount: 3, failedScan: false } });
        }
        const thread = nextThread(state, message.params.cwd, message.params.ephemeral);
        loadedThreads.add(thread.id);
        thread.model = message.params.model || "gpt-6.2-sol";
        threadSettings.set(thread.id, requestedSettings(message.params));
        state.lastThreadStart = { threadId: thread.id, model: message.params.model ?? null, sandbox: message.params.sandbox ?? null, permissions: message.params.permissions ?? null, config: message.params.config ?? null, approvalPolicy: message.params.approvalPolicy ?? null, approvalsReviewer: message.params.approvalsReviewer ?? null };
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread), model: thread.model, modelProvider: "openai", serviceTier: BEHAVIOR === "default-fast-tier" ? "priority" : null, cwd: thread.cwd, ...settingsFields(threadSettings.get(thread.id)), reasoningEffort: BEHAVIOR === "with-token-usage" ? "medium" : null } });
        send({ method: "thread/started", params: { thread: { id: thread.id } } });
        if (BEHAVIOR === "with-deprecation-notice") {
          send({ method: "deprecationNotice", params: { summary: "The \\"on-failure\\" approval policy is deprecated.", details: "Use on-request instead." } });
          send({ method: "configWarning", params: { summary: "Unknown key ignored: experimental_thing", details: null, path: "/home/me/.codex/config.toml" } });
        }
        break;
      }

      case "thread/delete": {
        state.threadCleanupCwds = (state.threadCleanupCwds || []).concat(process.cwd());
        saveState(state);
        if (process.env.FAKE_CODEX_THREAD_CLEANUP_FAILS) {
          send({ id: message.id, error: { code: -32600, message: "thread " + message.params.threadId + " has an active writer" } });
          break;
        }
        const index = state.threads.findIndex((candidate) => candidate.id === message.params.threadId);
        if (index === -1) {
          send({ id: message.id, error: { code: -32600, message: "thread not found: " + message.params.threadId } });
          break;
        }
        state.threads.splice(index, 1);
        state.deletedThreads = (state.deletedThreads || []).concat(message.params.threadId);
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/archive": {
        state.threadCleanupCwds = (state.threadCleanupCwds || []).concat(process.cwd());
        saveState(state);
        if (process.env.FAKE_CODEX_THREAD_CLEANUP_FAILS) {
          send({ id: message.id, error: { code: -32600, message: "thread " + message.params.threadId + " has an active writer" } });
          break;
        }
        const thread = state.threads.find((candidate) => candidate.id === message.params.threadId);
        if (!thread) {
          send({ id: message.id, error: { code: -32600, message: "thread not found: " + message.params.threadId } });
          break;
        }
        if (thread.ephemeral) {
          send({ id: message.id, error: { code: -32600, message: "ephemeral thread cannot be archived: " + thread.id } });
          break;
        }
        state.archivedThreads = (state.archivedThreads || []).concat(thread.id);
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/name/set": {
        const thread = ensureThread(state, message.params.threadId);
        thread.name = message.params.name;
        thread.updatedAt = now();
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/list": {
        let threads = state.threads.slice();
        if (message.params.cwd) {
          threads = threads.filter((thread) => thread.cwd === message.params.cwd);
        }
        if (message.params.searchTerm) {
          threads = threads.filter((thread) => (thread.name || "").includes(message.params.searchTerm));
        }
        threads.sort((left, right) => right.updatedAt - left.updatedAt);
        state.threadListCalls = (state.threadListCalls || 0) + 1;
        saveState(state);
        if (process.env.FAKE_CODEX_THREAD_PAGES === "1") {
          // Pages of the size asked for, the way Codex cuts a long list.
          const offset = message.params.cursor ? Number(String(message.params.cursor).replace("offset-", "")) : 0;
          const limit = message.params.limit || 25;
          const page = threads.slice(offset, offset + limit);
          send({ id: message.id, result: { data: page.map(buildThread), nextCursor: offset + limit < threads.length ? "offset-" + (offset + limit) : null } });
          break;
        }
        send({ id: message.id, result: { data: threads.map(buildThread), nextCursor: null } });
        break;
      }

      case "thread/resume": {
        if (requiresExperimental("persistExtendedHistory", message, state) || requiresExperimental("persistFullHistory", message, state)) {
          throw new Error("thread/resume.persistFullHistory requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        thread.updatedAt = now();
        checkPermissions(message, state);
        if (!loadedThreads.has(thread.id) || !threadSettings.has(thread.id)) {
          threadSettings.set(thread.id, requestedSettings(message.params));
        }
        loadedThreads.add(thread.id);
        if (message.params.model) {
          thread.model = message.params.model;
        }
        state.lastThreadResume = { threadId: thread.id, model: message.params.model ?? null, sandbox: message.params.sandbox ?? null, permissions: message.params.permissions ?? null, config: message.params.config ?? null, approvalPolicy: message.params.approvalPolicy ?? null, approvalsReviewer: message.params.approvalsReviewer ?? null };
        state.threadResumes = (state.threadResumes || 0) + 1;
        state.resumeExcludeTurns = message.params.excludeTurns;
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread), model: thread.model || "gpt-6.2-sol", modelProvider: "openai", serviceTier: BEHAVIOR === "default-fast-tier" ? "priority" : null, cwd: thread.cwd, ...settingsFields(threadSettings.get(thread.id)), reasoningEffort: BEHAVIOR === "with-token-usage" ? "medium" : null, collaborationMode: thread.collaborationMode ?? null } });
        break;
      }

      case "thread/unsubscribe": {
        const thread = ensureThread(state, message.params.threadId);
        const wasLoaded = loadedThreads.has(thread.id);
        // With another client still subscribed, Codex keeps the thread loaded as it is.
        if (!process.env.FAKE_CODEX_OTHER_SUBSCRIBER) {
          loadedThreads.delete(thread.id);
          threadSettings.delete(thread.id);
        }
        state.unsubscribes = (state.unsubscribes || []).concat([thread.id]);
        saveState(state);
        send({ id: message.id, result: { status: wasLoaded ? "unsubscribed" : "notLoaded" } });
        break;
      }

      case "thread/queue/add": {
        if (process.env.FAKE_CODEX_QUEUE_ADD_FAILS) {
          throw new Error("queue addition refused");
        }
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("thread/queue/add requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        const text = (message.params.input || []).filter((item) => item.type === "text").map((item) => item.text).join("\\n");
        state.queueAdds = (state.queueAdds || []).concat([{ threadId: thread.id, text, clientUserMessageId: message.params.clientUserMessageId }]);
        const queuedId = "queued_" + state.queueAdds.length;
        thread.queued = (thread.queued || []).concat([text]);
        thread.queuedIds = (thread.queuedIds || []).concat([queuedId]);
        saveState(state);
        send({ id: message.id, result: { queuedSubmission: { id: queuedId, clientUserMessageId: message.params.clientUserMessageId, input: message.params.input, responsesapiClientMetadata: null } } });
        send({ method: "thread/queue/changed", params: { threadId: thread.id } });
        if (process.env.FAKE_CODEX_TURNS_ON_QUEUE) {
          runTurnScript(thread.id, thread.lastTurnId, JSON.parse(process.env.FAKE_CODEX_TURNS_ON_QUEUE));
        }
        break;
      }

      case "thread/queue/list": {
        const fail = process.env.FAKE_CODEX_QUEUE_LIST_FAILS;
        if (fail === "always" || (fail === "after-delete" && state.queueDeletes?.length)) {
          throw new Error("queue lookup failed");
        }
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("thread/queue/list requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        const data = (thread.queued || []).map((text, index) => ({
          id: (thread.queuedIds || [])[index] || "queued_unknown_" + index,
          clientUserMessageId: "client_" + index,
          input: [{ type: "text", text, text_elements: [] }],
          responsesapiClientMetadata: null
        }));
        send({ id: message.id, result: { data, nextCursor: null } });
        break;
      }

      case "thread/queue/update": {
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("thread/queue/update requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        const index = (thread.queuedIds || []).indexOf(message.params.queuedSubmissionId);
        if (index < 0) {
          throw new Error("queued submission not found: " + message.params.queuedSubmissionId);
        }
        const text = (message.params.input || []).filter((item) => item.type === "text").map((item) => item.text).join("\\n");
        thread.queued[index] = text;
        state.queueUpdates = (state.queueUpdates || []).concat([{ id: message.params.queuedSubmissionId, text }]);
        saveState(state);
        send({ id: message.id, result: { queuedSubmission: { id: message.params.queuedSubmissionId, clientUserMessageId: "client_" + index, input: message.params.input, responsesapiClientMetadata: null } } });
        send({ method: "thread/queue/changed", params: { threadId: thread.id } });
        break;
      }

      case "thread/queue/delete": {
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("thread/queue/delete requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        // Codex turns one removal down (a message it has begun to start, say) and takes the rest.
        if (process.env.FAKE_CODEX_QUEUE_DELETE_REFUSES_FIRST && !queueDeleteRefused) {
          queueDeleteRefused = true;
          throw new Error("queued submission is being started: " + message.params.queuedSubmissionId);
        }
        const index = (thread.queuedIds || []).indexOf(message.params.queuedSubmissionId);
        if (index >= 0) {
          thread.queued.splice(index, 1);
          thread.queuedIds.splice(index, 1);
        }
        state.queueDeletes = (state.queueDeletes || []).concat([message.params.queuedSubmissionId]);
        saveState(state);
        send({ id: message.id, result: { deleted: index >= 0 } });
        if (index >= 0) {
          send({ method: "thread/queue/changed", params: { threadId: thread.id } });
        }
        break;
      }

      case "thread/turns/list": {
        ensureThread(state, message.params.threadId);
        const lookup = process.env.FAKE_CODEX_TURN_LOOKUP;
        if (lookup === "error") {
          throw new Error("turn lookup failed");
        }
        if (lookup === "empty" || lookup === "other") {
          const data = lookup === "empty" ? [] : [{ id: "another-turn", status: "completed" }];
          send({ id: message.id, result: { data, nextCursor: null } });
          break;
        }
        // The answer says how the thread stands when it goes out, which a slow answer says late.
        // Each answer is kept in turnsListed, so a test can tell that Codex has given it.
        const answer = () => {
          const current = loadState();
          const thread = ensureThread(current, message.params.threadId);
          const ids = thread.lastTurnId ? [thread.lastTurnId, ...(thread.previousTurns || [])] : [];
          const offset = Number(message.params.cursor ?? 0);
          const count = lookup === "paged" ? 1 : message.params.limit ?? ids.length;
          const data = ids.slice(offset, offset + count).map((id) => ({
            id,
            status: interruptibleTurns.has(id) ? "inProgress" : endedTurns.get(id)?.status ?? "completed",
            error: endedTurns.get(id)?.error ?? null,
            items: []
          }));
          current.turnsListed = (current.turnsListed || []).concat([thread.id]);
          saveState(current);
          const nextCursor = offset + count < ids.length ? String(offset + count) : null;
          send({ id: message.id, result: { data, nextCursor } });
        };
        const slowFor = Number(process.env.FAKE_CODEX_SLOW_TURNS_LIST) || 0;
        if (slowFor > 0) {
          setTimeout(answer, slowFor);
        } else {
          answer();
        }
        break;
      }

      case "thread/inject_items": {
        if (BEHAVIOR === "inject-fails" || !loadedThreads.has(message.params.threadId)) {
          throw new Error("thread not found: " + message.params.threadId);
        }
        state.injectedItems = (state.injectedItems || []).concat([{ threadId: message.params.threadId, items: message.params.items }]);
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/sample": {
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("thread/sample requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        if (!loadedThreads.has(message.params.threadId)) {
          throw new Error("thread not loaded: " + message.params.threadId);
        }
        if (message.params.expectedTurnId !== thread.lastTurnId) {
          throw new Error("expected turn " + message.params.expectedTurnId + " is not the latest turn");
        }
        if (interruptibleTurns.has(thread.lastTurnId) && !message.params.allowInProgressTurn) {
          throw new Error("sample source must be idle");
        }
        state.samples = (state.samples || []).concat([{
          threadId: message.params.threadId,
          turnId: message.params.expectedTurnId,
          inProgress: interruptibleTurns.has(thread.lastTurnId),
          prompt: message.params.prompt
        }]);
        saveState(state);
        const text = BEHAVIOR === "sample-tool-call" ? null : "Side answer: " + message.params.prompt;
        send({ id: message.id, result: { sourceTurnId: thread.lastTurnId, responseId: "resp_sample", text, inputTokens: 10, cachedInputTokens: 8, outputTokens: 4 } });
        break;
      }

      case "hooks/list": {
        if (BEHAVIOR === "hooks-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: hooks/list" } });
          break;
        }
        const cwd = (message.params.cwds || [])[0] || process.cwd();
        recordCwdRequest(state, "hooks/list", (message.params.cwds || [])[0]);
        const hook = (fields) => Object.assign({ key: "k", matcher: null, timeoutSec: 600, statusMessage: null, additionalContextLimit: null, sourcePath: "/home/me/.codex/hooks.json", source: "user", pluginId: null, environmentId: null, displayOrder: 0, enabled: true, isManaged: false, currentHash: "sha256:0", trustStatus: "trusted", handlerType: "command", command: "true", async: false }, fields);
        const hooks = BEHAVIOR === "codex-hooks"
          ? [
              hook({ eventName: "preToolUse", matcher: "Bash", command: "~/.codex/hooks/guard.sh" }),
              hook({ eventName: "stop", command: "npm test", sourcePath: "/work/repo/.codex/hooks.json", source: "project", trustStatus: "untrusted" }),
              hook({ eventName: "postToolUse", handlerType: "mcpTool", server: "audit", tool: "record", source: "plugin", pluginId: "audit@market", trustStatus: "modified" }),
              hook({ eventName: "sessionStart", command: "echo hi", enabled: false, trustStatus: "untrusted" }),
              hook({ eventName: "userPromptSubmit", command: "/etc/codex/check", source: "mdm", sourcePath: "/etc/codex/hooks.json", isManaged: true, trustStatus: "managed" })
            ]
          : [];
        const warnings = BEHAVIOR === "codex-hooks" ? ["failed to parse hooks config /work/repo/.codex/old-hooks.json: EOF while parsing"] : [];
        send({ id: message.id, result: { data: [{ cwd, hooks, warnings, errors: [] }] } });
        break;
      }

      case "experimentalFeature/list": {
        if (BEHAVIOR === "hooks-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: experimentalFeature/list" } });
          break;
        }
        const custom = BEHAVIOR === "codex-hooks";
        const feature = (name, stage, enabled, defaultEnabled) => ({ name, stage, displayName: null, description: null, announcement: null, enabled, defaultEnabled });
        const data = [
          feature("goals", "stable", !custom, true),
          feature("hooks", "stable", true, true),
          feature("step_model_switching", "underDevelopment", custom, false),
          feature("memories", "stable", custom, false),
          feature("undo", "removed", custom, false),
          feature("shell_tool", "stable", true, true)
        ];
        send({ id: message.id, result: { data, nextCursor: null } });
        break;
      }

      case "windowsSandbox/readiness": {
        // Set up unless a windows-sandbox behavior says otherwise, so setup reports on Windows
        // only add a next step in the tests about the sandbox.
        const unset = BEHAVIOR === "windows-sandbox-update" ? "updateRequired" : BEHAVIOR.startsWith("windows-sandbox") ? "notConfigured" : "ready";
        const status = state.windowsSandbox || unset;
        send({ id: message.id, result: { status } });
        break;
      }

      case "windowsSandbox/setupStart": {
        state.windowsSandboxSetups = (state.windowsSandboxSetups || []).concat([{ mode: message.params.mode, cwd: message.params.cwd ?? null }]);
        const success = BEHAVIOR !== "windows-sandbox-setup-fails";
        if (success) {
          state.windowsSandbox = "ready";
        }
        saveState(state);
        send({ id: message.id, result: { started: true } });
        setTimeout(() => {
          send({ method: "windowsSandbox/setupCompleted", params: { mode: message.params.mode, success, error: success ? null : "the administrator prompt was declined" } });
        }, 50);
        break;
      }

      case "turn/settings/update": {
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("turn/settings/update requires experimentalApi capability");
        }
        if (process.env.FAKE_CODEX_STEP_SWITCHING === "off") {
          throw new Error("turn settings updates require the step_model_switching feature");
        }
        const running = interruptibleTurns.get(message.params.turnId);
        const applied = Boolean(running && running.threadId === message.params.threadId);
        const { threadId, turnId, ...changed } = message.params;
        state.turnSettingsUpdates = (state.turnSettingsUpdates || []).concat([{ threadId, turnId, changed, applied }]);
        saveState(state);
        send({ id: message.id, result: { status: applied ? "applied" : "targetUnavailable" } });
        break;
      }

      case "thread/settings/update": {
        const { threadId, ...changed } = message.params;
        const settingsThread = ensureThread(state, threadId);
        if (process.env.FAKE_CODEX_THREAD_SETTINGS_FAIL) {
          throw new Error("failed to persist thread settings");
        }
        if (changed.model) {
          settingsThread.model = changed.model;
        }
        state.threadSettingsUpdates = (state.threadSettingsUpdates || []).concat([{ threadId, changed }]);
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "mcpServerStatus/list": {
        if (BEHAVIOR === "mcp-status-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: mcpServerStatus/list" } });
          break;
        }
        const servers = BEHAVIOR === "mcp-servers"
          ? [
              { name: "docs", runtimeStatus: null, pluginId: null, tools: { search: {}, read: {} }, toolsError: null, authStatus: "unsupported" },
              { name: "broken", runtimeStatus: null, pluginId: null, tools: {}, toolsError: "MCP startup failed: handshaking with MCP server failed: Send message error Transport [rmcp::transport::Worker<Adapter>] error: No such file or directory (os error 2)", authStatus: "unsupported" },
              { name: "off", runtimeStatus: null, pluginId: null, tools: {}, toolsError: null, authStatus: "unsupported" },
              { name: "tracker", runtimeStatus: null, pluginId: null, tools: {}, toolsError: null, authStatus: "notLoggedIn" },
              { name: "figma", runtimeStatus: null, pluginId: "figma@openai-curated", tools: { inspect: {} }, toolsError: null, authStatus: "oAuth" }
            ]
          : [];
        state.mcpStatusRequests = (state.mcpStatusRequests || []).concat([message.params]);
        saveState(state);
        send({ id: message.id, result: { data: servers, nextCursor: null } });
        break;
      }

      case "permissionProfile/list": {
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("permissionProfile/list requires experimentalApi capability");
        }
        if (BEHAVIOR === "permission-list-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: permissionProfile/list" } });
          break;
        }
        if (BEHAVIOR === "long-permission-list") {
          const page = Number(message.params.cursor || 1);
          const data = page === 1 ? PERMISSION_PROFILES : page === 11 ? [{ id: "workspace", allowed: false }] : [];
          send({ id: message.id, result: { data, nextCursor: page < 11 ? String(page + 1) : null } });
          break;
        }
        // A profile of the user's own may carry a built-in one's name without its ":" prefix.
        const ownReadOnly = process.env.FAKE_CODEX_USER_READ_ONLY_PROFILE
          ? [{ id: "read-only", description: "Reads everywhere, writes under docs", allowed: true }]
          : [];
        recordCwdRequest(state, "permissionProfile/list", message.params.cwd);
        // A profile that only a subfolder's own Codex config defines.
        const subfolderOnly =
          process.env.FAKE_CODEX_SUBFOLDER_PROFILE && message.params.cwd === process.env.FAKE_CODEX_SUBFOLDER_PROFILE
            ? [{ id: "subonly", description: "Defined in the subfolder", allowed: true }]
            : [];
        send({ id: message.id, result: { data: PERMISSION_PROFILES.concat(ownReadOnly, subfolderOnly), nextCursor: null } });
        break;
      }

      case "thread/backgroundTerminals/list": {
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("thread/backgroundTerminals/list requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        const listed = { id: message.id, result: { data: thread.backgroundTerminals || [], nextCursor: null } };
        // A slow answer keeps the shared runtime busy with the run's own request as its turn ends.
        if (process.env.FAKE_CODEX_SLOW_SETTLE) {
          setTimeout(() => send(listed), 1000);
        } else {
          send(listed);
        }
        break;
      }

      case "thread/backgroundTerminals/clean": {
        if (!state.capabilities || state.capabilities.experimentalApi !== true) {
          throw new Error("thread/backgroundTerminals/clean requires experimentalApi capability");
        }
        const thread = ensureThread(state, message.params.threadId);
        thread.backgroundTerminals = [];
        state.backgroundCleaned = (state.backgroundCleaned || []).concat([message.params.threadId]);
        saveState(state);
        send({ id: message.id, result: {} });
        break;
      }

      case "thread/fork": {
        const source = state.threads.find((candidate) => candidate.id === message.params.threadId);
        if (!source) {
          throw new Error("thread not found: " + message.params.threadId);
        }
        checkPermissions(message, state);
        const thread = nextThread(state, message.params.cwd || source.cwd, false);
        loadedThreads.add(thread.id);
        thread.model = message.params.model || source.model || "gpt-6.2-sol";
        threadSettings.set(thread.id, requestedSettings(message.params));
        state.lastThreadFork = { sourceThreadId: source.id, threadId: thread.id, model: message.params.model ?? null, sandbox: message.params.sandbox ?? null, permissions: message.params.permissions ?? null, config: message.params.config ?? null, excludeTurns: message.params.excludeTurns ?? null, ephemeral: message.params.ephemeral ?? null };
        saveState(state);
        send({ id: message.id, result: { thread: buildThread(thread), model: thread.model, modelProvider: "openai", serviceTier: null, cwd: thread.cwd, ...settingsFields(threadSettings.get(thread.id)), reasoningEffort: null } });
        break;
      }

      case "externalAgentConfig/import": {
        if (BEHAVIOR === "external-import-unsupported") {
          send({ id: message.id, error: { code: -32601, message: "Unsupported method: externalAgentConfig/import" } });
          break;
        }
        if (BEHAVIOR === "external-import-fails") {
          // An older Codex: no import id, no results, and nothing recorded.
          send({ id: message.id, result: {} });
          send({ method: "externalAgentConfig/import/completed", params: {} });
          break;
        }
        const sessions = (message.params.migrationItems || [])
          .flatMap((item) => item.details && Array.isArray(item.details.sessions) ? item.details.sessions : []);
        const session = sessions[0];
        if (!session) {
          throw new Error("missing external session migration");
        }
        const sourcePath = fs.realpathSync(session.path);
        // Codex canonicalizes with Rust, which on Windows answers in the verbatim form.
        const backslash = String.fromCharCode(92);
        const recordedPath = process.env.FAKE_CODEX_LEDGER_ALIAS ||
          (process.env.FAKE_CODEX_IMPORT_VERBATIM_PATHS === "1" ? backslash + backslash + "?" + backslash + sourcePath : sourcePath);
        const contents = fs.readFileSync(sourcePath, "utf8");
        const contentSha256 = crypto.createHash("sha256").update(contents).digest("hex");
        const ledger = loadImportLedger();
        const importId = "import_" + ((state.importHistories || []).length + 1);
        const successes = [];
        const failures = [];
        const readMessages = () => {
          const records = contents.split(/\\r?\\n/).filter(Boolean).map((line) => JSON.parse(line));
          return {
            title: records.find((entry) => entry.type === "custom-title")?.customTitle || null,
            messages: records
              .filter((entry) => entry.type === "user" || entry.type === "assistant")
              .map((entry) => ({ role: entry.type, text: entry.message?.content || "" }))
          };
        };
        const earlier = ledger.records.filter((candidate) => candidate.source_path === recordedPath);
        const earlierThreads = [...new Set(earlier.map((candidate) => candidate.imported_thread_id))];
        if (BEHAVIOR === "external-import-rejects") {
          failures.push({
            itemType: "SESSIONS",
            errorType: null,
            subErrorType: "failed_to_read_session",
            failureStage: "session_load",
            message: "the session file is not a conversation Codex can read",
            cwd: session.cwd,
            source: recordedPath
          });
        } else if (earlier.some((candidate) => candidate.content_sha256 === contentSha256) || earlierThreads.length > 1) {
          // The same content again, or more than one thread for the source: Codex imports nothing.
        } else if (earlierThreads.length === 1 && process.env.FAKE_CODEX_IMPORT_SKIPS_GROWN === "1") {
          // Codex 0.174.0 was seen answering a grown source with no result at all.
        } else if (earlierThreads.length === 1) {
          const { title, messages } = readMessages();
          const thread = ensureThread(state, earlierThreads[0]);
          thread.visibleMessages = messages;
          earlier[0].content_sha256 = contentSha256;
          saveImportLedger(ledger);
          successes.push({ itemType: "SESSIONS", cwd: session.cwd, source: recordedPath, target: thread.id, title });
        } else {
          const { title, messages } = readMessages();
          const thread = nextThread(state, session.cwd, false);
          thread.name = title;
          thread.preview = messages.find((entry) => entry.role === "user")?.text || "";
          thread.visibleMessages = messages;
          state.lastExternalAgentImport = { sourcePath, threadId: thread.id, messages };
          ledger.records.push({
            source_path: recordedPath,
            content_sha256: contentSha256,
            imported_thread_id: thread.id,
            imported_at: now(),
            source_modified_at: null
          });
          saveImportLedger(ledger);
          successes.push({ itemType: "SESSIONS", cwd: session.cwd, source: recordedPath, target: thread.id, title });
          if (process.env.FAKE_CODEX_IMPORT_SOURCE_GROWS === "1") {
            // The conversation went on while Codex imported it.
            fs.appendFileSync(sourcePath, JSON.stringify({ type: "progress", note: "written during the import" }) + "\\n");
          }
        }
        state.importHistories = [
          ...(state.importHistories || []),
          { importId, providerId: null, completedAtMs: Date.now(), successes, failures }
        ];
        saveState(state);
        send({ id: message.id, result: { importId } });
        if (process.env.FAKE_CODEX_IMPORT_NO_COMPLETION !== "1") {
          // An import of someone else's finishes first; a client must not take it for its own.
          send({
            method: "externalAgentConfig/import/completed",
            params: { importId: "import_other", itemTypeResults: [{ itemType: "SESSIONS", successes: [], failures: [] }] }
          });
          send({
            method: "externalAgentConfig/import/completed",
            params: { importId, itemTypeResults: [{ itemType: "SESSIONS", successes, failures }] }
          });
        }
        break;
      }

      case "externalAgentConfig/import/readHistories": {
        send({ id: message.id, result: { data: [...(state.importHistories || [])].reverse(), connectors: [] } });
        break;
      }

      case "review/start": {
        state.lastReviewStart = { target: message.params.target };
        saveState(state);
        const thread = ensureThread(state, message.params.threadId);
        // Codex delivers a review in the thread it was started on, and takes no other value.
        if (message.params.delivery != null && message.params.delivery !== "inline") {
          throw new Error("unknown variant " + JSON.stringify(message.params.delivery) + ", expected inline");
        }
        const reviewThread = thread;
        const turnId = nextTurnId(state);
        send({ id: message.id, result: { turn: buildTurn(turnId), reviewThreadId: reviewThread.id } });
        emitTurnCompleted(reviewThread.id, turnId, [
          {
            started: { type: "enteredReviewMode", id: turnId, review: "current changes" }
          },
          ...(BEHAVIOR === "with-reasoning"
            ? [
                {
                  completed: {
                    type: "reasoning",
                    id: "reasoning_" + turnId,
                    summary: [{ text: "Reviewed the changed files and checked the likely regression paths." }],
                    content: []
                  }
                }
              ]
            : []),
          {
            completed: { type: "exitedReviewMode", id: turnId, review: nativeReviewText(message.params.target) }
          }
        ]);
        break;
      }

	      case "turn/start": {
	        const thread = ensureThread(state, message.params.threadId);
        state.turnStartCount = (state.turnStartCount || 0) + 1;
	        const textInputs = (message.params.input || []).filter((item) => item.type === "text").map((item) => item.text);
	        const prompt = textInputs.join("\\n");
        const turnId = nextTurnId(state);
        thread.updatedAt = now();
        recordTurn(thread, turnId);
	        if (requiresExperimental("collaborationMode", message, state)) {
	          throw new Error("turn/start.collaborationMode requires experimentalApi capability");
	        }
	        // Like Codex, a collaboration mode stays on the thread for later turns.
	        if (message.params.collaborationMode) {
	          thread.collaborationMode = message.params.collaborationMode;
	        }
	        // A command Codex leaves running in the background outlives the turn.
	        if (prompt.includes("start the dev server")) {
	          thread.backgroundTerminals = [
	            { itemId: "cmd_bg_" + turnId, processId: "4242", command: "npm run dev", cwd: thread.cwd, osPid: null, cpuPercent: null, rssKb: null }
	          ];
	        }
	        state.lastTurnStart = {
	          threadId: message.params.threadId,
	          turnId,
	          model: message.params.model ?? null,
	          effort: message.params.effort ?? null,
	          collaborationMode: message.params.collaborationMode ?? null,
	          textInputs,
	          images: (message.params.input || []).filter((item) => item.type === "localImage").map((item) => item.path),
	          sandboxPolicy: message.params.sandboxPolicy ?? null,
	          serviceTier: message.params.serviceTier ?? null,
	          serviceTierForTurn: message.params.serviceTierForTurn ?? null,
	          outputSchema: message.params.outputSchema ?? null,
	          summary: message.params.summary ?? null,
	          prompt
	        };
	        saveState(state);
        if (process.env.FAKE_CODEX_TURN_SCRIPT && prompt.includes("follow the script")) {
          if (process.env.FAKE_CODEX_EARLY_TURN_SCRIPT) {
            runTurnScript(thread.id, turnId, JSON.parse(fs.readFileSync(process.env.FAKE_CODEX_EARLY_TURN_SCRIPT, "utf8")));
          }
          send({ id: message.id, result: { turn: buildTurn(turnId) } });
          runTurnScript(thread.id, turnId, JSON.parse(fs.readFileSync(process.env.FAKE_CODEX_TURN_SCRIPT, "utf8")));
          break;
        }
        if (prompt.includes("answer the start late")) {
          // The start request is answered after its client may have left; the turn then runs until interrupted.
          interruptibleTurns.set(turnId, { threadId: thread.id, timer: null });
          setTimeout(() => send({ id: message.id, result: { turn: buildTurn(turnId) } }), 300);
          break;
        }
        if (BEHAVIOR === "missing-turn-id-with-early-event") {
          // Simulate a notification sent before the turn/start response.
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
        }
        if (BEHAVIOR === "missing-turn-id" || BEHAVIOR === "missing-turn-id-with-early-event" || BEHAVIOR === "diff-only-no-id") {
          send({ id: message.id, result: { turn: { status: "inProgress", items: [] } } });
        } else {
          send({ id: message.id, result: { turn: buildTurn(turnId) } });
        }

        if (prompt.includes("crash the app server")) {
          // Codex dying in the middle of a turn: the turn never completes.
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          setTimeout(() => {
            process.stderr.write("fatal: the model stream panicked\\n");
            process.exit(3);
          }, 50);
          break;
        }

        const payload = message.params.outputSchema && message.params.outputSchema.properties && message.params.outputSchema.properties.verdict
          ? structuredReviewPayload(prompt)
          : message.params.outputSchema
            ? schemaPayload(message.params.outputSchema)
            : taskPayload(prompt, thread.name && thread.name.startsWith("Codex Companion Task") && prompt.includes("Continue from the current thread state"));

        if (
          BEHAVIOR === "with-subagent" ||
          BEHAVIOR === "with-late-subagent-message" ||
          BEHAVIOR === "with-subagent-no-main-turn-completed"
        ) {
          const subThread = nextThread(state, thread.cwd, true);
          const subThreadRecord = ensureThread(state, subThread.id);
          subThreadRecord.name = "design-challenger";
          saveState(state);
          const subTurnId = nextTurnId(state);

          send({ method: "thread/started", params: { thread: { ...buildThread(subThreadRecord), name: "design-challenger", agentNickname: "design-challenger" } } });
          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
          send({
            method: "item/started",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "collabAgentToolCall",
                id: "collab_" + turnId,
                tool: "wait",
                status: "inProgress",
                senderThreadId: thread.id,
                receiverThreadIds: [subThread.id],
                prompt: "Challenge the implementation approach",
                model: null,
                reasoningEffort: null,
                agentsStates: {
                  [subThread.id]: { status: "inProgress", message: "Investigating design tradeoffs" }
                }
              }
            }
          });
          if (BEHAVIOR === "with-late-subagent-message") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
          }
          send({ method: "turn/started", params: { threadId: subThread.id, turn: buildTurn(subTurnId) } });
          send({
            method: "item/completed",
            params: {
              threadId: subThread.id,
              turnId: subTurnId,
              item: {
                type: "reasoning",
                id: "reasoning_" + subTurnId,
                summary: [{ text: "Questioned the retry strategy and the cache invalidation boundaries." }],
                content: []
              }
            }
          });
          send({
            method: "item/completed",
            params: {
              threadId: subThread.id,
              turnId: subTurnId,
              item: {
                type: "agentMessage",
                id: "msg_" + subTurnId,
                text: "The design assumes retries are harmless, but they can duplicate side effects without stronger idempotency guarantees.",
                phase: "analysis"
              }
            }
          });
          send({ method: "turn/completed", params: { threadId: subThread.id, turn: buildTurn(subTurnId, "completed") } });
          send({
            method: "item/completed",
            params: {
              threadId: thread.id,
              turnId,
              item: {
                type: "collabAgentToolCall",
                id: "collab_" + turnId,
                tool: "wait",
                status: "completed",
                senderThreadId: thread.id,
                receiverThreadIds: [subThread.id],
                prompt: "Challenge the implementation approach",
                model: null,
                reasoningEffort: null,
                agentsStates: {
                  [subThread.id]: { status: "completed", message: "Finished" }
                }
              }
            }
          });
          if (BEHAVIOR !== "with-late-subagent-message") {
            send({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId,
                item: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" }
              }
            });
          }
          if (BEHAVIOR !== "with-subagent-no-main-turn-completed") {
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }
          break;
        }

        const items = [
          ...(BEHAVIOR === "file-change-started-without-changes"
            ? [
                {
                  started: { type: "fileChange", id: "fc_" + turnId }
                }
              ]
            : []),
          ...(BEHAVIOR === "with-file-changes"
            ? [
                {
                  completed: {
                    type: "fileChange",
                    id: "fc1_" + turnId,
                    status: "completed",
                    changes: [
                      { path: path.join(thread.cwd, "src", "app.js"), kind: { type: "update", move_path: null }, diff: "" },
                      { path: path.join(thread.cwd, "src", "new.js"), kind: { type: "add" }, diff: "" },
                      { path: path.join(thread.cwd, "scratch.txt"), kind: { type: "add" }, diff: "" }
                    ]
                  }
                },
                {
                  completed: {
                    type: "fileChange",
                    id: "fc2_" + turnId,
                    status: "completed",
                    changes: [
                      { path: path.join(thread.cwd, "src", "new.js"), kind: { type: "update", move_path: null }, diff: "" },
                      { path: path.join(thread.cwd, "old.md"), kind: { type: "update", move_path: path.join(thread.cwd, "docs", "old.md") }, diff: "" },
                      { path: path.join(thread.cwd, "legacy.js"), kind: { type: "delete" }, diff: "" },
                      { path: path.join(thread.cwd, "scratch.txt"), kind: { type: "delete" }, diff: "" }
                    ]
                  }
                },
                {
                  completed: {
                    type: "fileChange",
                    id: "fc3_" + turnId,
                    status: "failed",
                    changes: [{ path: path.join(thread.cwd, "never.txt"), kind: { type: "add" }, diff: "" }]
                  }
                }
              ]
            : []),
          ...(BEHAVIOR === "with-reasoning" && message.params.summary !== "none"
            ? [
                {
                  completed: {
                    type: "reasoning",
                    id: "reasoning_" + turnId,
                    summary: [{ text: "Inspected the prompt, gathered evidence, and checked the highest-risk paths first." }],
                    content: []
                  }
              }
            ]
            : []),
          ...(thread.collaborationMode && thread.collaborationMode.mode === "plan"
            ? [
                { completed: { type: "agentMessage", id: "msg_pre_" + turnId, text: "Explored the parser before planning.", phase: "commentary" } },
                { completed: { type: "plan", id: "plan_" + turnId, text: "# Fix the parser\\n\\n1. Guard the empty input.\\n2. Add a regression test.\\n" } }
              ]
            : [{ completed: { type: "agentMessage", id: "msg_" + turnId, text: payload, phase: "final_answer" } }])
        ];

        if (BEHAVIOR === "missing-turn-id" || BEHAVIOR === "missing-turn-id-with-early-event") {
          // The remaining notifications arrive after turn/start resolves.
          setTimeout(() => {
            for (const entry of items) {
              if (entry.completed) {
                send({ method: "item/completed", params: { threadId: thread.id, turnId, item: entry.completed } });
              }
            }
            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
          }, 60);
        } else if ((BEHAVIOR === "interruptible-slow-task" || BEHAVIOR === "interruptible-long-task") && !prompt.includes("and finish at once")) {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          // The long task is for a test that stops the job itself: its turn lasts longer than the
	          // test's commands can take (HELD_TURN_LIMIT_MS), on a timer that does not keep a fake
	          // alive whose connection has closed. The slow one ends by itself, after 5 seconds or
	          // when the test lets it (holdTurn).
	          const endTurn = () => {
	            if (!interruptibleTurns.has(turnId)) {
	              return;
	            }
	            interruptibleTurns.delete(turnId);
	            for (const entry of items) {
	              if (entry && entry.completed) {
	                send({ method: "item/completed", params: { threadId: thread.id, turnId, item: entry.completed } });
	              }
	            }
	            send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "completed") } });
	          };
	          const timer = BEHAVIOR === "interruptible-long-task" ? setTimeout(endTurn, HELD_TURN_LIMIT_MS).unref() : holdTurn(5000, endTurn);
	          interruptibleTurns.set(turnId, { threadId: thread.id, timer });
	        } else if (BEHAVIOR === "queue-task" || BEHAVIOR === "queue-task-slow") {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          // A running turn, so it can be steered or interrupted like Codex's.
	          const timer = holdTurn(BEHAVIOR === "queue-task-slow" ? 7000 : 2500, () => finishTurnThenQueued(thread.id, turnId, items));
	          interruptibleTurns.set(turnId, { threadId: thread.id, timer });
	        } else if (BEHAVIOR === "slow-task") {
	          emitTurnCompletedLater(thread.id, turnId, items, 400);
	        } else if (BEHAVIOR === "patch-diff" || BEHAVIOR.startsWith("diff-only")) {
	          // Edits made with the patch tool: Codex sends the turn's aggregated diff as it grows.
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          const notesDiff = "diff --git a/notes.txt b/notes.txt\\n--- a/notes.txt\\n+++ b/notes.txt\\n@@ -1 +1 @@\\n-old\\n+new\\n";
	          const addedDiff = "diff --git a/added.txt b/added.txt\\nnew file mode 100644\\n--- /dev/null\\n+++ b/added.txt\\n@@ -0,0 +1 @@\\n+fresh\\n";
	          send({ method: "turn/diff/updated", params: { threadId: thread.id, turnId, diff: notesDiff } });
	          send({ method: "turn/diff/updated", params: { threadId: "thr_elsewhere", turnId: "turn_elsewhere", diff: "diff --git a/other.txt b/other.txt\\n" } });
	          send({ method: "turn/diff/updated", params: { threadId: thread.id, turnId, diff: notesDiff + addedDiff } });
	          if (BEHAVIOR.startsWith("diff-only")) {
	            fs.writeFileSync(path.join(thread.cwd, "notes.txt"), "new\\n");
	            fs.writeFileSync(path.join(thread.cwd, "added.txt"), "fresh\\n");
	            fs.writeFileSync(path.join(thread.cwd, "generated.txt"), "unrelated\\n");
	            emitTurnCompleted(thread.id, turnId, items);
	            return;
	          }
	          emitTurnCompleted(thread.id, turnId, items.concat([
	            {
	              completed: {
	                type: "fileChange",
	                id: "fc_patch_" + turnId,
	                status: "completed",
	                changes: [
	                  { path: path.join(thread.cwd, "notes.txt"), kind: { type: "update", move_path: null }, diff: "" },
	                  { path: path.join(thread.cwd, "added.txt"), kind: { type: "add" }, diff: "" }
	                ]
	              }
	            }
	          ]));
	        } else if (BEHAVIOR === "undo-edits" || BEHAVIOR === "inject-fails") {
	          // Every kind of change undo puts back: an edit, a deletion, files added in new folders,
	          // a binary file, and a mode change where the platform keeps one.
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          fs.appendFileSync(path.join(thread.cwd, "README.md"), "formatted\\n");
	          fs.rmSync(path.join(thread.cwd, "old.txt"));
	          fs.mkdirSync(path.join(thread.cwd, "gen", "deep"), { recursive: true });
	          fs.writeFileSync(path.join(thread.cwd, "gen", "deep", "out.txt"), "generated\\n");
	          fs.writeFileSync(path.join(thread.cwd, "notes.txt"), "rewritten by codex\\n");
	          fs.writeFileSync(path.join(thread.cwd, "image.bin"), Buffer.from([0, 255, 1, 254, 0, 0, 7]));
	          if (process.platform !== "win32") {
	            fs.chmodSync(path.join(thread.cwd, "run.sh"), 0o755);
	          }
	          fs.writeFileSync(path.join(thread.cwd, "build.log"), "ignored\\n");
	          // Codex reports the edits its patch tool makes.
	          const edited = (name, type) => ({ path: path.join(thread.cwd, ...name.split("/")), kind: type === "update" ? { type, move_path: null } : { type }, diff: "" });
	          emitTurnCompleted(thread.id, turnId, items.concat([
	            {
	              completed: {
	                type: "fileChange",
	                id: "fc_undo_" + turnId,
	                status: "completed",
	                changes: [
	                  edited("README.md", "update"),
	                  edited("old.txt", "delete"),
	                  edited("gen/deep/out.txt", "add"),
	                  edited("notes.txt", "update"),
	                  edited("image.bin", "update"),
	                  edited("run.sh", "update")
	                ]
	              }
	            }
	          ]));
	        } else if (BEHAVIOR === "mixed-edits") {
	          // One edit Codex reports, and two files that change while the turn runs without a
	          // report: a shell command's output, and somebody else's edit in the same checkout.
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          fs.appendFileSync(path.join(thread.cwd, "README.md"), "formatted\\n");
	          fs.mkdirSync(path.join(thread.cwd, "gen"), { recursive: true });
	          fs.writeFileSync(path.join(thread.cwd, "gen", "out.txt"), "generated\\n");
	          fs.writeFileSync(path.join(thread.cwd, "notes.txt"), "edited by someone else meanwhile\\n");
	          emitTurnCompleted(thread.id, turnId, items.concat([
	            {
	              completed: {
	                type: "fileChange",
	                id: "fc_mixed_" + turnId,
	                status: "completed",
	                changes: [{ path: path.join(thread.cwd, "README.md"), kind: { type: "update", move_path: null }, diff: "" }]
	              }
	            }
	          ]));
	        } else if (BEHAVIOR === "shell-edits") {
	          // Edits made by shell commands: no fileChange items, only the files on disk.
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          fs.appendFileSync(path.join(thread.cwd, "README.md"), "formatted\\n");
	          fs.mkdirSync(path.join(thread.cwd, "gen"), { recursive: true });
	          fs.writeFileSync(path.join(thread.cwd, "gen", "out.txt"), "generated\\n");
	          fs.writeFileSync(path.join(thread.cwd, "build.log"), "ignored\\n");
	          emitTurnCompleted(thread.id, turnId, items);
	        } else if (BEHAVIOR === "goal-run" || BEHAVIOR === "goal-budget" || BEHAVIOR === "goal-slow") {
	          // turn/start already answered; the goal set next takes this turn over.
	          setImmediate(() => runGoalTurn(thread.id, turnId, 0));
	        } else if (BEHAVIOR === "with-plan") {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          const planUpdate = (threadId, plan) => ({ method: "turn/plan/updated", params: { threadId, turnId, explanation: threadId === thread.id ? "Fix the parser first." : null, plan } });
	          send(planUpdate("thr_subagent", [{ step: "Subagent private step", status: "inProgress" }]));
	          send(planUpdate(thread.id, [
	            { step: "Read the parser", status: "completed" },
	            { step: "Fix the off-by-one", status: "inProgress" },
	            { step: "Run the tests", status: "pending" }
	          ]));
	          holdTurn(2500, () => {
	            send(planUpdate(thread.id, [
	              { step: "Read the parser", status: "completed" },
	              { step: "Fix the off-by-one", status: "completed" },
	              { step: "Run the tests", status: "completed" }
	            ]));
	            emitTurnCompleted(thread.id, turnId, items);
	          });
	        } else if (BEHAVIOR === "turn-fails-with-error") {
	          const turnError = {
	            message: 'unexpected status 400 Bad Request: {\\n  "error": {\\n    "message": "Unsupported value: ultra is not supported with this model.",\\n    "type": "invalid_request_error"\\n  }\\n}',
	            codexErrorInfo: null,
	            additionalDetails: null
	          };
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          send({ method: "error", params: { threadId: thread.id, turnId, willRetry: false, error: turnError } });
	          send({ method: "turn/completed", params: { threadId: thread.id, turn: buildTurn(turnId, "failed", turnError) } });
	        } else if (BEHAVIOR === "auto-review-escalation") {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          const review = (status, riskLevel, rationale, action) => ({
	            method: "item/autoApprovalReview/completed",
	            params: { threadId: thread.id, turnId, startedAtMs: 1, completedAtMs: 2, reviewId: "rev_" + status, targetItemId: null, decisionSource: "agent", review: { status, riskLevel, userAuthorization: "high", rationale }, action }
	          });
	          send(review("approved", "low", "A local commit the user asked for.", { type: "command", source: "shell", command: "git commit -am fix", cwd: thread.cwd }));
	          send({ method: "guardianWarning", params: { threadId: thread.id, message: "Automatic approval review denied (risk: high): Sends the repository to an unknown host." } });
	          send(review("denied", "high", null, { type: "networkAccess", target: "https://paste.example:443", host: "paste.example", protocol: "https", port: 443 }));
	          emitTurnCompleted(thread.id, turnId, items);
	        } else if (BEHAVIOR === "asks-approval") {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          const requestId = nextServerRequestId++;
	          pendingServerRequests.set(requestId, () => emitTurnCompleted(thread.id, turnId, items));
	          send({ id: requestId, method: "item/commandExecution/requestApproval", params: { kind: "command", threadId: thread.id, turnId, itemId: "cmd_1", startedAtMs: 1, environmentId: null, command: "curl https://example.com" } });
	        } else if (BEHAVIOR === "asks-questions") {
	          // A question mid-turn (request_user_input), then a final answer that ends with one.
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          const requestId = nextServerRequestId++;
	          pendingServerRequests.set(requestId, () =>
	            emitTurnCompleted(thread.id, turnId, [
	              {
	                completed: {
	                  type: "agentMessage",
	                  id: "msg_q_" + turnId,
	                  text: "Planned the cache on Redis.",
	                  phase: "final_answer",
	                  questions: [{ title: "Should cached entries expire after an hour?", options: ["Yes", "No"] }]
	                }
	              }
	            ])
	          );
	          send({
	            id: requestId,
	            method: "item/tool/requestUserInput",
	            params: {
	              threadId: thread.id,
	              turnId,
	              itemId: "rui_1",
	              questions: [
	                {
	                  id: "db_choice",
	                  header: "Database",
	                  question: "Which database should the cache use?",
	                  isOther: true,
	                  isSecret: false,
	                  options: [
	                    { label: "Redis (Recommended)", description: "Fast, already deployed." },
	                    { label: "SQLite", description: "No new service." }
	                  ]
	                }
	              ]
	            }
	          });
	        } else if (BEHAVIOR === "retry-then-complete") {
	          send({ method: "turn/started", params: { threadId: thread.id, turn: buildTurn(turnId) } });
	          send({
	            method: "error",
	            params: {
	              threadId: thread.id,
	              turnId,
	              willRetry: true,
	              error: { message: "stream disconnected before completion; retrying 1/5", codexErrorInfo: null, additionalDetails: null }
	            }
	          });
	          emitTurnCompleted(thread.id, turnId, items);
	        } else {
	          emitTurnCompleted(thread.id, turnId, items);
	        }
	        break;
	      }

	      case "thread/goal/set": {
	        if (process.env.FAKE_CODEX_GOAL_SET_FAILS) {
	          throw new Error("goals are disabled by your Codex requirements");
	        }
	        if (message.params.objective != null && [...message.params.objective].length > 4000) {
	          throw new Error("goal objective must be at most 4000 characters");
	        }
	        const existing = goals.get(message.params.threadId);
	        const goal = existing || { threadId: message.params.threadId, objective: "", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
	        if (message.params.objective != null) {
	          goal.objective = message.params.objective;
	        }
	        if (message.params.status != null) {
	          goal.status = message.params.status;
	        }
	        if (message.params.tokenBudget != null) {
	          goal.tokenBudget = message.params.tokenBudget;
	        }
	        goals.set(message.params.threadId, goal);
	        state.goalSets = [...(state.goalSets || []), message.params];
	        saveState(state);
	        send({ id: message.id, result: { goal } });
	        sendGoalUpdate(message.params.threadId, null);
	        // Like Codex, an active goal set on an idle thread starts the next turn itself.
	        if (
	          GOAL_SCRIPTS[BEHAVIOR] &&
	          goal.status === "active" &&
	          goalTurnIndex.has(message.params.threadId) &&
	          ![...interruptibleTurns.values()].some((turn) => turn.threadId === message.params.threadId)
	        ) {
	          runGoalTurn(message.params.threadId, nextTurnId(state), goalTurnIndex.get(message.params.threadId) + 1);
	        }
	        break;
	      }

	      case "thread/goal/get": {
	        send({ id: message.id, result: { goal: goals.get(message.params.threadId) || null } });
	        break;
	      }

	      case "turn/steer": {
	        const active = interruptibleTurns.get(message.params.expectedTurnId);
	        if (!active || active.threadId !== message.params.threadId) {
	          throw new Error("expected active turn id " + message.params.expectedTurnId + " but found none");
	        }
	        if (process.env.FAKE_CODEX_STEER_FAILS) {
	          throw new Error("the active turn cannot be steered right now");
	        }
	        const text = (message.params.input || []).filter((item) => item.type === "text").map((item) => item.text).join("\\n");
	        state.steers = [...(state.steers || []), { threadId: message.params.threadId, turnId: message.params.expectedTurnId, text }];
	        saveState(state);
	        const steered = { id: message.id, result: { turnId: message.params.expectedTurnId } };
	        // A slow answer leaves time for another command to act on the same queued message.
	        if (process.env.FAKE_CODEX_SLOW_STEER) {
	          setTimeout(() => send(steered), Number(process.env.FAKE_CODEX_SLOW_STEER));
	        } else {
	          send(steered);
	        }
	        break;
	      }

	      case "turn/interrupt": {
        if (process.env.FAKE_CODEX_INTERRUPT_FAILS === "1") {
          throw new Error("interrupt refused");
        }
	        state.lastInterrupt = {
	          threadId: message.params.threadId,
	          turnId: message.params.turnId
	        };
        state.interrupts = (state.interrupts || []).concat([state.lastInterrupt]);
	        saveState(state);
	        const pending = interruptibleTurns.get(message.params.turnId);
	        if (pending) {
	          clearTimeout(pending.timer);
	          if (pending.onInterrupt) {
	            pending.onInterrupt();
	          }
	          interruptibleTurns.delete(message.params.turnId);
	          endedTurns.set(message.params.turnId, { status: "interrupted", error: null });
	          send({
	            method: "turn/completed",
	            params: {
	              threadId: pending.threadId,
	              turn: buildTurn(message.params.turnId, "interrupted")
	            }
	          });
	        }
	        if (process.env.FAKE_CODEX_SLOW_SETTLE) {
	          // The run hears its turn ended, and asks about its background commands, before this answer.
	          setTimeout(() => send({ id: message.id, result: {} }), 300);
	        } else {
	          send({ id: message.id, result: {} });
	        }
	        break;
	      }

	      default:
	        send({ id: message.id, error: { code: -32601, message: "Unsupported method: " + message.method } });
        break;
    }
  } catch (error) {
    send({ id: message.id, error: { code: -32000, message: error.message } });
  }
});
`;
  writeExecutable(scriptPath, source);

  // On Windows, npm global binaries are invoked via .cmd wrappers.
  // Create a codex.cmd so the fake binary is discoverable by spawn with shell: true.
  if (process.platform === "win32") {
    const cmdWrapper = `@echo off\r\nnode "%~dp0codex" %*\r\n`;
    fs.writeFileSync(path.join(binDir, "codex.cmd"), cmdWrapper, { encoding: "utf8" });
  }
}

export function buildEnv(binDir) {
  return withPath(process.env, `${binDir}${path.delimiter}${process.env.PATH}`);
}
