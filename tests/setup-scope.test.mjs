// What `/codex:setup` reports for the folder a run would use, and the model checks around it.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, initCommittedRepo } from "./runtime-helpers.mjs";
import { renderRateLimitLines } from "../plugins/codex/scripts/lib/render.mjs";
import { resolveWorkspaceRoot } from "../plugins/codex/scripts/lib/workspace.mjs";

function setUp(behavior = "review-ok", extraEnv = {}) {
  // The repository's root in the form the plugin passes to Codex: git's own, which on Windows
  // differs from the temp folder's path in its slashes and its short names.
  const repo = resolveWorkspaceRoot(initCommittedRepo());
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), ...extraEnv };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  const setup = (args = [], options = {}) => run("node", [SCRIPT, "setup", ...args], { cwd: options.cwd ?? repo, env: { ...env, ...(options.env ?? {}) } });
  return { repo, binDir, env, readFakeState, setup };
}

test("setup in a subfolder asks Codex about the folder rescue runs use", () => {
  const { repo, env, readFakeState } = setUp();
  const subfolder = path.join(repo, "packages", "app");
  fs.mkdirSync(subfolder, { recursive: true });

  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: subfolder, env: { ...env, FAKE_CODEX_SUBFOLDER_PROFILE: subfolder } });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  // A profile only the subfolder defines is not one a rescue run, started at the root, can name.
  assert.deepEqual(
    report.permissionProfiles.profiles.map((profile) => profile.id),
    [":read-only", ":workspace", ":danger-full-access", "docs-only", "locked"]
  );
  const asked = readFakeState().cwdRequests;
  assert.ok(asked.some((request) => request.method === "permissionProfile/list"));
  assert.ok(asked.some((request) => request.method === "hooks/list"));
  assert.deepEqual([...new Set(asked.map((request) => request.cwd))], [repo]);

  // A run from the same subfolder starts its thread at that root too.
  const task = run("node", [SCRIPT, "task", "look around"], { cwd: subfolder, env });
  assert.equal(task.status, 0, task.stderr);
  assert.equal(readFakeState().threads[0].cwd, repo);
});

