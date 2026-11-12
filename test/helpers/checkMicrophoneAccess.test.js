const test = require("node:test");
const assert = require("node:assert/strict");
const { installIpcEnvironment } = require("./harness/ipc-environment");
const { SqliteAdapter } = require("./harness/sqlite-adapter");

test("F23: check-microphone-access reports status: unknown and requiresCaptureProbe: true on non-macOS", async () => {
  const fixture = installIpcEnvironment();
  try {
    const DatabaseManager = require("../../src/helpers/database");
    const IPCHandlers = require("../../src/helpers/ipcHandlers");
    const db = new DatabaseManager({ DatabaseClass: SqliteAdapter, userData: fixture.profile });

    let mediaAccessStatus = "unknown";
    Object.assign(fixture.electron.systemPreferences, {
      getMediaAccessStatus: () => mediaAccessStatus,
      askForMediaAccess: async () => true,
    });

    new IPCHandlers({
      databaseManager: db,
      windowManager: {
        handleActivationModeChanged: async (mode) => ({ success: true, mode }),
        getActivationMode: () => "hold",
        hotkeyManager: { getCurrentHotkey: () => "Control+Space" },
        updateHotkey: async () => ({ success: true }),
        setFloatingIconAutoHide: () => {},
        setPanelStartPosition: () => {},
      },
      environmentManager: {
        getCommandModeEnabled: () => false,
        getCommandKey: () => "Control+Alt+Space",
        saveStartMinimized: async () => {},
        savePanelStartPosition: async () => {},
      },
    });

    const checkHandler = fixture.handlers.get("check-microphone-access");
    const requestHandler = fixture.handlers.get("request-microphone-access");
    assert.ok(checkHandler, "check-microphone-access handler must be registered");
    assert.ok(requestHandler, "request-microphone-access handler must be registered");

    // 1. Current platform (win32 in our test environment)
    const originalPlatform = process.platform;
    try {
      // Force non-darwin platform simulation
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const winResult = await checkHandler(fixture.event);
      assert.deepEqual(winResult, {
        granted: false,
        status: "unknown",
        requiresCaptureProbe: true,
      }, "Windows must report unknown status with requiresCaptureProbe: true");

      const winRequestResult = await requestHandler(fixture.event);
      assert.deepEqual(winRequestResult, {
        success: false,
        granted: false,
        requiresCaptureProbe: true,
      }, "Windows request-microphone-access must defer to capture probe");

      // Linux platform simulation
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const linuxResult = await checkHandler(fixture.event);
      assert.deepEqual(linuxResult, {
        granted: false,
        status: "unknown",
        requiresCaptureProbe: true,
      }, "Linux must report unknown status with requiresCaptureProbe: true");

      // Darwin platform simulation
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      mediaAccessStatus = "granted";
      const darwinGranted = await checkHandler(fixture.event);
      assert.deepEqual(darwinGranted, { granted: true });

      mediaAccessStatus = "denied";
      const darwinDenied = await checkHandler(fixture.event);
      assert.deepEqual(darwinDenied, { granted: false });
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }

    db.cleanup();
  } finally {
    fixture.restore();
  }
});
