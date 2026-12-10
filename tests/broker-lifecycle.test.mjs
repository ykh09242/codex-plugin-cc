import net from "node:net";
import test from "node:test";
import assert from "node:assert/strict";

import { sessionEndRecordWaitMs, sessionEndWaitMs, waitForBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";

function hangingConnection() {
  return {
    setTimeout() {},
    on() {
      return this;
    },
    removeAllListeners() {},
    end() {},
    destroy() {}
  };
}

test("waitForBrokerEndpoint returns false when connect hangs past the timeout", { timeout: 2000 }, async (t) => {
  const originalCreateConnection = net.createConnection;
  net.createConnection = hangingConnection;
  t.after(() => {
    net.createConnection = originalCreateConnection;
  });

  const started = Date.now();
  const ready = await waitForBrokerEndpoint("unix:/tmp/codex-hung-broker.sock", 150);

  assert.equal(ready, false);
  assert.equal(Date.now() - started < 1000, true);
});

test("waitForBrokerEndpoint stops waiting once the broker process has exited", async () => {
  const started = Date.now();
  const ready = await waitForBrokerEndpoint("unix:/tmp/codex-exited-broker.sock", 10000, { isAlive: () => false });

  assert.equal(ready, false);
  assert.equal(Date.now() - started < 1000, true);
});

test("the session-end hook's waits on the runtime shrink as the hook's time runs out", () => {
  // Half a second for the runtime's answer, with 350 ms kept for the work after it. Of the 1.5
  // seconds Claude Code gives, 150 ms are taken to have passed before the hook's own clock started:
  // Claude Code starts a shell, and the shell starts node.
  const waitAt = (elapsedMs, env = {}) => sessionEndWaitMs(500, 350, { env, elapsedMs });
  assert.equal(waitAt(250), 500);
  assert.equal(waitAt(500), 500);
  assert.equal(waitAt(750), 250);
  // Never less than a working runtime needs to answer.
  assert.equal(waitAt(900), 100);
  assert.equal(waitAt(5000), 100);
  // The last wait of a hook that has nothing left to do after it but exit.
  assert.equal(sessionEndWaitMs(800, 100, { env: {}, elapsedMs: 850 }), 400);

  // The user raised the time Claude Code gives SessionEnd hooks.
  assert.equal(waitAt(1400, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "5000" }), 500);
  assert.equal(waitAt(4250, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "5000" }), 250);
  // A value that is no time at all leaves the default.
  assert.equal(waitAt(750, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "soon" }), 250);
  assert.equal(waitAt(750, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "0" }), 250);
  assert.equal(waitAt(750, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "" }), 250);
});

test("the session-end hook's wait for job records that are held is what its time leaves before the runtime's part", () => {
  const waitAt = (elapsedMs, runtime = {}, env = {}) => sessionEndRecordWaitMs(runtime, { env, elapsedMs });
  // The runtime stops with the session. Of the 1.5 seconds Claude Code gives, 150 ms are taken to
  // have passed before the hook's own clock started, and 450 are kept for the runtime: the 100 a
  // working one needs to answer, and the 350 for stopping its process.
  assert.equal(waitAt(300), 600);
  assert.equal(waitAt(500), 400);
  // Never less than the wait one write gets anywhere.
  assert.equal(waitAt(650), 250);
  assert.equal(waitAt(700), 250);
  assert.equal(waitAt(5000), 250);
  // A runtime that stays for another session keeps the whole wait in which this session's turns
  // are stopped there, 800 ms and 100 to exit: by default that leaves the records the wait of one write.
  assert.equal(waitAt(300, { runtimeStays: true }), 250);
  assert.equal(waitAt(100, { runtimeStays: true }), 350);

  // The user raised the time Claude Code gives SessionEnd hooks.
  const raised = { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "5000" };
  assert.equal(waitAt(300, {}, raised), 4100);
  assert.equal(waitAt(300, { runtimeStays: true }, raised), 3650);
  assert.equal(waitAt(4900, {}, raised), 250);
});
