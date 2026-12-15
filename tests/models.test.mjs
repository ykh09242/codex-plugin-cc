import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { checkModelRequest } from "../plugins/codex/scripts/lib/codex.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function initCommittedRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

function setUp(behavior) {
  const repo = initCommittedRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, binDir, env: buildEnv(binDir), readFakeState };
}

const CATALOG = {
  available: true,
  models: [
    { model: "gpt-6.2-sol", id: "gpt-6.2-sol", hidden: false, isDefault: true, efforts: ["low", "medium", "ultra"], upgrade: null },
    { model: "gpt-6-luna", id: "gpt-6-luna", hidden: false, isDefault: false, efforts: ["low", "max"], upgrade: null },
    { model: "gpt-5.6-sol", id: "gpt-5.6-sol", hidden: true, isDefault: false, efforts: ["low"], upgrade: "gpt-6.2-sol", retirementAt: null }
  ]
};

test("checkModelRequest checks names and efforts against the catalog", () => {
  assert.deepEqual(checkModelRequest(CATALOG, { model: "gpt-6-luna", effort: "max" }).warnings, []);
  assert.throws(() => checkModelRequest(CATALOG, { model: "gpt-6-lunar" }), /does not offer the model "gpt-6-lunar".*gpt-6.2-sol \(default\), gpt-6-luna\./);
  assert.throws(() => checkModelRequest(CATALOG, { model: "GPT-6-Luna" }), /Did you mean gpt-6-luna\?/);
  assert.throws(() => checkModelRequest(CATALOG, { model: "gpt-6-luna", effort: "ultra" }), /gpt-6-luna does not take the "ultra" reasoning effort\. It takes: low, max\./);
  // No model requested: the effort is checked against the configured model, else the default.
  assert.throws(() => checkModelRequest(CATALOG, { effort: "ultra", fallbackModel: "gpt-6-luna" }), /gpt-6-luna does not take/);
  assert.deepEqual(checkModelRequest(CATALOG, { effort: "ultra" }).warnings, []);
  // A hidden model is valid, and a retiring one comes with a warning.
  assert.deepEqual(checkModelRequest(CATALOG, { model: "gpt-5.6-sol" }).warnings, [
    "Codex is retiring gpt-5.6-sol and recommends gpt-6.2-sol instead."
  ]);
  // Without a catalog (older Codex, other providers) nothing is checked.
  assert.deepEqual(checkModelRequest({ available: false, models: [] }, { model: "anything", effort: "ultra" }), {
    warnings: [],
    serviceTier: null,
    target: null
  });
});

test("a saved model missing from a partial catalog does not inherit the listed default's limits", () => {
  const catalog = { ...CATALOG, incomplete: true };
  const result = checkModelRequest(catalog, { fallbackModel: "gpt-rare", effort: "high", speed: "fast" });
  assert.equal(result.target, null);
  assert.deepEqual(result.serviceTier, { id: "priority", label: "fast" });
  assert.throws(() => checkModelRequest(catalog, { effort: "high" }), /gpt-6.2-sol does not take/);
});

test("task stops before starting a thread when Codex does not offer the model", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--model", "gpt-6-lunar", "fix the bug"], { cwd: repo, env });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Codex does not offer the model "gpt-6-lunar"/);
  assert.match(result.stderr, /gpt-6\.2-sol \(default\), gpt-6\.2-astra, gpt-6-astra, gpt-6\.1-sol, gpt-6-luna\./);
  assert.doesNotMatch(result.stderr, /gpt-5\.6-sol/);
  const fakeState = readFakeState();
  assert.equal(fakeState.lastThreadStart, undefined);
  assert.equal(fakeState.modelListCalls, 2, "both catalog pages are read");
});

