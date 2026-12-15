// What a Claude Code session's start hook knows and that session's commands need.
//
// The hook hands the session id, the transcript path and the plugin's data folder to the session's
// commands through CLAUDE_ENV_FILE. On Windows a command that runs in PowerShell receives none of
// the values that are paths, and where the hooks themselves run in PowerShell (no Git Bash) there
// is no such file to write. A command without the data folder keeps its jobs and settings in the
// temp folder, apart from the state its own hooks read: a review gate turned on there never guards
// a stop, and a session's end never finds the runtime its commands started.
//
// Claude Code v2.1.214 and later names its own process to hooks and commands alike in CLAUDE_PID.
// So the hook also leaves the values in a file named after that process, and a command that lacks
// one of them reads it there.
//
// The file lies in the temp folder, so it reaches a command only where that is the folder the
// hook wrote to. A sandboxed command is given a temp folder of its own (on macOS and Linux;
// Windows has no sandbox) and finds no file there: it works as it did before there was one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { isProcessAlive, matchesProcessIdentity, readProcessBirth, startedBeforeLastBoot } from "./process.mjs";

const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const TRANSCRIPT_PATH_ENV = "CODEX_COMPANION_TRANSCRIPT_PATH";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

// How many files a starting session looks at for a process that is gone.
const MAX_FILES_CHECKED_PER_START = 200;

function claudePid(env) {
  const pid = Number(env.CLAUDE_PID);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function text(value) {
  return typeof value === "string" && value ? value : null;
}

/** The same folder however it was spelled: by a hook's command line, or by a shell's own path. */
function canonical(folder) {
  let resolved = folder;
  try {
    resolved = fs.realpathSync.native(folder);
  } catch {
    // A folder that cannot be resolved is compared as written.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Whether the system says whose a file is. Windows has no owner that a script reads this way.
const FILES_NAME_THEIR_OWNER = typeof process.getuid === "function";

function ownedByThisUser(stat) {
  return !FILES_NAME_THEIR_OWNER || stat.uid === process.getuid();
}

/**
 * Whether the temp folder is one that only this user writes to, where the files in it cannot be
 * asked for their owner. It is when it lies in the user's own profile folder, which is where
 * Windows puts it. TEMP can also name a folder that every user of the machine writes to.
 */
function tempFolderIsThisUsersOwn() {
  if (FILES_NAME_THEIR_OWNER) {
    return true;
  }
  try {
    const home = canonical(os.homedir());
    return canonical(os.tmpdir()).startsWith(home.endsWith(path.sep) ? home : `${home}${path.sep}`);
  } catch {
    return false;
  }
}

/**
 * The folder the files are kept in, or null where it is not a folder of this user's own: the
 * temp folder can be one that every user of the machine writes to, and a file that another
 * user put there would have a command keep its jobs and settings in a folder of that user's.
 */
function sessionsDir({ create = false } = {}) {
  if (!tempFolderIsThisUsersOwn()) {
    return null;
  }
  const dir = path.join(os.tmpdir(), "codex-companion-claude");
  try {
    if (create) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && ownedByThisUser(stat) ? dir : null;
  } catch {
    return null;
  }
}

function readSessionFile(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !ownedByThisUser(stat)) {
      return null;
    }
    const session = JSON.parse(fs.readFileSync(file, "utf8"));
    return session && typeof session === "object" ? session : null;
  } catch {
    return null;
  }
}

/**
 * Removes the files of Claude Code processes that are gone. One that was killed never ran its
 * session's end, and its process id can be handed to another Claude Code later.
 */
function forgetEndedProcesses(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names.slice(0, MAX_FILES_CHECKED_PER_START)) {
    // `<claude pid>.json`, or what a writer that was cut off left: `<claude pid>.json.<its pid>.tmp`.
    const match = /^(\d+)\.json(?:\.(\d+)\.tmp)?$/.exec(name);
    if (!match || isProcessAlive(Number(match[2] ?? match[1]))) {
      continue;
    }
    try {
      fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      // Left for the next start.
    }
  }
}

