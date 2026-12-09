// The options each subcommand parses, its usage line, and what a mistyped option does.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir, run } from "./helpers.mjs";
import { SCRIPT, PLUGIN_ROOT } from "./runtime-helpers.mjs";
import { COMMAND_OPTIONS, GLOBAL_OPTIONS, commandUsageLines, renderUsage } from "../plugins/codex/scripts/lib/command-options.mjs";
import { loadState, upsertJob, writeJobFile } from "../plugins/codex/scripts/lib/state.mjs";

test("the usage of every command names each option the command parses", () => {
  for (const [name, config] of Object.entries(COMMAND_OPTIONS)) {
    const usage = commandUsageLines(name).join("\n");
    if (!usage) {
      continue;
    }
    const hidden = new Set([...(config.hiddenOptions ?? []), "cwd"]);
    for (const option of [...config.valueOptions, ...config.booleanOptions]) {
      if (hidden.has(option)) {
        continue;
      }
      assert.match(usage, new RegExp(`--${option}(?![a-z-])`), `${name} parses --${option} but its usage does not show it`);
    }
    for (const mentioned of usage.match(/--[a-z][a-z-]*/g) ?? []) {
      const option = mentioned.slice(2);
      assert.ok(
        config.valueOptions.includes(option) || config.booleanOptions.includes(option),
        `${name}'s usage shows ${mentioned}, which it does not parse`
      );
    }
  }
  assert.deepEqual(GLOBAL_OPTIONS, ["cwd", "json"]);
});

test("--help prints the usage of every command, with the options that were missing from it", () => {
  const help = run("node", [SCRIPT, "--help"], {});
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stdout.trimEnd(), renderUsage());
  assert.match(help.stdout, /status \[job-id\] \[--wait\]/);
  assert.match(help.stdout, /result \[job-id\] \[--diff\]/);
  assert.match(help.stdout, /--windows-sandbox <elevated\|unelevated>/);
  assert.match(help.stdout, /--archive-threads\|--delete-threads/);
});

test("the slash commands' argument hints name no option their command does not parse", () => {
  for (const name of ["setup", "status", "result", "cancel", "undo", "clear", "transfer"]) {
    const config = COMMAND_OPTIONS[name];
    const source = fs.readFileSync(path.join(PLUGIN_ROOT, "commands", `${name}.md`), "utf8").replace(/\r\n/g, "\n");
    const hint = /^argument-hint: (.*)$/m.exec(source)?.[1] ?? "";
    for (const mentioned of hint.match(/--[a-z][a-z-]*/g) ?? []) {
      const option = mentioned.slice(2);
      assert.ok(config.valueOptions.includes(option) || config.booleanOptions.includes(option), `/codex:${name} hints ${mentioned}`);
    }
  }
});

test("a mistyped option stops undo, clear, cancel, status and result instead of being dropped", () => {
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "task-done", status: "completed", jobClass: "task", threadId: "thr_1" });
  writeJobFile(workspace, "task-done", { id: "task-done", status: "completed", result: { rawOutput: "ok" }, rendered: "ok\n" });

  const cases = [
    [["undo", "task-done", "--dryrun"], /Unknown option --dryrun\.\nUsage:\n {2}\/codex:undo \[job-id\] \[--all\] \[--dry-run\] \[--json\]/],
    [["clear", "task-done", "--archive-thread"], /Unknown option --archive-thread\./],
    [["clear", "--delete-threads=no"], /--delete-threads is on or off and takes no value/],
    [["clear", "task-done", "task-other"], /\/codex:clear takes one job id; got "task-other" as well\./],
    [["cancel", "task-done", "--force"], /Unknown option --force\./],
    [["status", "--al"], /Unknown option --al\./],
    [["result", "task-done", "--dif"], /Unknown option --dif\./],
    [["setup", "enable"], /\/codex:setup takes no text; got "enable"\./]
  ];
  for (const [args, expected] of cases) {
    const result = run("node", [SCRIPT, ...args], { cwd: workspace });
    assert.equal(result.status, 1, `${args.join(" ")} should fail`);
    assert.match(result.stderr, expected);
  }
  assert.deepEqual(loadState(workspace).jobs.map((job) => job.id), ["task-done"]);
});
