import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setUp(behavior, sessionId = "sess-ask") {
  const repo = makeTempDir();
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  const env = { ...buildEnv(binDir), CODEX_COMPANION_SESSION_ID: sessionId };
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

/** The id of the job started last. */
function latestJobId(repo, env) {
  const { latestFinished, recent } = JSON.parse(run("node", [SCRIPT, "status", "--all", "--json"], { cwd: repo, env }).stdout);
  return (latestFinished ?? recent?.[0]).id;
}

function readJob(repo, env, jobId) {
  return JSON.parse(run("node", [SCRIPT, "status", jobId, "--json"], { cwd: repo, env }).stdout).job;
}

test("ask puts a side question to a running rescue job without stopping it", async () => {
  const { repo, env, readFakeState } = setUp("interruptible-long-task");
  const launched = run("node", [SCRIPT, "task", "--background", "--json", "slow work"], { cwd: repo, env });
  assert.equal(launched.status, 0, launched.stderr);
  const jobId = JSON.parse(launched.stdout).jobId;
  const running = await waitFor(() => {
    const job = readJob(repo, env, jobId);
    return job.status === "running" && job.turnId ? job : null;
  });

  // Without a job id it asks the session's running rescue job.
  const asked = run("node", [SCRIPT, "ask", "what", "are", "you", "doing?"], { cwd: repo, env });
  assert.equal(asked.status, 0, asked.stderr);
  assert.match(asked.stdout, new RegExp(`^# Codex Answer\\n\\nAsked ${jobId} \\(still running\\): what are you doing\\?\\n\\nSide answer: what are you doing\\?\\n\\nThe question and answer stay out of the job's thread, and the job keeps running\\.\\n`));

  const json = JSON.parse(run("node", [SCRIPT, "ask", jobId, "which", "file?", "--json"], { cwd: repo, env }).stdout);
  assert.deepEqual(json, {
    jobId,
    threadId: running.threadId,
    turnId: running.turnId,
    running: true,
    question: "which file?",
    answer: "Side answer: which file?"
  });

  assert.deepEqual(readFakeState().samples, [
    { threadId: running.threadId, turnId: running.turnId, inProgress: true, prompt: "what are you doing?" },
    { threadId: running.threadId, turnId: running.turnId, inProgress: true, prompt: "which file?" }
  ]);
  assert.equal(readJob(repo, env, jobId).status, "running");
  assert.match(fs.readFileSync(running.logFile, "utf8"), /Asked by user \(not added to the thread\): what are you doing\?/);

  assert.equal(run("node", [SCRIPT, "cancel", jobId], { cwd: repo, env }).status, 0);
});

test("ask loads a finished rescue job's thread and asks about its last turn", () => {
  const { repo, env, readFakeState } = setUp();
  const done = run("node", [SCRIPT, "task", "--json", "fix the bug"], { cwd: repo, env });
  assert.equal(done.status, 0, done.stderr);
  const { threadId } = JSON.parse(done.stdout);
  const jobId = latestJobId(repo, env);

  const asked = run("node", [SCRIPT, "ask", "why", "that", "fix?"], { cwd: repo, env });
  assert.equal(asked.status, 0, asked.stderr);
  assert.ok(
    asked.stdout.includes(
      `: why that fix?\n\nSide answer: why that fix?\n\nThe question and answer stay out of the job's thread; continue it with /codex:rescue --resume ${jobId}.\n`
    ),
    asked.stdout
  );
  const state = readFakeState();
  assert.equal(state.lastThreadResume.threadId, threadId);
  assert.deepEqual(state.samples.map((sample) => [sample.threadId, sample.inProgress]), [[threadId, false]]);
});

test("ask says when Codex tried a tool instead of answering", () => {
  const { repo, env } = setUp("sample-tool-call");
  assert.equal(run("node", [SCRIPT, "task", "fix the bug"], { cwd: repo, env }).status, 0);
  const asked = run("node", [SCRIPT, "ask", "--json", "run the tests?"], { cwd: repo, env });
  assert.equal(asked.status, 0, asked.stderr);
  assert.equal(JSON.parse(asked.stdout).answer, null);
  const rendered = run("node", [SCRIPT, "ask", "run the tests?"], { cwd: repo, env });
  // Codex reports no text for a tool call and for an answer that ended without text alike.
  assert.match(
    rendered.stdout,
    /Codex returned no text for this question: it either tried to use a tool, which a side question cannot, or ended without writing an answer\. Ask about what it has already seen or done\./
  );
  assert.doesNotMatch(rendered.stdout, /did not answer in words/);
});

test("ask about an earlier job names that job as the one to continue", () => {
  const { repo, env } = setUp();
  assert.equal(run("node", [SCRIPT, "task", "fix the parser"], { cwd: repo, env }).status, 0);
  const first = latestJobId(repo, env);
  assert.equal(run("node", [SCRIPT, "task", "--fresh", "fix the lexer"], { cwd: repo, env }).status, 0);
  const second = latestJobId(repo, env);
  assert.notEqual(first, second);

  // A bare --resume would continue the second job, not the one that was asked.
  const asked = run("node", [SCRIPT, "ask", first, "what did you change?"], { cwd: repo, env });
  assert.equal(asked.status, 0, asked.stderr);
  assert.ok(asked.stdout.includes(`continue it with /codex:rescue --resume ${first}.\n`), asked.stdout);
});

test("ask takes what the user typed on stdin and keeps its backticks, dollar signs and quotes", () => {
  const { repo, env, readFakeState } = setUp();
  assert.equal(run("node", [SCRIPT, "task", "fix the parser"], { cwd: repo, env }).status, 0);
  const first = latestJobId(repo, env);
  assert.equal(run("node", [SCRIPT, "task", "--fresh", "fix the lexer"], { cwd: repo, env }).status, 0);

  // The command file hands over the raw arguments through a quoted heredoc, which adds a line
  // end. Put between double quotes in a shell line, this text did not run at all.
  const typed = `${first} --json why \`parseArgs\`? it's $HOME, $(whoami) and "two words" \\d+`;
  const asked = run("node", [SCRIPT, "ask", "--args-stdin"], { cwd: repo, env, input: `${typed}\n` });
  assert.equal(asked.status, 0, asked.stderr);
  const answer = JSON.parse(asked.stdout);
  assert.equal(answer.jobId, first);
  assert.equal(answer.question, "why `parseArgs`? it's $HOME, $(whoami) and two words \\d+");
  assert.equal(readFakeState().samples.at(-1).prompt, answer.question);

  const quoted = run("node", [SCRIPT, "ask", "--args-stdin"], {
    cwd: repo,
    env,
    input: String.raw`${first} --json "explain \"foo\"  in C:\Space Name with \d+"`
  });
  assert.equal(quoted.status, 0, quoted.stderr);
  const question = String.raw`explain "foo"  in C:\Space Name with \d+`;
  assert.equal(JSON.parse(quoted.stdout).question, question);
  assert.equal(readFakeState().samples.at(-1).prompt, question);

  // A Windows line end is dropped like any other, and no text is still no question.
  const windows = run("node", [SCRIPT, "ask", "--args-stdin"], { cwd: repo, env, input: `${first} --json and now?\r\n` });
  assert.equal(JSON.parse(windows.stdout).question, "and now?");
  const empty = run("node", [SCRIPT, "ask", "--args-stdin"], { cwd: repo, env, input: "\n" });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /Say what to ask Codex: \/codex:ask \[job-id\] <question>\./);
});

test("ask needs a question and a rescue job", () => {
  const { repo, env } = setUp();
  const noJob = run("node", [SCRIPT, "ask", "anything?"], { cwd: repo, env });
  assert.notEqual(noJob.status, 0);
  assert.match(noJob.stderr, /No Codex rescue job to ask yet\. Start one with \/codex:rescue\./);

  const review = run("node", [SCRIPT, "review", "--json"], { cwd: repo, env });
  assert.equal(review.status, 0, review.stderr);
  const reviewJob = JSON.parse(run("node", [SCRIPT, "status", "--json"], { cwd: repo, env }).stdout).latestFinished;
  const askReview = run("node", [SCRIPT, "ask", reviewJob.id, "why?"], { cwd: repo, env });
  assert.notEqual(askReview.status, 0);
  assert.match(askReview.stderr, /is a review; \/codex:ask asks rescue jobs\./);

  assert.equal(run("node", [SCRIPT, "task", "fix the bug"], { cwd: repo, env }).status, 0);
  const empty = run("node", [SCRIPT, "ask"], { cwd: repo, env });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /Say what to ask Codex: \/codex:ask \[job-id\] <question>\./);
});
