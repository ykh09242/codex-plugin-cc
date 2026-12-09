import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run, writeExecutable } from "./helpers.mjs";
import { SCRIPT, initTaskRepo } from "./runtime-helpers.mjs";
import { readJobProgressPreview } from "../plugins/codex/scripts/lib/job-control.mjs";

// A git on PATH that logs each call and hands it to the real one.
function installLoggingGit(binDir) {
  const realGit = process.env.PATH.split(path.delimiter)
    .map((dir) => path.join(dir, "git"))
    .find((file) => fs.existsSync(file));
  const log = path.join(binDir, "git.log");
  writeExecutable(path.join(binDir, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${realGit}" "$@"\n`);
  return () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
}

test("an adversarial review reads each diff once and resolves its target once", { skip: process.platform === "win32" }, () => {
  const repo = initTaskRepo();
  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const readGitCalls = installLoggingGit(binDir);
  const env = { ...buildEnv(binDir), CLAUDE_PLUGIN_DATA: makeTempDir() };

  const result = run("node", [SCRIPT, "adversarial-review"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const calls = readGitCalls();
  // The diffs used to be read once to size them and again to inline them, and the working tree
  // state was listed three times.
  assert.equal(calls.filter((call) => / diff --cached --binary /.test(` ${call} `)).length, 1);
  assert.equal(calls.filter((call) => /core\.quotePath=false diff --binary /.test(call)).length, 1);
  assert.equal(calls.filter((call) => / ls-files --others /.test(` ${call} `)).length, 2);
  assert.match(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"), /\+changed/);
});

test("the status preview finds a long log's last progress lines past a large block", () => {
  const logFile = path.join(makeTempDir(), "job.log");
  const progress = Array.from({ length: 10 }, (_, index) => `[2026-12-08T00:00:0${index}.000Z] Step ${index}.`);
  const bigBlock = `\n[2026-12-08T00:00:10.000Z] Assistant message\n${"x".repeat(300 * 1024)}\n`;
  fs.writeFileSync(logFile, `${progress.join("\n")}\n${bigBlock}[2026-12-08T00:00:11.000Z] Café done é.\n`);

  assert.deepEqual(readJobProgressPreview(logFile, 3), ["Step 8.", "Step 9.", "Café done é."]);
  assert.deepEqual(readJobProgressPreview(logFile, 0), []);
  assert.deepEqual(readJobProgressPreview(path.join(path.dirname(logFile), "missing.log"), 3), []);
});
