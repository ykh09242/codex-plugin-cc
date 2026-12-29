/**
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").ReviewTarget} ReviewTarget
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadResumeParams} ThreadResumeParams
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {((update: string | { message: string, phase: string | null, threadId?: string | null, turnId?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 * @typedef {{
 *   threadId: string,
 *   rootThreadId: string,
 *   threadIds: Set<string>,
 *   threadTurnIds: Map<string, string>,
 *   threadLabels: Map<string, string>,
 *   turnId: string | null,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   rejectCompletion: (error: unknown) => void,
 *   finalTurn: Turn | null,
 *   completed: boolean,
 *   finalAnswerSeen: boolean,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Set<string>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   unconfirmedLookups: number,
 *   readLatestTurn: (() => Promise<{ id: string, status: string, error?: unknown } | null>) | null,
 *   lastAgentMessage: string,
 *   lastAgentMessageId: string | null,
 *   lastMessageIsPartial: boolean,
 *   partialAnswers: Array<{ id: string | null, text: string }>,
 *   earlierAnswer: string,
 *   reviewText: string,
 *   reasoningSummary: string[],
 *   error: unknown,
 *   messages: Array<{ lifecycle: string, phase: string | null, text: string }>,
 *   fileChanges: ThreadItem[],
 *   turnDiffs: Map<string, string>,
 *   commandExecutions: ThreadItem[],
 *   tokenUsageByThread: Map<string, { baseline: Record<string, number>, total: Record<string, number> }>,
 *   modelReroute: { fromModel: string | null, toModel: string | null, reason: string | null } | null,
 *   threadSettings: { model?: string | null, effort?: string | null, speed?: string | null },
 *   settingsChange: { model?: string, effort?: string, serviceTier?: string | null } | null,
 *   nextTurnSettings: { model?: string, effort?: string, serviceTier?: string | null } | null,
 *   hookRuns: Array<{ event: string, status: string, message: string | null, source: string | null }>,
 *   compactions: number,
 *   autoReviews: AutoReviewDecision[],
 *   plan: Array<{ step: string, status: string }> | null,
 *   questions: Array<{ header: string | null, question: string, options: string[], assumed: boolean }>,
 *   proposedPlan: string | null,
 *   pendingFollowUps: number,
 *   earlierTurnIds: Set<string>,
 *   awaitingFollowUp: boolean,
 *   followUpTimer: ReturnType<typeof setTimeout> | null,
 *   followUpTurns: number,
 *   lastTurn: any,
 *   goalMode: boolean,
 *   goal: CodexGoal | null,
 *   goalTurnActive: boolean,
 *   goalTurnCount: number,
 *   goalIdleTimer: ReturnType<typeof setTimeout> | null,
 *   lastGoalTurn: Turn | null,
 *   onProgress: ProgressReporter | null
 * }} TurnCaptureState
 * @typedef {{ status: string, riskLevel: string | null, action: string, rationale: string | null }} AutoReviewDecision
 * @typedef {{ objective: string, status: string, tokenBudget: number | null, tokensUsed: number, timeUsedSeconds: number }} CodexGoal
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { readJsonFile } from "./fs.mjs";
import {
  BROKER_ENDPOINT_ENV,
  CODEX_QUESTIONS_NOTIFICATION,
  CodexAppServerClient,
  CAPTURE_ENDED_NOTIFICATION,
  FOLLOW_UP_DROPPED_NOTIFICATION,
  FOLLOW_UP_PENDING_NOTIFICATION,
  FOLLOW_UP_QUEUED_NOTIFICATION,
  FOLLOW_UP_REJECTED_NOTIFICATION,
  RESUMED_TURNS_NOTIFICATION,
  RUN_SETTLED_NOTIFICATION,
  SETTINGS_CHANGED_NOTIFICATION,
  isBrokerBusyError,
  requestWithin
} from "./app-server.mjs";
import { loadBrokerSession, startOwnedBroker } from "./broker-lifecycle.mjs";
import { binaryAvailable, isProcessAlive } from "./process.mjs";
import { formatPlanStep, summarizePlan } from "./render.mjs";
import { describePermissionMismatch } from "./resume-permissions.mjs";
import {
  inspectLock, listAlternateWorkspaceStateDirs, listRuntimeJobs, releaseKeptThread, resolveJobsDir, resolveStateRoot,
  tryAcquireLock, withPinnedWorkspaceStateDir
} from "./state.mjs";

const SERVICE_NAME = "claude_code_codex_plugin";
const TASK_THREAD_PREFIX = "Codex Companion Task";
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";
const EXTERNAL_AGENT_IMPORT_COMPLETED = "externalAgentConfig/import/completed";
const EXTERNAL_AGENT_IMPORT_TIMEOUT_MS = 2 * 60 * 1000;

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/** @returns {ThreadStartParams} */
function buildThreadParams(cwd, options = {}) {
  return {
    cwd,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    ...(options.approvalsReviewer ? { approvalsReviewer: options.approvalsReviewer } : {}),
    // A permission profile replaces the sandbox mode; Codex refuses both together.
    ...(options.permissions ? { permissions: options.permissions } : { sandbox: options.sandbox ?? "read-only" }),
    serviceName: SERVICE_NAME,
    ephemeral: options.ephemeral ?? true,
    ...(options.config ? { config: options.config } : {})
  };
}

/** @returns {ThreadResumeParams} */
function buildResumeParams(threadId, cwd, options = {}) {
  return {
    threadId,
    cwd,
    excludeTurns: true,
    model: options.model ?? null,
    approvalPolicy: options.approvalPolicy ?? "never",
    ...(options.approvalsReviewer ? { approvalsReviewer: options.approvalsReviewer } : {}),
    ...(options.permissions ? { permissions: options.permissions } : { sandbox: options.sandbox ?? "read-only" }),
    ...(options.config ? { config: options.config } : {})
  };
}

/**
 * The sandbox policy for a turn that needs more than its sandbox mode gives: network access, or
 * extra writable folders (such as the repository's git directory, which workspace-write keeps
 * read-only). Starts from the policy the thread resolved, so the user's own
 * `[sandbox_workspace_write]` settings stay. Returns null when nothing has to change.
 */
export function buildSandboxOverride(threadSandbox, { network = false, writableRoots = [] } = {}) {
  if (!network && writableRoots.length === 0) {
    return null;
  }
  const type = threadSandbox?.type;
  if (type === "workspaceWrite") {
    const roots = [...(Array.isArray(threadSandbox.writableRoots) ? threadSandbox.writableRoots : [])];
    for (const root of writableRoots) {
      if (!roots.includes(root)) {
        roots.push(root);
      }
    }
    return {
      type: "workspaceWrite",
      writableRoots: roots,
      networkAccess: Boolean(threadSandbox.networkAccess) || network,
      excludeTmpdirEnvVar: Boolean(threadSandbox.excludeTmpdirEnvVar),
      excludeSlashTmp: Boolean(threadSandbox.excludeSlashTmp)
    };
  }
  if (type === "readOnly" && writableRoots.length === 0) {
    return { type: "readOnly", networkAccess: true };
  }
  if (type === "dangerFullAccess") {
    return null;
  }
  throw new Error(`Codex resolved a ${type ?? "unknown"} sandbox, which cannot take the requested access.`);
}

/** @returns {UserInput[]} */
/**
 * @param {string} prompt
 * @param {string[]} [images]
 * @returns {import("./app-server-protocol").UserInput[]}
 */
function buildTurnInput(prompt, images = []) {
  return [
    { type: "text", text: prompt, text_elements: [] },
    // Codex reads each file itself and sends it to the model with the prompt.
    ...images.map((imagePath) => /** @type {const} */ ({ type: "localImage", path: imagePath }))
  ];
}

function shorten(text, limit = 72) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  // Don't cut a surrogate pair in half: app-server drops a request whose JSON has a lone surrogate.
  return `${normalized.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/, "")}...`;
}

/**
 * Turns a Codex error into one readable line. Codex often passes the provider's HTTP body
 * through as pretty-printed JSON (`unexpected status 400 ...: {\n "error": {...}}`), whose first
 * line is just "{", so pull the nested message out when there is one.
 */
