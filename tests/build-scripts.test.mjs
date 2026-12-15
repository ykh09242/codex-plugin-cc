// The npm scripts run the same way in the shells npm uses: sh, and cmd.exe on Windows.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir, run } from "./helpers.mjs";
import { ROOT } from "./runtime-helpers.mjs";

const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");

test("npm scripts use no command that only a POSIX shell has", () => {
  const { scripts } = JSON.parse(read("package.json"));
  for (const [name, command] of Object.entries(scripts)) {
    // cmd.exe has no `mkdir -p`, `rm -rf`, `cp -r` or `export`; `&&` works in both.
    assert.doesNotMatch(command, /\b(mkdir -p|rm -rf?|cp -r|export )\b/, `the ${name} script`);
  }
  assert.match(scripts.prebuild, /^node scripts\/make-dir\.mjs plugins\/codex\/\.generated\/app-server-types && codex app-server generate-ts /);
});

test("make-dir creates nested folders and leaves existing ones alone", () => {
  const base = makeTempDir();
  const nested = path.join(base, "a", "b", "c");
  const script = path.join(ROOT, "scripts", "make-dir.mjs");

  assert.equal(run("node", [script, nested], { cwd: base }).status, 0);
  assert.ok(fs.statSync(nested).isDirectory());
  fs.writeFileSync(path.join(nested, "kept.txt"), "kept\n");
  assert.equal(run("node", [script, nested, path.join(base, "d")], { cwd: base }).status, 0);
  assert.equal(fs.readFileSync(path.join(nested, "kept.txt"), "utf8"), "kept\n");
  assert.ok(fs.statSync(path.join(base, "d")).isDirectory());

  const none = run("node", [script], { cwd: base });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /Usage: node scripts\/make-dir\.mjs/);
});

test("the pull request workflow builds on every platform it tests", () => {
  const workflow = read(".github/workflows/pull-request-ci.yml");
  const buildStep = workflow.slice(workflow.indexOf("- name: Run build"));
  assert.match(buildStep, /run: npm run build/);
  assert.doesNotMatch(buildStep, /if: runner\.os/);
});

test("the pull request workflow checks that every manifest names the same version", () => {
  // Only the bump script's own tests ran it, on copies: a version edited by hand in one file,
  // or one a merge brought in, reached a release unnoticed.
  assert.match(read(".github/workflows/pull-request-ci.yml"), /^ {8}run: npm run check-version$/m);
  assert.equal(JSON.parse(read("package.json")).scripts["check-version"], "node scripts/bump-version.mjs --check");
  assert.equal(run("node", [path.join(ROOT, "scripts", "bump-version.mjs"), "--check"], { cwd: ROOT }).status, 0);
});

test("the repository fixes its line endings, whatever a clone's git settings are", () => {
  // Prompt files and the tests' patterns expect LF; `core.autocrlf` on Windows would give CRLF.
  assert.match(read(".gitattributes"), /^\* text=auto eol=lf$/m);
});

test("every Codex request the plugin sends has its types in the protocol map", () => {
  // The build checks a call against Codex's generated types only for a method in this map; nine
  // of the plugin's requests were once missing from it, so nothing checked their shape.
  const typed = new Set(
    [...read("plugins/codex/scripts/lib/app-server-protocol.d.ts").matchAll(/^ {2}"?([A-Za-z_/]+)"?: \{ params: /gm)].map((match) => match[1])
  );
  const scriptsDir = path.join(ROOT, "plugins", "codex", "scripts");
  const sources = [scriptsDir, path.join(scriptsDir, "lib")].flatMap((dir) =>
    fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
  );
  const sent = new Set(["thread/archive", "thread/delete"]);
  for (const source of sources) {
    for (const match of source.matchAll(/\b(?:request|requestOnce|requestWhenBrokerFree|listAllPages)\(\s*(?:client,\s*)?"([A-Za-z_/]+)"/g)) {
      sent.add(match[1]);
    }
  }
  // The broker's own request, which Codex never sees.
  sent.delete("broker/shutdown");

  assert.ok(sent.size >= 30, `found only ${sent.size} requests`);
  assert.deepEqual([...sent].filter((method) => !typed.has(method)).sort(), []);
});
