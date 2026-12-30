const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const fs = require("node:fs");
const path = require("node:path");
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
    this.sentMessages = [];

    const webContents = new EventEmitter();
    webContents.isLoading = () => !this._loaded;
    webContents.send = (channel, payload) => {
      this.sentMessages.push({ channel, payload });
    };
    webContents.session = { clearStorageData: async () => {} };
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

  destroy() {
    this.destroyed = true;
    this.visible = false;
  }

  close() {
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }

  async loadURL() {}
  async loadFile() {}
}

MockBrowserWindow.fromWebContents = ipcFixture.electron.BrowserWindow.fromWebContents;
MockBrowserWindow.getAllWindows = ipcFixture.electron.BrowserWindow.getAllWindows;

const PRIMARY_DISPLAY = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  size: { width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  scaleFactor: 1.0,
};

const SECONDARY_DISPLAY = {
  id: 2,
  bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
  size: { width: 2560, height: 1440 },
  workArea: { x: 1920, y: 0, width: 2560, height: 1400 },
  scaleFactor: 1.5,
};

ipcFixture.electron.BrowserWindow = MockBrowserWindow;
ipcFixture.electron.screen = {
  getPrimaryDisplay: () => PRIMARY_DISPLAY,
  getAllDisplays: () => [PRIMARY_DISPLAY, SECONDARY_DISPLAY],
  getCursorScreenPoint: () => ({ x: 500, y: 500 }),
  getDisplayNearestPoint: (pt) => (pt.x >= 1920 ? SECONDARY_DISPLAY : PRIMARY_DISPLAY),
  getDisplayMatching: (rect) =>
    rect && rect.x >= 1920 ? SECONDARY_DISPLAY : PRIMARY_DISPLAY,
};
ipcFixture.electron.desktopCapturer = {
  getSources: async () => [
    {
      display_id: "1",
      thumbnail: { toJPEG: () => Buffer.from("primary-jpeg") },
    },
    {
      display_id: "2",
      thumbnail: { toJPEG: () => Buffer.from("secondary-jpeg") },
    },
  ],
};

const IPCHandlers = require("../../../src/helpers/ipcHandlers");
const DevServerManager = require("../../../src/helpers/devServerManager");
const WindowManager = require("../../../src/helpers/windowManager");
const { observeScreen } = require("../../../src/helpers/agent/screen-observer");
const { AgentTaskManager } = require("../../../src/helpers/agent/task-manager");
const { createCloudKeyStore } = require("../../../src/helpers/agent/agent-ipc");
const {
  saveTaskSession,
  listTaskSessions,
  resolveTaskStorePath,
} = require("../../../src/helpers/agent/task-store");

