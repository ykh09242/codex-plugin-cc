function severityRank(severity) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    default:
      return 3;
  }
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (!finding.line_end || finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return "Missing string `verdict`.";
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  if (!Array.isArray(data.next_steps)) {
    return "Missing array `next_steps`.";
  }
  return null;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = Number.isInteger(source.line_start) && source.line_start > 0 ? source.line_start : null;
  const lineEnd =
    Number.isInteger(source.line_end) && source.line_end > 0 && (!lineStart || source.line_end >= lineStart)
      ? source.line_end
      : lineStart;

  return {
    severity: typeof source.severity === "string" && source.severity.trim() ? source.severity.trim() : "low",
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim() : `Finding ${index + 1}`,
    body: typeof source.body === "string" && source.body.trim() ? source.body.trim() : "No details provided.",
    file: typeof source.file === "string" && source.file.trim() ? source.file.trim() : "unknown",
    line_start: lineStart,
    line_end: lineEnd,
    recommendation: typeof source.recommendation === "string" ? source.recommendation.trim() : ""
  };
}

function normalizeReviewResultData(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map((finding, index) => normalizeReviewFinding(finding, index)),
    next_steps: data.next_steps
      .filter((step) => typeof step === "string" && step.trim())
      .map((step) => step.trim())
  };
}

function isStructuredReviewStoredResult(storedJob) {
  const result = storedJob?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(result, "result") ||
    Object.prototype.hasOwnProperty.call(result, "parseError")
  );
}