export function readableCodexErrorMessage(error) {
  const raw = typeof error === "string" ? error : error?.message;
  const text = String(raw ?? "").trim();
  if (!text) {
    return "";
  }
  const braceIndex = text.indexOf("{");
  if (braceIndex !== -1) {
    try {
      const parsed = JSON.parse(text.slice(braceIndex));
      const nested = parsed?.error?.message ?? parsed?.message ?? parsed?.detail ?? parsed?.error;
      if (typeof nested === "string" && nested.trim()) {
        const prefix = text.slice(0, braceIndex).trim().replace(/[:\s]+$/, "");
        return prefix ? `${prefix}: ${nested.trim()}` : nested.trim();
      }
    } catch {
      // Not JSON after all; fall through to the collapsed text.
    }
  }
  return text.replace(/\s+/g, " ");
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

// Prompts shaped by the codex-prompting skill carry the job in a `<task>` block,
// often after other instructions, so name the thread after that block when present.
function taskThreadNameSource(prompt) {
  const text = String(prompt ?? "");
  const taskBlock = /<task>([\s\S]*?)(?:<\/task>|$)/.exec(text)?.[1];
  return taskBlock?.trim() ? taskBlock : text;
}

function buildTaskThreadName(prompt) {
  const excerpt = shorten(taskThreadNameSource(prompt), 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

function extractThreadId(message) {
  return message?.params?.threadId ?? null;
}

function extractTurnId(message) {
  if (message?.params?.turnId) {
    return message.params.turnId;
  }
  if (message?.params?.turn?.id) {
    return message.params.turn.id;
  }
  return null;
}

// A patch Codex failed to apply or that was declined never reached the files.
function isAppliedFileChange(fileChange) {
  return fileChange?.status !== "failed" && fileChange?.status !== "declined";
}

function collectTouchedFiles(fileChanges) {
  const paths = new Set();
  for (const fileChange of fileChanges) {
    if (!isAppliedFileChange(fileChange)) {
      continue;
    }
    for (const change of fileChange.changes ?? []) {
      if (change.path) {
        paths.add(change.path);
      }
    }
  }
  return [...paths];
}

/**
 * A changed file's path relative to cwd when inside it, with forward slashes as git writes them,
 * so Codex's list and the working tree's agree on Windows too.
 */
function displayPath(filePath, cwd) {
  if (!cwd || !path.isAbsolute(filePath)) {
    return filePath;
  }
  const relative = path.relative(cwd, filePath);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : filePath;
}

/**
 * One entry per file Codex changed through its edit tool, in first-touched order:
 * `{ path, change: "added" | "deleted" | "modified" | "moved", movedTo? }`, paths relative to cwd
 * when inside it. Edits Codex makes through shell commands do not produce these events.
 */
function collectFileChangeList(fileChanges, cwd) {
  const byPath = new Map();
  for (const fileChange of fileChanges) {
    if (!isAppliedFileChange(fileChange)) {
      continue;
    }
    for (const change of fileChange.changes ?? []) {
      if (!change.path) {
        continue;
      }
      const filePath = displayPath(change.path, cwd);
      const kind = change.kind?.type;
      const movedTo = kind === "update" && change.kind.move_path ? displayPath(change.kind.move_path, cwd) : null;
      const next =
        kind === "add" ? "added" : kind === "delete" ? "deleted" : movedTo ? "moved" : "modified";
      const previous = byPath.get(filePath)?.change ?? null;
      let merged = next;
      if (previous === "added" && next === "deleted") {
        // Created and removed again in the same turn: nothing changed on disk.
        byPath.delete(filePath);
        continue;
      }
      if ((previous === "added" || previous === "moved") && next === "modified") {
        merged = previous;
      } else if (previous === "deleted" && next === "added") {
        merged = "modified";
      }
      const entry = { path: filePath, change: merged };
      const target = merged === "moved" ? movedTo ?? byPath.get(filePath)?.movedTo : null;
      byPath.set(filePath, target ? { ...entry, movedTo: target } : entry);
    }
  }
  return [...byPath.values()];
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function mergeReasoningSections(existingSections, nextSections) {
  const merged = [];
  for (const section of [...existingSections, ...nextSections]) {
    const normalized = normalizeReasoningText(section);
    if (!normalized || merged.includes(normalized)) {
      continue;
    }
    merged.push(normalized);
  }
  return merged;
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 * @param {string | null | undefined} [phase]
 */
function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) {
    return;
  }

  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    // The log gets the whole text; the line that announces it is one of many in a run.
    detail: true,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.rootThreadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

function registerThread(state, threadId, options = {}) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  const label =
    options.threadName ??
    options.name ??
    options.agentNickname ??
    options.agentRole ??
    state.threadLabels.get(threadId) ??
    null;
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

// A run can have hundreds of these, each with a line when it starts and one when it ends. Their
// lines are marked as detail, which a progress reporter may thin out; the job log keeps them all.
const DETAIL_ITEM_TYPES = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch"]);

function itemProgressFields(item) {
  return DETAIL_ITEM_TYPES.has(item?.type) ? { detail: true } : {};
}

function describeStartedItem(state, item) {
  switch (item.type) {
    case "enteredReviewMode":
      return { message: `Reviewer started: ${item.review}`, phase: "reviewing" };
    case "commandExecution":
      return {
        message: `Running command: ${shorten(item.command, 96)}`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    case "fileChange":
      return {
        message: `Applying ${Array.isArray(item.changes) ? item.changes.length : 0} file change(s).`,
        phase: "editing"
      };
    case "mcpToolCall":
      return { message: `Calling ${item.server}/${item.tool}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Running tool: ${item.tool}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
          : `Starting collaboration tool: ${item.tool}.`;
      return { message: summary, phase: "investigating" };
    }
    case "webSearch":
      return { message: `Searching: ${shorten(item.query, 96)}`, phase: "investigating" };
    default:
      return null;
  }
}

function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution": {
      const exitCode = item.exitCode ?? "?";
      const statusLabel = item.status === "completed" ? "completed" : item.status;
      return {
        message: `Command ${statusLabel}: ${shorten(item.command, 96)} (exit ${exitCode})`,
        phase: looksLikeVerificationCommand(item.command) ? "verifying" : "running"
      };
    }
    case "fileChange":
      return { message: `File changes ${item.status}.`, phase: "editing" };
    case "contextCompaction":
      return { message: "Codex compacted the conversation to stay within its context window.", phase: null };
    case "mcpToolCall":
      return { message: `Tool ${item.server}/${item.tool} ${item.status}.`, phase: "investigating" };
    case "dynamicToolCall":
      return { message: `Tool ${item.tool} ${item.status}.`, phase: "investigating" };
    case "collabAgentToolCall": {
      const subagents = (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
      const summary =
        subagents.length > 0
          ? `Subagent ${subagents.join(", ")} ${item.status}.`
          : `Collaboration tool ${item.tool} ${item.status}.`;
      return { message: summary, phase: "investigating" };
    }
    case "exitedReviewMode":
      return { message: "Reviewer finished.", phase: "finalizing" };
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
function createTurnCaptureState(threadId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    threadId,
    rootThreadId: threadId,
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    rejectCompletion,
    finalTurn: null,
    completed: false,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    unconfirmedLookups: 0,
    // Asks Codex for the thread's latest turn; set by the capture that owns the client.
    readLatestTurn: null,
    lastAgentMessage: "",
    lastAgentMessageId: null,
    lastMessageIsPartial: false,
    // The parts of the current turn's answer Codex sent ahead of its last message.
    partialAnswers: [],
    // The answer of the last earlier turn of this run that gave one.
    earlierAnswer: "",
    reviewText: "",
    reasoningSummary: [],
    error: null,
    messages: [],
    fileChanges: [],
    turnDiffs: new Map(),
    commandExecutions: [],
    tokenUsageByThread: new Map(),
    modelReroute: null,
    threadSettings: options.threadSettings ?? {},
    settingsChange: null,
    // Settings changed for the turns Codex starts next, which the running turn does not use.
    nextTurnSettings: null,
    hookRuns: [],
    compactions: 0,
    autoReviews: [],
    plan: null,
    questions: [],
    proposedPlan: null,
    pendingFollowUps: 0,
    earlierTurnIds: new Set(),
    awaitingFollowUp: false,
    followUpTimer: null,
    followUpTurns: 0,
    lastTurn: null,
    goalMode: Boolean(options.goalMode),
    goal: null,
    goalTurnActive: Boolean(options.goalMode),
    goalTurnCount: options.goalMode ? 1 : 0,
    goalIdleTimer: null,
    lastGoalTurn: null,
    onProgress: options.onProgress ?? null
  };
}

/**
 * The current turn's answer: the parts Codex marked as answer text while it worked
 * (`partial_answer`), in order, then its last message. Deduplicate a repeated item or a whole
 * paragraph in the final answer, never a substring of another result.
 */
function composeTurnAnswer(state) {
  const last = state.lastAgentMessage ?? "";
  const parts = state.partialAnswers.filter((part) => part.text.trim());
  if (parts.length === 0) {
    return last;
  }
  if (state.lastMessageIsPartial) {
    return parts.map((part) => part.text).join("\n\n");
  }
  const paragraphs = (text) => `\n\n${text.trim().replace(/\r\n/g, "\n")}\n\n`;
  const final = paragraphs(last);
  const earlier = parts.filter((part) =>
    !(part.id && part.id === state.lastAgentMessageId) && !final.includes(paragraphs(part.text))
  );
  return [...earlier.map((part) => part.text), last].filter((text) => text.trim()).join("\n\n");
}

/**
 * A later turn of the same run begins (a goal's next turn, a queued follow-up): its answer, its
 * plan and its outcome are its own. What the turn before it answered is kept apart, for a turn
 * that ends without an answer.
 */
function beginLaterTurn(state, turnId) {
  if (state.turnId) {
    state.earlierTurnIds.add(state.turnId);
  }
  const answer = [composeTurnAnswer(state).trim(), state.proposedPlan ?? ""].filter(Boolean).join("\n\n");
  if (answer) {
    state.earlierAnswer = answer;
  }
  state.lastAgentMessage = "";
  state.lastAgentMessageId = null;
  state.lastMessageIsPartial = false;
  state.partialAnswers = [];
  state.proposedPlan = null;
  state.finalAnswerSeen = false;
  // Late tool completions from the previous turn are ignored. Running child
  // turns are tracked separately and can still outlive their parent's turn.
  state.pendingCollaborations.clear();
  state.unconfirmedLookups = 0;
  state.error = null;
  state.turnId = turnId ?? state.turnId;
  if (state.nextTurnSettings || state.settingsChange || state.modelReroute) {
    // A turn update can succeed even when the thread update fails. Only the latter persists.
    const fields = state.nextTurnSettings ? describeChangedSettings(state.nextTurnSettings) : null;
    state.threadSettings = { ...state.threadSettings, ...fields?.job };
    state.settingsChange = null;
    state.modelReroute = null;
    state.nextTurnSettings = null;
    emitProgress(state.onProgress, fields
      ? `This turn runs with the settings changed earlier: ${fields.summary}.`
      : "This turn uses the thread's settings again.", null, { resetTurnSettings: true, ...state.threadSettings });
  }
}

// After a goal turn ends with the goal still active, Codex starts the next one at once; this long
// without one, the run stops waiting.
const GOAL_CONTINUE_TIMEOUT_MS = 30_000;

function normalizeGoal(goal) {
  if (!goal || typeof goal !== "object") {
    return null;
  }
  return {
    objective: String(goal.objective ?? ""),
    status: String(goal.status ?? "active"),
    tokenBudget: Number.isFinite(goal.tokenBudget) ? goal.tokenBudget : null,
    tokensUsed: Number(goal.tokensUsed) || 0,
    timeUsedSeconds: Number(goal.timeUsedSeconds) || 0
  };
}

function recordGoal(state, goal) {
  const next = normalizeGoal(goal);
  if (!next) {
    return;
  }
  const statusChanged = state.goal?.status !== next.status;
  state.goal = next;
  if (statusChanged && next.status !== "active") {
    emitProgress(state.onProgress, `Goal ${next.status}.`, null, { goal: next });
  } else {
    // Token counts move with every model request: update the job without a log line.
    state.onProgress?.({ message: "", phase: null, goal: next });
  }
  if (state.goalMode && next.status !== "active" && !state.goalTurnActive) {
    completeTurn(state, state.lastGoalTurn);
  }
}

function startGoalTurn(state, turnId) {
  if (state.goalIdleTimer) {
    clearTimeout(state.goalIdleTimer);
    state.goalIdleTimer = null;
  }
  if (!state.goalTurnActive || (state.turnId && turnId !== state.turnId)) {
    state.goalTurnActive = true;
    state.goalTurnCount += 1;
    beginLaterTurn(state, turnId);
  } else {
    // The run's first turn: the one it reports until Codex starts another.
    state.turnId = turnId ?? state.turnId;
  }
}

function finishGoalTurn(state, turn) {
  state.goalTurnActive = false;
  state.lastGoalTurn = turn ?? null;
  if (!state.goal || state.goal.status !== "active") {
    completeTurn(state, turn);
    return;
  }
  state.goalIdleTimer = setTimeout(() => {
    state.goalIdleTimer = null;
    if (!state.goalTurnActive) {
      completeTurn(state, state.lastGoalTurn);
    }
  }, GOAL_CONTINUE_TIMEOUT_MS);
  state.goalIdleTimer.unref?.();
}

// After a turn ends with a follow-up message queued, Codex starts the next turn at once; this long
// without one (the message was removed, or Codex did not take it), the run stops waiting.
const FOLLOW_UP_START_TIMEOUT_MS = 30_000;

function finishTaskTurn(state, turn, options = {}) {
  if (state.pendingFollowUps === 0 || turn.status === "interrupted") {
    completeTurn(state, turn, options);
    return;
  }
  // A queued message can still be removed until its turn actually starts.
  state.turnId ??= turn.id ?? null;
  state.awaitingFollowUp = true;
  state.lastTurn = turn ?? null;
  state.followUpTimer = setTimeout(() => {
    state.followUpTimer = null;
    if (state.awaitingFollowUp) {
      // A broker can lose the stream while Codex runs the queued turn. Only
      // a confirmed removal lets the previous turn stand as the final result.
      state.awaitingFollowUp = false;
      state.error ??= {
        message: `Could not confirm the queued follow-up on thread ${state.threadId}. Check the thread and queue before retrying.`
      };
      completeTurn(state, null);
    }
  }, FOLLOW_UP_START_TIMEOUT_MS);
  state.followUpTimer.unref?.();
}

function startFollowUpTurn(state, turnId) {
  state.pendingFollowUps -= 1;
  if (state.followUpTimer) {
    clearTimeout(state.followUpTimer);
    state.followUpTimer = null;
  }
  state.awaitingFollowUp = false;
  state.followUpTurns += 1;
  beginLaterTurn(state, turnId);
}

function recordPlan(state, params) {
  const plan = (params?.plan ?? []).filter((entry) => typeof entry?.step === "string" && entry.step.trim());
  if (plan.length === 0) {
    return;
  }
  state.plan = plan.map((entry) => ({ step: entry.step.trim(), status: entry.status ?? "pending" }));
  emitProgress(state.onProgress, `Plan: ${summarizePlan(state.plan)}.`, null, { plan: state.plan });
  emitLogEvent(state.onProgress, {
    message: "",
    stderrMessage: null,
    logTitle: "Codex plan",
    logBody: [
      ...(params.explanation ? [params.explanation] : []),
      ...state.plan.map((entry) => `- ${formatPlanStep(entry)}`)
    ].join("\n")
  });
}

function describeAutoReviewAction(action) {
  switch (action?.type) {
    case "command":
      return action.command ?? "a command";
    case "execve":
      return [action.program, ...(action.argv ?? []).slice(1)].filter(Boolean).join(" ") || "a command";
    case "writeStdin":
      return "input to a running command";
    case "applyPatch":
      return `edit ${(action.files ?? []).join(", ") || "files"}`;
    case "networkAccess":
      return `network access to ${action.host ?? action.target ?? "a host"}${action.port ? `:${action.port}` : ""}`;
    case "mcpToolCall":
      return `${action.server ?? "MCP"} tool ${action.toolTitle ?? action.toolName ?? ""}`.trim();
    case "requestPermissions":
      return `extra permissions${action.reason ? ` (${action.reason})` : ""}`;
    default:
      return "an action";
  }
}

function recordAutoReview(state, params) {
  const review = params?.review ?? {};
  const status = review.status ?? "unknown";
  const ownRationale = typeof review.rationale === "string" && review.rationale.trim() ? review.rationale : null;
  const decision = {
    status,
    riskLevel: review.riskLevel ?? null,
    action: describeAutoReviewAction(params?.action),
    rationale: ownRationale
  };
  state.autoReviews.push(decision);
  emitLogEvent(state.onProgress, {
    message: `Auto-review ${decision.status}${decision.riskLevel ? ` (${decision.riskLevel} risk)` : ""}: ${shorten(decision.action, 96)}`,
    stderrMessage: null,
    logTitle: "Auto-review decision",
    logBody: [decision.action, decision.rationale].filter(Boolean).join("\n")
  });
}

const TOKEN_USAGE_FIELDS = [
  "totalTokens",
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "outputTokens",
  "reasoningOutputTokens"
];

function tokenBreakdown(value, sign = 1) {
  const breakdown = {};
  for (const field of TOKEN_USAGE_FIELDS) {
    const number = Number(value?.[field]);
    breakdown[field] = Number.isFinite(number) ? sign * number : 0;
  }
  return breakdown;
}

function addBreakdowns(left, right) {
  const sum = {};
  for (const field of TOKEN_USAGE_FIELDS) {
    sum[field] = (left?.[field] ?? 0) + (right?.[field] ?? 0);
  }
  return sum;
}

// `total` covers the whole thread and `last` the latest model request, so the usage before this
// turn is the first update's total minus its last. A resumed thread then reports only this turn.
function recordTokenUsage(state, threadId, tokenUsage) {
  if (!threadId || !tokenUsage?.total) {
    return;
  }
  const total = tokenBreakdown(tokenUsage.total);
  const existing = state.tokenUsageByThread.get(threadId);
  const baseline = existing?.baseline ?? addBreakdowns(total, tokenBreakdown(tokenUsage.last, -1));
  state.tokenUsageByThread.set(threadId, { baseline, total });
}

/** Tokens this turn used across the main thread and any subagent threads, or null if Codex sent none. */
function summarizeTokenUsage(state) {
  if (state.tokenUsageByThread.size === 0) {
    return null;
  }
  let sum = tokenBreakdown(null);
  for (const { baseline, total } of state.tokenUsageByThread.values()) {
    sum = addBreakdowns(sum, addBreakdowns(total, tokenBreakdown(baseline, -1)));
  }
  for (const field of TOKEN_USAGE_FIELDS) {
    sum[field] = Math.max(0, sum[field]);
  }
  return sum;
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

function completeTurn(state, turn = null, options = {}) {
  if (state.completed) {
    return;
  }

  clearCompletionTimer(state);
  state.completed = true;

  if (turn) {
    state.finalTurn = turn;
    if (!state.turnId) {
      state.turnId = turn.id;
    }
  } else {
    // Keep the answer for the user, without telling the broker that this run ended normally.
    state.error ??= {
      message: `Could not confirm the outcome of turn ${state.turnId ?? "(unknown)"} on thread ${state.threadId}. Check its status before starting another run.`
    };
  }

  if (options.inferred) {
    emitProgress(state.onProgress, "Turn completion inferred after the main thread finished and subagent work drained.", "finalizing");
  }

  state.resolveCompletion(state);
}

// A main turn whose completion Codex never reports (seen after subagent work) is taken as over
// once its final answer has arrived and Codex confirms the turn is no longer running.
const INFERRED_COMPLETION_DELAY_MS = 250;
const INFERRED_COMPLETION_RECHECK_MAX_MS = 5000;
const MAX_UNCONFIRMED_LOOKUPS = 3;
const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted"]);

function inferredCompletionBlocked(state) {
  if (state.goalMode || state.completed || state.finalTurn || !state.finalAnswerSeen) {
    return true;
  }
  if (state.awaitingFollowUp) {
    return true;
  }
  return state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0;
}

function scheduleInferredCompletion(state, delayMs = INFERRED_COMPLETION_DELAY_MS) {
  if (inferredCompletionBlocked(state)) {
    return;
  }

  clearCompletionTimer(state);
  state.completionTimer = setTimeout(() => {
    state.completionTimer = null;
    void confirmInferredCompletion(state, delayMs);
  }, delayMs);
  state.completionTimer.unref?.();
}

/**
 * The final answer is not the turn's end: a Stop hook can still run, Codex can still fail the
 * turn, and a message queued meanwhile starts another turn. So before the run takes a turn as
 * over without having heard so, it asks Codex: a turn still in progress is waited for, and one
 * that ended is reported the way Codex recorded it (failed, interrupted) rather than as done.
 */
async function confirmInferredCompletion(state, lastDelayMs) {
  if (inferredCompletionBlocked(state)) {
    return;
  }
  const turnId = state.turnId;
  let latest;
  try {
    latest = await state.readLatestTurn();
  } catch {
    // Leave the stream open for turn/completed and try the lookup again.
  }
  // The turn's end, a later message or a follow-up may have arrived while Codex answered.
  if (turnId !== state.turnId || inferredCompletionBlocked(state) || state.completionTimer) {
    return;
  }
  if (!turnId || latest?.id !== turnId || !TERMINAL_TURN_STATUSES.has(latest.status)) {
    if (turnId && latest?.id === turnId && latest.status === "inProgress") {
      state.unconfirmedLookups = 0;
    } else if (++state.unconfirmedLookups >= MAX_UNCONFIRMED_LOOKUPS) {
      completeTurn(state, null);
      return;
    }
    scheduleInferredCompletion(state, Math.min(INFERRED_COMPLETION_RECHECK_MAX_MS, Math.max(1000, lastDelayMs * 2)));
    return;
  }
  if (latest.error && !state.error) {
    state.error = latest.error;
  }
  finishTaskTurn(state, { id: latest.id, status: latest.status, error: latest.error ?? null }, { inferred: true });
}

function belongsToTurn(state, message) {
  const messageThreadId = extractThreadId(message);
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  const messageTurnId = extractTurnId(message);
  if (messageThreadId === state.threadId && state.earlierTurnIds.has(messageTurnId)) {
    return false;
  }
  const betweenTurns = state.awaitingFollowUp || (state.goalMode && !state.goalTurnActive);
  // Goal and follow-up runs take a new turn/started, but a delayed or repeated completion
  // must never finish a different turn or the gap between turns.
  if (messageThreadId === state.threadId && message.method === "turn/completed") {
    return !betweenTurns && (!state.turnId || messageTurnId === state.turnId);
  }
  // A queued turn may start before we hear the previous turn ended. A replay must
  // never spend a queued message or switch the run back to an earlier turn.
  if (messageThreadId === state.threadId && message.method === "turn/started"
      && (state.goalMode || state.pendingFollowUps > 0)) {
    const id = message.params.turn?.id;
    return typeof id === "string" && id.length > 0 && (!betweenTurns || id !== state.turnId);
  }
  if (messageThreadId === state.threadId && betweenTurns) {
    // A goal can settle just after its turn ended. No late item may change that turn's answer.
    if (state.goalMode && (message.method === "thread/goal/updated" || message.method === "thread/goal/cleared")) {
      return !messageTurnId || messageTurnId === state.turnId;
    }
    return !messageTurnId;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

function normalizeQuestion(question, { assumed }) {
  const text = String(question?.question ?? question?.title ?? "").trim();
  if (!text) {
    return null;
  }
  const options = (Array.isArray(question?.options) ? question.options : [])
    .map((option) => String(typeof option === "string" ? option : option?.label ?? "").trim())
    .filter(Boolean);
  const header = String(question?.header ?? "").trim();
  return { header: header || null, question: text, options, assumed };
}

/**
 * Keeps the questions Codex asked on the main thread: the ones it asked mid-turn (`assumed`, since
 * the plugin told it to take its recommended option) and the ones its last message ends with.
 */
function recordQuestions(state, questions, { assumed }) {
  for (const entry of questions ?? []) {
    const question = normalizeQuestion(entry, { assumed });
    if (!question) {
      continue;
    }
    state.questions.push(question);
    emitLogEvent(state.onProgress, {
      message: `Codex asked: ${shorten(question.question, 96)}`,
      stderrMessage: null,
      logTitle: "Codex question",
      logBody: [question.question, ...question.options.map((option) => `- ${option}`)].join("\n")
    });
  }
}

function recordItem(state, item, lifecycle, threadId = null) {
  if (item.type === "collabAgentToolCall") {
    if (!threadId || threadId === state.threadId) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else if (lifecycle === "completed") {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
  }

  if (item.type === "agentMessage") {
    state.messages.push({
      lifecycle,
      phase: item.phase ?? null,
      text: item.text ?? ""
    });
    if (lifecycle === "completed" && Array.isArray(item.questions) && item.questions.length > 0 && (!threadId || threadId === state.threadId)) {
      recordQuestions(state, item.questions, { assumed: false });
    }
    if (item.text) {
      if (!threadId || threadId === state.threadId) {
        state.lastAgentMessage = item.text;
        state.lastAgentMessageId = item.id ?? null;
        state.lastMessageIsPartial = lifecycle === "completed" && item.phase === "partial_answer";
        if (lifecycle === "completed" && item.phase === "partial_answer") {
          const part = state.partialAnswers.find((entry) => entry.id === (item.id ?? null) && entry.id !== null);
          if (part) {
            part.text = item.text;
          } else {
            state.partialAnswers.push({ id: item.id ?? null, text: item.text });
          }
        }
        if (lifecycle === "completed" && item.phase === "final_answer") {
          state.finalAnswerSeen = true;
          scheduleInferredCompletion(state);
        }
      }
      if (lifecycle === "completed") {
        const sourceLabel = labelForThread(state, threadId);
        emitLogEvent(state.onProgress, {
          message: sourceLabel ? `Subagent ${sourceLabel}: ${shorten(item.text, 96)}` : `Assistant message captured: ${shorten(item.text, 96)}`,
          stderrMessage: null,
          phase: item.phase === "final_answer" ? "finalizing" : null,
          logTitle: sourceLabel ? `Subagent ${sourceLabel} message` : "Assistant message",
          logBody: item.text
        });
      }
    }
    return;
  }

  // Plan mode's answer: Codex wraps the plan in a <proposed_plan> block, which arrives as its own item.
  if (item.type === "plan" && lifecycle === "completed" && (!threadId || threadId === state.threadId)) {
    state.proposedPlan = String(item.text ?? "").trim() || null;
    if (state.proposedPlan) {
      emitLogEvent(state.onProgress, {
        message: "Proposed plan captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Proposed plan",
        logBody: state.proposedPlan
      });
    }
    return;
  }

  if (item.type === "exitedReviewMode") {
    state.reviewText = item.review ?? "";
    if (lifecycle === "completed" && item.review) {
      emitLogEvent(state.onProgress, {
        message: "Review output captured.",
        stderrMessage: null,
        phase: "finalizing",
        logTitle: "Review output",
        logBody: item.review
      });
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const nextSections = extractReasoningSections(item.summary);
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, nextSections);
    if (nextSections.length > 0) {
      const sourceLabel = labelForThread(state, threadId);
      emitLogEvent(state.onProgress, {
        message: sourceLabel
          ? `Subagent ${sourceLabel} reasoning: ${shorten(nextSections[0], 96)}`
          : `Reasoning summary captured: ${shorten(nextSections[0], 96)}`,
        stderrMessage: null,
        logTitle: sourceLabel ? `Subagent ${sourceLabel} reasoning summary` : "Reasoning summary",
        logBody: nextSections.map((section) => `- ${section}`).join("\n")
      });
    }
    return;
  }

  if (item.type === "fileChange" && lifecycle === "completed") {
    state.fileChanges.push(item);
    return;
  }

  if (item.type === "commandExecution" && lifecycle === "completed") {
    state.commandExecutions.push(item);
  }
}

/** The run's patch-tool edits as one patch: the last diff of each turn, in the order they began. */
function joinTurnDiffs(turnDiffs) {
  return [...turnDiffs.values()]
    .filter((diff) => diff.trim())
    .map((diff) => (diff.endsWith("\n") ? diff : `${diff}\n`))
    .join("");
}

// Hook runs worth reporting: a hook that blocked what Codex was about to do, stopped it, or failed.
const NOTABLE_HOOK_STATUSES = new Set(["blocked", "stopped", "failed"]);

/**
 * A Codex hook run (`hook/completed`) as `{ event, status, message, source }`: the event in the
 * spelling hook configs use (PreToolUse), and what the hook said, such as why it blocked a command.
 */
function describeHookRun(run) {
  const eventName = String(run?.eventName ?? "hook");
  const message = (Array.isArray(run?.entries) ? run.entries : [])
    .map((entry) => String(entry?.text ?? "").trim())
    .filter(Boolean)
    .join("; ");
  return {
    event: eventName.charAt(0).toUpperCase() + eventName.slice(1),
    status: String(run?.status ?? "failed"),
    message: message ? shorten(message, 240) : null,
    source: typeof run?.sourcePath === "string" && run.sourcePath ? run.sourcePath : null
  };
}

function applyTurnNotification(state, message) {
  switch (message.method) {
    case "hook/completed":
      if (NOTABLE_HOOK_STATUSES.has(message.params.run?.status)) {
        const hookRun = describeHookRun(message.params.run);
        state.hookRuns.push(hookRun);
        emitProgress(state.onProgress, `Codex ${hookRun.event} hook ${hookRun.status}${hookRun.message ? `: ${hookRun.message}` : "."}`);
      }
      break;
    case "thread/started":
      registerThread(state, message.params.thread.id, {
        threadName: message.params.thread.name,
        name: message.params.thread.name,
        agentNickname: message.params.thread.agentNickname,
        agentRole: message.params.thread.agentRole
      });
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, {
        threadName: message.params.threadName ?? null
      });
      break;
    case "turn/started":
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      if (state.goalMode && (message.params.threadId ?? null) === state.threadId) {
        startGoalTurn(state, message.params.turn?.id ?? null);
      } else if (message.params.threadId === state.threadId && state.pendingFollowUps > 0
          && (state.awaitingFollowUp || (state.turnId && state.turnId !== message.params.turn.id))) {
        startFollowUpTurn(state, message.params.turn.id);
      } else if (message.params.threadId === state.threadId) {
        state.turnId ??= message.params.turn?.id ?? null;
      }
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.add(message.params.threadId);
      }
      emitProgress(
        state.onProgress,
        `Turn started (${message.params.turn.id}).`,
        "starting",
        (message.params.threadId ?? null) === state.threadId
          ? {
              threadId: message.params.threadId ?? null,
              turnId: message.params.turn.id ?? null
            }
          : {}
      );
      break;
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId ?? null);
      {
        const update = describeStartedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null, itemProgressFields(message.params.item));
      }
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null);
      if (message.params.item?.type === "contextCompaction") {
        state.compactions += 1;
      }
      {
        const update = describeCompletedItem(state, message.params.item);
        emitProgress(state.onProgress, update?.message, update?.phase ?? null, itemProgressFields(message.params.item));
      }
      break;
    case "thread/tokenUsage/updated":
      recordTokenUsage(state, message.params.threadId ?? null, message.params.tokenUsage);
      break;
    case "turn/diff/updated":
      // Each update carries the turn's whole diff of patch-tool edits so far; keep the latest.
      if (message.params.threadId && message.params.turnId) {
        state.turnDiffs.set(`${message.params.threadId}:${message.params.turnId}`, String(message.params.diff ?? ""));
      }
      break;
    case "model/rerouted":
      if ((message.params.threadId ?? null) === state.threadId) {
        state.modelReroute = {
          fromModel: message.params.fromModel ?? null,
          toModel: message.params.toModel ?? null,
          reason: message.params.reason ?? null
        };
        emitProgress(
          state.onProgress,
          `Codex switched the model from ${message.params.fromModel} to ${message.params.toModel}${message.params.reason ? ` (${message.params.reason})` : ""}.`,
          null,
          { model: message.params.toModel ?? null }
        );
      }
      break;
    case "turn/plan/updated":
      // Only the main thread's plan: subagents plan their own parts.
      if ((message.params.threadId ?? null) === state.threadId) {
        recordPlan(state, message.params);
      }
      break;
    case CODEX_QUESTIONS_NOTIFICATION:
      // Subagents may ask too, but their questions are theirs to settle.
      if ((message.params.threadId ?? null) === state.threadId) {
        recordQuestions(state, message.params.questions, { assumed: true });
      }
      break;
    case "guardianWarning":
      if (message.params?.message) {
        // No review id connects this warning to a decision. It can arrive before or after one.
        emitLogEvent(state.onProgress, {
          message: `Auto-review warning: ${shorten(message.params.message, 96)}`,
          stderrMessage: null,
          logTitle: "Auto-review warning",
          logBody: message.params.message
        });
      }
      break;
    case "item/autoApprovalReview/completed":
      recordAutoReview(state, message.params);
      break;
    case "error": {
      const detail = shorten(readableCodexErrorMessage(message.params.error), 160);
      if (message.params.willRetry) {
        // Codex retries these itself (e.g. a dropped stream); the turn is not failed yet.
        emitProgress(state.onProgress, `Codex is retrying after an error: ${detail}`);
        break;
      }
      state.error = message.params.error;
      emitProgress(state.onProgress, `Codex error: ${detail}`, "failed");
      break;
    }
    case "turn/completed":
      if ((message.params.threadId ?? null) !== state.threadId) {
        state.activeSubagentTurns.delete(message.params.threadId);
        scheduleInferredCompletion(state);
        break;
      }
      if (message.params.turn?.error && !state.error) {
        state.error = message.params.turn.error;
      }
      emitProgress(
        state.onProgress,
        `Turn ${message.params.turn.status === "completed" ? "completed" : message.params.turn.status}.`,
        state.goalMode || state.pendingFollowUps > 0 ? null : "finalizing"
      );
      if (state.goalMode) {
        finishGoalTurn(state, message.params.turn);
        break;
      }
      finishTaskTurn(state, message.params.turn);
      break;
    case SETTINGS_CHANGED_NOTIFICATION:
      if ((message.params.threadId ?? null) === state.threadId) {
        const { threadId: _threadId, scope, ...changed } = message.params;
        const fields = describeChangedSettings(changed);
        if (scope === "thread") {
          // The running turn keeps its own unless Codex also changed it, which it says separately.
          state.nextTurnSettings = { ...state.nextTurnSettings, ...changed };
          emitProgress(state.onProgress, `Settings changed by user for the turns Codex starts next: ${fields.summary}.`);
        } else {
          state.settingsChange = { ...state.settingsChange, ...changed };
          emitProgress(state.onProgress, `Settings changed by user for the running turn: ${fields.summary}.`, null, fields.job);
        }
      }
      break;
    case FOLLOW_UP_PENDING_NOTIFICATION:
      if (!state.goalMode && message.params.threadId === state.threadId) {
        state.pendingFollowUps += 1;
      }
      break;
    case FOLLOW_UP_REJECTED_NOTIFICATION:
    case FOLLOW_UP_DROPPED_NOTIFICATION:
      if (!state.goalMode && (message.params.threadId ?? null) === state.threadId && state.pendingFollowUps > 0) {
        state.pendingFollowUps -= 1;
        if (message.method === FOLLOW_UP_DROPPED_NOTIFICATION && !message.params.rejected) {
          emitProgress(state.onProgress, "A queued follow-up message was removed; Codex will not start a turn for it.");
        }
        if (state.awaitingFollowUp && state.pendingFollowUps === 0) {
          state.awaitingFollowUp = false;
          completeTurn(state, state.lastTurn);
        }
      }
      break;
    case FOLLOW_UP_QUEUED_NOTIFICATION:
      if (!state.goalMode && (message.params.threadId ?? null) === state.threadId) {
        // An older broker only announces accepted submissions.
        if (!message.params.reserved) {
          state.pendingFollowUps += 1;
        }
        emitProgress(state.onProgress, message.params.deliveryUnknown
          ? "Codex did not confirm the queued message. Waiting for a possible follow-up turn."
          : "A follow-up message is queued; Codex starts it when this turn ends.");
      }
      break;
    case "thread/goal/updated":
      if ((message.params.threadId ?? null) === state.threadId) {
        recordGoal(state, message.params.goal);
      }
      break;
    case "thread/goal/cleared":
      if ((message.params.threadId ?? null) === state.threadId && state.goal) {
        recordGoal(state, { ...state.goal, status: "cleared" });
      }
      break;
    default:
      break;
  }
}

async function captureTurn(client, threadId, startRequest, options = {}) {
  const state = createTurnCaptureState(threadId, options);
  state.readLatestTurn = () => readLatestTurn(client, state.threadId);
  const previousHandler = client.notificationHandler;
  let startResponded = false;
  // The completion may fail before anything awaits it (the start request failing first).
  void state.completion.catch(() => {});
  // A Codex that exits (or a shared runtime that stops) mid-turn never sends turn/completed: fail
  // the run then instead of waiting forever, which let the process exit without a word.
  void client.exitPromise?.then(() => {
    if (!state.completed) {
      state.rejectCompletion(client.exitError ?? new Error(client.describeLostConnection?.() ?? "codex app-server connection closed."));
    }
  });

  // Codex says what a subagent is called only as it starts the subagent's thread, or renames
  // it: those two are taken whichever thread they are about, and the rest only when it belongs
  // to this run. What Codex says before the start request has settled goes the same way once
  // it has. Gone through as the run's own alone, that lost the name of a subagent that was
  // named by then, and the run told of that subagent by its thread id.
  const takeNotification = (message) => {
    if (message.method === "thread/started" || message.method === "thread/name/updated" || belongsToTurn(state, message)) {
      applyTurnNotification(state, message);
    } else if (previousHandler) {
      previousHandler(message);
    }
  };

  client.setNotificationHandler((message) => {
    // A turn/start response may omit turn.id. Buffer only until the start
    // request settles, not until a turn ID happens to become available.
    if (!startResponded) {
      state.bufferedNotifications.push(message);
      return;
    }
    takeNotification(message);
  });

  try {
    const response = await startRequest(state);
    options.onResponse?.(response, state);
    state.turnId = response.turn?.id ?? null;
    if (state.turnId) {
      state.threadTurnIds.set(state.threadId, state.turnId);
    }
    for (const message of state.bufferedNotifications) {
      takeNotification(message);
    }
    state.bufferedNotifications.length = 0;
    startResponded = true;

    if (response.turn?.status && response.turn.status !== "inProgress") {
      completeTurn(state, response.turn);
    }

    return await state.completion;
  } finally {
    if (state.completed && client.transport === "broker") {
      // A lookup can confirm the last turn without a completion notification.
      // Close the queue before releasing the capture, while retaining cleanup ownership.
      try {
        client.notify(CAPTURE_ENDED_NOTIFICATION, {});
      } catch {
        // A disconnected broker cannot accept more messages for this run.
      }
    }
    clearCompletionTimer(state);
    if (state.goalIdleTimer) {
      clearTimeout(state.goalIdleTimer);
    }
    if (state.followUpTimer) {
      clearTimeout(state.followUpTimer);
    }
    client.setNotificationHandler(previousHandler ?? null);
  }
}

/**
 * Tells the runtime that the run on this connection came to its end (RUN_SETTLED_NOTIFICATION):
 * the last thing such a run says, and never said by one that was stopped or that failed on its
 * way. Only a run that started a turn has anything to say, and only a runtime of the plugin's
 * is told: Codex itself does not know the notification.
 */
function leaveInGoodOrder(client, result) {
  if (client.transport !== "broker" || !client.turnAccepted || result?.turn === null) {
    return;
  }
  try {
    client.notify(RUN_SETTLED_NOTIFICATION, {});
  } catch {
    // The runtime is gone: nobody is left to tell.
  }
}

/**
 * Runs `fn` with a client of the repository's shared runtime, or of a Codex of its own when the
 * shared one cannot be reached or is taken by another client's turn. `fn` runs again from its
 * start in that case. Once a start request has been sent, only an explicit busy refusal permits
 * fallback. A lost reply can leave a turn running in the shared runtime.
 * With `ownRuntimeWhenBusy`, the Codex of its own is served by a broker of its own, so the run
 * can be reached while it goes (asked, steered, stopped) like one in the shared runtime.
 */
async function withAppServer(cwd, fn, options = {}) {
  let client = null;
  let busy = false;
  try {
    client = await CodexAppServerClient.connect(cwd);
    const result = await fn(client);
    leaveInGoodOrder(client, result);
    await client.close();
    return result;
  } catch (error) {
    const brokerRequested = client?.transport === "broker" || error?.transport === "broker" || Boolean(process.env[BROKER_ENDPOINT_ENV]);
    busy = client?.transport === "broker" && isBrokerBusyError(error);
    const shouldRetryDirect =
      !client?.turnAccepted && !error?.turnAccepted &&
      (busy || (!client?.turnStartSent && brokerRequested &&
        (error?.code === "ENOENT" || error?.code === "ECONNREFUSED" || error?.code === "ETIMEDOUT")));

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) {
      throw error;
    }
  }

  const owned = busy && options.ownRuntimeWhenBusy ? await startOwnedBroker(cwd).catch(() => null) : null;
  if (owned) {
    let ownedClient = null;
    try {
      ownedClient = await CodexAppServerClient.connect(cwd, { brokerEndpoint: owned.endpoint }).catch(() => null);
      if (ownedClient) {
        ownedClient.ownedRuntime = true;
        const result = await fn(ownedClient);
        leaveInGoodOrder(ownedClient, result);
        return result;
      }
    } finally {
      await ownedClient?.close().catch(() => {});
      await owned.stop().catch(() => {});
    }
  }

  const directClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  try {
    return await fn(directClient);
  } finally {
    await directClient.close();
  }
}

async function withDirectAppServer(cwd, fn) {
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function resolveCodexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

function sourceContentSha256(sourcePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(sourcePath)).digest("hex");
}

/**
 * A path in the form two programs can be compared by. Codex canonicalizes with Rust, which on
 * Windows answers in the verbatim form (`\\?\C:\...`, `\\?\UNC\server\share\...`) where Node's
 * realpath answers `C:\...`; and Windows paths differ by case without being different files.
 */
export function comparableSourcePath(value, platform = process.platform) {
  let text = String(value ?? "");
  if (platform !== "win32") {
    return path.posix.normalize(text);
  }
  if (/^\\\\\?\\UNC\\/i.test(text)) {
    text = `\\\\${text.slice(8)}`;
  } else if (text.startsWith("\\\\?\\")) {
    text = text.slice(4);
  }
  return path.win32.normalize(text).toLowerCase();
}

/**
 * What Codex's record of earlier imports says about the source: the thread it was imported to.
 * `sourceChanged` tells that the file is no longer the one that import read. Null when Codex
 * has no import of it; `ambiguous` lists the threads when it has several and none is this file's.
 */
function findEarlierImport(sourcePath) {
  const ledgerPath = path.join(resolveCodexHome(), "external_agent_session_imports.json");
  if (!fs.existsSync(ledgerPath)) {
    return null;
  }
  const ledger = readJsonFile(ledgerPath);
  // The native call expands Windows 8.3 names the same way as the importer's canonical path.
  const canonicalSource = fs.realpathSync.native(sourcePath);
  const wanted = comparableSourcePath(canonicalSource);
  const records = (Array.isArray(ledger?.records) ? ledger.records : []).filter((record) => {
    if (typeof record?.imported_thread_id !== "string" || typeof record.source_path !== "string") {
      return false;
    }
    const recorded = comparableSourcePath(record.source_path);
    if (recorded === wanted) {
      return true;
    }
    // Older records can use a short path or another name for the same parent directory.
    if (path.basename(recorded) !== path.basename(wanted)) {
      return false;
    }
    try {
      return comparableSourcePath(fs.realpathSync.native(record.source_path)) === wanted;
    } catch {
      return false;
    }
  });
  if (records.length === 0) {
    return null;
  }
  const contentSha256 = sourceContentSha256(canonicalSource);
  const sameContent = records.filter((record) => record.content_sha256 === contentSha256).at(-1);
  if (sameContent) {
    return { threadId: sameContent.imported_thread_id, sourceChanged: false };
  }
  const threadIds = [...new Set(records.map((record) => record.imported_thread_id))];
  if (threadIds.length > 1) {
    return { ambiguous: threadIds };
  }
  return { threadId: threadIds[0], sourceChanged: true };
}

function externalAgentSessionMigration(sourcePath, cwd) {
  return {
    migrationItems: [
      {
        itemType: "SESSIONS",
        description: `Transfer Claude session ${path.basename(sourcePath)}`,
        cwd: null,
        details: {
          plugins: [],
          sessions: [{ path: sourcePath, cwd, title: null }],
          mcpServers: [],
          hooks: [],
          subagents: [],
          commands: []
        }
      }
    ]
  };
}

/** The session entries of an import's results, whichever of Codex's two shapes they came in. */
function sessionImportResults(completed) {
  const groups = Array.isArray(completed?.itemTypeResults) ? completed.itemTypeResults : [completed ?? {}];
  const ofSessions = (entries) => (Array.isArray(entries) ? entries : []).filter((entry) => !entry?.itemType || entry.itemType === "SESSIONS");
  return {
    successes: groups.flatMap((group) => ofSessions(group?.successes)),
    failures: groups.flatMap((group) => ofSessions(group?.failures))
  };
}

/**
 * Asks Codex to import and waits for the result of this request: the completion that carries the
 * request's `importId`. A completion that never arrives is looked up in Codex's import history
 * before giving up. Returns `{ importId, successes, failures }` for the session entries.
 */
async function requestExternalAgentSessionImport(client, params, timeoutMs = EXTERNAL_AGENT_IMPORT_TIMEOUT_MS) {
  const previousHandler = client.notificationHandler;
  /** @type {any[]} */
  const completions = [];
  let importId = null;
  let responded = false;
  let resolveCompleted;
  const completed = new Promise((resolve) => {
    resolveCompleted = resolve;
  });
  // A completion can arrive before the answer that names the import, so they are kept until then.
  const settle = () => {
    if (!responded) {
      return;
    }
    const match = completions.find((entry) => importId === null || entry?.importId == null || entry.importId === importId);
    if (match) {
      resolveCompleted(match);
    }
  };

  client.setNotificationHandler((message) => {
    if (message.method === EXTERNAL_AGENT_IMPORT_COMPLETED) {
      completions.push(message.params ?? {});
      settle();
      return;
    }
    previousHandler?.(message);
  });

  let timeout = null;
  try {
    const response = await client.request("externalAgentConfig/import", params);
    importId = typeof response?.importId === "string" ? response.importId : null;
    responded = true;
    settle();
    const result = await Promise.race([
      completed,
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve(null), timeoutMs);
      })
    ]);
    if (result) {
      return { importId, ...sessionImportResults(result) };
    }
    // The notification was lost or is late; Codex keeps what each import did.
    const history = importId
      ? await client.request("externalAgentConfig/import/readHistories", undefined).then(
          (answer) => (Array.isArray(answer?.data) ? answer.data : []).find((entry) => entry?.importId === importId) ?? null,
          () => null
        )
      : null;
    if (!history) {
      throw new Error("Timed out waiting for Codex to finish importing the Claude session.");
    }
    return { importId, ...sessionImportResults(history) };
  } finally {
    clearTimeout(timeout);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function startThread(client, cwd, options = {}) {
  const response = await client.request("thread/start", buildThreadParams(cwd, options));
  const threadId = response.thread.id;
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId, name: options.threadName });
    } catch (err) {
      // Only suppress "unknown variant/method" errors from older CLI versions
      // that don't support thread/name/set. Rethrow auth, network, or server errors.
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

async function resumeThread(client, threadId, cwd, options = {}) {
  return client.request("thread/resume", buildResumeParams(threadId, cwd, options));
}

/**
 * Copies a thread's history into a new thread that continues on its own; the source thread stays
 * as it was. Forking a thread whose turn is still running copies that turn as interrupted.
 */
async function forkThread(client, threadId, cwd, options = {}) {
  const response = await client.request("thread/fork", {
    ...buildResumeParams(threadId, cwd, options),
    ephemeral: false
  });
  if (options.threadName) {
    try {
      await client.request("thread/name/set", { threadId: response.thread.id, name: options.threadName });
    } catch (err) {
      const msg = String(err?.message ?? err ?? "");
      if (!msg.includes("unknown variant") && !msg.includes("unknown method")) {
        throw err;
      }
    }
  }
  return response;
}

async function readConfiguredReviewModel(client, cwd) {
  try {
    const response = await client.request("config/read", { includeLayers: false, cwd });
    const model = response?.config?.review_model;
    return typeof model === "string" && model.trim() ? model.trim() : null;
  } catch {
    return null;
  }
}

function normalizeModelEntry(entry) {
  const name = typeof entry?.model === "string" && entry.model ? entry.model : entry?.id;
  if (typeof name !== "string" || !name) {
    return null;
  }
  const efforts = Array.isArray(entry.supportedReasoningEfforts)
    ? entry.supportedReasoningEfforts
        .map((option) => (typeof option === "string" ? option : option?.reasoningEffort))
        .filter((effort) => typeof effort === "string" && effort)
    : [];
  const upgrade =
    (typeof entry.upgradeInfo?.model === "string" && entry.upgradeInfo.model) ||
    (typeof entry.upgrade === "string" && entry.upgrade) ||
    null;
  const retirementAt = Number.isFinite(entry.upgradeInfo?.retirementAt) ? entry.upgradeInfo.retirementAt : null;
  return {
    model: name,
    id: typeof entry.id === "string" && entry.id ? entry.id : name,
    displayName: typeof entry.displayName === "string" && entry.displayName ? entry.displayName : name,
    hidden: Boolean(entry.hidden),
    isDefault: Boolean(entry.isDefault),
    efforts,
    defaultEffort: typeof entry.defaultReasoningEffort === "string" ? entry.defaultReasoningEffort : null,
    upgrade: upgrade && upgrade !== name ? upgrade : null,
    retirementAt,
    serviceTiers: Array.isArray(entry.serviceTiers)
      ? entry.serviceTiers
          .filter((tier) => typeof tier?.id === "string" && tier.id)
          .map((tier) => ({ id: tier.id, name: typeof tier.name === "string" && tier.name ? tier.name : tier.id }))
      : []
  };
}

const MODEL_LIST_MAX_PAGES = 20;

/**
 * The models Codex offers this account, from `model/list`, hidden ones included so a model the
 * picker hides still counts as valid. `{ available: false }` when the server cannot list them
 * (older Codex, or a provider without a catalog): callers then skip their checks.
 */
async function readModelCatalogFromClient(client) {
  try {
    const models = [];
    let cursor = null;
    for (let page = 0; page < MODEL_LIST_MAX_PAGES; page += 1) {
      const response = await client.request("model/list", { includeHidden: true, limit: 100, cursor });
      models.push(...(Array.isArray(response?.data) ? response.data : []));
      cursor = typeof response?.nextCursor === "string" && response.nextCursor ? response.nextCursor : null;
      if (!cursor) {
        break;
      }
    }
    const normalized = models.map(normalizeModelEntry).filter(Boolean);
    if (normalized.length === 0) {
      return { available: false, detail: "Codex did not list any models.", models: [] };
    }
    // Pages were left unread: a model missing from this list may be on one of them.
    return { available: true, detail: null, models: normalized, ...(cursor ? { incomplete: true } : {}) };
  } catch (error) {
    return { available: false, detail: readableCodexErrorMessage(error), models: [] };
  }
}

/** The entry for a model name, or null. */
export function findCatalogModel(catalog, name) {
  if (!catalog?.available || !name) {
    return null;
  }
  return catalog.models.find((entry) => entry.model === name || entry.id === name) ?? null;
}

function formatRetirement(entry) {
  if (!entry.retirementAt) {
    return "";
  }
  const date = new Date(entry.retirementAt * 1000);
  return Number.isNaN(date.getTime()) ? "" : ` on ${date.toISOString().slice(0, 10)}`;
}

/** A warning when Codex is replacing a model, or null. */
export function describeModelUpgrade(entry) {
  if (!entry?.upgrade) {
    return null;
  }
  return `Codex is retiring ${entry.model}${formatRetirement(entry)} and recommends ${entry.upgrade} instead.`;
}

function listVisibleModels(catalog) {
  return catalog.models
    .filter((entry) => !entry.hidden)
    .map((entry) => (entry.isDefault ? `${entry.model} (default)` : entry.model));
}

/**
 * Checks a requested model and reasoning effort against Codex's catalog before a run starts, so a
 * typo or an effort the model does not take fails at once with the valid choices instead of after
 * a thread has started. `fallbackModel` is the model the run will use when none was requested.
 * Returns `{ warnings }`, or throws. Without a catalog it checks nothing.
 */
/**
 * The service tier for `--speed`: "standard" is Codex's default tier, any other name has to be a
 * tier the model offers ("fast" is the "Fast" tier, id "priority"). Without a catalog entry to
 * check against, "fast" maps to "priority" and other names pass through.
 */
function resolveSpeed(target, speed) {
  if (!speed) {
    return null;
  }
  if (speed === "standard") {
    return { id: "default", label: "standard" };
  }
  if (!target) {
    return { id: speed === "fast" ? "priority" : speed, label: speed };
  }
  const tier = (target.serviceTiers ?? []).find((entry) => entry.name.toLowerCase() === speed || entry.id.toLowerCase() === speed);
  if (!tier) {
    const offered = ["standard", ...(target.serviceTiers ?? []).map((entry) => entry.name.toLowerCase())];
    throw new Error(`${target.model} has no "${speed}" speed. It offers: ${offered.join(", ")}.`);
  }
  return { id: tier.id, label: tier.name.toLowerCase() };
}

/**
 * The speed a service tier id stands for when no catalog entry names it: Codex's default tier is
 * "standard" and "priority" is the Fast tier.
 */
function speedForServiceTier(tierId) {
  if (!tierId || tierId === "default") {
    return "standard";
  }
  return tierId === "priority" ? "fast" : tierId;
}

/** The run's model, effort and speed with a settings change made while it ran laid over them. */
function applySettingsChange(runtime, change) {
  if (!change) {
    return runtime;
  }
  return { ...runtime, ...describeChangedSettings(change).job };
}

/** "model gpt-6.2-astra, effort high, fast speed" and the job fields for a settings change. */
function describeChangedSettings(changed) {
  const job = {};
  const parts = [];
  if (typeof changed.model === "string" && changed.model) {
    job.model = changed.model;
    parts.push(`model ${changed.model}`);
  }
  if (typeof changed.effort === "string" && changed.effort) {
    job.effort = changed.effort;
    parts.push(`effort ${changed.effort}`);
  }
  if (changed.serviceTier !== undefined) {
    job.speed = speedForServiceTier(changed.serviceTier);
    parts.push(`${job.speed} speed`);
  }
  return { summary: parts.join(", ") || "none", job };
}

/** "fast" for a tier id the model lists, the id itself otherwise, null for Codex's default tier. */
function labelServiceTier(target, tierId) {
  if (!tierId || tierId === "default") {
    return null;
  }
  const tier = (target?.serviceTiers ?? []).find((entry) => entry.id === tierId);
  return tier ? tier.name.toLowerCase() : tierId;
}

export function checkModelRequest(catalog, { model = null, effort = null, fallbackModel = null, speed = null } = {}) {
  if (!catalog?.available) {
    return { warnings: [], serviceTier: resolveSpeed(null, speed), target: null };
  }
  const warnings = [];
  if (model) {
    const entry = findCatalogModel(catalog, model);
    // A list that was cut short cannot say a model is not offered; Codex checks the name itself.
    if (!entry && !catalog.incomplete) {
      const nearMatch = catalog.models.find((candidate) => candidate.model.toLowerCase() === model.toLowerCase());
      const hint = nearMatch ? ` Did you mean ${nearMatch.model}?` : "";
      throw new Error(
        `Codex does not offer the model "${model}" to this account.${hint} Models you can use: ${listVisibleModels(catalog).join(", ")}. Run /codex:setup to see the reasoning efforts each one takes.`
      );
    }
  }
  const requested = model || fallbackModel;
  const target = requested ? findCatalogModel(catalog, requested) : catalog.models.find((entry) => entry.isDefault) ?? null;
  if (effort && target && target.efforts.length > 0 && !target.efforts.includes(effort)) {
    throw new Error(
      `${target.model} does not take the "${effort}" reasoning effort. It takes: ${target.efforts.join(", ")}.`
    );
  }
  const upgrade = describeModelUpgrade(target);
  if (upgrade) {
    warnings.push(upgrade);
  }
  return { warnings, serviceTier: resolveSpeed(target, speed), target };
}

async function readConfiguredModels(client, cwd) {
  try {
    const response = await client.request("config/read", { includeLayers: false, cwd });
    const pick = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
    return {
      model: pick(response?.config?.model),
      reviewModel: pick(response?.config?.review_model),
      provider: pick(response?.config?.model_provider),
      planTool: typeof response?.config?.tools?.update_plan?.enabled === "boolean" ? response.config.tools.update_plan.enabled : null
    };
  } catch {
    return { model: null, reviewModel: null, provider: null, planTool: null };
  }
}

/**
 * The catalog the plugin checks models against, with the configured models. `model/list` lists
 * Codex's OpenAI catalog even when the config selects another provider (a local server, a
 * gateway, Bedrock), whose model names it knows nothing about, so the catalog only counts when
 * the active provider is OpenAI's.
 */
async function readModelCatalogForConfig(client, cwd) {
  const configured = await readConfiguredModels(client, cwd);
  if (configured.provider && configured.provider !== "openai") {
    return {
      available: false,
      skipped: true,
      detail: `the ${configured.provider} provider manages its own models`,
      models: [],
      configured
    };
  }
  return { ...(await readModelCatalogFromClient(client)), configured };
}

/** Reads the catalog and the configured models, then checks the request (see checkModelRequest). */
async function checkModelRequestWithClient(client, cwd, request) {
  return checkModelRequestInCatalog(await readModelCatalogForConfig(client, cwd), request);
}

/** Checks a request against a catalog read with `readModelCatalogForConfig`. */
function checkModelRequestInCatalog(catalog, request) {
  const configured = catalog.configured;
  if (!catalog.available) {
    return { warnings: [], serviceTier: resolveSpeed(null, request.speed ?? null), target: null, configured };
  }
  const fallbackModel = request.fallbackModel ?? (request.review ? configured.reviewModel ?? configured.model : configured.model);
  return {
    ...checkModelRequest(catalog, { model: request.model ?? null, effort: request.effort ?? null, fallbackModel, speed: request.speed ?? null }),
    configured
  };
}

function collectRunWarnings(...lists) {
  const warnings = [];
  for (const warning of lists.flat()) {
    if (typeof warning === "string" && warning && !warnings.includes(warning)) {
      warnings.push(warning);
    }
  }
  return warnings;
}

function buildResultStatus(turnState) {
  return turnState.finalTurn?.status === "completed" ? 0 : 1;
}

const BUILTIN_PROVIDER_LABELS = new Map([
  ["openai", "OpenAI"],
  ["ollama", "Ollama"],
  ["lmstudio", "LM Studio"]
]);

function normalizeProviderId(value) {
  const providerId = typeof value === "string" ? value.trim() : "";
  return providerId || null;
}

function formatProviderLabel(providerId, providerConfig = null) {
  const configuredName = typeof providerConfig?.name === "string" ? providerConfig.name.trim() : "";
  if (configuredName) {
    return configuredName;
  }
  if (!providerId) {
    return "The active provider";
  }
  return BUILTIN_PROVIDER_LABELS.get(providerId) ?? providerId;
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    requiresOpenaiAuth: null,
    provider: null,
    ...fields
  };
}

function resolveProviderConfig(configResponse) {
  const config = configResponse?.config;
  if (!config || typeof config !== "object") {
    return {
      providerId: null,
      providerConfig: null
    };
  }

  const providerId = normalizeProviderId(config.model_provider);
  const providers =
    config.model_providers && typeof config.model_providers === "object" && !Array.isArray(config.model_providers)
      ? config.model_providers
      : null;
  const providerConfig =
    providerId && providers?.[providerId] && typeof providers[providerId] === "object" ? providers[providerId] : null;

  return {
    providerId,
    providerConfig
  };
}

function buildAppServerAuthStatus(accountResponse, configResponse) {
  const account = accountResponse?.account ?? null;
  const requiresOpenaiAuth =
    typeof accountResponse?.requiresOpenaiAuth === "boolean" ? accountResponse.requiresOpenaiAuth : null;
  const { providerId, providerConfig } = resolveProviderConfig(configResponse);
  const providerLabel = formatProviderLabel(providerId, providerConfig);

  if (account?.type === "chatgpt") {
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    return buildAuthStatus({
      loggedIn: true,
      detail: email ? `ChatGPT login active for ${email}` : "ChatGPT login active",
      source: "app-server",
      authMethod: "chatgpt",
      verified: true,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (account?.type === "apiKey") {
    return buildAuthStatus({
      loggedIn: true,
      detail: "API key configured (unverified)",
      source: "app-server",
      authMethod: "apiKey",
      verified: false,
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  if (requiresOpenaiAuth === false) {
    return buildAuthStatus({
      loggedIn: true,
      detail: `${providerLabel} is configured and does not require OpenAI authentication`,
      source: "app-server",
      requiresOpenaiAuth,
      provider: providerId
    });
  }

  return buildAuthStatus({
    loggedIn: false,
    detail: `${providerLabel} requires OpenAI authentication`,
    source: "app-server",
    requiresOpenaiAuth,
    provider: providerId
  });
}

function normalizeRateLimitWindow(window) {
  if (!window || typeof window !== "object") {
    return null;
  }
  const usedPercent = Number(window.usedPercent);
  if (!Number.isFinite(usedPercent)) {
    return null;
  }
  // Codex leaves out what it does not know, and a missing number must not read as zero: a
  // reset time of null used to be shown as "resets now".
  const numberOrNull = (value) => (value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value));
  return {
    usedPercent,
    windowMinutes: numberOrNull(window.windowDurationMins),
    resetsAt: numberOrNull(window.resetsAt)
  };
}

function normalizeRateLimitSnapshot(snapshot, fallbackId = null) {
  if (!snapshot || typeof snapshot !== "object") {
    return null;
  }
  const credits = snapshot.credits && typeof snapshot.credits === "object" ? snapshot.credits : null;
  return {
    id: snapshot.limitId ?? fallbackId,
    name: snapshot.limitName ?? null,
    primary: normalizeRateLimitWindow(snapshot.primary),
    secondary: normalizeRateLimitWindow(snapshot.secondary),
    credits: credits
      ? { hasCredits: Boolean(credits.hasCredits), unlimited: Boolean(credits.unlimited), balance: credits.balance ?? null }
      : null,
    reached: snapshot.rateLimitReachedType ?? null
  };
}

/**
 * The account's Codex usage limits from `account/rateLimits/read`, as
 * `{ available: true, limits: [...] }`, or `{ available: false, detail }` when the server or account
 * cannot report them (older Codex, API-key auth, other providers).
 */
async function readRateLimitsFromClient(client) {
  try {
    const response = await client.request("account/rateLimits/read", { excludeResetCreditDetails: true });
    const byId =
      response?.rateLimitsByLimitId && typeof response.rateLimitsByLimitId === "object"
        ? Object.entries(response.rateLimitsByLimitId)
            .map(([limitId, snapshot]) => normalizeRateLimitSnapshot(snapshot, limitId))
            .filter(Boolean)
        : [];
    const limits = byId.length > 0 ? byId : [normalizeRateLimitSnapshot(response?.rateLimits)].filter(Boolean);
    const withWindows = limits.filter((limit) => limit.primary || limit.secondary || limit.credits);
    const ordinaryUsageAllowed = typeof response?.ordinaryUsageAllowed === "boolean" ? response.ordinaryUsageAllowed : null;
    // "Usage is not available right now" stands on its own: Codex can say it without any window.
    if (withWindows.length === 0 && ordinaryUsageAllowed !== false) {
      return { available: false, detail: "Codex did not report usage limits for this account." };
    }
    return { available: true, ordinaryUsageAllowed, limits: withWindows };
  } catch (error) {
    return { available: false, detail: readableCodexErrorMessage(error) };
  }
}

/** Every page of a paginated list request, up to ten. */
async function listAllPages(client, method, params, request = (name, body) => client.request(name, body)) {
  const items = [];
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
    const response = await request(method, { ...params, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(response?.data)) {
      throw new Error(`Codex returned an invalid list for ${method}.`);
    }
    items.push(...response.data);
    cursor = response?.nextCursor ?? null;
    if (!cursor) {
      break;
    }
  }
  if (cursor) {
    throw Object.assign(new Error(`Codex returned an incomplete list for ${method} after 10 pages.`), { code: "INCOMPLETE_LIST" });
  }
  return items;
}

function listPermissionProfiles(client, cwd) {
  return listAllPages(client, "permissionProfile/list", { cwd });
}

/**
 * The permission profiles `--permissions` can name in this folder, as
 * `{ available: true, profiles: [{ id, description, allowed }] }`, or `{ available: false, detail }`.
 */
async function readPermissionProfilesFromClient(client, cwd) {
  try {
    const profiles = await listPermissionProfiles(client, cwd);
    return {
      available: true,
      profiles: profiles.map((profile) => ({
        id: profile.id,
        description: profile.description ?? null,
        allowed: profile.allowed !== false
      }))
    };
  } catch (error) {
    return { available: false, detail: readableCodexErrorMessage(error), profiles: [] };
  }
}

const MCP_STATUS_TIMEOUT_MS = 20000;

/** One line of an MCP startup error, without the transport's type names. */
function shortenMcpError(text) {
  const cleaned = String(text ?? "")
    .replace(/\s*Transport \[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

/** A server the folder's config adds that Codex has not started: it lists only the servers of the user's own config until a thread runs in the folder. */
function describeProjectMcpServer(name, entry) {
  return { name, plugin: null, tools: 0, state: entry?.enabled === false ? "disabled" : "project", error: null };
}

function describeMcpServer(server, disabled) {
  const base = { name: server.name, plugin: server.pluginId ?? null, tools: Object.keys(server.tools ?? {}).length };
  if (disabled.has(server.name) || server.runtimeStatus === "disabled") {
    return { ...base, state: "disabled", error: null };
  }
  if (server.authStatus === "notLoggedIn" || server.runtimeStatus === "authenticationRequired") {
    return { ...base, state: "needsLogin", error: server.toolsError ? shortenMcpError(server.toolsError) : null };
  }
  if (server.toolsError || server.runtimeStatus === "failed") {
    return { ...base, state: "failed", error: shortenMcpError(server.toolsError ?? "failed to start") };
  }
  return { ...base, state: "ready", error: null };
}

/**
 * The MCP servers Codex is configured with (its own `[mcp_servers]` and its plugins'), started the
 * way a run starts them, as `{ available: true, servers: [{ name, plugin, state, tools, error }] }`
 * where state is ready, failed, needsLogin or disabled; `{ available: false, detail }` when Codex
 * cannot list them or takes too long.
 */
async function readMcpServersFromClient(client, cwd) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Codex did not report its MCP servers within ${MCP_STATUS_TIMEOUT_MS / 1000} seconds.`)), MCP_STATUS_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const servers = await Promise.race([listAllPages(client, "mcpServerStatus/list", { detail: "toolsAndAuthOnly" }), timeout]);
    const disabled = new Set();
    const projectServers = new Map();
    try {
      const configResponse = await client.request("config/read", { includeLayers: false, cwd });
      const listed = new Set(servers.map((server) => server.name));
      const entries = Object.entries(configResponse?.config?.mcp_servers ?? {});
      // The threadless status list describes the user configuration. A project may reuse a
      // server name for a different command, credentials or enabled flag.
      const userConfig = entries.some(([name]) => listed.has(name))
        ? await client.request("config/read", { includeLayers: false }).catch(() => null)
        : null;
      for (const [name, entry] of entries) {
        if (entry && entry.enabled === false) {
          disabled.add(name);
        }
        if (!listed.has(name) || !isDeepStrictEqual(entry, userConfig?.config?.mcp_servers?.[name])) {
          projectServers.set(name, describeProjectMcpServer(name, entry));
        }
      }
    } catch {
      // Without the config, a disabled server shows as ready with no tools.
    }
    return {
      available: true,
      servers: [
        ...servers.filter((server) => !projectServers.has(server.name)).map((server) => describeMcpServer(server, disabled)),
        ...projectServers.values()
      ].sort((a, b) => a.name.localeCompare(b.name))
    };
  } catch (error) {
    return { available: false, detail: readableCodexErrorMessage(error), servers: [] };
  } finally {
    clearTimeout(timer);
  }
}

const METHOD_NOT_FOUND_RPC_CODE = -32601;

function describeHook(hook) {
  const handler =
    hook.handlerType === "command"
      ? { type: "command", command: hook.command ?? "" }
      : hook.handlerType === "mcpTool"
        ? { type: "mcpTool", server: hook.server ?? null, tool: hook.tool ?? null }
        : { type: hook.handlerType ?? "unknown" };
  return {
    event: hook.eventName,
    matcher: hook.matcher ?? null,
    handler,
    source: hook.source ?? null,
    sourcePath: hook.sourcePath ?? null,
    plugin: hook.pluginId ?? null,
    enabled: hook.enabled !== false,
    trust: hook.trustStatus ?? null
  };
}

/**
 * The hooks Codex loads for this folder (`hooks/list`), as
 * `{ available: true, hooks: [{ event, matcher, handler, source, sourcePath, plugin, enabled, trust }], warnings }`.
 * Codex skips a hook it has not been told to trust (trust "untrusted", or "modified" after a
 * change), and rescue runs have nobody to ask. Null when this Codex cannot list hooks.
 */
async function readHooksFromClient(client, cwd) {
  try {
    const response = await client.request("hooks/list", { cwds: [cwd] });
    const hooks = [];
    const warnings = [];
    for (const entry of response?.data ?? []) {
      hooks.push(...(entry.hooks ?? []).map(describeHook));
      warnings.push(...(entry.warnings ?? []), ...(entry.errors ?? []).map((error) => `${error.path}: ${error.message}`));
    }
    return { available: true, hooks, warnings };
  } catch (error) {
    if (error?.rpcCode === METHOD_NOT_FOUND_RPC_CODE) {
      return null;
    }
    return { available: false, detail: readableCodexErrorMessage(error), hooks: [], warnings: [] };
  }
}

// Codex features that change what the plugin's commands do.
const PLUGIN_FEATURES = ["goals", "hooks", "step_model_switching"];

function describeFeature(feature) {
  return {
    name: feature.name,
    stage: feature.stage,
    enabled: Boolean(feature.enabled),
    defaultEnabled: Boolean(feature.defaultEnabled),
    // The folder's Codex config sets it differently from the user's own.
    ...(feature.setByFolder ? { setByFolder: true } : {})
  };
}

/**
 * Codex's feature flags (`experimentalFeature/list`): the ones the plugin's commands depend on, and
 * the others the config turns on or off against Codex's default. Without a thread Codex lists them
 * as the user's own config sets them, so what the folder's config (`config/read` for `cwd`) says
 * about a feature goes over it: that is what a run in the folder gets. Null when this Codex cannot
 * list them.
 */
async function readFeaturesFromClient(client, cwd) {
  try {
    const listed = await listAllPages(client, "experimentalFeature/list", {});
    const inFolder = await client.request("config/read", { includeLayers: false, cwd }).then(
      (response) => (response?.config?.features && typeof response.config.features === "object" ? response.config.features : {}),
      () => ({})
    );
    const features = listed.map((feature) =>
      typeof inFolder[feature.name] === "boolean" && inFolder[feature.name] !== Boolean(feature.enabled)
        ? { ...feature, enabled: inFolder[feature.name], setByFolder: true }
        : feature
    );
    const byName = new Map(features.map((feature) => [feature.name, feature]));
    return {
      available: true,
      plugin: PLUGIN_FEATURES.filter((name) => byName.has(name)).map((name) => describeFeature(byName.get(name))),
      changed: features
        .filter((feature) => !PLUGIN_FEATURES.includes(feature.name) && feature.stage !== "removed" && Boolean(feature.enabled) !== Boolean(feature.defaultEnabled))
        .map(describeFeature)
    };
  } catch (error) {
    if (error?.rpcCode === METHOD_NOT_FOUND_RPC_CODE) {
      return null;
    }
    return { available: false, detail: readableCodexErrorMessage(error), plugin: [], changed: [] };
  }
}

async function getCodexAuthStatusFromClient(client, cwd) {
  try {
    const accountResponse = await client.request("account/read", { refreshToken: false });
    const configResponse = await client.request("config/read", {
      includeLayers: false,
      cwd
    });

    return buildAppServerAuthStatus(accountResponse, configResponse);
  } catch (error) {
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  }
}

// One answer for the life of a command: commands checked twice or more per run (the command, then
// the run it starts), and each check starts Codex twice, which on Windows, through its .cmd shim
// and a shell, costs a good part of a second every time. Not one per folder: a command asks from
// the folder it ran in and from the repository's root, which on Windows can also be spelled with
// short (8.3) names, and the PATH that finds Codex is the same for all of them.
let codexAvailability = null;

export function getCodexAvailability(cwd) {
  codexAvailability ??= checkCodexAvailability(cwd);
  return codexAvailability;
}

function checkCodexAvailability(cwd) {
  const versionStatus = binaryAvailable("codex", ["--version"], { cwd });
  if (!versionStatus.available) {
    return versionStatus;
  }

  const appServerStatus = binaryAvailable("codex", ["app-server", "--help"], { cwd });
  if (!appServerStatus.available) {
    return {
      available: false,
      detail: `${versionStatus.detail}; advanced runtime unavailable: ${appServerStatus.detail}`
    };
  }

  return {
    available: true,
    detail: `${versionStatus.detail}; advanced runtime available`
  };
}

/**
 * Whether a command can reach Codex: through the repository's shared runtime when one is up,
 * which is Codex running already, so nothing has to be started to find out; else by checking the
 * installed CLI. Commands that always start Codex on their own (setup, transfer, archiving
 * threads) use getCodexAvailability instead.
 */
export function getRunAvailability(cwd) {
  const session = loadBrokerSession(cwd);
  const endpoint = process.env[BROKER_ENDPOINT_ENV] ?? session?.endpoint ?? null;
  // The record outlives a runtime that crashed or a machine that restarted: then it says nothing
  // about whether Codex is still installed, and the run starts Codex itself.
  if (endpoint && session?.endpoint === endpoint && isProcessAlive(session.pid)) {
    return { available: true, detail: "shared Codex runtime" };
  }
  return getCodexAvailability(cwd);
}

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const endpoint = env?.[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null;
  if (endpoint) {
    return {
      mode: "shared",
      label: "shared session",
      detail: "This Claude session is configured to reuse one shared Codex runtime.",
      endpoint
    };
  }

  return {
    mode: "direct",
    label: "direct startup",
    detail: "No shared Codex runtime is active yet. The first review or task command will start one on demand.",
    endpoint: null
  };
}

/**
 * Whether Codex's Windows sandbox is set up (`windowsSandbox/readiness`): `{ status, detail }`,
 * status "ready", "notConfigured" or "updateRequired", or null with the reason Codex gave none.
 */
async function readWindowsSandboxFromClient(client) {
  try {
    const response = await client.request("windowsSandbox/readiness", undefined);
    return { status: typeof response?.status === "string" ? response.status : null, detail: null };
  } catch (error) {
    return { status: null, detail: readableCodexErrorMessage(error) };
  }
}

// Within the 10 minutes Claude Code lets the setup command run (setup.md asks for them).
const WINDOWS_SANDBOX_SETUP_TIMEOUT_MS = 9 * 60 * 1000;

/**
 * Has Codex set up its Windows sandbox (`windowsSandbox/setupStart`): "elevated" creates the
 * sandbox's own users and rules and makes Windows ask for administrator approval, "unelevated"
 * uses a restricted token of the current user. It runs in an app server of its own, which reports
 * the outcome with `windowsSandbox/setupCompleted`. Returns `{ success, error, status }`, status
 * being the readiness Codex reports afterwards.
 */
export async function setUpWindowsSandbox(cwd, { mode, timeoutMs = WINDOWS_SANDBOX_SETUP_TIMEOUT_MS }) {
  const client = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let timer = null;
  try {
    const completed = new Promise((resolve) => {
      client.setNotificationHandler((message) => {
        if (message.method === "windowsSandbox/setupCompleted" && (message.params?.mode ?? mode) === mode) {
          resolve(message.params);
        }
      });
      timer = setTimeout(
        () => resolve({ success: false, error: `Codex did not finish the setup within ${Math.round(timeoutMs / 60000)} minutes.` }),
        timeoutMs
      );
    });
    const started = await client.request("windowsSandbox/setupStart", { mode, cwd });
    if (!started?.started) {
      return { success: false, error: "Codex did not start the setup.", status: (await readWindowsSandboxFromClient(client)).status };
    }
    const outcome = await completed;
    const readiness = await readWindowsSandboxFromClient(client);
    return { success: Boolean(outcome?.success), error: outcome?.error ?? null, status: readiness.status };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

export async function getCodexAuthStatus(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null,
      requiresOpenaiAuth: null,
      provider: null
    };
  }

  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, {
      env: options.env,
      reuseExistingBroker: true
    });
    const status = await getCodexAuthStatusFromClient(client, cwd);
    // These need no sign-in, so setup shows them while Codex still asks you to log in.
    const diagnostics = {
      ...(options.includeMcpServers ? { mcpServers: await readMcpServersFromClient(client, cwd) } : {}),
      ...(options.includePermissionProfiles ? { permissionProfiles: await readPermissionProfilesFromClient(client, cwd) } : {}),
      ...(options.includeWindowsSandbox ? { windowsSandbox: await readWindowsSandboxFromClient(client) } : {}),
      ...(options.includeHooks ? { hooks: await readHooksFromClient(client, cwd) } : {}),
      ...(options.includeFeatures ? { features: await readFeaturesFromClient(client, cwd) } : {})
    };
    if (!status.loggedIn) {
      return { ...status, ...diagnostics };
    }
    return {
      ...status,
      ...diagnostics,
      ...(options.includeRateLimits ? { rateLimits: await readRateLimitsFromClient(client) } : {}),
      ...(options.includeModels
        ? { models: await readModelCatalogForConfig(client, cwd) }
        : {})
    };
  } catch (error) {
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "app-server"
    });
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
  }
}

