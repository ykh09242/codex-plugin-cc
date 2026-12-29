// The output of a plugin command that Claude Code moved to the background or saved to a file.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT } from "./runtime-helpers.mjs";
import {
  STILL_RUNNING_LINE,
  STOPPED_LINE,
  commandHasExited,
  defaultOutputWaitMs,
  formatCapturedProgress,
  parseCommandOutput,
  renderCommandOutput,
  waitForCommandExit,
  withoutProgressLines
} from "../plugins/codex/scripts/lib/command-output.mjs";

// What Claude Code leaves in the file: stdout and stderr together, then a blank line and the
// closing line once the command has ended.
const ANSWER = "# Codex Result\n\n[codex] Turn started.\nIt is `done`.\n";
const RUNNING = `${formatCapturedProgress("Starting Codex task thread.\nTurn started.")}${ANSWER}`;
const DONE = `${RUNNING}\n[exited with code 0]\n`;

function writeOutput(text) {
  const file = path.join(makeTempDir(), "b1a2b3c4d.output");
  fs.writeFileSync(file, text);
  return file;
}

test("the closing line Claude Code adds is told apart from the command's own output", () => {
  assert.deepEqual(parseCommandOutput(DONE), { body: RUNNING, exited: true, exitCode: 0, killed: false });
  assert.deepEqual(parseCommandOutput(`boom\n\n[exited with code 1]\n`), { body: "boom\n", exited: true, exitCode: 1, killed: false });
  assert.deepEqual(parseCommandOutput(`half\n\n[killed]\n`), { body: "half\n", exited: true, exitCode: null, killed: true });
  // Windows line ends, and a closing line with nothing before it.
  assert.equal(parseCommandOutput("out\r\n\r\n[exited with code 0]\r\n").body, "out\r\n");
  assert.deepEqual(parseCommandOutput("\n[exited with code 0]\n"), { body: "", exited: true, exitCode: 0, killed: false });
  // A command still running has none, and neither has one that only mentions such a line.
  assert.equal(parseCommandOutput(RUNNING).exited, false);
  assert.equal(parseCommandOutput("[exited with code 0]\nand more\n").exited, false);
  assert.equal(parseCommandOutput("").exited, false);
  for (const body of [
    "example [exited with code 0]",
    "example [killed]\n",
    "example\n[killed]\n",
    "example\n\n[killed]",
    "example\n\n[exited with code 0]\n\n"
  ]) {
    assert.deepEqual(parseCommandOutput(body), { body, exited: false, exitCode: null, killed: false });
    assert.equal(commandHasExited(writeOutput(body)), false);
    assert.equal(renderCommandOutput(body), body);
  }
  const quoted = "example\n\n[killed]\n";
  assert.equal(parseCommandOutput(`${quoted}\n[exited with code 0]\n`).body, quoted);
});

test("only framed progress is removed, preserving quoted progress and answer whitespace", () => {
  assert.equal(withoutProgressLines(RUNNING), ANSWER);
  assert.equal(withoutProgressLines(formatCapturedProgress("only progress").replaceAll("\n", "\r\n")), "");
  const quoted = "\n[codex] only quoted\nsee [codex] here\n [codex] indented\n\n";
  assert.equal(withoutProgressLines(quoted), quoted);
  assert.equal(renderCommandOutput(DONE), ANSWER);
  assert.equal(renderCommandOutput(`${formatCapturedProgress("Starting.")}half\n\n[killed]\n`), `half\n\n${STOPPED_LINE}\n`);
  assert.equal(renderCommandOutput(`${formatCapturedProgress("Starting.")}\n[killed]\n`), `${STOPPED_LINE}\n`);
});

test("the companion's progress writer frames Claude captures but leaves terminal-style text readable", () => {
  const module = new URL("../plugins/codex/scripts/lib/tracked-jobs.mjs", import.meta.url).href;
  const args = ["--input-type=module", "-e", `
    import { createProgressReporter } from ${JSON.stringify(module)};
    createProgressReporter({ stderr: true })("First line\\nSecond line");
  `];
  const direct = run(process.execPath, args, {});
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stderr, "[codex] First line\nSecond line\n");
  const capture = run(process.execPath, args, { env: { ...process.env, CLAUDE_PID: "12345" } });
  assert.equal(capture.status, 0, capture.stderr);
  assert.equal(capture.stderr, formatCapturedProgress("First line\nSecond line"));
  assert.equal(renderCommandOutput(`${capture.stderr}${ANSWER}`, { background: false }), ANSWER);
});

