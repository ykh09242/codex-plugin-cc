// Helpers shared by the runtime test files, which drive the companion script end to end
// against the fake Codex.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildEnv } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { readProcessBirth } from "../plugins/codex/scripts/lib/process.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
export const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");
export const STOP_HOOK = path.join(PLUGIN_ROOT, "scripts", "stop-review-gate-hook.mjs");
export const SESSION_HOOK = path.join(PLUGIN_ROOT, "scripts", "session-lifecycle-hook.mjs");
export { PLUGIN_ROOT, ROOT };

export async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

export function deadPid() {
  const finished = run("node", ["-e", "process.stdout.write(String(process.pid))"], {});
  return Number(finished.stdout);
}

export function writeStateWithJobs(workspace, jobs, jobFiles = {}) {
  const jobsDir = path.join(resolveStateDir(workspace), "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  for (const [jobId, payload] of Object.entries(jobFiles)) {
    fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
  fs.writeFileSync(
    path.join(resolveStateDir(workspace), "state.json"),
    `${JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs }, null, 2)}\n`,
    "utf8"
  );
}

export function initCommittedRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

export function runStopHook(repo, binDir, input) {
  return run("node", [STOP_HOOK], {
    cwd: repo,
    env: buildEnv(binDir),
    input: JSON.stringify({ cwd: repo, session_id: "sess-gate", ...input })
  });
}

export function countGateTurns(binDir) {
  const statePath = path.join(binDir, "fake-codex-state.json");
  return JSON.parse(fs.readFileSync(statePath, "utf8")).nextTurnId - 1;
}

export function repoWithTwoCommits() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0];\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");
  run("git", ["commit", "-am", "read the id"], { cwd: repo });
  return repo;
}

export function initTaskRepo() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return repo;
}

export function readFakeState(binDir) {
  return JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
}

export function resolveStateDirFor(repo, env) {
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = env.CLAUDE_PLUGIN_DATA;
  try {
    return resolveStateDir(repo);
  } finally {
    if (previous === undefined) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previous;
    }
  }
}

export function isolatedEnv(binDir) {
  return { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };
}

/**
 * Deletes a repository the way a user would after its Claude Code session ended: the session's
 * broker runs in the folder, and Windows does not delete a folder a process runs in.
 */
export function removeRepository(repo, env) {
  run("node", [SESSION_HOOK, "SessionEnd"], { cwd: repo, env, input: JSON.stringify({ hook_event_name: "SessionEnd", cwd: repo }) });
  fs.rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

/** Whether this system gives a job's worker something to be told by besides its process id. */
export const WORKERS_ARE_TOLD_APART = process.platform === "win32" || process.platform === "linux";

const PROCESS_MODULE_URL = pathToFileURL(path.join(PLUGIN_ROOT, "scripts", "lib", "process.mjs")).href;

/**
 * Starts a process that stands in for the worker of the job `jobId`: it makes itself known as
 * that job's worker the way a real one does, and stays until it is stopped. Resolves to the
 * child and to what the job's record holds of its worker: `pid`, and `worker`, which is null
 * where the system has nothing to tell a worker by. With `busy`, it holds its loop once it has
 * said who it is, and answers nothing from then on, like a worker in the middle of a command it
 * runs: until it is stopped.
 */
export function startStandInWorker(jobId, { busy = false } = {}) {
  const source = [
    `import { claimWorkerIdentity } from ${JSON.stringify(PROCESS_MODULE_URL)};`,
    "const worker = await claimWorkerIdentity(process.argv[1]);",
    "const line = JSON.stringify({ pid: process.pid, worker }) + String.fromCharCode(10);",
    "process.stdout.write(line, () => {",
    "  if (process.argv[2] === 'busy') {",
    "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
    "  }",
    "});",
    "setInterval(() => {}, 1000);"
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, jobId, ...(busy ? ["busy"] : [])], {
    stdio: ["ignore", "pipe", "inherit"]
  });
  return new Promise((resolve, reject) => {
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) {
        resolve({ child, ...JSON.parse(text) });
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`The stand-in worker ended early (${code}).`)));
  });
}

/**
 * What a job's record holds of a worker that is gone, where the process `pid` has its number now.
 * Null where the system has nothing to tell a worker by.
 */
export function workerThatIsGone(pid) {
  if (process.platform === "win32") {
    return { pipe: `codex-companion-worker-${pid}-task-gone` };
  }
  const birth = readProcessBirth(pid);
  return birth ? { ...birth, startTicks: "1" } : null;
}

export function latestJobId(repo, env) {
  const snapshot = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout);
  return (snapshot.running[0] ?? snapshot.latestFinished).id;
}
