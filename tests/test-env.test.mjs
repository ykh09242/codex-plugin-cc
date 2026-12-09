import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TEST_ROOT } from "./test-env.mjs";
import { stopBrokers } from "./broker-cleanup.mjs";
import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir } from "./helpers.mjs";
import { PLUGIN_ROOT, initTaskRepo } from "./runtime-helpers.mjs";
import { createBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { sendBrokerShutdown, waitForBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";
import { isProcessAlive } from "../plugins/codex/scripts/lib/process.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEST_ENV = path.join(HERE, "test-env.mjs");
const BROKER_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "app-server-broker.mjs");

/** A module of this repository as an import specifier for a script run with `node -e`. */
const moduleUrl = (file) => JSON.stringify(pathToFileURL(path.join(HERE, file)).href);

/** Runs `script` as a test process of its own: the test environment is loaded before it. */
function runTestProcess(script, env = process.env) {
  // --import takes a URL; a Windows path would read as one with a "d:" scheme.
  return spawnSync(process.execPath, ["--import", pathToFileURL(TEST_ENV).href, "--input-type=module", "-e", script], {
    encoding: "utf8",
    env
  });
}

function waitUntilGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return !isProcessAlive(pid);
}

/** A script that keeps proving it runs: a process id alone can belong to a process that has ended. */
function heartbeatScript(file) {
  return `const fs = require("node:fs"); setInterval(() => fs.writeFileSync(${JSON.stringify(file)}, String(Date.now())), 20);`;
}

function stillBeats(file) {
  // An empty or refused read is a write in progress.
  const read = () => {
    try {
      return fs.readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  const before = read();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    const now = read();
    if (now && now !== before) {
      return true;
    }
  }
  return false;
}

function stopBystander(pid) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The failure this guards against: something else ended it already.
  }
}

test("tests run in their own temp folder without the Claude session's plugin state", () => {
  assert.ok(TEST_ROOT);
  assert.equal(os.tmpdir(), TEST_ROOT);
  assert.equal(process.env.CLAUDE_PLUGIN_DATA, undefined);
  assert.equal(process.env.CODEX_COMPANION_SESSION_ID, undefined);
  assert.equal(process.env.CODEX_COMPANION_APP_SERVER_ENDPOINT, undefined);
});

test("a test process stops the brokers it started and removes its temp folder on exit", () => {
  // A child test process that inherits a Claude session's environment and leaves a broker running,
  // detached and with its pid file in its session folder, the way the plugin starts one.
  const script = `
    import os from "node:os";
    import path from "node:path";
    import { spawn } from "node:child_process";
    import { buildEnv, installFakeCodex } from ${moduleUrl("fake-codex-fixture.mjs")};
    import { makeTempDir } from ${moduleUrl("helpers.mjs")};
    import { PLUGIN_ROOT, initTaskRepo } from ${moduleUrl("runtime-helpers.mjs")};
    import { createBrokerEndpoint } from ${moduleUrl("../plugins/codex/scripts/lib/broker-endpoint.mjs")};
    import { waitForBrokerEndpoint } from ${moduleUrl("../plugins/codex/scripts/lib/broker-lifecycle.mjs")};
    const repo = initTaskRepo();
    const binDir = makeTempDir();
    installFakeCodex(binDir);
    // A short name: this folder is three temp folders deep, and macOS caps a socket path at 104 bytes.
    const sessionDir = makeTempDir("b-");
    const endpoint = createBrokerEndpoint(sessionDir);
    const broker = spawn(
      process.execPath,
      [path.join(PLUGIN_ROOT, "scripts", "app-server-broker.mjs"), "serve", "--endpoint", endpoint, "--cwd", repo, "--pid-file", path.join(sessionDir, "broker.pid")],
      { cwd: repo, env: buildEnv(binDir), detached: true, stdio: "ignore", windowsHide: true }
    );
    broker.unref();
    if (!(await waitForBrokerEndpoint(endpoint, 15000))) {
      throw new Error("the broker did not start");
    }
    process.stdout.write(JSON.stringify({ root: os.tmpdir(), pid: broker.pid, pluginData: process.env.CLAUDE_PLUGIN_DATA ?? null }));
  `;
  const leakedPluginData = fs.mkdtempSync(path.join(TEST_ROOT, "leaked-plugin-data-"));
  const result = runTestProcess(script, { ...process.env, CLAUDE_PLUGIN_DATA: leakedPluginData });
  assert.equal(result.status, 0, result.stderr);
  const child = JSON.parse(result.stdout);

  assert.equal(child.pluginData, null);
  assert.notEqual(child.root, TEST_ROOT);
  assert.equal(waitUntilGone(child.pid, 5000), true, "the broker still runs");
  assert.equal(fs.existsSync(child.root), false);
  assert.deepEqual(fs.readdirSync(leakedPluginData), []);
});

