// Isolates a test process from the machine it runs on, and cleans up after it.
//
// Loaded before every test file (`node --import ./tests/test-env.mjs --test`, and by helpers.mjs
// for a file run on its own). It does three things:
//
// - Points the temp directory at a fresh folder for this process, so every temp folder, plugin
//   state directory and broker socket a test creates, directly or through a child process, lands
//   in one place.
// - Drops the environment a Claude Code session exports to its shell. The plugin's SessionStart
//   hook puts CLAUDE_PLUGIN_DATA and the companion session variables there, so a test run from
//   inside Claude Code used to write its jobs into the user's real plugin state. CLAUDE_PID goes
//   with them: Claude Code names itself there to the commands it runs, and a runtime a test
//   starts would otherwise count that process as one it works for. Keep even a CLI discovered on
//   PATH away from the caller's configuration and stored login.
// - On exit, stops the app-server brokers the tests started and deletes the folder. Only brokers:
//   see broker-cleanup.mjs for why a recorded process id alone is never signalled.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { stopBrokers } from "./broker-cleanup.mjs";

const LEAKED_SESSION_ENV = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CLAUDE_PLUGIN_DATA",
  "CLAUDE_ENV_FILE",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_PID",
  "CODEX_COMPANION_SESSION_ID",
  "CODEX_COMPANION_TRANSCRIPT_PATH",
  "CODEX_COMPANION_APP_SERVER_ENDPOINT",
  "CODEX_COMPANION_APP_SERVER_PID_FILE",
  "CODEX_COMPANION_APP_SERVER_LOG_FILE"
];

// Short on purpose: broker sockets live under it, and macOS caps a socket path at 104 bytes.
const ROOT_PREFIX = "cxt-";

function cleanUp(root) {
  try {
    stopBrokers(root);
  } catch {
    // Best effort, like the removal below: the exit of a test process must not fail on it.
  }
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best effort: a process that is still exiting can hold a file open on Windows.
  }
}

if (!globalThis.__codexPluginTestRoot) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), ROOT_PREFIX));
  globalThis.__codexPluginTestRoot = root;
  for (const name of LEAKED_SESSION_ENV) {
    delete process.env[name];
  }
  process.env.TMPDIR = root;
  process.env.CODEX_HOME = path.join(root, ".codex");
  fs.mkdirSync(process.env.CODEX_HOME);
  process.env.TMP = root;
  process.env.TEMP = root;
  process.on("exit", () => cleanUp(root));
}

export const TEST_ROOT = globalThis.__codexPluginTestRoot;