/**
 * Leaves what the starting session's commands need where they can find it by CLAUDE_PID. Returns
 * whether it was written; without CLAUDE_PID nothing is, and nothing reads it either. `options`
 * is how a process is looked up (see readProcessBirth).
 */
export function rememberClaudeSession({ sessionId = null, transcriptPath = null } = {}, env = process.env, options = {}) {
  const pid = claudePid(env);
  const dir = pid ? sessionsDir({ create: true }) : null;
  if (!dir) {
    return false;
  }
  forgetEndedProcesses(dir);
  const file = path.join(dir, `${pid}.json`);
  const pending = `${file}.${process.pid}.tmp`;
  // What tells this Claude Code process from a later one with its number, where the system keeps it.
  const claude = readProcessBirth(pid, options);
  const session = `${JSON.stringify({
    pluginRoot: canonical(PLUGIN_ROOT),
    pluginData: text(env[PLUGIN_DATA_ENV]),
    sessionId: text(sessionId),
    transcriptPath: text(transcriptPath),
    writtenAt: new Date().toISOString(),
    ...(claude ? { claude } : {})
  })}\n`;
  try {
    // Whole or not at all for a command that reads it meanwhile. "wx" refuses a name that is
    // already there, a link included.
    fs.writeFileSync(pending, session, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(pending, file);
    return true;
  } catch {
    // The file is a second way to the same values: a session that cannot write it works as before.
    try {
      fs.rmSync(pending, { force: true });
    } catch {
      // Removed with the files of ended processes at a later start.
    }
    return false;
  }
}

function readClaudeSession(pid, options) {
  const dir = sessionsDir();
  const session = dir ? readSessionFile(path.join(dir, `${pid}.json`)) : null;
  // A file written for another copy of the plugin is not this session's.
  if (!session || session.pluginRoot !== canonical(PLUGIN_ROOT) || !Number.isFinite(Date.parse(session.writtenAt))) {
    return null;
  }
  // Process ids are handed out again, so neither is a file that a Claude Code process with this
  // number left before this one. Where the system keeps what tells the two apart, that decides.
  // Elsewhere a file from before the system last started is taken for one. That rule misses a
  // Windows shutdown with Fast Startup and misreads a clock that was set far forward (see
  // startedBeforeLastBoot); a session's start writes its own file over whatever is there.
  const sameProcess = matchesProcessIdentity(session.claude, pid, options);
  return (sameProcess ?? !startedBeforeLastBoot(session.writtenAt)) ? session : null;
}

/**
 * Fills in, for a command, what its session's start hook left and its environment lacks. A value
 * the environment has is kept. `options` is how a process is looked up (see readProcessBirth).
 */
export function adoptClaudeSession(env = process.env, options = {}) {
  const pid = claudePid(env);
  if (!pid || (env[PLUGIN_DATA_ENV] && env[SESSION_ID_ENV] && env[TRANSCRIPT_PATH_ENV])) {
    return;
  }
  const session = readClaudeSession(pid, options);
  if (!session) {
    return;
  }
  if (!env[PLUGIN_DATA_ENV] && text(session.pluginData)) {
    env[PLUGIN_DATA_ENV] = session.pluginData;
  }
  if (!env[SESSION_ID_ENV] && text(session.sessionId)) {
    env[SESSION_ID_ENV] = session.sessionId;
  }
  // The transcript is the recorded session's, so not for a command that was told another session.
  if (!env[TRANSCRIPT_PATH_ENV] && text(session.transcriptPath) && env[SESSION_ID_ENV] === session.sessionId) {
    env[TRANSCRIPT_PATH_ENV] = session.transcriptPath;
  }
}

/** Removes the file at the session's end, unless a newer session of the same process wrote it since. */
export function forgetClaudeSession(sessionId, env = process.env) {
  const pid = claudePid(env);
  const dir = pid ? sessionsDir() : null;
  if (!dir) {
    return;
  }
  const file = path.join(dir, `${pid}.json`);
  const session = readSessionFile(file);
  if (!session || (sessionId && text(session.sessionId) && session.sessionId !== sessionId)) {
    return;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Removed with the files of ended processes at a later start.
  }
}