test("a test process leaves alone whatever process has a gone broker's recorded process id by now", () => {
  // The broker ended without removing its records, and the system gave its number to a process
  // that has nothing to do with it: on Windows, often the next test file's own process.
  const heartbeat = path.join(makeTempDir(), "beat");
  const script = `
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import { spawn } from "node:child_process";
    import { createBrokerEndpoint } from ${moduleUrl("../plugins/codex/scripts/lib/broker-endpoint.mjs")};
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "cxc-"));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
    const bystander = spawn(process.execPath, ["-e", ${JSON.stringify(heartbeatScript(heartbeat))}], { detached: true, stdio: "ignore", windowsHide: true });
    bystander.unref();
    fs.writeFileSync(path.join(sessionDir, "broker.pid"), String(bystander.pid));
    fs.writeFileSync(
      path.join(stateDir, "broker.json"),
      JSON.stringify({ endpoint: createBrokerEndpoint(sessionDir), pidFile: path.join(sessionDir, "broker.pid"), sessionDir, pid: bystander.pid })
    );
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(${JSON.stringify(heartbeat)}) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    process.stdout.write(JSON.stringify({ root: os.tmpdir(), pid: bystander.pid }));
  `;
  const result = runTestProcess(script);
  assert.equal(result.status, 0, result.stderr);
  const child = JSON.parse(result.stdout);
  try {
    assert.equal(stillBeats(heartbeat), true, "the process that only had the recorded number was stopped");
    assert.equal(fs.existsSync(child.root), false);
  } finally {
    stopBystander(child.pid);
  }
});

test("where a process cannot be checked by its command line, a broker is asked to stop at its endpoint", async () => {
  // What a test process does on Windows, run here on every system.
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const endpoint = createBrokerEndpoint(makeTempDir("cxb-"));
  // Started the way the plugin starts one: detached, by a process that does not stay.
  const launcher = `
    const { spawn } = require("node:child_process");
    const [script, endpoint, cwd] = process.argv.slice(1);
    const broker = spawn(process.execPath, [script, "serve", "--endpoint", endpoint, "--cwd", cwd], { cwd, detached: true, stdio: "ignore", windowsHide: true });
    broker.unref();
    process.stdout.write(String(broker.pid));
  `;
  const launched = spawnSync(process.execPath, ["-e", launcher, BROKER_SCRIPT, endpoint, repo], { encoding: "utf8", env: buildEnv(binDir) });
  assert.equal(launched.status, 0, launched.stderr);
  const brokerPid = Number(launched.stdout);
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  try {
    assert.ok(await waitForBrokerEndpoint(endpoint, 15000), "the broker did not start");
    // The records of a running broker and of two that are gone, whose number the bystander has.
    const records = makeTempDir("records-");
    const write = (name, record) => {
      fs.mkdirSync(path.join(records, name));
      fs.writeFileSync(path.join(records, name, "broker.json"), JSON.stringify(record));
    };
    write("running", { endpoint, pid: brokerPid });
    write("gone", { endpoint: createBrokerEndpoint(makeTempDir("cxb-")), pid: bystander.pid });
    fs.mkdirSync(path.join(records, "cxc-gone"));
    fs.writeFileSync(path.join(records, "cxc-gone", "broker.pid"), `${bystander.pid}\n`);

    stopBrokers(records, { byEndpoint: true });

    assert.equal(waitUntilGone(brokerPid, 5000), true, "the broker still runs");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(bystander.exitCode, null);
    assert.equal(bystander.signalCode, null);
  } finally {
    bystander.kill("SIGKILL");
    await sendBrokerShutdown(endpoint);
  }
});
