import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, initTaskRepo, readFakeState } from "./runtime-helpers.mjs";

function notification(method, params) {
  return { notify: { method, params: { threadId: "$thread", turnId: "$turn", ...params } } };
}

function turnError(message, codexErrorInfo) {
  return { message, codexErrorInfo, additionalDetails: null, misalignment: null };
}

function setUp() {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const scriptFile = path.join(binDir, "turn-script.json");
  const env = { ...buildEnv(binDir), FAKE_CODEX_TURN_SCRIPT: scriptFile };
  const cli = (...args) => run(process.execPath, [SCRIPT, ...args], { cwd: repo, env });
  return {
    repo,
    task(steps, ...args) {
      fs.writeFileSync(scriptFile, JSON.stringify([{ started: true }, ...steps]));
      return cli("task", ...args, "follow the script");
    },
    outcome() {
      const status = cli("status", "--json");
      assert.equal(status.status, 0, status.stderr);
      const job = JSON.parse(status.stdout).latestFinished;
      assert.equal(readFakeState(binDir).turnStartCount, 1, "the companion submitted one turn");
      const result = cli("result", job.id, "--json");
      assert.equal(result.status, 0, result.stderr);
      return { job, result: JSON.parse(result.stdout).storedJob.result };
    }
  };
}

test("an MCP server error is logged when Codex completes the turn with limited findings", () => {
  const { task, outcome } = setUp();
  const item = {
    type: "mcpToolCall",
    id: "mcp-lookup",
    server: "inventory",
    environmentId: null,
    tool: "lookup",
    status: "inProgress",
    arguments: { id: "sample-42" },
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: true,
    result: null,
    error: null,
    durationMs: null
  };
  const partial = "The local report includes sample-42.";
  const reason = "Inventory MCP server returned an internal error.";
  const answer = `${reason} Remote inventory remains unverified.`;
  const delegated = task([
    { message: partial, phase: "partial_answer" },
    notification("item/started", { item }),
    notification("item/completed", { item: { ...item, status: "failed", error: { message: reason }, durationMs: 5 } }),
    { message: answer },
    { end: "completed" }
  ]);

  assert.equal(delegated.status, 0, delegated.stderr);
  assert.equal(delegated.stdout, `${partial}\n\n${answer}\n`);
  const { job, result } = outcome();
  assert.equal(job.status, "completed");
  assert.match(fs.readFileSync(job.logFile, "utf8"), /Tool inventory\/lookup failed/);
  assert.equal(result.rawOutput, `${partial}\n\n${answer}`);
});

test("an interrupted model stream fails the task when Codex exhausts its retries", () => {
  const { task, outcome } = setUp();
  const disconnected = { responseStreamDisconnected: { httpStatusCode: null } };
  const retry = turnError("Connection lost while reading the model stream.", disconnected);
  const failure = turnError("Model stream disconnected after all retry attempts.", disconnected);
  const partial = "The local report was generated. The comparison is pending.";
  const delegated = task([
    { message: partial, phase: "partial_answer" },
    notification("error", { willRetry: true, error: retry }),
    notification("error", { willRetry: false, error: failure }),
    { end: "failed", error: failure }
  ], "--json");

  assert.equal(delegated.status, 1, delegated.stderr);
  assert.equal(JSON.parse(delegated.stdout).rawOutput, partial);
  const { job, result } = outcome();
  assert.equal(job.status, "failed");
  assert.equal(job.errorMessage, failure.message);
  assert.equal(result.rawOutput, partial);
  const log = fs.readFileSync(job.logFile, "utf8");
  assert.match(log, /Codex is retrying.*Connection lost/);
  assert.match(log, /Codex error: Model stream disconnected after all retry attempts/);
});

test("a usage limit reached mid-turn fails the task and preserves its partial answer", () => {
  const { task, outcome } = setUp();
  const failure = turnError('{"error":{"message":"Usage limit reached.","code":"usage_limit_reached"}}', "usageLimitExceeded");
  const partial = "The parser finding is confirmed. The remaining modules still need review.";
  const delegated = task([
    { message: partial, phase: "partial_answer" },
    notification("error", { willRetry: false, error: failure }),
    { end: "failed", error: failure }
  ]);

  assert.equal(delegated.status, 1, delegated.stderr);
  assert.match(delegated.stdout, /Usage limit reached[\s\S]*The parser finding is confirmed/);
  const { job, result } = outcome();
  assert.equal(job.status, "failed");
  assert.equal(job.errorMessage, "Usage limit reached.");
  assert.equal(result.rawOutput, partial);
});

test("a completed turn preserves the failed test command and its exit code", () => {
  const { repo, task, outcome } = setUp();
  const testFile = "sample.test.mjs";
  fs.writeFileSync(path.join(repo, testFile), `
    import assert from "node:assert/strict";
    import test from "node:test";
    test("counts both records", () => assert.equal(1, 2));
  `);
  // This child is a standalone test run even when the parent is a node:test worker.
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const check = run(process.execPath, ["--test", testFile], { cwd: repo, env: childEnv });
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stdout, /counts both records[\s\S]*ERR_ASSERTION/);

  const schemaFile = "verification.json";
  fs.writeFileSync(path.join(repo, schemaFile), JSON.stringify({
    type: "object",
    properties: { passed: { type: "boolean" }, exitCode: { type: "integer" } },
    required: ["passed", "exitCode"],
    additionalProperties: false
  }));
  const item = {
    type: "commandExecution",
    id: "test-command",
    pluginId: null,
    scriptPath: null,
    command: `node --test ${testFile}`,
    cwd: repo,
    processId: null,
    source: "agent",
    status: "inProgress",
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null
  };
  const delegated = task([
    notification("item/started", { item }),
    notification("item/completed", { item: { ...item, status: "failed", exitCode: check.status, aggregatedOutput: check.stdout, durationMs: 5 } }),
    { message: JSON.stringify({ passed: check.status === 0, exitCode: check.status }) },
    { end: "completed" }
  ], "--output-schema", schemaFile, "--json");

  assert.equal(delegated.status, 0, delegated.stderr);
  assert.deepEqual(JSON.parse(delegated.stdout).structuredOutput, { passed: false, exitCode: 1 });
  const { job, result } = outcome();
  assert.equal(job.status, "completed");
  assert.match(fs.readFileSync(job.logFile, "utf8"), /Command failed: node --test sample\.test\.mjs \(exit 1\)/);
  assert.deepEqual(result.structuredOutput, { passed: false, exitCode: 1 });
});