/**
 * Codex's model catalog and the models the user's config sets, for checks outside a run (such as
 * pinning the review gate's model). `{ available: false }` when Codex cannot list models.
 */
export async function readCodexModelCatalog(cwd) {
  const availability = getRunAvailability(cwd);
  if (!availability.available) {
    return { available: false, detail: availability.detail, models: [], configured: { model: null, reviewModel: null, provider: null } };
  }
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { reuseExistingBroker: true });
    return await readModelCatalogForConfig(client, cwd);
  } catch (error) {
    return { available: false, detail: readableCodexErrorMessage(error), models: [], configured: { model: null, reviewModel: null, provider: null } };
  } finally {
    await client?.close().catch(() => {});
  }
}

/**
 * The turn running on a thread, by asking Codex: a job's recorded turn id lags behind when Codex
 * starts turns on its own (a goal's next turn, a queued follow-up). Null when none is running or
 * Codex cannot say.
 */
/**
 * Connects to the runtime a running job's turn is in: its own (`endpoint`, recorded with the job
 * when the shared runtime was taken as it started) or the repository's shared one.
 */
function connectToJobRuntime(cwd, endpoint) {
  return CodexAppServerClient.connect(cwd, endpoint ? { brokerEndpoint: endpoint } : { reuseExistingBroker: true });
}

