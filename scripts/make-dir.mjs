#!/usr/bin/env node
// `mkdir -p` for npm scripts. npm runs a script in cmd.exe on Windows, whose own `mkdir` takes
// `-p` for a folder name, so the same line has to mean the same thing on every platform.
import fs from "node:fs";
import process from "node:process";

const directories = process.argv.slice(2);
if (directories.length === 0) {
  console.error("Usage: node scripts/make-dir.mjs <directory> [...]");
  process.exit(1);
}
for (const directory of directories) {
  fs.mkdirSync(directory, { recursive: true });
}
