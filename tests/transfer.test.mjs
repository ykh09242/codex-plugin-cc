// `/codex:transfer`: which thread Codex imported the Claude session to, read from the import's own result.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { ROOT, SCRIPT } from "./runtime-helpers.mjs";
import { comparableSourcePath } from "../plugins/codex/scripts/lib/codex.mjs";

const CODEX_LIB = pathToFileURL(path.join(ROOT, "plugins", "codex", "scripts", "lib", "codex.mjs")).href;

function setUp(behavior = "review-ok", extraEnv = {}) {
  const home = makeTempDir();
  const repo = path.join(home, "repo");
  const binDir = makeTempDir();
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  const sourcePath = path.join(projectDir, "session.jsonl");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(
    sourcePath,
    [
      { type: "user", cwd: repo, message: { role: "user", content: "Look at the parser." } },
      { type: "assistant", cwd: repo, message: { role: "assistant", content: "The parser is fine." } }
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
    "utf8"
  );
  const codexHome = path.join(home, ".codex");
  const env = { ...buildEnv(binDir), HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, ...extraEnv };
  const transfer = (args = [], moreEnv = {}) =>
    run("node", [SCRIPT, "transfer", "--source", sourcePath, ...args], { cwd: repo, env: { ...env, ...moreEnv } });
  const fakeState = () => JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  const ledgerPath = path.join(codexHome, "external_agent_session_imports.json");
  return { repo, env, sourcePath, transfer, fakeState, ledgerPath };
}

function grow(sourcePath, repo) {
  fs.appendFileSync(sourcePath, `${JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "One more thing." } })}\n`);
}

test("the transfer slash-command template passes the same path with spaces as the direct CLI", (t) => {
  const bash = process.platform === "win32"
    ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe")
    : "bash";
  if (run(bash, ["--version"]).error?.code === "ENOENT") {
    t.skip("Bash is unavailable");
    return;
  }
  const { repo, env, sourcePath, fakeState } = setUp();
  const source = path.join(path.dirname(sourcePath), "session with spaces.jsonl");
  fs.renameSync(sourcePath, source);
  const pluginRoot = path.join(ROOT, "plugins", "codex");
  const template = fs.readFileSync(path.join(pluginRoot, "commands", "transfer.md"), "utf8").replace(/\r\n/g, "\n");
  const block = template.match(/```!\n([\s\S]*?)\n```/);
  assert.ok(block, "transfer must run its fenced shell command");
  const raw = `--source "${source.replaceAll("\\", "/")}" --json`;
  const slash = run(bash, ["--noprofile", "--norc", "-s"], {
    cwd: repo,
    env: { ...env, CLAUDE_PLUGIN_ROOT: pluginRoot, SHELL: bash },
    input: `${block[1].replace("$ARGUMENTS", () => raw)}\n`
  });
  assert.equal(slash.status, 0, slash.stderr);
  const imported = JSON.parse(slash.stdout);
  assert.equal(imported.imported, true);

  const direct = run("node", [SCRIPT, "transfer", "--source", source, "--json"], { cwd: repo, env });
  assert.equal(direct.status, 0, direct.stderr);
  const same = JSON.parse(direct.stdout);
  assert.equal(same.imported, false);
  assert.equal(same.threadId, imported.threadId);
  assert.equal(fakeState().threads.length, 1);
});

test("transfer returns the thread Codex made when the conversation grows during the import", () => {
  const { transfer, fakeState, sourcePath } = setUp("review-ok", { FAKE_CODEX_IMPORT_SOURCE_GROWS: "1" });
  const before = fs.readFileSync(sourcePath, "utf8");

  const result = transfer(["--json"]);

  // The file is no longer the one Codex read, so looking the thread up by the file's hash failed.
  assert.notEqual(fs.readFileSync(sourcePath, "utf8"), before);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.threadId, "thr_1");
  assert.equal(payload.imported, true);
  assert.equal(payload.sourceChanged, undefined);
  assert.equal(fakeState().threads.length, 1);
});