test("task rejects an effort the model does not take, including the configured model", () => {
  const explicit = setUp();
  const result = run("node", [SCRIPT, "task", "--model", "gpt-6-luna", "--effort", "ultra", "fix the bug"], {
    cwd: explicit.repo,
    env: explicit.env
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /gpt-6-luna does not take the "ultra" reasoning effort\. It takes: low, medium, high, xhigh, max\./);
  assert.equal(explicit.readFakeState().lastThreadStart, undefined);

  const configured = setUp("luna-config-model");
  const fromConfig = run("node", [SCRIPT, "task", "--effort", "ultra", "fix the bug"], {
    cwd: configured.repo,
    env: configured.env
  });
  assert.equal(fromConfig.status, 1);
  assert.match(fromConfig.stderr, /gpt-6-luna does not take the "ultra" reasoning effort/);
});

test("task runs unchecked when Codex cannot list models", () => {
  const { repo, env, readFakeState } = setUp("models-unsupported");
  const result = run("node", [SCRIPT, "task", "--model", "some-custom-model", "--effort", "ultra", "fix the bug"], {
    cwd: repo,
    env
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().lastTurnStart.model, "some-custom-model");
});

test("a retiring model and Codex's own warnings appear with the result", () => {
  const { repo, env } = setUp("with-deprecation-notice");
  const result = run("node", [SCRIPT, "task", "--model", "gpt-5.6-sol", "--json", "fix the bug"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.warnings, [
    "Codex is retiring gpt-5.6-sol on 2026-12-24 and recommends gpt-6.2-sol instead.",
    'The "on-failure" approval policy is deprecated. Use on-request instead.',
    "Unknown key ignored: experimental_thing (/home/me/.codex/config.toml)"
  ]);

  const text = run("node", [SCRIPT, "task", "--model", "gpt-5.6-sol", "fix the bug"], { cwd: repo, env });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Codex warnings:\n- Codex is retiring gpt-5\.6-sol on 2026-12-24/);

  const stored = run("node", [SCRIPT, "result"], { cwd: repo, env });
  assert.equal(stored.status, 0, stored.stderr);
  assert.match(stored.stdout, /Codex warnings:\n- Codex is retiring gpt-5\.6-sol/);
});

test("review and adversarial review check the model and show warnings", () => {
  const { repo, env, readFakeState } = setUp("with-deprecation-notice");
  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");

  const unknown = run("node", [SCRIPT, "review", "--model", "gpt-6-lunar"], { cwd: repo, env });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /does not offer the model "gpt-6-lunar"/);
  assert.equal(readFakeState().lastThreadStart, undefined);

  const review = run("node", [SCRIPT, "review"], { cwd: repo, env });
  assert.equal(review.status, 0, review.stderr);
  assert.match(review.stdout, /Codex warnings:\n- The "on-failure" approval policy is deprecated/);

  const adversarial = run("node", [SCRIPT, "adversarial-review", "--model", "gpt-6-luna", "--effort", "ultra"], { cwd: repo, env });
  assert.equal(adversarial.status, 1);
  assert.match(adversarial.stderr, /gpt-6-luna does not take the "ultra" reasoning effort/);
});

test("setup lists the models Codex offers and flags pinned models it is dropping", () => {
  const { repo, env } = setUp("retiring-config-model");
  const report = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: repo, env }).stdout);
  assert.equal(report.models.available, true);
  assert.equal(report.models.configured.model, "gpt-5.6-sol");
  assert.deepEqual(report.modelWarnings, [
    "Your Codex config's `model`: Codex is retiring gpt-5.6-sol on 2026-12-24 and recommends gpt-6.2-sol instead.",
    "Your Codex config's `review_model` is gpt-9-imaginary, which Codex does not offer to this account."
  ]);

  const text = run("node", [SCRIPT, "setup"], { cwd: repo, env }).stdout;
  assert.match(text, /Models:\n- gpt-6\.2-sol \(default\): low, medium\*, high, xhigh, max, ultra; speeds: standard, fast, ultrafast\n- gpt-6\.2-astra:/);
  assert.match(text, /- gpt-6-luna: low, medium, high\*, xhigh, max\n/);
  assert.doesNotMatch(text, /- gpt-5\.6-sol/);
  assert.match(text, /Model warnings:\n- Your Codex config's `model`: Codex is retiring gpt-5\.6-sol/);
});

test("setup checks the review gate's model and effort before saving them", () => {
  const { repo, env } = setUp();
  const unknown = run("node", [SCRIPT, "setup", "--review-gate-model", "gpt-6-lunar", "--json"], { cwd: repo, env });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /does not offer the model "gpt-6-lunar"/);

  const badEffort = run("node", [SCRIPT, "setup", "--review-gate-model", "gpt-6-luna", "--review-gate-effort", "ultra", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(badEffort.status, 1);
  assert.match(badEffort.stderr, /gpt-6-luna does not take the "ultra" reasoning effort/);

  const report = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(report.reviewGate, { enabled: false, model: null, effort: null, maxBlocks: 3 });

  const ok = run("node", [SCRIPT, "setup", "--review-gate-model", "gpt-6-luna", "--review-gate-effort", "max", "--json"], { cwd: repo, env });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).reviewGate.model, "gpt-6-luna");
});

test("models are not checked when the config selects another provider", () => {
  // model/list only knows OpenAI's models, whatever provider the config selects.
  const { repo, env, readFakeState } = setUp("custom-provider");
  const result = run("node", [SCRIPT, "task", "--model", "qwen-coder-large", "--effort", "ultra", "fix the bug"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().lastTurnStart.model, "qwen-coder-large");

  const report = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: repo, env }).stdout);
  assert.equal(report.models.available, false);
  assert.deepEqual(report.modelWarnings, []);
  const text = run("node", [SCRIPT, "setup"], { cwd: repo, env }).stdout;
  assert.match(text, /Models:\n- not checked: the local-llm provider manages its own models\n/);

  const gate = run("node", [SCRIPT, "setup", "--review-gate-model", "qwen-coder-large", "--json"], { cwd: repo, env });
  assert.equal(gate.status, 0, gate.stderr);
});
