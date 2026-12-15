import test from "node:test";
import assert from "node:assert/strict";

import { parseArgs, splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";

test("parseArgs keeps everything after the first = as an inline value", () => {
  const { options } = parseArgs(["--prompt-file=notes=v2.txt", "--model=my-model"], { valueOptions: ["prompt-file", "model"] });
  assert.deepEqual(options, { "prompt-file": "notes=v2.txt", model: "my-model" });
});

test("apostrophes in ordinary text stay literal and do not swallow later flags", () => {
  assert.deepEqual(splitRawArgumentString("fix the user's bug --model flash"), ["fix", "the", "user's", "bug", "--model", "flash"]);
  assert.deepEqual(splitRawArgumentString("look at the users' sessions"), ["look", "at", "the", "users'", "sessions"]);
  assert.deepEqual(splitRawArgumentString("'tis an unclosed quote"), ["'tis", "an", "unclosed", "quote"]);
  assert.deepEqual(splitRawArgumentString("it's \"done\" now"), ["it's", "done", "now"]);
});

test("quotes group words when they open a token or follow =", () => {
  assert.deepEqual(splitRawArgumentString('say "hello world" twice'), ["say", "hello world", "twice"]);
  assert.deepEqual(splitRawArgumentString("--base main 'quoted focus text' rest"), ["--base", "main", "quoted focus text", "rest"]);
  assert.deepEqual(splitRawArgumentString('--prompt-file="my notes.txt" go'), ["--prompt-file=my notes.txt", "go"]);
  assert.deepEqual(splitRawArgumentString('empty "" arg'), ["empty", "", "arg"]);
});

test("backslashes only escape quotes, spaces, and backslashes", () => {
  assert.deepEqual(splitRawArgumentString("regex like \\d+ and C:\\repo\\x"), ["regex", "like", "\\d+", "and", "C:\\repo\\x"]);
  assert.deepEqual(splitRawArgumentString('escaped \\"quote\\" here'), ["escaped", '"quote"', "here"]);
  assert.deepEqual(splitRawArgumentString("two\\ words"), ["two words"]);
});

test("quoted regions honor escaped delimiters and preserve ordinary path and regex backslashes", () => {
  assert.deepEqual(splitRawArgumentString(String.raw`task-1 "explain \"foo\""`), ["task-1", 'explain "foo"']);
  assert.deepEqual(splitRawArgumentString(String.raw`'it\'s  here' "unclosed\" quote`), ["it's  here", '"unclosed"', "quote"]);
  assert.deepEqual(splitRawArgumentString(String.raw`--source="\\server\Share Name\session.jsonl" "\d+  \w+"`), [
    String.raw`--source=\\server\Share Name\session.jsonl`,
    String.raw`\d+  \w+`
  ]);
  assert.deepEqual(splitRawArgumentString(String.raw`"C:\Space Name\\" next`), ["C:\\Space Name\\", "next"]);
});

test("whitespace is collapsed and empty input gives no tokens", () => {
  assert.deepEqual(splitRawArgumentString("  spaced   out  "), ["spaced", "out"]);
  assert.deepEqual(splitRawArgumentString(""), []);
  assert.deepEqual(splitRawArgumentString(null), []);
});

test("parseArgs reports only unrecognized options that come before any text", () => {
  const { options, positionals, unknownOptions } = parseArgs(["--model", "x", "--bogus", "fix", "it", "--later"], {
    valueOptions: ["model"]
  });
  assert.deepEqual(options, { model: "x" });
  assert.deepEqual(positionals, ["--bogus", "fix", "it", "--later"]);
  assert.deepEqual(unknownOptions, ["--bogus"]);
  assert.deepEqual(parseArgs(["fix", "--bogus"]).unknownOptions, []);
  assert.deepEqual(parseArgs(["--", "--bogus"]).unknownOptions, []);
});

test("an on/off option takes only true or false as an inline value", () => {
  const config = { booleanOptions: ["dry-run", "delete-threads"] };
  assert.deepEqual(parseArgs(["--dry-run"], config).options, { "dry-run": true });
  assert.deepEqual(parseArgs(["--dry-run=true"], config).options, { "dry-run": true });
  assert.deepEqual(parseArgs(["--dry-run=FALSE"], config).options, { "dry-run": false });
  assert.throws(() => parseArgs(["--delete-threads=no"], config), /--delete-threads is on or off and takes no value; got "--delete-threads=no"/);
  assert.throws(() => parseArgs(["--dry-run=0"], config), /takes no value/);
});

test("a strict command refuses an option it does not know, wherever it stands", () => {
  const config = { valueOptions: ["cwd"], booleanOptions: ["dry-run"], aliasMap: { C: "cwd" }, strict: true };
  assert.throws(() => parseArgs(["--dryrun"], config), /Unknown option --dryrun\./);
  assert.throws(() => parseArgs(["task-1", "--dryrun"], config), /Unknown option --dryrun\./);
  assert.throws(() => parseArgs(["task-1", "--dry=1"], config), /Unknown option --dry\./);
  assert.throws(() => parseArgs(["task-1", "-n"], config), /Unknown option -n\./);
  assert.deepEqual(parseArgs(["task-1", "--dry-run", "-C", "x"], config).options, { "dry-run": true, cwd: "x" });
  assert.deepEqual(parseArgs(["--", "--odd-id"], config).positionals, ["--odd-id"]);
});
