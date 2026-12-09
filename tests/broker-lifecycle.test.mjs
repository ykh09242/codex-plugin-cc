import net from "node:net";
import test from "node:test";
import assert from "node:assert/strict";

import { sessionEndWaitMs, waitForBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";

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
  // Half a second for the runtime's answer, with 350 ms kept for the work after it.
  const waitAt = (elapsedMs, env = {}) => sessionEndWaitMs(500, 350, { env, elapsedMs });
  assert.equal(waitAt(250), 500);
  assert.equal(waitAt(900), 250);
  // Never less than a working runtime needs to answer.
  assert.equal(waitAt(1400), 100);
  assert.equal(waitAt(5000), 100);

  // The user raised the time Claude Code gives SessionEnd hooks.
  assert.equal(waitAt(1400, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "5000" }), 500);
  assert.equal(waitAt(4400, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "5000" }), 250);
  // A value that is no time at all leaves the default.
  assert.equal(waitAt(900, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "soon" }), 250);
  assert.equal(waitAt(900, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "0" }), 250);
  assert.equal(waitAt(900, { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "" }), 250);
});
