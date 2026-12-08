import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TEST_ROOT } from "./test-env.mjs";
import { isProcessAlive } from "../plugins/codex/scripts/lib/process.mjs";

const TEST_ENV = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-env.mjs");

test("tests run in their own temp folder without the Claude session's plugin state", () => {
  assert.ok(TEST_ROOT);
  assert.equal(os.tmpdir(), TEST_ROOT);
  assert.equal(process.env.CLAUDE_PLUGIN_DATA, undefined);
  assert.equal(process.env.CODEX_COMPANION_SESSION_ID, undefined);
  assert.equal(process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT, undefined);
});

test("a test process stops the brokers it started and removes its temp folder on exit", () => {
  // A child test process that inherits a Claude session's environment, starts a long-lived
  // detached "broker" and records it the way the broker lifecycle does.
  const script = `
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import { spawn } from "node:child_process";
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-"));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    child.unref();
    fs.writeFileSync(path.join(sessionDir, "broker.pid"), String(child.pid));
    process.stdout.write(JSON.stringify({ root: os.tmpdir(), pid: child.pid, pluginData: process.env.CLAUDE_PLUGIN_DATA ?? null }));
  `;
  const leakedPluginData = fs.mkdtempSync(path.join(TEST_ROOT, "leaked-plugin-data-"));
  // --import takes a URL; a Windows path would read as one with a "d:" scheme.
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(TEST_ENV).href, "--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PLUGIN_DATA: leakedPluginData }
  });
  assert.equal(result.status, 0, result.stderr);
  const child = JSON.parse(result.stdout);

  assert.equal(child.pluginData, null);
  assert.notEqual(child.root, TEST_ROOT);
  assert.equal(fs.existsSync(child.root), false);
  const deadline = Date.now() + 2000;
  while (isProcessAlive(child.pid) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  assert.equal(isProcessAlive(child.pid), false);
  assert.deepEqual(fs.readdirSync(leakedPluginData), []);
});
