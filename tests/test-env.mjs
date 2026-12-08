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
//   inside Claude Code used to write its jobs into the user's real plugin state.
// - On exit, stops the app-server brokers the tests started and deletes the folder.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const LEAKED_SESSION_ENV = [
  "CLAUDE_PLUGIN_DATA",
  "CLAUDE_ENV_FILE",
  "CLAUDE_PROJECT_DIR",
  "CODEX_COMPANION_SESSION_ID",
  "CODEX_COMPANION_TRANSCRIPT_PATH",
  "CODEX_COMPANION_APP_SERVER_ENDPOINT",
  "CODEX_COMPANION_APP_SERVER_PID_FILE",
  "CODEX_COMPANION_APP_SERVER_LOG_FILE"
];

// Short on purpose: broker sockets live under it, and macOS caps a socket path at 104 bytes.
const ROOT_PREFIX = "cxt-";

function findBrokerPids(root) {
  const pids = new Set();
  const visit = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 4) {
          visit(entryPath, depth + 1);
        }
        continue;
      }
      try {
        if (entry.name === "broker.pid") {
          pids.add(Number.parseInt(fs.readFileSync(entryPath, "utf8"), 10));
        } else if (entry.name === "broker.json") {
          pids.add(Number(JSON.parse(fs.readFileSync(entryPath, "utf8"))?.pid));
        }
      } catch {
        // A broker that is shutting down removes its files; nothing to stop.
      }
    }
  };
  visit(root, 0);
  return [...pids].filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

function stopProcess(pid) {
  // Brokers are spawned detached, so each leads its own process group with its app server.
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGTERM");
      return;
    } catch {
      // Not a group leader (or already gone): fall back to the process itself.
    }
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already exited.
  }
}

function cleanUp(root) {
  for (const pid of findBrokerPids(root)) {
    stopProcess(pid);
  }
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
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
  process.env.TMP = root;
  process.env.TEMP = root;
  process.on("exit", () => cleanUp(root));
}

export const TEST_ROOT = globalThis.__codexPluginTestRoot;
