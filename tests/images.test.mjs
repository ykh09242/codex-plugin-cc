import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { parseArgs } from "../plugins/codex/scripts/lib/args.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp() {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  fs.mkdirSync(path.join(repo, "shots"));
  fs.writeFileSync(path.join(repo, "shots", "broken.png"), "png bytes");
  fs.writeFileSync(path.join(repo, "mockup.JPG"), "jpg bytes");
  fs.writeFileSync(path.join(repo, "notes.txt"), "text");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-images" };
  const readFakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  return { repo, env, readFakeState };
}

async function waitFor(predicate, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for condition.");
}

test("parseArgs collects a repeatable value option into an array", () => {
  const { options, positionals } = parseArgs(["--image", "a.png", "--image=b.png", "fix", "it"], {
    valueOptions: ["image"],
    repeatableOptions: ["image"]
  });
  assert.deepEqual(options.image, ["a.png", "b.png"]);
  assert.deepEqual(positionals, ["fix", "it"]);
});

test("--image sends each image with the prompt, resolved against the working directory", () => {
  const { repo, env, readFakeState } = setUp();
  const result = run("node", [SCRIPT, "task", "--write", "--image", "shots/broken.png", "--image", "mockup.JPG", "match the mockup"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const turn = readFakeState().lastTurnStart;
  const [request, ...guidance] = turn.textInputs;
  assert.equal(request, "match the mockup");
  assert.equal(guidance.length, 1);
  assert.match(guidance[0].trim(), /^\[Codex companion undo\].*apply_patch/);
  assert.deepEqual(turn.images, [path.join(repo, "shots", "broken.png"), path.join(repo, "mockup.JPG")]);
});

test("--image refuses files that are missing or not images", () => {
  const { repo, env } = setUp();
  const notImage = run("node", [SCRIPT, "task", "--image", "notes.txt", "look"], { cwd: repo, env });
  assert.notEqual(notImage.status, 0);
  assert.match(notImage.stderr, /--image takes a PNG, JPEG, GIF or WebP file; got "notes\.txt"\./);
  const missing = run("node", [SCRIPT, "task", "--image", "gone.png", "look"], { cwd: repo, env });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--image: no such file "gone\.png"\./);
});

test("a background task keeps its images", async () => {
  const { repo, env, readFakeState } = setUp();
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "--image", "shots/broken.png", "why does it look broken"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job.status === "completed");
  assert.deepEqual(readFakeState().lastTurnStart.images, [path.join(repo, "shots", "broken.png")]);
});
