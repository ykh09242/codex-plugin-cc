import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { explainStaleRuntimeError } from "../plugins/codex/scripts/lib/app-server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

test("the plugin opts into Codex's experimental API when it starts Codex", () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = buildEnv(binDir);

  const result = run("node", [SCRIPT, "task", "check the build"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.capabilities.experimentalApi, true);
});

test("explainStaleRuntimeError says how to get a runtime that serves experimental options", () => {
  assert.equal(
    explainStaleRuntimeError("turn/start.collaborationMode requires experimentalApi capability"),
    "turn/start.collaborationMode requires experimentalApi capability. The shared Codex runtime of this Claude Code session was started by an older version of the plugin; start a new Claude Code session to use this option."
  );
  assert.equal(explainStaleRuntimeError("thread not found"), "thread not found");
  assert.equal(explainStaleRuntimeError(undefined), undefined);
});
