import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

const SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    files: { type: "array", items: { type: "string" } },
    risky: { type: "boolean" }
  },
  required: ["summary", "files", "risky"],
  additionalProperties: false
};

function setUp(behavior) {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  fs.mkdirSync(path.join(repo, "schemas"));
  fs.writeFileSync(path.join(repo, "schemas", "answer.json"), JSON.stringify(SCHEMA));
  fs.writeFileSync(path.join(repo, "broken.json"), "{ not json");
  fs.writeFileSync(path.join(repo, "list.json"), "[1, 2]");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-schema" };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

async function waitFor(predicate, timeoutMs = 10000) {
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

test("--output-schema sends the schema with the turn and returns the parsed answer", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--json", "--output-schema", "schemas/answer.json", "which files handle auth?"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFakeState().lastTurnStart.outputSchema, SCHEMA);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.structuredOutput, { summary: "Structured answer.", files: [], risky: true });
  assert.equal(payload.structuredOutputError, undefined);
  assert.equal(payload.rawOutput, JSON.stringify(payload.structuredOutput, null, 2));
});

test("the rendered result is the indented JSON and status shows the schema file", () => {
  const { repo, env } = setUp();
  const result = run("node", [SCRIPT, "task", "--output-schema", "schemas/answer.json", "which files handle auth?"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\{\n  "summary": "Structured answer\.",\n  "files": \[\],\n  "risky": true\n\}\n/);
  const job = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  assert.equal(job.outputSchema, "schemas/answer.json");
  assert.match(run("node", [SCRIPT, "status", job.id], { cwd: repo, env }).stdout, /Output schema: schemas\/answer\.json/);
});

test("an answer that is not JSON is kept and flagged", () => {
  const { repo, env } = setUp("schema-not-json");
  const result = run("node", [SCRIPT, "task", "--json", "--output-schema", "schemas/answer.json", "which files?"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.structuredOutput, null);
  assert.match(payload.structuredOutputError, /JSON/);
  assert.equal(payload.rawOutput, "Here is what I found: two files.");
  const rendered = run("node", [SCRIPT, "task", "--output-schema", "schemas/answer.json", "which files?"], { cwd: repo, env });
  assert.match(rendered.stdout, /Codex's answer is not the JSON that --output-schema asked for \(/);
});

test("--output-schema refuses a missing, unreadable or non-object schema, and --plan or --goal", () => {
  const { repo, env } = setUp();
  const cases = [
    [["--output-schema", "gone.json"], /--output-schema: no such file "gone\.json"\./],
    [["--output-schema", "broken.json"], /--output-schema: "broken\.json" is not valid JSON \(/],
    [["--output-schema", "list.json"], /--output-schema: "list\.json" must hold a JSON Schema object\./],
    [["--output-schema", "schemas/answer.json", "--plan"], /cannot be combined with --plan\./],
    [["--output-schema", "schemas/answer.json", "--goal"], /cannot be combined with --goal\./]
  ];
  for (const [args, pattern] of cases) {
    const result = run("node", [SCRIPT, "task", ...args, "look"], { cwd: repo, env });
    assert.notEqual(result.status, 0, args.join(" "));
    assert.match(result.stderr, pattern);
  }
});

test("a background task keeps its schema, and the stored result has the parsed answer", async () => {
  const { repo, env, readFakeState } = setUp();
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "--output-schema", "schemas/answer.json", "which files?"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job.status === "completed");
  assert.deepEqual(readFakeState().lastTurnStart.outputSchema, SCHEMA);
  const stored = JSON.parse(run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(stored.storedJob.result.structuredOutput, { summary: "Structured answer.", files: [], risky: true });
});
