#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import { loadBrokerSession } from "./lib/broker-lifecycle.mjs";
import { COMMAND_OPTIONS, commandUsageLines, renderUsage } from "./lib/command-options.mjs";
import {
    archiveCodexThreads,
    deleteCodexThreads,
    buildPersistentTaskThreadName,
    checkModelRequest,
    DEFAULT_CONTINUE_PROMPT,
    describeModelUpgrade,
    findCatalogModel,
    findLatestTaskThread,
    getCodexAuthStatus,
    getCodexAvailability,
    getRunAvailability,
    getSessionRuntimeStatus,
    importExternalAgentSession,
    interruptAppServerTurn,
    queueAppServerFollowUp,
    steerAppServerTurn,
    changeAppServerSettings,
    checkGoalObjective,
    manageQueuedFollowUps,
    askAppServerThread,
    noteUndoInThread,
    parseStructuredOutput,
    readableCodexErrorMessage,
    readCodexModelCatalog,
    readOutputSchema,
    runAppServerReview,
    runAppServerTurn,
    setUpWindowsSandbox
  } from "./lib/codex.mjs";
import { resolveClaudeSessionPath } from "./lib/claude-session-transfer.mjs";
import { STILL_RUNNING_LINE, defaultOutputWaitMs, renderCommandOutput, waitForCommandExit } from "./lib/command-output.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import {
  collectReviewContext,
  diffSnapshots,
  ensureGitRepository,
  getGitDirectories,
  resolveReviewTarget,
  snapshotPatch,
  snapshotWorkingTree
} from "./lib/git.mjs";
import { binaryAvailable, isProcessAlive, readPidNamespace, terminateJobWorker } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  findTaskRequestJobId,
  generateJobId,
  getConfig,
  listAlternateWorkspaceStateDirs,
  listJobs,
  listWorkspaceStateDirs,
  listWorkspaceStates,
  pinWorkspaceStateDir,
  resolveConfigRoot,
  resolveJobDiffFile,
  resolveJobUndoDir,
  setConfig,
  updateState,
  upsertJob,
  withPinnedWorkspaceStateDir,
  withStateLock,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildAllWorkspacesSnapshot,
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  clearFinishedJobs,
  findJobWorkspace,
  isStopGateJob,
  listJobsForTaskSource,
  readStoredJob,
  reconcileStaleJobs,
  resolveCancelableJob,
  resolveAskableJob,
  resolveTaskSourceJob,
  resolveResultJob,
  resolveUndoableJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import { adoptClaudeSession } from "./lib/claude-session.mjs";
import { applyUndo, planUndo, readUndoManifest, recordUndoSnapshot } from "./lib/undo.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  logJobAction,
  nowIso,
  pickFinishedJobFields,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderAllWorkspacesStatus,
  renderClearReport,
  renderCodexWarnings,
  renderNativeReviewResult,
  renderReviewResult,
  renderJobDiff,
  renderStoredJobResult,
  renderCancelReport,
  renderSteerReport,
  renderQueueReport,
  renderAskReport,
  renderUndoReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
// The longest `status --wait` waits when no --timeout-ms says; see defaultStatusWaitMs.
const LONGEST_DEFAULT_STATUS_WAIT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const VALID_SANDBOX_MODES = ["read-only", "workspace-write", "danger-full-access"];
// Shortcuts for models Codex has retired, so an old habit gets a pointer instead of a failed run.
const RETIRED_MODEL_ALIASES = new Map([
  [
    "spark",
    "`spark` stood for gpt-5.3-codex-spark, which Codex retired on 2026-09-14. Pass a current model instead, for example `--model gpt-6-luna` for a fast, inexpensive pass or leave --model out to use your Codex default."
  ]
]);
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function printUsage() {
  console.log(renderUsage());
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) {
    return null;
  }
  const normalized = String(model).trim();
  if (!normalized) {
    return null;
  }
  const retired = RETIRED_MODEL_ALIASES.get(normalized.toLowerCase());
  if (retired) {
    throw new Error(retired);
  }
  return normalized;
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (VALID_REASONING_EFFORTS.has(normalized)) {
    return normalized;
  }
  // Codex takes any effort a model advertises, beyond the levels it names itself. Only the shape
  // is checked here; ensureEffortOffered asks Codex whether a model lists the value.
  const custom = String(effort).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(custom)) {
    throw new Error(unsupportedEffortMessage(effort));
  }
  return custom;
}

function unsupportedEffortMessage(effort) {
  return `Unsupported reasoning effort "${effort}". Use one of: ${[...VALID_REASONING_EFFORTS].join(", ")}, or another level a model lists in /codex:setup.`;
}

/**
 * Stops at an effort that is neither one of Codex's named levels nor one a model in its catalog
 * advertises, before a job is queued for it. Which efforts the run's own model takes is checked
 * when the run starts. Without a catalog (another provider, an older Codex) Codex decides.
 */
async function ensureEffortOffered(cwd, effort) {
  if (!effort || VALID_REASONING_EFFORTS.has(effort)) {
    return;
  }
  const catalog = await readCodexModelCatalog(cwd);
  if (catalog.available && !catalog.incomplete && !catalog.models.some((model) => model.efforts.includes(effort))) {
    throw new Error(unsupportedEffortMessage(effort));
  }
}

/**
 * The Codex sandbox for a task. `--write` alone means workspace-write; `--sandbox` picks the mode
 * explicitly (danger-full-access also lets Codex write `.git` and reach the network).
 */
function resolveTaskSandbox({ write = false, sandbox = null } = {}) {
  if (sandbox == null) {
    return write ? "workspace-write" : "read-only";
  }
  const normalized = String(sandbox).trim().toLowerCase();
  if (!VALID_SANDBOX_MODES.includes(normalized)) {
    throw new Error(`Unsupported sandbox "${sandbox}". Use ${VALID_SANDBOX_MODES.join(", ")}.`);
  }
  if (write && normalized === "read-only") {
    throw new Error("--write lets Codex edit files, which --sandbox read-only does not allow. Drop one of them.");
  }
  return normalized;
}

/**
 * Checks the access flags that widen a task's sandbox: --network (network access), --allow-git
 * (write the repository's .git, to commit) and --auto-review (let a reviewer agent approve
 * Codex's requests to go further). Returns them as booleans.
 */
function resolveTaskAccess(sandbox, options) {
  const access = {
    network: Boolean(options.network),
    allowGit: Boolean(options["allow-git"]),
    autoReview: Boolean(options["auto-review"])
  };
  const requested = Object.entries({ "--network": access.network, "--allow-git": access.allowGit, "--auto-review": access.autoReview })
    .filter(([, on]) => on)
    .map(([flag]) => flag);
  if (sandbox === "danger-full-access" && requested.length > 0) {
    throw new Error(`--sandbox danger-full-access already lifts every restriction, so ${requested.join(" and ")} would change nothing. Drop one of them.`);
  }
  if (sandbox === "read-only" && access.allowGit) {
    throw new Error("--allow-git lets Codex write the repository's .git, which a read-only run cannot. Add --write or drop --allow-git.");
  }
  return access;
}

/**
 * `--permissions <profile>` runs the task under a Codex permission profile (a built-in such as
 * `:workspace`, or a `[permissions.<name>]` table of the user's config) instead of a sandbox mode.
 * The profile decides file and network access, so the flags that change the sandbox do not apply.
 */
function resolveTaskPermissions(options) {
  if (options.permissions == null) {
    return null;
  }
  const profile = String(options.permissions).trim();
  if (!profile) {
    throw new Error("--permissions takes a permission profile name, such as :workspace or one from your Codex config.");
  }
  if (options.sandbox != null) {
    throw new Error("--permissions picks a permission profile, which replaces the sandbox mode. Pass --permissions or --sandbox, not both.");
  }
  const sandboxFlags = ["network", "allow-git"].filter((flag) => options[flag]).map((flag) => `--${flag}`);
  if (sandboxFlags.length > 0) {
    throw new Error(`The permission profile decides network and .git access, so ${sandboxFlags.join(" and ")} would change nothing. Drop them or set them in the profile.`);
  }
  return profile;
}

/**
 * Whether a permission profile is Codex's built-in read-only one. Codex reserves the `:` prefix
 * for its own profiles, so a profile of the user's named `read-only` is a different one, which may
 * well allow edits.
 */
function isReadOnlyProfile(profile) {
  return profile === ":read-only";
}

/** `read-only` without the prefix: the user's own profile of that name if there is one, else the built-in. */
function mayBeReadOnlyProfile(profile) {
  return profile === ":read-only" || profile === "read-only";
}

/**
 * `--output-schema <file>` reads a JSON Schema that Codex's final answer must follow. Returns
 * `{ file, schema }` (the path as given, for status) or null.
 */
function resolveTaskOutputSchema(cwd, value) {
  if (value == null) {
    return null;
  }
  const file = String(value);
  let text;
  try {
    text = fs.readFileSync(path.resolve(cwd, file), "utf8");
  } catch {
    throw new Error(`--output-schema: no such file "${file}".`);
  }
  let schema;
  try {
    schema = JSON.parse(text);
  } catch (error) {
    throw new Error(`--output-schema: "${file}" is not valid JSON (${error.message}).`);
  }
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error(`--output-schema: "${file}" must hold a JSON Schema object.`);
  }
  return { file, schema };
}

/**
 * Codex's final answer under `--output-schema`, parsed. `error` is set only when a completed run
 * answered with something that is not JSON.
 */
function readStructuredOutput(result) {
  const text = typeof result.finalMessage === "string" ? result.finalMessage.trim() : "";
  // Tolerate an answer wrapped in a ```json fence.
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(text);
  const parsed = parseStructuredOutput(fenced ? fenced[1].trim() : text);
  if (parsed.parsed !== null) {
    return { value: parsed.parsed, error: null };
  }
  return { value: null, error: result.status === 0 && parsed.rawOutput ? parsed.parseError : null };
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/** `--image <file>` (repeatable): screenshots or mockups Codex gets with the prompt, as absolute paths. */
function resolveTaskImages(cwd, values) {
  const list = values == null ? [] : Array.isArray(values) ? values : [values];
  return list.map((value) => {
    const imagePath = path.resolve(cwd, String(value));
    if (!IMAGE_EXTENSIONS.has(path.extname(imagePath).toLowerCase())) {
      throw new Error(`--image takes a PNG, JPEG, GIF or WebP file; got "${value}".`);
    }
    let stat = null;
    try {
      stat = fs.statSync(imagePath);
    } catch {
      stat = null;
    }
    if (!stat?.isFile()) {
      throw new Error(`--image: no such file "${value}".`);
    }
    return imagePath;
  });
}

const REASONING_SUMMARIES = ["auto", "concise", "detailed", "none"];

/**
 * `--reasoning-summary` asks Codex for a summary of the model's reasoning at that level (or none),
 * for this turn and the ones after it; the result then shows it under Reasoning.
 */
function normalizeReasoningSummary(value) {
  if (value == null) {
    return null;
  }
  const summary = String(value).trim().toLowerCase();
  if (!REASONING_SUMMARIES.includes(summary)) {
    throw new Error(`Unsupported --reasoning-summary "${value}". Use one of: ${REASONING_SUMMARIES.join(", ")}.`);
  }
  return summary;
}

/**
 * `--speed standard` runs on Codex's default service tier; any other name (`fast`) is checked
 * against the tiers the model offers before the run starts.
 */
function normalizeSpeed(value) {
  if (value == null) {
    return null;
  }
  const speed = String(value).trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]*$/.test(speed)) {
    throw new Error(`--speed takes a speed name such as fast or standard; got "${value}".`);
  }
  return speed === "default" ? "standard" : speed;
}

