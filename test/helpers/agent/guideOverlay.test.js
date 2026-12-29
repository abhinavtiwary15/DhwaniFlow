const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { EventEmitter } = require("node:events");
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const createdWindows = [];

class MockBrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.bounds = {
      x: options.x ?? 0,
      y: options.y ?? 0,
      width: options.width ?? 800,
      height: options.height ?? 600,
    };
    this.destroyed = false;
    this.visible = false;
    this.alwaysOnTopArgs = null;
    this.ignoreMouseEventsCalls = [];
    this.loadedUrls = [];
    this.loadedFiles = [];
    this.sentMessages = [];

    const webContents = new EventEmitter();
    webContents.isLoading = () => !this._loaded;
    webContents.send = (channel, payload) => {
      this.sentMessages.push({ channel, payload });
    };
    this.webContents = webContents;
    this._loaded = false;

    createdWindows.push(this);
  }

  isDestroyed() {
    return this.destroyed;
  }

  isVisible() {
    return this.visible;
  }

  setBounds(bounds) {
    this.bounds = { ...bounds };
  }

  setAlwaysOnTop(flag, level) {
    this.alwaysOnTopArgs = { flag, level };
  }

  setIgnoreMouseEvents(ignore, options) {
    this.ignoreMouseEventsCalls.push({ ignore, options });
  }

  showInactive() {
    this.visible = true;
  }

  hide() {
    this.visible = false;
  }

  close() {
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }

  async loadURL(url) {
    this.loadedUrls.push(url);
  }

  async loadFile(filePath, options) {
    this.loadedFiles.push({ filePath, options });
  }
}

MockBrowserWindow.fromWebContents = ipcFixture.electron.BrowserWindow.fromWebContents;
MockBrowserWindow.getAllWindows = ipcFixture.electron.BrowserWindow.getAllWindows;

ipcFixture.electron.BrowserWindow = MockBrowserWindow;
ipcFixture.electron.screen = {
  getPrimaryDisplay: () => ({
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1,
  }),
};

const DevServerManager = require("../../../src/helpers/devServerManager");
const WindowManager = require("../../../src/helpers/windowManager");
const { registerAgentIpc } = require("../../../src/helpers/agent/agent-ipc");

describe("DevServerManager guide route", () => {
  test("returns ?guide=true in development and query { guide: 'true' } in production", () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "development";
      assert.equal(DevServerManager.getAppUrl("guide"), `${DevServerManager.DEV_SERVER_URL}?guide=true`);
      assert.equal(DevServerManager.getAppFilePath("guide"), null);

      process.env.NODE_ENV = "production";
      assert.equal(DevServerManager.getAppUrl("guide"), null);
      const fileInfo = DevServerManager.getAppFilePath("guide");
      assert.deepEqual(fileInfo.query, { guide: "true" });
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});

describe("WindowManager guide overlay", () => {
  let origWaitForDevServer;

  beforeEach(() => {
    createdWindows.length = 0;
    origWaitForDevServer = DevServerManager.waitForDevServer;
    DevServerManager.waitForDevServer = async () => true;
  });

  test("showGuideOverlay creates transparent click-through window and sends annotation on ready and reuse", async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      const wm = new WindowManager();
      const annotation1 = {
        x: 100,
        y: 200,
        width: 80,
        height: 40,
        label: "Click Save",
        displayBounds: { x: 0, y: 0, width: 2560, height: 1440 },
      };

      wm.showGuideOverlay(annotation1);
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(createdWindows.length, 1);
      const win = createdWindows[0];

      assert.equal(win.options.frame, false);
      assert.equal(win.options.transparent, true);
      assert.equal(win.options.alwaysOnTop, true);
      assert.equal(win.options.focusable, false);
      assert.equal(win.options.skipTaskbar, true);
      assert.equal(win.options.hasShadow, false);
      assert.equal(win.options.resizable, false);
      assert.deepEqual(win.alwaysOnTopArgs, { flag: true, level: "screen-saver" });
      assert.deepEqual(win.ignoreMouseEventsCalls[0], {
        ignore: true,
        options: { forward: true },
      });
      assert.equal(win.loadedUrls[0], `${DevServerManager.DEV_SERVER_URL}?guide=true`);
      assert.equal(win.sentMessages.length, 0);

      // Simulate renderer finishing load
      win._loaded = true;
      win.webContents.emit("did-finish-load");

      assert.equal(win.visible, true);
      assert.equal(win.sentMessages.length, 1);
      assert.equal(win.sentMessages[0].channel, "guide-annotation-update");
      assert.deepEqual(win.sentMessages[0].payload, { visible: true, ...annotation1 });

      // Subsequent call reuses existing window and sends immediately
      const annotation2 = { x: 300, y: 400, width: 50, height: 30, label: "Click OK" };
      wm.showGuideOverlay(annotation2);
      assert.equal(createdWindows.length, 1);
      assert.equal(win.sentMessages.length, 2);
      assert.deepEqual(win.sentMessages[1].payload, { visible: true, ...annotation2 });

      // hideGuideOverlay sends { visible: false } and hides window
      wm.hideGuideOverlay();
      assert.equal(win.visible, false);
      assert.equal(win.sentMessages.length, 3);
      assert.deepEqual(win.sentMessages[2], {
        channel: "guide-annotation-update",
        payload: { visible: false },
      });

      // cleanup closes the window
      wm.cleanup();
      assert.equal(win.destroyed, true);
      assert.equal(wm.guideOverlayWindow, null);
    } finally {
      process.env.NODE_ENV = prevEnv;
      DevServerManager.waitForDevServer = origWaitForDevServer;
    }
  });
});

describe("agent:hide-guide IPC handler", () => {
  test("validates sender and calls windowManager.hideGuideOverlay", async () => {
    let hiddenCount = 0;
    const mockWm = {
      hideGuideOverlay: () => {
        hiddenCount += 1;
      },
    };

    registerAgentIpc({
      ipcMain: ipcFixture.ipcMain,
      windowManager: mockWm,
    });

    const handler = ipcFixture.handlers.get("agent:hide-guide");
    assert.equal(typeof handler, "function");

    const untrustedEvent = { sender: null, senderFrame: { url: "https://evil.example.com" } };
    await assert.rejects(() => handler(untrustedEvent));
    assert.equal(hiddenCount, 0);

    const res = await handler(ipcFixture.event);
    assert.deepEqual(res, { ok: true });
    assert.equal(hiddenCount, 1);
  });
});
