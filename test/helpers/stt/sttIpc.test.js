const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());
process.env.NODE_ENV = process.env.NODE_ENV || "test";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow } = require("electron");

const {
  handleTranscribe,
  handleGetStatus,
  handleListModels,
} = require("../../../src/helpers/stt/stt-ipc");

const appIndexUrl = pathToFileURL(path.join(app.getAppPath(), "src", "dist", "index.html")).href;
const mockFrame = { parent: null, url: appIndexUrl };
const mockSender = { mainFrame: mockFrame };
const origFromWebContents = BrowserWindow.fromWebContents;
BrowserWindow.fromWebContents = (sender) =>
  sender === mockSender ? { isDestroyed: () => false, webContents: mockSender } : origFromWebContents?.(sender);

const validEvent = {
  sender: mockSender,
  senderFrame: mockFrame,
};

describe("stt-ipc handlers", () => {
  test("rejects missing or foreign sender frames", async () => {
    await assert.rejects(
      () =>
        handleGetStatus({
          sender: mockSender,
          senderFrame: { parent: null, url: "https://evil.example.com" },
        }),
      /IPC request rejected/i
    );
    await assert.rejects(() => handleGetStatus(null), /IPC request rejected/i);
  });

  test("handleListModels returns local Whisper model catalog", async () => {
    const models = await handleListModels(validEvent);
    assert.ok(Array.isArray(models));
    assert.ok(models.some((m) => m.id === "ggml-base-q5_1.bin"));
  });

  test("handleGetStatus reports local whisper.cpp engine without API keys", async () => {
    const status = await handleGetStatus(validEvent, { getSetting: () => "ggml-base-q5_1.bin" });
    assert.equal(status.engine, "whisper.cpp");
    assert.equal(status.preferredModelId, "ggml-base-q5_1.bin");
    assert.equal(typeof status.binaryInstallSupported, "boolean");
    assert.equal("configured" in status, false);
  });

  test("handleTranscribe rejects invalid audio buffers and malformed WAVs", async () => {
    await assert.rejects(() => handleTranscribe(validEvent, "not-a-buffer", {}), /Invalid audio/);
    await assert.rejects(
      () => handleTranscribe(validEvent, Buffer.from("short"), {}),
      /WAV/i
    );
  });
});