function hasJobRuntime(cwd, endpoint) {
  return Boolean(endpoint || process.env[BROKER_ENDPOINT_ENV] || loadBrokerSession(cwd)?.endpoint);
}

async function readLatestTurn(client, threadId) {
  const response = await requestWithin(client, "thread/turns/list", { threadId, limit: 1, sortDirection: "desc" }, 5000);
  if (!Array.isArray(response?.data)) {
    throw new Error(`Codex did not return a turn list for thread ${threadId}.`);
  }
  return response.data[0] ?? null;
}

// Older jobs saved only the last turn. If Codex cannot list the history,
// recover progress lines for that thread up to the job's recorded last turn.
function addLoggedTurnIds(logs, threadId, ids) {
  let remaining = 1024 * 1024;
  let recovered = 0;
  for (const [file, lastTurnId] of logs) {
    if (!remaining) break;
    let fd;
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      fd = fs.openSync(file, "r");
      const buffer = Buffer.alloc(Math.min(remaining, 256 * 1024, fs.fstatSync(fd).size));
      const bytes = fs.readSync(fd, buffer);
      remaining -= bytes;
      let matchingThread = false;
      const lines = buffer.toString("utf8", 0, bytes);
      for (const [, event, id] of lines.matchAll(/^\[\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\] (Thread ready|Turn started) \(([\w-]+)\)\.$/gm)) {
        if (event === "Thread ready") {
          matchingThread = id === threadId;
        } else if (matchingThread) {
          if (id === lastTurnId) {
            recovered += 1;
            break;
          }
          ids.add(id);
        }
      }
    } catch {
      // Logs are optional and may already have been pruned.
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  return recovered === logs.size;
}

async function addResumedTurnIds(client, threadId, ids, logs, warn) {
  const deadline = Date.now() + 5000;
  const missing = new Set(logs.values());
  try {
    await listAllPages(client, "thread/turns/list", {
      threadId, limit: 50, sortDirection: "desc", itemsView: "notLoaded"
    }, async (method, params) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Turn history lookup timed out.");
      const page = await requestWithin(client, method, params, remaining);
      // Keep earlier pages even if a later page is unavailable.
      if (!Array.isArray(page?.data) || !page.data.length) throw new Error("Missing turn history.");
      for (const turn of page.data) {
        if (typeof turn?.id !== "string" || !turn.id) throw new Error("Missing turn id.");
        ids.add(turn.id);
        missing.delete(turn.id);
      }
      return page;
    });
    if (missing.size) throw new Error("Turn history omitted a recorded turn.");
  } catch {
    if (!addLoggedTurnIds(logs, threadId, ids)) {
      warn("Could not verify the full turn history. Replayed events missing from local job records may affect queued follow-ups.");
    }
  }
}

