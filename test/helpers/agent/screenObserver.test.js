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
const { SkydiveAgentLoop } = require("../../../src/helpers/agent/agent-loop");

const VALID_BOUNDS = { x: 100, y: 100, width: 800, height: 600 };
const VALID_DISPLAY_BOUNDS = { x: 0, y: 0, width: 1920, height: 1080 };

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
        hwnd: 101,
        windowBounds: VALID_BOUNDS,
        displayBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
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

  test("capturePrimaryScreen refuses a source from a different display", async () => {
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
    assert.equal(res.screenshotBase64, "");
    assert.deepEqual(res.displayBounds, { x: 0, y: 0, width: 1920, height: 1080 });
  });

  test("captures an exact HWND and never substitutes a different window or display", async () => {
    const windowBounds = { x: 10, y: 20, width: 200, height: 150 };
    const makeImage = (text) => ({ toJPEG: () => Buffer.from(text) });
    ipcFixture.electron.desktopCapturer.getSources = async ({ types }) => {
      assert.deepEqual(types, ["window"]);
      return [
        { id: "window:999:0", thumbnail: makeImage("other") },
        { id: "window:42:0", thumbnail: makeImage("approved") },
      ];
    };
    const captured = await capturePrimaryScreen({ hwnd: "0x2A", windowBounds });
    assert.equal(Buffer.from(captured.screenshotBase64, "base64").toString(), "approved");
    const missing = await capturePrimaryScreen({ hwnd: "0x30", windowBounds });
    assert.equal(missing.screenshotBase64, "");
  });

  test("skips captureScreen when screenshotBudgetRemaining is 0 or includeScreenshot is false", async () => {
    let captureCount = 0;
    const obsBudget = await observeScreen({
      screenshotBudgetRemaining: 0,
      queryUia: async () => ({
        windowTitle: "App",
        processName: "app",
        hwnd: 101,
        windowBounds: VALID_BOUNDS,
        displayBounds: VALID_DISPLAY_BOUNDS,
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
        hwnd: 101,
        windowBounds: VALID_BOUNDS,
        displayBounds: VALID_DISPLAY_BOUNDS,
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
        hwnd: 101,
        windowBounds: VALID_BOUNDS,
        displayBounds: VALID_DISPLAY_BOUNDS,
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
        hwnd: 101,
        windowBounds: VALID_BOUNDS,
        displayBounds: VALID_DISPLAY_BOUNDS,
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
        hwnd: 101,
        windowBounds: VALID_BOUNDS,
        displayBounds: VALID_DISPLAY_BOUNDS,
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

  test("runs queryUia first and NEVER calls queryOcr or captureScreen when sensitiveContext or uiaUnavailable is true", async () => {
    let ocrCalled = false;
    let captureCalled = false;

    const sensitiveObs = await observeScreen({
      queryUia: async () => ({
        windowTitle: "Bitwarden Vault",
        processName: "Bitwarden",
        hwnd: 12345,
        sensitiveContext: true,
        uiaUnavailable: false,
        elements: [{ id: 1, type: "Edit", name: "Master Password", isPassword: true, cx: 10, cy: 10 }],
      }),
      queryOcr: async () => {
        ocrCalled = true;
        return { ocrAvailable: true, text: "SECRET", lines: ["SECRET"] };
      },
      captureScreen: async () => {
        captureCalled = true;
        return { screenshotBase64: "c2VjcmV0", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });

    assert.equal(ocrCalled, false);
    assert.equal(captureCalled, false);
    assert.equal(sensitiveObs.windowTitle, "");
    assert.equal(sensitiveObs.processName, "");
    assert.deepEqual(sensitiveObs.elements, []);
    assert.equal(sensitiveObs.ocrText, "");
    assert.deepEqual(sensitiveObs.ocrLines, []);
    assert.equal(sensitiveObs.screenshotBase64, "");
    assert.equal(sensitiveObs.sensitiveContext, true);
    assert.equal(sensitiveObs.privacyRedacted, true);
    assert.equal(sensitiveObs.screenshotSent, false);

    const unavailableObs = await observeScreen({
      queryUia: async () => ({
        windowTitle: "Should Be Redacted",
        processName: "secretproc",
        sensitiveContext: false,
        uiaUnavailable: true,
        elements: [{ id: 1, type: "Button", name: "Secret", cx: 10, cy: 10 }],
      }),
      queryOcr: async () => {
        ocrCalled = true;
        return { ocrAvailable: true, text: "SECRET", lines: ["SECRET"] };
      },
      captureScreen: async () => {
        captureCalled = true;
        return { screenshotBase64: "c2VjcmV0", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });

    assert.equal(ocrCalled, false);
    assert.equal(captureCalled, false);
    assert.equal(unavailableObs.windowTitle, "");
    assert.equal(unavailableObs.processName, "");
    assert.deepEqual(unavailableObs.elements, []);
    assert.equal(unavailableObs.ocrText, "");
    assert.deepEqual(unavailableObs.ocrLines, []);
    assert.equal(unavailableObs.screenshotBase64, "");
    assert.equal(unavailableObs.sensitiveContext, true);
    assert.equal(unavailableObs.uiaUnavailable, true);
    assert.equal(unavailableObs.privacyRedacted, true);
    assert.equal(unavailableObs.screenshotSent, false);
  });

  test("binds target displayBounds/hwnd to queryOcr and captureScreen, and redacts if post-capture identity changes", async () => {
    const callOrder = [];
    let receivedOcrTarget = null;
    let receivedCaptureTarget = null;
    const boundDisplay = { x: -1920, y: 0, width: 1920, height: 1080 };

    const obs = await observeScreen({
      targetHwnd: 4242,
      queryUia: async () => {
        callOrder.push("uia");
        return {
          windowTitle: "Target App",
          processName: "targetapp",
          hwnd: 4242,
          windowBounds: { x: -1800, y: 100, width: 800, height: 600 },
          displayBounds: boundDisplay,
          sensitiveContext: false,
          uiaUnavailable: false,
          elements: [{ id: 1, type: "Button", name: "OK", cx: 10, cy: 10 }],
        };
      },
      recheckUia: async () => {
        callOrder.push("recheck");
        return {
          windowTitle: "Target App",
          processName: "targetapp",
          hwnd: 4242,
          windowBounds: { x: -1800, y: 100, width: 800, height: 600 },
          displayBounds: boundDisplay,
          sensitiveContext: false,
          uiaUnavailable: false,
        };
      },
      queryOcr: async (target) => {
        callOrder.push("ocr");
        receivedOcrTarget = target;
        return { ocrAvailable: true, text: "OK", lines: ["OK"] };
      },
      captureScreen: async (target) => {
        callOrder.push("capture");
        receivedCaptureTarget = target;
        return {
          screenshotBase64: "b2s=",
          screenWidth: 1920,
          screenHeight: 1080,
          scaleFactor: 1,
          displayBounds: boundDisplay,
        };
      },
    });

    assert.deepEqual(callOrder, ["uia", "ocr", "capture", "recheck"]);
    assert.equal(receivedOcrTarget.hwnd, 4242);
    assert.equal(receivedOcrTarget.processName, "targetapp");
    assert.equal(receivedOcrTarget.windowTitle, "Target App");
    assert.deepEqual(receivedOcrTarget.displayBounds, boundDisplay);
    assert.equal(receivedCaptureTarget.hwnd, 4242);
    assert.equal(obs.privacyRedacted, false);
    assert.equal(obs.hwnd, 4242);

    const changedObs = await observeScreen({
      targetHwnd: 4242,
      queryUia: async () => ({
        windowTitle: "Target App",
        processName: "targetapp",
        hwnd: 4242,
        windowBounds: VALID_BOUNDS,
        displayBounds: VALID_DISPLAY_BOUNDS,
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: [{ id: 1, type: "Button", name: "OK", cx: 10, cy: 10 }],
      }),
      recheckUia: async () => ({
        windowTitle: "Different Window",
        processName: "other",
        hwnd: 9999,
        sensitiveContext: false,
        uiaUnavailable: false,
      }),
      queryOcr: async () => ({ ocrAvailable: true, text: "Sensitive", lines: ["Sensitive"] }),
      captureScreen: async () => ({
        screenshotBase64: "bGVha2Vk",
        screenWidth: 1920,
        screenHeight: 1080,
        scaleFactor: 1,
      }),
    });

    assert.equal(changedObs.privacyRedacted, true);
    assert.equal(changedObs.sensitiveContext, true);
    assert.equal(changedObs.screenshotSent, false);
    assert.equal(changedObs.screenshotBase64, "");
    assert.equal(changedObs.ocrText, "");
    assert.equal(changedObs.windowTitle, "");
    assert.equal(changedObs.processName, "");
    assert.deepEqual(changedObs.elements, []);
    assert.equal(changedObs.screenshotSkippedReason, "target_changed");
  });

  test("queryWindowsOcr passes crop/display bounds arguments when provided", async () => {
    let capturedArgs = null;
    await queryWindowsOcr({
      platform: "win32",
      displayBounds: { x: 100, y: 200, width: 800, height: 600 },
      existsSyncFn: () => true,
      spawnFn: (_cmd, args) => {
        capturedArgs = args;
        const child = makeMockChild();
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from(JSON.stringify({ ocrAvailable: true, text: "Hi", lines: ["Hi"] })));
          child.emit("close", 0);
        });
        return child;
      },
    });
    assert.ok(capturedArgs.includes("-X"));
    assert.ok(capturedArgs.includes("100"));
    assert.ok(capturedArgs.includes("-Y"));
    assert.ok(capturedArgs.includes("200"));
    assert.ok(capturedArgs.includes("-Width"));
    assert.ok(capturedArgs.includes("800"));
    assert.ok(capturedArgs.includes("-Height"));
    assert.ok(capturedArgs.includes("600"));
  });

  test("fails closed on missing/empty metadata (hwnd, processName, windowTitle, windowBounds, displayBounds) with 0 OCR/capture calls", async () => {
    const incompleteCases = [
      { windowTitle: "", processName: "app", hwnd: 1, windowBounds: VALID_BOUNDS, displayBounds: VALID_DISPLAY_BOUNDS },
      { windowTitle: "App", processName: "", hwnd: 1, windowBounds: VALID_BOUNDS, displayBounds: VALID_DISPLAY_BOUNDS },
      { windowTitle: "App", processName: "app", hwnd: null, windowBounds: VALID_BOUNDS, displayBounds: VALID_DISPLAY_BOUNDS },
      { windowTitle: "App", processName: "app", hwnd: 1, windowBounds: null, displayBounds: VALID_DISPLAY_BOUNDS },
      { windowTitle: "App", processName: "app", hwnd: 1, windowBounds: VALID_BOUNDS, displayBounds: null },
    ];

    for (const badUia of incompleteCases) {
      let ocrCalls = 0;
      let captureCalls = 0;
      const obs = await observeScreen({
        queryUia: async () => ({ ...badUia, sensitiveContext: false, uiaUnavailable: false, elements: [] }),
        queryOcr: async () => {
          ocrCalls += 1;
          return { ocrAvailable: true, text: "leak", lines: ["leak"] };
        },
        captureScreen: async () => {
          captureCalls += 1;
          return { screenshotBase64: "leak", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
        },
      });
      assert.equal(obs.uiaUnavailable, true);
      assert.equal(obs.sensitiveContext, true);
      assert.equal(obs.privacyRedacted, true);
      assert.equal(ocrCalls, 0);
      assert.equal(captureCalls, 0);
    }

    const emptyWin32 = await queryWindowsUiaTree({
      platform: "win32",
      existsSyncFn: () => true,
      spawnFn: () => {
        const child = makeMockChild();
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            Buffer.from(JSON.stringify({ hwnd: "", processName: "", windowTitle: "", elements: [] }))
          );
          child.emit("close", 0);
        });
        return child;
      },
    });
    assert.equal(emptyWin32.uiaUnavailable, true);
    assert.equal(emptyWin32.sensitiveContext, true);
  });

  test("rechecks target identity after OCR-only reads and redacts on window switch", async () => {
    let uiaCalls = 0;
    let captureCalls = 0;
    const obs = await observeScreen({
      includeScreenshot: false,
      queryUia: async () => {
        uiaCalls += 1;
        if (uiaCalls === 1) {
          return {
            windowTitle: "Editor",
            processName: "editor",
            hwnd: 500,
            windowBounds: VALID_BOUNDS,
            displayBounds: VALID_DISPLAY_BOUNDS,
            sensitiveContext: false,
            uiaUnavailable: false,
            elements: [{ id: 1, type: "Button", name: "Save", cx: 10, cy: 10 }],
          };
        }
        return {
          windowTitle: "1Password",
          processName: "1Password",
          hwnd: 999,
          windowBounds: VALID_BOUNDS,
          displayBounds: VALID_DISPLAY_BOUNDS,
          sensitiveContext: true,
          uiaUnavailable: false,
        };
      },
      queryOcr: async () => ({ ocrAvailable: true, text: "Secret OCR", lines: ["Secret OCR"] }),
      captureScreen: async () => {
        captureCalls += 1;
        return { screenshotBase64: "leak", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });

    assert.equal(uiaCalls, 2);
    assert.equal(captureCalls, 0);
    assert.equal(obs.privacyRedacted, true);
    assert.equal(obs.sensitiveContext, true);
    assert.equal(obs.ocrText, "");
    assert.deepEqual(obs.ocrLines, []);
    assert.deepEqual(obs.elements, []);
    assert.equal(obs.screenshotBase64, "");
  });

  test("capturePrimaryScreen crops thumbnail to windowBounds relative to displayBounds", async () => {
    const primaryDisplay = {
      id: 101,
      size: { width: 1920, height: 1080 },
      bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1,
    };
    let croppedRect = null;
    ipcFixture.electron.screen.getDisplayMatching = () => primaryDisplay;
    ipcFixture.electron.desktopCapturer.getSources = async () => [
      {
        display_id: "101",
        thumbnail: {
          getSize: () => ({ width: 1280, height: 720 }),
          crop: (rect) => {
            croppedRect = rect;
            return { toJPEG: () => Buffer.from("cropped-window") };
          },
          toJPEG: () => Buffer.from("full-screen"),
        },
      },
    ];

    const res = await capturePrimaryScreen({
      displayBounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      windowBounds: { x: -1440, y: 270, width: 960, height: 540 },
    });

    assert.deepEqual(croppedRect, { x: 320, y: 180, width: 640, height: 360 });
    assert.equal(res.screenshotBase64, Buffer.from("cropped-window").toString("base64"));
  });

  test("background occluded or zero-size window sets backgroundOccluded=true, redacts, and pauses SkydiveAgentLoop", async () => {
    let ocrCalls = 0;
    let captureCalls = 0;
    const obsOccluded = await observeScreen({
      executionMode: "background",
      queryUia: async () => ({
        windowTitle: "Minimized App",
        processName: "notepad",
        hwnd: 777,
        occluded: true,
        windowBounds: { x: 0, y: 0, width: 0, height: 0 },
        displayBounds: VALID_DISPLAY_BOUNDS,
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: [{ id: 1, type: "Button", name: "Hidden", cx: 0, cy: 0 }],
      }),
      queryOcr: async () => {
        ocrCalls += 1;
        return { ocrAvailable: true, text: "Hidden", lines: ["Hidden"] };
      },
      captureScreen: async () => {
        captureCalls += 1;
        return { screenshotBase64: "leak", screenWidth: 1920, screenHeight: 1080, scaleFactor: 1 };
      },
    });

    assert.equal(ocrCalls, 0);
    assert.equal(captureCalls, 0);
    assert.equal(obsOccluded.backgroundOccluded, true);
    assert.equal(obsOccluded.uiaUnavailable, true);
    assert.equal(obsOccluded.privacyRedacted, true);
    assert.equal(obsOccluded.screenshotBase64, "");
    assert.equal(obsOccluded.ocrText, "");

    const loop = new SkydiveAgentLoop();
    const updates = [];
    const loopRes = await loop.run({
      goal: "click save",
      executionMode: "background",
      targetWindow: { hwnd: 777, processName: "notepad", windowTitle: "Minimized App" },
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => obsOccluded,
      onUpdate: (u) => updates.push(u),
    });

    assert.equal(loopRes.status, "paused");
    assert.equal(loopRes.reason, "background_occluded");
    assert.ok(updates.some((u) => u.status === "paused" && u.reason === "background_occluded"));
  });
});
