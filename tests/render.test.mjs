import test from "node:test";
import assert from "node:assert/strict";

import { renderCancelReport, renderReviewResult, renderStoredJobResult, renderTaskResult, renderUndoReport } from "../plugins/codex/scripts/lib/render.mjs";

test("renderReviewResult degrades gracefully when JSON is missing required review fields", () => {
  const output = renderReviewResult(
    {
      parsed: {
        verdict: "approve",
        summary: "Looks fine."
      },
      rawOutput: JSON.stringify({
        verdict: "approve",
        summary: "Looks fine."
      }),
      parseError: null
    },
    {
      reviewLabel: "Adversarial Review",
      targetLabel: "working tree diff"
    }
  );

  assert.match(output, /Codex returned JSON with an unexpected review shape\./);
  assert.match(output, /Missing array `findings`\./);
  assert.match(output, /Raw final message:/);
});

test("renderStoredJobResult prefers rendered output for structured review jobs", () => {
  const output = renderStoredJobResult(
    {
      id: "review-123",
      status: "completed",
      title: "Codex Adversarial Review",
      jobClass: "review",
      threadId: "thr_123"
    },
    {
      threadId: "thr_123",
      rendered: "# Codex Adversarial Review\n\nTarget: working tree diff\nVerdict: needs-attention\n",
      result: {
        result: {
          verdict: "needs-attention",
          summary: "One issue.",
          findings: [],
          next_steps: []
        },
        rawOutput:
          '{"verdict":"needs-attention","summary":"One issue.","findings":[],"next_steps":[]}'
      }
    }
  );

  assert.match(output, /^# Codex Adversarial Review/);
  assert.doesNotMatch(output, /^\{/);
  assert.match(output, /Codex session ID: thr_123/);
  assert.match(output, /Resume in Codex: codex resume thr_123/);
});

test("a job without a stored result is shown with the log that has what its run did", () => {
  const job = { id: "task-1", status: "completed", title: "Codex Task", jobClass: "task", logFile: "/state/jobs/task-1.log" };
  const pointer = (logFile) => `\nThe job's log has what the run did, and its answer under "Final output" if it came to one: ${logFile}\n`;
  // The run's result could not be saved: the job file is the one from the job's start.
  const output = renderStoredJobResult(job, { id: "task-1", status: "running" });
  assert.ok(output.endsWith(`\nStatus: completed\n\nNo captured result payload was stored for this job.\n${pointer("/state/jobs/task-1.log")}`), output);
  // Where the list has no log for the job, the job's own file may.
  const other = renderStoredJobResult({ ...job, logFile: null }, { id: "task-1", status: "running", logFile: "/state/jobs/other.log" });
  assert.ok(other.endsWith(pointer("/state/jobs/other.log")), other);
  assert.doesNotMatch(renderStoredJobResult({ ...job, logFile: null }, null), /log/);

  // A job that is listed with a reason has no more of its run stored than one listed without:
  // the job whose worker was gone before anything was recorded, which a run that finished and
  // could save nothing is listed as too, and the job that was stopped with its session.
  const lost = "The Codex job process (pid 4242) exited before the job recorded a result, for example after a timeout, a crash, or a restart.";
  const failed = renderStoredJobResult({ ...job, status: "failed", errorMessage: lost }, { id: "task-1", status: "failed", errorMessage: lost });
  assert.ok(failed.endsWith(`\nStatus: failed\n\n${lost}\n${pointer("/state/jobs/task-1.log")}`), failed);
  const stopped = "Stopped when the Claude Code session ended.";
  const cancelled = renderStoredJobResult({ ...job, status: "cancelled", errorMessage: stopped }, { id: "task-1", status: "cancelled", errorMessage: stopped });
  assert.ok(cancelled.endsWith(`\nStatus: cancelled\n\n${stopped}\n${pointer("/state/jobs/task-1.log")}`), cancelled);
  // The reason can be in the job's own file only.
  const ownFile = renderStoredJobResult({ ...job, status: "failed" }, { id: "task-1", status: "failed", errorMessage: "Codex ran out of usage." });
  assert.ok(ownFile.endsWith(`\nCodex ran out of usage.\n${pointer("/state/jobs/task-1.log")}`), ownFile);
  assert.doesNotMatch(renderStoredJobResult({ ...job, status: "failed", logFile: null, errorMessage: "Codex ran out of usage." }, null), /log/);

  // A job with something to show is shown as before: an answer, part of one, or the text of a failure.
  assert.doesNotMatch(renderStoredJobResult(job, { id: "task-1", status: "completed", result: { rawOutput: "The answer." } }), /Final output/);
  assert.doesNotMatch(
    renderStoredJobResult({ ...job, status: "cancelled", errorMessage: stopped }, { id: "task-1", status: "cancelled", result: { rawOutput: "Half an answer." } }),
    /Final output/
  );
  assert.doesNotMatch(
    renderStoredJobResult({ ...job, status: "failed", errorMessage: "Codex failed." }, { id: "task-1", status: "failed", rendered: "Codex failed.\n" }),
    /Final output/
  );
});

test("an old rescue result with no last answer still targets its own job when continued", () => {
  const output = renderStoredJobResult({ id: "task-a", status: "completed" }, {
    rendered: "Continue it with /codex:rescue --resume --goal <what is left>.\n",
    result: {
      rawOutput: "",
      earlierOutput: "Earlier progress.",
      questions: [{ question: "Which backend?" }],
      goal: { status: "budgetLimited", tokensUsed: 1000 },
      goalTurns: 2
    }
  });
  assert.match(output, /An earlier turn of this run had answered:\n\nEarlier progress\./);
  assert.match(output, /\/codex:rescue --resume task-a <your answers>/);
  assert.match(output, /\/codex:rescue --resume task-a --goal <what is left>/);
  assert.doesNotMatch(output, /--resume --goal/);
});

test("task results and undo previews warn when the patch cannot verify attribution", () => {
  const job = { id: "task-a", status: "completed" };
  const result = {
    rawOutput: "Changed a file.",
    fileChanges: [{ path: "shared.txt", change: "modified" }],
    diffFile: "diff.patch",
    undoFile: "undo.json",
    undoUnverified: true
  };
  for (const output of [renderTaskResult(result, { jobId: job.id }), renderStoredJobResult(job, { result })]) {
    assert.match(output, /no Codex patch is available/);
    assert.match(output, /edits made to those files by others during the run/);
    assert.match(output, /\/codex:result task-a --diff/);
    assert.match(output, /\/codex:undo task-a --dry-run/);
  }
  assert.doesNotMatch(renderTaskResult({ ...result, undoUnverified: false }, { jobId: job.id }), /no Codex patch/);

  const report = { dryRun: true, unchanged: [], changedSince: [], notRestorable: [] };
  const verified = { path: "verified.txt", reported: true, patchVerified: true };
  const unreported = { path: "unreported.txt", reported: false };
  const restore = [verified, { path: "shared.txt", reported: true }, unreported];
  const preview = renderUndoReport(job, { ...report, restore });
  assert.match(preview, /no Codex patch is available:\n {2}shared\.txt\nUndo also reverts any edits made to those same files by others during the run/);
  assert.match(preview, /\/codex:result task-a --diff and \/codex:undo task-a --dry-run/);
  assert.doesNotMatch(renderUndoReport(job, { ...report, restore: [verified, unreported] }), /no Codex patch/);
});

test("a cancel says when it could not signal the job's worker", () => {
  const job = { id: "task-1", status: "cancelled", title: "Codex Task" };
  // The usual case: the worker was stopped, and nothing is said of it.
  assert.doesNotMatch(renderCancelReport(job, {}), /worker/);
  // A worker in another process namespace is left alone. With its turn interrupted it ends by
  // itself; without that, the record says cancelled while the worker may still run.
  assert.match(
    renderCancelReport(job, { workerNotSignalled: true, turnInterrupted: true }),
    /^Cancelled task-1\.$[\s\S]*^- Its worker runs in another process namespace and was not signalled from here: it ends with its turn, which Codex has interrupted\.$/m
  );
  assert.match(
    renderCancelReport(job, { workerNotSignalled: true, turnInterrupted: false }),
    /^- Its worker runs in another process namespace and was not signalled from here, and Codex did not confirm that its turn was interrupted: a worker that still runs goes on until its turn ends, and a run that completes then is recorded as completed\.$/m
  );
});
