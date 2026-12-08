import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { getCodexAuthStatus, setUpWindowsSandbox } from "../plugins/codex/scripts/lib/codex.mjs";
import { describeCodexWarning } from "../plugins/codex/scripts/lib/app-server.mjs";
import { formatWindowsSandbox } from "../plugins/codex/scripts/lib/render.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const WINDOWS = process.platform === "win32";

function setUp(behavior) {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = buildEnv(binDir);
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

async function withEnv(env, fn) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, saved);
  }
}

test("Codex reports whether its Windows sandbox is set up, and sets it up on request", async () => {
  const { repo, env, readFakeState } = setUp("windows-sandbox-not-set-up");
  await withEnv(env, async () => {
    const before = await getCodexAuthStatus(repo, { includeWindowsSandbox: true });
    assert.deepEqual(before.windowsSandbox, { status: "notConfigured", detail: null });
    // Setup leaves it out unless asked.
    assert.equal((await getCodexAuthStatus(repo)).windowsSandbox, undefined);

    const setup = await setUpWindowsSandbox(repo, { mode: "unelevated" });
    assert.deepEqual(setup, { success: true, error: null, status: "ready" });
  });
  assert.deepEqual(readFakeState().windowsSandboxSetups, [{ mode: "unelevated", cwd: repo }]);
});

test("a failed Windows sandbox setup comes back with Codex's reason", async () => {
  const { repo, env } = setUp("windows-sandbox-setup-fails");
  const setup = await withEnv(env, () => setUpWindowsSandbox(repo, { mode: "elevated" }));
  assert.deepEqual(setup, { success: false, error: "the administrator prompt was declined", status: "notConfigured" });
});

test("the setup report words each Windows sandbox state", () => {
  assert.equal(formatWindowsSandbox(null), null);
  assert.equal(formatWindowsSandbox({ status: "ready", detail: null }), "ready");
  assert.equal(formatWindowsSandbox({ status: "notConfigured", detail: null }), "not set up");
  assert.equal(formatWindowsSandbox({ status: "updateRequired", detail: null }), "needs to be set up again for this Codex version");
  assert.equal(formatWindowsSandbox({ status: null, detail: "Unsupported method" }), "unknown (Unsupported method)");
});

test("Codex's warning about folders every Windows user can write reads as a run warning", () => {
  assert.equal(
    describeCodexWarning({ method: "windows/worldWritableWarning", params: { samplePaths: ["C:\\Users\\Public", "C:\\tools"], extraCount: 3, failedScan: false } }),
    "Every Windows user can write C:\\Users\\Public, C:\\tools and 3 more, so commands Codex sandboxes can still change them."
  );
  assert.equal(
    describeCodexWarning({ method: "windows/worldWritableWarning", params: { samplePaths: [], extraCount: 0, failedScan: true } }),
    "Codex could not check for folders every Windows user can write, which sandboxed commands could still change."
  );

  const { repo, env } = setUp("world-writable");
  const result = run("node", [SCRIPT, "task", "--json", "look around"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    JSON.parse(result.stdout).warnings.includes(
      "Every Windows user can write C:\\Users\\Public, C:\\tools and 3 more, so commands Codex sandboxes can still change them."
    ),
    result.stdout
  );
});

test("setup checks the Windows sandbox on Windows only, and sets it up with --windows-sandbox", { skip: !WINDOWS && "Windows only" }, () => {
  const { repo, env, readFakeState } = setUp("windows-sandbox-not-set-up");
  const report = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(report.windowsSandbox, { status: "notConfigured", detail: null });
  assert.ok(report.nextSteps.some((step) => step.includes("/codex:setup --windows-sandbox elevated")), report.nextSteps.join("\n"));

  const text = run("node", [SCRIPT, "setup"], { cwd: repo, env });
  assert.match(text.stdout, /\n- Windows sandbox: not set up\n/);

  const setup = run("node", [SCRIPT, "setup", "--windows-sandbox", "unelevated", "--json"], { cwd: repo, env });
  assert.equal(setup.status, 0, setup.stderr);
  const after = JSON.parse(setup.stdout);
  assert.deepEqual(after.actionsTaken, ["Codex set up its unelevated Windows sandbox."]);
  assert.deepEqual(after.windowsSandbox, { status: "ready", detail: null });
  assert.equal(after.nextSteps.some((step) => step.includes("--windows-sandbox")), false);
  assert.equal(readFakeState().windowsSandboxSetups.length, 1);

  const failing = setUp("windows-sandbox-setup-fails");
  const failed = run("node", [SCRIPT, "setup", "--windows-sandbox", "elevated"], { cwd: failing.repo, env: failing.env });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Codex could not set up its elevated Windows sandbox: the administrator prompt was declined/);
});

test("setup leaves the Windows sandbox out elsewhere and refuses to set it up", { skip: WINDOWS && "not on Windows" }, () => {
  const { repo, env, readFakeState } = setUp();
  const report = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: repo, env }).stdout);
  assert.equal(report.windowsSandbox, null);
  assert.doesNotMatch(run("node", [SCRIPT, "setup"], { cwd: repo, env }).stdout, /Windows sandbox/);

  const refused = run("node", [SCRIPT, "setup", "--windows-sandbox", "elevated"], { cwd: repo, env });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`--windows-sandbox sets up the sandbox Codex uses on Windows; this machine runs ${process.platform}\\.`));
  assert.equal(readFakeState().windowsSandboxSetups, undefined);
});

test("--windows-sandbox takes elevated or unelevated", () => {
  const { repo, env } = setUp();
  const invalid = run("node", [SCRIPT, "setup", "--windows-sandbox", "admin"], { cwd: repo, env });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid --windows-sandbox "admin"\. Use elevated \(asks for administrator approval\) or unelevated\./);
});