describe("clear-app-data agent task cancellation and session reset", () => {
  beforeEach(() => {
    ipcFixture.handlers.clear();
  });

  test("cancels active agent tasks before clearing agent-tasks.json so listTaskSessions returns []", async () => {
    const tasksFile = path.join(ipcFixture.profile, "agent-tasks.json");
    process.env.DHWANIFLOW_AGENT_TASKS_FILE = tasksFile;

    try {
      saveTaskSession({
        runId: "run-reset-1",
        goal: "Existing session before reset",
        status: "done",
        updatedAt: Date.now(),
      });
      assert.equal(listTaskSessions().length, 1);

      const eventsOrder = [];
      let cancelCalled = false;

      const mockWindowManager = {
        hotkeyManager: { unregisterAll: () => {} },
        setActivationModeCache: async () => {},
        setFloatingIconAutoHide: () => {},
        setPanelStartPosition: () => {},
        createMainWindow: async () => {},
        initializeHotkey: async () => {},
        createControlPanelWindow: async () => {},
      };
      const mockDatabaseManager = {
        getSetting: (_key, fallback) => fallback,
        resetLocalData: () => {
          eventsOrder.push({
            event: "resetLocalData",
            sessionsAtMoment: listTaskSessions().length,
          });
        },
      };
      const mockEnvironmentManager = {
        clearAllPersistedData: async () => {},
        getActivationMode: () => "tap",
      };

      ipcFixture.electron.dialog.showMessageBox = async () => ({ response: 0 });
      ipcFixture.electron.BrowserWindow.getAllWindows = () => [];

      const handlers = new IPCHandlers({
        windowManager: mockWindowManager,
        databaseManager: mockDatabaseManager,
        environmentManager: mockEnvironmentManager,
        clipboardManager: {},
      });

      const originalCancelTask = handlers.agentTaskManager.cancelTask.bind(
        handlers.agentTaskManager
      );
      handlers.agentTaskManager.cancelTask = (runId) => {
        cancelCalled = true;
        eventsOrder.push({
          event: "cancelTask",
          sessionsAtMoment: listTaskSessions().length,
        });
        return originalCancelTask(runId);
      };

      const clearHandler = ipcFixture.handlers.get("clear-app-data");
      assert.equal(typeof clearHandler, "function");

      const res = await clearHandler(ipcFixture.event);
      assert.deepEqual(res, { success: true });
      assert.equal(cancelCalled, true);

      // cancelTask must have run while sessions were still present, before clearTaskSessions()
      assert.equal(eventsOrder[0].event, "cancelTask");
      assert.equal(eventsOrder[0].sessionsAtMoment, 1);
      assert.equal(eventsOrder[1].event, "resetLocalData");
      assert.equal(eventsOrder[1].sessionsAtMoment, 0);

      assert.deepEqual(listTaskSessions(), []);
      const stored = JSON.parse(fs.readFileSync(resolveTaskStorePath(), "utf8"));
      assert.deepEqual(stored.sessions, []);
    } finally {
      delete process.env.DHWANIFLOW_AGENT_TASKS_FILE;
    }
  });

  test("end-to-end clear-app-data drains active VLM plan(), rejects new runs, deletes cloud-key.enc, and clears persisted tasks", async () => {
    const tasksFile = path.join(ipcFixture.profile, "agent-tasks-e2e.json");
    process.env.DHWANIFLOW_AGENT_TASKS_FILE = tasksFile;
    const origSafeStorage = ipcFixture.electron.safeStorage;
    const userDataDir = ipcFixture.electron.app.getPath("userData");
    const cloudKeyPath = path.join(userDataDir, "cloud-key.enc");

    ipcFixture.electron.safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (str) => Buffer.from(`enc:${str}`, "utf8"),
      decryptString: (buf) => {
        const raw = buf.toString("utf8");
        return raw.startsWith("enc:") ? raw.slice(4) : raw;
      },
    };

    try {
      if (fs.existsSync(cloudKeyPath)) {
        fs.unlinkSync(cloudKeyPath);
      }

      saveTaskSession({
        runId: "run-persisted-before-reset",
        goal: "Persisted session before reset",
        status: "done",
        updatedAt: Date.now(),
      });
      assert.equal(listTaskSessions().length, 1);

      const mockWindowManager = {
        hotkeyManager: { unregisterAll: () => {} },
        setActivationModeCache: async () => {},
        setFloatingIconAutoHide: () => {},
        setPanelStartPosition: () => {},
        createMainWindow: async () => {},
        initializeHotkey: async () => {},
        createControlPanelWindow: async () => {},
      };
      const mockDatabaseManager = {
        getSetting: (_key, fallback) => fallback,
        resetLocalData: () => {},
      };
      const mockEnvironmentManager = {
        clearAllPersistedData: async () => {},
        getActivationMode: () => "tap",
      };

      ipcFixture.electron.dialog.showMessageBox = async () => ({ response: 0 });
      ipcFixture.electron.BrowserWindow.getAllWindows = () => [];

      const handlers = new IPCHandlers({
        windowManager: mockWindowManager,
        databaseManager: mockDatabaseManager,
        environmentManager: mockEnvironmentManager,
        clipboardManager: {},
      });

      let resolvePlanStarted;
      const planStarted = new Promise((resolve) => {
        resolvePlanStarted = resolve;
      });
      let planResolvedAfterAbort = false;

      handlers.agentTaskManager.deps.observe = async () => ({
        windowTitle: "Test App",
        processName: "test.exe",
        hwnd: "123",
        windowBounds: { x: 0, y: 0, width: 800, height: 600 },
        displayBounds: PRIMARY_DISPLAY.bounds,
        elements: [{ id: 1, name: "Button" }],
        screenshotBase64: "",
      });

      handlers.agentTaskManager.deps.plan = async ({ signal }) => {
        resolvePlanStarted();
        return await new Promise((resolve) => {
          const finishLate = () => {
            setTimeout(() => {
              planResolvedAfterAbort = true;
              resolve({ action: "done", message: "Late done after abort" });
            }, 15);
          };
          if (signal?.aborted) {
            finishLate();
            return;
          }
          signal?.addEventListener("abort", finishLate, { once: true });
        });
      };

      const setCloudKeyHandler = ipcFixture.handlers.get("agent:set-cloud-key");
      const getCloudKeyStatusHandler = ipcFixture.handlers.get("agent:get-cloud-key-status");
      const agentRunHandler = ipcFixture.handlers.get("agent:run");
      const clearHandler = ipcFixture.handlers.get("clear-app-data");

      const setKeyRes = await setCloudKeyHandler(ipcFixture.event, "sk-synthetic-reset-key");
      assert.deepEqual(setKeyRes, { ok: true, configured: true });
      assert.equal(fs.existsSync(cloudKeyPath), true);
      assert.deepEqual(await getCloudKeyStatusHandler(ipcFixture.event), { configured: true });

      const activeRunPromise = agentRunHandler(ipcFixture.event, "Blocked VLM task");
      await planStarted;

      const clearPromise = clearHandler(ipcFixture.event);
      await new Promise((r) => setTimeout(r, 5));

      const rejectedDuringReset = await agentRunHandler(ipcFixture.event, "New task during reset");
      assert.equal(rejectedDuringReset.status, "resetting");

      const clearRes = await clearPromise;
      assert.deepEqual(clearRes, { success: true });
      assert.equal(planResolvedAfterAbort, true);

      const activeRunRes = await activeRunPromise;
      assert.equal(activeRunRes.status, "cancelled");

      assert.equal(fs.existsSync(cloudKeyPath), false);
      assert.deepEqual(await getCloudKeyStatusHandler(ipcFixture.event), { configured: false });
      assert.deepEqual(listTaskSessions(), []);

      // Simulate app restart by re-instantiating createCloudKeyStore and reading task store
      const restartedKeyStore = createCloudKeyStore({});
      assert.equal(restartedKeyStore.isConfigured(), false);
      assert.equal(restartedKeyStore.getKey(), "");
      assert.deepEqual(listTaskSessions(), []);
    } finally {
      ipcFixture.electron.safeStorage = origSafeStorage;
      if (fs.existsSync(cloudKeyPath)) {
        fs.unlinkSync(cloudKeyPath);
      }
      delete process.env.DHWANIFLOW_AGENT_TASKS_FILE;
    }
  });
});

