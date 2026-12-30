const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { AgentTaskManager } = require("../../../src/helpers/agent/task-manager");
const { SkydiveAgentLoop } = require("../../../src/helpers/agent/agent-loop");
const { registerAgentIpc } = require("../../../src/helpers/agent/agent-ipc");
const { getTaskSession, clearTaskSessions } = require("../../../src/helpers/agent/task-store");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSimpleObservation(title = "Editor", processName = "notepad") {
  return {
    windowTitle: title,
    processName,
    sensitiveContext: false,
    elements: [{ id: 1, type: "Button", name: "Save", cx: 50, cy: 60 }],
    screenshotBase64: "",
    screenWidth: 1280,
    screenHeight: 720,
  };
}

describe("AgentTaskManager & Phase 4 Multi-Task Execution", () => {
  test("runs concurrent background tasks in parallel and enforces maxConcurrentBackground", async () => {
    const manager = new AgentTaskManager({ maxConcurrentBackground: 2 });
    const gate1 = createDeferred();
    const gate2 = createDeferred();
    const updates = [];

    const p1 = manager.startTask({
      goal: "inspect bg window 1",
      executionMode: "background",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        await gate1.promise;
        return makeSimpleObservation("Window 1");
      },
      plan: async () => ({ action: "done", summary: "bg1 done" }),
      onUpdate: (u) => updates.push(u),
    });

    const p2 = manager.startTask({
      goal: "inspect bg window 2",
      executionMode: "background",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        await gate2.promise;
        return makeSimpleObservation("Window 2");
      },
      plan: async () => ({ action: "done", summary: "bg2 done" }),
      onUpdate: (u) => updates.push(u),
    });

    // Allow both tasks to enter observe()
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(manager.isAnyRunning(), true);
    const active = manager.listActiveTasks();
    assert.equal(active.length, 2);
    assert.notEqual(active[0].runId, active[1].runId);
    assert.ok(active.every((t) => t.executionMode === "background"));

    // 3rd background task should be rejected with busy
    const p3 = await manager.startTask({
      goal: "bg task 3",
      executionMode: "background",
      agentMode: "active",
      observe: async () => makeSimpleObservation(),
      plan: async () => ({ action: "done", summary: "nope" }),
    });
    assert.equal(p3.status, "busy");

    gate1.resolve();
    gate2.resolve();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.status, "done");
    assert.equal(res1.executionMode, "background");
    assert.equal(res2.status, "done");
    assert.equal(res2.executionMode, "background");
    assert.equal(manager.isAnyRunning(), false);
    assert.equal(manager.listActiveTasks().length, 0);
    assert.ok(updates.every((u) => u.executionMode === "background"));
  });

  test("serializes foreground runs (returns busy on 2nd foreground) while background runs succeed", async () => {
    const manager = new AgentTaskManager({ maxConcurrentBackground: 2 });
    const fgGate = createDeferred();
    const bgGate = createDeferred();

    const fg1 = manager.startTask({
      goal: "check fg status 1",
      executionMode: "foreground",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        await fgGate.promise;
        return makeSimpleObservation("FG");
      },
      plan: async () => ({ action: "done", summary: "fg1 done" }),
    });

    await new Promise((r) => setTimeout(r, 15));

    // 2nd foreground run must return busy
    const fg2 = await manager.startTask({
      goal: "check fg status 2",
      executionMode: "foreground",
      agentMode: "active",
      observe: async () => makeSimpleObservation(),
      plan: async () => ({ action: "done", summary: "fg2" }),
    });
    assert.equal(fg2.status, "busy");

    // Background run should succeed concurrently with fg1
    const bg1 = manager.startTask({
      goal: "inspect bg alongside fg",
      executionMode: "background",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        await bgGate.promise;
        return makeSimpleObservation("BG");
      },
      plan: async () => ({ action: "done", summary: "bg1 done" }),
    });

    await new Promise((r) => setTimeout(r, 15));
    const active = manager.listActiveTasks();
    assert.equal(active.length, 2);
    assert.equal(active.filter((t) => t.executionMode === "foreground").length, 1);
    assert.equal(active.filter((t) => t.executionMode === "background").length, 1);

    fgGate.resolve();
    bgGate.resolve();
    const [resFg, resBg] = await Promise.all([fg1, bg1]);
    assert.equal(resFg.status, "done");
    assert.equal(resFg.executionMode, "foreground");
    assert.equal(resBg.status, "done");
    assert.equal(resBg.executionMode, "background");
  });

  test("supports per-runId cancellation and cancelling all active tasks when runId omitted", async () => {
    const manager = new AgentTaskManager({ maxConcurrentBackground: 3 });
    const gate1 = createDeferred();
    const gate2 = createDeferred();

    let runId1 = null;
    const p1 = manager.startTask({
      goal: "cancel target",
      executionMode: "background",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        await gate1.promise;
        return makeSimpleObservation("W1");
      },
      plan: async () => ({ action: "done", summary: "ok" }),
      onUpdate: (u) => {
        runId1 = u.runId;
      },
    });

    const p2 = manager.startTask({
      goal: "keep running",
      executionMode: "background",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        await gate2.promise;
        return makeSimpleObservation("W2");
      },
      plan: async () => ({ action: "done", summary: "ok2" }),
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.ok(runId1);
    assert.equal(manager.cancelTask("non-existent-id"), false);
    assert.equal(manager.cancelTask(runId1), true);

    gate1.resolve();
    const res1 = await p1;
    assert.equal(res1.status, "cancelled");

    // p2 should still be active
    assert.equal(manager.listActiveTasks().length, 1);

    // Cancel all remaining without runId
    assert.equal(manager.cancelTask(), true);
    gate2.resolve();
    const res2 = await p2;
    assert.equal(res2.status, "cancelled");
    assert.equal(manager.listActiveTasks().length, 0);
  });

  test("routes confirmStep and confirmCloudConsent by runId or cleanly when omitted with single pending prompt", async () => {
    const manager = new AgentTaskManager({ maxConcurrentBackground: 2 });

    // 1. Single task with pending confirmation -> omitted runId routes cleanly
    let stepCalls = 0;
    let typedSingle = "";
    const pSingle = manager.startTask({
      goal: "single confirm",
      executionMode: "background",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        ...makeSimpleObservation(),
        ocrText: typedSingle,
      }),
      plan: async () => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { action: "type", text: "hello", pressEnter: true, expectedEffect: "Message submitted" };
        }
        return { action: "done", summary: "confirmed" };
      },
      execute: async (act) => {
        typedSingle = act.text ? "Message submitted" : "";
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          assert.equal(manager.confirmStep(true), true);
        }
      },
    });
    const resSingle = await pSingle;
    assert.equal(resSingle.status, "done");

    // 2. Two concurrent tasks both waiting on confirm_required -> omitted runId returns false, explicit runId succeeds
    const pendingRuns = [];
    const bothPending = createDeferred();
    let sA = 0;
    let sB = 0;

    const makeConfirmTask = (getStep, incStep, goal) => {
      let typedText = "";
      return manager.startTask({
        goal,
        executionMode: "background",
        agentMode: "active",
        vlmModel: "qwen2.5vl:7b",
        observe: async () => ({
          ...makeSimpleObservation(),
          ocrText: typedText,
        }),
        plan: async () => {
          incStep();
          if (getStep() === 1) {
            return { action: "type", text: goal, pressEnter: true, expectedEffect: "Message submitted" };
          }
          return { action: "done", summary: goal };
        },
        execute: async (act) => {
          typedText = act.text ? "Message submitted" : "";
          return { success: true };
        },
        onUpdate: (u) => {
          if (u.status === "confirm_required") {
            pendingRuns.push({ runId: u.runId, step: u.step });
            if (pendingRuns.length === 2) {
              bothPending.resolve();
            }
          }
        },
      });
    };

    const pA = makeConfirmTask(
      () => sA,
      () => {
        sA += 1;
      },
      "task-A"
    );
    const pB = makeConfirmTask(
      () => sB,
      () => {
        sB += 1;
      },
      "task-B"
    );

    await bothPending.promise;
    // Ambiguous without runId -> false
    assert.equal(manager.confirmStep(true), false);
    // Explicit runId routes cleanly
    assert.equal(manager.confirmStep(true, pendingRuns[0]), true);
    assert.equal(manager.confirmStep(false, pendingRuns[1]), true);

    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA.status, "done");
    assert.equal(resB.status, "cancelled");

    // 3. Cloud consent routing without runId when single task is pending
    const pCloud = manager.startTask({
      goal: "check cloud consent single",
      executionMode: "background",
      agentMode: "active",
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      cloudEndpoint: "https://api.openai.com/v1",
      cloudModel: "gpt-4o",
      localAvailable: false,
      observe: async () => makeSimpleObservation(),
      plan: async () => ({ action: "done", summary: "cloud ok" }),
      onUpdate: (u) => {
        if (u.status === "cloud_consent_required") {
          assert.equal(manager.confirmCloudConsent(true), true);
        }
      },
    });
    const resCloud = await pCloud;
    assert.equal(resCloud.status, "done");
  });

  test("background executionMode in SkydiveAgentLoop skips mouse-override check and persists executionMode", async () => {
    const tmpFile = path.join(os.tmpdir(), `dhwaniflow-agent-tasks-bg-${Date.now()}.json`);
    const prevEnv = process.env.DHWANIFLOW_AGENT_TASKS_FILE;
    process.env.DHWANIFLOW_AGENT_TASKS_FILE = tmpFile;

    let cursorCalls = 0;
    const prevScreen = ipcFixture.electron.screen;
    ipcFixture.electron.screen = {
      getCursorScreenPoint: () => {
        cursorCalls += 1;
        return cursorCalls === 1 ? { x: 0, y: 0 } : { x: 900, y: 900 };
      },
    };

    try {
      clearTaskSessions();
      const loop = new SkydiveAgentLoop();
      let observedInExecute = null;
      let savedDone = false;
      const result = await loop.run({
        goal: "background run without mouse override",
        executionMode: "background",
        agentMode: "active",
        vlmModel: "qwen2.5vl:7b",
        observe: async () => makeSimpleObservation(savedDone ? "Saved Document" : "Test Window"),
        plan: async ({ history }) =>
          history.length === 0
            ? { action: "click", elementId: 1, targetName: "Save", x: 50, y: 60, button: "left", expectedEffect: "Saved Document" }
            : { action: "done", summary: "bg completed" },
        execute: async (_act, _sig, obs) => {
          observedInExecute = obs;
          savedDone = true;
          return { success: true };
        },
        onUpdate: (u) => {
          if (u.status === "confirm_required") {
            loop.confirmStep(true, { runId: u.runId, step: u.step });
          }
        },
      });

      assert.equal(result.status, "done");
      assert.equal(result.executionMode, "background");
      assert.equal(cursorCalls, 0);
      assert.ok(observedInExecute);
      const saved = getTaskSession(result.runId);
      assert.equal(saved?.executionMode, "background");
    } finally {
      if (prevScreen === undefined) delete ipcFixture.electron.screen;
      else ipcFixture.electron.screen = prevScreen;
      if (prevEnv === undefined) delete process.env.DHWANIFLOW_AGENT_TASKS_FILE;
      else process.env.DHWANIFLOW_AGENT_TASKS_FILE = prevEnv;
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {}
    }
  });

  test("agent:list-active enforces validateSender and returns active tasks via agent-ipc", async () => {
    const handlers = new Map();
    const mockIpcMain = {
      handle: (channel, cb) => handlers.set(channel, cb),
    };
    const taskManager = registerAgentIpc({
      ipcMain: mockIpcMain,
      databaseManager: { getSetting: () => "" },
    });

    const listActiveHandler = handlers.get("agent:list-active");
    const getStatusHandler = handlers.get("agent:get-status");
    const runHandler = handlers.get("agent:run");
    assert.ok(listActiveHandler);
    assert.ok(getStatusHandler);
    assert.ok(runHandler);

    // Untrusted sender must be rejected
    await assert.rejects(
      () => listActiveHandler({ sender: null, senderFrame: null }),
      /IPC request rejected/
    );

    const trustedEvent = {
      sender: ipcFixture.electron.BrowserWindow.getAllWindows()[0].webContents,
      senderFrame: ipcFixture.electron.BrowserWindow.getAllWindows()[0].webContents.mainFrame,
    };

    const initialActive = await listActiveHandler(trustedEvent);
    assert.deepEqual(initialActive, []);

    const initialStatus = await getStatusHandler(trustedEvent);
    assert.equal(initialStatus.running, false);
    assert.equal(initialStatus.activeCount, 0);

    // Invalid executionMode must throw
    await assert.rejects(
      () => runHandler(trustedEvent, { goal: "test", executionMode: "invalid" }),
      /Invalid executionMode/
    );

    // Start a background task directly on taskManager and verify agent:list-active sees it
    const gate = createDeferred();
    const bgPromise = taskManager.startTask({
      goal: "ipc active check",
      executionMode: "background",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        await gate.promise;
        return makeSimpleObservation();
      },
      plan: async () => ({ action: "done", summary: "done" }),
    });

    await new Promise((r) => setTimeout(r, 15));
    const activeList = await listActiveHandler(trustedEvent);
    assert.equal(activeList.length, 1);
    assert.equal(activeList[0].goal, "ipc active check");
    assert.equal(activeList[0].executionMode, "background");

    const activeStatus = await getStatusHandler(trustedEvent);
    assert.equal(activeStatus.running, true);
    assert.equal(activeStatus.activeCount, 1);

    gate.resolve();
    await bgPromise;
  });

  test("agent:confirm-step and agent:confirm-cloud-consent reject non-boolean approvals", async () => {
    const handlers = new Map();
    const mockIpcMain = {
      handle: (channel, cb) => handlers.set(channel, cb),
    };
    registerAgentIpc({
      ipcMain: mockIpcMain,
      databaseManager: { getSetting: () => "" },
    });

    const confirmStepHandler = handlers.get("agent:confirm-step");
    const confirmCloudHandler = handlers.get("agent:confirm-cloud-consent");
    assert.ok(confirmStepHandler);
    assert.ok(confirmCloudHandler);

    const trustedEvent = {
      sender: ipcFixture.electron.BrowserWindow.getAllWindows()[0].webContents,
      senderFrame: ipcFixture.electron.BrowserWindow.getAllWindows()[0].webContents.mainFrame,
    };

    for (const invalid of ["true", 1, "false", 0, null, undefined, {}]) {
      await assert.rejects(
        () => confirmStepHandler(trustedEvent, invalid, { runId: "r1", step: 1 }),
        /Approval must be a literal boolean/
      );
      await assert.rejects(
        () => confirmCloudHandler(trustedEvent, invalid, { runId: "r1" }),
        /Approval must be a literal boolean/
      );
    }

    await assert.rejects(
      () => confirmStepHandler(trustedEvent, true, "bad-token"),
      /Invalid confirmation token/
    );
  });

  test("Stage 4: background mode without explicit targetWindow emits target-binding confirm_required before mutating action", async () => {
    const loop = new SkydiveAgentLoop();
    const confirmMessages = [];
    let executedCount = 0;

    // 1. Without explicit targetWindow -> emits confirm_required with bound target details; declining aborts with 0 executions
    const declinedRes = await loop.run({
      goal: "click save button",
      executionMode: "background",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        ...makeSimpleObservation("Report.txt - Notepad", "notepad"),
        hwnd: "0xABCD",
      }),
      plan: async () => ({
        action: "click",
        elementId: 1,
        targetName: "Save",
        x: 50,
        y: 60,
        button: "left",
      }),
      execute: async () => {
        executedCount += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          confirmMessages.push(u.message);
          loop.confirmStep(false, { runId: u.runId, step: u.step });
        }
      },
    });

    assert.equal(declinedRes.status, "cancelled");
    assert.equal(executedCount, 0);
    assert.equal(confirmMessages.length, 1);
    assert.match(
      confirmMessages[0],
      /Background execution bound to target window Report\.txt - Notepad \(notepad, hwnd=0xABCD\)\. Confirm to proceed\?/
    );

    // 2. With explicit targetWindow -> proceeds without target-binding confirm_required and verifies via execResult.readbackText
    let explicitConfirmCount = 0;
    let planCalls = 0;
    const explicitLoop = new SkydiveAgentLoop();
    const explicitRes = await explicitLoop.run({
      goal: "type hello into notepad",
      executionMode: "background",
      targetWindow: { hwnd: "0xABCD", processName: "notepad", windowTitle: "Report.txt - Notepad" },
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        ...makeSimpleObservation("Report.txt - Notepad", "notepad"),
        hwnd: "0xABCD",
      }),
      plan: async () => {
        planCalls += 1;
        if (planCalls === 1) {
          return { action: "type", text: "hello", pressEnter: false };
        }
        return { action: "done", summary: "typed via readback" };
      },
      execute: async () => {
        executedCount += 1;
        return {
          success: true,
          dispatched: true,
          background: true,
          method: "uia:ValuePattern",
          hwnd: "0xABCD",
          readbackText: "hello",
          readbackVerified: true,
        };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          explicitConfirmCount += 1;
        }
      },
    });

    assert.equal(explicitRes.status, "done");
    assert.equal(explicitConfirmCount, 0);
    assert.equal(executedCount, 1);
  });

  test("Stage 4: agent:list-windows enforces validateSender", async () => {
    const handlers = new Map();
    const mockIpcMain = {
      handle: (channel, cb) => handlers.set(channel, cb),
    };
    registerAgentIpc({
      ipcMain: mockIpcMain,
      databaseManager: { getSetting: () => "" },
    });

    const listWindowsHandler = handlers.get("agent:list-windows");
    assert.ok(listWindowsHandler);

    await assert.rejects(
      () => listWindowsHandler({ sender: null, senderFrame: null }),
      /IPC request rejected/
    );
  });
});