test("one wait ends inside the time a Bash call may run without a timeout of its own", () => {
  assert.equal(defaultOutputWaitMs({}), 100000);
  assert.equal(defaultOutputWaitMs({ BASH_DEFAULT_TIMEOUT_MS: "600000" }), 540000);
  assert.equal(defaultOutputWaitMs({ BASH_DEFAULT_TIMEOUT_MS: "7200000" }), 540000);
  // An interactive background subagent can lose control of the waiter itself at 180s.
  assert.equal(defaultOutputWaitMs({ CLAUDE_PID: "123", BASH_DEFAULT_TIMEOUT_MS: "600000" }), 160000);
  assert.equal(defaultOutputWaitMs({ CLAUDE_PID: "123" }), 100000);
  assert.equal(defaultOutputWaitMs({ BASH_DEFAULT_TIMEOUT_MS: "15000" }), 5000);
  assert.equal(defaultOutputWaitMs({ BASH_DEFAULT_TIMEOUT_MS: "soon" }), 100000);
});

test("waiting ends when the closing line is written, or when its time is up", async () => {
  const file = writeOutput(RUNNING);
  assert.equal(commandHasExited(file), false);
  assert.equal(await waitForCommandExit(file, { timeoutMs: 120, pollMs: 20 }), false);

  setTimeout(() => fs.appendFileSync(file, "\n[exited with code 0]\n"), 150);
  const startedAt = Date.now();
  assert.equal(await waitForCommandExit(file, { timeoutMs: 10000, pollMs: 20 }), true);
  assert.ok(Date.now() - startedAt < 5000, "the wait ended with the command, not with its own time limit");
  assert.equal(commandHasExited(file), true);

  // An empty file, as right after the move, is a command that is still running.
  assert.equal(commandHasExited(writeOutput("")), false);
});

test("command-output prints a finished command's output and waits for one that is still running", async () => {
  const done = writeOutput(DONE);
  const printed = run("node", [SCRIPT, "command-output", "--wait", done], {});
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, ANSWER);

  // An oversized result has no frame, even if the answer ends with an identical line.
  const saved = run("node", [SCRIPT, "command-output", writeOutput(RUNNING)], {});
  assert.equal(saved.stdout, ANSWER);
  const quotedExit = run("node", [SCRIPT, "command-output", done], {});
  assert.equal(quotedExit.stdout, `${ANSWER}\n[exited with code 0]\n`);

  const running = writeOutput(RUNNING);
  const still = run("node", [SCRIPT, "command-output", "--wait", "--wait-ms", "200", running], {});
  assert.equal(still.status, 0, still.stderr);
  assert.equal(still.stdout, `${STILL_RUNNING_LINE}\n`);

  // The command ends while a wait is under way: the wait prints its output.
  const waiter = spawn(process.execPath, [SCRIPT, "command-output", "--wait", "--wait-ms", "20000", running], { windowsHide: true });
  let stdout = "";
  waiter.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  const exited = new Promise((resolve) => waiter.on("close", resolve));
  await new Promise((resolve) => setTimeout(resolve, 300));
  fs.appendFileSync(running, "It failed.\n\n[exited with code 1]\n");
  assert.equal(await exited, 0);
  assert.equal(stdout, `${ANSWER}It failed.\n`);
});

test("command-output says when Claude Code stopped the command, and refuses what is not one file", () => {
  const killed = run("node", [SCRIPT, "command-output", "--wait", writeOutput(`${formatCapturedProgress("Starting.")}half\n\n[killed]\n`)], {});
  assert.equal(killed.status, 0, killed.stderr);
  assert.equal(killed.stdout, `half\n\n${STOPPED_LINE}\n`);

  // A path with a space is one file, not two words.
  const spaced = path.join(makeTempDir(), "my output.txt");
  fs.writeFileSync(spaced, RUNNING);
  assert.equal(run("node", [SCRIPT, "command-output", spaced], {}).stdout, ANSWER);

  // A mistyped path stops at once instead of being waited for.
  const missing = run("node", [SCRIPT, "command-output", "--wait", path.join(makeTempDir(), "nope.output")], {});
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /There is no file ".*nope\.output"\./);
  const none = run("node", [SCRIPT, "command-output"], {});
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /Give the one file Claude Code named for the command's output/);
  const unknown = run("node", [SCRIPT, "command-output", "--follow", spaced], {});
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown option --follow\./);
});
