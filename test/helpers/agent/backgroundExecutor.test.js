const { EventEmitter } = require("node:events");
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const {
  executeBackgroundAction,
  runBackgroundHelper,
  readbackBackgroundTarget,
  listBackgroundWindows,
  withTargetLock,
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
  hwnd: "0x1234",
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
          if (payload.action === "readback") {
            return { success: true, method: "uia:Readback", hwnd: payload.hwnd, text: "", error: "" };
          }
          receivedPayload = payload;
          return { success: true, method: "uia:InvokePattern", hwnd: payload.hwnd, error: "" };
        },
      }
    );

    assert.equal(res.success, true);
    assert.equal(res.dispatched, true);
    assert.equal(res.background, true);
    assert.equal(res.method, "uia:InvokePattern");
    assert.equal(res.hwnd, "0x1234");
    assert.equal(res.readbackVerified, true);
    assert.equal(res.error, "");
    assert.deepEqual(receivedPayload, {
      action: "click",
      processName: "notepad",
      windowTitle: "Untitled - Notepad",
      hwnd: "0x1234",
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
          if (payload.action === "readback") {
            return {
              success: true,
              method: "uia:Readback",
              hwnd: payload.hwnd,
              text: receivedPayload ? "hello world" : "",
              error: "",
            };
          }
          receivedPayload = payload;
          return { success: true, method: "uia:ValuePattern", hwnd: payload.hwnd, error: "" };
        },
      }
    );

    assert.equal(clipboardTouched, false);
    assert.equal(res.success, true);
    assert.equal(res.background, true);
    assert.equal(res.method, "uia:ValuePattern");
    assert.equal(res.readbackText, "hello world");
    assert.equal(res.readbackVerified, true);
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
          if (payload.action === "readback") {
            return { success: true, method: "uia:Readback", hwnd: payload.hwnd, text: "", error: "" };
          }
          receivedPayload = payload;
          return { success: true, method: "uia:ScrollPattern", hwnd: payload.hwnd, error: "" };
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

  test("rejects window-directed actions when bound hwnd is missing", async () => {
    let helperCalled = false;
    const noHwndObs = {
      windowTitle: "Untitled - Notepad",
      processName: "notepad",
      sensitiveContext: false,
      uiaUnavailable: false,
      elements: [],
    };

    for (const action of [
      { action: "click", x: 10, y: 10 },
      { action: "type", text: "hello" },
      { action: "scroll", direction: "down", amount: 2 },
      { action: "hotkey", keys: ["enter"] },
    ]) {
      const res = await executeBackgroundAction(action, noHwndObs, {
        runHelper: async () => {
          helperCalled = true;
          return { success: true };
        },
      });
      assert.equal(res.success, false);
      assert.equal(res.dispatched, false);
      assert.equal(res.background, true);
      assert.equal(res.method, "validation");
      assert.equal(res.hwnd, "");
      assert.match(res.error, /Missing bound target hwnd/i);
    }
    assert.equal(helperCalled, false);
  });

  test("serializes concurrent writes to the same hwnd via withTargetLock", async () => {
    const events = [];
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = executeBackgroundAction(
      { action: "type", text: "first" },
      { ...safeObservation, hwnd: "0xAAAA" },
      {
        skipReadback: true,
        runHelper: async (payload) => {
          if (payload.action === "readback") {
            return { success: true, method: "uia:Readback", hwnd: payload.hwnd, text: "", error: "" };
          }
          events.push(`start:${payload.text}`);
          await firstGate;
          events.push(`end:${payload.text}`);
          return { success: true, method: "uia:ValuePattern", hwnd: payload.hwnd, error: "" };
        },
      }
    );

    const p2 = executeBackgroundAction(
      { action: "type", text: "second" },
      { ...safeObservation, hwnd: "0xaaaa" },
      {
        skipReadback: true,
        runHelper: async (payload) => {
          if (payload.action === "readback") {
            return { success: true, method: "uia:Readback", hwnd: payload.hwnd, text: "", error: "" };
          }
          events.push(`start:${payload.text}`);
          events.push(`end:${payload.text}`);
          return { success: true, method: "uia:ValuePattern", hwnd: payload.hwnd, error: "" };
        },
      }
    );

    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events, ["start:first"]);
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.success, true);
    assert.equal(r2.success, true);
    assert.deepEqual(events, ["start:first", "end:first", "start:second", "end:second"]);

    const lockEvents = [];
    await Promise.all([
      withTargetLock("k1", async () => {
        lockEvents.push("a1");
        await new Promise((r) => setTimeout(r, 15));
        lockEvents.push("a2");
      }),
      withTargetLock("k1", async () => {
        lockEvents.push("b1");
        lockEvents.push("b2");
      }),
    ]);
    assert.deepEqual(lockEvents, ["a1", "a2", "b1", "b2"]);
  });

  test("cancels waiting task in withTargetLock immediately when AbortSignal aborts without running fn", async () => {
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = withTargetLock("0xBEEF", async () => {
      await firstGate;
      return { success: true, ran: "first" };
    });

    const ac = new AbortController();
    let secondRan = false;
    const p2 = withTargetLock(
      "0xBEEF",
      async () => {
        secondRan = true;
        return { success: true, ran: "second" };
      },
      ac.signal
    );

    let thirdRan = false;
    const p3 = withTargetLock("0xBEEF", async () => {
      thirdRan = true;
      return { success: true, ran: "third" };
    });

    await new Promise((r) => setTimeout(r, 15));
    ac.abort();

    const r2 = await p2;
    assert.equal(r2.success, false);
    assert.equal(r2.cancelled, true);
    assert.match(r2.error, /Cancelled while waiting for target lock/i);
    assert.equal(secondRan, false);

    releaseFirst();
    const [r1, r3] = await Promise.all([p1, p3]);
    assert.equal(r1.ran, "first");
    assert.equal(r3.ran, "third");
    assert.equal(thirdRan, true);
  });

  test("fails safely without dispatching when bound target window is closed or recreated with different hwnd/process", async () => {
    let dispatchCount = 0;

    // 1. Window closed (pre-dispatch readback fails)
    const closedRes = await executeBackgroundAction(
      { action: "type", text: "secret" },
      safeObservation,
      {
        runHelper: async (payload) => {
          if (payload.action === "readback") {
            return { success: false, method: "none", hwnd: "", error: "Target window not found" };
          }
          dispatchCount += 1;
          return { success: true };
        },
      }
    );
    assert.equal(closedRes.success, false);
    assert.equal(closedRes.dispatched, false);
    assert.equal(closedRes.error, "Bound target window closed or changed");
    assert.equal(dispatchCount, 0);

    // 2. Window recreated with different hwnd
    const hwndMismatchRes = await executeBackgroundAction(
      { action: "click", x: 10, y: 10 },
      safeObservation,
      {
        runHelper: async (payload) => {
          if (payload.action === "readback") {
            return { success: true, method: "uia:Readback", hwnd: "0x9999", processName: "notepad" };
          }
          dispatchCount += 1;
          return { success: true };
        },
      }
    );
    assert.equal(hwndMismatchRes.success, false);
    assert.equal(hwndMismatchRes.dispatched, false);
    assert.equal(hwndMismatchRes.error, "Bound target window closed or changed");
    assert.equal(dispatchCount, 0);

    // 3. Process name changed
    const procMismatchRes = await executeBackgroundAction(
      { action: "click", x: 10, y: 10 },
      safeObservation,
      {
        runHelper: async (payload) => {
          if (payload.action === "readback") {
            return { success: true, method: "uia:Readback", hwnd: "0x1234", processName: "cmd" };
          }
          dispatchCount += 1;
          return { success: true };
        },
      }
    );
    assert.equal(procMismatchRes.success, false);
    assert.equal(procMismatchRes.dispatched, false);
    assert.equal(procMismatchRes.error, "Bound target window closed or changed");
    assert.equal(dispatchCount, 0);
  });

  test("readbackBackgroundTarget and listBackgroundWindows behave safely across platforms", async () => {
    const rb = await readbackBackgroundTarget(
      { hwnd: "0x1234", processName: "notepad", windowTitle: "Untitled - Notepad" },
      {
        runHelper: async (payload) => ({
          success: true,
          method: "uia:Readback",
          hwnd: payload.hwnd,
          text: "hello",
          error: "",
        }),
      }
    );
    assert.equal(rb.success, true);
    assert.equal(rb.text, "hello");

    const nonWin = await listBackgroundWindows({ platform: "darwin" });
    assert.deepEqual(nonWin, []);
  });
});
