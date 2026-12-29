const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { SkydiveAgentLoop, executeAgentAction } = require("../../../src/helpers/agent/agent-loop");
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
    let obsCalls = 0;
    let capturedHistory = null;

    const result = await loop.run({
      goal: "click save then finish",
      agentMode: "active",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => {
        obsCalls += 1;
        return {
          windowTitle: obsCalls >= 2 ? "Editor - Saved" : "Editor",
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
          return { action: "click", elementId: 1, targetName: "Save", x: 50, y: 60, button: "left" };
        }
        capturedHistory = history.slice();
        return { action: "done", summary: "Saved file" };
      },
      execute: async () => ({ success: true }),
    });

    assert.equal(result.status, "done");
    assert.equal(result.summary, "Saved file");
    assert.equal(result.steps, 1);
    assert.equal(capturedHistory.length, 1);
    assert.equal(capturedHistory[0].execSuccess, true);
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
      onUpdate: (u) => updates.push(u),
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
      goal: "type secret",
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
    const run2 = loop.run({
      goal: "type hello",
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
      plan: async () => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { action: "type", text: "hello", pressEnter: true };
        }
        return { action: "done", summary: "Typed" };
      },
      execute: async () => ({ success: true }),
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
      goal: "click the submit button",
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
      goal: "click the submit button",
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
        windowTitle: stepCalls === 0 ? "Desktop" : "Untitled - Notepad",
        processName: stepCalls === 0 ? "explorer" : "notepad",
        sensitiveContext: false,
        elements:
          stepCalls === 0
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
          return { action: "click", elementId: 1, targetName: "Text Editor", x: 400, y: 300, button: "left" };
        }
        if (stepCalls === 3) {
          return { action: "type", text: "Hello team, build is green.", pressEnter: true };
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
          sawConfirmPause = true;
          assert.equal(u.action.action, "type");
          assert.equal(u.action.pressEnter, true);
          // Verify type has NOT executed before confirmation
          assert.deepEqual(executedActions, ["launch_app", "click"]);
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
      let obsCalls = 0;
      let planCalls = 0;
      const updates = [];

      const result = await loop.run({
        goal: "click save then close dialog",
        agentMode: "active",
        vlmModel: "qwen2.5vl:7b",
        observe: async () => {
          obsCalls += 1;
          return {
            windowTitle: `Window-${obsCalls}`,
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
            return { action: "click", elementId: 1, targetName: "Save", x: 50, y: 60, button: "left" };
          }
          return { action: "done", summary: "Completed both steps" };
        },
        execute: async () => ({ success: true }),
        onUpdate: (u) => updates.push(u),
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

    const result = await loop.run({
      goal: "click button and finish",
      agentMode: "active",
      screenshotBudget: 2,
      selectiveVision: true,
      observe: async (opts) => {
        observeOptsSeen.push(opts);
        const isPostVerify = opts?.includeScreenshot === false;
        return {
          windowTitle: `Win-${observeOptsSeen.length}`,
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
          return { action: "click", elementId: 1, targetName: "Ok", x: 10, y: 20, button: "left" };
        }
        return { action: "done", summary: "Done" };
      },
      execute: async () => ({ success: true }),
    });

    assert.equal(result.status, "done");
    assert.equal(result.screenshotBudgetUsed, 2);
    assert.equal(observeOptsSeen[0].screenshotBudgetRemaining, 2);
    assert.equal(observeOptsSeen[0].selectiveVision, true);
    assert.equal(observeOptsSeen[1].includeScreenshot, false);
    assert.equal(observeOptsSeen[2].screenshotBudgetRemaining, 1);
  });

  test("detects no_effect, emits recovering, enables forceVision, and passes recovery hint to VLM", async () => {
    const loop = new SkydiveAgentLoop();
    const observeOpts = [];
    const updates = [];
    let stepCalls = 0;
    let secondPlanHistory = null;

    const result = await loop.run({
      goal: "click the submit button",
      agentMode: "active",
      selectiveVision: true,
      observe: async (opts) => {
        observeOpts.push(opts);
        return {
          windowTitle: "Static Window",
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
          return { action: "click", elementId: 1, targetName: "Submit", x: 50, y: 60, button: "left" };
        }
        secondPlanHistory = history.slice();
        return { action: "done", summary: "Recovered" };
      },
      execute: async () => ({ success: true }),
      onUpdate: (u) => updates.push(u),
    });

    assert.equal(result.status, "done");
    const recoveringEvent = updates.find((u) => u.status === "recovering");
    assert.ok(recoveringEvent);
    assert.equal(recoveringEvent.recoveryAttempt, 1);
    assert.ok(Array.isArray(recoveringEvent.plan));
    assert.equal(observeOpts[0].forceVision, false);
    // Step 2 observation (index 2, after step 1 obs and post-action obs) must have forceVision: true
    assert.equal(observeOpts[2].forceVision, true);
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
      onUpdate: (u) => updates.push(u),
    });

    assert.equal(result.status, "failed");
    assert.equal(result.reason, "recovery_limit_reached");
    assert.equal(result.steps, 3);
    assert.equal(updates.filter((u) => u.status === "recovering").length, 2);
  });
});
