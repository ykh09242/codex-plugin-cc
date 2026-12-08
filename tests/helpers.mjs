import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

// Keeps a test file that is run on its own isolated too; `npm test` loads it first already.
import "./test-env.mjs";

export function makeTempDir(prefix = "codex-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

// Never through a shell unless a test asks: the tests run node and git, which Windows finds as .exe
// files on PATH, and cmd.exe would split arguments with spaces ("git commit -m 'two words'") and
// read ^, <, > and & in them.
// Longer than any command a test runs takes on a slow Windows runner, and far shorter than the CI
// job's limit: a command that hangs fails its test and names itself instead of stalling the run.
const RUN_TIMEOUT_MS = 120000;

export function run(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS;
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    shell: options.shell ?? false,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    windowsHide: true
  });
  if (result.error?.code === "ETIMEDOUT") {
    result.stderr = `${result.stderr ?? ""}\n[tests] \`${[command, ...args].join(" ")}\` did not finish within ${timeoutMs / 1000}s and was stopped.\n`;
  }
  return result;
}

/**
 * The environment with PATH set to `value`. Windows spells the variable Path and treats names
 * case-insensitively, so a copied environment that adds PATH would carry two of them.
 */
export function withPath(env, value) {
  const next = {};
  for (const [key, entry] of Object.entries(env)) {
    if (key.toUpperCase() !== "PATH") {
      next[key] = entry;
    }
  }
  next.PATH = value;
  return next;
}

/**
 * The repository root as git reports it, which the plugin keys its workspaces by. On Windows it
 * has forward slashes and long folder names, unlike the 8.3 temp paths tests create folders in.
 */
export function workspaceRootOf(repo) {
  return run("git", ["rev-parse", "--show-toplevel"], { cwd: repo }).stdout.trim();
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
}
