const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { registerAgentIpc } = require("../../../src/helpers/agent/agent-ipc");

function makeTrustedEvent() {
  return {
    sender: ipcFixture.electron.BrowserWindow.getAllWindows()[0].webContents,
    senderFrame: ipcFixture.electron.BrowserWindow.getAllWindows()[0].webContents.mainFrame,
  };
}

describe("cloud consent and secret storage IPC", () => {
  test("agent:set-cloud-key and agent:get-cloud-key-status validate sender and never return raw key", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    const prevSafeStorage = ipcFixture.electron.safeStorage;
    delete ipcFixture.electron.safeStorage;

    try {
      const handlers = new Map();
      registerAgentIpc({
        ipcMain: { handle: (ch, cb) => handlers.set(ch, cb) },
        databaseManager: { getSetting: () => "" },
      });

      const setKey = handlers.get("agent:set-cloud-key");
      const getStatus = handlers.get("agent:get-cloud-key-status");
      assert.ok(setKey);
      assert.ok(getStatus);

      // Untrusted sender rejected
      await assert.rejects(
        () => setKey({ sender: null, senderFrame: null }, "sk-secret-123"),
        /IPC request rejected/
      );
      await assert.rejects(
        () => getStatus({ sender: null, senderFrame: null }),
        /IPC request rejected/
      );

      const trusted = makeTrustedEvent();

      // Initially not configured
      const initial = await getStatus(trusted);
      assert.deepEqual(initial, { configured: false });

      // Non-string or control chars rejected
      await assert.rejects(() => setKey(trusted, 12345), /Invalid cloud API key/);
      await assert.rejects(() => setKey(trusted, "sk-bad\nkey"), /Invalid cloud API key/);

      // Store key
      const secret = "sk-test-super-secret-value-999";
      const setRes = await setKey(trusted, secret);
      assert.deepEqual(setRes, { ok: true, configured: true });
      assert.equal(JSON.stringify(setRes).includes(secret), false);

      // Status returns boolean only, never raw key
      const statusRes = await getStatus(trusted);
      assert.deepEqual(statusRes, { configured: true });
      assert.equal(JSON.stringify(statusRes).includes(secret), false);

      // Clear key
      const clearRes = await setKey(trusted, "");
      assert.deepEqual(clearRes, { ok: true, configured: false });
      assert.deepEqual(await getStatus(trusted), { configured: false });
    } finally {
      if (prevSafeStorage !== undefined) ipcFixture.electron.safeStorage = prevSafeStorage;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });

  test("stores encrypted cloud-key.enc under userData when safeStorage is available and clears it on empty string", async () => {
    const prevSafeStorage = ipcFixture.electron.safeStorage;
    ipcFixture.electron.safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (plaintext) => Buffer.from(`enc:${plaintext}`, "utf8"),
      decryptString: (buf) => {
        const str = buf.toString("utf8");
        if (!str.startsWith("enc:")) throw new Error("Invalid ciphertext");
        return str.slice(4);
      },
    };

    try {
      const handlers = new Map();
      registerAgentIpc({
        ipcMain: { handle: (ch, cb) => handlers.set(ch, cb) },
        databaseManager: { getSetting: () => "" },
      });

      const setKey = handlers.get("agent:set-cloud-key");
      const getStatus = handlers.get("agent:get-cloud-key-status");
      const trusted = makeTrustedEvent();

      const secret = "sk-safe-storage-secret";
      const res = await setKey(trusted, secret);
      assert.deepEqual(res, { ok: true, configured: true });

      const keyFile = path.join(ipcFixture.profile, "cloud-key.enc");
      assert.equal(fs.existsSync(keyFile), true);
      assert.equal(fs.readFileSync(keyFile, "utf8").includes(secret), false);
      assert.deepEqual(await getStatus(trusted), { configured: true });

      // Clear key removes cloud-key.enc
      await setKey(trusted, "   ");
      assert.equal(fs.existsSync(keyFile), false);
      assert.deepEqual(await getStatus(trusted), { configured: false });
    } finally {
      if (prevSafeStorage === undefined) delete ipcFixture.electron.safeStorage;
      else ipcFixture.electron.safeStorage = prevSafeStorage;
    }
  });

  test("agent:run disables cloud fallback when cloudConsentMode is disabled or cloudProvider is none", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    const prevSafeStorage = ipcFixture.electron.safeStorage;
    delete ipcFixture.electron.safeStorage;

    try {
      const settingsMap = {
        agentMode: "tutor",
        vlmEndpoint: "http://127.0.0.1:11434",
        vlmModel: "",
        cloudProvider: "none",
        cloudConsentMode: "ask_per_task",
        cloudEndpoint: "https://api.openai.com/v1",
        cloudModel: "gpt-4o-mini",
        useCloudFallback: true,
      };
      const handlers = new Map();
      const taskManager = registerAgentIpc({
        ipcMain: { handle: (ch, cb) => handlers.set(ch, cb) },
        databaseManager: { getSetting: (k) => settingsMap[k] },
      });

      const recordedStarts = [];
      taskManager.startTask = async (opts) => {
        recordedStarts.push(opts);
        opts.onUpdate?.({
          status: "cloud_consent_required",
          step: 1,
          endpoint: opts.cloudEndpoint || "https://api.openai.com/v1",
          hasScreenshot: true,
        });
        return { status: "done" };
      };

      const setKey = handlers.get("agent:set-cloud-key");
      const runAgent = handlers.get("agent:run");
      const trusted = makeTrustedEvent();
      await setKey(trusted, "sk-runtime-secret");

      // 1. cloudProvider === "none" disables cloud fallback
      await runAgent(trusted, "open notepad");
      assert.equal(recordedStarts[0].cloudEndpoint, "");
      assert.equal(recordedStarts[0].cloudApiKey, "");
      assert.equal(recordedStarts[0].cloudModel, "");
      assert.equal(recordedStarts[0].useCloudFallback, false);

      // 2. cloudConsentMode === "disabled" disables cloud fallback
      settingsMap.cloudProvider = "openai";
      settingsMap.cloudConsentMode = "disabled";
      await runAgent(trusted, "open notepad");
      assert.equal(recordedStarts[1].cloudEndpoint, "");
      assert.equal(recordedStarts[1].cloudApiKey, "");
      assert.equal(recordedStarts[1].useCloudFallback, false);

      // 3. Enabled + ask_per_task passes decrypted key and enriches consent payload
      const sentUpdates = [];
      ipcFixture.rendererEvents.removeAllListeners("agent-step-update");
      const handlers2 = new Map();
      const tm2 = registerAgentIpc({
        ipcMain: { handle: (ch, cb) => handlers2.set(ch, cb) },
        databaseManager: { getSetting: (k) => settingsMap[k] },
        windowManager: {
          sendToControlPanel: (ch, payload) => sentUpdates.push({ ch, payload }),
        },
      });
      tm2.startTask = taskManager.startTask;
      settingsMap.cloudConsentMode = "ask_per_task";
      await handlers2.get("agent:set-cloud-key")(trusted, "sk-runtime-secret");
      await handlers2.get("agent:run")(trusted, "open notepad");
      assert.equal(recordedStarts[2].cloudEndpoint, "https://api.openai.com/v1");
      assert.equal(recordedStarts[2].cloudApiKey, "sk-runtime-secret");
      assert.equal(recordedStarts[2].cloudModel, "gpt-4o-mini");
      assert.equal(recordedStarts[2].useCloudFallback, true);

      assert.equal(sentUpdates.length, 1);
      assert.equal(sentUpdates[0].ch, "agent-step-update");
      assert.equal(sentUpdates[0].payload.provider, "openai");
      assert.deepEqual(sentUpdates[0].payload.dataScope, {
        screenshot: true,
        ocr: true,
        uia: true,
        windowTitle: true,
      });
    } finally {
      if (prevSafeStorage !== undefined) ipcFixture.electron.safeStorage = prevSafeStorage;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
