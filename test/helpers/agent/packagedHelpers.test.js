const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
const { test, describe, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "../../..");
const originalResourcesPath = process.resourcesPath;
const mockResourcesPath = path.join(repoRoot, "dist", "win-unpacked", "resources");

ipcFixture.electron.app.isPackaged = true;
Object.defineProperty(process, "resourcesPath", {
  value: mockResourcesPath,
  configurable: true,
  writable: true,
});

after(() => {
  Object.defineProperty(process, "resourcesPath", {
    value: originalResourcesPath,
    configurable: true,
    writable: true,
  });
  ipcFixture.restore();
});

const {
  resolveUiaHelperScript,
  resolveOcrHelperScript,
} = require("../../../src/helpers/agent/screen-observer");
const {
  resolveBackgroundHelperScript,
} = require("../../../src/helpers/agent/background-executor");

const EXPECTED_PS1_HELPERS = [
  "windows-command-helper.ps1",
  "windows-uia-helper.ps1",
  "windows-ocr-helper.ps1",
  "windows-background-helper.ps1",
];

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relPath), "utf8"));
}

function resolveEffectiveExtraResources(configRelPath) {
  const config = readJson(configRelPath);
  if (!config.extends) {
    return config.extraResources || [];
  }
  const baseRelPath = path.normalize(path.join(path.dirname(configRelPath), config.extends));
  const baseResources = resolveEffectiveExtraResources(baseRelPath);
  return Array.isArray(config.extraResources) ? config.extraResources : baseResources;
}

describe("packaged agent PowerShell helpers", () => {
  test("helper script resolvers point under process.resourcesPath when app.isPackaged is true", () => {
    assert.equal(resolveUiaHelperScript(), path.join(mockResourcesPath, "windows-uia-helper.ps1"));
    assert.equal(resolveOcrHelperScript(), path.join(mockResourcesPath, "windows-ocr-helper.ps1"));
    assert.equal(
      resolveBackgroundHelperScript(),
      path.join(mockResourcesPath, "windows-background-helper.ps1")
    );
  });

  test("electron-builder.unsigned-win.json and electron-builder-release-win.json include all 4 PowerShell helpers", () => {
    for (const configFile of [
      "electron-builder.unsigned-win.json",
      "electron-builder-release-win.json",
    ]) {
      const extraResources = resolveEffectiveExtraResources(configFile);
      for (const helper of EXPECTED_PS1_HELPERS) {
        const expectedFrom = `resources/${helper}`;
        const entry = extraResources.find(
          (item) => item && item.from === expectedFrom && item.to === helper
        );
        assert.ok(entry, `${configFile} must package ${expectedFrom} -> ${helper}`);
        assert.ok(
          fs.existsSync(path.join(repoRoot, expectedFrom)),
          `Helper source file must exist: ${expectedFrom}`
        );
      }
    }
  });
});