async function readRunningTurnId(client, threadId) {
  try {
    const turn = await readLatestTurn(client, threadId);
    return turn?.id && turn.status === "inProgress" ? turn.id : null;
  } catch {
    return null;
  }
}

// The shared runtime answers "busy" while another client's request runs there. As an interrupted
// turn ends, the job's own worker lists and stops its background commands, so a cancel that came
// right then was refused: it then reported nothing stopped, or left the turn running. Try again
// for a moment instead.
const BROKER_BUSY_RETRY_MS = 5000;

async function requestWhenBrokerFree(client, method, params, { timeoutMs = BROKER_BUSY_RETRY_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await client.request(method, params);
    } catch (error) {
      if (client.transport !== "broker" || !isBrokerBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

// The same thread can be reached by an older job id, another workspace or a dedicated runtime.
// Hold the run lock across the whole run. The separate queue lock is short-lived so the running
// job can still be steered. Never hold the workspace state lock while awaiting a Codex request.
function threadLockPath(threadId, scope) {
  const dir = path.join(resolveStateRoot(), "thread-locks");
  fs.mkdirSync(dir, { recursive: true });
  const key = crypto.createHash("sha256").update(threadId).digest("hex");
  return path.join(dir, `${key}.${scope}.lock`);
}

function claimThreadLock(threadId, scope) {
  const release = tryAcquireLock(threadLockPath(threadId, scope));
  if (!release) {
    throw new Error(scope === "run"
      ? `Another job is already using thread ${threadId}. Wait for it to finish or use --fork.`
      : `Another command is changing the queue on thread ${threadId}. Check the queue and try again.`);
  }
  return release;
}

// Call under the queue lock, which also guards a resume. A previous worker
// can release the run lock before it finishes saving its result.
function verifyThreadOwner(threadId, owner) {
  if (!owner) return;
  if (owner.isCurrent && !owner.isCurrent()) {
    throw new Error("The original job is no longer active. Check its status.");
  }
  const runPath = threadLockPath(threadId, "run");
  const run = inspectLock(runPath);
  const otherNamespace = owner.workerNamespace && run.pidNamespace && owner.workerNamespace !== run.pidNamespace;
  const otherOwner = run.holder && !run.stale && (run.owner !== owner.workerPid || otherNamespace);
  if (otherOwner || (!run.holder && fs.existsSync(runPath))) {
    throw new Error(`Cannot confirm which job owns thread ${threadId}. Check its status and try again.`);
  }
}

// Cancellation and session teardown make a best effort. Before resuming, an unchecked queue
// could launch an unrelated turn, so require an idle thread and verify every removal.
async function dropQueuedFollowUps(client, threadId, { beforeResume = false, queueLocked = beforeResume, timeoutMs = BROKER_BUSY_RETRY_MS } = {}) {
  if (!threadId) {
    return [];
  }
  const dropped = [];
  let releaseQueue;
  try {
    // A resume or cancel already holds this lock across the whole operation.
    if (!queueLocked) {
      releaseQueue = claimThreadLock(threadId, "queue");
    }
    // The job's own worker can hold the shared runtime for a moment as its turn ends.
    const whenFree = (method, params) => requestWhenBrokerFree(client, method, params, { timeoutMs });
    const list = () => listAllPages(client, "thread/queue/list", { threadId }, whenFree);
    const queued = await list();
    if (beforeResume && queued.length) {
      const latest = await readLatestTurn(client, threadId);
      if (latest && !TERMINAL_TURN_STATUSES.has(latest.status)) {
        throw new Error("the previous turn may still be running");
      }
    }
    const failures = [];
    for (const submission of queued) {
      try {
        const response = await whenFree("thread/queue/delete", { threadId, queuedSubmissionId: submission.id });
        if (response?.deleted) {
          dropped.push(queuedSubmissionText(submission));
        } else {
          failures.push(`${submission.id} was not removed`);
        }
      } catch (error) {
        failures.push(`${submission.id}: ${readableCodexErrorMessage(error)}`);
      }
    }
    if (beforeResume && queued.length) {
      const remaining = await list();
      if (remaining.length) {
        failures.push(`still queued: ${remaining.map((item) => item.id).join(", ")}`);
      }
      if (failures.length) {
        throw new Error(failures.join(". "));
      }
    }
  } catch (error) {
    if (beforeResume) {
      const removed = dropped.length ? ` Removed ${describeDroppedFollowUps(dropped)}.` : "";
      throw new Error(`Cannot resume thread ${threadId}. Could not clear its queue: ${readableCodexErrorMessage(error)}.${removed}`, { cause: error });
    }
  } finally {
    releaseQueue?.();
  }
  return dropped;
}

/** "1 queued follow-up message" or "3 queued follow-up messages", with their texts in quotes. */
export function describeDroppedFollowUps(texts) {
  const quoted = texts.map((text) => `"${shorten(text, 96)}"`).join(", ");
  return `${texts.length} queued follow-up message${texts.length === 1 ? "" : "s"} (${quoted})`;
}

/**
 * Stops what the given jobs still run in the shared runtime at `endpoint`: their goals, their
 * turns and the commands they left in the background. For jobs whose Claude session ended while
 * the runtime stays up for another session's jobs: their workers are gone, and nothing else would
 * stop Codex from going on with their turns. Best effort; it never throws.
 */
// The session-end hook has a few seconds in all.
const SESSION_END_RETRY = { timeoutMs: 1000 };

export async function stopJobsInSharedRuntime(cwd, endpoint, jobs, canStop = (_threadId) => true) {
  const targets = (jobs ?? []).filter((job) => job?.threadId || job?.keptProcessThreads?.length > 0);
  if (!endpoint || targets.length === 0) {
    return;
  }
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { brokerEndpoint: endpoint });
    // A short queue operation can outlive the session's worker. Share one
    // retry budget across all threads so a busy one cannot stall the hook.
    const retryUntil = Date.now() + 250;
    for (const job of targets) {
      const threadId = job.threadId ?? null;
      const active = job.status === "queued" || job.status === "running";
      for (const id of new Set([...(active && threadId ? [threadId] : []), ...(job.keptProcessThreads ?? [])])) {
        let release;
        try {
          const queue = threadLockPath(id, "queue");
          release = tryAcquireLock(queue);
          while (!release && Date.now() < retryUntil) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            release = tryAcquireLock(queue);
          }
          if (!release) {
            process.stderr.write(`[codex] Could not confirm cleanup of thread ${id}. Its queue is still busy.\n`);
            continue;
          }
          if (!canStop(id)) continue;
          verifyThreadOwner(id, { workerPid: job.pid, workerNamespace: job.worker?.pidNamespace });
          if (active && id === threadId) {
            if (job.goal) {
              await client.request("thread/goal/set", { threadId, status: "paused", origin: "user" }).catch(() => {});
            }
            const turnId = (await readRunningTurnId(client, threadId)) ?? job.turnId ?? null;
            if (turnId) {
              await requestWhenBrokerFree(client, "turn/interrupt", { threadId, turnId }, SESSION_END_RETRY).catch(() => {});
            }
            await dropQueuedFollowUps(client, id, { ...SESSION_END_RETRY, queueLocked: true });
          }
          await requestWhenBrokerFree(client, "thread/backgroundTerminals/clean", { threadId: id }, SESSION_END_RETRY);
          // Keep ownership through a busy queue, failed request or timeout.
          // A late reply must still belong to this session and history.
          if (job.keptProcessThreads?.includes(id) && canStop(id)) {
            releaseKeptThread(cwd, id, { sessionId: job.sessionId, retryUntil });
          }
        } catch {
          // A busy or transferred thread must not prevent cleanup of the rest.
        } finally {
          release?.();
        }
      }
    }
  } catch {
    // The runtime is gone or refuses: nothing of these jobs runs there then.
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function interruptAppServerTurn(cwd, {
  threadId, turnId, pauseGoal = false, stopBackground = false, endpoint = null, isCurrent = () => true,
  workerPid = null, workerNamespace = null, holdQueue = null
}) {
  if (!threadId || !turnId) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: "missing threadId or turnId"
    };
  }

  const availability = getRunAvailability(cwd);
  let client = null;
  let unavailable = availability.detail;
  if (availability.available) {
    try {
      client = await connectToJobRuntime(cwd, endpoint);
    } catch (error) {
      // Even without a connection the caller can stop a worker. Check ownership first.
      unavailable = readableCodexErrorMessage(error);
    }
  }
  let releaseQueue;
  let checked = false;
  try {
    // A resume takes this lock before loading the thread. Keep it from the ownership
    // check through cleanup, including while looking up a goal's or follow-up's newer turn.
    releaseQueue = claimThreadLock(threadId, "queue");
    if (holdQueue) {
      // The CLI releases this only after it has published the terminal state.
      holdQueue(releaseQueue);
      releaseQueue = null;
    }
    if (!isCurrent()) {
      return { attempted: false, interrupted: false, inactive: true, transport: client?.transport ?? null, detail: "job no longer active" };
    }
    verifyThreadOwner(threadId, { workerPid, workerNamespace });
    if (!client) {
      return { attempted: availability.available, interrupted: false, transport: null, detail: unavailable };
    }
    checked = true;
    if (pauseGoal) {
      // Otherwise Codex would start the goal's next turn as soon as this one stops.
      await client.request("thread/goal/set", { threadId, status: "paused", origin: "user" }).catch(() => {});
    }
    // Codex keeps the queue of an interrupted turn: what the job had not started yet would start
    // on its own when the thread is resumed, outside any job. Emptied before the interrupt, so
    // that this command can say what it removed (the job's own worker tidies the queue too once
    // it hears its turn end), and once more after it for a message queued in between.
    const droppedFollowUps = await dropQueuedFollowUps(client, threadId, { queueLocked: true, timeoutMs: 1000 });
    const runningTurnId = (await readRunningTurnId(client, threadId)) ?? turnId;
    await requestWhenBrokerFree(client, "turn/interrupt", { threadId, turnId: runningTurnId });
    droppedFollowUps.push(...(await dropQueuedFollowUps(client, threadId, { queueLocked: true })));
    // The commands the job started in the background would otherwise keep running in the shared
    // runtime until the session ends.
    const backgroundStopped =
      // A runtime of the job's own takes its processes down as the job's worker stops.
      stopBackground && client.transport === "broker" && !endpoint
        ? await requestWhenBrokerFree(client, "thread/backgroundTerminals/clean", { threadId }).then(
            () => true,
            () => false
          )
        : false;
    return {
      attempted: true,
      interrupted: true,
      backgroundStopped,
      droppedFollowUps,
      transport: endpoint ? "owned" : client.transport,
      detail: `Interrupted ${runningTurnId} on ${threadId}.`
    };
  } catch (error) {
    // A busy queue or unreadable record is not permission to kill the worker.
    if (!checked) {
      throw error;
    }
    return {
      attempted: true,
      interrupted: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    releaseQueue?.();
    await client?.close().catch(() => {});
  }
}

/**
 * Adds a message to a turn that is running, through the shared broker the turn runs on: Codex
 * reads it at its next step, without starting over. `expectedTurnId` makes Codex refuse the message
 * when that turn has already ended.
 */
/**
 * Queues a message on a running job's thread (`thread/queue/add`): Codex starts a new turn with it
 * once the current turn ends, and the job, told by the shared broker, waits for that turn too.
 */
export async function queueAppServerFollowUp(cwd, { threadId, message, endpoint = null, owner = null }) {
  if (!threadId) {
    return { sent: false, detail: "the job has not started its Codex thread yet; try again in a moment" };
  }
  if (!hasJobRuntime(cwd, endpoint)) {
    return { sent: false, detail: "no shared Codex runtime is running for this repository, so the job's thread cannot be reached" };
  }

  let client = null;
  let release;
  try {
    client = await connectToJobRuntime(cwd, endpoint);
    release = claimThreadLock(threadId, "queue");
    verifyThreadOwner(threadId, owner);
    const response = await client.request("thread/queue/add", {
      threadId,
      clientUserMessageId: crypto.randomUUID(),
      input: buildTurnInput(message)
    });
    return { sent: true, detail: null, queuedId: response?.queuedSubmission?.id ?? null };
  } catch (error) {
    if (isBrokerBusyError(error)) {
      return {
        sent: false,
        detail:
          "the shared Codex runtime is busy with another request; try again in a moment. A runtime started before the plugin was updated only takes queued messages after a new Claude Code session starts."
      };
    }
    return { sent: false, detail: readableCodexErrorMessage(error) };
  } finally {
    release?.();
    await client?.close().catch(() => {});
  }
}

function queuedSubmissionText(submission) {
  return (Array.isArray(submission?.input) ? submission.input : [])
    .filter((item) => item?.type === "text")
    .map((item) => String(item.text ?? ""))
    .join("\n")
    .trim();
}

function deliveryUnknown(error, client) {
  // Older brokers used -32000 both for a lost connection and for some Codex refusals.
  return error?.rpcCode == null || error.data?.data?.deliveryUnknown ||
    (error.rpcCode === -32000 && client.transport === "broker" && !client.serverInfo?.codexCompanionDeliveryStatus);
}

/**
 * The follow-up messages queued on a running job's thread (`thread/queue/list`), in the order Codex
 * starts them. Before listing, it can act on some of them, named as "all", a 1-based position in
 * that list, or a queued id:
 * - `drop` removes them (`thread/queue/delete`)
 * - `edit: { target, message }` replaces one's text (`thread/queue/update`)
 * - `sendNow` takes them off the queue and sends them into the turn that is running, in order, the
 *   way `/codex:steer` sends a message (`turn/steer`). Codex only starts a queued message as a
 *   turn of its own when the thread is idle (`thread/queue/start` refuses while a turn runs).
 *   Taking a message off the queue is what gives a command the right to send it: of two commands
 *   naming the same message, Codex lets one delete it, and the other reports it as `gone`.
 * Returns `{ ok, detail, queued: [{ id, text }], dropped, edited, sent, gone }`.
 */
export async function manageQueuedFollowUps(cwd, { threadId, drop = null, edit = null, sendNow = null, endpoint = null, owner = null }) {
  if (!threadId) {
    return { ok: false, detail: "the job has not started its Codex thread yet; try again in a moment" };
  }
  if (!hasJobRuntime(cwd, endpoint)) {
    return { ok: false, detail: "no shared Codex runtime is running for this repository, so the job's thread cannot be reached" };
  }

  let client = null;
  let release;
  try {
    if (drop !== null || edit !== null || sendNow !== null) {
      release = claimThreadLock(threadId, "queue");
    }
    client = await connectToJobRuntime(cwd, endpoint);
    verifyThreadOwner(threadId, owner);
    const inputs = new Map();
    const list = async () =>
      (await listAllPages(client, "thread/queue/list", { threadId })).map((submission) => {
        inputs.set(submission.id, submission.input ?? []);
        return { id: submission.id, text: queuedSubmissionText(submission) };
      });
    let queued = await list();
    const dropped = [];
    const sent = [];
    // Named by the command, but no longer queued when it came to them.
    const gone = [];
    let edited = null;
    const target = drop ?? edit?.target ?? sendNow;
    if (target !== null && target !== undefined) {
      const targets = pickQueuedFollowUps(queued, target);
      if (targets.error) {
        return { ok: false, detail: targets.error, queued, dropped, edited, sent, gone };
      }
      if (edit) {
        if (targets.entries.length !== 1) {
          return { ok: false, detail: "--edit changes one queued message; give its number", queued, dropped, edited, sent, gone };
        }
        const response = await client.request("thread/queue/update", {
          threadId,
          queuedSubmissionId: targets.entries[0].id,
          input: buildTurnInput(edit.message)
        });
        edited = {
          id: targets.entries[0].id,
          previous: targets.entries[0].text,
          text: response?.queuedSubmission ? queuedSubmissionText(response.queuedSubmission) : edit.message
        };
      } else if (sendNow !== null) {
        const runningTurnId = await readRunningTurnId(client, threadId);
        if (!runningTurnId) {
          return {
            ok: false,
            detail: "Codex is between turns, so there is no turn to send it into; it starts the queued messages on its own, in order",
            queued,
            dropped,
            edited,
            sent,
            gone
          };
        }
        for (const entry of targets.entries) {
          const input = inputs.get(entry.id) ?? buildTurnInput(entry.text);
          const claimed = await client.request("thread/queue/delete", { threadId, queuedSubmissionId: entry.id });
          if (!claimed?.deleted) {
            // Another command sent or removed it first, or Codex already started it as a turn.
            gone.push(entry);
            continue;
          }
          try {
            await client.request("turn/steer", { threadId, expectedTurnId: runningTurnId, input });
            sent.push(entry);
          } catch (error) {
            // Only a definite refusal makes replay safe. A broken connection
            // can hide an accepted steer, even if the turn is still running.
            if (deliveryUnknown(error, client)) {
              return {
                ok: false,
                detail: `Could not confirm delivery of "${entry.text}". Check the turn before retrying. ${readableCodexErrorMessage(error)}`,
                queued: queued.filter((item) => item.id !== entry.id && !sent.includes(item)),
                dropped, edited, sent, gone
              };
            }
            // It left the queue only to be sent. While the turn still runs it can go back, at
            // the end of the queue; once the turn has ended, queueing it would start a turn no
            // job follows, so the command hands it back to the user instead.
            let detail = `"${entry.text}" was not sent and is no longer queued; send it again`;
            if (await readRunningTurnId(client, threadId)) {
              try {
                await client.request("thread/queue/add", { threadId, clientUserMessageId: crypto.randomUUID(), input });
                detail = `"${entry.text}" is back in the queue, as its last message`;
              } catch (restoreError) {
                if (deliveryUnknown(restoreError, client)) {
                  detail = `Could not confirm whether "${entry.text}" went back in the queue. Check the queue and turn before retrying.`;
                }
              }
            }
            return {
              ok: false,
              detail: `${readableCodexErrorMessage(error)}. ${detail}`,
              queued: await list().catch(() => queued),
              dropped,
              edited,
              sent,
              gone
            };
          }
        }
      } else {
        for (const entry of targets.entries) {
          const response = await client.request("thread/queue/delete", { threadId, queuedSubmissionId: entry.id });
          if (response?.deleted) {
            dropped.push(entry);
          } else {
            gone.push(entry);
          }
        }
      }
      try {
        queued = await list();
      } catch (error) {
        // Do not turn a receipt for an accepted mutation into a retry of the
        // same position. That position may already name another message.
        const removed = new Set([...sent, ...gone, ...dropped].map((entry) => entry.id));
        queued = queued.filter((entry) => !removed.has(entry.id)).map((entry) =>
          entry.id === edited?.id ? { id: entry.id, text: edited.text } : entry);
        const warning = `Could not refresh the queue. This list is an estimate. Check --queued before making changes. ${readableCodexErrorMessage(error)}`;
        return { ok: true, detail: null, warning, queued, dropped, edited, sent, gone };
      }
    }
    return { ok: true, detail: null, queued, dropped, edited, sent, gone };
  } catch (error) {
    if (isBrokerBusyError(error)) {
      return {
        ok: false,
        detail:
          "the shared Codex runtime is busy with another request; try again in a moment. A runtime started before the plugin was updated only manages its queue this way after a new Claude Code session starts."
      };
    }
    return { ok: false, detail: readableCodexErrorMessage(error) };
  } finally {
    release?.();
    await client?.close().catch(() => {});
  }
}

/** The queued messages `--unqueue` names: all of them, the one at a 1-based position, or one by id. */
function pickQueuedFollowUps(queued, drop) {
  const value = String(drop).trim();
  if (queued.length === 0) {
    return { error: "nothing is queued" };
  }
  if (value.toLowerCase() === "all") {
    return { entries: queued };
  }
  if (/^\d+$/.test(value)) {
    const entry = queued[Number(value) - 1];
    return entry
      ? { entries: [entry] }
      : { error: `there is no queued message ${value}; ${queued.length === 1 ? "1 is" : `${queued.length} are`} queued` };
  }
  const entry = queued.find((candidate) => candidate.id === value);
  return entry ? { entries: [entry] } : { error: `no queued message has the id "${value}"` };
}

const UNDO_NOTE_MAX_PATHS = 40;

function listUndoPaths(entries) {
  const shown = entries.slice(0, UNDO_NOTE_MAX_PATHS).map((entry) => entry.path);
  const more = entries.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** What Codex's thread is told when `/codex:undo` puts back the files its run changed. */
export function buildUndoNote(restored, leftAlone = [], notReported = []) {
  const removed = restored.filter((entry) => !entry.before);
  const putBack = restored.filter((entry) => entry.before);
  const lines = ["The user undid file changes you made earlier in this thread (with /codex:undo)."];
  if (putBack.length > 0) {
    lines.push(`These files are back to how they were before you changed them: ${listUndoPaths(putBack)}.`);
  }
  if (removed.length > 0) {
    lines.push(`These files you added were removed: ${listUndoPaths(removed)}.`);
  }
  if (leftAlone.length > 0) {
    lines.push(`These were left as they are, since they changed after your turn: ${listUndoPaths(leftAlone)}.`);
  }
  if (notReported.length > 0) {
    lines.push(
      `These changed during your turn without an edit of yours being reported (a command you ran, or someone else), and were left as they are: ${listUndoPaths(notReported)}.`
    );
  }
  lines.push("Your earlier edits to the undone files are no longer in place: read the files again before you build on them.");
  return lines.join("\n");
}

/**
 * Tells a finished job's Codex thread that `/codex:undo` put its files back, by adding a note to
 * the thread's history (`thread/inject_items`) without starting a turn, so a later
 * `/codex:rescue --resume` does not count on the undone edits. Returns `{ noted, detail }`.
 */
export async function noteUndoInThread(cwd, { threadId, restored, leftAlone = [], notReported = [] }) {
  if (!threadId) {
    return { noted: false, detail: "the job has no Codex thread" };
  }
  const text = buildUndoNote(restored, leftAlone, notReported);
  try {
    await withAppServer(cwd, async (client) => {
      await client.request("thread/resume", { threadId, cwd, excludeTurns: true });
      await client.request("thread/inject_items", {
        threadId,
        items: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }]
      });
    });
    return { noted: true, detail: null };
  } catch (error) {
    return { noted: false, detail: readableCodexErrorMessage(error) };
  }
}

