#!/usr/bin/env node
/**
 * scripts/check-build-config.mjs
 *
 * Verifies that all paths and globs declared in electron-builder configuration
 * files (files, extraResources, asarUnpack) resolve to existing files or directories.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.BUILD_CONFIG_CHECK_DIR || path.resolve(__dirname, "..");

const configFiles = [
  "electron-builder.json",
  "electron-builder.unsigned-win.json",
  "electron-builder-release-win.json",
];

let totalChecks = 0;
let errors = [];

function checkEntry(configName, section, entry) {
  totalChecks++;
  if (typeof entry === "string") {
    // Negation patterns are ignore rules, not source files to copy
    if (entry.startsWith("!")) return;

    // Check if entry contains glob metacharacters
    const isGlob = /[*?[\]{}]/.test(entry);
    if (!isGlob) {
      const fullPath = path.resolve(repoRoot, entry);
      if (!fs.existsSync(fullPath)) {
        errors.push(
          `[${configName}] Section '${section}': Exact path '${entry}' does not exist on disk.`
        );
      }
    } else {
      // Glob pattern: must match at least one file or folder
      try {
        const matches = Array.from(fs.globSync(entry, { cwd: repoRoot }));
        if (matches.length === 0) {
          errors.push(
            `[${configName}] Section '${section}': Glob pattern '${entry}' matched 0 files.`
          );
        }
      } catch (err) {
        errors.push(
          `[${configName}] Section '${section}': Invalid glob pattern '${entry}': ${err.message}`
        );
      }
    }
  } else if (typeof entry === "object" && entry !== null) {
    const fromPath = entry.from;
    if (typeof fromPath === "string" && !fromPath.startsWith("!")) {
      const isGlob = /[*?[\]{}]/.test(fromPath);
      if (!isGlob) {
        const fullPath = path.resolve(repoRoot, fromPath);
        if (!fs.existsSync(fullPath)) {
          errors.push(
            `[${configName}] Section '${section}': Resource from path '${fromPath}' does not exist on disk.`
          );
        }
      } else {
        try {
          const matches = Array.from(fs.globSync(fromPath, { cwd: repoRoot }));
          if (matches.length === 0) {
            errors.push(
              `[${configName}] Section '${section}': Resource from glob '${fromPath}' matched 0 files.`
            );
          }
        } catch (err) {
          errors.push(
            `[${configName}] Section '${section}': Invalid resource glob '${fromPath}': ${err.message}`
          );
        }
      }
    }
  }
}

function inspectConfig(filename) {
  const fullPath = path.resolve(repoRoot, filename);
  if (!fs.existsSync(fullPath)) return;

  const content = JSON.parse(fs.readFileSync(fullPath, "utf8"));

  const sections = ["files", "extraResources", "asarUnpack"];
  for (const sec of sections) {
    if (Array.isArray(content[sec])) {
      for (const item of content[sec]) {
        checkEntry(filename, sec, item);
      }
    }
  }

  // Also inspect platform-specific overrides for the current running platform if present
  const currentPlatformKey =
    process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "linux";
  if (content[currentPlatformKey] && typeof content[currentPlatformKey] === "object") {
    for (const sec of sections) {
      if (Array.isArray(content[currentPlatformKey][sec])) {
        for (const item of content[currentPlatformKey][sec]) {
          checkEntry(filename, `${currentPlatformKey}.${sec}`, item);
        }
      }
    }
  }
}

for (const cfg of configFiles) {
  inspectConfig(cfg);
}

if (errors.length > 0) {
  console.error(
    `[check-build-config] FAILED: Found ${errors.length} unresolved build config entries:`
  );
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `[check-build-config] SUCCESS: Verified ${totalChecks} build configuration paths and globs cleanly.`
);
process.exit(0);
