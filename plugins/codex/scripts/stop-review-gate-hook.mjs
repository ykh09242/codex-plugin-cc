#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { getRunAvailability } from "./lib/codex.mjs";
import { createTempDir, readStdinSync } from "./lib/fs.mjs";
import { getWorkingTreeFingerprint } from "./lib/git.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import { DEFAULT_STOP_REVIEW_MAX_BLOCKS, getConfig, getStopGateSession, updateStopGateSession } from "./lib/state.mjs";
import { reconcileStaleJobs, sortJobsNewestFirst } from "./lib/job-control.mjs";
import { SESSION_ID_ENV } from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";

const STOP_REVIEW_TIMEOUT_MS = 14 * 60 * 1000;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, "..");
const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";
// A running task is pointed out once per job in a session, not at every stop of a long run; this
// many of the session's jobs are remembered.
const MAX_NOTED_RUNNING_JOBS = 20;

function readHookInput() {
  const raw = readStdinSync().trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function emitDecision(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** For Claude Code's debug log only: what a hook that exits 0 writes to stderr reaches nobody. */
function logNote(message) {
  if (!message) {
    return;
  }
  process.stderr.write(`${message}\n`);
}

/** Tells the user something at a stop that goes through: Claude Code shows them a hook's `systemMessage`. */
function emitNotes(notes) {
  const text = notes.filter(Boolean).join(" ");
  if (text) {
    emitDecision({ systemMessage: text });
  }
}

/** Saves that a note was shown. One that could not be saved is shown again at a later stop. */
function rememberNotes(workspaceRoot, sessionKey, patch) {
  try {
    updateStopGateSession(workspaceRoot, sessionKey, patch);
  } catch (error) {
    logNote(`Could not save the stop gate's session record: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function filterJobsForCurrentSession(jobs, input = {}) {
  const sessionId = input.session_id || process.env[SESSION_ID_ENV] || null;
  if (!sessionId) {
    return jobs;
  }
  return jobs.filter((job) => job.sessionId === sessionId);
}

function buildStopReviewPrompt(input = {}) {
  const lastAssistantMessage = String(input.last_assistant_message ?? "").trim();
  const template = loadPromptTemplate(ROOT_DIR, "stop-review-gate");
  const claudeResponseBlock = lastAssistantMessage
    ? ["Previous Claude response:", lastAssistantMessage].join("\n")
    : "";
  return interpolateTemplate(template, {
    CLAUDE_RESPONSE_BLOCK: claudeResponseBlock
  });
}

function buildSetupNote(cwd) {
  const availability = getRunAvailability(cwd);
  if (availability.available) {
    return null;
  }

  const detail = availability.detail ? ` ${availability.detail}.` : "";
  return `Codex is not set up for the review gate.${detail} Run /codex:setup.`;
}

function parseStopReviewOutput(rawOutput) {
  const text = String(rawOutput ?? "").trim();
  if (!text) {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned no final output. Run /codex:review --wait manually or bypass the gate."
    };
  }

  const firstLine = text.split(/\r?\n/, 1)[0].trim();
  if (firstLine.startsWith("ALLOW:")) {
    return { ok: true, verdict: "allow", reason: null };
  }
  if (firstLine.startsWith("BLOCK:")) {
    const reason = firstLine.slice("BLOCK:".length).trim() || text;
    return {
      ok: false,
      verdict: "block",
      reason: `Codex stop-time review found issues that still need fixes before ending the session: ${reason}`
    };
  }

  return {
    ok: false,
    reason:
      "The stop-time Codex review task returned an unexpected answer. Run /codex:review --wait manually or bypass the gate."
  };
}

function buildStopReviewTaskArgs(promptFile, config = {}) {
  const args = ["task", "--json", "--prompt-file", promptFile];
  if (config.stopReviewModel) {
    args.push("--model", config.stopReviewModel);
  }
  if (config.stopReviewEffort) {
    args.push("--effort", config.stopReviewEffort);
  }
  return args;
}

function runStopReview(cwd, input = {}, config = {}) {
  const scriptPath = path.join(SCRIPT_DIR, "codex-companion.mjs");
  const prompt = buildStopReviewPrompt(input);
  const childEnv = {
    ...process.env,
    ...(input.session_id ? { [SESSION_ID_ENV]: input.session_id } : {})
  };
  // Pass the prompt through a file: a prompt this long as one argv entry gets the child killed
  // by some endpoint-security tools, and argv has length limits on every platform.
  const tempDir = createTempDir("codex-stop-review-");
  const promptFile = path.join(tempDir, "prompt.md");
  let result;
  try {
    fs.writeFileSync(promptFile, prompt, { encoding: "utf8", mode: 0o600 });
    result = spawnSync(process.execPath, [scriptPath, ...buildStopReviewTaskArgs(promptFile, config)], {
      cwd,
      env: childEnv,
      encoding: "utf8",
      timeout: STOP_REVIEW_TIMEOUT_MS
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  if (result.error?.code === "ETIMEDOUT") {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task timed out after 14 minutes. Run /codex:review --wait manually or bypass the gate."
    };
  }

  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      reason: detail
        ? `The stop-time Codex review task failed: ${detail}`
        : "The stop-time Codex review task failed. Run /codex:review --wait manually or bypass the gate."
    };
  }

  try {
    const payload = JSON.parse(result.stdout);
    return parseStopReviewOutput(payload?.rawOutput);
  } catch {
    return {
      ok: false,
      reason:
        "The stop-time Codex review task returned invalid JSON. Run /codex:review --wait manually or bypass the gate."
    };
  }
}

function main() {
  const input = readHookInput();
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const config = getConfig(workspaceRoot);
  const sessionKey = input.session_id || process.env[SESSION_ID_ENV] || "default";

  const jobs = sortJobsNewestFirst(filterJobsForCurrentSession(reconcileStaleJobs(workspaceRoot), input));
  const runningJob = jobs.find((job) => job.status === "queued" || job.status === "running");
  const runningTaskNote = runningJob
    ? `Codex task ${runningJob.id} is still running. Check /codex:status and use /codex:cancel ${runningJob.id} if you want to stop it before ending the session.`
    : null;

  // Most stops have neither a running task nor the gate, and then there is no record to read.
  const gateSession = runningJob || config.stopReviewGate ? getStopGateSession(workspaceRoot, sessionKey) : {};
  const notedJobs = Array.isArray(gateSession.notedRunningJobs) ? gateSession.notedRunningJobs : [];
  const unseenTaskNote = runningJob && !notedJobs.includes(runningJob.id) ? runningTaskNote : null;
  // Saved by every path below that shows the note.
  const noted = unseenTaskNote ? { notedRunningJobs: [...notedJobs, runningJob.id].slice(-MAX_NOTED_RUNNING_JOBS) } : {};

  if (!config.stopReviewGate) {
    if (unseenTaskNote) {
      rememberNotes(workspaceRoot, sessionKey, noted);
      emitNotes([unseenTaskNote]);
    }
    return;
  }

  const setupNote = buildSetupNote(cwd);
  if (setupNote) {
    // The gate lets every stop through until Codex works again, so the user has to hear of it:
    // once per reason, not at every stop.
    const unseenSetupNote = setupNote === gateSession.lastSetupNote ? null : setupNote;
    if (unseenSetupNote || unseenTaskNote) {
      rememberNotes(workspaceRoot, sessionKey, { ...noted, lastSetupNote: setupNote });
      emitNotes([unseenSetupNote, unseenTaskNote]);
    }
    return;
  }
  // Codex works again: if it stops working later, that is said anew.
  const setupWorks = gateSession.lastSetupNote ? { lastSetupNote: null } : {};

  // stop_hook_active is true while Claude keeps going because a stop hook blocked; a fresh user
  // turn starts the count again.
  const priorBlocks = input.stop_hook_active ? Number(gateSession.consecutiveBlocks) || 0 : 0;
  const fingerprint = getWorkingTreeFingerprint(cwd);

  if (fingerprint && fingerprint === gateSession.lastReviewedFingerprint) {
    updateStopGateSession(workspaceRoot, sessionKey, { ...noted, ...setupWorks, consecutiveBlocks: 0 });
    logNote("Codex stop-gate review skipped: nothing in the working tree changed since the last review.");
    emitNotes([unseenTaskNote]);
    return;
  }

  const review = runStopReview(cwd, input, config);
  const reviewed = review.verdict ? { lastReviewedFingerprint: fingerprint } : {};
  if (review.ok) {
    updateStopGateSession(workspaceRoot, sessionKey, { ...noted, ...setupWorks, ...reviewed, consecutiveBlocks: 0 });
    emitNotes([unseenTaskNote]);
    return;
  }

  const maxBlocks = normalizeMaxBlocks(config.stopReviewMaxBlocks);
  if (maxBlocks > 0 && priorBlocks >= maxBlocks) {
    updateStopGateSession(workspaceRoot, sessionKey, { ...noted, ...setupWorks, ...reviewed, consecutiveBlocks: 0 });
    emitNotes([
      `Codex stop gate already blocked ${maxBlocks} time(s) in a row, so this stop was allowed. Unresolved: ${review.reason} Run /codex:review to look again, or change the cap with /codex:setup --review-gate-max-blocks <n>.`,
      unseenTaskNote
    ]);
    return;
  }

  // The reason goes to Claude, which is told of the running task each time it is blocked.
  updateStopGateSession(workspaceRoot, sessionKey, { ...setupWorks, ...reviewed, consecutiveBlocks: priorBlocks + 1 });
  emitDecision({
    decision: "block",
    reason: runningTaskNote ? `${runningTaskNote} ${review.reason}` : review.reason
  });
}

function normalizeMaxBlocks(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_STOP_REVIEW_MAX_BLOCKS;
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