function formatJobLine(job) {
  const parts = [job.id, `${job.status || "unknown"}`];
  if (job.kindLabel) {
    parts.push(job.kindLabel);
  }
  if (job.title) {
    parts.push(job.title);
  }
  return parts.join(" | ");
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function formatCodexResumeCommand(job) {
  if (!job?.threadId) {
    return null;
  }
  return `codex resume ${job.threadId}`;
}

function formatPhaseCell(job) {
  const plan = Array.isArray(job.plan) && job.plan.length > 0 ? job.plan : null;
  const planCell = plan ? `plan ${plan.filter((entry) => entry.status === "completed").length}/${plan.length}` : null;
  return [job.phase, planCell].filter(Boolean).join(", ");
}

function appendActiveJobsTable(lines, jobs) {
  lines.push("Active jobs:");
  lines.push("| Job | Kind | Status | Phase | Elapsed | Codex Session ID | Summary | Actions |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const job of jobs) {
    const actions = [`/codex:status ${job.id}`];
    if (job.status === "queued" || job.status === "running") {
      actions.push(`/codex:cancel ${job.id}`);
    }
    lines.push(
      `| ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(formatPhaseCell(job))} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(job.threadId ?? "")} | ${escapeMarkdownCell(job.summary ?? "")} | ${actions.map((action) => `\`${action}\``).join("<br>")} |`
    );
  }
}

function formatTokenCount(value) {
  const number = Number(value) || 0;
  if (number >= 1_000_000) {
    return `${(number / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (number >= 1_000) {
    return `${(number / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(number);
}

/** "gpt-6.2-sol, effort high" from what a job stored, or null when it stored neither. */
export function formatJobModel(job) {
  const model = typeof job?.model === "string" && job.model ? job.model : null;
  const effort = typeof job?.effort === "string" && job.effort ? job.effort : null;
  const speed = typeof job?.speed === "string" && job.speed ? job.speed : null;
  if (!model && !effort) {
    return null;
  }
  return [model ?? "default model", effort ? `effort ${effort}` : null, speed ? `${speed} speed` : null].filter(Boolean).join(", ");
}

/** "48.2k total, 41k input (30.1k cached), 7.2k output (1k reasoning)", or null without usage. */
export function formatTokenUsage(usage) {
  if (!usage || typeof usage !== "object") {
    return null;
  }
  const input = Number(usage.inputTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  const total = Number(usage.totalTokens) || input + output;
  const cached = Number(usage.cachedInputTokens) || 0;
  const reasoning = Number(usage.reasoningOutputTokens) || 0;
  const inputPart = `${formatTokenCount(input)} input${cached ? ` (${formatTokenCount(cached)} cached)` : ""}`;
  const outputPart = `${formatTokenCount(output)} output${reasoning ? ` (${formatTokenCount(reasoning)} reasoning)` : ""}`;
  return `${formatTokenCount(total)} total, ${inputPart}, ${outputPart}`;
}

function runtimeLines(job, indent = "") {
  const lines = [];
  const model = formatJobModel(job);
  if (model) {
    lines.push(`${indent}Model: ${model}`);
  }
  const tokens = formatTokenUsage(job?.tokenUsage);
  if (tokens) {
    lines.push(`${indent}Tokens: ${tokens}`);
  }
  return lines;
}

const PLAN_MARKERS = { completed: "[x]", inProgress: "[>]", pending: "[ ]" };

export function formatPlanStep(entry) {
  return `${PLAN_MARKERS[entry.status] ?? "[ ]"} ${entry.step}`;
}

/** "2 of 5 steps done, now: <step>" for a Codex plan. */
export function summarizePlan(plan) {
  if (!Array.isArray(plan) || plan.length === 0) {
    return null;
  }
  const done = plan.filter((entry) => entry.status === "completed").length;
  if (done === plan.length) {
    return `all ${plan.length} steps done`;
  }
  const current = plan.find((entry) => entry.status === "inProgress");
  const next = current ? null : plan.find((entry) => entry.status === "pending");
  const position = current ? `, now: ${current.step}` : next ? `, next: ${next.step}` : "";
  return `${done} of ${plan.length} steps done${position}`;
}

function pushJobDetails(lines, job, options = {}) {
  lines.push(`- ${formatJobLine(job)}`);
  if (job.summary) {
    lines.push(`  Summary: ${job.summary}`);
  }
  if (job.phase) {
    lines.push(`  Phase: ${job.phase}`);
  }
  if (job.resumedFrom?.jobId) {
    lines.push(`  Continues: ${job.resumedFrom.jobId}`);
  }
  if (job.forkedFrom?.threadId) {
    lines.push(`  Forked from: ${job.forkedFrom.jobId ?? job.forkedFrom.threadId}`);
  }
  if (job.permissions) {
    lines.push(`  Permissions: ${job.permissions}`);
  }
  if (job.outputSchema) {
    lines.push(`  Output schema: ${job.outputSchema}`);
  }
  if (job.planMode) {
    lines.push("  Mode: plan (Codex proposes a plan and edits nothing)");
  }
  const goalLine = formatGoalLine(job.goal);
  if (goalLine) {
    lines.push(`  Goal: ${goalLine}`);
  }
  const planSummary = summarizePlan(job.plan);
  if (planSummary) {
    lines.push(`  Plan: ${planSummary}`);
    if (options.showPlanSteps) {
      for (const entry of job.plan) {
        lines.push(`    ${formatPlanStep(entry)}`);
      }
    }
  }
  lines.push(...runtimeLines(job, "  "));
  if (job.status === "failed" && job.errorMessage) {
    lines.push(`  Error: ${job.errorMessage}`);
  }
  if (options.showElapsed && job.elapsed) {
    lines.push(`  Elapsed: ${job.elapsed}`);
  }
  if (options.showDuration && job.duration) {
    lines.push(`  Duration: ${job.duration}`);
  }
  if (job.threadId) {
    lines.push(`  Codex session ID: ${job.threadId}`);
  }
  const resumeCommand = formatCodexResumeCommand(job);
  if (resumeCommand) {
    lines.push(`  Resume in Codex: ${resumeCommand}`);
  }
  if (job.logFile && options.showLog) {
    lines.push(`  Log: ${job.logFile}`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showCancelHint) {
    lines.push(`  Cancel: /codex:cancel ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && options.showResultHint) {
    lines.push(`  Result: /codex:result ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && job.jobClass === "task" && job.write && options.showReviewHint) {
    lines.push("  Review changes: /codex:review --wait");
    lines.push("  Stricter review: /codex:adversarial-review --wait");
  }
  if (job.progressPreview?.length) {
    lines.push("  Progress:");
    for (const line of job.progressPreview) {
      lines.push(`    ${line}`);
    }
  }
}

function appendReasoningSection(lines, reasoningSummary) {
  if (!Array.isArray(reasoningSummary) || reasoningSummary.length === 0) {
    return;
  }

  lines.push("", "Reasoning:");
  for (const section of reasoningSummary) {
    lines.push(`- ${section}`);
  }
}

function formatReviewGate(report) {
  if (!report.reviewGateEnabled) {
    return "disabled";
  }
  const gate = report.reviewGate ?? {};
  const details = [
    `model ${gate.model ?? "default"}`,
    `effort ${gate.effort ?? "default"}`,
    Number.isInteger(gate.maxBlocks) && gate.maxBlocks === 0 ? "no block cap" : `allows the stop after ${gate.maxBlocks ?? 3} blocks in a row`
  ];
  return `enabled (${details.join(", ")})`;
}

function formatLimitWindowName(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return "usage";
  }
  if (minutes === 10080) {
    return "weekly";
  }
  if (minutes === 1440) {
    return "daily";
  }
  if (minutes % 1440 === 0) {
    return `${minutes / 1440}d`;
  }
  if (minutes % 60 === 0) {
    return `${minutes / 60}h`;
  }
  return `${minutes}m`;
}

function formatResetIn(resetsAt, nowMs) {
  if (!Number.isFinite(resetsAt)) {
    return null;
  }
  const minutes = Math.round((resetsAt * 1000 - nowMs) / 60000);
  if (minutes <= 0) {
    return "resets now";
  }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  const parts = days > 0 ? [`${days}d`, hours ? `${hours}h` : null] : hours > 0 ? [`${hours}h`, rest ? `${rest}m` : null] : [`${rest}m`];
  return `resets in ${parts.filter(Boolean).join(" ")}`;
}

function formatLimitWindow(window, nowMs) {
  const percent = Number.isInteger(window.usedPercent) ? `${window.usedPercent}%` : `${window.usedPercent.toFixed(1)}%`;
  const reset = formatResetIn(window.resetsAt, nowMs);
  return `${percent} of the ${formatLimitWindowName(window.windowMinutes)} limit used${reset ? ` (${reset})` : ""}`;
}

function formatRateLimit(limit, nowMs, { named }) {
  const parts = [limit.primary, limit.secondary].filter(Boolean).map((window) => formatLimitWindow(window, nowMs));
  if (limit.credits?.hasCredits && !limit.credits.unlimited && limit.credits.balance != null) {
    parts.push(`credits left: ${limit.credits.balance}`);
  }
  const prefix = named ? `${limit.name ?? limit.id ?? "codex"}: ` : "";
  const reached = limit.reached ? "limit reached, " : "";
  return `${prefix}${reached}${parts.join(", ")}`;
}

/** Lines for the account's Codex usage limits, or [] when setup did not read them. */
export function renderRateLimitLines(rateLimits, nowMs = Date.now()) {
  if (!rateLimits) {
    return [];
  }
  if (!rateLimits.available) {
    return [`- not available (${rateLimits.detail || "Codex did not report them"})`];
  }
  const named = rateLimits.limits.length > 1;
  const lines = rateLimits.limits.map((limit) => `- ${formatRateLimit(limit, nowMs, { named })}`);
  if (rateLimits.ordinaryUsageAllowed === false) {
    lines.push("- Codex reports that included usage is not available for this account right now.");
  }
  return lines;
}

/** Lines for Codex's MCP servers, or [] when setup did not read them. */
export function renderMcpServerLines(mcpServers) {
  if (!mcpServers) {
    return [];
  }
  if (!mcpServers.available) {
    return [`- not available (${mcpServers.detail || "Codex did not list them"})`];
  }
  if (mcpServers.servers.length === 0) {
    return ["- none configured"];
  }
  return mcpServers.servers.map((server) => {
    const name = server.plugin ? `${server.name} (from plugin ${server.plugin})` : server.name;
    switch (server.state) {
      case "disabled":
        return `- ${name}: disabled`;
      case "needsLogin":
        return `- ${name}: needs login (\`!codex mcp login ${server.name}\`)`;
      case "failed":
        return `- ${name}: failed to start: ${server.error}`;
      case "project":
        return `- ${name}: set by this folder's Codex config; Codex starts it with a run here, so it is not checked now`;
      default:
        return `- ${name}: ready, ${server.tools} ${server.tools === 1 ? "tool" : "tools"}`;
    }
  });
}

/** Lines for the permission profiles `--permissions` can name, or [] when setup did not read them. */
export function renderPermissionProfileLines(permissionProfiles) {
  if (!permissionProfiles?.available || permissionProfiles.profiles.length === 0) {
    return [];
  }
  const builtIn = permissionProfiles.profiles.filter((profile) => profile.id.startsWith(":") && profile.allowed);
  const lines = builtIn.length > 0 ? [`- built in: ${builtIn.map((profile) => profile.id).join(", ")}`] : [];
  for (const profile of permissionProfiles.profiles) {
    if (profile.id.startsWith(":") && profile.allowed) {
      continue;
    }
    const note = profile.allowed ? profile.description : "not allowed by your Codex requirements";
    lines.push(`- ${profile.id}${note ? `: ${note}` : ""}`);
  }
  return lines;
}

function formatHookHandler(handler) {
  if (handler.type === "command") {
    const command = handler.command.length > 80 ? `${handler.command.slice(0, 77)}...` : handler.command;
    return `\`${command}\``;
  }
  if (handler.type === "mcpTool") {
    return `MCP tool ${handler.server}.${handler.tool}`;
  }
  return `${handler.type} hook`;
}

function formatHookState(hook, hooksOn) {
  if (!hook.enabled) {
    return "disabled";
  }
  if (!hooksOn) {
    return "does not run: Codex's hooks feature is off";
  }
  switch (hook.trust) {
    case "untrusted":
      return "not reviewed yet, so Codex skips it";
    case "modified":
      return "changed since you trusted it, so Codex skips it until you review it again";
    case "managed":
      return "runs (managed)";
    default:
      return "runs";
  }
}

/**
 * Lines for the hooks Codex loads for the folder, or [] when setup did not read them or there are
 * none. The event names read as they do in hooks.json.
 */
export function renderHookLines(hooks, features) {
  if (!hooks) {
    return [];
  }
  if (!hooks.available) {
    return [`- not available (${hooks.detail || "Codex did not list them"})`];
  }
  const hooksOn = features?.plugin?.find((feature) => feature.name === "hooks")?.enabled !== false;
  const lines = hooks.hooks.map((hook) => {
    const event = `${hook.event.charAt(0).toUpperCase()}${hook.event.slice(1)}`;
    const matcher = hook.matcher ? ` (${hook.matcher})` : "";
    const from = hook.plugin ? `plugin ${hook.plugin}` : hook.sourcePath ?? hook.source ?? "unknown source";
    return `- ${event}${matcher}: ${formatHookHandler(hook.handler)} from ${from}: ${formatHookState(hook, hooksOn)}`;
  });
  for (const warning of hooks.warnings) {
    lines.push(`- problem: ${warning}`);
  }
  return lines;
}

const PLUGIN_FEATURE_NOTES = {
  goals: { on: "/codex:rescue --goal works", off: "/codex:rescue --goal needs it" },
  hooks: { on: "Codex runs the hooks it trusts", off: "Codex runs no hooks" },
  step_model_switching: {
    on: "/codex:steer --model, --effort and --speed also change the running turn",
    off: "/codex:steer --model, --effort and --speed apply from Codex's next turn"
  }
};

const FEATURE_STAGES = { underDevelopment: "under development", beta: "beta", deprecated: "deprecated" };

/** Lines for the Codex features the plugin depends on and the ones changed from Codex's default. */
export function renderFeatureLines(features) {
  if (!features) {
    return [];
  }
  if (!features.available) {
    return [`- not available (${features.detail || "Codex did not list them"})`];
  }
  const lines = features.plugin.map((feature) => {
    const stage = FEATURE_STAGES[feature.stage] ? `, ${FEATURE_STAGES[feature.stage]}` : "";
    const note = PLUGIN_FEATURE_NOTES[feature.name]?.[feature.enabled ? "on" : "off"];
    const where = feature.setByFolder ? ", set by this folder's Codex config" : "";
    return `- ${feature.name}: ${feature.enabled ? "on" : "off"}${stage}${where}${note ? ` (${note})` : ""}`;
  });
  if (features.changed.length > 0) {
    const changed = features.changed.map((feature) => `${feature.name} ${feature.enabled ? "on" : "off"}`).join(", ");
    lines.push(`- changed from Codex's defaults in your config: ${changed}`);
  }
  return lines;
}

/** The Checks line for Codex's Windows sandbox, or null off Windows. */
export function formatWindowsSandbox(windowsSandbox) {
  if (!windowsSandbox) {
    return null;
  }
  switch (windowsSandbox.status) {
    case "ready":
      return "ready";
    case "notConfigured":
      return "not set up";
    case "updateRequired":
      return "needs to be set up again for this Codex version";
    default:
      return `unknown${windowsSandbox.detail ? ` (${windowsSandbox.detail})` : ""}`;
  }
}

export function renderSetupReport(report) {
  const lines = [
    "# Codex Setup",
    "",
    `Status: ${report.ready ? "ready" : "needs attention"}`,
    "",
    "Checks:",
    `- node: ${report.node.detail}`,
    `- npm: ${report.npm.detail}`,
    `- codex: ${report.codex.detail}`,
    `- auth: ${report.auth.detail}`,
    `- session runtime: ${report.sessionRuntime.label}`,
    `- review gate: ${formatReviewGate(report)}`
  ];
  const windowsSandbox = formatWindowsSandbox(report.windowsSandbox);
  if (windowsSandbox) {
    lines.push(`- Windows sandbox: ${windowsSandbox}`);
  }
  lines.push("");

  const usageLines = renderRateLimitLines(report.rateLimits);
  if (usageLines.length > 0) {
    lines.push("Usage limits:", ...usageLines, "");
  }

  const modelLines = renderModelLines(report.models);
  if (modelLines.length > 0) {
    lines.push("Models:", ...modelLines, "");
  }

  if (report.modelWarnings?.length > 0) {
    lines.push("Model warnings:", ...report.modelWarnings.map((warning) => `- ${warning}`), "");
  }

  const mcpLines = renderMcpServerLines(report.mcpServers);
  if (mcpLines.length > 0) {
    lines.push("Codex MCP servers:", ...mcpLines, "");
  }

  const profileLines = renderPermissionProfileLines(report.permissionProfiles);
  if (profileLines.length > 0) {
    lines.push("Permission profiles (for /codex:rescue --permissions):", ...profileLines, "");
  }

  const hookLines = renderHookLines(report.hooks, report.features);
  if (hookLines.length > 0) {
    lines.push("Codex hooks:", ...hookLines, "");
  }

  const featureLines = renderFeatureLines(report.features);
  if (featureLines.length > 0) {
    lines.push("Codex features:", ...featureLines, "");
  }

  if (report.actionsTaken.length > 0) {
    lines.push("Actions taken:");
    for (const action of report.actionsTaken) {
      lines.push(`- ${action}`);
    }
    lines.push("");
  }

  if (report.nextSteps.length > 0) {
    lines.push("Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  if (!parsedResult.parsed) {
    const lines = [
      `# Codex ${meta.reviewLabel}`,
      "",
      "Codex did not return valid structured JSON.",
      "",
      `- Parse error: ${parsedResult.parseError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    const lines = [
      `# Codex ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      "Codex returned JSON with an unexpected review shape.",
      "",
      `- Validation error: ${validationError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = [...data.findings].sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    `# Codex ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    `Verdict: ${data.verdict}`,
    "",
    data.summary,
    ""
  ];

  if (findings.length === 0) {
    lines.push("No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      lines.push(`- [${finding.severity}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${finding.recommendation}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderNativeReviewResult(result, meta) {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const lines = [
    `# Codex ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    ""
  ];

  if (stdout) {
    lines.push(stdout);
  } else if (result.status === 0) {
    lines.push("Codex review completed without any stdout output.");
  } else {
    lines.push("Codex review failed.");
  }

  if (stderr) {
    lines.push("", "stderr:", "", "```text", stderr, "```");
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

const FILE_CHANGE_MARKERS = { added: "A", deleted: "D", modified: "M", moved: "R" };

/**
 * The "Files changed by Codex" footer for a task result, or "" when Codex changed nothing. With a
 * job whose patch was saved, it ends with the command that shows the patch, and with one whose
 * earlier file versions were saved, the command that puts them back.
 */
export function renderFileChanges(fileChanges, options = {}) {
  if (!Array.isArray(fileChanges) || fileChanges.length === 0) {
    return "";
  }
  const lines = ["", options.undoUnreported?.length ? "Files changed during the Codex run:" : "Files changed by Codex:"];
  for (const entry of fileChanges) {
    const marker = FILE_CHANGE_MARKERS[entry?.change] ?? "M";
    const target = entry?.change === "moved" && entry.movedTo ? ` -> ${entry.movedTo}` : "";
    lines.push(`  ${marker} ${entry?.path ?? "(unknown)"}${target}`);
  }
  if (options.diffFile && options.jobId) {
    lines.push(`Full diff: /codex:result ${options.jobId} --diff`);
  }
  if (options.undoFile && options.jobId) {
    lines.push(`Undo: /codex:undo ${options.jobId}`);
    if (options.undoUnverified) {
      lines.push(`Undo uses file paths where no Codex patch is available. It can also revert edits made to those files by others during the run. Preview with /codex:undo ${options.jobId} --dry-run.`);
    }
    const unreported = options.undoUnreported ?? [];
    if (unreported.length > 0) {
      lines.push(
        `Undo leaves ${unreported.length === 1 ? "one of these" : `${unreported.length} of these`}, which changed during the run without an edit Codex reported (${unreported.join(", ")}); /codex:undo ${options.jobId} --all puts ${unreported.length === 1 ? "it" : "them"} back too.`
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

const GOAL_OUTCOMES = {
  complete: "Codex marked the goal complete",
  blocked: "Codex marked the goal blocked: it could not make progress without help or a change outside its reach",
  budgetLimited: "the goal stopped at its token budget",
  usageLimited: "the goal stopped at the Codex usage limit",
  paused: "the goal was paused",
  cleared: "the goal was cleared",
  active: "Codex stopped starting turns while the goal was still active"
};

/** "12.3k tokens of 200k" for a goal, or "12.3k tokens" without a budget. */
function formatGoalTokens(goal) {
  const used = `${formatTokenCount(goal.tokensUsed ?? 0)} tokens`;
  return goal.tokenBudget ? `${used} of ${formatTokenCount(goal.tokenBudget)}` : used;
}

/** One line for a job's goal in status: "active, 12.3k tokens of 200k". */
export function formatGoalLine(goal) {
  if (!goal || typeof goal !== "object") {
    return null;
  }
  return `${goal.status ?? "pending"}, ${formatGoalTokens(goal)}`;
}

/** The "Goal:" footer of a goal run: how it ended, after how many turns, and what it spent. */
export function renderGoalOutcome(goal, goalTurns, jobId = "<job-id>") {
  if (!goal || typeof goal !== "object") {
    return "";
  }
  const outcome = GOAL_OUTCOMES[goal.status] ?? `the goal ended as ${goal.status}`;
  const turns = Number.isFinite(goalTurns) && goalTurns > 0 ? ` after ${goalTurns} turn${goalTurns === 1 ? "" : "s"}` : "";
  const lines = ["", `Goal: ${outcome}${turns} (${formatGoalTokens(goal)}).`];
  if (goal.status !== "complete") {
    lines.push(`Continue it with /codex:rescue --resume ${jobId} --goal <what is left>.`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The "Questions from Codex" footer: what Codex asked during the run or ended its answer with, and
 * how to answer. Questions it asked mid-run were answered with "take the option you recommend".
 */
export function renderCodexQuestions(questions, jobId = "<job-id>") {
  if (!Array.isArray(questions) || questions.length === 0) {
    return "";
  }
  const lines = ["", "Questions from Codex:"];
  for (const entry of questions) {
    lines.push(`- ${entry?.header ? `${entry.header}: ` : ""}${entry?.question ?? ""}`);
    if (Array.isArray(entry?.options) && entry.options.length > 0) {
      lines.push(`  Options: ${entry.options.join("; ")}`);
    }
  }
  if (questions.some((entry) => entry?.assumed)) {
    lines.push("Nobody could answer during the run, so Codex was told to go with the option it recommends and say what it assumed.");
  }
  lines.push(`Answer them with /codex:rescue --resume ${jobId} <your answers>.`);
  return `${lines.join("\n")}\n`;
}

/** The "Auto-review decisions" footer: what Codex asked to do past its sandbox and the verdicts. */
export function renderAutoReviews(autoReviews) {
  if (!Array.isArray(autoReviews) || autoReviews.length === 0) {
    return "";
  }
  const lines = ["", "Auto-review decisions:"];
  for (const review of autoReviews) {
    const risk = review?.riskLevel ? `, ${review.riskLevel} risk` : "";
    lines.push(`- ${review?.status ?? "unknown"}${risk}: ${review?.action ?? "an action"}`);
    if (review?.rationale) {
      lines.push(`  ${review.rationale}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** The "Codex warnings" footer (retiring models, config problems), or "" when there are none. */
export function renderCodexWarnings(warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return "";
  }
  return `${["", "Codex warnings:", ...warnings.map((warning) => `- ${warning}`)].join("\n")}\n`;
}

function formatModelLine(entry) {
  const label = entry.isDefault ? `${entry.model} (default)` : entry.model;
  if (entry.efforts.length === 0) {
    return `- ${label}`;
  }
  const efforts = entry.efforts.map((effort) => (effort === entry.defaultEffort ? `${effort}*` : effort));
  const speeds = (entry.serviceTiers ?? []).map((tier) => tier.name.toLowerCase());
  return `- ${label}: ${efforts.join(", ")}${speeds.length > 0 ? `; speeds: standard, ${speeds.join(", ")}` : ""}`;
}

/** The setup report's model lines: what this account can use and what each model takes. */
export function renderModelLines(models) {
  if (!models) {
    return [];
  }
  if (models.skipped) {
    return [`- not checked: ${models.detail}`];
  }
  if (!models.available) {
    return [`- not available${models.detail ? ` (${models.detail})` : ""}`];
  }
  const visible = models.models.filter((entry) => !entry.hidden);
  return [...visible.map(formatModelLine), "  (reasoning efforts each model takes; * marks its default)"];
}

function withNewline(text) {
  return text.endsWith("\n") ? text : `${text}\n`;
}

function formatBackgroundProcess(entry) {
  return `- ${entry?.command ?? "(unknown command)"}${entry?.processId ? ` (process ${entry.processId})` : ""}`;
}

/**
 * The footer on the commands Codex left running in the background: stopped when the run ended, or
 * still running with --keep-processes.
 */
export function renderBackgroundProcesses(backgroundProcesses) {
  const stopped = backgroundProcesses?.stopped ?? [];
  const running = backgroundProcesses?.running ?? [];
  const lines = [];
  if (stopped.length > 0) {
    lines.push("", "Stopped the background processes Codex left running:", ...stopped.map(formatBackgroundProcess));
  }
  if (running.length > 0) {
    lines.push(
      "",
      "Still running in the background (they stop when this Claude Code session ends, or with /codex:cancel while a job runs on the thread):",
      ...running.map(formatBackgroundProcess)
    );
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/**
 * The footer on Codex hooks that blocked, stopped or failed during the run (PreToolUse blocking a
 * command, say), so the answer's gaps have a visible cause.
 */
export function renderHookRuns(hookRuns) {
  if (!Array.isArray(hookRuns) || hookRuns.length === 0) {
    return "";
  }
  const lines = ["", "Codex hooks that blocked, stopped or failed:"];
  for (const run of hookRuns) {
    const source = run.source ? ` (${run.source})` : "";
    lines.push(`- ${run.event} hook ${run.status}${run.message ? `: ${run.message}` : ""}${source}`);
  }
  return `${lines.join("\n")}\n`;
}

/** A note that Codex compacted its context, so it worked from a summary of the earlier conversation. */
export function renderCompactions(compactions) {
  if (!Number.isInteger(compactions) || compactions <= 0) {
    return "";
  }
  const times = compactions === 1 ? "once" : `${compactions} times`;
  return `\nCodex compacted its context ${times} during this run: it went on from a summary of the conversation before that.\n`;
}

/** The messages taken off the queue because the run ended before Codex started them. */
export function renderDroppedFollowUps(texts) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return "";
  }
  const lines = [
    "",
    "Removed from the queue, since the run ended before Codex started them (left queued, Codex would start them on its own the next time the thread is resumed):",
    ...texts.map((text) => `- ${text}`),
    "Send them again with /codex:rescue --resume if they are still wanted."
  ];
  return `${lines.join("\n")}\n`;
}

/** Settings /codex:steer set for the thread's next turns, when the run's last turn kept its own. */
export function renderNextTurnSettings(settings) {
  const summary = settings ? describeSteeredSettings(settings) : "";
  return summary
    ? `\nThis run's last turn kept its settings; the next turn on this thread (/codex:rescue --resume) uses the ones set with /codex:steer: ${summary}.\n`
    : "";
}

/** The line before the output of a run that did not finish: why, and that the text is partial. */
function partialOutputLead(reason) {
  const text = String(reason ?? "").trim() || "Codex did not finish the turn";
  return `${/[.!?]$/.test(text) ? text : `${text}.`} What Codex had written by then:\n\n`;
}

/** After a proposed plan: how to have Codex carry it out on the same thread. */
export function renderStructuredOutputError(error) {
  return error ? `\nCodex's answer is not the JSON that --output-schema asked for (${error}).\n` : "";
}

export function renderPlanNextStep(hasPlan, jobId = "<job-id>") {
  return hasPlan ? `\nTo carry out this plan: /codex:rescue --resume ${jobId} --write <go ahead, or what to change>.\n` : "";
}

/**
 * The Reasoning section of a task result, when the run asked for a reasoning summary with
 * --reasoning-summary; without it the summary stays in --json only, as before.
 */
function renderRequestedReasoning(mode, reasoningSummary) {
  if (!mode || mode === "none") {
    return "";
  }
  const lines = [];
  appendReasoningSection(lines, reasoningSummary);
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function renderTaskFooter(result, jobId) {
  const fileChangeOptions = {
    diffFile: result?.diffFile,
    undoFile: result?.undoFile,
    undoUnreported: result?.undoUnreported,
    undoUnverified: result?.undoUnverified,
    jobId
  };
  return [
    renderRequestedReasoning(result?.reasoningSummaryMode, result?.reasoningSummary),
    renderStructuredOutputError(result?.structuredOutputError),
    renderPlanNextStep(Boolean(result?.proposedPlan), jobId),
    renderCodexQuestions(result?.questions, jobId),
    renderGoalOutcome(result?.goal, result?.goalTurns, jobId),
    renderFileChanges(result?.fileChanges, fileChangeOptions),
    renderBackgroundProcesses(result?.backgroundProcesses),
    renderDroppedFollowUps(result?.droppedFollowUps),
    renderNextTurnSettings(result?.nextTurnSettings),
    renderHookRuns(result?.hookRuns),
    renderAutoReviews(result?.autoReviews),
    renderCompactions(result?.compactions),
    renderCodexWarnings(result?.warnings)
  ].join("");
}

export function renderTaskResult(parsedResult, meta) {
  const rawOutput = typeof parsedResult?.rawOutput === "string" ? parsedResult.rawOutput : "";
  const footer = renderTaskFooter(parsedResult, meta?.jobId ?? undefined);
  const failed = Boolean(parsedResult?.failed);
  const failure = String(parsedResult?.failureMessage ?? "").trim();
  if (rawOutput) {
    // Text from a turn that failed is not its answer: say first that the turn did not finish.
    return `${failed ? partialOutputLead(failure) : ""}${withNewline(rawOutput)}${footer}`;
  }

  // Without `failed` (an older caller), a failure message alone means the run failed.
  const message = (failed || parsedResult?.failed === undefined ? failure : "") || "Codex did not return a final message.";
  const earlier = typeof parsedResult?.earlierOutput === "string" ? parsedResult.earlierOutput.trim() : "";
  if (earlier) {
    // The run's last turn gave no answer; what an earlier turn said is shown as that, not as the result.
    return `${message}\n\nAn earlier turn of this run had answered:\n\n${withNewline(earlier)}${footer}`;
  }
  return `${message}\n${footer}`;
}

function workspaceName(workspaceRoot) {
  return String(workspaceRoot ?? "").split(/[\\/]/).filter(Boolean).pop() ?? workspaceRoot;
}

/** Jobs running outside this view (other repositories, other sessions), and where to see the rest. */
function appendElsewhereSection(lines, elsewhere) {
  if (!elsewhere) {
    return;
  }
  if (elsewhere.active.length > 0) {
    lines.push("Also running:");
    lines.push("| Where | Job | Kind | Status | Elapsed | Summary |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const job of elsewhere.active) {
      const where = job.otherSession ? "this repository (another session)" : workspaceName(job.workspaceRoot);
      lines.push(
        `| ${escapeMarkdownCell(where)} | ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(job.summary ?? "")} |`
      );
    }
    lines.push("Each job id works here too: `/codex:status <job-id>`, `/codex:result <job-id>`, `/codex:cancel <job-id>`.", "");
  }
  if (elsewhere.otherWorkspaceCount > 0) {
    const repositories =
      elsewhere.otherWorkspaceCount === 1 ? "1 other repository has" : `${elsewhere.otherWorkspaceCount} other repositories have`;
    lines.push(`${repositories} ${pluralize(elsewhere.otherJobCount, "Codex job")}: \`/codex:status --all-workspaces\` lists them.`, "");
  }
}

export function renderStatusReport(report) {
  const lines = [
    "# Codex Status",
    "",
    `Session runtime: ${report.sessionRuntime.label}`,
    `Review gate: ${report.config.stopReviewGate ? "enabled" : "disabled"}`,
    ""
  ];

  if (report.running.length > 0) {
    appendActiveJobsTable(lines, report.running);
    lines.push("");
    lines.push("Live details:");
    for (const job of report.running) {
      pushJobDetails(lines, job, {
        showElapsed: true,
        showLog: true
      });
    }
    lines.push("");
  }

  if (report.latestFinished) {
    lines.push("Latest finished:");
    pushJobDetails(lines, report.latestFinished, {
      showDuration: true,
      showLog: report.latestFinished.status === "failed"
    });
    lines.push("");
  }

  if (report.recent.length > 0) {
    lines.push("Recent jobs:");
    for (const job of report.recent) {
      pushJobDetails(lines, job, {
        showDuration: true,
        showLog: job.status === "failed"
      });
    }
    lines.push("");
  } else if (report.running.length === 0 && !report.latestFinished) {
    lines.push("No jobs recorded yet.", "");
  }

  appendElsewhereSection(lines, report.elsewhere);

  if (report.needsReview) {
    lines.push("The stop-time review gate is enabled.");
    lines.push("Ending the session will trigger a fresh Codex adversarial review and block if it finds issues.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJobStatusReport(job, options = {}) {
  const lines = ["# Codex Job Status", ""];
  if (options.waitTimedOut) {
    const timeoutSeconds = Math.max(1, Math.round((Number(options.timeoutMs) || 0) / 1000));
    lines.push(`Timed out after ${timeoutSeconds}s while the job was still ${job.status || "active"}.`);
    lines.push("");
  }
  pushJobDetails(lines, job, {
    showElapsed: job.status === "queued" || job.status === "running",
    showDuration: job.status !== "queued" && job.status !== "running",
    showLog: true,
    showPlanSteps: true,
    showCancelHint: true,
    showResultHint: true,
    showReviewHint: true
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

/** `/codex:result --diff`: the patch of what changed in the working tree during a task run. */
export function renderJobDiff(job, diff, source = "workingTree") {
  if (!diff) {
    return `No diff was saved for ${job.id}. A diff is saved for rescue runs that could write and changed files: in a Git repository every change in the working tree, elsewhere the edits Codex made with its patch tool.\n`;
  }
  const fence = diff.includes("```") ? "~~~~" : "```";
  const note =
    source === "codex"
      ? "This folder is not a Git repository, so this is Codex's own diff of the edits it made with its patch tool. Changes its shell commands made are not in it.\n\n"
      : "";
  return `# Diff of ${job.id}\n\n${note}${fence}diff\n${withNewline(diff)}${fence}\n`;
}

export function renderStoredJobResult(job, storedJob) {
  const threadId = storedJob?.threadId ?? job.threadId ?? null;
  const resumeCommand = threadId ? `codex resume ${threadId}` : null;
  const runtimeSource = { ...job, ...pickDefined(storedJob, ["model", "effort", "speed", "tokenUsage"]) };
  const trailer = [
    ...(threadId ? [`Codex session ID: ${threadId}`, `Resume in Codex: ${resumeCommand}`] : []),
    ...runtimeLines(runtimeSource)
  ];
  const withTrailer = (output) => (trailer.length > 0 ? `${output}\n${trailer.join("\n")}\n` : output);

  if (isStructuredReviewStoredResult(storedJob) && storedJob?.rendered) {
    return withTrailer(withNewline(storedJob.rendered));
  }

  const rawOutput =
    (typeof storedJob?.result?.rawOutput === "string" && storedJob.result.rawOutput) ||
    (typeof storedJob?.result?.codex?.stdout === "string" && storedJob.result.codex.stdout) ||
    "";
  if (rawOutput) {
    // A cancelled or failed run can have written part of its answer: say that it did not finish.
    const status = storedJob?.status ?? job.status;
    const unfinished =
      status === "cancelled" || status === "failed"
        ? partialOutputLead(storedJob?.errorMessage ?? job.errorMessage ?? (status === "cancelled" ? "Cancelled." : ""))
        : "";
    return withTrailer(
      `${unfinished}${withNewline(rawOutput)}${renderTaskFooter(storedJob?.result, job.id)}`
    );
  }

  // A saved rescue result can have a goal or questions even when the last turn gave no answer.
  // Rebuild its output so older records also get continuation commands that name the job.
  const result = storedJob?.result;
  if (typeof result?.rawOutput === "string" && (result.proposedPlan || result.questions?.length || result.goal)) {
    const status = storedJob.status ?? job.status;
    return withTrailer(renderTaskResult({
      ...result,
      failed: status === "cancelled" || status === "failed",
      failureMessage: storedJob.errorMessage ?? job.errorMessage ?? (status === "cancelled" ? "Cancelled." : "")
    }, { jobId: job.id }));
  }

  if (storedJob?.rendered) {
    return withTrailer(withNewline(storedJob.rendered));
  }

  const lines = [
    `# ${job.title ?? "Codex Result"}`,
    "",
    `Job: ${job.id}`,
    `Status: ${job.status}`,
    ...trailer
  ];

  if (job.summary) {
    lines.push(`Summary: ${job.summary}`);
  }

  if (job.errorMessage) {
    lines.push("", job.errorMessage);
  } else if (storedJob?.errorMessage) {
    lines.push("", storedJob.errorMessage);
  } else {
    lines.push("", "No captured result payload was stored for this job.");
  }
  // Nothing of the run is stored to show, whatever is said of the job above: the run did not
  // come to a result, or its result could not be saved. Such a job is then listed as finished
  // without one, as failed because its worker is gone, or as stopped with its session. Its log
  // has what the run did in each case, and a run that finished wrote its answer there, with
  // the warning that says what was missed after it (see runAsWorker).
  const logFile = job.logFile ?? storedJob?.logFile ?? null;
  if (logFile) {
    lines.push("", `The job's log has what the run did, and its answer under "Final output" if it came to one: ${logFile}`);
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function pickDefined(source, keys) {
  const picked = {};
  for (const key of keys) {
    if (source?.[key] != null) {
      picked[key] = source[key];
    }
  }
  return picked;
}

export function renderCancelReport(job, options = {}) {
  const lines = [
    "# Codex Cancel",
    "",
    options.finished
      ? `${job.id} ${job.status === "completed" ? "finished" : "failed"} before the cancel reached it, so its result is kept: /codex:result ${job.id}`
      : `Cancelled ${job.id}.`,
    ""
  ];

  if (job.title) {
    lines.push(`- Title: ${job.title}`);
  }
  if (job.summary) {
    lines.push(`- Summary: ${job.summary}`);
  }
  if (options.backgroundStopped) {
    lines.push("- Stopped the commands it started in the background.");
  }
  if (options.workerNotSignalled) {
    // Its process id is a number of that namespace: here it is another process's, or nobody's.
    lines.push(
      options.turnInterrupted
        ? "- Its worker runs in another process namespace and was not signalled from here: it ends with its turn, which Codex has interrupted."
        : "- Its worker runs in another process namespace and was not signalled from here, and Codex did not confirm that its turn was interrupted: a worker that still runs goes on until its turn ends, and a run that completes then is recorded as completed."
    );
  }
  const dropped = options.droppedFollowUps ?? [];
  if (dropped.length > 0) {
    // Left queued, Codex would start them on its own the next time the thread is resumed.
    lines.push(`- Removed the ${dropped.length === 1 ? "message" : "messages"} still queued for it, which Codex had not started:`);
    for (const text of dropped) {
      lines.push(`  - ${text}`);
    }
  }
  lines.push("- Check `/codex:status` for the updated queue.");

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderAskReport(job, question, answer, options = {}) {
  const lines = ["# Codex Answer", "", `Asked ${job.id}${options.running ? " (still running)" : ""}: ${question}`, ""];
  if (answer) {
    lines.push(answer, "");
  } else {
    // Codex reports no text for both, and does not say which it was.
    lines.push(
      "Codex returned no text for this question: it either tried to use a tool, which a side question cannot, or ended without writing an answer. Ask about what it has already seen or done.",
      ""
    );
  }
  // By id: a bare --resume continues the latest job, which need not be the one that was asked.
  const elsewhere = options.workspaceRoot ? `, run in ${options.workspaceRoot}` : "";
  lines.push(
    options.running
      ? "The question and answer stay out of the job's thread, and the job keeps running."
      : `The question and answer stay out of the job's thread; continue it with /codex:rescue --resume ${job.id}${elsewhere}.`,
    ""
  );
  return lines.join("\n");
}

function describeUndoEntry(entry) {
  if (!entry.before) {
    return `removed  ${entry.path} (Codex added it)`;
  }
  return `restored ${entry.path}${entry.after ? "" : " (Codex deleted it)"}`;
}

/**
 * The report of `/codex:undo`: the files put back (or, with `--dry-run`, the ones it would put
 * back), the ones left alone because they changed after the job, and whether the job's Codex
 * thread was told.
 */
export function renderUndoReport(job, report) {
  const title = job.title ? ` (${job.title})` : "";
  const lines = ["# Codex Undo", ""];
  const dryRun = Boolean(report.dryRun);
  const putBack = dryRun ? report.restore : report.restored;
  if (report.nothingLeft) {
    lines.push(`The file changes of ${job.id}${title} are already undone.`, "");
    return lines.join("\n");
  }
  if (putBack.length > 0) {
    lines.push(dryRun ? `/codex:undo would put back the files ${job.id}${title} changed:` : `Undid the file changes of ${job.id}${title}:`);
    for (const entry of putBack) {
      lines.push(`  ${describeUndoEntry(entry)}`);
    }
    lines.push("");
  } else {
    lines.push(`${dryRun ? "/codex:undo would put back" : "Put back"} none of the files ${job.id}${title} changed.`, "");
  }
  if (dryRun) {
    const unverified = putBack.filter((entry) => entry.reported !== false && entry.patchVerified == null);
    if (unverified.length > 0) {
      lines.push("Undo uses file paths for the following files because no Codex patch is available:");
      for (const entry of unverified) {
        lines.push(`  ${entry.path}`);
      }
      lines.push(`Undo also reverts any edits made to those same files by others during the run. Review /codex:result ${job.id} --diff and /codex:undo ${job.id} --dry-run before applying it.`, "");
    }
  }
  if (report.unchanged.length > 0) {
    lines.push("Already back to how they were before the job:");
    for (const entry of report.unchanged) {
      lines.push(`  ${entry.path}`);
    }
    lines.push("");
  }
  if (report.changedSince.length > 0) {
    lines.push(`${dryRun ? "Would leave" : "Left"} as they are, since they changed after the job:`);
    for (const entry of report.changedSince) {
      lines.push(`  ${entry.path}`);
    }
    lines.push(`Undo those by hand if you want; /codex:result ${job.id} --diff shows what the job changed.`, "");
  }
  if ((report.notReported ?? []).length > 0) {
    lines.push(
      `${dryRun ? "Would leave" : "Left"} as they are, since Codex did not report editing them (a command it ran changed them, or someone else did while the job ran):`
    );
    for (const entry of report.notReported) {
      lines.push(`  ${entry.path}`);
    }
    lines.push(`Put those back too with /codex:undo ${job.id} --all.`, "");
  }
  const failed = [...report.notRestorable, ...(report.failed ?? [])];
  if (failed.length > 0) {
    lines.push("Could not put back:");
    for (const entry of failed) {
      lines.push(`  ${entry.path}: ${entry.reason}`);
    }
    lines.push("");
  }
  if (dryRun) {
    lines.push("Nothing was changed: this was a dry run.", "");
  } else if (report.thread?.noted) {
    lines.push("Codex's thread now says these changes were undone, so a later /codex:rescue --resume does not count on them.", "");
  } else if (report.thread?.detail) {
    lines.push(`Could not tell the job's Codex thread that the changes were undone: ${report.thread.detail}. Mention it if you continue the thread with /codex:rescue --resume.`, "");
  }
  return lines.join("\n");
}

function describeSteeredSettings(settings) {
  return [
    settings.model ? `model ${settings.model}` : null,
    settings.effort ? `effort ${settings.effort}` : null,
    settings.speed ? `${settings.speed} speed` : null
  ]
    .filter(Boolean)
    .join(", ");
}

/** The messages queued on a job with /codex:steer --queue, after --unqueue removed some. */
export function renderQueueReport(job, outcome, options = {}) {
  const lines = ["# Codex Queue", ""];
  if (options.dropping) {
    for (const entry of outcome.dropped) {
      lines.push(`Removed from ${job.id}'s queue: ${entry.text}`);
    }
    lines.push("");
  }
  if (options.editing && outcome.edited) {
    lines.push(`Edited in ${job.id}'s queue: ${outcome.edited.text}`, `It said before: ${outcome.edited.previous}`, "");
  }
  if (options.sending) {
    for (const entry of outcome.sent) {
      lines.push(`Sent into ${job.id}'s running turn: ${entry.text}`);
    }
    if (outcome.sent.length > 0) {
      lines.push("Codex reads it at its next step instead of waiting for the turn to end.", "");
    }
  }
  if ((outcome.gone ?? []).length > 0) {
    for (const entry of outcome.gone) {
      lines.push(`No longer queued, so left alone: ${entry.text}`);
    }
    lines.push("Another command sent or removed it first, or Codex had already started it as a turn.", "");
  }
  const changed = options.dropping || options.sending;
  if (outcome.warning) {
    lines.push(outcome.warning);
  } else if (outcome.queued.length === 0) {
    lines.push(`Nothing ${changed ? "else " : ""}is queued for ${job.id}.`);
  } else {
    lines.push(`Queued for ${job.id}, in the order Codex starts them as new turns:`);
    outcome.queued.forEach((entry, index) => lines.push(`${index + 1}. ${entry.text}`));
    lines.push(
      "",
      `Remove one with /codex:steer ${job.id} --unqueue <number> (or all with --unqueue all), change one with --edit <number> <message>, or send one into the running turn now with --send-now <number>.`
    );
  }
  lines.push(`- Check progress: /codex:status ${job.id}`, "");
  return lines.join("\n");
}

export function renderSteerReport(job, message, options = {}) {
  const lines = ["# Codex Steer", ""];
  const settings = options.settings ?? null;
  if (settings) {
    lines.push(`Changed for ${job.id}: ${describeSteeredSettings(settings)}.`);
    if (settings.runningTurn === "applied" && settings.nextTurns === "notApplied") {
      const reason = settings.nextTurnsDetail ? ` (${settings.nextTurnsDetail})` : "";
      lines.push(
        `Codex uses them from the running turn's next step. The turns it starts after this one keep the earlier settings${reason}; send the change again to set those too.`
      );
    } else if (settings.runningTurn === "applied") {
      lines.push("Codex uses them from the running turn's next step, and in the turns after it.");
    } else {
      const reason = settings.runningTurnDetail ? ` (${settings.runningTurnDetail})` : "";
      lines.push(`The running turn keeps its settings${reason}; Codex uses the new ones from the next turn it starts.`);
      if (!options.queued && !options.goal) {
        lines.push(`This job runs one turn, so they reach Codex with a follow-up: /codex:steer ${job.id} --queue <message>`);
      }
    }
    for (const warning of settings.warnings ?? []) {
      lines.push(`Warning: ${warning}`);
    }
    lines.push("");
  }
  if (message) {
    lines.push(
      options.queued ? `Queued for ${job.id}: ${message}` : `Sent to ${job.id}: ${message}`,
      "",
      options.queued
        ? "Codex starts a new turn with it when the current one ends; the job keeps running until that turn ends, and its result is that turn's answer."
        : "Codex reads it at its next step and keeps going from there."
    );
  }
  lines.push(`- Check progress: /codex:status ${job.id}`, "");
  return lines.join("\n");
}

function formatAgo(value, nowMs = Date.now()) {
  const time = Date.parse(value ?? "");
  if (!Number.isFinite(time)) {
    return "";
  }
  const minutes = Math.floor((nowMs - time) / 60000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  if (minutes < 48 * 60) {
    return `${Math.floor(minutes / 60)}h ago`;
  }
  return `${Math.floor(minutes / 1440)}d ago`;
}

function describeWorkspace(workspace) {
  return workspace.exists === false ? `${workspace.workspaceRoot} (folder no longer exists)` : workspace.workspaceRoot;
}

function pluralize(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function renderAllWorkspacesStatus(snapshot) {
  const lines = ["# Codex Jobs In All Workspaces", ""];
  if (snapshot.workspaces.length === 0) {
    lines.push("No Codex jobs are recorded in any workspace.");
    return `${lines.join("\n")}\n`;
  }

  lines.push("Workspaces:");
  for (const workspace of snapshot.workspaces) {
    const active = workspace.activeCount > 0 ? `, ${workspace.activeCount} active` : "";
    lines.push(`- ${describeWorkspace(workspace)}: ${pluralize(workspace.jobCount, "job")}${active}`);
  }
  lines.push("");

  const names = new Map();
  for (const workspace of snapshot.workspaces) {
    const base = workspace.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() ?? workspace.workspaceRoot;
    names.set(workspace.workspaceRoot, base);
  }
  // Two workspaces with the same folder name show their full paths.
  const counts = new Map();
  for (const name of names.values()) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  lines.push("| Workspace | Job | Kind | Status | Model | Updated | Summary |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const job of snapshot.jobs) {
    const name = names.get(job.workspaceRoot) ?? job.workspaceRoot;
    const workspaceLabel = (counts.get(name) ?? 0) > 1 ? job.workspaceRoot : name;
    lines.push(
      `| ${escapeMarkdownCell(workspaceLabel)} | ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(formatJobModel(job) ?? "")} | ${escapeMarkdownCell(formatAgo(job.completedAt ?? job.updatedAt ?? job.createdAt))} | ${escapeMarkdownCell(job.summary ?? "")} |`
    );
  }
  lines.push("");

  if (snapshot.jobs.length < snapshot.totalJobs) {
    lines.push(`Showing the ${snapshot.jobs.length} most recent of ${snapshot.totalJobs} jobs. Add --all to list every job.`);
  }
  lines.push("Open a job from any repository with `/codex:status <job-id>`, `/codex:result <job-id>` or `/codex:cancel <job-id>`.");
  lines.push("Remove finished records with `/codex:clear --all-workspaces`.");
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderClearReport(report) {
  const lines = ["# Codex Clear", ""];
  const touched = report.workspaces.filter(
    (workspace) => workspace.removed.length > 0 || workspace.kept.length > 0 || (workspace.retry ?? []).length > 0 || workspace.stateRemoved
  );
  if (touched.length === 0) {
    lines.push(report.jobId ? `No finished job matched "${report.jobId}".` : "No finished Codex jobs to clear.");
  }
  for (const workspace of touched) {
    const parts = [];
    if (workspace.removed.length > 0) {
      parts.push(`removed ${pluralize(workspace.removed.length, "finished job")} (${workspace.removed.join(", ")})`);
    }
    if (workspace.kept.length > 0) {
      parts.push(
        `kept ${pluralize(workspace.kept.length, "active job")} (${workspace.kept.join(", ")}); cancel it with \`/codex:cancel <job-id>\` first to clear it`
      );
    }
    if ((workspace.retry ?? []).length > 0) {
      parts.push(
        `kept ${pluralize(workspace.retry.length, "finished job")} whose Codex thread could not be ${report.deletion ? "deleted" : "archived"} (${workspace.retry.join(", ")}); run the same command again once the thread is free`
      );
    }
    if (workspace.stateRemoved) {
      parts.push("removed the plugin state of this missing folder");
    }
    lines.push(`- ${describeWorkspace(workspace)}: ${parts.join("; ")}`);
  }

  if (report.archive) {
    lines.push("");
    if (report.archive.archived.length > 0) {
      lines.push(
        `Archived ${pluralize(report.archive.archived.length, "Codex thread")} (${report.archive.archived.join(", ")}); they no longer show in \`codex resume\`.`
      );
    }
    for (const failure of report.archive.failed) {
      lines.push(`Could not archive ${failure.threadId}: ${failure.detail}`);
    }
    if (report.archive.skipped.length > 0) {
      lines.push(
        `Left ${pluralize(report.archive.skipped.length, "Codex thread")} unarchived because a job that was kept still uses it (${report.archive.skipped.join(", ")}).`
      );
    }
    if (report.archive.archived.length === 0 && report.archive.failed.length === 0 && report.archive.skipped.length === 0) {
      lines.push("No Codex task threads to archive.");
    }
  }

  if (report.deletion) {
    lines.push("");
    if (report.deletion.deleted.length > 0) {
      lines.push(
        `Deleted ${pluralize(report.deletion.deleted.length, "Codex thread")} (${report.deletion.deleted.join(", ")}); they are gone from \`codex resume\` and cannot be restored.`
      );
    }
    for (const failure of report.deletion.failed) {
      lines.push(`Could not delete ${failure.threadId}: ${failure.detail}`);
    }
    if (report.deletion.skipped.length > 0) {
      lines.push(
        `Kept ${pluralize(report.deletion.skipped.length, "Codex thread")} because a job that was kept still uses it (${report.deletion.skipped.join(", ")}).`
      );
    }
    if (report.deletion.deleted.length === 0 && report.deletion.failed.length === 0 && report.deletion.skipped.length === 0) {
      lines.push("No Codex task threads to delete.");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
