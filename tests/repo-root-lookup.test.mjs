import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, withPath } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

// A logging git ahead of the real one on PATH. On Windows a shim would have to be an .exe for a
// shell-less spawn to find it, and how often git starts does not depend on the platform.
test("a command asks git for the repository root once, not on every state read", { skip: process.platform === "win32" && "needs a shell script git shim" }, () => {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const shimDir = makeTempDir();
  const logFile = path.join(shimDir, "git.log");
  const realGit = run("sh", ["-c", "command -v git"]).stdout.trim();
  fs.writeFileSync(path.join(shimDir, "git"), `#!/bin/sh\necho "$@" >> '${logFile}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const baseEnv = buildEnv(binDir);
  const env = withPath(baseEnv, `${shimDir}${path.delimiter}${baseEnv.PATH}`);

  for (const args of [["task", "look around"], ["status"], ["result"]]) {
    fs.writeFileSync(logFile, "");
    const result = run("node", [SCRIPT, ...args], { cwd: repo, env });
    assert.equal(result.status, 0, result.stderr);
    const lookups = fs.readFileSync(logFile, "utf8").split("\n").filter((line) => line.includes("--show-toplevel"));
    // A task run used to start git about 70 times for this alone.
    assert.equal(lookups.length, 1, `${args[0]}: ${lookups.length} root lookups`);
  }
});