/**
 * Asks a job's Codex thread a side question (`thread/sample`): the model answers from everything
 * the thread holds, including a turn still running, and neither the question nor the answer is
 * added to the thread. A running job is reached in the shared runtime; a finished one is loaded
 * first. Returns `{ answered, text, turnId, detail }`; text is null when Codex tried to use a tool
 * instead of answering.
 */
export async function askAppServerThread(cwd, { threadId, question, running, endpoint = null }) {
  if (!threadId) {
    return { answered: false, text: null, turnId: null, detail: "the job has not started its Codex thread yet; try again in a moment" };
  }
  const ask = async (client, { load }) => {
    if (load) {
      await client.request("thread/resume", { threadId, cwd, excludeTurns: true });
    }
    const turns = await client.request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc" });
    const turn = turns?.data?.[0] ?? null;
    if (!turn?.id) {
      return { answered: false, text: null, turnId: null, detail: "the job's thread has no turn to ask about yet" };
    }
    const response = await client.request("thread/sample", {
      threadId,
      expectedTurnId: turn.id,
      allowInProgressTurn: true,
      prompt: question
    });
    const text = typeof response?.text === "string" && response.text.trim() ? response.text.trim() : null;
    return { answered: true, text, turnId: turn.id, detail: null };
  };

  if (!running) {
    try {
      return await withAppServer(cwd, (client) => ask(client, { load: true }));
    } catch (error) {
      return { answered: false, text: null, turnId: null, detail: readableCodexErrorMessage(error) };
    }
  }

  // A running job's thread lives in the shared runtime of the repository that started it.
  if (!hasJobRuntime(cwd, endpoint)) {
    return {
      answered: false,
      text: null,
      turnId: null,
      detail: "no shared Codex runtime is running for this repository, so the job's thread cannot be reached"
    };
  }
  let client = null;
  try {
    client = await connectToJobRuntime(cwd, endpoint);
    return await ask(client, { load: false });
  } catch (error) {
    if (isBrokerBusyError(error)) {
      return {
        answered: false,
        text: null,
        turnId: null,
        detail:
          "the shared Codex runtime is busy with another request; try again in a moment. A runtime started before the plugin was updated only answers after a new Claude Code session starts."
      };
    }
    return { answered: false, text: null, turnId: null, detail: readableCodexErrorMessage(error) };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function steerAppServerTurn(cwd, { threadId, turnId, message, endpoint = null, owner = null }) {
  if (!threadId || !turnId) {
    return { sent: false, detail: "the job has not started its Codex turn yet; try again in a moment" };
  }
  if (!hasJobRuntime(cwd, endpoint)) {
    return { sent: false, detail: "no shared Codex runtime is running for this repository, so the job's turn cannot be reached" };
  }

  let client = null;
  let release;
  try {
    client = await connectToJobRuntime(cwd, endpoint);
    release = claimThreadLock(threadId, "queue");
    verifyThreadOwner(threadId, owner);
    const runningTurnId = (await readRunningTurnId(client, threadId)) ?? turnId;
    await client.request("turn/steer", { threadId, expectedTurnId: runningTurnId, input: buildTurnInput(message) });
    return { sent: true, detail: null };
  } catch (error) {
    if (isBrokerBusyError(error)) {
      return {
        sent: false,
        detail:
          "the shared Codex runtime is busy with another request; try again in a moment. A runtime started before the plugin was updated only takes the message after a new Claude Code session starts."
      };
    }
    return { sent: false, detail: readableCodexErrorMessage(error) };
  } finally {
    release?.();
    await client?.close().catch(() => {});
  }
}

/** Why Codex would not change the running turn's settings, in words for the user. */
function describeTurnSettingsRefusal(error) {
  const message = readableCodexErrorMessage(error);
  if (/step_model_switching/.test(message)) {
    return "Codex changes a turn that is already running only when its step_model_switching feature (under development) is on";
  }
  if (/fallback metadata/.test(message)) {
    return "Codex knows too little about the running model to switch it in the middle of a turn";
  }
  return message;
}

/**
 * Changes the model, effort or speed of a running job's thread, through the shared broker the job
 * runs on. `thread/settings/update` sets them for the turns Codex starts next (a goal's next turn,
 * a queued follow-up); `turn/settings/update` also changes the turn that is running, from its next
 * step, when Codex allows it. The change is checked against the model catalog first, which throws
 * when it asks for a model, effort or speed Codex does not offer. The two requests succeed or
 * fail on their own, so each is reported; `changed` is false only when neither took. Returns
 * `{ changed, detail, speed, warnings, runningTurn: { applied, detail }, nextTurns: { applied, detail } }`.
 */
export async function changeAppServerSettings(cwd, { threadId, model = null, effort = null, speed = null, currentModel = null, endpoint = null, owner = null }) {
  if (!threadId) {
    return { changed: false, detail: "the job has not started its Codex thread yet; try again in a moment" };
  }
  if (!hasJobRuntime(cwd, endpoint)) {
    return { changed: false, detail: "no shared Codex runtime is running for this repository, so the job's thread cannot be reached" };
  }

  let client = null;
  let release;
  try {
    client = await connectToJobRuntime(cwd, endpoint);
    release = claimThreadLock(threadId, "queue");
    verifyThreadOwner(threadId, owner);
    let check;
    try {
      check = await checkModelRequestWithClient(client, cwd, { model, effort, speed, fallbackModel: model ?? currentModel });
    } catch (error) {
      // The change asks for something Codex does not offer: say so as it is.
      error.requestError = true;
      throw error;
    }
    const settings = {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      // Codex's default tier is cleared rather than named.
      ...(check.serviceTier ? { serviceTier: check.serviceTier.id === "default" ? null : check.serviceTier.id } : {})
    };
    const runningTurnId = await readRunningTurnId(client, threadId);
    let runningTurn = { applied: false, detail: "no turn is running right now" };
    if (runningTurnId) {
      try {
        const response = await client.request("turn/settings/update", { threadId, turnId: runningTurnId, ...settings });
        runningTurn =
          response?.status === "applied"
            ? { applied: true, detail: null }
            : { applied: false, detail: "the turn ended before the change reached it" };
      } catch (error) {
        runningTurn = { applied: false, detail: describeTurnSettingsRefusal(error) };
      }
    }
    let nextTurns = { applied: true, detail: null };
    try {
      await client.request("thread/settings/update", { threadId, ...settings });
    } catch (error) {
      if (!runningTurn.applied) {
        // Nothing changed: report it the way a refused request is reported.
        throw error;
      }
      nextTurns = {
        applied: false,
        detail: isBrokerBusyError(error) ? "the shared Codex runtime was busy with another request" : readableCodexErrorMessage(error)
      };
    }
    return {
      changed: true,
      detail: null,
      speed: check.serviceTier?.label ?? null,
      warnings: check.warnings ?? [],
      runningTurn,
      nextTurns
    };
  } catch (error) {
    if (error?.requestError) {
      throw error;
    }
    if (isBrokerBusyError(error)) {
      return {
        changed: false,
        detail:
          "the shared Codex runtime is busy with another request; try again in a moment. A runtime started before the plugin was updated only takes the change after a new Claude Code session starts."
      };
    }
    return { changed: false, detail: readableCodexErrorMessage(error) };
  } finally {
    release?.();
    await client?.close().catch(() => {});
  }
}

export async function runAppServerReview(cwd, options = {}) {
  const availability = getRunAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    const modelCheck = await checkModelRequestWithClient(client, cwd, { model: options.model, review: true });
    for (const warning of modelCheck.warnings) {
      emitProgress(options.onProgress, `Warning: ${warning}`);
    }
    emitProgress(options.onProgress, "Starting Codex review thread.", "starting");
    // The built-in reviewer uses `review_model` when the config sets one and ignores the thread's
    // model, so a requested model has to override `review_model` for this thread too.
    const thread = await startThread(client, cwd, {
      model: options.model,
      sandbox: "read-only",
      ephemeral: true,
      threadName: options.threadName,
      ...(options.model ? { config: { review_model: options.model } } : {})
    });
    const sourceThreadId = thread.thread.id;
    const reviewModel = options.model || ((await readConfiguredReviewModel(client, cwd)) ?? thread.model ?? null);
    emitProgress(options.onProgress, `Thread ready (${sourceThreadId}).`, "starting", {
      threadId: sourceThreadId,
      model: reviewModel
    });
    const turnState = await captureTurn(
      client,
      sourceThreadId,
      () =>
        client.request("review/start", {
          threadId: sourceThreadId,
          // The one way Codex delivers a review: in the thread it was started on.
          delivery: "inline",
          target: options.target
        }),
      {
        onProgress: options.onProgress,
        onResponse(response, state) {
          if (response.reviewThreadId) {
            state.threadIds.add(response.reviewThreadId);
          }
        }
      }
    );

    return {
      status: buildResultStatus(turnState),
      threadId: turnState.threadId,
      sourceThreadId,
      turnId: turnState.turnId,
      model: turnState.modelReroute?.toModel ?? reviewModel,
      effort: null,
      tokenUsage: summarizeTokenUsage(turnState),
      warnings: collectRunWarnings(modelCheck.warnings, client.warnings),
      reviewText: turnState.reviewText,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr)
    };
  });
}

