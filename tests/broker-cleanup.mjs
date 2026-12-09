// Stops the app-server brokers a test process left running under its temp folder.
//
// A broker is found by the record it leaves: `broker.pid` in its session folder and the
// `broker.json` of the repository's plugin state. The process id in a record is only the broker's
// while the broker runs. Once it has exited, the system hands the number to the next process that
// starts, on Windows within seconds, and a kill by number then takes down whatever has it by now:
// another test file's process, for one. So a broker is stopped only once it is known to be one:
//
// - Where `ps` shows a command line, the process has to be the broker script, started under this
//   temp folder.
// - On Windows, which has no quick way to read a command line, the broker is asked to stop at its
//   endpoint, the way a session's end asks it. Nothing answers at a gone broker's endpoint.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ASK_SCRIPT = fileURLToPath(new URL("./ask-brokers-to-stop.mjs", import.meta.url));
// Longer than the asking takes when a broker is slow to go, so a stuck one cannot hold the exit.
const ASK_TIMEOUT_MS = 15000;

/** The broker records under `root`: `{ pid, endpoint, sessionDir }`, each null when not recorded. */
export function findBrokers(root) {
  const brokers = [];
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
          // The broker's endpoint is named after the session folder its pid file is in.
          brokers.push({ pid: Number.parseInt(fs.readFileSync(entryPath, "utf8"), 10), endpoint: null, sessionDir: dir });
        } else if (entry.name === "broker.json") {
          const record = JSON.parse(fs.readFileSync(entryPath, "utf8"));
          brokers.push({
            pid: Number(record?.pid),
            endpoint: typeof record?.endpoint === "string" && record.endpoint ? record.endpoint : null,
            sessionDir: typeof record?.sessionDir === "string" && record.sessionDir ? record.sessionDir : null
          });
        }
      } catch {
        // A broker that is shutting down removes its files; nothing to stop.
      }
    }
  };
  visit(root, 0);
  return brokers.filter(({ pid }) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

function isBrokerUnder(root, pid) {
  const result = spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  const commandLine = result.status === 0 ? String(result.stdout ?? "") : "";
  return commandLine.includes("app-server-broker.mjs") && commandLine.includes(root);
}

function stopProcess(pid) {
  // Brokers are spawned detached, so each leads its own process group with its app server.
  try {
    process.kill(-pid, "SIGTERM");
    return;
  } catch {
    // Not a group leader (or already gone): fall back to the process itself.
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already exited.
  }
}

function askBrokersToStop(brokers) {
  const args = [];
  for (const { pid, endpoint, sessionDir } of brokers) {
    if (endpoint) {
      args.push(String(pid), `endpoint=${endpoint}`);
    } else if (sessionDir) {
      args.push(String(pid), `dir=${sessionDir}`);
    }
  }
  if (args.length > 0) {
    spawnSync(process.execPath, [ASK_SCRIPT, ...args], { stdio: "ignore", timeout: ASK_TIMEOUT_MS, windowsHide: true });
  }
}

/**
 * Stops the brokers recorded under `root` and leaves every other process alone, whatever number a
 * record names. `byEndpoint` asks each broker at its endpoint instead of signalling a process.
 */
export function stopBrokers(root, { byEndpoint = process.platform === "win32" } = {}) {
  const brokers = findBrokers(root);
  if (brokers.length === 0) {
    return;
  }
  if (byEndpoint) {
    askBrokersToStop(brokers);
    return;
  }
  for (const pid of new Set(brokers.map((broker) => broker.pid))) {
    if (isBrokerUnder(root, pid)) {
      stopProcess(pid);
    }
  }
}
