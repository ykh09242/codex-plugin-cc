// What a session's start hook leaves for the commands its environment variables do not reach.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import { deadPid, initTaskRepo, removeRepository, resolveStateDirFor, SCRIPT, SESSION_HOOK } from "./runtime-helpers.mjs";
import { adoptClaudeSession, forgetClaudeSession, rememberClaudeSession } from "../plugins/codex/scripts/lib/claude-session.mjs";
import { TRANSCRIPT_PATH_ENV } from "../plugins/codex/scripts/lib/claude-session-transfer.mjs";
import { resolveStateDir } from "../plugins/codex/scripts/lib/state.mjs";
import { SESSION_ID_ENV } from "../plugins/codex/scripts/lib/tracked-jobs.mjs";

// Claude Code names its own process in CLAUDE_PID. This test process stands in for it: it runs
// for as long as the tests do, and no other test process has its number.
const CLAUDE = String(process.pid);
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

const sessionsDir = () => path.join(os.tmpdir(), "codex-companion-claude");
const sessionFile = (pid = CLAUDE) => path.join(sessionsDir(), `${pid}.json`);
const readSession = (pid = CLAUDE) => JSON.parse(fs.readFileSync(sessionFile(pid), "utf8"));

function runHook(event, input, env) {
  return run("node", [SESSION_HOOK, event], { cwd: input.cwd, env, input: JSON.stringify({ hook_event_name: event, ...input }) });
}

function adopted(env) {
  adoptClaudeSession(env);
  return env;
}

test("a command in a shell that got none of the session's values uses the state its hooks read", () => {
  const repo = initTaskRepo();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  const dataDir = makeTempDir();
  const transcriptPath = path.join(makeTempDir(), "session.jsonl");
  const hookEnv = { ...buildEnv(binDir), CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: dataDir };
  // What a PowerShell command gets where the hooks run in PowerShell too.
  const bareEnv = { ...buildEnv(binDir), CLAUDE_PID: CLAUDE };

  try {
    // No CLAUDE_ENV_FILE: a hook that runs in PowerShell has none to write.
    const started = runHook("SessionStart", { session_id: "sess-ps", transcript_path: transcriptPath, cwd: repo }, hookEnv);
    assert.equal(started.status, 0, started.stderr);

    const setup = run("node", [SCRIPT, "setup", "--enable-review-gate", "--json"], { cwd: repo, env: bareEnv });
    assert.equal(setup.status, 0, setup.stderr);
    const task = run("node", [SCRIPT, "task", "look around"], { cwd: repo, env: bareEnv });
    assert.equal(task.status, 0, task.stderr);

    // The Stop hook gets the data folder from Claude Code itself: this is the state it reads.
    const state = JSON.parse(fs.readFileSync(path.join(resolveStateDirFor(repo, hookEnv), "state.json"), "utf8"));
    assert.equal(state.config.stopReviewGate, true);
    assert.equal(state.jobs.length, 1);
    assert.equal(state.jobs[0].sessionId, "sess-ps");
    // Without the file, both went to the temp folder, where no hook looks.
    assert.equal(fs.existsSync(resolveStateDir(repo)), false);
  } finally {
    removeRepository(repo, hookEnv);
  }
  // The session's end took the file with it.
  assert.equal(fs.existsSync(sessionFile()), false);
});

