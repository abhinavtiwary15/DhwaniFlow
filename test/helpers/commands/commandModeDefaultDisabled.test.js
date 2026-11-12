const test = require("node:test");
const assert = require("node:assert/strict");
const { installIpcEnvironment } = require("../harness/ipc-environment");
const { SqliteAdapter } = require("../harness/sqlite-adapter");

test("Item 6: Command mode is strictly disabled by default across environment, IPC, hotkeys, and execution", async () => {
  const fixture = installIpcEnvironment();
  const origResourcesPath = process.resourcesPath;
  process.resourcesPath = fixture.profile;
  try {
    const DatabaseManager = require("../../../src/helpers/database");
    const IPCHandlers = require("../../../src/helpers/ipcHandlers");
    const EnvironmentManager = require("../../../src/helpers/environment");

    // Real EnvironmentManager on clean temp directory (no pre-existing .env or settings)
    const env = new EnvironmentManager(fixture.profile);

    // 1. Environment layer: command mode disabled by default
    assert.equal(
      env.getCommandModeEnabled(),
      false,
      "EnvironmentManager.getCommandModeEnabled() must default to false"
    );

    const db = new DatabaseManager({ DatabaseClass: SqliteAdapter, userData: fixture.profile });

    const registeredHotkeySlots = [];
    const fakeHotkeyManager = {
      getCurrentHotkey: () => "Control+Space",
      registerSlot: async (slot, hotkey, cb, options) => {
        registeredHotkeySlots.push({ slot, hotkey, cb, options });
        return { success: true };
      },
      unregisterSlot: async (slot) => {
        const idx = registeredHotkeySlots.findIndex((s) => s.slot === slot);
        if (idx !== -1) registeredHotkeySlots.splice(idx, 1);
        return { success: true };
      },
    };

    const cancelHotkeys = [];
    const fakeWindowManager = {
      handleActivationModeChanged: async (mode) => ({ success: true, mode }),
      getActivationMode: () => "hold",
      hotkeyManager: fakeHotkeyManager,
      updateHotkey: async () => ({ success: true }),
      setFloatingIconAutoHide: () => {},
      setPanelStartPosition: () => {},
      registerCancelHotkey: async (k) => {
        cancelHotkeys.push(k);
        return { success: true };
      },
      unregisterCancelHotkey: () => {},
    };

    const commandHandlerExecuted = [];
    const fakeCommandHandler = {
      handleTranscript: async (t) => {
        commandHandlerExecuted.push(t);
        return { success: true, commandId: "new_tab" };
      },
      cancelPending: () => false,
      getHistory: () => [],
      clearHistory: () => true,
    };

    new IPCHandlers({
      databaseManager: db,
      windowManager: fakeWindowManager,
      environmentManager: env,
      commandHandler: fakeCommandHandler,
    });

    // 2. Startup hotkey registration simulation (contract from main.js lines 537-553)
    const commandModeEnabled = env.getCommandModeEnabled?.() ?? false;
    const savedCommandKey = env.getCommandKey?.() || "";
    if (commandModeEnabled && savedCommandKey) {
      await fakeHotkeyManager.registerSlot("command", savedCommandKey, () => {});
    }

    assert.equal(
      registeredHotkeySlots.some((s) => s.slot === "command"),
      false,
      "Command hotkey slot must NOT be registered at startup when command mode is disabled"
    );

    // 3. IPC get-command-mode-enabled handler returns false
    const getCommandModeEnabledHandler = fixture.handlers.get("get-command-mode-enabled");
    assert.ok(getCommandModeEnabledHandler, "get-command-mode-enabled handler must exist");
    const isEnabled = await getCommandModeEnabledHandler(fixture.event);
    assert.equal(isEnabled, false, "get-command-mode-enabled must return false by default");

    // 4. execute-voice-command strictly rejects when disabled
    const executeHandler = fixture.handlers.get("execute-voice-command");
    assert.ok(executeHandler, "execute-voice-command handler must exist");

    await assert.rejects(
      async () => {
        await executeHandler(fixture.event, "naya tab kholo");
      },
      (err) => {
        assert.match(err.message, /Command mode is disabled/i);
        return true;
      },
      "execute-voice-command must reject with 'Command mode is disabled'"
    );

    // Ensure the command handler was never invoked and cancel hotkey was never registered
    assert.equal(
      commandHandlerExecuted.length,
      0,
      "commandHandler.handleTranscript must not be called when command mode is disabled"
    );
    assert.equal(
      cancelHotkeys.length,
      0,
      "Escape cancel hotkey must not be registered when command mode is disabled"
    );

    db.cleanup();
  } finally {
    process.resourcesPath = origResourcesPath;
    fixture.restore();
  }
});