/**
 * `--goal` turns the prompt into a Codex goal: Codex keeps starting turns until it marks the goal
 * complete or blocked. `--goal-budget <tokens>` caps the tokens it may spend and implies `--goal`.
 */
function resolveTaskGoal(options, prompt) {
  const rawBudget = options["goal-budget"];
  if (!options.goal && rawBudget == null) {
    return null;
  }
  let tokenBudget = null;
  if (rawBudget != null) {
    const text = String(rawBudget).trim().toLowerCase().replace(/[,_]/g, "");
    const match = /^(\d+(?:\.\d+)?)([km]?)$/.exec(text);
    const value = match ? Number(match[1]) * (match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1) : NaN;
    if (!Number.isFinite(value) || value < 1) {
      throw new Error(`--goal-budget takes a positive number of tokens, such as 200000, 200k or 1.5m; got "${rawBudget}".`);
    }
    tokenBudget = Math.round(value);
  }
  if (!String(prompt ?? "").trim()) {
    throw new Error("--goal needs an objective: say what Codex should achieve.");
  }
  // Codex refuses a longer objective, and by then the run's first turn has started.
  checkGoalObjective(String(prompt).trim());
  return { tokenBudget };
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

/**
 * Parses a subcommand's arguments with the options `COMMAND_OPTIONS` lists for it. A command that
 * takes no free text refuses an option it does not know and words beyond its job id: taken as
 * text, a mistyped `--dry-run` was dropped and the command went on to change things.
 */
function parseCommandInput(argv, command) {
  const config = COMMAND_OPTIONS[command];
  const usage = commandUsageLines(command).map((line) => `  /codex:${line}`).join("\n");
  const withUsage = (message) => (usage ? `${message}\nUsage:\n${usage}` : message);
  let parsed;
  try {
    parsed = parseArgs(normalizeArgv(argv), {
      ...config,
      aliasMap: {
        C: "cwd"
      }
    });
  } catch (error) {
    throw new Error(withUsage(error instanceof Error ? error.message : String(error)), { cause: error });
  }
  if (config.strict && parsed.positionals.length > config.maxPositionals) {
    const extra = parsed.positionals.slice(config.maxPositionals).join(" ");
    throw new Error(
      withUsage(
        config.maxPositionals === 0
          ? `/codex:${command} takes no text; got "${extra}".`
          : `/codex:${command} takes one job id; got "${extra}" as well.`
      )
    );
  }
  return parsed;
}

function warnAboutUnknownOptions(unknownOptions = [], treatedAs) {
  for (const token of unknownOptions) {
    process.stderr.write(`Warning: unrecognized option ${token}; it was passed to Codex as ${treatedAs}.\n`);
  }
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  // Don't cut a surrogate pair in half.
  return `${normalized.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/, "")}...`;
}

// Skip lines with no letters or digits, such as the "{" that opens a JSON body.
function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => /[\p{L}\p{N}]/u.test(value));
  return line ?? fallback;
}

/** The reason a Codex run failed, as one readable line, or null when it succeeded. */
function describeRunFailure(result, fallback) {
  if (result.status === 0) {
    return null;
  }
  return (
    readableCodexErrorMessage(result.error) ||
    firstMeaningfulLine(result.stderr, null) ||
    `${fallback} ended with status ${result.turn?.status ?? "failed"}.`
  );
}

/**
 * Warnings about the models the user has pinned (config.toml `model` and `review_model`, and the
 * review gate's model) that Codex no longer offers or is retiring.
 */