test("transfer of a session Codex already has returns that thread and says nothing new was imported", () => {
  const { transfer, fakeState } = setUp();
  assert.equal(transfer(["--json"]).status, 0);

  const again = transfer(["--json"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(
    { threadId: JSON.parse(again.stdout).threadId, imported: JSON.parse(again.stdout).imported },
    { threadId: "thr_1", imported: false }
  );
  assert.equal(fakeState().threads.length, 1);

  const text = transfer();
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Codex already has this Claude session from an earlier transfer, so nothing new was imported\.\nCodex session ID: thr_1\nResume in Codex: codex resume thr_1\n$/);
});

test("transfer of a session that went on is added to the thread Codex already has", () => {
  const { transfer, fakeState, sourcePath, repo } = setUp();
  assert.equal(transfer(["--json"]).status, 0);
  grow(sourcePath, repo);

  const again = transfer(["--json"]);

  assert.equal(again.status, 0, again.stderr);
  const payload = JSON.parse(again.stdout);
  assert.equal(payload.threadId, "thr_1");
  assert.equal(payload.imported, true);
  assert.equal(fakeState().threads.length, 1);
  assert.equal(fakeState().threads[0].visibleMessages.length, 3);
});

test("transfer says so when Codex leaves the newer part of a session out", () => {
  const { transfer, sourcePath, repo } = setUp("review-ok", { FAKE_CODEX_IMPORT_SKIPS_GROWN: "1" });
  assert.equal(transfer(["--json"]).status, 0);
  grow(sourcePath, repo);

  const again = transfer(["--json"]);
  assert.equal(again.status, 0, again.stderr);
  const payload = JSON.parse(again.stdout);
  assert.equal(payload.threadId, "thr_1");
  assert.equal(payload.imported, false);
  assert.equal(payload.sourceChanged, true);

  const text = transfer();
  assert.match(
    text.stdout,
    /^Codex already has this Claude session from an earlier transfer and added nothing this time: the thread has the session as it was then, without what was said since\.\nCodex session ID: thr_1\n/
  );
});

test("transfer reports the stage and reason of an import Codex refused", () => {
  const { transfer, ledgerPath } = setUp("external-import-rejects");

  const result = transfer();

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /Codex could not import the Claude session \(session_load, failed_to_read_session\): the session file is not a conversation Codex can read/
  );
  assert.equal(fs.existsSync(ledgerPath), false);
});

test("transfer names the threads when Codex has the session under more than one", () => {
  const { transfer, ledgerPath, sourcePath } = setUp();
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const record = (threadId, hash) => ({
    source_path: fs.realpathSync(sourcePath),
    content_sha256: hash,
    imported_thread_id: threadId,
    imported_at: 1,
    source_modified_at: null
  });
  fs.writeFileSync(ledgerPath, JSON.stringify({ records: [record("thr_old_a", "a".repeat(64)), record("thr_old_b", "b".repeat(64))] }));

  const result = transfer();

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /Codex has imported this Claude session to more than one thread \(thr_old_a, thr_old_b\) and added nothing new this time\. Continue the one you want with `codex resume <id>`\./
  );
});

test("an import whose completion never arrives is read from Codex's import history", () => {
  const { repo, env, sourcePath, fakeState } = setUp("review-ok", { FAKE_CODEX_IMPORT_NO_COMPLETION: "1" });
  const script = `
    const { importExternalAgentSession } = await import(${JSON.stringify(CODEX_LIB)});
    const result = await importExternalAgentSession(process.cwd(), { sourcePath: ${JSON.stringify(sourcePath)}, completionTimeoutMs: 300 });
    console.log(JSON.stringify({ threadId: result.threadId, imported: result.imported }));
  `;

  const result = run("node", ["--input-type=module", "-e", script], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { threadId: "thr_1", imported: true });
  assert.equal(fakeState().threads.length, 1);
});

test("a ledger alias of the same file finds the existing import on the second transfer", () => {
  const { transfer, sourcePath, fakeState } = setUp();
  const alias = path.join(path.dirname(path.dirname(sourcePath)), "alias");
  fs.symlinkSync(path.dirname(sourcePath), alias, process.platform === "win32" ? "junction" : "dir");
  const env = { FAKE_CODEX_LEDGER_ALIAS: path.join(alias, path.basename(sourcePath)) };
  const first = transfer(["--json"], env);
  assert.equal(first.status, 0, first.stderr);
  const next = transfer(["--json"], env);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(JSON.parse(next.stdout).threadId, JSON.parse(first.stdout).threadId);
  assert.equal(JSON.parse(next.stdout).imported, false);
  assert.equal(fakeState().threads.length, 1);
});

test("Codex's Windows form of a path is the same file as Node's", () => {
  assert.equal(comparableSourcePath("\\\\?\\C:\\Users\\Me\\.claude\\projects\\p\\s.jsonl", "win32"), "c:\\users\\me\\.claude\\projects\\p\\s.jsonl");
  assert.equal(comparableSourcePath("C:\\Users\\me\\.claude\\projects\\p\\s.jsonl", "win32"), "c:\\users\\me\\.claude\\projects\\p\\s.jsonl");
  assert.equal(comparableSourcePath("\\\\?\\UNC\\server\\share\\s.jsonl", "win32"), "\\\\server\\share\\s.jsonl");
  assert.equal(comparableSourcePath("\\\\server\\share\\s.jsonl", "win32"), "\\\\server\\share\\s.jsonl");
  // Elsewhere a path is taken as it is: case tells files apart.
  assert.equal(comparableSourcePath("/home/Me/s.jsonl", "linux"), "/home/Me/s.jsonl");
});

test("a second transfer on Windows finds the thread under the path form Codex recorded", { skip: process.platform !== "win32" }, () => {
  const { transfer, ledgerPath } = setUp("review-ok", { FAKE_CODEX_IMPORT_VERBATIM_PATHS: "1" });

  const first = transfer(["--json"]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).threadId, "thr_1");
  assert.match(JSON.parse(fs.readFileSync(ledgerPath, "utf8")).records[0].source_path, /^\\\\\?\\/);

  const again = transfer(["--json"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(
    { threadId: JSON.parse(again.stdout).threadId, imported: JSON.parse(again.stdout).imported },
    { threadId: "thr_1", imported: false }
  );
});
