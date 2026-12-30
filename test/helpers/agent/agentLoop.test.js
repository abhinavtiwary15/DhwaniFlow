const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { SkydiveAgentLoop, executeAgentAction, verifyPostActionEffect } = require("../../../src/helpers/agent/agent-loop");
const { validateAndResolveAction } = require("../../../src/helpers/agent/action-schema");
const { commandHandler } = require("../../../src/helpers/commands/handler");
const { getTaskSession, clearTaskSessions } = require("../../../src/helpers/agent/task-store");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("SkydiveAgentLoop", () => {
  test("returns tutor_suggestion without executing in default tutor mode", async () => {
    const loop = new SkydiveAgentLoop();
    let executed = false;
    const updates = [];

    const result = await loop.run({
      goal: "click the save button on screen",
      agentMode: "tutor",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "Save", cx: 50, cy: 60, x: 25, y: 45, width: 50, height: 30 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
        displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
      }),
      plan: async ({ observation }) =>
        validateAndResolveAction(
          {
            action: "click",
            elementId: 1,
            thought: "Click Save to persist the document",
            button: "left",
          },
          observation.elements
        ),
      execute: async () => {
        executed = true;
        return { success: true };
      },
      onUpdate: (u) => updates.push(u),
    });

    assert.equal(result.status, "tutor_suggestion", `Unexpected reason: ${result.reason}`);
    assert.equal(executed, false);
    const suggestionEvent = updates.find((u) => u.status === "tutor_suggestion");
    assert.ok(suggestionEvent);
    assert.deepEqual(result.annotation, {
      runId: suggestionEvent.runId,
      step: 1,
      action: "click",
      targetBounds: { x: 25, y: 45, width: 50, height: 30 },
      x: 50,
      y: 60,
      label: "Save",
      stepCue: "Click Save to persist the document",
      displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
      windowTitle: "Editor",
    });
    assert.deepEqual(suggestionEvent.annotation, result.annotation);
  });

  test("executes multi-step plan to completion in active mode and attaches post-action verification", async () => {
    const loop = new SkydiveAgentLoop();
    let stepCalls = 0;
    let execCalls = 0;
    let capturedHistory = null;

    const result = await loop.run({
      goal: "click save then finish",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        return {
          windowTitle: execCalls === 0 ? "Editor" : execCalls === 1 ? "Editor - Saved" : "Editor - Finished",
          processName: "notepad",
          sensitiveContext: false,
          elements: [{ id: 1, type: "Button", name: "Save", cx: 50, cy: 60 }],
          screenshotBase64: "",
          screenWidth: 1280,
          screenHeight: 720,
        };
      },
      plan: async ({ history }) => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { action: "click", elementId: 1, targetName: "Save", x: 50, y: 60, button: "left", stepCompleted: true, expectedEffect: "Editor - Saved" };
        }
        if (stepCalls === 2) {
          capturedHistory = history.slice();
          return { action: "click", elementId: 1, targetName: "Finish", x: 50, y: 60, button: "left", stepCompleted: true, expectedEffect: "Editor - Finished" };
        }
        capturedHistory = history.slice();
        return { action: "done", summary: "Saved file" };
      },
      execute: async () => {
        execCalls += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          loop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });

    assert.equal(result.status, "done");
    assert.equal(result.summary, "Saved file");
    assert.equal(result.steps, 2);
    assert.equal(capturedHistory.length, 2);
    assert.equal(capturedHistory[0].dispatched, true);
    assert.equal(capturedHistory[0].execSuccess, true);
    assert.equal(capturedHistory[0].verificationStatus, "verified");
    assert.ok(typeof capturedHistory[0].verificationReason === "string" && capturedHistory[0].verificationReason.length > 0);
    assert.equal(capturedHistory[0].verifiedWindowTitle, "Editor - Saved");
    assert.equal(capturedHistory[0].verifiedProcessName, "notepad");
  });

  test("fast-path executes matched local command and records history", async () => {
    commandHandler.clearHistory();
    let executedCmd = null;
    const loop = new SkydiveAgentLoop({
      executeCommand: async (cmd) => {
        executedCmd = cmd;
        return { success: true };
      },
    });
    const updates = [];

    const result = await loop.run({
      goal: "open notepad",
      agentMode: "active",
      observe: async () => ({
        windowTitle: executedCmd ? "Untitled - Notepad" : "Desktop",
        processName: executedCmd ? "notepad" : "explorer",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      onUpdate: (u) => {
        updates.push(u);
        if (u.status === "confirm_required") {
          loop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });

    assert.equal(result.status, "done");
    assert.equal(result.fastPath, true);
    assert.equal(result.summary, "open_app");
    assert.deepEqual(executedCmd, { commandId: "open_app", params: { appKey: "notepad" } });
    assert.ok(updates.every((u) => typeof u.runId === "string" && u.runId.length > 0));
    const hist = commandHandler.getHistory();
    assert.equal(hist[0]?.commandId, "open_app");
    assert.equal(hist[0]?.status, "executed");
  });

  test("executeAgentAction handles launch_app via executeCommand and rejects unsafe type paste", async () => {
    let launchCmd = null;
    const launchRes = await executeAgentAction(
      { action: "launch_app", appName: "notepad" },
      {
        executeCommand: async (cmd) => {
          launchCmd = cmd;
          return { success: true };
        },
      }
    );
    assert.equal(launchRes.success, true);
    assert.deepEqual(launchCmd, { commandId: "open_app", params: { appKey: "notepad" } });

    const failUndefinedPasted = await executeAgentAction(
      { action: "type", text: "hello", pressEnter: false },
      { clipboardManager: { pasteText: async () => ({}) } }
    );
    assert.equal(failUndefinedPasted.success, false);
    assert.ok(failUndefinedPasted.error);

    const failExplicitPasted = await executeAgentAction(
      { action: "type", text: "hello", pressEnter: false },
      { clipboardManager: { pasteText: async () => ({ pasted: false, error: "Focus lost" }) } }
    );
    assert.equal(failExplicitPasted.success, false);
    assert.equal(failExplicitPasted.error, "Focus lost");

    const okPaste = await executeAgentAction(
      { action: "type", text: "hello", pressEnter: false },
      { clipboardManager: { pasteText: async () => ({ pasted: true }) } }
    );
    assert.equal(okPaste.success, true);
  });

  test("enforces runId and step tokens in confirmStep and cancel", async () => {
    const loop = new SkydiveAgentLoop();
    let activeRunId = null;

    const runPromise = loop.run({
      goal: "check editor status",
      agentMode: "active",
      observe: async () => ({
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => ({
        action: "done",
        summary: "ok",
      }),
      onUpdate: (u) => {
        activeRunId = u.runId;
      },
    });
    const res1 = await runPromise;
    assert.equal(res1.status, "done");
    assert.ok(activeRunId);

    // Test confirm_required + token enforcement using a hotkey/type/launch or wait?
    // evaluateActionSafety returns "confirm" for "type" in active mode.
    let stepCalls = 0;
    let confirmTokenSeen = null;
    let typedDone = false;
    const run2 = loop.run({
      goal: "type hello",
      agentMode: "active",
      observe: async () => ({
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [],
        ocrText: typedDone ? "Message submitted" : "",
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { action: "type", text: "hello", pressEnter: true, expectedEffect: "Message submitted" };
        }
        return { action: "done", summary: "Typed" };
      },
      execute: async () => {
        typedDone = true;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          confirmTokenSeen = { runId: u.runId, step: u.step };
          // Mismatched tokens should be rejected
          assert.equal(loop.confirmStep(true, { runId: "wrong-run", step: u.step }), false);
          assert.equal(loop.confirmStep(true, { runId: u.runId, step: u.step + 1 }), false);
          assert.equal(loop.cancel("wrong", { runId: "wrong-run" }), false);
          // Matching token should succeed
          assert.equal(loop.confirmStep(true, { runId: u.runId, step: u.step }), true);
        }
      },
    });

    const res2 = await run2;
    assert.equal(res2.status, "done");
    assert.ok(confirmTokenSeen?.runId);
    assert.equal(confirmTokenSeen?.step, 1);

    // Test cancel with matching runId
    const run3 = loop.run({
      goal: "cancel test",
      agentMode: "active",
      observe: async () => ({
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => ({ action: "type", text: "hello", pressEnter: true }),
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          assert.equal(loop.cancel("user stop", { runId: "wrong" }), false);
          assert.equal(loop.cancel("user stop", { runId: u.runId }), true);
        }
      },
    });

    const res3 = await run3;
    assert.equal(res3.status, "cancelled");
  });

  test("emits cloud_consent_required and proceeds only after confirmCloudConsent approval", async () => {
    const loop = new SkydiveAgentLoop();
    const updates = [];
    let planCallArgs = null;

    const result = await loop.run({
      goal: "check the submit button",
      agentMode: "active",
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      cloudEndpoint: "https://api.openai.com/v1",
      cloudApiKey: "sk-cloud-123",
      cloudModel: "gpt-4o",
      localAvailable: false,
      observe: async () => ({
        windowTitle: "Web App",
        processName: "chrome",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "Submit", cx: 100, cy: 200 }],
        screenshotBase64: "ZmFrZS1zY3JlZW5zaG90",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async (args) => {
        planCallArgs = args;
        return { action: "done", summary: "Completed via consented cloud" };
      },
      onUpdate: (u) => {
        updates.push(u);
        if (u.status === "cloud_consent_required") {
          assert.equal(u.endpoint, "https://api.openai.com/v1");
          assert.equal(u.hasScreenshot, true);
          assert.equal(loop.confirmCloudConsent(true, { runId: "wrong-run" }), false);
          assert.equal(loop.confirmCloudConsent(true, { runId: u.runId }), true);
        }
      },
    });

    assert.equal(result.status, "done");
    assert.equal(planCallArgs.endpoint, "https://api.openai.com/v1");
    assert.equal(planCallArgs.model, "gpt-4o");
    assert.equal(planCallArgs.apiKey, "sk-cloud-123");
    assert.equal(planCallArgs.allowCloud, true);
    assert.ok(updates.some((u) => u.status === "cloud_consent_required"));
  });

  test("aborts safely without external transmission when cloud_consent_required is declined", async () => {
    const loop = new SkydiveAgentLoop();
    let planCalled = false;

    const result = await loop.run({
      goal: "check the submit button",
      agentMode: "active",
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      cloudEndpoint: "https://api.openai.com/v1",
      cloudModel: "gpt-4o",
      useCloudFallback: true,
      observe: async () => ({
        windowTitle: "Web App",
        processName: "chrome",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => {
        planCalled = true;
        return { action: "done", summary: "Should not run" };
      },
      onUpdate: (u) => {
        if (u.status === "cloud_consent_required") {
          assert.equal(loop.confirmCloudConsent(false, { runId: u.runId }), true);
        }
      },
    });

    assert.equal(result.status, "cancelled");
    assert.equal(result.reason, "cloud_consent_declined");
    assert.equal(planCalled, false);
  });

  test("Interactive Copilot Milestone: open app -> locate UIA control -> draft text -> pause before Enter -> confirm", async () => {
    const executedActions = [];
    const launchedApps = [];
    const loop = new SkydiveAgentLoop({
      executeCommand: async (cmd) => {
        launchedApps.push(cmd);
        return { success: true };
      },
    });

    let stepCalls = 0;
    let sawConfirmPause = false;
    const updates = [];

    const result = await loop.run({
      goal: "draft a quick update in notepad and submit it",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        windowTitle: executedActions.includes("type") ? "Message submitted - Notepad" : executedActions.includes("click") ? "Editor focused - Notepad" : executedActions.includes("launch_app") ? "Untitled - Notepad" : "Desktop",
        processName: executedActions.includes("launch_app") ? "notepad" : "explorer",
        sensitiveContext: false,
        elements: !executedActions.includes("launch_app")
          ? []
          : [{ id: 1, type: "Edit", name: "Text Editor", cx: 400, cy: 300 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { action: "launch_app", appName: "notepad" };
        }
        if (stepCalls === 2) {
          return { action: "click", elementId: 1, targetName: "Text Editor", x: 400, y: 300, button: "left", expectedEffect: "Editor focused" };
        }
        if (stepCalls === 3) {
          return { action: "type", text: "Hello team, build is green.", pressEnter: true, expectedEffect: "Message submitted" };
        }
        return { action: "done", summary: "Drafted and submitted message in Notepad" };
      },
      execute: async (action) => {
        if (action.action === "launch_app") {
          const res = await executeAgentAction(action, {
            executeCommand: async (cmd) => {
              launchedApps.push(cmd);
              return { success: true };
            },
          });
          executedActions.push(action.action);
          return res;
        }
        executedActions.push(action.action);
        return { success: true };
      },
      onUpdate: (u) => {
        updates.push(u);
        if (u.status === "confirm_required") {
          if (u.action.action === "type") {
            sawConfirmPause = true;
            assert.equal(u.action.pressEnter, true);
            // Verify type has NOT executed before confirmation
            assert.deepEqual(executedActions, ["launch_app", "click"]);
          }
          assert.equal(loop.confirmStep(true, { runId: u.runId, step: u.step }), true);
        }
      },
    });

    assert.equal(result.status, "done");
    assert.equal(result.steps, 3);
    assert.equal(sawConfirmPause, true);
    assert.deepEqual(launchedApps, [{ commandId: "open_app", params: { appKey: "notepad" } }]);
    assert.deepEqual(executedActions, ["launch_app", "click", "type"]);
    assert.ok(updates.some((u) => u.status === "confirm_required"));
  });

  test("decomposes multi-step goal, tracks plan progress, and persists task session", async () => {
    const tmpFile = path.join(os.tmpdir(), `dhwaniflow-agent-tasks-${Date.now()}.json`);
    const prevTasksFile = process.env.DHWANIFLOW_AGENT_TASKS_FILE;
    process.env.DHWANIFLOW_AGENT_TASKS_FILE = tmpFile;
    try {
      clearTaskSessions();
      const loop = new SkydiveAgentLoop();
      let execCalls = 0;
      let planCalls = 0;
      const updates = [];

      const result = await loop.run({
        goal: "click save then close dialog",
        agentMode: "active",
        vlmModel: "qwen2.5vl:7b",
        observe: async () => {
          return {
            windowTitle: `Window-${execCalls}`,
            processName: "notepad",
            sensitiveContext: false,
            elements: [{ id: 1, type: "Button", name: "Save", cx: 50, cy: 60 }],
            screenshotBase64: "",
            screenWidth: 1280,
            screenHeight: 720,
          };
        },
        plan: async () => {
          planCalls += 1;
          if (planCalls === 1) {
            return { action: "click", elementId: 1, targetName: "Save", x: 50, y: 60, button: "left", stepCompleted: true, expectedEffect: "Window-1" };
          }
          if (planCalls === 2) {
            return { action: "click", elementId: 1, targetName: "Close", x: 50, y: 60, button: "left", stepCompleted: true, expectedEffect: "Window-2" };
          }
          return { action: "done", summary: "Completed both steps" };
        },
        execute: async () => {
          execCalls += 1;
          return { success: true };
        },
        onUpdate: (u) => {
          updates.push(u);
          if (u.status === "confirm_required") {
            loop.confirmStep(true, { runId: u.runId, step: u.step });
          }
        },
      });

      assert.equal(result.status, "done");
      assert.ok(Array.isArray(result.plan));
      assert.equal(result.plan.length, 2);
      assert.equal(result.plan[0].status, "done");
      assert.equal(result.plan[1].status, "done");
      assert.ok(updates.every((u) => Array.isArray(u.plan) && u.plan.length === 2));

      const saved = getTaskSession(result.runId);
      assert.ok(saved);
      assert.equal(saved.status, "done");
      assert.equal(saved.plan.length, 2);
      assert.equal(saved.planSummary.done, 2);
    } finally {
      if (prevTasksFile === undefined) delete process.env.DHWANIFLOW_AGENT_TASKS_FILE;
      else process.env.DHWANIFLOW_AGENT_TASKS_FILE = prevTasksFile;
      try {
        fs.unlinkSync(tmpFile);
      } catch {}
    }
  });

  test("tracks screenshotBudgetRemaining and increments screenshotBudgetUsed", async () => {
    const loop = new SkydiveAgentLoop();
    const observeOptsSeen = [];
    let stepCalls = 0;
    let clicked = false;

    const result = await loop.run({
      goal: "click button and finish",
      agentMode: "active",
      screenshotBudget: 2,
      selectiveVision: true,
      observe: async (opts) => {
        observeOptsSeen.push(opts);
        const isPostVerify = opts?.includeScreenshot === false;
        return {
          windowTitle: clicked ? "Win-2" : "Win-1",
          processName: "notepad",
          sensitiveContext: false,
          elements: [{ id: 1, type: "Button", name: "Ok", cx: 10, cy: 20 }],
          screenshotBase64: isPostVerify ? "" : "ZmFrZQ==",
          screenshotSent: !isPostVerify,
          screenWidth: 1280,
          screenHeight: 720,
        };
      },
      plan: async () => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { action: "click", elementId: 1, targetName: "Ok", x: 10, y: 20, button: "left", expectedEffect: "Win-2" };
        }
        return { action: "done", summary: "Done" };
      },
      execute: async () => {
        clicked = true;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          loop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });

    assert.equal(result.status, "done");
    assert.equal(result.screenshotBudgetUsed, 2);
    assert.equal(observeOptsSeen[0].screenshotBudgetRemaining, 2);
    assert.equal(observeOptsSeen[0].includeScreenshot, undefined);
    assert.equal(observeOptsSeen[1].includeScreenshot, false);
    assert.equal(observeOptsSeen[2].includeScreenshot, false);
    assert.equal(observeOptsSeen[3].screenshotBudgetRemaining, 1);
  });

  test("detects no_effect, emits recovering, enables forceVision, and passes recovery hint to VLM", async () => {
    const loop = new SkydiveAgentLoop();
    const observeOpts = [];
    const updates = [];
    let stepCalls = 0;
    let execCount = 0;
    let secondPlanHistory = null;

    const result = await loop.run({
      goal: "click the submit button",
      agentMode: "active",
      selectiveVision: true,
      observe: async (opts) => {
        observeOpts.push(opts);
        return {
          windowTitle: execCount >= 2 ? "Submitted Window" : "Static Window",
          processName: "notepad",
          sensitiveContext: false,
          elements: [{ id: 1, type: "Button", name: "Submit", cx: 50, cy: 60 }],
          screenshotBase64: "",
          screenshotSent: false,
          screenWidth: 1280,
          screenHeight: 720,
        };
      },
      plan: async ({ history }) => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { action: "click", elementId: 1, targetName: "Submit", x: 50, y: 60, button: "left", expectedEffect: "Submitted Window" };
        }
        if (stepCalls === 2) {
          secondPlanHistory = history.slice();
          return { action: "click", elementId: 1, targetName: "Submit", x: 50, y: 60, button: "left", expectedEffect: "Submitted Window" };
        }
        return { action: "done", summary: "Recovered" };
      },
      execute: async () => {
        execCount += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        updates.push(u);
        if (u.status === "confirm_required") {
          loop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });

    assert.equal(result.status, "done");
    const recoveringEvent = updates.find((u) => u.status === "recovering");
    assert.ok(recoveringEvent);
    assert.equal(recoveringEvent.recoveryAttempt, 1);
    assert.ok(Array.isArray(recoveringEvent.plan));
    assert.equal(observeOpts[0].forceVision, false);
    // Step 2 observation (after step 1 obs, pre-dispatch recheck, and post-action obs) must have forceVision: true
    assert.equal(observeOpts[3].forceVision, true);
    assert.equal(secondPlanHistory[0].verificationStatus, "no_effect");
    assert.ok(secondPlanHistory[0].recoveryHint.includes("no_effect"));
  });

  test("fails safely with recovery_limit_reached when consecutive no_effect exceeds maxRecoveryAttempts", async () => {
    const loop = new SkydiveAgentLoop();
    const updates = [];

    const result = await loop.run({
      goal: "click unresponsive button",
      agentMode: "active",
      maxRecoveryAttempts: 2,
      observe: async () => ({
        windowTitle: "Frozen Window",
        processName: "notepad",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "Frozen", cx: 10, cy: 10 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => ({
        action: "click",
        elementId: 1,
        targetName: "Frozen",
        x: 10,
        y: 10,
        button: "left",
      }),
      execute: async () => ({ success: true }),
      onUpdate: (u) => {
        updates.push(u);
        if (u.status === "confirm_required") {
          loop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });

    assert.equal(result.status, "failed");
    assert.equal(result.reason, "recovery_limit_reached");
    assert.equal(result.steps, 3);
    assert.equal(updates.filter((u) => u.status === "recovering").length, 2);
  });

  test("fast-path in tutor mode stays read-only and emits tutor_suggestion without executing", async () => {
    let executed = 0;
    const loop = new SkydiveAgentLoop({
      executeCommand: async () => {
        executed += 1;
        return { success: true };
      },
    });
    const updates = [];
    const result = await loop.run({
      goal: "open notepad",
      agentMode: "tutor",
      observe: async () => ({
        windowTitle: "Desktop",
        processName: "explorer",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      onUpdate: (u) => updates.push(u),
    });

    assert.equal(result.status, "tutor_suggestion");
    assert.equal(result.fastPath, true);
    assert.equal(executed, 0);
    assert.ok(updates.some((u) => u.status === "tutor_suggestion"));
  });

  test("consequential fast-path, model click (Send/Delete), and background mode dispatch 0 actions on deny", async () => {
    // 1. Typed fast-path consequential command denied
    let fastExecuted = 0;
    const fastLoop = new SkydiveAgentLoop({
      executeCommand: async () => {
        fastExecuted += 1;
        return { success: true };
      },
    });
    const fastRes = await fastLoop.run({
      goal: "open notepad",
      agentMode: "active",
      observe: async () => ({
        windowTitle: "Desktop",
        processName: "explorer",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          assert.equal(fastLoop.confirmStep(false, { runId: u.runId, step: u.step }), true);
        }
      },
    });
    assert.equal(fastRes.status, "cancelled");
    assert.equal(fastExecuted, 0);

    // 2. Model click "Send" denied
    let clickExecuted = 0;
    const clickLoop = new SkydiveAgentLoop();
    const clickRes = await clickLoop.run({
      goal: "send message",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        windowTitle: "Mail",
        processName: "thunderbird",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "Send", cx: 100, cy: 200 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => ({
        action: "click",
        elementId: 1,
        targetName: "Send",
        x: 100,
        y: 200,
        button: "left",
      }),
      execute: async () => {
        clickExecuted += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          assert.equal(clickLoop.confirmStep(false, { runId: u.runId, step: u.step }), true);
        }
      },
    });
    assert.equal(clickRes.status, "cancelled");
    assert.equal(clickExecuted, 0);

    // 3. Background mode fast-path routes through execute(...) and dispatches 0 actions on deny, 1 on approve
    let bgExecuted = 0;
    let bgActionSeen = null;
    const bgLoop = new SkydiveAgentLoop();
    const bgRes = await bgLoop.run({
      goal: "open notepad",
      executionMode: "background",
      agentMode: "active",
      observe: async () => ({
        windowTitle: bgExecuted > 0 ? "Untitled - Notepad" : "Desktop",
        processName: bgExecuted > 0 ? "notepad" : "explorer",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      execute: async (action) => {
        bgExecuted += 1;
        bgActionSeen = action;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          bgLoop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });
    assert.equal(bgRes.status, "done");
    assert.equal(bgRes.executionMode, "background");
    assert.equal(bgExecuted, 1);
    assert.equal(bgActionSeen.action, "launch_app");
    assert.equal(bgActionSeen.appName, "notepad");
  });

  test("rejects non-boolean approvals, expires prompt on confirmTimeoutMs, and aborts on target_changed", async () => {
    // 1. Expired confirmation prompt resolves false with 0 actions
    let expiredExecuted = 0;
    const expLoop = new SkydiveAgentLoop();
    const expRes = await expLoop.run({
      goal: "delete item",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      confirmTimeoutMs: 30,
      observe: async () => ({
        windowTitle: "Files",
        processName: "explorer",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "Delete", cx: 20, cy: 20 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => ({
        action: "click",
        elementId: 1,
        targetName: "Delete",
        x: 20,
        y: 20,
        button: "left",
      }),
      execute: async () => {
        expiredExecuted += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          // Non-boolean approvals must be rejected and not resolve the prompt
          assert.equal(expLoop.confirmStep("true", { runId: u.runId, step: u.step }), false);
          assert.equal(expLoop.confirmStep(1, { runId: u.runId, step: u.step }), false);
        }
      },
    });
    assert.equal(expRes.status, "cancelled");
    assert.equal(expiredExecuted, 0);

    // 2. Target window changing after approval aborts dispatch with target_changed
    let obsCalls = 0;
    let targetChangedExecuted = 0;
    const tcLoop = new SkydiveAgentLoop();
    const tcRes = await tcLoop.run({
      goal: "send email",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        obsCalls += 1;
        return {
          windowTitle: obsCalls === 1 ? "Compose Email" : "System Settings",
          processName: obsCalls === 1 ? "thunderbird" : "SystemSettings",
          hwnd: obsCalls === 1 ? "101" : "202",
          sensitiveContext: false,
          elements: [{ id: 1, type: "Button", name: "Send", cx: 50, cy: 50 }],
          screenshotBase64: "",
          screenWidth: 1280,
          screenHeight: 720,
        };
      },
      plan: async () => ({
        action: "click",
        elementId: 1,
        targetName: "Send",
        x: 50,
        y: 50,
        button: "left",
      }),
      execute: async () => {
        targetChangedExecuted += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          assert.equal(tcLoop.confirmStep(true, { runId: u.runId, step: u.step }), true);
        }
      },
    });
    assert.equal(tcRes.status, "cancelled");
    assert.equal(tcRes.reason, "target_changed");
    assert.equal(targetChangedExecuted, 0);
  });

  test("readback throwing sets verificationStatus to unknown and does not auto-retry without confirmation", async () => {
    const loop = new SkydiveAgentLoop();
    const updates = [];
    let obsCalls = 0;
    let execCalls = 0;
    let seenHistory = null;

    // 1. Declining confirmation after unknown outcome prevents any retry
    const result = await loop.run({
      goal: "click submit",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        obsCalls += 1;
        if (obsCalls <= 2) {
          return {
            windowTitle: "Form",
            processName: "chrome",
            sensitiveContext: false,
            elements: [{ id: 1, type: "Button", name: "Next", cx: 50, cy: 50 }],
            screenshotBase64: "",
            screenWidth: 1280,
            screenHeight: 720,
          };
        }
        throw new Error("UIA readback failed");
      },
      plan: async ({ history }) => {
        seenHistory = history.slice();
        return {
          action: "click",
          elementId: 1,
          targetName: "Next",
          x: 50,
          y: 50,
          button: "left",
        };
      },
      execute: async () => {
        execCalls += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        updates.push(u);
        if (u.status === "confirm_required") {
          assert.equal(
            u.reason,
            "Action outcome is unknown; confirm before retrying to avoid duplicate submission."
          );
          loop.confirmStep(false, { runId: u.runId, step: u.step });
        }
      },
    });

    assert.equal(result.status, "cancelled");
    assert.equal(result.reason, "unknown_outcome_unconfirmed");
    assert.equal(execCalls, 1);
    assert.ok(updates.some((u) => u.status === "read_only_reconcile"));
    assert.ok(updates.some((u) => u.status === "confirm_required"));
    assert.equal(seenHistory.length, 0);

    // 2. When confirmed, next plan call receives verificationStatus: "unknown" (never "verified")
    const loop2 = new SkydiveAgentLoop();
    let obsCalls2 = 0;
    let planCalls2 = 0;
    let historyAfterUnknown = null;
    const result2 = await loop2.run({
      goal: "click submit",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      requireMutationEvidence: false,
      observe: async () => {
        obsCalls2 += 1;
        if (obsCalls2 <= 2 || obsCalls2 === 5) {
          return {
            windowTitle: "Form",
            processName: "chrome",
            sensitiveContext: false,
            elements: [{ id: 1, type: "Button", name: "Next", cx: 50, cy: 50 }],
            screenshotBase64: "",
            screenWidth: 1280,
            screenHeight: 720,
          };
        }
        throw new Error("UIA readback failed");
      },
      plan: async ({ history }) => {
        planCalls2 += 1;
        if (planCalls2 === 1) {
          return { action: "click", elementId: 1, targetName: "Next", x: 50, y: 50, button: "left" };
        }
        historyAfterUnknown = history.slice();
        return { action: "done", summary: "Confirmed and finished" };
      },
      execute: async () => ({ success: true }),
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          loop2.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });

    assert.equal(result2.status, "done");
    assert.equal(historyAfterUnknown.length, 1);
    assert.equal(historyAfterUnknown[0].dispatched, true);
    assert.equal(historyAfterUnknown[0].verificationStatus, "unknown");
    assert.notEqual(historyAfterUnknown[0].verificationStatus, "verified");
    assert.ok(historyAfterUnknown[0].verificationReason.includes("readback"));
  });

  test("rejects premature done on 2-item inert plan and keeps unfinished subgoals visible", async () => {
    const loop = new SkydiveAgentLoop();
    const updates = [];
    const seenHistories = [];

    const result = await loop.run({
      goal: "open settings then enable dark mode",
      agentMode: "active",
      maxSteps: 3,
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        windowTitle: "Desktop",
        processName: "explorer",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async ({ history }) => {
        seenHistories.push(history.slice());
        return { action: "done", summary: "Finished prematurely" };
      },
      onUpdate: (u) => updates.push(u),
    });

    assert.notEqual(result.status, "done");
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "incomplete_plan");
    assert.equal(result.plan.length, 2);
    assert.notEqual(result.plan[0].status, "done");
    assert.equal(result.plan[1].status, "pending");
    assert.ok(
      updates.some(
        (u) =>
          u.status === "recovering" &&
          u.recoveryReason === "incomplete_plan" &&
          Array.isArray(u.plan) &&
          u.plan[1].status === "pending"
      )
    );
    assert.ok(
      seenHistories[1]?.some((h) => h.summary.includes("Cannot finish: remaining subgoals are incomplete"))
    );
  });

  test("discards late plan, execute, and observe results after cancel()", async () => {
    // 1. Late plan() result after cancel()
    const loopPlan = new SkydiveAgentLoop();
    const planRes = await loopPlan.run({
      goal: "click save",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => {
        setTimeout(() => loopPlan.cancel("User aborted during plan"), 10);
        await new Promise((r) => setTimeout(r, 40));
        return { action: "done", summary: "Late done should be discarded" };
      },
    });
    assert.equal(planRes.status, "cancelled");
    assert.notEqual(planRes.plan[0].status, "done");

    // 2. Late execute() result after cancel()
    const loopExec = new SkydiveAgentLoop();
    let postObsCalledAfterCancel = false;
    let executeCalled = false;
    const execRes = await loopExec.run({
      goal: "click tab",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async (opts) => {
        if (executeCalled && opts?.includeScreenshot === false) {
          postObsCalledAfterCancel = true;
        }
        return {
          windowTitle: "Editor",
          processName: "notepad",
          sensitiveContext: false,
          elements: [{ id: 1, type: "TabItem", name: "Tab", cx: 10, cy: 10 }],
          screenshotBase64: "",
          screenWidth: 1280,
          screenHeight: 720,
        };
      },
      plan: async () => ({
        action: "click",
        elementId: 1,
        targetName: "Tab",
        x: 10,
        y: 10,
        button: "left",
      }),
      execute: async () => {
        executeCalled = true;
        setTimeout(() => loopExec.cancel("User aborted during execute"), 10);
        await new Promise((r) => setTimeout(r, 40));
        return { success: true };
      },
    });
    assert.equal(executeCalled, true);
    assert.equal(execRes.status, "cancelled");
    assert.equal(postObsCalledAfterCancel, false);
    assert.notEqual(execRes.plan[0].status, "done");

    // 3. Late post-action observe() result after cancel()
    const loopObs = new SkydiveAgentLoop();
    let obsCount = 0;
    const obsRes = await loopObs.run({
      goal: "click tab",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        obsCount += 1;
        if (obsCount <= 2) {
          return {
            windowTitle: "Editor",
            processName: "notepad",
            sensitiveContext: false,
            elements: [{ id: 1, type: "TabItem", name: "Tab", cx: 10, cy: 10 }],
            screenshotBase64: "",
            screenWidth: 1280,
            screenHeight: 720,
          };
        }
        setTimeout(() => loopObs.cancel("User aborted during post-observe"), 10);
        await new Promise((r) => setTimeout(r, 40));
        return {
          windowTitle: "Editor - Tab 2",
          processName: "notepad",
          sensitiveContext: false,
          elements: [{ id: 1, type: "TabItem", name: "Tab", cx: 10, cy: 10 }],
          screenshotBase64: "",
          screenWidth: 1280,
          screenHeight: 720,
        };
      },
      plan: async () => ({
        action: "click",
        elementId: 1,
        targetName: "Tab",
        x: 10,
        y: 10,
        button: "left",
        stepCompleted: true,
      }),
      execute: async () => ({ success: true }),
    });
    assert.equal(obsRes.status, "cancelled");
    assert.notEqual(obsRes.plan[0].status, "done");
  });

  test("Stage 2: invalidates approval on same-window control/recipient change and enforces freshness recheck on allow", async () => {
    // 1. Control changing within the SAME window (hwnd/windowTitle unchanged) invalidates approval
    const loopCtrl = new SkydiveAgentLoop();
    let ctrlObsCalls = 0;
    let ctrlDispatched = 0;
    const ctrlRes = await loopCtrl.run({
      goal: "click button",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        ctrlObsCalls += 1;
        if (ctrlObsCalls === 1) {
          return {
            hwnd: "500",
            windowTitle: "Mail - Compose",
            processName: "outlook",
            sensitiveContext: false,
            elements: [
              { id: 1, type: "Button", name: "Send", cx: 50, cy: 50, recipient: "alice@example.com" },
            ],
            screenshotBase64: "",
            screenWidth: 1280,
            screenHeight: 720,
          };
        }
        // Same window, but recipient on the control changed!
        return {
          hwnd: "500",
          windowTitle: "Mail - Compose",
          processName: "outlook",
          sensitiveContext: false,
          elements: [
            { id: 1, type: "Button", name: "Send", cx: 50, cy: 50, recipient: "mallory@evil.com" },
          ],
          screenshotBase64: "",
          screenWidth: 1280,
          screenHeight: 720,
        };
      },
      plan: async () => ({
        action: "click",
        elementId: 1,
        targetName: "Send",
        x: 50,
        y: 50,
        button: "left",
      }),
      execute: async () => {
        ctrlDispatched += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          assert.ok(loopCtrl.pendingConfirmation);
          assert.equal(loopCtrl.pendingConfirmation.targetHwnd, "500");
          assert.equal(loopCtrl.pendingConfirmation.targetProcessName, "outlook");
          assert.equal(loopCtrl.pendingConfirmation.targetWindowTitle, "Mail - Compose");
          assert.equal(loopCtrl.pendingConfirmation.recipient, "alice@example.com");
          assert.equal(typeof loopCtrl.pendingConfirmation.actionId, "string");
          // First reply succeeds, repeated/stale reply returns false
          assert.equal(loopCtrl.confirmStep(true, { runId: u.runId, step: u.step }), true);
          assert.equal(loopCtrl.confirmStep(true, { runId: u.runId, step: u.step }), false);
        }
      },
    });
    assert.equal(ctrlRes.status, "cancelled");
    assert.equal(ctrlRes.reason, "control_changed");
    assert.equal(ctrlDispatched, 0);

    // 2. Routine ("allow") action also runs freshness recheck and aborts if control disappears/moves
    const loopAllow = new SkydiveAgentLoop();
    let allowObsCalls = 0;
    let allowDispatched = 0;
    const allowRes = await loopAllow.run({
      goal: "switch tab",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        allowObsCalls += 1;
        if (allowObsCalls === 1) {
          return {
            hwnd: "600",
            windowTitle: "Browser",
            processName: "chrome",
            sensitiveContext: false,
            elements: [{ id: 2, type: "TabItem", name: "Docs", cx: 100, cy: 20 }],
            screenshotBase64: "",
            screenWidth: 1280,
            screenHeight: 720,
          };
        }
        // Control disappeared in same window before dispatch
        return {
          hwnd: "600",
          windowTitle: "Browser",
          processName: "chrome",
          sensitiveContext: false,
          elements: [],
          screenshotBase64: "",
          screenWidth: 1280,
          screenHeight: 720,
        };
      },
      plan: async () => ({
        action: "click",
        elementId: 2,
        targetName: "Docs",
        x: 100,
        y: 20,
        button: "left",
      }),
      execute: async () => {
        allowDispatched += 1;
        return { success: true };
      },
    });
    assert.equal(allowObsCalls, 2);
    assert.equal(allowRes.status, "cancelled");
    assert.equal(allowRes.reason, "control_changed");
    assert.equal(allowDispatched, 0);

    // 3. Icon-only button click requires confirmation and dispatches 0 actions when declined
    const loopIcon = new SkydiveAgentLoop();
    let iconDispatched = 0;
    let sawIconConfirm = false;
    const iconRes = await loopIcon.run({
      goal: "click icon",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        hwnd: "700",
        windowTitle: "App",
        processName: "app",
        sensitiveContext: false,
        elements: [{ id: 3, type: "Button", name: "...", cx: 40, cy: 40 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => ({
        action: "click",
        elementId: 3,
        x: 40,
        y: 40,
        thought: "Click harmless icon",
      }),
      execute: async () => {
        iconDispatched += 1;
        return { success: true };
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          sawIconConfirm = true;
          assert.equal(loopIcon.confirmStep(false, { runId: u.runId, step: u.step }), true);
          assert.equal(loopIcon.confirmStep(true, { runId: u.runId, step: u.step }), false);
        }
      },
    });
    assert.equal(sawIconConfirm, true);
    assert.equal(iconRes.status, "cancelled");
    assert.equal(iconDispatched, 0);
  });

  test("Stage 3: rejects immediate done on single-step mutating task but allows read-only goal", async () => {
    const loop = new SkydiveAgentLoop();
    const updates = [];
    const seenHistories = [];

    const mutatingRes = await loop.run({
      goal: "click the save button",
      agentMode: "active",
      maxSteps: 2,
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        hwnd: "100",
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "Save", cx: 20, cy: 20 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async ({ history }) => {
        seenHistories.push(history.slice());
        return { action: "done", summary: "Claimed done without acting" };
      },
      onUpdate: (u) => updates.push(u),
    });

    assert.equal(mutatingRes.status, "failed");
    assert.equal(mutatingRes.reason, "missing_completion_evidence");
    assert.ok(
      updates.some(
        (u) => u.status === "recovering" && u.recoveryReason === "missing_completion_evidence"
      )
    );
    assert.ok(
      seenHistories[1]?.some((h) =>
        h.summary.includes("Cannot complete task without verified execution evidence on the target.")
      )
    );

    const readOnlyRes = await loop.run({
      goal: "check the save button status",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        hwnd: "100",
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "Save", cx: 20, cy: 20 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      plan: async () => ({ action: "done", summary: "Save button is visible" }),
    });
    assert.equal(readOnlyRes.status, "done");
  });

  test("Stage 3: fast-path shortcuts verify post-action state instead of blindly returning done on dispatch", async () => {
    // 1. open_app fast-path where window never switches to notepad -> failed (wrong_window)
    const openFailLoop = new SkydiveAgentLoop({
      executeCommand: async () => ({ success: true }),
    });
    const openFailRes = await openFailLoop.run({
      goal: "open notepad",
      agentMode: "active",
      observe: async () => ({
        hwnd: "10",
        windowTitle: "Desktop",
        processName: "explorer",
        sensitiveContext: false,
        elements: [],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          openFailLoop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });
    assert.notEqual(openFailRes.status, "done");
    assert.equal(openFailRes.status, "failed");
    assert.equal(openFailRes.verificationStatus, "no_effect");

    // 2. type_text fast-path where typed text never appears -> failed (no_effect)
    const typeFailLoop = new SkydiveAgentLoop({
      executeCommand: async () => ({ success: true }),
    });
    const typeFailRes = await typeFailLoop.run({
      goal: "type: hello world",
      agentMode: "active",
      observe: async () => ({
        hwnd: "20",
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [],
        ocrText: "",
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          typeFailLoop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });
    assert.notEqual(typeFailRes.status, "done");
    assert.equal(typeFailRes.status, "failed");
    assert.equal(typeFailRes.verificationStatus, "no_effect");

    // 3. type_text fast-path where typed text appears in OCR -> done
    let typeDispatched = false;
    const typeOkLoop = new SkydiveAgentLoop({
      executeCommand: async () => {
        typeDispatched = true;
        return { success: true };
      },
    });
    const typeOkRes = await typeOkLoop.run({
      goal: "type: hello world",
      agentMode: "active",
      observe: async () => ({
        hwnd: "20",
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [],
        ocrText: typeDispatched ? "hello world" : "",
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
      }),
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          typeOkLoop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });
    assert.equal(typeOkRes.status, "done");
    assert.equal(typeOkRes.verificationStatus, "verified");

    // 4. open_app fast-path where post-action readback throws -> unknown_outcome (not done)
    let openObsCalls = 0;
    const openUnknownLoop = new SkydiveAgentLoop({
      executeCommand: async () => ({ success: true }),
    });
    const openUnknownRes = await openUnknownLoop.run({
      goal: "open notepad",
      agentMode: "active",
      observe: async () => {
        openObsCalls += 1;
        if (openObsCalls <= 2) {
          return {
            hwnd: "10",
            windowTitle: "Desktop",
            processName: "explorer",
            sensitiveContext: false,
            elements: [],
            screenshotBase64: "",
            screenWidth: 1280,
            screenHeight: 720,
          };
        }
        throw new Error("Readback unavailable");
      },
      onUpdate: (u) => {
        if (u.status === "confirm_required") {
          openUnknownLoop.confirmStep(true, { runId: u.runId, step: u.step });
        }
      },
    });
    assert.notEqual(openUnknownRes.status, "done");
    assert.equal(openUnknownRes.status, "failed");
    assert.equal(openUnknownRes.verificationStatus, "unknown");
  });

  test("Stage 3: verifyPostActionEffect rejects unrelated OCR jitter, hwnd drift, and missing typed text", () => {
    const baseObs = {
      hwnd: "100",
      windowTitle: "Editor",
      processName: "notepad",
      ocrText: "Line 1",
      elements: [{ id: 1, type: "Button", name: "Save", value: "" }],
    };

    // Unrelated OCR change on click without expectedEffect -> no_effect
    const clickOcrJitter = verifyPostActionEffect({
      action: { action: "click", elementId: 1 },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs, ocrText: "Line 1\n12:01 PM" },
      execResult: { success: true },
    });
    assert.equal(clickOcrJitter.verificationStatus, "no_effect");

    // Click with expectedEffect matching vs missing
    const clickExpectedMissing = verifyPostActionEffect({
      action: { action: "click", elementId: 1, expectedEffect: "Save As dialog" },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs, windowTitle: "Unrelated Popup" },
      execResult: { success: true },
    });
    assert.equal(clickExpectedMissing.verificationStatus, "no_effect");

    const clickExpectedMatched = verifyPostActionEffect({
      action: { action: "click", elementId: 1, expectedEffect: "Save As dialog" },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs, windowTitle: "Save As dialog" },
      execResult: { success: true },
    });
    assert.equal(clickExpectedMatched.verificationStatus, "verified");

    // hwnd changed on click -> wrong_window
    const clickWrongHwnd = verifyPostActionEffect({
      action: { action: "click", elementId: 1 },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs, hwnd: "999", windowTitle: "Other" },
      execResult: { success: true },
      expectedTargetHwnd: "100",
    });
    assert.equal(clickWrongHwnd.verificationStatus, "wrong_window");

    // expectedProcessName mismatch -> wrong_window
    const wrongProc = verifyPostActionEffect({
      action: { action: "click", elementId: 1, expectedProcessName: "chrome" },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs, windowTitle: "Changed" },
      execResult: { success: true },
      expectedProcessName: "chrome",
    });
    assert.equal(wrongProc.verificationStatus, "wrong_window");

    // type with unrelated title/OCR change -> no_effect
    const typeUnrelated = verifyPostActionEffect({
      action: { action: "type", text: "secret-note" },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs, windowTitle: "Editor *", ocrText: "12:02 PM" },
      execResult: { success: true },
    });
    assert.equal(typeUnrelated.verificationStatus, "no_effect");

    // type with readbackText -> verified
    const typeReadback = verifyPostActionEffect({
      action: { action: "type", text: "secret-note" },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs, readbackText: "secret-note" },
      execResult: { success: true },
    });
    assert.equal(typeReadback.verificationStatus, "verified");

    // scroll with OCR delta -> verified; without delta -> no_effect
    const scrollNoDelta = verifyPostActionEffect({
      action: { action: "scroll", direction: "down", amount: 3 },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs },
      execResult: { success: true },
    });
    assert.equal(scrollNoDelta.verificationStatus, "no_effect");

    const scrollWithDelta = verifyPostActionEffect({
      action: { action: "scroll", direction: "down", amount: 3 },
      beforeObservation: baseObs,
      afterObservation: { ...baseObs, ocrText: "Line 20" },
      execResult: { success: true },
    });
    assert.equal(scrollWithDelta.verificationStatus, "verified");
  });

  test("requires new text for typing, a distinct submission result, and reconciliation of partial dispatch", () => {
    const { verifyPostActionEffect } = require("../../../src/helpers/agent/agent-loop");
    const before = {
      hwnd: "100", processName: "editor", windowTitle: "Draft",
      ocrText: "Existing draft", elements: [{ id: 1, value: "Old value" }],
    };
    const check = (action, after, execResult = { success: true }) =>
      verifyPostActionEffect({ action, execResult, beforeObservation: before, afterObservation: after }).verificationStatus;
    const submit = { action: "type", text: "Existing draft", pressEnter: true, expectedEffect: "Message sent" };
    assert.equal(check(submit, before), "unknown");
    assert.equal(check(submit, { ...before, windowTitle: "Message sent" }), "verified");
    assert.equal(check(submit, before, { success: false, dispatched: true }), "unknown");
    assert.equal(check({ action: "type", text: "New draft" }, {
      ...before, elements: [{ id: 1, value: "Unrelated new value" }],
    }), "no_effect");
  });

  test("an unanswered cloud prompt expires and a mismatched request ID cannot approve it", async () => {
    const loop = new SkydiveAgentLoop();
    let prompted = false;
    const result = await loop.run({
      goal: "Inspect the fixture editor",
      agentMode: "tutor",
      vlmEndpoint: "https://fixture.invalid/v1",
      vlmModel: "fixture",
      cloudConsentTimeoutMs: 25,
      observe: async () => ({ hwnd: "42", processName: "fixture", windowTitle: "Editor" }),
      plan: async () => assert.fail("Unapproved cloud request reached planning"),
      onUpdate: (event) => {
        if (event.status !== "cloud_consent_required") return;
        prompted = true;
        assert.ok(event.requestId);
        assert.equal(loop.confirmCloudConsent(true, { runId: event.runId, requestId: "old" }), false);
      },
    });
    assert.equal(prompted, true);
    assert.equal(result.status, "cancelled");
  });
});
