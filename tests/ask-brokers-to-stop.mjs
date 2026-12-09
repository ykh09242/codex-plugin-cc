// Asks brokers to stop at their endpoints and waits for the ones that answered to go.
//
// Run by broker-cleanup.mjs as `node ask-brokers-to-stop.mjs <pid> <where> [<pid> <where> ...]`,
// where <where> is `endpoint=<broker endpoint>` or `dir=<the broker's session folder>`. The
// process id is only watched, never signalled: it may belong to another process by now.
import process from "node:process";

import { createBrokerEndpoint } from "../plugins/codex/scripts/lib/broker-endpoint.mjs";
import { sendBrokerShutdown } from "../plugins/codex/scripts/lib/broker-lifecycle.mjs";

const ANSWER_TIMEOUT_MS = 2000;
// A broker closes Codex and removes its files after it answered. The temp folder it runs in can
// only be deleted on Windows once it has gone.
const EXIT_TIMEOUT_MS = 5000;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

const pidsByEndpoint = new Map();
const args = process.argv.slice(2);
for (let index = 0; index + 1 < args.length; index += 2) {
  const pid = Number.parseInt(args[index], 10);
  const where = args[index + 1];
  const endpoint = where.startsWith("endpoint=")
    ? where.slice("endpoint=".length)
    : where.startsWith("dir=")
      ? createBrokerEndpoint(where.slice("dir=".length))
      : null;
  if (endpoint && Number.isInteger(pid) && pid > 0 && !pidsByEndpoint.has(endpoint)) {
    pidsByEndpoint.set(endpoint, pid);
  }
}

const stopping = [];
await Promise.all(
  [...pidsByEndpoint].map(async ([endpoint, pid]) => {
    const shutdown = await sendBrokerShutdown(endpoint, { timeoutMs: ANSWER_TIMEOUT_MS }).catch(() => ({ answered: false }));
    if (shutdown.answered) {
      stopping.push(pid);
    }
  })
);

const deadline = Date.now() + EXIT_TIMEOUT_MS;
while (stopping.some(isAlive) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 25));
}
process.exit(0);
