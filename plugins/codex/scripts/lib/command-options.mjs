/**
 * The options every companion subcommand takes, in one place: the parser reads them, `--help`
 * prints the usage lines, and a test checks that each option a command parses is in its usage.
 *
 * - `valueOptions` take a value, `booleanOptions` do not, `repeatableOptions` may be given again.
 * - `strict` commands take nothing but their options and, at most, `maxPositionals` words (a job
 *   id): an option they do not know is an error there, not text. The commands without it take
 *   free text (a prompt, a question, a message), where an unknown `--word` may be part of it.
 * - `hiddenOptions` are parsed but left out of the usage: ones the plugin passes to itself.
 */
export const GLOBAL_OPTIONS = ["cwd", "json"];

export const COMMAND_OPTIONS = {
  setup: {
    usage:
      "setup [--enable-review-gate|--disable-review-gate] [--review-gate-model <model|default>] [--review-gate-effort <effort|default>] [--review-gate-max-blocks <n>] [--windows-sandbox <elevated|unelevated>] [--json]",
    valueOptions: ["cwd", "review-gate-model", "review-gate-effort", "review-gate-max-blocks", "windows-sandbox"],
    booleanOptions: ["json", "enable-review-gate", "disable-review-gate"],
    strict: true,
    maxPositionals: 0
  },
  review: {
    usage: "review [--wait|--background] [--base <ref>|--commit <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--json]",
    valueOptions: ["base", "scope", "commit", "model", "effort", "cwd"],
    booleanOptions: ["json", "background", "wait"],
    // The review command refuses --effort itself, with the reason.
    hiddenOptions: ["effort"]
  },
  "adversarial-review": {
    usage:
      "adversarial-review [--wait|--background] [--base <ref>|--commit <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <effort>] [--json] [focus text]",
    valueOptions: ["base", "scope", "commit", "model", "effort", "cwd"],
    booleanOptions: ["json", "background", "wait"]
  },
  task: {
    usage:
      "task [--background] [--request-id <id>] [--job-receipt] [--write] [--sandbox <read-only|workspace-write|danger-full-access>|--permissions <profile>] [--network] [--allow-git] [--auto-review] [--goal] [--goal-budget <tokens>] [--speed <fast|standard>] [--plan] [--keep-processes] [--image <file>]... [--output-schema <file>] [--reasoning-summary <auto|concise|detailed|none>] [--resume-last [job-id]|--resume [job-id]|--fresh|--fork [job-id]] [--model <model>] [--effort <effort>] [--prompt-file <file>] [--json] [prompt]",
    valueOptions: ["request-id", "model", "effort", "sandbox", "cwd", "prompt-file", "goal-budget", "speed", "image", "permissions", "output-schema", "reasoning-summary"],
    // Collect request IDs to reject an ambiguous submission instead of keeping the last one.
    repeatableOptions: ["image", "request-id"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "fork", "background", "job-receipt", "network", "allow-git", "auto-review", "goal", "plan", "keep-processes"]
  },
  transfer: {
    usage: "transfer [--source <claude-jsonl>] [--json]",
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json"],
    strict: true,
    maxPositionals: 0
  },
  "task-worker": {
    usage: null,
    valueOptions: ["cwd", "job-id"],
    booleanOptions: [],
    strict: true,
    maxPositionals: 0
  },
  status: {
    usage: "status [job-id] [--wait] [--timeout-ms <ms>] [--poll-interval-ms <ms>] [--all] [--all-workspaces] [--json]",
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait", "all-workspaces"],
    strict: true,
    maxPositionals: 1
  },
  result: {
    usage: "result [job-id] [--diff] [--json]",
    valueOptions: ["cwd"],
    booleanOptions: ["json", "diff"],
    strict: true,
    maxPositionals: 1
  },
  "task-resume-candidate": {
    usage: null,
    valueOptions: ["cwd"],
    booleanOptions: ["json"],
    strict: true,
    maxPositionals: 0
  },
  cancel: {
    usage: "cancel [job-id] [--json]",
    valueOptions: ["cwd"],
    booleanOptions: ["json"],
    strict: true,
    maxPositionals: 1
  },
  steer: {
    usage: [
      "steer [job-id] [--queue] [--model <model>] [--effort <effort>] [--speed <fast|standard>] [message] [--json]",
      "steer [job-id] --queued|--unqueue <number|all>|--send-now <number|all> [--json]",
      "steer [job-id] --edit <number> <message> [--json]"
    ],
    valueOptions: ["cwd", "model", "effort", "speed", "unqueue", "edit", "send-now"],
    booleanOptions: ["json", "queue", "queued"]
  },
  ask: {
    usage: "ask [job-id] <question> [--json]",
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  },
  undo: {
    usage: "undo [job-id] [--all] [--dry-run] [--json]",
    valueOptions: ["cwd"],
    booleanOptions: ["json", "dry-run", "all"],
    strict: true,
    maxPositionals: 1
  },
  clear: {
    usage: "clear [job-id] [--all-workspaces] [--archive-threads|--delete-threads] [--json]",
    valueOptions: ["cwd"],
    booleanOptions: ["json", "all-workspaces", "archive-threads", "delete-threads"],
    strict: true,
    maxPositionals: 1
  },
  // For the plugin's own command files and subagent: the output of a command that Claude Code moved
  // to the background or saved to a file. --wait-ms is for tests.
  "command-output": {
    usage: null,
    valueOptions: ["wait-ms"],
    booleanOptions: ["wait"],
    strict: true,
    maxPositionals: 1
  }
};

const USAGE_PREFIX = "node scripts/codex-companion.mjs";

/** The usage lines of one command, without the script's name. */
export function commandUsageLines(name) {
  const usage = COMMAND_OPTIONS[name]?.usage ?? null;
  return usage == null ? [] : Array.isArray(usage) ? usage : [usage];
}

export function renderUsage() {
  const lines = ["Usage:"];
  for (const name of Object.keys(COMMAND_OPTIONS)) {
    for (const usage of commandUsageLines(name)) {
      lines.push(`  ${USAGE_PREFIX} ${usage}`);
    }
  }
  lines.push(
    "",
    "Every command also takes --cwd <dir> (-C <dir>) to run for another folder.",
    "Reasoning efforts: none, minimal, low, medium, high, xhigh, max, ultra, or another one the model lists in /codex:setup."
  );
  return lines.join("\n");
}
