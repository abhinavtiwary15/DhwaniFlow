const { EventEmitter } = require("node:events");
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const {
  executeBackgroundAction,
  runBackgroundHelper,
} = require("../../../src/helpers/agent/background-executor");

function makeMockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

const safeObservation = {
  windowTitle: "Untitled - Notepad",
  processName: "notepad",
  sensitiveContext: false,
  uiaUnavailable: false,
  elements: [{ id: 1, type: "Button", name: "Save", cx: 120, cy: 80 }],
};

describe("background-executor", () => {
  test("routes click action with elementId, targetName, coordinates, and window metadata", async () => {
    let receivedPayload = null;
    const res = await executeBackgroundAction(
      { action: "click", elementId: 1, targetName: "Save", x: 120, y: 80, button: "left" },
      safeObservation,
      {
        runHelper: async (payload) => {
          receivedPayload = payload;
          return { success: true, method: "uia:InvokePattern", error: "" };
        },
      }
    );

    assert.equal(res.success, true);
    assert.equal(res.background, true);
    assert.equal(res.method, "uia:InvokePattern");
    assert.equal(res.error, "");
    assert.deepEqual(receivedPayload, {
      action: "click",
      processName: "notepad",
      windowTitle: "Untitled - Notepad",
      hwnd: "",
      elementId: 1,
      targetName: "Save",
      x: 120,
      y: 80,
      button: "left",
    });
  });

  test("routes type action through background helper without touching clipboard", async () => {
    let clipboardTouched = false;
    let receivedPayload = null;
    const res = await executeBackgroundAction(
      { action: "type", text: "hello world", pressEnter: true },
      safeObservation,
      {
        clipboardManager: {
          pasteText: async () => {
            clipboardTouched = true;
            return { pasted: true };
          },
        },
        runHelper: async (payload) => {
          receivedPayload = payload;
          return { success: true, method: "uia:ValuePattern", error: "" };
        },
      }
    );

    assert.equal(clipboardTouched, false);
    assert.equal(res.success, true);
    assert.equal(res.background, true);
    assert.equal(res.method, "uia:ValuePattern");
    assert.equal(receivedPayload.action, "type");
    assert.equal(receivedPayload.text, "hello world");
    assert.equal(receivedPayload.pressEnter, true);
    assert.equal(receivedPayload.processName, "notepad");
  });

  test("routes scroll action with direction and amount", async () => {
    let receivedPayload = null;
    const res = await executeBackgroundAction(
      { action: "scroll", direction: "up", amount: 5 },
      safeObservation,
      {
        runHelper: async (payload) => {
          receivedPayload = payload;
          return { success: true, method: "uia:ScrollPattern", error: "" };
        },
      }
    );

    assert.equal(res.success, true);
    assert.equal(res.background, true);
    assert.equal(res.method, "uia:ScrollPattern");
    assert.equal(receivedPayload.action, "scroll");
    assert.equal(receivedPayload.direction, "up");
    assert.equal(receivedPayload.amount, 5);
  });

  test("routes launch_app via executeAction with open_app", async () => {
    let capturedCmd = null;
    const res = await executeBackgroundAction(
      { action: "launch_app", appName: "notepad" },
      safeObservation,
      {
        executeAction: async (cmd) => {
          capturedCmd = cmd;
          return { success: true };
        },
      }
    );

    assert.equal(res.success, true);
    assert.equal(res.background, true);
    assert.equal(res.method, "launch_app");
    assert.deepEqual(capturedCmd, { commandId: "open_app", params: { appKey: "notepad" } });
  });

  test("blocks immediately when sensitiveContext or uiaUnavailable is true", async () => {
    let helperCalled = false;
    const runHelper = async () => {
      helperCalled = true;
      return { success: true, method: "uia:InvokePattern", error: "" };
    };

    const sensitiveRes = await executeBackgroundAction(
      { action: "click", x: 10, y: 10 },
      { ...safeObservation, sensitiveContext: true },
      { runHelper }
    );
    assert.equal(sensitiveRes.success, false);
    assert.equal(sensitiveRes.background, true);
    assert.equal(sensitiveRes.method, "blocked");
    assert.match(sensitiveRes.error, /sensitive/i);

    const uiaRes = await executeBackgroundAction(
      { action: "type", text: "abc" },
      { ...safeObservation, uiaUnavailable: true },
      { runHelper }
    );
    assert.equal(uiaRes.success, false);
    assert.equal(uiaRes.background, true);
    assert.equal(uiaRes.method, "blocked");
    assert.match(uiaRes.error, /UIA unavailable/i);
    assert.equal(helperCalled, false);
  });

  test("cancels immediately when AbortSignal is already aborted or aborted mid-flight", async () => {
    const preAborted = new AbortController();
    preAborted.abort();

    let helperCalled = false;
    const preRes = await executeBackgroundAction(
      { action: "click", x: 10, y: 10 },
      safeObservation,
      {
        runHelper: async () => {
          helperCalled = true;
          return { success: true };
        },
      },
      preAborted.signal
    );
    assert.equal(preRes.success, false);
    assert.equal(preRes.background, true);
    assert.equal(preRes.method, "cancelled");
    assert.equal(helperCalled, false);

    const midFlight = new AbortController();
    const child = makeMockChild();
    const pending = runBackgroundHelper(
      { action: "click", x: 10, y: 10, processName: "notepad" },
      {
        platform: "win32",
        scriptPath: "C:\\fake\\windows-background-helper.ps1",
        existsSyncFn: () => true,
        spawnFn: () => child,
      },
      midFlight.signal
    );

    midFlight.abort();
    const midRes = await pending;
    assert.equal(child.killed, true);
    assert.equal(midRes.success, false);
    assert.equal(midRes.background, true);
    assert.equal(midRes.method, "cancelled");
  });

  test("returns error when helper script is missing or OS is unsupported", async () => {
    const missingRes = await runBackgroundHelper(
      { action: "click", x: 10, y: 10 },
      {
        platform: "win32",
        scriptPath: "C:\\missing\\windows-background-helper.ps1",
        existsSyncFn: () => false,
      }
    );
    assert.equal(missingRes.success, false);
    assert.equal(missingRes.background, true);
    assert.equal(missingRes.method, "none");
    assert.match(missingRes.error, /not found/i);

    const macRes = await runBackgroundHelper(
      { action: "click", x: 10, y: 10 },
      { platform: "darwin" }
    );
    assert.equal(macRes.success, false);
    assert.equal(macRes.background, true);
    assert.match(macRes.error, /unavailable/i);
  });

  test("parses JSON output from PowerShell helper process", async () => {
    const child = makeMockChild();
    const pending = runBackgroundHelper(
      { action: "type", text: "hi", processName: "notepad" },
      {
        platform: "win32",
        scriptPath: "C:\\fake\\windows-background-helper.ps1",
        existsSyncFn: () => true,
        spawnFn: () => {
          queueMicrotask(() => {
            child.stdout.emit(
              "data",
              Buffer.from('{"success":true,"method":"win32:PostMessage:WM_CHAR","hwnd":"0x1234","error":""}\n')
            );
            child.emit("close", 0);
          });
          return child;
        },
      }
    );

    const res = await pending;
    assert.equal(res.success, true);
    assert.equal(res.background, true);
    assert.equal(res.method, "win32:PostMessage:WM_CHAR");
    assert.equal(res.hwnd, "0x1234");
    assert.equal(res.error, "");
  });
});