describe("mixed-DPI multi-monitor observeScreen, GuideOverlay bounds, and stale approval rejection", () => {
  let origWaitForDevServer;

  beforeEach(() => {
    createdWindows.length = 0;
    origWaitForDevServer = DevServerManager.waitForDevServer;
    DevServerManager.waitForDevServer = async () => true;
  });

  test("observeScreen preserves scaleFactor 1.5 vs 1.0 and GuideOverlay maps relative displayBounds with click-through", async () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      const obsPrimary = await observeScreen({
        queryUia: async () => ({
          windowTitle: "Primary App",
          processName: "notepad.exe",
          hwnd: "101",
          windowBounds: { x: 100, y: 100, width: 800, height: 600 },
          displayBounds: PRIMARY_DISPLAY.bounds,
          elements: [{ id: 1, name: "Edit" }],
        }),
        queryOcr: async () => ({ ocrAvailable: true, text: "Primary", lines: ["Primary"] }),
      });

      assert.equal(obsPrimary.scaleFactor, 1.0);
      assert.deepEqual(obsPrimary.displayBounds, PRIMARY_DISPLAY.bounds);

      const obsSecondary = await observeScreen({
        queryUia: async () => ({
          windowTitle: "Secondary App",
          processName: "code.exe",
          hwnd: "202",
          windowBounds: { x: 2000, y: 80, width: 1000, height: 700 },
          displayBounds: SECONDARY_DISPLAY.bounds,
          elements: [{ id: 1, name: "Save" }],
        }),
        queryOcr: async () => ({ ocrAvailable: true, text: "Secondary", lines: ["Secondary"] }),
      });

      assert.equal(obsSecondary.scaleFactor, 1.5);
      assert.deepEqual(obsSecondary.displayBounds, SECONDARY_DISPLAY.bounds);

      const targetBounds = { x: 2120, y: 140, width: 120, height: 40 };
      const wm = new WindowManager();
      wm.showGuideOverlay({
        targetBounds,
        displayBounds: obsSecondary.displayBounds,
        step: 1,
        label: "Click Save",
      });
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(createdWindows.length, 1);
      const win = createdWindows[0];
      assert.deepEqual(win.bounds, SECONDARY_DISPLAY.bounds);
      assert.deepEqual(win.ignoreMouseEventsCalls[0], {
        ignore: true,
        options: { forward: true },
      });

      win._loaded = true;
      win.webContents.emit("did-finish-load");
      assert.equal(win.sentMessages.length, 1);
      const payload = win.sentMessages[0].payload;
      assert.deepEqual(payload.displayBounds, SECONDARY_DISPLAY.bounds);
      assert.equal(payload.targetBounds.x - payload.displayBounds.x, 200);
      assert.equal(payload.targetBounds.y - payload.displayBounds.y, 140);

      wm.cleanup();
    } finally {
      process.env.NODE_ENV = prevEnv;
      DevServerManager.waitForDevServer = origWaitForDevServer;
    }
  });

  test("AgentTaskManager rejects stale runId, stale step, and duplicate confirmation tokens", async () => {
    class MockLoop {
      constructor() {
        this.pendingConfirmation = null;
      }
      async run({ runId }) {
        return await new Promise((resolve) => {
          this.pendingConfirmation = {
            runId,
            step: 2,
            resolve: (approved) => resolve({ status: approved ? "done" : "cancelled", runId }),
          };
        });
      }
      confirmStep(approved, token) {
        if (!this.pendingConfirmation) return false;
        if (token?.runId !== undefined && token.runId !== this.pendingConfirmation.runId) {
          return false;
        }
        if (token?.step !== undefined && token.step !== this.pendingConfirmation.step) {
          return false;
        }
        const pending = this.pendingConfirmation;
        this.pendingConfirmation = null;
        pending.resolve(approved);
        return true;
      }
      cancel() {
        if (this.pendingConfirmation) {
          const pending = this.pendingConfirmation;
          this.pendingConfirmation = null;
          pending.resolve(false);
          return true;
        }
        return false;
      }
    }

    const manager = new AgentTaskManager({ LoopClass: MockLoop });
    const runPromise = manager.startTask({ runId: "run-active-1", goal: "Confirm step 2" });
    await new Promise((r) => setTimeout(r, 10));

    // Stale runId and stale step must be rejected
    assert.equal(manager.confirmStep(true, { runId: "run-stale-0", step: 2 }), false);
    assert.equal(manager.confirmStep(true, { runId: "run-active-1", step: 1 }), false);

    // Exact matching token succeeds
    assert.equal(manager.confirmStep(true, { runId: "run-active-1", step: 2 }), true);

    // Replaying the same token after approval is consumed must be rejected
    assert.equal(manager.confirmStep(true, { runId: "run-active-1", step: 2 }), false);

    const result = await runPromise;
    assert.equal(result.status, "done");
  });
});