function describeConfiguredModelProblems(models, config) {
  if (!models?.available) {
    return [];
  }
  const pinned = [
    [models.configured?.model, "Your Codex config's `model`"],
    [models.configured?.reviewModel, "Your Codex config's `review_model`"],
    [config.stopReviewModel, "The review gate's model"]
  ];
  const warnings = [];
  for (const [model, label] of pinned) {
    if (!model) {
      continue;
    }
    const entry = findCatalogModel(models, model);
    if (!entry) {
      warnings.push(models.incomplete
        ? `${label} is ${model}. Codex returned an incomplete model list, so availability could not be verified.`
        : `${label} is ${model}, which Codex does not offer to this account.`);
      continue;
    }
    const upgrade = describeModelUpgrade(entry);
    if (upgrade) {
      warnings.push(`${label}: ${upgrade}`);
    }
  }
  return warnings;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd });
  const codexStatus = getCodexAvailability(cwd);
  const {
    rateLimits = null,
    models = null,
    mcpServers = null,
    permissionProfiles = null,
    windowsSandbox = null,
    hooks = null,
    features = null,
    ...authStatus
    // From the repository's root, where rescue runs start their threads: Codex reads a folder's
    // own `.codex` settings, and from a subfolder setup listed profiles a run there did not have.
  } = await getCodexAuthStatus(workspaceRoot, {
    includeRateLimits: true,
    includeModels: true,
    includeMcpServers: true,
    includePermissionProfiles: true,
    // Codex answers the question on every platform, but only Windows has this sandbox to set up.
    includeWindowsSandbox: process.platform === "win32",
    includeHooks: true,
    includeFeatures: true
  });
  const config = getConfig(workspaceRoot);
  const modelWarnings = describeConfiguredModelProblems(models, config);

  const nextSteps = [];
  if (!codexStatus.available) {
    nextSteps.push("Install Codex with `npm install -g @openai/codex`.");
  }
  if (codexStatus.available && !authStatus.loggedIn && authStatus.requiresOpenaiAuth) {
    nextSteps.push("Run `!codex login`.");
    nextSteps.push("If browser login is blocked, retry with `!codex login --device-auth` or `!codex login --with-api-key`.");
  }
  if (windowsSandbox?.status === "notConfigured" || windowsSandbox?.status === "updateRequired") {
    nextSteps.push(
      "Run `/codex:setup --windows-sandbox elevated` to set up the sandbox Codex runs commands in on Windows (approve the administrator prompt), or `--windows-sandbox unelevated` where administrator setup is blocked."
    );
  }
  for (const server of mcpServers?.servers ?? []) {
    if (server.state === "needsLogin") {
      nextSteps.push(`Run \`!codex mcp login ${server.name}\` to sign Codex in to the ${server.name} MCP server.`);
    }
  }
  const hooksOn = features?.plugin?.find((feature) => feature.name === "hooks")?.enabled !== false;
  if (hooksOn && (hooks?.hooks ?? []).some((hook) => hook.enabled && (hook.trust === "untrusted" || hook.trust === "modified"))) {
    nextSteps.push(
      "Review the Codex hooks waiting for review: run `codex` in a terminal and open `/hooks` (or Settings > Hooks in the Codex app). Codex skips them until you trust them, in rescue runs too, where nobody is asked."
    );
  }
  const goalsOff = features?.plugin?.find((feature) => feature.name === "goals" && !feature.enabled);
  if (goalsOff) {
    nextSteps.push(
      goalsOff.setByFolder
        ? "Set `goals = true` under `[features]` in this repository's Codex config (`.codex/config.toml`) to use `/codex:rescue --goal`; that file turns goals off here."
        : "Run `!codex features enable goals` to use `/codex:rescue --goal`; your Codex config turns goals off."
    );
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/codex:setup --enable-review-gate` to require a fresh review before stop.");
  }

  return {
    ready: nodeStatus.available && codexStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    codex: codexStatus,
    auth: authStatus,
    rateLimits,
    models,
    modelWarnings,
    mcpServers,
    permissionProfiles,
    windowsSandbox,
    hooks,
    features,
    sessionRuntime: getSessionRuntimeStatus(process.env, workspaceRoot),
    reviewGateEnabled: Boolean(config.stopReviewGate),
    reviewGate: {
      enabled: Boolean(config.stopReviewGate),
      model: config.stopReviewModel ?? null,
      effort: config.stopReviewEffort ?? null,
      maxBlocks: config.stopReviewMaxBlocks
    },
    actionsTaken,
    nextSteps
  };
}

function isDefaultKeyword(value) {
  return ["default", "none", "unset"].includes(String(value ?? "").trim().toLowerCase());
}

/**
 * `--windows-sandbox elevated|unelevated` has Codex set up its Windows sandbox; elsewhere there is
 * nothing to set up.
 */
function parseWindowsSandboxMode(value) {
  const mode = String(value ?? "").trim().toLowerCase();
  if (mode !== "elevated" && mode !== "unelevated") {
    throw new Error(`Invalid --windows-sandbox "${value}". Use elevated (asks for administrator approval) or unelevated.`);
  }
  if (process.platform !== "win32") {
    throw new Error(`--windows-sandbox sets up the sandbox Codex uses on Windows; this machine runs ${process.platform}.`);
  }
  return mode;
}

function parseMaxBlocks(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid --review-gate-max-blocks "${value}". Use a whole number; 0 turns the cap off.`);
  }
  return Number(text);
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, "setup");

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const configRoot = resolveConfigRoot(cwd);
  const scope =
    configRoot === resolveCommandWorkspace(options)
      ? configRoot
      : `${configRoot} (shared by every worktree of this repository)`;
  const actionsTaken = [];

  // Validate every value before writing any of them.
  const gateModel =
    options["review-gate-model"] === undefined
      ? undefined
      : isDefaultKeyword(options["review-gate-model"])
        ? null
        : normalizeRequestedModel(options["review-gate-model"]);
  const gateEffort =
    options["review-gate-effort"] === undefined
      ? undefined
      : isDefaultKeyword(options["review-gate-effort"])
        ? null
        : normalizeReasoningEffort(options["review-gate-effort"]);
  const maxBlocks =
    options["review-gate-max-blocks"] === undefined ? undefined : parseMaxBlocks(options["review-gate-max-blocks"]);
  const sandboxMode = options["windows-sandbox"] === undefined ? undefined : parseWindowsSandboxMode(options["windows-sandbox"]);
  await ensureEffortOffered(resolveCommandWorkspace(options), gateEffort);
  if (gateModel !== undefined || gateEffort !== undefined) {
    // Check the model and effort the gate ends up with against what Codex offers, so the gate
    // does not fail later: the one this command leaves alone still runs with the one it changes.
    const saved = getConfig(resolveCommandWorkspace(options));
    const finalModel = gateModel === undefined ? saved.stopReviewModel ?? null : gateModel;
    const finalEffort = gateEffort === undefined ? saved.stopReviewEffort ?? null : gateEffort;
    if (gateModel || finalEffort) {
      const catalog = await readCodexModelCatalog(resolveCommandWorkspace(options));
      try {
        checkModelRequest(catalog, {
          model: gateModel || null,
          effort: finalEffort,
          fallbackModel: finalModel ?? catalog.configured?.model ?? null
        });
      } catch (error) {
        if (gateEffort === undefined && finalEffort && /reasoning effort/.test(error?.message ?? "")) {
          throw new Error(
            `${error.message} The review gate is set to the ${finalEffort} reasoning effort, which this command would keep, so nothing was changed. Add --review-gate-effort <level>, or --review-gate-effort default.`,
            { cause: error }
          );
        }
        throw error;
      }
    }
  }

  if (options["enable-review-gate"]) {
    setConfig(configRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${scope}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(configRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${scope}.`);
  }
  if (gateModel !== undefined) {
    setConfig(configRoot, "stopReviewModel", gateModel);
    actionsTaken.push(gateModel ? `The review gate now reviews with ${gateModel}.` : "The review gate now uses the Codex default model.");
  }
  if (gateEffort !== undefined) {
    setConfig(configRoot, "stopReviewEffort", gateEffort);
    actionsTaken.push(
      gateEffort ? `The review gate now reviews with ${gateEffort} reasoning effort.` : "The review gate now uses the Codex default reasoning effort."
    );
  }
  if (maxBlocks !== undefined) {
    setConfig(configRoot, "stopReviewMaxBlocks", maxBlocks);
    actionsTaken.push(
      maxBlocks > 0
        ? `The review gate now lets Claude stop after ${maxBlocks} block(s) in a row.`
        : "The review gate now blocks without a cap."
    );
  }

  if (sandboxMode) {
    ensureCodexAvailable(cwd, { ownRuntime: true });
    const setup = await setUpWindowsSandbox(cwd, { mode: sandboxMode });
    if (!setup.success) {
      throw new Error(`Codex could not set up its ${sandboxMode} Windows sandbox: ${setup.error ?? "it gave no reason"}`);
    }
    actionsTaken.push(`Codex set up its ${sandboxMode} Windows sandbox.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function buildAdversarialReviewPrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "adversarial-review");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Adversarial Review",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureCodexAvailable(cwd, { ownRuntime = false } = {}) {
  const availability = ownRuntime ? getCodexAvailability(cwd) : getRunAvailability(cwd);
  if (!availability.available) {
    throw new Error("Codex CLI is not installed or is missing required runtime support. Install it with `npm install -g @openai/codex`, then rerun `/codex:setup`.");
  }
}

function buildNativeReviewTarget(target) {
  if (target.mode === "working-tree") {
    return { type: "uncommittedChanges" };
  }

  if (target.mode === "branch") {
    return { type: "baseBranch", branch: target.baseRef };
  }

  if (target.mode === "commit") {
    return { type: "commit", sha: target.commit, title: target.commitTitle ?? null };
  }

  return null;
}

function validateNativeReviewRequest(target, focusText) {
  if (focusText.trim()) {
    throw new Error(
      `\`/codex:review\` now maps directly to the built-in reviewer and does not support custom focus text. Retry with \`/codex:adversarial-review ${focusText.trim()}\` for focused review instructions.`
    );
  }

  const nativeTarget = buildNativeReviewTarget(target);
  if (!nativeTarget) {
    throw new Error("This `/codex:review` target is not supported by the built-in reviewer. Retry with `/codex:adversarial-review` for custom targeting.");
  }

  return nativeTarget;
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

const UNKNOWN_JOB_ERROR = /^No (finished |active )?job found for /;

/**
 * Runs a job lookup in this workspace, and when a job id is not found here, in the workspace that
 * recorded it, so a job id works from any repository.
 */
async function withJobWorkspace(cwd, reference, lookup) {
  let selected;
  try {
    selected = await lookup(cwd);
  } catch (error) {
    if (!reference || !UNKNOWN_JOB_ERROR.test(error instanceof Error ? error.message : "")) {
      throw error;
    }
    const other = findJobWorkspace(cwd, reference);
    if (!other) {
      throw error;
    }
    pinWorkspaceStateDir(other.workspaceRoot, other.stateDir);
    selected = await lookup(other.workspaceRoot);
  }
  // One command per process. Keep all subsequent reads, locks and writes
  // for this job in the history that actually owns it.
  if (selected.stateDir) pinWorkspaceStateDir(selected.workspaceRoot, selected.stateDir);
  return selected;
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

/**
 * The rescue thread `--fork` copies: this session's latest rescue job, even one still running, or
 * without a session the latest rescue thread Codex lists for the repository.
 */
function describeForkSource(job) {
  return { threadId: job.threadId, jobId: job.id, model: job.model ?? null, planMode: Boolean(job.planMode) };
}

async function resolveForkSource(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = listJobsForTaskSource(workspaceRoot).filter((job) => job.id !== options.excludeJobId);
  const source = filterJobsForCurrentClaudeSession(jobs).find((job) => job.jobClass === "task" && job.threadId && !isStopGateJob(job));
  if (source) {
    return describeForkSource(source);
  }
  if (getCurrentClaudeSessionId()) {
    return null;
  }
  const thread = await findLatestTaskThread(workspaceRoot);
  return thread ? { threadId: thread.id, jobId: null, model: null, planMode: false } : null;
}

// The review gate's own reviews run as tasks too, but they are not work to continue or copy.
function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        !isStopGateJob(job) &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

/**
 * How long `status --wait` waits when no --timeout-ms says. /codex:status runs the command while
 * the slash command loads, where Claude Code gives a command the Bash tool's default time: two
 * minutes unless BASH_DEFAULT_TIMEOUT_MS says otherwise. A wait that outlasts it is moved to the
 * background, or stopped where background tasks are off, and neither shows the user a status. So
 * the wait ends inside that time and reports a job that is still running. Where a command may run
 * for longer it takes four minutes at most, as it always did.
 */
function defaultStatusWaitMs(env = process.env) {
  return Math.min(LONGEST_DEFAULT_STATUS_WAIT_MS, defaultOutputWaitMs(env));
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || defaultStatusWaitMs());
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = listJobsForTaskSource(workspaceRoot).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find(
    (job) => job.jobClass === "task" && !isStopGateJob(job) && (job.status === "queued" || job.status === "running")
  );
  if (activeTask) {
    throw new Error(`Task ${activeTask.id} is still running. Use /codex:status before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    const source = resolveTaskSourceJob(workspaceRoot, trackedTask.id, { action: "resume", excludeJobId: options.excludeJobId });
    return { id: source.threadId, jobId: source.id };
  }

  if (sessionId) {
    return null;
  }

  return findLatestTaskThread(workspaceRoot);
}

/** The model, effort and token usage Codex reported for a run, as stored with its job. */
function runtimeFields(result) {
  return {
    model: result.model ?? null,
    effort: result.effort ?? null,
    ...(result.speed ? { speed: result.speed } : {}),
    tokenUsage: result.tokenUsage ?? null
  };
}

async function executeReviewRun(request) {
  ensureCodexAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  // The command already resolved it; finding it again cost a dozen git processes.
  const target =
    request.target ??
    resolveReviewTarget(request.cwd, {
      base: request.base,
      scope: request.scope,
      commit: request.commit
    });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  if (reviewName === "Review") {
    const reviewTarget = validateNativeReviewRequest(target, focusText);
    const result = await runAppServerReview(request.cwd, {
      target: reviewTarget,
      model: request.model,
      onProgress: request.onProgress
    });
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      sourceThreadId: result.sourceThreadId,
      ...runtimeFields(result),
      warnings: result.warnings ?? [],
      codex: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.reviewText,
        reasoning: result.reasoningSummary
      }
    };
    const rendered = `${renderNativeReviewResult(
      {
        status: result.status,
        stdout: result.reviewText,
        stderr: result.stderr
      },
      { reviewLabel: reviewName, targetLabel: target.label, reasoningSummary: result.reasoningSummary }
    )}${renderCodexWarnings(result.warnings)}`;

    const errorMessage = describeRunFailure(result, `Codex ${reviewName}`);
    return {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: result.turnId,
      ...runtimeFields(result),
      payload,
      rendered,
      errorMessage,
      summary: errorMessage ? shorten(errorMessage) : firstMeaningfulLine(result.reviewText, `${reviewName} completed.`),
      jobTitle: `Codex ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    };
  }

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildAdversarialReviewPrompt(context, focusText);
  const result = await runAppServerTurn(context.repoRoot, {
    prompt,
    model: request.model,
    effort: request.effort,
    sandbox: "read-only",
    outputSchema: readOutputSchema(REVIEW_SCHEMA),
    onProgress: request.onProgress
  });
  const errorMessage = describeRunFailure(result, `Codex ${reviewName}`);
  const parsed = parseStructuredOutput(result.finalMessage, {
    status: result.status,
    failureMessage: errorMessage ?? result.stderr
  });
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    ...runtimeFields(result),
    warnings: result.warnings ?? [],
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    codex: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    ...runtimeFields(result),
    payload,
    rendered: `${renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    })}${renderCodexWarnings(result.warnings)}`,
    errorMessage,
    summary: errorMessage
      ? shorten(errorMessage)
      : parsed.parsed?.summary ?? parsed.parseError ?? firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Codex ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}


/**
 * A patch is optional. A failed write must not lose the turn's answer or prevent an undo backup.
 */
function recordJobDiff(workspaceRoot, jobId, patch, warnings) {
  if (!jobId || !patch?.trim()) {
    return null;
  }
  try {
    const diffFile = resolveJobDiffFile(workspaceRoot, jobId);
    fs.writeFileSync(diffFile, patch, "utf8");
    return diffFile;
  } catch (error) {
    warnings.push(`Could not save the diff for ${jobId}: ${error.message}`);
    return null;
  }
}

/**
 * The repository paths Codex reported editing, spelled the way a snapshot names them. Codex lists
 * its edits relative to the folder it ran in, or in full when they are outside it.
 */
function reportedRepoPaths(fileChangeList, workspaceRoot, repoRoot) {
  const reportedPaths = new Set();
  const reportedMoves = new Map();
  const roots = [...new Set([repoRoot, realPathOrSelf(repoRoot)])];
  for (const entry of fileChangeList ?? []) {
    const moveSources = new Map();
    for (const file of [entry.path, entry.movedTo]) {
      if (!file) {
        continue;
      }
      const absolute = path.resolve(workspaceRoot, file);
      // The file may be gone; its folder still says where it was.
      const candidates = [absolute, path.join(realPathOrSelf(path.dirname(absolute)), path.basename(absolute))];
      for (const root of roots) {
        for (const candidate of candidates) {
          const relative = path.relative(root, candidate);
          if (relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
            const name = relative.split(path.sep).join("/");
            reportedPaths.add(name);
            if (file === entry.path) {
              moveSources.set(root, name);
            } else if (moveSources.has(root)) {
              reportedMoves.set(name, moveSources.get(root));
            }
          }
        }
      }
    }
  }
  return { reportedPaths, reportedMoves };
}

function realPathOrSelf(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

/**
 * Compares the working tree with the snapshot taken before the run and saves the patch next to the
 * job, for `/codex:result --diff`, and the earlier version of the changed files, for `/codex:undo`,
 * which also needs to know which of them Codex reported editing (`fileChangeList`).
 * The turn's own patch helps distinguish other edits to the very same file.
 */
function recordWorkingTreeChanges(workspaceRoot, before, jobId, result, warnings) {
  if (!before) {
    return null;
  }
  let after;
  let changes;
  try {
    after = snapshotWorkingTree(workspaceRoot);
    changes = diffSnapshots(before, after);
  } catch (error) {
    warnings.push(`Could not compare the working tree for undo: ${error.message}`);
    return null;
  }
  if (!changes) {
    warnings.push("Could not compare the working tree. No undo backup was created.");
    return null;
  }
  let diffFile = null;
  let undoFile = null;
  if (changes.length > 0 && jobId) {
    try {
      undoFile = recordUndoSnapshot(before, after, resolveJobUndoDir(workspaceRoot, jobId), {
        ...reportedRepoPaths(result.fileChangeList, workspaceRoot, before.root),
        turnDiff: result.turnDiff,
        singleTaskPatch: result.singleTaskPatch
      });
      if (!undoFile) {
        warnings.push(`No undo backup was created for ${jobId}.`);
      }
    } catch (error) {
      warnings.push(`Could not save the undo backup for ${jobId}: ${error.message}`);
    }
    try {
      const patch = snapshotPatch(before, after);
      if (patch === null) {
        warnings.push(`Git could not produce the diff for ${jobId}.`);
      }
      diffFile = recordJobDiff(workspaceRoot, jobId, patch, warnings);
    } catch (error) {
      warnings.push(`Could not generate the diff for ${jobId}: ${error.message}`);
    }
  }
  const files = readUndoManifest(undoFile)?.files ?? [];
  const undoUnreported = files.filter((entry) => !entry.unsafeReason && entry.reported === false).map((entry) => entry.path);
  const undoUnverified = files.some((entry) => !entry.unsafeReason && entry.reported !== false && entry.patchVerified == null);
  return { root: before.root, changes, diffFile, undoFile, undoUnreported, undoUnverified };
}

/**
 * The working tree comparison decides what changed for files it can see; Codex's own list adds the
 * ones it cannot, such as ignored files and files outside the repository. Codex's order comes first.
 */
function mergeFileChanges(codexChanges, snapshotChanges) {
  const snapshotByPath = new Map(snapshotChanges.map((entry) => [entry.path, entry]));
  const merged = [];
  const seen = new Set();
  for (const entry of codexChanges ?? []) {
    const fromSnapshot = snapshotByPath.get(entry.path);
    const next = fromSnapshot ?? entry;
    if (!seen.has(next.path)) {
      seen.add(next.path);
      merged.push(next);
    }
  }
  for (const entry of snapshotChanges) {
    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      merged.push(entry);
    }
  }
  return merged;
}

/**
 * A task's answer: Codex's last message, and in plan mode the plan it proposed, which Codex sends
 * as its own item rather than in the message.
 */
function composeTaskOutput(result) {
  const message = typeof result.finalMessage === "string" ? result.finalMessage.trim() : "";
  const plan = typeof result.proposedPlan === "string" ? result.proposedPlan.trim() : "";
  if (!plan) {
    return typeof result.finalMessage === "string" ? result.finalMessage : "";
  }
  return message && !message.includes(plan) ? `${message}\n\n${plan}` : plan;
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureCodexAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeThreadId = null;
  if (request.resumeLast) {
    const sourceJob = request.sourceJob
      ? resolveTaskSourceJob(workspaceRoot, request.sourceJob, { action: "resume", excludeJobId: request.jobId })
      : null;
    const latestThread = sourceJob
      ? { id: sourceJob.threadId, jobId: sourceJob.id }
      : await resolveLatestTrackedTaskThread(workspaceRoot, {
          excludeJobId: request.jobId
        });
    if (!latestThread) {
      throw new Error("No previous Codex task thread was found for this repository.");
    }
    resumeThreadId = latestThread.id;
    if (request.jobId) {
      upsertJob(workspaceRoot, { id: request.jobId, resumedFrom: { jobId: latestThread.jobId ?? null, threadId: resumeThreadId } });
    }
  }

  let forkSource = null;
  if (request.fork) {
    forkSource = request.sourceJob
      ? describeForkSource(resolveTaskSourceJob(workspaceRoot, request.sourceJob, { action: "fork", excludeJobId: request.jobId }))
      : await resolveForkSource(workspaceRoot, { excludeJobId: request.jobId });
    if (!forkSource) {
      throw new Error("No previous Codex task thread was found for this repository to fork.");
    }
    if (request.jobId) {
      upsertJob(workspaceRoot, { id: request.jobId, forkedFrom: { jobId: forkSource.jobId, threadId: forkSource.threadId } });
    }
  }

  if (!request.prompt && !resumeThreadId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const access = request.access ?? {};
  const permissions = request.permissions ?? null;
  const sandbox = permissions ? null : request.sandbox ?? resolveTaskSandbox({ write: request.write });
  // Codex reports the edits it makes with its patch tool, not the ones its shell commands make, so
  // a run that can write compares the working tree before and after instead.
  // A profile named `read-only` without the prefix is only known to be the built-in one once
  // Codex has resolved it, so its run is snapshotted like one that can write.
  const readOnlyRequested = permissions ? isReadOnlyProfile(permissions) : sandbox === "read-only";
  const before = readOnlyRequested ? null : snapshotWorkingTree(workspaceRoot);
  const result = await runAppServerTurn(workspaceRoot, {
    jobId: request.jobId ?? null,
    sessionId: getCurrentClaudeSessionId(),
    resumeThreadId,
    forkThreadId: forkSource?.threadId ?? null,
    prompt: request.prompt,
    defaultPrompt: resumeThreadId ? DEFAULT_CONTINUE_PROMPT : "",
    // A fork keeps the model of the run it copies unless the request names another.
    model: request.model ?? forkSource?.model ?? null,
    effort: request.effort,
    network: Boolean(access.network),
    writableRoots: access.allowGit ? getGitDirectories(workspaceRoot) : [],
    autoReview: Boolean(access.autoReview),
    goal: request.goal ?? null,
    speed: request.speed ?? null,
    planMode: Boolean(request.plan),
    keepProcesses: Boolean(request.keepProcesses),
    images: request.images ?? [],
    permissions,
    outputSchema: request.outputSchema?.schema ?? null,
    reasoningSummary: request.reasoningSummary ?? null,
    // A fork starts outside plan mode; a fork of a planning job says so, since the copied history
    // still carries plan mode's instructions.
    leavePlanMode: Boolean(forkSource?.planMode && !request.plan),
    sandbox,
    onProgress: request.onProgress,
    planTool: true,
    trackEdits: Boolean(before && request.jobId && !request.plan),
    // A review gate's thread is a one-off check, not work to come back to: keep it out of the
    // threads `codex resume` and the latest-thread lookup list.
    persistThread: !taskMetadata.stopGate,
    threadName: resumeThreadId ? null : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  // What Codex ran with decides, not the name it was asked for.
  const readOnly = permissions ? isReadOnlyProfile(result.permissions ?? permissions) : sandbox === "read-only";
  const write = permissions ? !readOnly : Boolean(request.write);
  const warnings = [...(result.warnings ?? [])];
  const snapshot = recordWorkingTreeChanges(workspaceRoot, readOnly ? null : before, request.jobId, result, warnings);
  const codexDiffFile = snapshot || readOnly ? null : recordJobDiff(workspaceRoot, request.jobId, result.turnDiff, warnings);
  const diffFile = snapshot?.diffFile ?? codexDiffFile;
  const diffSource = snapshot?.diffFile ? "workingTree" : codexDiffFile ? "codex" : null;
  const fileChanges = snapshot ? mergeFileChanges(result.fileChangeList, snapshot.changes) : result.fileChangeList;
  const touchedFiles = snapshot
    ? [...new Set([...result.touchedFiles, ...snapshot.changes.flatMap((entry) => [entry.path, entry.movedTo].filter(Boolean).map((file) => path.join(snapshot.root, file)))])]
    : result.touchedFiles;

  const structured = request.outputSchema ? readStructuredOutput(result) : null;
  // Under --output-schema the answer is JSON; show it indented.
  const rawOutput = structured?.value != null ? JSON.stringify(structured.value, null, 2) : composeTaskOutput(result);
  // What an earlier turn of the run answered, when its last turn ended without an answer.
  const earlierOutput = !rawOutput.trim() && typeof result.earlierMessage === "string" ? result.earlierMessage.trim() : "";
  const errorMessage = describeRunFailure(result, taskMetadata.title);
  const failureMessage = errorMessage ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      earlierOutput,
      failed: result.status !== 0,
      failureMessage,
      reasoningSummary: result.reasoningSummary,
      fileChanges,
      diffFile,
      undoFile: snapshot?.undoFile ?? null,
      undoUnreported: snapshot?.undoUnreported ?? [],
      undoUnverified: snapshot?.undoUnverified ?? false,
      autoReviews: result.autoReviews,
      questions: result.questions ?? [],
      proposedPlan: Boolean(result.proposedPlan),
      backgroundProcesses: result.backgroundProcesses ?? null,
      hookRuns: result.hookRuns ?? [],
      compactions: result.compactions ?? 0,
      reasoningSummaryMode: request.reasoningSummary ?? null,
      structuredOutputError: structured?.error ?? null,
      goal: result.goal ?? null,
      goalTurns: result.goalTurns ?? null,
      droppedFollowUps: result.droppedFollowUps ?? [],
      nextTurnSettings: result.nextTurnSettings ?? null,
      warnings
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write
    }
  );
  const payload = {
    status: result.status,
    jobId: request.jobId,
    turnId: result.turnId ?? null,
    threadId: result.threadId,
    ...runtimeFields(result),
    rawOutput,
    ...(earlierOutput ? { earlierOutput } : {}),
    touchedFiles,
    fileChanges,
    diffFile,
    ...(diffSource ? { diffSource } : {}),
    ...(snapshot?.undoFile ? { undoFile: snapshot.undoFile } : {}),
    ...(snapshot?.undoUnreported?.length > 0 ? { undoUnreported: snapshot.undoUnreported } : {}),
    ...(snapshot?.undoUnverified ? { undoUnverified: true } : {}),
    autoReviews: result.autoReviews ?? [],
    questions: result.questions ?? [],
    ...(result.proposedPlan ? { proposedPlan: result.proposedPlan } : {}),
    ...(result.backgroundProcesses ? { backgroundProcesses: result.backgroundProcesses } : {}),
    ...(result.hookRuns?.length > 0 ? { hookRuns: result.hookRuns } : {}),
    ...(result.compactions > 0 ? { compactions: result.compactions } : {}),
    ...(structured ? { structuredOutput: structured.value, ...(structured.error ? { structuredOutputError: structured.error } : {}) } : {}),
    ...(result.goal ? { goal: result.goal, goalTurns: result.goalTurns } : {}),
    ...(result.permissions ? { permissions: result.permissions } : {}),
    ...(result.droppedFollowUps?.length > 0 ? { droppedFollowUps: result.droppedFollowUps } : {}),
    ...(result.nextTurnSettings ? { nextTurnSettings: result.nextTurnSettings } : {}),
    warnings,
    reasoningSummary: result.reasoningSummary,
    ...(request.reasoningSummary ? { reasoningSummaryMode: request.reasoningSummary } : {})
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    ...runtimeFields(result),
    keptProcessThreads: result.keptProcessThreads ?? [],
    payload,
    rendered,
    errorMessage,
    summary: errorMessage
      ? shorten(errorMessage)
      : shorten(firstMeaningfulLine(rawOutput, `${taskMetadata.title} finished.`), 160),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    write,
    ...(result.permissions ? { permissions: result.permissions } : {})
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Codex Review" : `Codex ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Codex Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn",
      stopGate: true
    };
  }

  const title = resumeLast ? "Codex Resume" : "Codex Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /codex:status ${payload.jobId} for progress, or change its course with /codex:steer ${payload.jobId} <message>.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") {
    return "adversarial-review";
  }
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, sandbox = null, access = {} }) {
  const grants = Object.entries(access ?? {})
    .filter(([, on]) => on)
    .map(([name]) => name);
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write,
    ...(sandbox ? { sandbox } : {}),
    ...(grants.length > 0 ? { access: grants } : {})
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? job.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  const turnHistory = {};
  return {
    logFile,
    turnHistory,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id, turnHistory)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write, sandbox, access = {}, { goal = null, plan = false, permissions = null, outputSchema = null } = {}) {
  const job = createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write,
    sandbox,
    access
  });
  const withSchema = outputSchema ? { ...job, outputSchema: outputSchema.file } : job;
  const withProfile = permissions ? { ...withSchema, permissions } : withSchema;
  const withMode = plan ? { ...withProfile, planMode: true } : withProfile;
  const withGate = taskMetadata.stopGate ? { ...withMode, stopGate: true } : withMode;
  // The objective is the prompt; Codex's own goal updates fill in the status and token counts.
  return goal ? { ...withGate, goal: { status: "pending", tokenBudget: goal.tokenBudget ?? null, tokensUsed: 0 } } : withGate;
}

