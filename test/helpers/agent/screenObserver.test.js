const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { EventEmitter } = require("node:events");
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

ipcFixture.electron.screen = {
  getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  getDisplayNearestPoint: () => ({
    id: 1,
    size: { width: 1920, height: 1080 },
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
  }),
  getPrimaryDisplay: () => ({
    id: 1,
    size: { width: 1920, height: 1080 },
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    scaleFactor: 1,
  }),
};

ipcFixture.electron.desktopCapturer = {
  getSources: async () => [],
};

const {
  observeScreen,
  queryWindowsUiaTree,
  capturePrimaryScreen,
} = require("../../../src/helpers/agent/screen-observer");

function makeMockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

describe("screen-observer hybrid perception", () => {
  test("merges UIA elements, screenshot, and displayBounds when context is safe", async () => {
    const obs = await observeScreen({
      queryUia: async () => ({
        windowTitle: "Untitled - Notepad",
        processName: "notepad",
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: [{ id: 1, type: "Button", name: "File", isPassword: false, cx: 20, cy: 40 }],
      }),
      captureScreen: async () => ({
        screenshotBase64: "ZmFrZS1qcGVn",
        screenWidth: 1920,
        screenHeight: 1080,
        scaleFactor: 1,
        displayBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      }),
    });

    assert.equal(obs.windowTitle, "Untitled - Notepad");
    assert.equal(obs.sensitiveContext, false);
    assert.equal(obs.uiaUnavailable, false);
    assert.equal(obs.elements.length, 1);
    assert.equal(obs.screenshotBase64, "ZmFrZS1qcGVn");
    assert.deepEqual(obs.displayBounds, { x: -1920, y: 0, width: 1920, height: 1080 });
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

  test("forces screenshotBase64='' and sensitiveContext=true when uiaUnavailable is true", async () => {
    const obs = await observeScreen({
      queryUia: async () => ({
        windowTitle: "",
        processName: "",
        sensitiveContext: false,
        uiaUnavailable: true,
        elements: [],
      }),
      captureScreen: async () => ({
        screenshotBase64: "c2VjcmV0LXNjcmVlbg==",
        screenWidth: 1920,
        screenHeight: 1080,
        scaleFactor: 1,
      }),
    });

    assert.equal(obs.uiaUnavailable, true);
    assert.equal(obs.sensitiveContext, true);
    assert.equal(obs.screenshotBase64, "");
  });

  test("queryWindowsUiaTree fails closed on missing script, spawn error, non-zero exit, invalid JSON, and timeout", async () => {
    const missing = await queryWindowsUiaTree({
      platform: "win32",
      existsSyncFn: () => false,
    });
    assert.equal(missing.uiaUnavailable, true);
    assert.equal(missing.sensitiveContext, true);

    const spawnErr = await queryWindowsUiaTree({
      platform: "win32",
      existsSyncFn: () => true,
      spawnFn: () => {
        const child = makeMockChild();
        queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
        return child;
      },
    });
    assert.equal(spawnErr.uiaUnavailable, true);
    assert.equal(spawnErr.sensitiveContext, true);

    const nonZero = await queryWindowsUiaTree({
      platform: "win32",
      existsSyncFn: () => true,
      spawnFn: () => {
        const child = makeMockChild();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from('{"windowTitle":"x"}'));
          child.emit("close", 1);
        });
        return child;
      },
    });
    assert.equal(nonZero.uiaUnavailable, true);
    assert.equal(nonZero.sensitiveContext, true);

    const badJson = await queryWindowsUiaTree({
      platform: "win32",
      existsSyncFn: () => true,
      spawnFn: () => {
        const child = makeMockChild();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("{invalid json"));
          child.emit("close", 0);
        });
        return child;
      },
    });
    assert.equal(badJson.uiaUnavailable, true);
    assert.equal(badJson.sensitiveContext, true);

    let timedOutChild;
    const timedOut = await queryWindowsUiaTree({
      platform: "win32",
      timeoutMs: 15,
      existsSyncFn: () => true,
      spawnFn: () => {
        timedOutChild = makeMockChild();
        return timedOutChild;
      },
    });
    assert.equal(timedOut.uiaUnavailable, true);
    assert.equal(timedOut.sensitiveContext, true);
    assert.equal(timedOutChild.killed, true);
  });

  test("capturePrimaryScreen resolves cursor display, matches display_id, and returns displayBounds", async () => {
    const secondaryDisplay = {
      id: 202,
      size: { width: 2560, height: 1440 },
      bounds: { x: -2560, y: 0, width: 2560, height: 1440 },
      scaleFactor: 1.5,
    };
    const primaryDisplay = {
      id: 101,
      size: { width: 1920, height: 1080 },
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
    };

    ipcFixture.electron.screen.getCursorScreenPoint = () => ({ x: -1000, y: 500 });
    ipcFixture.electron.screen.getDisplayNearestPoint = (pt) => {
      assert.deepEqual(pt, { x: -1000, y: 500 });
      return secondaryDisplay;
    };
    ipcFixture.electron.screen.getPrimaryDisplay = () => primaryDisplay;
    ipcFixture.electron.desktopCapturer.getSources = async () => [
      { display_id: "101", thumbnail: { toJPEG: () => Buffer.from("primary") } },
      { display_id: "202", thumbnail: { toJPEG: () => Buffer.from("secondary") } },
    ];

    const res = await capturePrimaryScreen();
    assert.equal(res.screenshotBase64, Buffer.from("secondary").toString("base64"));
    assert.equal(res.screenWidth, 2560);
    assert.equal(res.screenHeight, 1440);
    assert.equal(res.scaleFactor, 1.5);
    assert.deepEqual(res.displayBounds, { x: -2560, y: 0, width: 2560, height: 1440 });
  });

  test("capturePrimaryScreen falls back to primary display and sources[0]", async () => {
    const primaryDisplay = {
      id: 101,
      size: { width: 1920, height: 1080 },
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
    };

    ipcFixture.electron.screen.getCursorScreenPoint = () => {
      throw new Error("no cursor");
    };
    ipcFixture.electron.screen.getPrimaryDisplay = () => primaryDisplay;
    ipcFixture.electron.desktopCapturer.getSources = async () => [
      { display_id: "999", thumbnail: { toJPEG: () => Buffer.from("fallback") } },
    ];

    const res = await capturePrimaryScreen();
    assert.equal(res.screenshotBase64, Buffer.from("fallback").toString("base64"));
    assert.deepEqual(res.displayBounds, { x: 0, y: 0, width: 1920, height: 1080 });
  });
});