test("setup shows features and MCP servers as the folder's own Codex config sets them", () => {
  const folderConfig = { features: { goals: false }, mcp_servers: { projsrv: { command: "node" }, projoff: { command: "node", enabled: false } } };
  const { setup } = setUp("review-ok", { FAKE_CODEX_FOLDER_CONFIG: JSON.stringify(folderConfig) });

  const result = setup(["--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  // Codex lists features and servers from the user's own config unless asked about a thread.
  assert.deepEqual(report.features.plugin.find((feature) => feature.name === "goals"), {
    name: "goals",
    stage: "stable",
    enabled: false,
    defaultEnabled: true,
    setByFolder: true
  });
  assert.equal(report.features.plugin.find((feature) => feature.name === "hooks").setByFolder, undefined);
  assert.deepEqual(report.mcpServers.servers, [
    { name: "projoff", plugin: null, tools: 0, state: "disabled", error: null },
    { name: "projsrv", plugin: null, tools: 0, state: "project", error: null }
  ]);
  assert.ok(
    report.nextSteps.includes(
      "Set `goals = true` under `[features]` in this repository's Codex config (`.codex/config.toml`) to use `/codex:rescue --goal`; that file turns goals off here."
    ),
    JSON.stringify(report.nextSteps)
  );

  const text = setup().stdout;
  assert.match(text, /- goals: off, set by this folder's Codex config \(\/codex:rescue --goal needs it\)/);
  assert.match(text, /- projsrv: set by this folder's Codex config; Codex starts it with a run here, so it is not checked now/);
  assert.match(text, /- projoff: disabled/);
  assert.doesNotMatch(text, /none configured/);
});

test("a folder override cannot inherit the global MCP server's tools or disabled state", () => {
  const folder = { mcp_servers: { docs: { command: "other-docs" }, off: { command: "docs-mcp", enabled: true } } };
  const { setup } = setUp("mcp-servers", { FAKE_CODEX_FOLDER_CONFIG: JSON.stringify(folder) });
  const result = setup(["--json"]);
  assert.equal(result.status, 0, result.stderr);
  const servers = JSON.parse(result.stdout).mcpServers.servers;
  for (const name of ["docs", "off"]) {
    assert.deepEqual(servers.filter((server) => server.name === name), [
      { name, plugin: null, tools: 0, state: "project", error: null }
    ]);
  }
  assert.equal(servers.find((server) => server.name === "figma").tools, 1);
  assert.equal(servers.find((server) => server.name === "broken").state, "failed");
});

test("setup lets the folder's config turn on what the user's config turns off", () => {
  // The user's config: goals off, step_model_switching on. The folder's says the opposite.
  const folderConfig = { features: { goals: true, step_model_switching: false, hooks: false } };
  const { setup } = setUp("codex-hooks", { FAKE_CODEX_FOLDER_CONFIG: JSON.stringify(folderConfig) });

  const report = JSON.parse(setup(["--json"]).stdout);

  const byName = Object.fromEntries(report.features.plugin.map((feature) => [feature.name, feature.enabled]));
  assert.deepEqual(byName, { goals: true, hooks: false, step_model_switching: false });
  assert.equal(report.nextSteps.some((step) => /goals/.test(step)), false, JSON.stringify(report.nextSteps));
  // With hooks off for the folder, the hooks waiting for review are not a next step.
  assert.equal(report.nextSteps.some((step) => /hooks waiting for review/.test(step)), false);
});

test("a usage limit without a reset time does not say it resets now", () => {
  const { setup } = setUp("rate-limits-no-reset");

  const report = JSON.parse(setup(["--json"]).stdout);
  assert.deepEqual(report.rateLimits.limits[0].primary, { usedPercent: 23, windowMinutes: 300, resetsAt: null });

  const text = setup().stdout;
  assert.match(text, /- 23% of the 5h limit used\n/);
  assert.doesNotMatch(text, /resets now/);
});

test("setup says that usage is not available when Codex reports only that", () => {
  const { setup } = setUp("rate-limits-usage-off");

  const report = JSON.parse(setup(["--json"]).stdout);
  assert.deepEqual(report.rateLimits, { available: true, ordinaryUsageAllowed: false, limits: [] });

  const text = setup().stdout;
  assert.match(text, /- Codex reports that included usage is not available for this account right now\./);
  assert.doesNotMatch(text, /did not report usage limits/);
  assert.deepEqual(renderRateLimitLines({ available: true, ordinaryUsageAllowed: false, limits: [] }), [
    "- Codex reports that included usage is not available for this account right now."
  ]);
});

test("changing only the review gate's model checks it against the effort the gate keeps", () => {
  const { setup } = setUp();
  assert.equal(setup(["--review-gate-model", "gpt-6.2-sol", "--review-gate-effort", "ultra", "--json"]).status, 0);

  // gpt-6-luna does not take ultra, and the gate passes both to its review.
  const modelOnly = setup(["--review-gate-model", "gpt-6-luna", "--json"]);
  assert.equal(modelOnly.status, 1);
  assert.match(
    modelOnly.stderr,
    /gpt-6-luna does not take the "ultra" reasoning effort\. It takes: low, medium, high, xhigh, max\. The review gate is set to the ultra reasoning effort, which this command would keep, so nothing was changed\. Add --review-gate-effort <level>, or --review-gate-effort default\./
  );
  assert.deepEqual(JSON.parse(setup(["--json"]).stdout).reviewGate, { enabled: false, model: "gpt-6.2-sol", effort: "ultra", maxBlocks: 3 });

  // Back to the default model keeps the effort too, and the default model takes it.
  const toDefault = setup(["--review-gate-model", "default", "--json"]);
  assert.equal(toDefault.status, 0, toDefault.stderr);
  assert.deepEqual(JSON.parse(toDefault.stdout).reviewGate, { enabled: false, model: null, effort: "ultra", maxBlocks: 3 });

  const both = setup(["--review-gate-model", "gpt-6-luna", "--review-gate-effort", "max", "--json"]);
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual(JSON.parse(both.stdout).reviewGate, { enabled: false, model: "gpt-6-luna", effort: "max", maxBlocks: 3 });
});

test("an effort a model advertises is taken, in a run and for the review gate", () => {
  const { repo, env, readFakeState, setup } = setUp("review-ok", { FAKE_CODEX_PERSISTENT_MODEL: "1" });

  for (const effort of ["persistent", "deep-think"]) {
    const result = run("node", [SCRIPT, "task", "--model", "gpt-6.2-vigil", "--effort", effort, "--json", "keep watch"], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFakeState().lastTurnStart.effort, effort);
  }

  const gate = setup(["--review-gate-model", "gpt-6.2-vigil", "--review-gate-effort", "persistent", "--json"]);
  assert.equal(gate.status, 0, gate.stderr);
  assert.equal(JSON.parse(gate.stdout).reviewGate.effort, "persistent");

  // A model that does not list it says what it takes instead.
  const other = run("node", [SCRIPT, "task", "--model", "gpt-6-luna", "--effort", "persistent", "keep watch"], { cwd: repo, env });
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /gpt-6-luna does not take the "persistent" reasoning effort\. It takes: low, medium, high, xhigh, max\./);
});

test("an effort no model advertises is refused before anything starts", () => {
  const { repo, env, readFakeState } = setUp();

  const unknown = run("node", [SCRIPT, "task", "--background", "--effort", "deep-think", "keep watch"], { cwd: repo, env });
  assert.notEqual(unknown.status, 0);
  assert.match(
    unknown.stderr,
    /Unsupported reasoning effort "deep-think"\. Use one of: none, minimal, low, medium, high, xhigh, max, ultra, persistent, or another level a model lists in \/codex:setup\./
  );
  assert.equal(readFakeState().turnStartCount, undefined);

  const shape = run("node", [SCRIPT, "task", "--effort", "very high!", "keep watch"], { cwd: repo, env });
  assert.notEqual(shape.status, 0);
  assert.match(shape.stderr, /Unsupported reasoning effort "very high!"/);
});

test("a model beyond the pages the plugin reads of Codex's list is left to Codex", () => {
  const { repo, env, readFakeState } = setUp("review-ok", { FAKE_CODEX_MODEL_PAGES: "25" });

  const result = run("node", [SCRIPT, "task", "--model", "gpt-rare", "--json", "fix the bug"], { cwd: repo, env });

  // The list was cut short, so it cannot say the model is not offered.
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFakeState().lastThreadStart.model, "gpt-rare");
});

test("setup distinguishes a pinned model outside the pages it read from an unavailable model", () => {
  const { setup } = setUp("retiring-config-model", { FAKE_CODEX_MODEL_PAGES: "25" });
  const result = setup(["--json"]);
  assert.equal(result.status, 0, result.stderr);
  const warnings = JSON.parse(result.stdout).modelWarnings;
  assert.match(warnings.find((line) => line.includes("gpt-9-imaginary")), /incomplete/);
  assert.ok(warnings.some((line) => /retiring gpt-5\.6-sol/.test(line)));
});

test("an unfinished search does not say there is no previous task", () => {
  const { repo, binDir, env, readFakeState } = setUp("review-ok", { FAKE_CODEX_THREAD_PAGES: "1" });
  const threads = Array.from({ length: 501 }, (_, index) => ({
    id: `thr_${index}`, cwd: repo, updatedAt: 1000 - index,
    name: index === 500 ? "Codex Companion Task: older" : "Notes on the Codex Companion Task list"
  }));
  fs.writeFileSync(path.join(binDir, "fake-codex-state.json"), JSON.stringify({ threads, appServerStarts: 0 }));
  const result = run("node", [SCRIPT, "task", "--resume-last", "--json", "go on"], { cwd: repo, env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /search.*incomplete/i);
  assert.doesNotMatch(result.stderr, /No previous Codex/);
  assert.equal(readFakeState().lastThreadResume, undefined);
});

test("--resume finds the plugin's thread on a later page of Codex's list", () => {
  const { repo, binDir, env, readFakeState } = setUp("review-ok", { FAKE_CODEX_THREAD_PAGES: "1" });
  // No job of the plugin's is recorded, so the thread is looked up in Codex by its title. Codex's
  // search finds the words anywhere in a title. The matching thread is the last one on page 25.
  const others = Array.from({ length: 499 }, (_, index) => ({
    id: `thr_other_${index}`,
    cwd: repo,
    name: `Notes on the Codex Companion Task list ${index}`,
    preview: "",
    ephemeral: false,
    createdAt: 2000 + index,
    updatedAt: 2000 + index
  }));
  const own = { id: "thr_own", cwd: repo, name: "Codex Companion Task: fix the parser", preview: "", ephemeral: false, createdAt: 1000, updatedAt: 1000 };
  fs.writeFileSync(
    path.join(binDir, "fake-codex-state.json"),
    JSON.stringify({ nextThreadId: 1, nextTurnId: 1, appServerStarts: 0, threads: [...others, own], capabilities: null, lastInterrupt: null })
  );

  const result = run("node", [SCRIPT, "task", "--resume-last", "--json", "go on"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).threadId, "thr_own");
  assert.equal(readFakeState().lastThreadResume.threadId, "thr_own");
});
