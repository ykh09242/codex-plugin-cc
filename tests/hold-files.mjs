// Loaded with --import into a plugin script that a test runs. It refuses the renames onto the
// files named in CODEX_TEST_HELD_FILES, each as often as that says, the way Windows refuses to
// replace a file that another program has open for a moment: { "<file name>": <refusals> }.
import fs from "node:fs";
import path from "node:path";

const held = JSON.parse(process.env.CODEX_TEST_HELD_FILES ?? "{}");
const refused = {};
const rename = fs.renameSync;

fs.renameSync = (from, to) => {
  const name = path.basename(String(to));
  if (Object.hasOwn(held, name)) {
    refused[name] = (refused[name] ?? 0) + 1;
    if (refused[name] <= held[name]) {
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
    }
  }
  return rename(from, to);
};
