const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { SkydiveAgentLoop, executeAgentAction } = require("../../../src/helpers/agent/agent-loop");
const { commandHandler } = require("../../../src/helpers/commands/handler");

describe("SkydiveAgentLoop", () => {
  test("returns tutor_suggestion without executing in default tutor mode", async () => {
    const loop = new SkydiveAgentLoop();
    let executed = false;

    const result = await loop.run({
      goal: "click the save button on screen",
      agentMode: "tutor",
      vlmModel: "qwen2.5vl:7b",
      observe: async () => ({
        windowTitle: "Editor",
        processName: "notepad",
        sensitiveContext: false,
        elements: [{ id: 1, type: "Button", name: "Save", cx: 50, cy: 60 }],
        screenshotBase64: "",
        screenWidth: 1280,
        screenHeight: 720,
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
        executed = true;
        return { success: true };
      },
    });

    assert.equal(result.status, "tutor_suggestion", `Unexpected reason: ${result.reason}`);
    assert.equal(executed, false);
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
    let confirmPromise;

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
});
