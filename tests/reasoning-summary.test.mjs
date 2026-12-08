import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const REASONING = "Inspected the prompt, gathered evidence, and checked the highest-risk paths first.";

function setUp() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, "with-reasoning");
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env: buildEnv(binDir), readFakeState };
}

test("--reasoning-summary asks Codex for a reasoning summary and shows it under Reasoning", () => {
  const { repo, env, readFakeState } = setUp();

  const text = run("node", [SCRIPT, "task", "--reasoning-summary", "detailed", "investigate the failing test"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.equal(readFakeState().lastTurnStart.summary, "detailed");
  assert.ok(text.stdout.includes(`\nReasoning:\n- ${REASONING}\n`), text.stdout);

  // The stored result shows it too, and --json says which level the run asked for.
  const result = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`\nReasoning:\n- ${REASONING}\n`), result.stdout);

  const json = run("node", [SCRIPT, "task", "--json", "--reasoning-summary", "Concise", "investigate again"], { cwd: repo, env });
  assert.equal(json.status, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(readFakeState().lastTurnStart.summary, "concise");
  assert.equal(payload.reasoningSummaryMode, "concise");
  assert.deepEqual(payload.reasoningSummary, [REASONING]);
});

test("--reasoning-summary none turns the summary off, and without the flag Codex keeps its own setting", () => {
  const { repo, env, readFakeState } = setUp();

  const off = run("node", [SCRIPT, "task", "--reasoning-summary", "none", "investigate the failing test"], { cwd: repo, env });
  assert.equal(off.status, 0, off.stderr);
  assert.equal(readFakeState().lastTurnStart.summary, "none");
  assert.doesNotMatch(off.stdout, /Reasoning:/);

  // Without the flag the run sends no summary setting and the text result stays as before.
  const plain = run("node", [SCRIPT, "task", "investigate the failing test"], { cwd: repo, env });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(readFakeState().lastTurnStart.summary, null);
  assert.doesNotMatch(plain.stdout, /Reasoning:/);
  const plainJson = JSON.parse(run("node", [SCRIPT, "task", "--json", "investigate the failing test"], { cwd: repo, env }).stdout);
  assert.equal(plainJson.reasoningSummaryMode, undefined);
  assert.deepEqual(plainJson.reasoningSummary, [REASONING]);
});

test("--reasoning-summary rejects a level Codex does not have before starting a run", () => {
  const { repo, env, readFakeState } = setUp();

  const result = run("node", [SCRIPT, "task", "--reasoning-summary", "verbose", "investigate"], { cwd: repo, env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported --reasoning-summary "verbose"\. Use one of: auto, concise, detailed, none\./);
  let turnStart;
  try {
    turnStart = readFakeState().lastTurnStart;
  } catch {
    turnStart = undefined;
  }
  assert.equal(turnStart, undefined);
});