function buildTaskRequest({ cwd, model, effort, prompt, write, sandbox, access, goal, speed, plan, keepProcesses, images, permissions, outputSchema, reasoningSummary, resumeLast, fork, sourceJob, jobId }) {
  return {
    cwd,
    model,
    effort,
    ...(speed ? { speed } : {}),
    prompt,
    write,
    sandbox,
    ...(access ? { access } : {}),
    ...(goal ? { goal } : {}),
    ...(plan ? { plan: true } : {}),
    ...(keepProcesses ? { keepProcesses: true } : {}),
    ...(images?.length ? { images } : {}),
    ...(permissions ? { permissions } : {}),
    ...(outputSchema ? { outputSchema } : {}),
    ...(reasoningSummary ? { reasoningSummary } : {}),
    ...(sourceJob ? { sourceJob } : {}),
    resumeLast,
    ...(fork ? { fork: true } : {}),
    jobId
  };
}

function renderTransferResult(payload) {
  const lead = payload.imported
    ? "Transferred the Claude session into a Codex thread with visible turn history."
    : payload.sourceChanged
      ? "Codex already has this Claude session from an earlier transfer and added nothing this time: the thread has the session as it was then, without what was said since."
      : "Codex already has this Claude session from an earlier transfer, so nothing new was imported.";
  const lines = [lead, `Codex session ID: ${payload.threadId}`, `Resume in Codex: ${payload.resumeCommand}`];
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  const sourcePath = resolveClaudeSessionPath(cwd, {
    source: options.source
  });
  const result = await importExternalAgentSession(cwd, { sourcePath });
  const payload = {
    threadId: result.threadId,
    resumeCommand: `codex resume ${result.threadId}`,
    sourcePath,
    sessionId: path.basename(sourcePath, ".jsonl"),
    imported: result.imported,
    ...(result.sourceChanged ? { sourceChanged: true } : {})
  };

  return {
    payload,
    rendered: renderTransferResult(payload)
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress, turnHistory } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  let registered = false;
  const execution = await runTrackedJob(job, () => {
    registered = true;
    // Write the real ID only after registration, before a long turn can be
    // interrupted. This line survives progress filtering and stays out of the stored answer.
    if (options.jobReceipt && !options.json) {
      process.stdout.write(`Codex job ID: ${job.id}\n`);
    }
    if (job.kind === "task" && process.env.CLAUDE_PID && !options.json) {
      progress(`Job ${job.id} is running. Check /codex:status ${job.id}.`);
    }
    return runner(progress);
  }, { logFile, turnHistory }).catch((error) => {
    // Even a lost connection can leave edits behind. Identify the registered
    // attempt for callers without changing stderr or the exit status.
    if (registered && job.kind === "task" && options.json) {
      let stored;
      try {
        stored = readStoredJob(job.workspaceRoot, job.id);
      } catch {
        // A concurrent recording failure must not mask the original error.
      }
      outputResult({
        status: 1,
        jobId: job.id,
        threadId: stored?.threadId ?? null,
        turnId: stored?.turnId ?? null,
        errorMessage: error instanceof Error ? error.message : String(error)
      }, true);
    }
    throw error;
  });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "codex-companion.mjs");
  const child = spawn(process.execPath, [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  // A failed start is reported through the missing pid; unheard, the error event would crash this.
  child.on("error", () => {});
  child.unref();
  return child;
}

function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  // Recorded before the worker starts: a worker that started first could miss its job, and the
  // queued record, written while it already ran, put it back to queued in the job list.
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: null,
    logFile,
    request
  };
  // Recovery discovers jobs from the index. Publish its launcher first so a
  // crash during either write is recoverable. A cancel cannot split the pair.
  const launcher = { pid: process.pid, pidNamespace: readPidNamespace() };
  withStateLock(job.workspaceRoot, () => {
    upsertJob(job.workspaceRoot, { ...queuedRecord, launcher });
    writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  });

  const child = spawnDetachedTaskWorker(cwd, job.id);
  if (child.pid) {
    // The job list knows the worker by its pid, so a worker that dies is found out; the worker
    // records it too, and a finished job keeps none.
    updateState(job.workspaceRoot, (state) => {
      const queued = state.jobs.find((entry) => entry.id === job.id);
      if (queued && queued.status === "queued" && !queued.pid) {
        queued.pid = child.pid;
      }
    });
  } else {
    const failure = { status: "failed", phase: "failed", errorMessage: "The background worker could not be started.", completedAt: nowIso() };
    updateState(job.workspaceRoot, (state) => {
      const queued = state.jobs.find((entry) => entry.id === job.id);
      if (queued?.status === "queued" && !queued.pid) {
        writeJobFile(job.workspaceRoot, job.id, { ...queuedRecord, ...failure });
        Object.assign(queued, failure, { updatedAt: failure.completedAt });
      }
    });
    throw new Error(failure.errorMessage);
  }

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const nativeReview = config.reviewName === "Review";
  const { options, positionals, unknownOptions } = parseCommandInput(argv, config.command);

  if (nativeReview && unknownOptions.length > 0) {
    throw new Error(
      `Unknown option ${unknownOptions[0]} for /codex:review. It accepts --base <ref>, --scope <auto|working-tree|branch>, --commit <ref>, --model <model>, --wait and --background.`
    );
  }
  warnAboutUnknownOptions(unknownOptions, "focus text");
  if (nativeReview && options.effort != null) {
    throw new Error(
      "`/codex:review` runs the built-in reviewer, which does not take --effort. Use `/codex:adversarial-review --effort <level>` to pick the reasoning effort."
    );
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  await ensureEffortOffered(workspaceRoot, effort);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope,
    commit: options.commit
  });

  config.validateRequest?.(target, focusText);
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        target,
        base: options.base,
        scope: options.scope,
        commit: options.commit,
        model,
        effort,
        focusText,
        reviewName: config.reviewName,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    command: "review",
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}

