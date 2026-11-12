const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

test("check-ipc-surface: fails on calls to missing electronAPI methods and passes when clean", () => {
  const scriptPath = path.resolve(__dirname, "../../scripts/check-ipc-surface.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "df-ipc-check-fixture-"));

  try {
    // 1. Create minimal preload.js
    fs.writeFileSync(
      path.join(tmpDir, "preload.js"),
      `
const { contextBridge } = require("electron");
contextBridge.exposeInMainWorld("electronAPI", {
  validMethod: () => {}
});
`
    );

    // 2. Create minimal main files and helper stubs
    fs.mkdirSync(path.join(tmpDir, "src", "helpers"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "main.js"), "// main.js");
    fs.writeFileSync(path.join(tmpDir, "src", "helpers", "ipcHandlers.js"), "// ipcHandlers.js");
    fs.writeFileSync(path.join(tmpDir, "src", "helpers", "windowManager.js"), "class WindowManager {} module.exports = { WindowManager };");
    fs.writeFileSync(path.join(tmpDir, "src", "helpers", "environment.js"), "class EnvironmentManager {} module.exports = { EnvironmentManager };");
    fs.writeFileSync(path.join(tmpDir, "src", "helpers", "database.js"), "class DatabaseManager {} module.exports = { DatabaseManager };");
    fs.writeFileSync(path.join(tmpDir, "src", "helpers", "clipboard.js"), "class ClipboardManager {} module.exports = { ClipboardManager };");

    // 3. Create renderer file with dead call: saveTranscriptionAudio
    const appPath = path.join(tmpDir, "src", "App.jsx");
    fs.writeFileSync(
      appPath,
      `
export default function App() {
  const handleClick = () => {
    window?.electronAPI?.saveTranscriptionAudio?.("audio-id");
  };
  return <button onClick={handleClick}>Save</button>;
}
`
    );

    // Run checker: must fail
    const failRun = spawnSync(process.execPath, [scriptPath], {
      cwd: tmpDir,
      env: { ...process.env, CHECK_IPC_ROOT: tmpDir },
      encoding: "utf8"
    });

    assert.notEqual(failRun.status, 0, "check-ipc-surface must exit with non-zero on dead electronAPI call");
    assert.match(
      failRun.stderr + failRun.stdout,
      /renderer calls missing electronAPI\.saveTranscriptionAudio/,
      "Output must report missing electronAPI.saveTranscriptionAudio"
    );

    // 4. Fix renderer file to call only exposed validMethod
    fs.writeFileSync(
      appPath,
      `
export default function App() {
  const handleClick = () => {
    window?.electronAPI?.validMethod?.();
  };
  return <button onClick={handleClick}>Save</button>;
}
`
    );

    // Run checker: must pass
    const passRun = spawnSync(process.execPath, [scriptPath], {
      cwd: tmpDir,
      env: { ...process.env, CHECK_IPC_ROOT: tmpDir },
      encoding: "utf8"
    });

    assert.equal(passRun.status, 0, "check-ipc-surface must exit with 0 when all calls are exposed");
    assert.match(
      passRun.stdout,
      /SUCCESS: IPC surface verified cleanly/,
      "Output must report successful verification"
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});