export async function importExternalAgentSession(cwd, options = {}) {
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
  if (!options.sourcePath) {
    throw new Error("A Claude session source path is required.");
  }

  return withDirectAppServer(cwd, async (client) => {
    emitProgress(options.onProgress, "Importing Claude session into Codex.", "transferring");
    let outcome;
    try {
      outcome = await requestExternalAgentSessionImport(
        client,
        externalAgentSessionMigration(options.sourcePath, cwd),
        options.completionTimeoutMs
      );
    } catch (error) {
      if (error?.rpcCode === -32601) {
        throw new Error(
          "This Codex version does not support Claude session transfer. Update Codex with `npm install -g @openai/codex@latest`, then retry.",
          { cause: error }
        );
      }
      throw error;
    }
    const stderr = cleanCodexStderr(client.stderr);

    // What this request did comes first: Codex names the thread it imported the session to.
    const imported = outcome.successes.find((entry) => typeof entry?.target === "string" && entry.target);
    if (imported) {
      emitProgress(options.onProgress, `Claude session imported (${imported.target}).`, "completed", { threadId: imported.target });
      return { threadId: imported.target, imported: true, sourceChanged: false, stderr };
    }
    const failure = outcome.failures[0];
    if (failure) {
      const stage = [failure.failureStage, failure.subErrorType ?? failure.errorType].filter(Boolean).join(", ");
      throw new Error(
        `Codex could not import the Claude session${stage ? ` (${stage})` : ""}: ${String(failure.message ?? "").trim() || "it gave no reason"}`
      );
    }

    // Neither: Codex imports nothing when it already has the session. Its record of earlier
    // imports says which thread that was.
    const earlier = findEarlierImport(options.sourcePath);
    if (earlier?.ambiguous) {
      throw new Error(
        `Codex has imported this Claude session to more than one thread (${earlier.ambiguous.join(", ")}) and added nothing new this time. Continue the one you want with \`codex resume <id>\`.`
      );
    }
    if (!earlier) {
      throw new Error(
        `Codex reported that the Claude import completed, but did not record an imported thread. It skips a session it cannot read as a conversation or whose working folder no longer exists.${stderr ? `\n${stderr}` : " Check the Codex app-server logs for the underlying import error."}`
      );
    }
    emitProgress(options.onProgress, `Claude session already imported (${earlier.threadId}).`, "completed", { threadId: earlier.threadId });
    return { threadId: earlier.threadId, imported: false, sourceChanged: earlier.sourceChanged, stderr };
  });
}

function describeBackgroundTerminal(entry) {
  return {
    command: String(entry?.command ?? "").trim() || "(unknown command)",
    processId: entry?.processId != null ? String(entry.processId) : null,
    cwd: entry?.cwd ?? null
  };
}

/**
 * Commands Codex started in the background (dev servers, watchers) keep running after the turn,
 * in the app-server that ran it. The shared runtime lives for the whole Claude Code session, so
 * once a run ends this stops the ones its threads left, or with `keep` only lists them. A one-off
 * app-server takes them down when it exits, so there is nothing to do there. Returns
 * `{ stopped, running }` lists, or null when Codex cannot list them (an older Codex or runtime).
 */
async function settleBackgroundTerminals(client, threadIds, { keep = false } = {}) {
  // A runtime started for this run alone stops with it, and what it runs with it.
  if (client.transport !== "broker" || client.ownedRuntime) {
    return null;
  }
  // By now the next run's turn may be streaming in the shared runtime, and its requests can hold
  // the runtime for a moment: wait that out instead of taking a refusal for "nothing running".
  let found;
  try {
    found = await listBackgroundTerminals(client, threadIds);
  } catch {
    return null;
  }
  if (keep || found.length === 0) {
    return { stopped: [], running: found.flatMap((entry) => entry.entries), keptThreadIds: keep ? found.map((entry) => entry.threadId) : [] };
  }
  const stopped = [];
  const running = [];
  for (const { threadId, entries } of found) {
    try {
      await requestWhenBrokerFree(client, "thread/backgroundTerminals/clean", { threadId });
      stopped.push(...entries);
    } catch {
      running.push(...entries);
    }
  }
  return { stopped, running, keptThreadIds: [] };
}

/** The background commands each of the threads still runs, as `[{ threadId, entries }]`; threads with none are left out. */
async function listBackgroundTerminals(client, threadIds, retry = undefined) {
  const found = [];
  for (const threadId of threadIds) {
    let cursor = null;
    for (let page = 0; page < 5; page += 1) {
      const response = await requestWhenBrokerFree(client, "thread/backgroundTerminals/list", { threadId, ...(cursor ? { cursor } : {}) }, retry);
      if (!Array.isArray(response?.data)) {
        throw new Error(`Codex did not return the list of background commands for thread ${threadId}.`);
      }
      const entries = response.data.map(describeBackgroundTerminal);
      if (entries.length > 0) {
        found.push({ threadId, entries });
      }
      cursor = response?.nextCursor ?? null;
      if (!cursor) {
        break;
      }
    }
  }
  return found;
}

/**
 * Which of the given threads still run background commands in the shared runtime at `endpoint`:
 * the ones a finished `--keep-processes` job left there. Returns the thread ids, an empty list
 * when the runtime is gone, or null when it could not say (the caller then assumes they all do).
 */
