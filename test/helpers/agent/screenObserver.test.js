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
  queryWindowsOcr,
  capturePrimaryScreen,
  resolveOcrHelperScript,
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
      queryOcr: async () => ({
        ocrAvailable: true,
        text: "File Edit Format",
        lines: ["File Edit Format"],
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
    assert.equal(obs.ocrText, "File Edit Format");
    assert.deepEqual(obs.ocrLines, ["File Edit Format"]);
    assert.equal(obs.screenshotBase64, "ZmFrZS1qcGVn");
    assert.equal(obs.screenshotSent, true);
    assert.equal(obs.screenshotSkippedReason, "");
    assert.deepEqual(obs.displayBounds, { x: -1920, y: 0, width: 1920, height: 1080 });
  });

  test("redacts screenshot and OCR when sensitiveContext is true", async () => {
    let captureCalled = false;
    const obs = await observeScreen({
      queryUia: async () => ({
        windowTitle: "1Password",
        processName: "1Password",
        sensitiveContext: true,
        elements: [],
      }),
      queryOcr: async () => ({
        ocrAvailable: true,
        text: "Master Password: hunter2",
        lines: ["Master Password: hunter2"],
      }),
      captureScreen: async () => {
        captureCalled = true;
        return {
          screenshotBase64: "c2VjcmV0LXNjcmVlbg==",
          screenWidth: 1920,
          screenHeight: 1080,
          scaleFactor: 1,
        };
      },
    });

    assert.equal(captureCalled, false);
    assert.equal(obs.sensitiveContext, true);
    assert.equal(obs.screenshotBase64, "");
    assert.equal(obs.screenshotSent, false);
    assert.equal(obs.ocrText, "");
    assert.deepEqual(obs.ocrLines, []);
  });

  test("forces screenshotBase64='', ocrText='', screenshotSent=false, and sensitiveContext=true when uiaUnavailable is true", async () => {
    const obs = await observeScreen({
      queryUia: async () => ({
        windowTitle: "",
        processName: "",
        sensitiveContext: false,
        uiaUnavailable: true,
        elements: [],
      }),
      queryOcr: async () => ({
        ocrAvailable: true,
        text: "Sensitive text",
        lines: ["Sensitive text"],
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
    assert.equal(obs.screenshotSent, false);
    assert.equal(obs.ocrText, "");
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

  test("skips captureScreen when screenshotBudgetRemaining is 0 or includeScreenshot is false", async () => {
    let captureCount = 0;
    const obsBudget = await observeScreen({
      screenshotBudgetRemaining: 0,
      queryUia: async () => ({
        windowTitle: "App",
        processName: "app",
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: [],
      }),
      queryOcr: async () => ({ ocrAvailable: true, text: "Hello", lines: ["Hello"] }),
      captureScreen: async () => {
        captureCount++;
        return { screenshotBase64: "abc", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });

    assert.equal(captureCount, 0);
    assert.equal(obsBudget.screenshotBase64, "");
    assert.equal(obsBudget.screenshotSent, false);
    assert.equal(obsBudget.screenshotSkippedReason, "budget_exhausted");
    assert.equal(obsBudget.ocrText, "Hello");

    const obsDisabled = await observeScreen({
      includeScreenshot: false,
      queryUia: async () => ({
        windowTitle: "App",
        processName: "app",
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: [],
      }),
      queryOcr: async () => ({ ocrAvailable: true, text: "World", lines: ["World"] }),
      captureScreen: async () => {
        captureCount++;
        return { screenshotBase64: "abc", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });

    assert.equal(captureCount, 0);
    assert.equal(obsDisabled.screenshotSent, false);
    assert.equal(obsDisabled.screenshotSkippedReason, "budget_exhausted");
  });

  test("selectiveVision skips captureScreen when UIA or OCR context is rich, unless forceVision is true", async () => {
    let captureCount = 0;
    const fiveElements = Array.from({ length: 5 }, (_, i) => ({
      id: i + 1,
      type: "Button",
      name: `Btn${i}`,
      cx: 10,
      cy: 10,
    }));

    const obsRichUia = await observeScreen({
      selectiveVision: true,
      queryUia: async () => ({
        windowTitle: "Rich UIA",
        processName: "app",
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: fiveElements,
      }),
      queryOcr: async () => ({ ocrAvailable: false, text: "", lines: [] }),
      captureScreen: async () => {
        captureCount++;
        return { screenshotBase64: "img", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });
    assert.equal(captureCount, 0);
    assert.equal(obsRichUia.screenshotSent, false);
    assert.equal(obsRichUia.screenshotSkippedReason, "selective_context_sufficient");

    const longOcr = "This OCR text is definitely at least forty characters long.";
    const obsRichOcr = await observeScreen({
      selectiveVision: true,
      queryUia: async () => ({
        windowTitle: "Rich OCR",
        processName: "app",
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: [],
      }),
      queryOcr: async () => ({ ocrAvailable: true, text: longOcr, lines: [longOcr] }),
      captureScreen: async () => {
        captureCount++;
        return { screenshotBase64: "img", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });
    assert.equal(captureCount, 0);
    assert.equal(obsRichOcr.screenshotSent, false);
    assert.equal(obsRichOcr.screenshotSkippedReason, "selective_context_sufficient");

    const obsForced = await observeScreen({
      selectiveVision: true,
      forceVision: true,
      queryUia: async () => ({
        windowTitle: "Forced",
        processName: "app",
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: fiveElements,
      }),
      queryOcr: async () => ({ ocrAvailable: true, text: longOcr, lines: [longOcr] }),
      captureScreen: async () => {
        captureCount++;
        return { screenshotBase64: "forced-img", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });
    assert.equal(captureCount, 1);
    assert.equal(obsForced.screenshotBase64, "forced-img");
    assert.equal(obsForced.screenshotSent, true);
    assert.equal(obsForced.screenshotSkippedReason, "");
  });

  test("queryWindowsOcr handles non-win32, missing script, valid JSON, and errors safely", async () => {
    assert.ok(resolveOcrHelperScript().endsWith("windows-ocr-helper.ps1"));

    const nonWin = await queryWindowsOcr({ platform: "linux" });
    assert.deepEqual(nonWin, { ocrAvailable: false, text: "", lines: [] });

    const missing = await queryWindowsOcr({ platform: "win32", existsSyncFn: () => false });
    assert.deepEqual(missing, { ocrAvailable: false, text: "", lines: [] });

    const valid = await queryWindowsOcr({
      platform: "win32",
      existsSyncFn: () => true,
      spawnFn: () => {
        const child = makeMockChild();
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            Buffer.from(JSON.stringify({ ocrAvailable: true, text: "Save", lines: ["Save"] }))
          );
          child.emit("close", 0);
        });
        return child;
      },
    });
    assert.deepEqual(valid, { ocrAvailable: true, text: "Save", lines: ["Save"] });

    const badJson = await queryWindowsOcr({
      platform: "win32",
      existsSyncFn: () => true,
      spawnFn: () => {
        const child = makeMockChild();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from("{bad"));
          child.emit("close", 0);
        });
        return child;
      },
    });
    assert.deepEqual(badJson, { ocrAvailable: false, text: "", lines: [] });
  });
});