// Reserve a caller's attempt under the workspace lock before a worker can run.
// The first log creation is the claim. A lost index or a crash before the first
// JSON write must not allow another submission. The normal history cleanup
// removes these files together. Keep a fresh suffix even after history is cleared
// so an old notification can never name the replacement job.
function checkTaskRequest(root, key, asJson) {
  const previous = findTaskRequestJobId(root, key);
  if (!previous) {
    return;
  }
  if (asJson) {
    outputResult({ jobId: previous, duplicate: true }, true);
  }
  throw new Error(`This request ID was already used for ${previous}. No new task started. Check /codex:status ${previous} and /codex:result ${previous}.`);
}

async function handleTask(argv) {
  const { options, positionals, unknownOptions } = parseCommandInput(argv, "task");
  warnAboutUnknownOptions(unknownOptions, "prompt text");
  const requestIds = options["request-id"] ?? [];
  if (requestIds.length > 1) {
    throw new Error("Pass --request-id only once per task.");
  }
  const [requestId] = requestIds;
  if (requestId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(requestId)) {
    throw new Error("--request-id needs 1 to 128 letters, digits, dots, underscores or hyphens, starting with a letter or digit.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const key = requestId ? `task-r${createHash("sha256").update(requestId).digest("hex").slice(0, 24)}` : null;
  if (key) {
    // A retry may no longer have the original prompt file or a resumable source.
    withStateLock(workspaceRoot, () => checkTaskRequest(workspaceRoot, key, options.json));
  }
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  await ensureEffortOffered(workspaceRoot, effort);
  const speed = normalizeSpeed(options.speed);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  const fork = Boolean(options.fork);
  // `--resume <job-id>` and `--fork <job-id>` pick the rescue job to continue or copy instead of
  // the latest one; the id is the first word after them.
  const sourceJob = (resumeLast || fork) && TASK_JOB_REFERENCE.test(positionals[0] ?? "") ? positionals[0] : null;
  const prompt = readTaskPrompt(cwd, options, sourceJob ? positionals.slice(1) : positionals);
  const checkSource = () => resolveTaskSourceJob(workspaceRoot, sourceJob, { action: fork ? "fork" : "resume" });
  if (sourceJob && !key) {
    checkSource();
  }
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  if (fork && (resumeLast || fresh)) {
    throw new Error("Choose one of --fork, --resume/--resume-last and --fresh.");
  }
  if (fork && !prompt) {
    throw new Error("--fork needs a prompt: say what the copy of the thread should do.");
  }
  const permissions = resolveTaskPermissions(options);
  // With a permission profile the profile decides what Codex may write; --write changes nothing.
  const sandbox = permissions ? null : resolveTaskSandbox({ write: Boolean(options.write), sandbox: options.sandbox ?? null });
  // For `read-only` without the prefix this is a first guess, corrected once Codex has resolved the name.
  const write = permissions ? !mayBeReadOnlyProfile(permissions) : sandbox !== "read-only";
  const access = resolveTaskAccess(sandbox, options);
  const goal = resolveTaskGoal(options, prompt);
  const plan = Boolean(options.plan);
  const keepProcesses = Boolean(options["keep-processes"]);
  const images = resolveTaskImages(cwd, options.image);
  if (plan && goal) {
    throw new Error("--plan only plans, so it cannot work toward a --goal. Plan first, then resume with --goal.");
  }
  const reasoningSummary = normalizeReasoningSummary(options["reasoning-summary"]);
  const outputSchema = resolveTaskOutputSchema(cwd, options["output-schema"]);
  if (outputSchema && (plan || goal)) {
    throw new Error(`--output-schema shapes the answer of one turn, so it cannot be combined with ${plan ? "--plan" : "--goal"}.`);
  }
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast
  });

  if (options.background || requestId) {
    ensureCodexAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);
  }
  const job = buildTaskJob(workspaceRoot, taskMetadata, write, sandbox, access, { goal, plan, permissions, outputSchema });
  if (key) {
    withStateLock(workspaceRoot, () => {
      // Another process may have claimed the request while we validated the inputs.
      checkTaskRequest(workspaceRoot, key, options.json);
      if (sourceJob) {
        checkSource();
      }
      job.id = generateJobId(key);
      job.logFile = createJobLogFile(workspaceRoot, job.id, job.title);
    });
  }
  if (options.background) {
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      sandbox,
      access,
      goal,
      speed,
      plan,
      keepProcesses,
      images,
      permissions,
      outputSchema,
      reasoningSummary,
      resumeLast,
      fork,
      sourceJob,
      jobId: job.id
    });
    const { payload } = enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        sandbox,
        access,
        goal,
        speed,
        plan,
        keepProcesses,
        images,
        permissions,
        outputSchema,
        reasoningSummary,
        resumeLast,
        fork,
        sourceJob,
        jobId: job.id,
        onProgress: progress
      }),
    { json: options.json, jobReceipt: options["job-receipt"] }
  );
}

