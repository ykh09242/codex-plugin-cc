import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { UNANSWERED_QUESTION_REPLY, declineServerRequest } from "../plugins/codex/scripts/lib/app-server.mjs";
import { renderCodexQuestions } from "../plugins/codex/scripts/lib/render.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp(behavior) {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: "sess-questions" };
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

test("a question Codex asks mid-run is answered with: take the option you recommend", () => {
  const questions = [{ id: "db_choice", header: "Database", question: "Which one?", options: [] }, { header: "No id" }];
  assert.deepEqual(declineServerRequest("item/tool/requestUserInput", { questions }), {
    answers: { db_choice: { answers: [UNANSWERED_QUESTION_REPLY] } }
  });
  assert.match(UNANSWERED_QUESTION_REPLY, /option you recommend/);
});

test("rescue results list Codex's questions and how to answer them", () => {
  const { repo, env, readFakeState } = setUp("asks-questions");
  const result = run("node", [SCRIPT, "task", "plan the cache"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Planned the cache on Redis\.\n\nQuestions from Codex:\n- Database: Which database should the cache use\?\n  Options: Redis \(Recommended\); SQLite\n- Should cached entries expire after an hour\?\n  Options: Yes; No\nNobody could answer during the run, so Codex was told to go with the option it recommends and say what it assumed\./
  );
  const { job } = JSON.parse(run("node", [SCRIPT, "result", "--json"], { cwd: repo, env }).stdout);
  assert.ok(result.stdout.includes(`/codex:rescue --resume ${job.id} <your answers>.`));
  assert.deepEqual(readFakeState().serverRequestResponses, [
    { result: { answers: { db_choice: { answers: [UNANSWERED_QUESTION_REPLY] } } }, error: null }
  ]);
});

test("a background rescue job keeps Codex's questions for status --json and result", async () => {
  const { repo, env } = setUp("asks-questions");
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "plan the cache"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);
  await waitFor(() => JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job.status === "completed");

  const stored = run("node", [SCRIPT, "result", jobId, "--json"], { cwd: repo, env });
  assert.equal(stored.status, 0, stored.stderr);
  const payload = JSON.parse(stored.stdout);
  assert.deepEqual(payload.storedJob.result.questions, [
    { header: "Database", question: "Which database should the cache use?", options: ["Redis (Recommended)", "SQLite"], assumed: true },
    { header: null, question: "Should cached entries expire after an hour?", options: ["Yes", "No"], assumed: false }
  ]);
  const rendered = run("node", [SCRIPT, "result", jobId], { cwd: repo, env });
  assert.match(rendered.stdout, /Questions from Codex:\n- Database: Which database should the cache use\?/);
  assert.ok(rendered.stdout.includes(`/codex:rescue --resume ${jobId} <your answers>.`));
});

test("renderCodexQuestions leaves out the assumption note when Codex only ended with questions", () => {
  assert.equal(renderCodexQuestions([]), "");
  assert.equal(
    renderCodexQuestions([{ header: null, question: "Ship it?", options: [], assumed: false }]),
    "\nQuestions from Codex:\n- Ship it?\nAnswer them with /codex:rescue --resume <job-id> <your answers>.\n"
  );
});
