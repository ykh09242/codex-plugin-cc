/**
 * The file Claude Code keeps a plugin command's output in when the output did not come back in
 * the tool call that ran the command:
 *
 * - A command that runs longer than its call may wait is moved to the background. Its output goes
 *   to a file, and when the command ends Claude Code adds a closing line after a blank one:
 *   `[exited with code N]`, or `[killed]` when Claude Code stopped it.
 * - A result too long to show is saved to a file whole, with no closing line.
 *
 * Both hold the command's stdout and stderr together. The companion frames captured progress
 * lines so `command-output` can skip them without removing text quoted in the result. Only
 * `--wait` expects a closing line. It is a `node` command like the one that produced the file,
 * so whoever was allowed to run that may run this. Claude Code asks for approval of each part
 * of a shell loop with `tail`, `grep` and `sleep`.
 */
import fs from "node:fs";

// Match the blank separator and the complete closing line at the end of a Claude background file.
const CLOSING_LINE = /(?<=^|\n)\r?\n\[(?:exited with code (-?\d+)|killed)\]\r?\n(?![\s\S])/;
const PROGRESS_FRAME = "\u2063";
const PROGRESS_PREFIX = `${PROGRESS_FRAME}[codex] `;
// Long enough for any closing line, short enough to read on every look at a growing file.
const TAIL_BYTES = 128;

const UNSET_CALL_TIMEOUT_MS = 2 * 60 * 1000;
const CALL_MARGIN_MS = 20 * 1000;
const LONGEST_OUTPUT_WAIT_MS = 9 * 60 * 1000;
const INTERACTIVE_BACKGROUND_MS = 3 * 60 * 1000;

/**
 * How long one --wait takes at most. A Bash call that is given no timeout of its own may run for
 * BASH_DEFAULT_TIMEOUT_MS, two minutes unless the user set it, and a wait that outlasts its call
 * would be moved to the background like the command it waits for. So one wait ends well inside
 * that time whatever timeout its caller remembered to pass, and the caller runs it again.
 */
export function defaultOutputWaitMs(env = process.env) {
  const configured = Number(env.BASH_DEFAULT_TIMEOUT_MS);
  const callMs = Number.isFinite(configured) && configured > 0 ? configured : UNSET_CALL_TIMEOUT_MS;
  // A background agent in Claude Code can have its Bash command moved after
  // three minutes even when Bash was given a longer timeout. Keep the waiter
  // itself in the foreground. A shorter configured timeout still wins.
  const ceiling = env.CLAUDE_PID ? Math.min(callMs, INTERACTIVE_BACKGROUND_MS) : callMs;
  return Math.max(5000, Math.min(ceiling - CALL_MARGIN_MS, LONGEST_OUTPUT_WAIT_MS));
}

export const STILL_RUNNING_LINE = "Still running: the command has not exited yet. Run this again to keep waiting.";
export const STOPPED_LINE =
  "Claude Code stopped this command before Codex finished. Do not start it again; /codex:status shows what became of the job.";

/**
 * Splits what the file holds into the command's own output and the closing line: `exited` says
 * whether there is one, `exitCode` is its number, and `killed` is true for `[killed]`.
 */
export function parseCommandOutput(text) {
  const source = String(text ?? "");
  const match = CLOSING_LINE.exec(source);
  if (!match) {
    return { body: source, exited: false, exitCode: null, killed: false };
  }
  const killed = match[1] === undefined;
  return {
    body: source.slice(0, match.index),
    exited: true,
    exitCode: killed ? null : Number(match[1]),
    killed
  };
}

/** Each captured progress line stays readable even when Claude also prints it directly. */
export function formatCapturedProgress(message) {
  return message.split(/\r?\n/).map((line) => `${PROGRESS_PREFIX}${line}${PROGRESS_FRAME}\n`).join("");
}

/** Skip only framed progress. Keep the command's original answer, including its whitespace. */
export function withoutProgressLines(text) {
  return String(text ?? "")
    .split("\n")
    .filter((line) => !(line.startsWith(PROGRESS_PREFIX) && (line.endsWith(PROGRESS_FRAME) || line.endsWith(`${PROGRESS_FRAME}\r`))))
    .join("\n");
}

function readTail(file) {
  const descriptor = fs.openSync(file, "r");
  try {
    const { size } = fs.fstatSync(descriptor);
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(descriptor, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Whether Claude Code has written the closing line: the command is over. */
export function commandHasExited(file) {
  return parseCommandOutput(readTail(file)).exited;
}

/** Waits until the command is over; false when `timeoutMs` passed first. */
export async function waitForCommandExit(file, options = {}) {
  const timeoutMs = options.timeoutMs ?? defaultOutputWaitMs();
  const pollMs = options.pollMs ?? 1000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (commandHasExited(file)) {
      return true;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
  }
}

/** Known background files have a closing frame. Saved output is just the command's own text. */
export function renderCommandOutput(text, { background = true } = {}) {
  const { body, killed } = background ? parseCommandOutput(text) : { body: text, killed: false };
  const output = withoutProgressLines(body);
  return killed ? `${output}${output ? "\n" : ""}${STOPPED_LINE}\n` : output;
}
