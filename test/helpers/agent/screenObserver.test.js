const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { observeScreen } = require("../../../src/helpers/agent/screen-observer");

describe("screen-observer hybrid perception", () => {
  test("merges UIA elements and screenshot when context is safe", async () => {
    const obs = await observeScreen({
      queryUia: async () => ({
        windowTitle: "Untitled - Notepad",
        processName: "notepad",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "File", isPassword: false, cx: 20, cy: 40 }],
      }),
      captureScreen: async () => ({
        screenshotBase64: "ZmFrZS1qcGVn",
        screenWidth: 1920,
        screenHeight: 1080,
        scaleFactor: 1,
      }),
    });

    assert.equal(obs.windowTitle, "Untitled - Notepad");
    assert.equal(obs.sensitiveContext, false);
    assert.equal(obs.elements.length, 1);
    assert.equal(obs.screenshotBase64, "ZmFrZS1qcGVn");
  });

  test("redacts screenshot when sensitiveContext is true", async () => {
    const obs = await observeScreen({
      queryUia: async () => ({
        windowTitle: "1Password",
        processName: "1Password",
        sensitiveContext: true,
        elements: [],
      }),
      captureScreen: async () => ({
        screenshotBase64: "c2VjcmV0LXNjcmVlbg==",
        screenWidth: 1920,
        screenHeight: 1080,
        scaleFactor: 1,
      }),
    });

    assert.equal(obs.sensitiveContext, true);
    assert.equal(obs.screenshotBase64, "");
  });
});
