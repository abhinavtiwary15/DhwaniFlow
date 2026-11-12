const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { installIpcEnvironment } = require("./harness/ipc-environment");
const { SqliteAdapter } = require("./harness/sqlite-adapter");

test("F17: export-dictionary writes expected file contents for json and txt formats", async () => {
  const fixture = installIpcEnvironment();
  try {
    const DatabaseManager = require("../../src/helpers/database");
    const IPCHandlers = require("../../src/helpers/ipcHandlers");
    const db = new DatabaseManager({ DatabaseClass: SqliteAdapter, userData: fixture.profile });

    const sampleWords = ["alpha", "bravo", "charlie"];
    db.setDictionary(sampleWords);
    assert.deepEqual(db.getDictionary(), sampleWords);

    let saveDialogOptions = null;
    let chosenSavePath = null;
    let dialogCanceled = false;

    fixture.electron.dialog.showSaveDialog = async (_browserWindow, options) => {
      saveDialogOptions = options;
      if (dialogCanceled) {
        return { canceled: true, filePath: null };
      }
      return { canceled: false, filePath: chosenSavePath };
    };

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

    const exportHandler = fixture.handlers.get("export-dictionary");
    assert.ok(exportHandler, "export-dictionary IPC handler must be registered");

    // 1. JSON export format
    chosenSavePath = path.join(fixture.profile, "test-dict.json");
    dialogCanceled = false;
    const jsonResult = await exportHandler(fixture.event, "json");
    assert.equal(jsonResult, chosenSavePath);
    assert.equal(saveDialogOptions.defaultPath, "dictionary.json");
    assert.deepEqual(saveDialogOptions.filters, [{ name: "Dictionary", extensions: ["json"] }]);

    const jsonContent = fs.readFileSync(chosenSavePath, "utf8");
    const parsedJson = JSON.parse(jsonContent);
    assert.deepEqual(parsedJson, sampleWords, "JSON export must contain exact dictionary words array");
    assert.equal(jsonContent, JSON.stringify(sampleWords, null, 2), "JSON export must be formatted with 2 spaces indent");

    // 2. TXT export format
    chosenSavePath = path.join(fixture.profile, "test-dict.txt");
    const txtResult = await exportHandler(fixture.event, "txt");
    assert.equal(txtResult, chosenSavePath);
    assert.equal(saveDialogOptions.defaultPath, "dictionary.txt");
    assert.deepEqual(saveDialogOptions.filters, [{ name: "Dictionary", extensions: ["txt"] }]);

    const txtContent = fs.readFileSync(chosenSavePath, "utf8");
    assert.equal(txtContent, "alpha\nbravo\ncharlie", "TXT export must separate words by newlines");

    // 3. Rejects invalid format
    await assert.rejects(
      async () => {
        await exportHandler(fixture.event, "csv");
      },
      /Invalid export format/i,
      "export-dictionary must reject invalid export formats"
    );

    // 4. Returns null when dialog canceled
    dialogCanceled = true;
    chosenSavePath = path.join(fixture.profile, "should-not-exist.json");
    const cancelResult = await exportHandler(fixture.event, "json");
    assert.equal(cancelResult, null, "Must return null when user cancels save dialog");
    assert.equal(fs.existsSync(chosenSavePath), false, "File must not be written when canceled");

    db.cleanup();
  } finally {
    fixture.restore();
  }
});