async function handleTransfer(argv) {
  const { options } = parseCommandInput(argv, "transfer");

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source
  });
  outputCommandResult(payload, rendered, options.json);
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, "task-worker");

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress, turnHistory } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );
  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    () =>
      executeTaskRun({
        ...request,
        onProgress: progress
      }),
    { logFile, turnHistory, requireQueued: true }
  );
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, "status");

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = await withJobWorkspace(cwd, reference, (lookupCwd) =>
      options.wait
        ? waitForSingleJobSnapshot(lookupCwd, reference, {
            timeoutMs: options["timeout-ms"],
            pollIntervalMs: options["poll-interval-ms"]
          })
        : buildSingleJobSnapshot(lookupCwd, reference)
    );
    // A wait that ends with the job still running is a report, not a failure. /codex:status runs
    // this command as the slash command's own shell line, where Claude Code takes a non-zero exit
    // for a failed command: it shows an error in place of the status, and Claude never sees it. A
    // script asks for --json, reads `waitTimedOut` there, and gets the exit status it always got.
    if (snapshot.waitTimedOut && options.json) {
      process.exitCode = 1;
    }
    outputCommandResult(
      snapshot,
      renderJobStatusReport(snapshot.job, {
        waitTimedOut: snapshot.waitTimedOut,
        timeoutMs: snapshot.timeoutMs
      }),
      options.json
    );
    return;
  }

  if (options.wait) {
    throw new Error("`status --wait` requires a job id.");
  }

  if (options["all-workspaces"]) {
    const snapshot = buildAllWorkspacesSnapshot({ all: options.all });
    outputCommandResult(snapshot, renderAllWorkspacesStatus(snapshot), options.json);
    return;
  }

  const report = buildStatusSnapshot(cwd, { all: options.all, includeElsewhere: true });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

async function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, "result");

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = await withJobWorkspace(cwd, reference, (lookupCwd) =>
    resolveResultJob(lookupCwd, reference)
  );
  const storedJob = readStoredJob(workspaceRoot, job.id);
  if (options.diff) {
    const diff = readJobDiff(storedJob);
    const diffSource = diff ? storedJob?.result?.diffSource ?? "workingTree" : null;
    outputCommandResult({ job, diff, diffSource }, renderJobDiff(job, diff, diffSource), options.json);
    return;
  }
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function readJobDiff(storedJob) {
  const diffFile = storedJob?.result?.diffFile ?? null;
  if (!diffFile || !fs.existsSync(diffFile)) {
    return null;
  }
  return fs.readFileSync(diffFile, "utf8");
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, "task-resume-candidate");

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(listJobsForTaskSource(workspaceRoot));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleClear(argv) {
  const { options, positionals } = parseCommandInput(argv, "clear");

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference && options["all-workspaces"]) {
    throw new Error("Pass either a job id or --all-workspaces to /codex:clear, not both.");
  }
  if (options["archive-threads"] && options["delete-threads"]) {
    throw new Error("Choose --archive-threads (reversible with `codex unarchive`) or --delete-threads (permanent), not both.");
  }

  let targets;
  if (options["all-workspaces"]) {
    targets = listWorkspaceStates();
  } else if (reference) {
    const target = findJobWorkspace(cwd, reference);
    if (!target) {
      throw new Error(`No job found for "${reference}". Run /codex:status --all-workspaces to list known jobs.`);
    }
    targets = [target];
  } else {
    const workspaceRoot = resolveCommandWorkspace(options);
    targets = listWorkspaceStateDirs(workspaceRoot).map((stateDir) => ({ workspaceRoot, stateDir, exists: true }));
  }

  const clear = ({ workspaceRoot, stateDir, exists }, extra) =>
    withPinnedWorkspaceStateDir(workspaceRoot, stateDir, () => clearFinishedJobs(workspaceRoot, {
      jobId: reference || null,
      // The settings and state of a folder that is gone have nothing left to serve.
      removeStateWhenEmpty: !exists,
      ...extra
    }));

  // Codex's threads go first, and the plugin's records after: a job whose thread could not be
  // archived or deleted stays in the list, so the same command finds it again.
  let archive = null;
  let deletion = null;
  const heldBack = targets.map(() => new Set());
  let plans = null;
  if (options["archive-threads"] || options["delete-threads"]) {
    plans = targets.map((target) => clear(target, { dryRun: true }));
    const keptThreads = new Set();
    const protectThreads = ({ workspaceRoot, stateDir }, remaining) => withPinnedWorkspaceStateDir(workspaceRoot, stateDir, () => {
      for (const job of remaining ?? reconcileStaleJobs(workspaceRoot, { dryRun: true })) {
        const active = isActiveJobStatus(job.status);
        // A worker may have saved its thread only in its own file. A live PID
        // precludes marking it finished, but its thread still needs protection.
        const threadId = job.threadId ?? (active ? readStoredJob(workspaceRoot, job.id)?.threadId : null);
        if (threadId) keptThreads.add(threadId);
        if (active && job.resumedFrom?.threadId) keptThreads.add(job.resumedFrom.threadId);
        if (active && job.forkedFrom?.threadId) keptThreads.add(job.forkedFrom.threadId);
      }
    });
    plans.forEach((plan, index) => protectThreads(targets[index], plan.remaining));
    if (reference) {
      const { workspaceRoot, stateDir } = targets[0];
      for (const dir of listAlternateWorkspaceStateDirs(workspaceRoot, stateDir)) {
        protectThreads({ workspaceRoot, stateDir: dir });
      }
    }
    const outcome = { done: [], failed: [], skipped: [] };
    const handled = new Set();
    for (const [index, plan] of plans.entries()) {
      // Only task threads persist in Codex; review threads are ephemeral and already gone.
      const candidates = [...new Set(plan.removed.filter((job) => job.jobClass === "task" && job.threadId).map((job) => job.threadId))];
      outcome.skipped.push(...candidates.filter((threadId) => keptThreads.has(threadId) && !outcome.skipped.includes(threadId)));
      const threadIds = candidates.filter((threadId) => !keptThreads.has(threadId) && !handled.has(threadId));
      for (const threadId of threadIds) {
        handled.add(threadId);
      }
      // A thread is open in the runtime of the repository that ran its job, and only that Codex
      // may archive or delete it: ask from there, not from where this command was typed.
      const threadCwd = targets[index].exists ? plan.workspaceRoot : cwd;
      if (targets[index].exists) pinWorkspaceStateDir(threadCwd, targets[index].stateDir);
      const result = options["delete-threads"]
        ? await deleteCodexThreads(threadCwd, threadIds)
        : await archiveCodexThreads(threadCwd, threadIds);
      outcome.done.push(...(result.deleted ?? result.archived));
      outcome.failed.push(...result.failed);
    }
    const failedThreads = new Set(outcome.failed.map((failure) => failure.threadId));
    for (const [index, plan] of plans.entries()) {
      for (const job of plan.removed) {
        if (job.threadId && failedThreads.has(job.threadId)) {
          heldBack[index].add(job.id);
        }
      }
    }
    if (options["delete-threads"]) {
      deletion = { deleted: outcome.done, failed: outcome.failed, skipped: outcome.skipped };
    } else {
      archive = { archived: outcome.done, failed: outcome.failed, skipped: outcome.skipped };
    }
  }

  const results = targets.map((target, index) =>
    clear(target, { holdBack: heldBack[index], plan: plans?.[index] })
  );

  const report = {
    jobId: reference || null,
    workspaces: results.map((result, index) => ({
      workspaceRoot: result.workspaceRoot,
      exists: targets[index].exists,
      removed: result.removed.map((job) => job.id),
      kept: result.kept.map((job) => job.id),
      ...(result.heldBack.length > 0 ? { retry: result.heldBack.map((job) => job.id) } : {}),
      stateRemoved: result.stateRemoved
    })),
    archive,
    ...(deletion ? { deletion } : {})
  };
  if ((archive && archive.failed.length > 0) || (deletion && deletion.failed.length > 0)) {
    process.exitCode = 1;
  }
  outputCommandResult(report, renderClearReport(report), options.json);
}

