const test = require("node:test");
const assert = require("node:assert/strict");
const { installIpcEnvironment } = require("./harness/ipc-environment");
const { SqliteAdapter } = require("./harness/sqlite-adapter");

test("F05: broadcast of a settings change reaches the other window using real ipcHandlers and settings schema", async () => {
  const fixture = installIpcEnvironment();
  try {
    const DatabaseManager = require("../../src/helpers/database");
    const IPCHandlers = require("../../src/helpers/ipcHandlers");
    const db = new DatabaseManager({ DatabaseClass: SqliteAdapter, userData: fixture.profile });

    const receivedBroadcasts = [];
    const otherWindow = {
      isDestroyed: () => false,
      webContents: {
        send: (channel, data) => {
          receivedBroadcasts.push({ channel, data });
        },
      },
    };

    fixture.electron.BrowserWindow.getAllWindows = () => [fixture.owner, otherWindow];

    const handlers = new IPCHandlers({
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

    // 1. Valid setting change broadcasts to other window
    const res = await handlers._setSetting("autoPasteEnabled", false);
    assert.equal(res, true, "_setSetting must succeed for valid schema key");

    // Assert otherWindow received the broadcast
    const broadcast = receivedBroadcasts.find(
      (b) => b.channel === "setting-updated" && b.data?.key === "autoPasteEnabled"
    );
    assert.ok(broadcast, "Other window must receive 'setting-updated' broadcast");
    assert.equal(broadcast.data.value, false, "Broadcast value must match updated setting");

    // 2. Persisted in database
    assert.equal(db.getSetting("autoPasteEnabled"), false, "Database must persist updated value");

    // 3. Schema validation rejects invalid setting key
    await assert.rejects(
      async () => {
        await handlers._setSetting("completelyFakeUnsupportedKeyXYZ", true);
      },
      /Unknown setting|Invalid setting|Unsupported setting/i,
      "_setSetting must reject invalid settings key not present in schema"
    );

    db.cleanup();
  } finally {
    fixture.restore();
  }
});
