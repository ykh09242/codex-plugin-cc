import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function setup(behavior, args = []) {
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  return run("node", [SCRIPT, "setup", ...args], { cwd: ROOT, env: buildEnv(binDir) });
}

test("setup lists Codex's MCP servers with their state", () => {
  const result = setup("mcp-servers");
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    new RegExp(
      [
        "Codex MCP servers:",
        "- broken: failed to start: MCP startup failed: handshaking with MCP server failed: Send message error error: No such file or directory \\(os error 2\\)",
        "- docs: ready, 2 tools",
        "- figma \\(from plugin figma@openai-curated\\): ready, 1 tool",
        "- off: disabled",
        "- tracker: needs login \\(`!codex mcp login tracker`\\)",
        ""
      ].join("\n")
    )
  );
  assert.match(result.stdout, /Next steps:\n- Run `!codex mcp login tracker` to sign Codex in to the tracker MCP server\./);
});

test("setup --json reports MCP servers and asks Codex only for tools and auth", () => {
  const binDir = makeTempDir();
  installFakeCodex(binDir, "mcp-servers");
  const result = run("node", [SCRIPT, "setup", "--json"], { cwd: ROOT, env: buildEnv(binDir) });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mcpServers.available, true);
  assert.deepEqual(
    report.mcpServers.servers.map((server) => [server.name, server.state, server.tools]),
    [
      ["broken", "failed", 0],
      ["docs", "ready", 2],
      ["figma", "ready", 1],
      ["off", "disabled", 0],
      ["tracker", "needsLogin", 0]
    ]
  );
  assert.equal(report.auth.mcpServers, undefined);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.mcpStatusRequests[0].detail, "toolsAndAuthOnly");
});

test("setup says when no MCP servers are configured and survives a Codex that cannot list them", () => {
  const none = setup();
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /Codex MCP servers:\n- none configured\n/);

  const old = setup("mcp-status-unsupported", ["--json"]);
  assert.equal(old.status, 0, old.stderr);
  const report = JSON.parse(old.stdout);
  assert.equal(report.ready, true);
  assert.equal(report.mcpServers.available, false);
  assert.match(report.mcpServers.detail, /Unsupported method/);
});

test("setup lists the permission profiles --permissions can name", () => {
  const result = setup();
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /Permission profiles \(for \/codex:rescue --permissions\):\n- built in: :read-only, :workspace, :danger-full-access\n- docs-only: Write only under docs\n- locked: not allowed by your Codex requirements\n/
  );
});

test("setup shows MCP servers while Codex still needs a login", () => {
  const result = setup("logged-out", ["--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, false);
  assert.equal(report.mcpServers.available, true);
});

test("setup lists Codex's hooks, flags the ones Codex skips, and shows the features the plugin depends on", () => {
  const result = setup("codex-hooks");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes(
      [
        "Codex hooks:",
        "- PreToolUse (Bash): `~/.codex/hooks/guard.sh` from /home/me/.codex/hooks.json: runs",
        "- Stop: `npm test` from /work/repo/.codex/hooks.json: not reviewed yet, so Codex skips it",
        "- PostToolUse: MCP tool audit.record from plugin audit@market: changed since you trusted it, so Codex skips it until you review it again",
        "- SessionStart: `echo hi` from /home/me/.codex/hooks.json: disabled",
        "- UserPromptSubmit: `/etc/codex/check` from /etc/codex/hooks.json: runs (managed)",
        "- problem: failed to parse hooks config /work/repo/.codex/old-hooks.json: EOF while parsing",
        "",
        "Codex features:",
        "- goals: off (/codex:rescue --goal needs it)",
        "- hooks: on (Codex runs the hooks it trusts)",
        "- step_model_switching: on, under development (/codex:steer --model, --effort and --speed also change the running turn)",
        "- changed from Codex's defaults in your config: memories on",
        ""
      ].join("\n")
    ),
    result.stdout
  );
  assert.match(
    result.stdout,
    /- Review the Codex hooks waiting for review: run `codex` in a terminal and open `\/hooks` \(or Settings > Hooks in the Codex app\)\. Codex skips them until you trust them, in rescue runs too, where nobody is asked\.\n/
  );
  assert.match(result.stdout, /- Run `!codex features enable goals` to use `\/codex:rescue --goal`; your Codex config turns goals off\.\n/);

  const binDir = makeTempDir();
  installFakeCodex(binDir, "codex-hooks");
  const report = JSON.parse(run("node", [SCRIPT, "setup", "--json"], { cwd: ROOT, env: buildEnv(binDir) }).stdout);
  assert.deepEqual(
    report.hooks.hooks.map((hook) => [hook.event, hook.trust, hook.enabled]),
    [
      ["preToolUse", "trusted", true],
      ["stop", "untrusted", true],
      ["postToolUse", "modified", true],
      ["sessionStart", "untrusted", false],
      ["userPromptSubmit", "managed", true]
    ]
  );
  assert.deepEqual(report.features.plugin.map((feature) => [feature.name, feature.enabled]), [
    ["goals", false],
    ["hooks", true],
    ["step_model_switching", true]
  ]);
  assert.deepEqual(report.features.changed.map((feature) => feature.name), ["memories"]);
});

test("setup shows Codex's default features without a hooks section when no hooks are configured", () => {
  const result = setup("default");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Codex hooks:/);
  assert.match(
    result.stdout,
    /Codex features:\n- goals: on \(\/codex:rescue --goal works\)\n- hooks: on \(Codex runs the hooks it trusts\)\n- step_model_switching: off, under development \(\/codex:steer --model, --effort and --speed apply from Codex's next turn\)\n\n/
  );
  assert.doesNotMatch(result.stdout, /changed from Codex's defaults|Review the Codex hooks|features enable/);
});

test("setup leaves out hooks and features when Codex cannot list them", () => {
  const result = setup("hooks-unsupported");
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Codex hooks:|Codex features:/);
});