test("a command keeps what its environment has and takes only what it lacks", () => {
  try {
    assert.equal(
      rememberClaudeSession({ sessionId: "sess-a", transcriptPath: "/sessions/a.jsonl" }, { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/a" }),
      true
    );
    const whole = { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/a", [SESSION_ID_ENV]: "sess-a", [TRANSCRIPT_PATH_ENV]: "/sessions/a.jsonl" };

    // PowerShell on Windows with Git Bash: the session id arrives, the two paths do not.
    assert.deepEqual(adopted({ CLAUDE_PID: CLAUDE, [SESSION_ID_ENV]: "sess-a" }), whole);
    // Where the hooks run in PowerShell too: nothing arrives.
    assert.deepEqual(adopted({ CLAUDE_PID: CLAUDE }), whole);

    // Values the command was given stay, and the transcript of another session is not taken.
    const given = { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/own", [SESSION_ID_ENV]: "sess-other" };
    assert.deepEqual(adopted({ ...given }), given);
    assert.deepEqual(adopted({ ...given, [TRANSCRIPT_PATH_ENV]: "/sessions/own.jsonl" }), { ...given, [TRANSCRIPT_PATH_ENV]: "/sessions/own.jsonl" });

    // Another Claude Code process, and a shell that names none, find nothing.
    assert.deepEqual(adopted({ CLAUDE_PID: String(process.ppid) }), { CLAUDE_PID: String(process.ppid) });
    assert.deepEqual(adopted({}), {});
    assert.deepEqual(adopted({ CLAUDE_PID: "not-a-number" }), { CLAUDE_PID: "not-a-number" });
  } finally {
    fs.rmSync(sessionFile(), { force: true });
  }
});

test("a file that is not this session's own is not used", () => {
  const env = { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/a" };
  try {
    rememberClaudeSession({ sessionId: "sess-a", transcriptPath: "/sessions/a.jsonl" }, env);
    // `claude` is what the system keeps of the Claude Code process, where it keeps anything: see the next test.
    const { claude: _claude, ...written } = readSession();
    assert.deepEqual(Object.keys(written).sort(), ["pluginData", "pluginRoot", "sessionId", "transcriptPath", "writtenAt"]);
    assert.equal(adopted({ CLAUDE_PID: CLAUDE })[PLUGIN_DATA_ENV], "/data/a");

    const lastBoot = Date.now() - os.uptime() * 1000;
    const notOurs = {
      "another copy of the plugin": JSON.stringify({ ...written, pluginRoot: `${written.pluginRoot}-other` }),
      // With nothing recorded of the process, the clock is what there is to go by.
      "a process from before the system last started": JSON.stringify({ ...written, writtenAt: new Date(lastBoot - 60 * 60 * 1000).toISOString() }),
      "no time of writing": JSON.stringify({ ...written, writtenAt: null }),
      "half a file": JSON.stringify(written).slice(0, 40),
      "not an object": "null"
    };
    for (const [what, content] of Object.entries(notOurs)) {
      fs.writeFileSync(sessionFile(), content);
      assert.deepEqual(adopted({ CLAUDE_PID: CLAUDE }), { CLAUDE_PID: CLAUDE }, what);
    }

    // Values of another type are not put into the environment.
    fs.writeFileSync(sessionFile(), JSON.stringify({ ...written, pluginData: ["/data/a"], sessionId: 7, transcriptPath: {} }));
    assert.deepEqual(adopted({ CLAUDE_PID: CLAUDE }), { CLAUDE_PID: CLAUDE });
  } finally {
    fs.rmSync(sessionFile(), { force: true });
  }
});

test("where the system tells a process from a later one with its number, that says whose file it is", () => {
  const env = { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/a" };
  // What Linux keeps of a process: the boot it runs in, and when within that boot it started.
  const proc = (startTicks) => ({
    platform: "linux",
    readFile: (file) => {
      if (file === "/proc/sys/kernel/random/boot_id") {
        return "boot-1\n";
      }
      if (file === `/proc/${CLAUDE}/stat` && startTicks) {
        return `${CLAUDE} (claude) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${startTicks} 0 0\n`;
      }
      throw new Error(`ENOENT: ${file}`);
    }
  });
  const dataFolderWith = (options) => {
    const commandEnv = { CLAUDE_PID: CLAUDE };
    adoptClaudeSession(commandEnv, options);
    return commandEnv[PLUGIN_DATA_ENV] ?? null;
  };
  try {
    assert.equal(rememberClaudeSession({ sessionId: "sess-a" }, env, proc("5000")), true);
    const written = readSession();
    assert.deepEqual(written.claude, { bootId: "boot-1", startTicks: "5000" });

    // A guest that was paused with its host has its clock set forward when it goes on: by the
    // clock, the file is then from before the system started. The process says otherwise.
    const longAgo = new Date(Date.now() - os.uptime() * 1000 - 60 * 60 * 1000).toISOString();
    fs.writeFileSync(sessionFile(), JSON.stringify({ ...written, writtenAt: longAgo }));
    assert.equal(dataFolderWith(proc("5000")), "/data/a");
    // Where the process cannot be looked up, the clock is what is left to go by.
    assert.equal(dataFolderWith(proc(null)), null);

    // Another Claude Code process was handed the number, and the file is not from before a restart.
    fs.writeFileSync(sessionFile(), JSON.stringify({ ...written, writtenAt: new Date().toISOString() }));
    assert.equal(dataFolderWith(proc("7777")), null);
    assert.equal(dataFolderWith(proc("5000")), "/data/a");
    assert.equal(dataFolderWith(proc(null)), "/data/a");
  } finally {
    fs.rmSync(sessionFile(), { force: true });
  }
});

test("a session's end removes what its start left, and not what a newer session of the process left", () => {
  const repo = initTaskRepo();
  const env = { ...process.env, CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: makeTempDir() };
  const start = (sessionId) => runHook("SessionStart", { session_id: sessionId, transcript_path: path.join(repo, `${sessionId}.jsonl`), cwd: repo }, env);
  const end = (sessionId) => runHook("SessionEnd", { session_id: sessionId, cwd: repo }, env);

  assert.equal(start("sess-1").status, 0);
  assert.equal(readSession().sessionId, "sess-1");
  // /clear: the same process starts another session, and the old one's end can come after it.
  assert.equal(start("sess-2").status, 0);
  assert.equal(end("sess-1").status, 0);
  assert.equal(readSession().sessionId, "sess-2");
  assert.equal(readSession().transcriptPath, path.join(repo, "sess-2.jsonl"));

  assert.equal(end("sess-2").status, 0);
  assert.equal(fs.existsSync(sessionFile()), false);
  // Nothing is left half-written beside it.
  assert.deepEqual(fs.readdirSync(sessionsDir()), []);
});

test("a starting session forgets the files of Claude Code processes that are gone", () => {
  const gone = String(deadPid());
  const running = String(process.ppid);
  try {
    rememberClaudeSession({ sessionId: "sess-running" }, { CLAUDE_PID: running, [PLUGIN_DATA_ENV]: "/data/a" });
    fs.writeFileSync(sessionFile(gone), JSON.stringify({ ...readSession(running), sessionId: "sess-gone" }));
    // What a start hook that was cut off between its two steps leaves.
    const cutOff = `${sessionFile(running)}.${gone}.tmp`;
    fs.writeFileSync(cutOff, "{");
    const unrelated = path.join(sessionsDir(), "notes.txt");
    fs.writeFileSync(unrelated, "kept\n");

    assert.equal(rememberClaudeSession({ sessionId: "sess-new" }, { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/a" }), true);

    assert.equal(fs.existsSync(sessionFile(gone)), false);
    assert.equal(fs.existsSync(cutOff), false);
    assert.equal(readSession(running).sessionId, "sess-running");
    assert.equal(readSession().sessionId, "sess-new");
    assert.equal(fs.readFileSync(unrelated, "utf8"), "kept\n");
  } finally {
    fs.rmSync(sessionsDir(), { recursive: true, force: true });
  }
});

test("without CLAUDE_PID nothing is written, and the end of a session removes nothing", () => {
  // Whatever a test before this one left: the folder is not there to begin with.
  fs.rmSync(sessionsDir(), { recursive: true, force: true });
  try {
    assert.equal(rememberClaudeSession({ sessionId: "sess-a" }, { [PLUGIN_DATA_ENV]: "/data/a" }), false);
    assert.equal(rememberClaudeSession({ sessionId: "sess-a" }, { CLAUDE_PID: "0", [PLUGIN_DATA_ENV]: "/data/a" }), false);
    assert.equal(fs.existsSync(sessionsDir()), false);

    rememberClaudeSession({ sessionId: "sess-a" }, { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/a" });
    forgetClaudeSession("sess-a", {});
    forgetClaudeSession("sess-other", { CLAUDE_PID: CLAUDE });
    assert.equal(readSession().sessionId, "sess-a");
    forgetClaudeSession("sess-a", { CLAUDE_PID: CLAUDE });
    assert.equal(fs.existsSync(sessionFile()), false);
  } finally {
    fs.rmSync(sessionsDir(), { recursive: true, force: true });
  }
});

test("a link where the folder should be is not followed", () => {
  // The temp folder can be shared with other users: a folder one of them put there in advance,
  // or a link to one, is not where a session's values are kept or read.
  const elsewhere = makeTempDir();
  fs.rmSync(sessionsDir(), { recursive: true, force: true });
  try {
    // A file that a command takes its values from when it lies in the folder itself: only where
    // it lies can be wrong with it.
    rememberClaudeSession({ sessionId: "sess-planted" }, { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/planted" });
    const planted = fs.readFileSync(sessionFile(), "utf8");
    assert.equal(adopted({ CLAUDE_PID: CLAUDE })[PLUGIN_DATA_ENV], "/data/planted");

    fs.rmSync(sessionsDir(), { recursive: true, force: true });
    fs.symlinkSync(elsewhere, sessionsDir(), "junction");
    fs.writeFileSync(path.join(elsewhere, `${CLAUDE}.json`), planted);
    assert.equal(fs.readFileSync(sessionFile(), "utf8"), planted);

    assert.equal(rememberClaudeSession({ sessionId: "sess-a" }, { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/a" }), false);
    assert.deepEqual(adopted({ CLAUDE_PID: CLAUDE }), { CLAUDE_PID: CLAUDE });
    forgetClaudeSession("sess-planted", { CLAUDE_PID: CLAUDE });
    assert.deepEqual(fs.readdirSync(elsewhere), [`${CLAUDE}.json`]);
    assert.equal(fs.readFileSync(path.join(elsewhere, `${CLAUDE}.json`), "utf8"), planted);
  } finally {
    fs.rmSync(sessionsDir(), { recursive: true, force: true });
  }
});

test("on Windows the file is used only where the temp folder is the user's own", { skip: process.platform !== "win32" && "elsewhere the files say whose they are" }, () => {
  // Windows keeps a user's temp folder in that user's profile folder, where nobody else writes.
  // TEMP can also name a folder that every user of the machine writes to, and a file another
  // user put there would have a command keep its jobs and settings in that user's folder.
  const env = { CLAUDE_PID: CLAUDE, [PLUGIN_DATA_ENV]: "/data/a" };
  const profile = process.env.USERPROFILE;
  try {
    assert.equal(rememberClaudeSession({ sessionId: "sess-a" }, env), true);
    assert.equal(adopted({ CLAUDE_PID: CLAUDE })[PLUGIN_DATA_ENV], "/data/a");

    // The same temp folder, as it is to a user whose profile folder it does not lie in.
    process.env.USERPROFILE = makeTempDir();
    assert.deepEqual(adopted({ CLAUDE_PID: CLAUDE }), { CLAUDE_PID: CLAUDE });
    assert.equal(rememberClaudeSession({ sessionId: "sess-b" }, env), false);
    forgetClaudeSession("sess-a", { CLAUDE_PID: CLAUDE });
    assert.equal(readSession().sessionId, "sess-a");

    // A profile folder that only begins with the same letters is another folder.
    process.env.USERPROFILE = profile.slice(0, -1);
    assert.deepEqual(adopted({ CLAUDE_PID: CLAUDE }), { CLAUDE_PID: CLAUDE });

    process.env.USERPROFILE = profile;
    assert.equal(adopted({ CLAUDE_PID: CLAUDE })[PLUGIN_DATA_ENV], "/data/a");
  } finally {
    process.env.USERPROFILE = profile;
    fs.rmSync(sessionsDir(), { recursive: true, force: true });
  }
});
