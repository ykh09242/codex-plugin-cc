import test from "node:test";
import assert from "node:assert/strict";

import { readableCodexErrorMessage } from "../plugins/codex/scripts/lib/codex.mjs";

test("readableCodexErrorMessage pulls the nested message out of a pretty-printed provider body", () => {
  assert.equal(
    readableCodexErrorMessage({
      message: 'unexpected status 400 Bad Request: {\n  "error": {\n    "message": "Invalid effort.",\n    "type": "invalid_request_error"\n  }\n}'
    }),
    "unexpected status 400 Bad Request: Invalid effort."
  );
  assert.equal(readableCodexErrorMessage('{\n  "detail": "Rate limited."\n}'), "Rate limited.");
  assert.equal(readableCodexErrorMessage({ message: '{"error": "usage_limit_reached"}' }), "usage_limit_reached");
});

test("readableCodexErrorMessage collapses plain multi-line text and tolerates empty input", () => {
  assert.equal(readableCodexErrorMessage({ message: "stream disconnected\n  before completion" }), "stream disconnected before completion");
  assert.equal(readableCodexErrorMessage({ message: "bad {json" }), "bad {json");
  assert.equal(readableCodexErrorMessage(null), "");
  assert.equal(readableCodexErrorMessage({}), "");
});
