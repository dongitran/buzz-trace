#!/usr/bin/env node

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEBUG_TRUTHY = new Set(["1", "true", "yes", "on"]);
const CONTROLS_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const REORDERING_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

function sanitizeSingleLine(text) {
  return String(text)
    .replace(/\r\n?/g, "\n")
    .replace(CONTROLS_RE, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
    .replace(REORDERING_RE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replace(/[\n\t\u2028\u2029]+/g, " ")
    .trim();
}

function isDebugEnabled() {
  for (const key of ["BUZZ_TRACE_SKILL_SYNC_DEBUG", "BUZZ_TRACE_UPDATE_DEBUG"]) {
    const raw = process.env[key];
    if (typeof raw === "string" && DEBUG_TRUTHY.has(raw.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

function debugStderr(message) {
  if (!isDebugEnabled()) {
    return;
  }
  try {
    process.stderr.write(`${sanitizeSingleLine(`[buzz-trace:postinstall] ${message}`)}\n`);
  } catch {
    // Never fail postinstall on stderr write errors.
  }
}

async function main() {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const distEntry = path.resolve(currentDir, "..", "dist", "skill-sync", "postinstall.js");

    if (!fs.existsSync(distEntry)) {
      debugStderr(`dist entry not found (${distEntry}); skipping postinstall skill sync`);
      return;
    }

    // Use pathToFileURL so dynamic import works on Windows drive-letter paths (e.g. C:\...).
    const mod = await import(pathToFileURL(distEntry).href);
    if (typeof mod.runPostinstallSkillSync === "function") {
      await mod.runPostinstallSkillSync();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugStderr(`postinstall skill sync failed safely: ${message}`);
  }
}

await main();
