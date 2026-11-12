const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

test("check-build-config: fails when a declared file or extraResource is missing and passes when clean", () => {
  const scriptPath = path.resolve(__dirname, "../../scripts/check-build-config.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "df-build-config-test-"));

  try {
    // 1. Create a dummy package root with an electron-builder.json declaring a non-existent file
    fs.writeFileSync(
      path.join(tmpDir, "electron-builder.json"),
      JSON.stringify({
        files: ["src/utils.js", "existing.js"]
      })
    );
    fs.writeFileSync(path.join(tmpDir, "existing.js"), "// exists");

    const failRun = spawnSync(process.execPath, [scriptPath], {
      cwd: tmpDir,
      env: { ...process.env, BUILD_CONFIG_CHECK_DIR: tmpDir },
      encoding: "utf8"
    });

    assert.notEqual(failRun.status, 0, "check-build-config must fail when a path does not exist");
    assert.match(
      failRun.stderr + failRun.stdout,
      /Exact path 'src\/utils\.js' does not exist on disk/,
      "Output must report missing path"
    );

    // 2. Fix the config to point only to existing files
    fs.writeFileSync(
      path.join(tmpDir, "electron-builder.json"),
      JSON.stringify({
        files: ["existing.js"]
      })
    );

    const passRun = spawnSync(process.execPath, [scriptPath], {
      cwd: tmpDir,
      env: { ...process.env, BUILD_CONFIG_CHECK_DIR: tmpDir },
      encoding: "utf8"
    });

    assert.equal(passRun.status, 0, "check-build-config must pass when all paths exist");
    assert.match(
      passRun.stdout,
      /SUCCESS: Verified 1 build configuration paths and globs cleanly/,
      "Output must report success"
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});