// Runtime connections can outlast a job. Test both records under the thread's
// queue lock before using a newer turn on behalf of the original job.
function jobControlOwner(workspaceRoot, job, existing) {
  return {
    workerPid: job.pid ?? existing.pid,
    workerNamespace: (job.worker ?? existing.worker)?.pidNamespace,
    isCurrent: () => {
      const indexed = listJobs(workspaceRoot).find((entry) => entry.id === job.id);
      const stored = readStoredJob(workspaceRoot, job.id);
      if (!indexed && !["completed", "failed"].includes(stored?.status)) {
        throw new Error(`Job ${job.id} disappeared. Check its status before retrying.`);
      }
      return isActiveJobStatus(indexed?.status) && (!stored || isActiveJobStatus(stored.status));
    }
  };
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, "cancel");

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job: selected } = await withJobWorkspace(cwd, reference, (lookupCwd) =>
    resolveCancelableJob(lookupCwd, reference, { env: process.env })
  );
  let job = selected;
  if (job.status === "queued") {
    // A worker can claim the job after lookup. Either stop the claim under
    // its lock, or cancel the actual worker with the identity it published.
    const stopped = withStateLock(workspaceRoot, () => {
      job = listJobs(workspaceRoot).find((entry) => entry.id === selected.id);
      if (!job) {
        throw new Error(`Job ${selected.id} disappeared during cancellation. Check its status before retrying.`);
      }
      if (job.status === "running") {
        return false;
      }
      finishCancellation(workspaceRoot, job, readStoredJob(workspaceRoot, job.id) ?? {}, options, {
        attempted: false, interrupted: false
      });
      return true;
    });
    if (stopped) return;
  }
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;

  // A job from another repository is interrupted from that repository when it still exists.
  const interruptCwd =
    workspaceRoot !== resolveWorkspaceRoot(cwd) && fs.existsSync(workspaceRoot) ? workspaceRoot : cwd;
  const pauseGoal = Boolean(job.goal ?? existing.goal ?? existing.request?.goal);
  const interruptSentAt = Date.now();
  const alreadyFinished = ["completed", "failed"].includes(existing.status);
  let releaseQueue;
  try {
    const interrupt = alreadyFinished ? { attempted: false, interrupted: false } : await interruptAppServerTurn(interruptCwd, {
      threadId,
      turnId,
      pauseGoal,
      stopBackground: true,
      endpoint: jobRuntimeEndpoint(job, existing),
      holdQueue: (release) => { releaseQueue = release; },
      ...jobControlOwner(workspaceRoot, job, existing)
    });
    if (interrupt.attempted) {
      logJobAction(
        job.logFile,
        interrupt.interrupted
          ? `Requested Codex turn interrupt for ${turnId} on ${threadId}.`
          : `Codex turn interrupt failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
      );
    }
    for (const text of interrupt.droppedFollowUps ?? []) {
      logJobAction(job.logFile, `Follow-up removed with the cancel, before Codex started it: ${text}`);
    }

    // A worker whose Codex runs in the shared broker may have started that broker, which other
    // jobs and commands still use: on Windows, end the worker without the processes below it.
    const sharedRuntime =
      interrupt.transport === "broker" || interrupt.transport === "owned" || Boolean(loadBrokerSession(interruptCwd)?.endpoint);
    // Only the worker is stopped. It often ends with its turn, while the interrupt above was on
    // its way, and its process id can be another process's by now.
    const workerStop = alreadyFinished || interrupt.inactive
      ? { attempted: false }
      : terminateJobWorker({ ...job, worker: job.worker ?? existing.worker }, { tree: !sharedRuntime });
    if (workerStop.attempted) {
      await waitForProcessExit(job.pid);
    }
    // A worker in another process namespace was not signalled. The job is cancelled all the same:
    // nothing else clears the record of such a job once its worker is gone. The report says what
    // was not done. With its turn interrupted the worker ends by itself; otherwise it may still run.
    // Its own last record leaves the cancel in place when its run then fails, as an interrupted run
    // does, and replaces it when the run completes after all (see runAsWorker).
    finishCancellation(workspaceRoot, job, existing, options, interrupt, interruptSentAt, Boolean(workerStop.elsewhere));
  } finally {
    releaseQueue?.();
  }
}

function finishCancellation(workspaceRoot, job, existing, options, interrupt, interruptSentAt = null, workerNotSignalled = false) {
  const droppedFollowUps = interrupt.droppedFollowUps ?? [];

  // The job may have finished while the interrupt was on its way: its worker then recorded the
  // result, which a cancel must not write over. Decide under the state lock, from what is stored
  // now and not from what this command read before it waited.
  // A turn this cancel interrupted ends as a failed run too, and the worker can record that
  // before it is stopped (it usually does on Windows): that failure is the cancel taking effect.
  const finishedOnItsOwn = (entry) => {
    if (entry?.status === "completed") {
      return true;
    }
    if (entry?.status !== "failed") {
      return false;
    }
    const recordedAt = Date.parse(entry.completedAt ?? "");
    return !interrupt.interrupted || (Number.isFinite(recordedAt) && recordedAt < interruptSentAt);
  };
  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };
  let finished = null;
  updateState(workspaceRoot, (state) => {
    const indexed = state.jobs.find((entry) => entry.id === job.id) ?? null;
    const stored = readStoredJob(workspaceRoot, job.id);
    const final = [stored, indexed].find(finishedOnItsOwn) ?? null;
    if (final) {
      finished = { ...job, ...(indexed ?? {}), status: final.status };
      if (indexed && indexed.status !== final.status) {
        // The worker wrote its job file and was stopped before it reached the index.
        Object.assign(indexed, pickFinishedJobFields(final, completedAt), { updatedAt: completedAt });
      }
      return;
    }
    // What a worker recorded of the interrupted run stays (its output so far, the files it
    // changed); the text it rendered for a failed run does not, since the job was cancelled.
    const { rendered: _rendered, ...kept } = stored ?? existing;
    writeJobFile(workspaceRoot, job.id, {
      ...kept,
      ...nextJob,
      cancelledAt: completedAt
    });
    if (indexed) {
      Object.assign(indexed, {
        status: "cancelled",
        phase: "cancelled",
        pid: null,
        errorMessage: "Cancelled by user.",
        completedAt,
        updatedAt: completedAt
      });
    }
  });

  if (finished) {
    logJobAction(job.logFile, `A cancel arrived as the job finished (${finished.status}); its result is kept.`);
    const payload = {
      jobId: job.id,
      status: finished.status,
      cancelled: false,
      title: job.title,
      turnInterruptAttempted: interrupt.attempted,
      turnInterrupted: interrupt.interrupted,
      backgroundStopped: Boolean(interrupt.backgroundStopped),
      ...(droppedFollowUps.length > 0 ? { droppedFollowUps } : {})
    };
    outputCommandResult(
      payload,
      renderCancelReport(finished, { finished: true, backgroundStopped: Boolean(interrupt.backgroundStopped), droppedFollowUps }),
      options.json
    );
    return;
  }

  logJobAction(job.logFile, "Cancelled by user.");
  const payload = {
    jobId: job.id,
    status: "cancelled",
    cancelled: true,
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted,
    backgroundStopped: Boolean(interrupt.backgroundStopped),
    ...(droppedFollowUps.length > 0 ? { droppedFollowUps } : {}),
    ...(workerNotSignalled ? { workerSignalled: false } : {})
  };
  if (interrupt.backgroundStopped) {
    logJobAction(job.logFile, "Stopped the background processes the job started.");
  }
  if (workerNotSignalled) {
    logJobAction(job.logFile, "The job's worker runs in another process namespace and was not signalled.");
  }

  outputCommandResult(
    payload,
    renderCancelReport(nextJob, {
      backgroundStopped: Boolean(interrupt.backgroundStopped),
      droppedFollowUps,
      workerNotSignalled,
      turnInterrupted: interrupt.interrupted
    }),
    options.json
  );
}

/**
 * The runtime a running job's turn is in when it is not the repository's shared one: a job that
 * started while the shared runtime was taken runs in a runtime of its own, and says where.
 */
function jobRuntimeEndpoint(job, stored) {
  return stored?.runtimeEndpoint ?? job?.runtimeEndpoint ?? null;
}

/** Waits a moment for a process that was just told to stop, so nothing it still writes comes after what is read next. */
async function waitForProcessExit(pid, timeoutMs = 2000) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Rescue job ids start with "task-"; any other first word belongs to the message.
const TASK_JOB_REFERENCE = /^task-[a-z0-9-]+$/i;
const ANY_JOB_REFERENCE = /^(task|review)-[a-z0-9-]+$/i;

async function handleAsk(argv) {
  const { options, positionals } = parseCommandInput(argv, "ask");
  const cwd = resolveCommandCwd(options);
  // A review's id is taken as a reference too, so the error can say why it cannot be asked.
  const reference = ANY_JOB_REFERENCE.test(positionals[0] ?? "") ? positionals[0] : "";
  const question = (reference ? positionals.slice(1) : positionals).join(" ").trim();
  if (!question) {
    throw new Error("Say what to ask Codex: /codex:ask [job-id] <question>.");
  }

  const { workspaceRoot, job } = await withJobWorkspace(cwd, reference, (lookupCwd) =>
    resolveAskableJob(lookupCwd, reference, { env: process.env })
  );
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const running = isActiveJobStatus(job.status);
  // The job's Codex runs in the broker of the repository that started it.
  const askCwd = workspaceRoot !== resolveWorkspaceRoot(cwd) && fs.existsSync(workspaceRoot) ? workspaceRoot : cwd;
  const answer = await askAppServerThread(askCwd, {
    threadId,
    question,
    running,
    endpoint: running ? jobRuntimeEndpoint(job, existing) : null
  });
  if (!answer.answered) {
    throw new Error(`Could not ask ${job.id}: ${answer.detail}`);
  }
  logJobAction(job.logFile, `Asked by user (not added to the thread): ${question}`);

  const payload = { jobId: job.id, threadId, turnId: answer.turnId, running, question, answer: answer.text };
  const elsewhere = workspaceRoot !== resolveWorkspaceRoot(cwd) ? workspaceRoot : null;
  outputCommandResult(payload, renderAskReport(job, question, answer.text, { running, workspaceRoot: elsewhere }), options.json);
}

/** Why a job has nothing `/codex:undo` can put back. */
function describeMissingUndo(job, storedJob) {
  const result = storedJob?.result ?? null;
  if (result?.diffSource === "codex") {
    return `${job.id} ran outside a Git repository, where the plugin keeps only the diff Codex reported, not the earlier version of the files, so it cannot be undone. /codex:result ${job.id} --diff shows what it changed.`;
  }
  if (result?.diffFile) {
    return `The plugin did not save the earlier version of the files ${job.id} changed (it may have run before /codex:undo existed), so it cannot be undone. /codex:result ${job.id} --diff shows what it changed.`;
  }
  return `${job.id} changed no files the plugin recorded. Only rescue runs that could write (--write) in a Git repository can be undone.`;
}

function describeUndoChange(entry) {
  return { path: entry.path, change: !entry.before ? "added" : !entry.after ? "deleted" : "modified" };
}

async function handleUndo(argv) {
  const { options, positionals } = parseCommandInput(argv, "undo");
  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = await withJobWorkspace(cwd, reference, (lookupCwd) =>
    resolveUndoableJob(lookupCwd, reference, { env: process.env, dryRun: Boolean(options["dry-run"]) })
  );
  const storedJob = readStoredJob(workspaceRoot, job.id) ?? {};
  const undoFile = storedJob.result?.undoFile ?? null;
  const manifest = readUndoManifest(undoFile);
  if (!manifest) {
    throw new Error(describeMissingUndo(job, storedJob));
  }

  const dryRun = Boolean(options["dry-run"]);
  const plan = planUndo(manifest, { all: Boolean(options.all), manifestFile: undoFile });
  const nothingLeft = Object.values(plan).every((entries) => entries.length === 0);
  let outcome = { restored: [], failed: [] };
  let thread = null;
  if (!dryRun && !nothingLeft) {
    outcome = applyUndo(undoFile, manifest, plan);
    if (outcome.restored.length > 0) {
      logJobAction(job.logFile, `Undone by user: ${outcome.restored.map((entry) => entry.path).join(", ")}`);
      // The job's Codex runs in the broker of the repository that started it.
      const noteCwd = workspaceRoot !== resolveWorkspaceRoot(cwd) && fs.existsSync(workspaceRoot) ? workspaceRoot : cwd;
      thread = await noteUndoInThread(noteCwd, {
        threadId: storedJob.threadId ?? job.threadId ?? null,
        restored: outcome.restored,
        leftAlone: [...plan.changedSince, ...plan.notRestorable, ...outcome.failed],
        notReported: plan.notReported
      });
    }
  }

  const report = { dryRun, nothingLeft, ...plan, restored: outcome.restored, failed: outcome.failed, thread };
  const payload = {
    jobId: job.id,
    dryRun,
    ...(dryRun ? { wouldRestore: plan.restore.map(describeUndoChange) } : { restored: outcome.restored.map(describeUndoChange) }),
    alreadyRestored: plan.unchanged.map((entry) => entry.path),
    changedSince: plan.changedSince.map((entry) => entry.path),
    notReported: plan.notReported.map((entry) => entry.path),
    notRestored: [...plan.notRestorable, ...outcome.failed].map((entry) => ({ path: entry.path, reason: entry.reason })),
    threadNoted: thread?.noted ?? false,
    ...(thread && !thread.noted ? { threadError: thread.detail } : {})
  };
  outputCommandResult(payload, renderUndoReport(job, report), options.json);
}

async function handleSteer(argv) {
  const { options, positionals } = parseCommandInput(argv, "steer");
  const queue = Boolean(options.queue);
  const model = normalizeRequestedModel(options.model);
  const effort = normalizeReasoningEffort(options.effort);
  const speed = normalizeSpeed(options.speed);
  const changesSettings = Boolean(model || effort || speed);
  const unqueue = options.unqueue === undefined ? null : String(options.unqueue).trim();
  const editTarget = options.edit === undefined ? null : String(options.edit).trim();
  const sendNow = options["send-now"] === undefined ? null : String(options["send-now"]).trim();
  const queueActions = [unqueue, editTarget, sendNow].filter((value) => value !== null).length;
  const managesQueue = Boolean(options.queued) || queueActions > 0;

  const cwd = resolveCommandCwd(options);
  const reference = TASK_JOB_REFERENCE.test(positionals[0] ?? "") ? positionals[0] : "";
  const message = (reference ? positionals.slice(1) : positionals).join(" ").trim();
  if (queueActions > 1) {
    throw new Error("Use one of --unqueue, --edit and --send-now at a time.");
  }
  if (managesQueue && (queue || changesSettings || (message && editTarget === null))) {
    throw new Error(
      "--queued, --unqueue, --edit and --send-now only manage queued messages; send new instructions with a /codex:steer of their own."
    );
  }
  if (unqueue === "" || sendNow === "") {
    throw new Error(`--${unqueue === "" ? "unqueue" : "send-now"} takes the number /codex:steer --queued shows for a message, or all.`);
  }
  if (editTarget !== null && editTarget.toLowerCase() === "all") {
    throw new Error("--edit changes one queued message; give the number /codex:steer --queued shows for it.");
  }
  if (editTarget !== null && (!editTarget || !message)) {
    throw new Error("--edit takes the number /codex:steer --queued shows for a message, followed by its new text: /codex:steer --edit 2 <message>.");
  }
  if (!message && !changesSettings && !managesQueue) {
    throw new Error(
      "Say what Codex should do differently: /codex:steer [job-id] <message>, or change its model, effort or speed with --model, --effort or --speed."
    );
  }
  if (queue && !message) {
    throw new Error("--queue needs a message: say what Codex should do in the turn it starts next.");
  }

  const { workspaceRoot, job } = await withJobWorkspace(cwd, reference, (lookupCwd) =>
    resolveCancelableJob(lookupCwd, reference, { env: process.env, action: "steer" })
  );
  if (job.jobClass !== "task") {
    throw new Error(`Job ${job.id} is a review; only rescue jobs take new instructions while they run.`);
  }
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const threadId = existing.threadId ?? job.threadId ?? null;
  const turnId = existing.turnId ?? job.turnId ?? null;
  const goal = Boolean(job.goal ?? existing.goal ?? existing.request?.goal);

  // The job's Codex runs in the broker of the repository that started it, or in a runtime of the
  // job's own when that broker was taken as it started.
  const steerCwd = workspaceRoot !== resolveWorkspaceRoot(cwd) && fs.existsSync(workspaceRoot) ? workspaceRoot : cwd;
  const endpoint = jobRuntimeEndpoint(job, existing);
  const owner = jobControlOwner(workspaceRoot, job, existing);
  if (queue && goal) {
    throw new Error(`Job ${job.id} is working toward a goal, which starts its own turns; steer it without --queue.`);
  }

  if (managesQueue) {
    const outcome = await manageQueuedFollowUps(steerCwd, {
      threadId,
      owner,
      drop: unqueue,
      edit: editTarget !== null ? { target: editTarget, message } : null,
      sendNow,
      endpoint
    });
    if (!outcome.ok) {
      const action = unqueue !== null ? "remove" : editTarget !== null ? "edit" : sendNow !== null ? "send" : "list";
      throw new Error(`Could not ${action} the queued messages of ${job.id}: ${outcome.detail}`);
    }
    for (const entry of outcome.dropped) {
      logJobAction(job.logFile, `Follow-up removed by user: ${entry.text}`);
    }
    if (outcome.edited) {
      logJobAction(job.logFile, `Follow-up edited by user: ${outcome.edited.previous} -> ${outcome.edited.text}`);
    }
    for (const entry of outcome.sent) {
      logJobAction(job.logFile, `Follow-up sent into the running turn by user: ${entry.text}`);
    }
    const payload = {
      jobId: job.id,
      threadId,
      queued: outcome.queued,
      ...(outcome.warning ? { warning: outcome.warning } : {}),
      ...(unqueue !== null ? { dropped: outcome.dropped } : {}),
      ...(editTarget !== null ? { edited: outcome.edited } : {}),
      ...(sendNow !== null ? { sent: outcome.sent } : {}),
      ...(outcome.gone?.length > 0 ? { gone: outcome.gone } : {})
    };
    outputCommandResult(
      payload,
      renderQueueReport(job, outcome, { dropping: unqueue !== null, editing: editTarget !== null, sending: sendNow !== null }),
      options.json
    );
    return;
  }

  // Settings change first, so a message sent with them already runs on them.
  let settings = null;
  if (changesSettings) {
    const change = await changeAppServerSettings(steerCwd, {
      threadId,
      owner,
      model,
      effort,
      speed,
      currentModel: existing.model ?? job.model ?? null,
      endpoint
    });
    if (!change.changed) {
      throw new Error(`Could not change the settings of ${job.id}: ${change.detail}`);
    }
    settings = {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(change.speed ? { speed: change.speed } : {}),
      runningTurn: change.runningTurn.applied ? "applied" : "notApplied",
      ...(change.runningTurn.detail ? { runningTurnDetail: change.runningTurn.detail } : {}),
      nextTurns: change.nextTurns.applied ? "applied" : "notApplied",
      ...(change.nextTurns.detail ? { nextTurnsDetail: change.nextTurns.detail } : {}),
      ...(change.warnings.length > 0 ? { warnings: change.warnings } : {})
    };
  }

  if (message) {
    // --queue waits for the current turn to end and has Codex start a new one with the message;
    // without it, Codex reads the message at its next step in the turn that is running.
    const steer = queue
      ? await queueAppServerFollowUp(steerCwd, { threadId, message, endpoint, owner })
      : await steerAppServerTurn(steerCwd, { threadId, turnId, message, endpoint, owner });
    if (!steer.sent) {
      const changed = settings ? " The settings change went through." : "";
      throw new Error(`Could not ${queue ? "queue" : "send"} the message to ${job.id}: ${steer.detail}${changed}`);
    }
    logJobAction(job.logFile, queue ? `Follow-up queued by user: ${message}` : `Steered by user: ${message}`);
  }

  const payload = {
    jobId: job.id,
    threadId,
    turnId,
    message: message || null,
    sent: Boolean(message),
    ...(queue ? { queued: true } : {}),
    ...(settings ? { settings } : {})
  };
  outputCommandResult(payload, renderSteerReport(job, message, { queued: queue, settings, goal }), options.json);
}

/**
 * Prints the output of a plugin command that Claude Code moved to the background, or whose result
 * it saved to a file, without the progress lines and the closing line; with --wait it first waits
 * for the command to end. The path is taken as it is given: splitting it like a slash command's
 * raw arguments would break one that has a space in it.
 */
async function handleCommandOutput(argv) {
  const { options, positionals } = parseArgs(argv, COMMAND_OPTIONS["command-output"]);
  if (positionals.length !== 1) {
    throw new Error("Give the one file Claude Code named for the command's output: command-output [--wait] <file>.");
  }
  const [file] = positionals;
  if (!fs.existsSync(file)) {
    throw new Error(`There is no file "${file}". Give the path as Claude Code wrote it for the command's output.`);
  }
  if (options.wait) {
    const timeoutMs = options["wait-ms"] == null ? defaultOutputWaitMs() : Number(options["wait-ms"]);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new Error(`--wait-ms takes a number of milliseconds; got "${options["wait-ms"]}".`);
    }
    if (!(await waitForCommandExit(file, { timeoutMs }))) {
      process.stdout.write(`${STILL_RUNNING_LINE}
`);
      return;
    }
  }
  process.stdout.write(renderCommandOutput(fs.readFileSync(file, "utf8"), { background: Boolean(options.wait) }));
}

