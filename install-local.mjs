#!/usr/bin/env node
// Build (if needed) and copy the plugin into a vault's plugin folder.
//   node install-local.mjs "/path/to/your/test/vault"
// Copies main.js + manifest.json into <vault>/.obsidian/plugins/twins-kb-sync/.
// Use a SCRATCH vault for first tests — a pull writes files into it.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const vault = process.argv[2];
if (!vault) {
  console.error('usage: node install-local.mjs "/path/to/your/test/vault"');
  process.exit(2);
}
if (!existsSync(join(vault, ".obsidian"))) {
  console.error(`✗ ${vault} doesn't look like an Obsidian vault (no .obsidian/).`);
  console.error("  Open the folder once in Obsidian (it creates .obsidian/), then re-run.");
  process.exit(1);
}

if (!existsSync(join(here, "main.js"))) {
  console.log("building plugin (npm run build)…");
  execFileSync("npm", ["run", "build"], { cwd: here, stdio: "inherit" });
}

const dest = join(vault, ".obsidian", "plugins", "twins-kb-sync");
mkdirSync(dest, { recursive: true });
for (const f of ["main.js", "manifest.json"]) copyFileSync(join(here, f), join(dest, f));

console.log(`✓ installed into ${dest}`);
console.log("\nNext in Obsidian:");
console.log("  1. Settings → Community plugins → turn OFF Restricted mode (if on)");
console.log("  2. Reload (Cmd-R) or toggle the plugin off/on so it picks up the new build");
console.log("  3. Enable “Twins KB Sync”, open its settings, sign in, set the twin slug, Pull");