export async function findThreadsWithBackgroundProcesses(cwd, endpoint, threadIds) {
  const unique = [...new Set((threadIds ?? []).filter(Boolean))];
  if (!endpoint || unique.length === 0) {
    return [];
  }
  let client = null;
  try {
    client = await CodexAppServerClient.connect(cwd, { brokerEndpoint: endpoint, connectTimeoutMs: 1000 });
  } catch {
    return [];
  }
  try {
    const running = [];
    for (const threadId of unique) {
      try {
        const found = await listBackgroundTerminals(client, [threadId], SESSION_END_RETRY);
        if (found.length > 0) {
          running.push(threadId);
        }
      } catch (error) {
        if (isBrokerBusyError(error) || client.exitResolved) {
          return null;
        }
        // Codex no longer knows the thread: nothing of it runs there.
      }
    }
    return running;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Checks a `--permissions` profile against the ones Codex offers for this folder (the built-in
 * `:read-only`, `:workspace`, `:danger-full-access` and the `[permissions.<name>]` tables of the
 * user's config) and returns its id. A built-in may be named without its colon. When Codex cannot
 * list profiles, the name goes through unchecked.
 */
async function resolvePermissionProfile(client, cwd, requested) {
  const name = String(requested).trim();
  let profiles;
  try {
    profiles = await listPermissionProfiles(client, cwd);
  } catch (error) {
    // A later page may contain a user profile with the name of a built-in alias.
    if (error?.code === "INCOMPLETE_LIST") {
      throw error;
    }
    return name;
  }
  const match = profiles.find((profile) => profile.id === name) ?? profiles.find((profile) => profile.id === `:${name}`);
  if (!match) {
    const offered = profiles.map((profile) => profile.id).join(", ") || "none";
    throw new Error(`Unknown permission profile "${name}". Codex offers: ${offered}.`);
  }
  if (match.allowed === false) {
    throw new Error(`Permission profile "${match.id}" is not allowed by your Codex requirements.`);
  }
  return match.id;
}

/**
 * Resumes a thread and makes sure it runs with the permissions the run asked for. Codex applies a
 * resume's sandbox, profile and approval policy only to a thread it loads anew: one it still has
 * loaded (resumed earlier in the same runtime, such as a read-only planning job now continued with
 * --write) keeps what it was loaded with and answers with that. The run then lets go of the
 * thread and resumes it again; if Codex still keeps the old permissions (another client has the
 * thread open, or a turn is running on it), the run stops before it starts a turn, rather than
 * working with other permissions than it reports.
 */
async function resumeThreadWithPermissions(client, threadId, cwd, resumeOptions) {
  let response = await resumeThread(client, threadId, cwd, resumeOptions);
  let mismatch = describePermissionMismatch(response, resumeOptions);
  if (!mismatch.access && !mismatch.approval) {
    return response;
  }
  // Letting go of a thread whose turn is running would cut that turn off from whoever follows it.
  const turnRunning = (await readLatestTurn(client, threadId))?.status === "inProgress";
  if (!turnRunning) {
    const released = await client.request("thread/unsubscribe", { threadId }).then(
      () => true,
      () => false
    );
    if (released) {
      response = await resumeThread(client, threadId, cwd, resumeOptions);
      mismatch = describePermissionMismatch(response, resumeOptions);
    }
  }
  const reason = [mismatch.access, mismatch.approval].filter(Boolean).join(" and ");
  if (reason) {
    const why = turnRunning
      ? "a turn is still running on the thread, and Codex changes a thread's permissions only once it is idle. Nothing was started. Wait for that turn or cancel it"
      : "the thread is still open with the permissions it was started with, most likely because another Codex client has it open. Nothing was started. Close that client";
    throw new Error(
      `Codex kept thread ${threadId} on ${reason}: ${why}, or continue in a copy that takes the new permissions with --fork.`
    );
  }
  return response;
}

/** Codex's limit on a goal's objective, counted in characters (Unicode code points) as Codex counts them. */
export const GOAL_OBJECTIVE_MAX_CHARS = 4000;

/** Throws when `objective` is longer than Codex accepts for a goal, before anything is started for it. */
export function checkGoalObjective(objective) {
  const length = [...String(objective ?? "")].length;
  if (length > GOAL_OBJECTIVE_MAX_CHARS) {
    throw new Error(
      `A goal's objective can be at most 4,000 characters, and this one has ${length.toLocaleString("en-US")}. Shorten it, or put the details in a file the objective names.`
    );
  }
}

// A successful interrupt request acknowledges the request only. A goal can also be rejected
// after its first turn has already ended. Never interrupt another turn found by a later lookup.
async function stopRejectedGoalTurn(client, state, started, jobId) {
  const threadId = state.threadId;
  const observedTurn = (method, id = null) => state.bufferedNotifications.find((event) =>
    event.method === method && event.params?.threadId === threadId && (!id || event.params.turn?.id === id)
  )?.params.turn;
  const turnId = started?.id ?? observedTurn("turn/started")?.id;
  const target = `${jobId ? `Job ${jobId}, ` : ""}thread ${threadId}, turn ${turnId ?? "(unknown)"}`;
  if (!turnId) {
    return `${target}. Could not identify the turn to interrupt. Check the thread before retrying.`;
  }
  const ended = observedTurn("turn/completed", turnId) ?? started;
  if (TERMINAL_TURN_STATUSES.has(ended?.status)) {
    return `${target} already ended (${ended.status}). Check its result before retrying.`;
  }
  let interrupt = "Interrupt requested.";
  try {
    await requestWithin(client, "turn/interrupt", { threadId, turnId }, 5000);
  } catch (error) {
    interrupt = `Interrupt request failed (${readableCodexErrorMessage(error)}).`;
  }
  const latest = observedTurn("turn/completed", turnId) ?? await readLatestTurn(client, threadId).catch(() => null);
  if (latest?.id === turnId && latest.status === "interrupted") {
    return `${target} was stopped. Run the task without --goal, or fix what the message names.`;
  }
  if (latest?.id === turnId && TERMINAL_TURN_STATUSES.has(latest.status)) {
    return `${target} ended (${latest.status}). Check its result before retrying.`;
  }
  const status = latest?.id === turnId && latest.status === "inProgress" ? "still running" : "status unknown";
  return `${target} (${status}). ${interrupt} Could not confirm that the turn stopped. Check the thread before retrying.`;
}

/**
 * The collaboration mode a task turn sets, or null to keep the thread's. `--plan` runs the turn in
 * Codex's plan mode, which explores without editing and answers with a proposed plan; the mode
 * stays on the thread, so a later run on it (a resume, or a fork of a planning job) sets the
 * default mode again unless it plans too. A mode's settings replace the turn's model and effort,
 * and a null effort would drop to the model's default, so they carry the run's own.
 */
function resolveCollaborationMode(threadResponse, { planMode, leavePlanMode, model, effort }) {
  const inPlanMode = threadResponse?.collaborationMode?.mode === "plan" || leavePlanMode;
  if (!planMode && !inPlanMode) {
    return null;
  }
  if (!model) {
    if (planMode) {
      throw new Error("Codex did not report the thread's model, which plan mode needs. Pass --model.");
    }
    return null;
  }
  return {
    mode: planMode ? "plan" : "default",
    settings: { model, reasoning_effort: effort ?? null, developer_instructions: null }
  };
}

export async function runAppServerTurn(cwd, options = {}) {
  const availability = getRunAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  let releaseRun = options.resumeThreadId ? claimThreadLock(options.resumeThreadId, "run") : null;
  const run = async (client) => {
    if (client.ownedRuntime) {
      // Recorded with the job, so /codex:ask, /codex:steer and /codex:cancel reach its turn here.
      emitProgress(options.onProgress, "The shared Codex runtime is busy with another job; this one runs in a runtime of its own.", null, {
        runtimeEndpoint: client.endpoint
      });
    }
    const prompt = options.prompt?.trim() || options.defaultPrompt || "";
    if (options.goal && prompt) {
      checkGoalObjective(prompt);
    }
    const runWarnings = [];
    const warn = (warning) => {
      runWarnings.push(warning);
      emitProgress(options.onProgress, `Warning: ${warning}`);
    };
    const catalog = await readModelCatalogForConfig(client, cwd);
    const modelRequest = { model: options.model, effort: options.effort, speed: options.speed };
    // A thread that is resumed or copied runs on the model it was left with unless the run names
    // one, so the effort and speed asked for are checked once Codex has said which model that is:
    // checked against the configured model, a combination the thread's model takes was refused.
    const checkAfterThread = Boolean((options.resumeThreadId || options.forkThreadId) && !options.model);
    let modelCheck = checkAfterThread
      ? { warnings: [], serviceTier: null, target: null, configured: catalog.configured }
      : checkModelRequestInCatalog(catalog, modelRequest);
    for (const warning of modelCheck.warnings) {
      emitProgress(options.onProgress, `Warning: ${warning}`);
    }
    let threadResponse;
    const resumedTurnIds = new Set();
    const legacyLogs = new Map();
    const permissions = options.permissions ? await resolvePermissionProfile(client, cwd, options.permissions) : null;
    // Auto-review lets Codex ask to go past its sandbox (network, .git, outside the workspace); a
    // reviewer agent approves or denies each request, since nobody can answer one mid-run here.
    const approvalOptions = options.autoReview ? { approvalPolicy: "on-request", approvalsReviewer: "auto_review" } : {};
    // Codex keeps its update_plan tool off unless the config turns it on. A task run turns it on,
    // so status can show how far Codex got, unless the user's config turns it off on purpose.
    const config = options.planTool && modelCheck.configured?.planTool !== false ? { "tools.update_plan.enabled": true } : null;

    if (options.forkThreadId) {
      emitProgress(options.onProgress, `Forking thread ${options.forkThreadId}.`, "starting");
      threadResponse = await forkThread(client, options.forkThreadId, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        permissions,
        ...approvalOptions,
        config,
        threadName: options.threadName ?? null
      });
    } else if (options.resumeThreadId) {
      // Codex can only stop all commands on a thread together. Check the owner while holding
      // the run lock, before resuming, clearing queued input or inheriting those commands.
      const heldElsewhere = new Set();
      // Resume can select a job recorded under an older path alias. Read its
      // turn ids too. The current broker cannot attest to an older broker's
      // kept commands, so never clear their ownership from here.
      const resumeJobs = () => {
        const jobs = listRuntimeJobs(cwd, undefined, { resumeThreadId: options.resumeThreadId });
        for (const job of jobs) {
          if (job.threadId === options.resumeThreadId && job.turnId && !Array.isArray(job.earlierTurnIds)
              && /^[\w-]+$/.test(job.id)) {
            // Resolve under the selected history, not a path supplied by a job.
            legacyLogs.set(path.join(resolveJobsDir(cwd), job.id + ".log"), job.turnId);
          }
        }
        return jobs;
      };
      const currentJobs = resumeJobs();
      const previousJobs = listAlternateWorkspaceStateDirs(cwd).flatMap((dir) =>
        withPinnedWorkspaceStateDir(cwd, dir, resumeJobs)
      );
      for (const job of [...currentJobs, ...previousJobs]) {
        if (job.threadId === options.resumeThreadId) {
          const earlier = Array.isArray(job.earlierTurnIds) ? job.earlierTurnIds : [];
          for (const id of [...earlier, job.turnId]) {
            if (typeof id === "string" && id) {
              resumedTurnIds.add(id);
            }
          }
        }
        if ((job.sessionId ?? null) === (options.sessionId ?? null)) {
          continue;
        }
        for (const held of job.keptProcessThreads ?? []) {
          if (job.threadId === options.resumeThreadId || held === options.resumeThreadId) {
            if (previousJobs.includes(job)) {
              throw new Error("Another session may still have running commands in a previous runtime. Check that session or use --fork.");
            }
            heldElsewhere.add(held);
          }
        }
      }
      if (heldElsewhere.size) {
        const kept = client.transport === "broker" && !client.ownedRuntime
          ? await listBackgroundTerminals(client, heldElsewhere).catch(() => null)
          : null;
        if (!kept || kept.length > 0) {
          const reason = kept ? "has running commands" : "may still have running commands";
          throw new Error(`Another session ${reason} on this thread. Use --fork to work in a copy, or resume after those commands stop.`);
        }
        for (const id of heldElsewhere) {
          releaseKeptThread(cwd, id);
        }
      }
      emitProgress(options.onProgress, `Resuming thread ${options.resumeThreadId}.`, "starting");
      // Codex starts what is queued on a thread as it loads the thread: turns this run did not
      // ask for, running alongside the one it is about to start.
      const releaseQueue = claimThreadLock(options.resumeThreadId, "queue");
      try {
        const leftover = await dropQueuedFollowUps(client, options.resumeThreadId, { beforeResume: true });
        if (leftover.length > 0) {
          warn(
            `Removed ${describeDroppedFollowUps(leftover)} that an earlier job left on this thread: Codex would have started ${leftover.length === 1 ? "it" : "them"} on its own as the thread was resumed. Send ${leftover.length === 1 ? "it" : "them"} again if still wanted.`
          );
        }
        threadResponse = await resumeThreadWithPermissions(client, options.resumeThreadId, cwd, {
          model: options.model,
          sandbox: options.sandbox,
          permissions,
          ...approvalOptions,
          config
        });
      } finally {
        releaseQueue();
      }
    } else {
      emitProgress(options.onProgress, "Starting Codex task thread.", "starting");
      threadResponse = await startThread(client, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        permissions,
        ...approvalOptions,
        config,
        ephemeral: options.persistThread ? false : true,
        threadName: options.persistThread ? options.threadName : options.threadName ?? null
      });
    }
    const threadId = threadResponse.thread.id;
    if (options.resumeThreadId && threadId !== options.resumeThreadId) {
      throw new Error(`Codex resumed thread ${threadId} instead of ${options.resumeThreadId}. Nothing was started.`);
    }
    if (legacyLogs.size) {
      await addResumedTurnIds(client, threadId, resumedTurnIds, legacyLogs, warn);
    }
    if (!options.resumeThreadId) {
      // A busy broker can force a second attempt with a newly created thread.
      releaseRun?.();
      releaseRun = claimThreadLock(threadId, "run");
    }
    if (checkAfterThread) {
      modelCheck = checkModelRequestInCatalog(catalog, { ...modelRequest, fallbackModel: threadResponse.model || null });
      for (const warning of modelCheck.warnings) {
        emitProgress(options.onProgress, `Warning: ${warning}`);
      }
    }
    // The thread reports the model and effort it resolved from the request and the user's config;
    // an effort passed to turn/start overrides the thread's for this turn.
    const model = threadResponse.model || options.model || null;
    const effort = options.effort ?? threadResponse.reasoningEffort ?? null;
    // A model can run on a faster tier by default; the label says so even without --speed.
    const serviceTier = modelCheck.serviceTier ?? null;
    const speed = serviceTier?.label ?? labelServiceTier(modelCheck.target, threadResponse.serviceTier ?? null);

    emitProgress(options.onProgress, `Thread ready (${threadId}).`, "starting", {
      threadId,
      model,
      effort,
      ...(speed ? { speed } : {})
    });

    if (!prompt) {
      throw new Error("A prompt is required for this Codex run.");
    }
    const sandboxPolicy = buildSandboxOverride(threadResponse.sandbox, {
      network: Boolean(options.network),
      writableRoots: options.writableRoots ?? []
    });

    const goal = options.goal ?? null;
    const collaborationMode = resolveCollaborationMode(threadResponse, {
      planMode: Boolean(options.planMode),
      leavePlanMode: Boolean(options.leavePlanMode),
      model,
      effort
    });
    // Shell redirection has no fileChange event. Keep this turn-local so a later read-only
    // rescue or a review does not inherit a thread-wide developer instruction.
    const trackEdits = options.trackEdits && threadResponse.sandbox?.type !== "readOnly"
      && (threadResponse.activePermissionProfile?.id ?? permissions) !== ":read-only";
    const taskInput = buildTurnInput(prompt, options.images ?? []);
    if (trackEdits) {
      taskInput.push({
        type: "text",
        text: "\n\n[Codex companion undo] For requested text edits, use the native apply_patch tool (including Add File for new files) "
          + "instead of shell writes or scripts so the editor reports the changes for undo. Respect explicit editing requirements. "
          + "If another method is required, identify those paths when the requested output allows it.",
        text_elements: []
      });
    }
    let acceptedGoal = null;
    let requestedTurnId = null;
    const turnState = await captureTurn(
      client,
      threadId,
      async (state) => {
        // The worker and broker must reject the same replays from earlier jobs.
        if (resumedTurnIds.size) {
          state.earlierTurnIds = resumedTurnIds;
          if (client.transport === "broker") {
            client.notify(RESUMED_TURNS_NOTIFICATION, { threadId, turnIds: [...resumedTurnIds] });
          }
        }
        // The first turn carries the run's overrides (model, effort, sandbox), which later turns
        // keep. A goal set while that turn runs takes it over, and Codex keeps starting turns
        // until it marks the goal complete or blocked, or the token budget runs out.
        const response = await client.request("turn/start", {
          threadId,
          input: taskInput,
          model: options.model ?? null,
          effort: options.effort ?? null,
          // Like model and effort, a summary level asked for here stays for the turns after it.
          ...(options.reasoningSummary ? { summary: options.reasoningSummary } : {}),
          ...(sandboxPolicy ? { sandboxPolicy } : {}),
          // A goal's later turns start on their own, so its tier has to stay on the thread.
          ...(serviceTier ? (goal ? { serviceTier: serviceTier.id } : { serviceTierForTurn: serviceTier.id }) : {}),
          ...(collaborationMode ? { collaborationMode } : {}),
          outputSchema: options.outputSchema ?? null
        });
        requestedTurnId = response.turn?.id ?? null;
        if (requestedTurnId) {
          // The response can be the only record of the first turn if its start notice was lost.
          state.onProgress?.({ message: "", phase: null, threadId, turnId: requestedTurnId });
        }
        if (goal) {
          let goalSet;
          try {
            goalSet = await client.request("thread/goal/set", {
              threadId,
              objective: prompt,
              status: "active",
              ...(goal.tokenBudget ? { tokenBudget: goal.tokenBudget } : {}),
              origin: "user"
            });
          } catch (error) {
            // The turn has started without its goal: left alone it would run as a plain task
            // nobody follows, since this run ends here.
            const outcome = await stopRejectedGoalTurn(client, state, response.turn, options.jobId);
            throw new Error(
              `Codex did not accept the goal (${readableCodexErrorMessage(error)}). ${outcome}`,
              { cause: error }
            );
          }
          acceptedGoal = goalSet?.goal ?? { objective: prompt, status: "active", tokenBudget: goal.tokenBudget ?? null };
          emitProgress(
            options.onProgress,
            `Goal set${goal.tokenBudget ? ` with a budget of ${goal.tokenBudget} tokens` : ""}.`,
            null,
            { goal: { objective: prompt, status: "active", tokenBudget: goal.tokenBudget ?? null, tokensUsed: 0, timeUsedSeconds: 0 } }
          );
        }
        return response;
      },
      {
        onProgress: options.onProgress,
        goalMode: Boolean(goal),
        threadSettings: { model, effort, speed },
        // The first turn can end before Codex's notice that the goal is active is read (a short
        // turn, or a goal Codex took a moment to accept): what happened meanwhile is read only
        // after this, so that turn's end is seen as the goal's first turn, not as the run's end.
        onResponse: (_response, state) => {
          if (acceptedGoal) {
            recordGoal(state, acceptedGoal);
          }
        }
      }
    );
    if (goal) {
      try {
        const latest = await client.request("thread/goal/get", { threadId });
        if (latest?.goal) {
          turnState.goal = normalizeGoal(latest.goal);
        }
      } catch {
        // The last goal update is enough.
      }
    }
    // A message still queued when the run ends (its turn was interrupted, or Codex never started
    // it) would start as a turn of its own the next time the thread is resumed.
    const droppedFollowUps = turnState.finalTurn ? await dropQueuedFollowUps(client, threadId, { timeoutMs: 1000 }) : [];
    if (droppedFollowUps.length > 0) {
      emitProgress(options.onProgress, `Removed ${describeDroppedFollowUps(droppedFollowUps)} that Codex had not started when the run ended.`);
    }
    const settled = turnState.finalTurn
      ? await settleBackgroundTerminals(client, [...turnState.threadIds], { keep: Boolean(options.keepProcesses) })
      : null;
    const backgroundProcesses = settled ? { stopped: settled.stopped, running: settled.running } : null;
    if (backgroundProcesses?.stopped.length) {
      emitProgress(
        options.onProgress,
        `Stopped ${backgroundProcesses.stopped.length} background process${backgroundProcesses.stopped.length === 1 ? "" : "es"} Codex left running.`
      );
    }

    return {
      status: buildResultStatus(turnState),
      threadId,
      turnId: turnState.turnId,
      // Settings changed by /codex:steer while the job ran are the ones it ends with.
      ...applySettingsChange({
        ...turnState.threadSettings,
        model: turnState.modelReroute?.toModel ?? turnState.threadSettings.model
      }, turnState.settingsChange),
      tokenUsage: summarizeTokenUsage(turnState),
      // The settings /codex:steer left for the thread's next turns, when this run's last turn kept its own.
      nextTurnSettings: turnState.nextTurnSettings ? describeChangedSettings(turnState.nextTurnSettings).job : null,
      warnings: collectRunWarnings(modelCheck.warnings, runWarnings, client.warnings),
      droppedFollowUps,
      autoReviews: turnState.autoReviews,
      questions: turnState.questions,
      proposedPlan: turnState.proposedPlan,
      backgroundProcesses,
      // The threads whose commands --keep-processes left running in the shared runtime.
      keptProcessThreads: settled?.keptThreadIds ?? [],
      goal: turnState.goal,
      goalTurns: turnState.goalMode ? turnState.goalTurnCount : null,
      followUpTurns: turnState.followUpTurns,
      hookRuns: turnState.hookRuns,
      compactions: turnState.compactions,
      // The profile Codex says the thread runs with, which is the one asked for unless Codex names another.
      permissions: permissions ? threadResponse.activePermissionProfile?.id ?? permissions : null,
      // A structured answer is the last message alone; any other answer includes the parts sent ahead of it.
      finalMessage: options.outputSchema ? turnState.lastAgentMessage : composeTurnAnswer(turnState),
      // What an earlier turn of the run answered, for a last turn that ended without an answer.
      earlierMessage: turnState.earlierAnswer,
      reasoningSummary: turnState.reasoningSummary,
      turn: turnState.finalTurn,
      error: turnState.error,
      stderr: cleanCodexStderr(client.stderr),
      fileChanges: turnState.fileChanges,
      touchedFiles: collectTouchedFiles(turnState.fileChanges),
      fileChangeList: collectFileChangeList(turnState.fileChanges, cwd),
      turnDiff: joinTurnDiffs(turnState.turnDiffs),
      // A combined diff can include subagents or multiple turns. Only the task turn's
      // own patch can stand in for a missing fileChange notification.
      singleTaskPatch: Boolean(requestedTurnId && requestedTurnId === turnState.turnId
        && turnState.turnDiffs.size === 1 && turnState.turnDiffs.has(`${threadId}:${requestedTurnId}`)),
      commandExecutions: turnState.commandExecutions
    };
  };
  try {
    return await withAppServer(cwd, run, { ownRuntimeWhenBusy: true });
  } finally {
    releaseRun?.();
  }
}

/**
 * Archives Codex threads so they leave `codex resume`'s list (`codex unarchive` brings one back).
 * Returns `{ archived: [threadId], failed: [{ threadId, detail }] }`; one failure does not stop
 * the rest.
 */
export async function archiveCodexThreads(cwd, threadIds) {
  const { done, failed } = await requestForEachThread(cwd, threadIds, "thread/archive");
  return { archived: done, failed };
}

/**
 * Deletes Codex threads for good: they leave `codex resume` and Codex removes their history, so
 * `codex unarchive` cannot bring them back. Returns `{ deleted: [threadId], failed: [{ threadId, detail }] }`.
 */
export async function deleteCodexThreads(cwd, threadIds) {
  const { done, failed } = await requestForEachThread(cwd, threadIds, "thread/delete");
  return { deleted: done, failed };
}

async function requestForEachThread(cwd, threadIds, method) {
  // A resume can start after clear chose its candidates. Use the same lock until the
  // archive/delete RPC is finished, including a retry on a separate app server.
  const claims = new Map();
  const conflicts = [];
  try {
    for (const threadId of new Set((threadIds ?? []).filter(Boolean))) {
      try {
        claims.set(threadId, claimThreadLock(threadId, "run"));
      } catch (error) {
        conflicts.push({ threadId, detail: readableCodexErrorMessage(error) });
      }
    }
    const outcome = await requestForClaimedThreads(cwd, [...claims.keys()], method);
    outcome.failed.push(...conflicts);
    return outcome;
  } finally {
    for (const release of claims.values()) {
      release();
    }
  }
}

async function requestForClaimedThreads(cwd, unique, method) {
  const outcome = { done: [], failed: [] };
  if (unique.length === 0) {
    return outcome;
  }
  const availability = getCodexAvailability(cwd);
  if (!availability.available) {
    outcome.failed.push(...unique.map((threadId) => ({ threadId, detail: availability.detail })));
    return outcome;
  }
  // Only the Codex process that has a thread open may change it, and the threads of this
  // repository's recent runs stay open in its shared runtime: try there first. A runtime busy with
  // a running job's turn refuses, so the rest go to a one-off app-server of their own.
  let pending = unique;
  if (process.env[BROKER_ENDPOINT_ENV] || loadBrokerSession(cwd)?.endpoint) {
    pending = [];
    let client = null;
    try {
      client = await CodexAppServerClient.connect(cwd, { reuseExistingBroker: true });
      for (const [index, threadId] of unique.entries()) {
        try {
          await client.request(method, { threadId });
          outcome.done.push(threadId);
        } catch (error) {
          pending.push(threadId);
          if (isBrokerBusyError(error)) {
            pending.push(...unique.slice(index + 1));
            break;
          }
        }
      }
    } catch {
      pending = unique.filter((threadId) => !outcome.done.includes(threadId));
    } finally {
      await client?.close().catch(() => {});
    }
  }
  if (pending.length === 0) {
    return outcome;
  }
  await withDirectAppServer(cwd, async (client) => {
    for (const threadId of pending) {
      try {
        await client.request(method, { threadId });
        outcome.done.push(threadId);
      } catch (error) {
        const detail = readableCodexErrorMessage(error);
        outcome.failed.push({
          threadId,
          detail: /active writer/i.test(detail)
            ? `${detail} (another running Codex has it open, such as another Claude Code session's runtime or a \`codex\` window; close it and try again)`
            : detail
        });
      }
    }
  });
  return outcome;
}

const TASK_THREAD_SEARCH_MAX_PAGES = 25;

export async function findLatestTaskThread(cwd) {
  const availability = getRunAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }

  return withAppServer(cwd, async (client) => {
    // The search finds the words anywhere in a title, so a page can be full of threads that only
    // mention them while the plugin's own thread is on a later one.
    let cursor = null;
    for (let page = 0; page < TASK_THREAD_SEARCH_MAX_PAGES; page += 1) {
      const response = await client.request("thread/list", {
        cwd,
        limit: 20,
        sortKey: "updated_at",
        sourceKinds: ["appServer"],
        searchTerm: TASK_THREAD_PREFIX,
        ...(cursor ? { cursor } : {})
      });
      const match = (response?.data ?? []).find((thread) => typeof thread.name === "string" && thread.name.startsWith(TASK_THREAD_PREFIX));
      if (match) {
        return match;
      }
      cursor = typeof response?.nextCursor === "string" && response.nextCursor ? response.nextCursor : null;
      if (!cursor) {
        return null;
      }
    }
    throw new Error(`The Codex task thread search is incomplete after ${TASK_THREAD_SEARCH_MAX_PAGES} pages. Select a saved job with --resume <job-id> or --fork <job-id>.`);
  });
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt);
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage ?? "Codex did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  try {
    return {
      parsed: JSON.parse(rawOutput),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, TASK_THREAD_PREFIX };
