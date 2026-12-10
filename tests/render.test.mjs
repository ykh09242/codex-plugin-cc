import test from "node:test";
import assert from "node:assert/strict";

import { renderCancelReport, renderReviewResult, renderStoredJobResult } from "../plugins/codex/scripts/lib/render.mjs";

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

test("a job without a stored result is shown with the log that may still have its output", () => {
  const job = { id: "task-1", status: "completed", title: "Codex Task", jobClass: "task", logFile: "/state/jobs/task-1.log" };
  // The run's result could not be saved: the job file is the one from the job's start.
  const output = renderStoredJobResult(job, { id: "task-1", status: "running" });
  assert.match(
    output,
    /^No captured result payload was stored for this job\.\nThe job's log may still have its output, under "Final output": \/state\/jobs\/task-1\.log$/m
  );
  // Where the list has no log for the job, the job's own file may.
  assert.match(
    renderStoredJobResult({ ...job, logFile: null }, { id: "task-1", status: "running", logFile: "/state/jobs/other.log" }),
    /under "Final output": \/state\/jobs\/other\.log$/m
  );
  assert.doesNotMatch(renderStoredJobResult({ ...job, logFile: null }, null), /log/);
  // A job with something to show is shown as before.
  assert.doesNotMatch(renderStoredJobResult(job, { id: "task-1", status: "completed", result: { rawOutput: "The answer." } }), /Final output/);
  assert.doesNotMatch(renderStoredJobResult({ ...job, status: "failed", errorMessage: "Codex ran out of usage." }, null), /Final output/);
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