const ARGS_ON_STDIN = "--args-stdin";

/**
 * The arguments of a subcommand. A command file that takes free text hands over what the user
 * typed on stdin, through a quoted heredoc (`steer --args-stdin <<'CODEX_ARGUMENTS'`): Claude Code
 * puts the typed text into the command line as it is, so between double quotes a backtick, a quote
 * or a `$` in it broke the command or changed the text. What comes on stdin is the one raw
 * argument string, as a slash command passes it, without the line end the heredoc adds.
 */
function resolveSubcommandArgv(argv) {
  if (argv.length !== 1 || argv[0] !== ARGS_ON_STDIN) {
    return argv;
  }
  return [readStdinIfPiped().replace(/\r?\n$/, "")];
}

async function main() {
  // Before anything reads them: the plugin's data folder, the session id and the transcript
  // path do not reach every shell a command can run in.
  adoptClaudeSession();
  const [subcommand, ...given] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }
  const argv = resolveSubcommandArgv(given);

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        command: "adversarial-review",
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "transfer":
      await handleTransfer(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      await handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    case "steer":
      await handleSteer(argv);
      break;
    case "ask":
      await handleAsk(argv);
      break;
    case "undo":
      await handleUndo(argv);
      break;
    case "clear":
      await handleClear(argv);
      break;
    case "command-output":
      await handleCommandOutput(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
