const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { SkydiveAgentLoop } = require("../../../src/helpers/agent/agent-loop");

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

  test("executes multi-step plan to completion in active mode", async () => {
    const loop = new SkydiveAgentLoop();
    let stepCalls = 0;

    const result = await loop.run({
      goal: "click save then finish",
      agentMode: "active",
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
      plan: async () => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { action: "click", elementId: 1, targetName: "Save", x: 50, y: 60, button: "left" };
        }
        return { action: "done", summary: "Saved file" };
      },
      execute: async () => ({ success: true }),
    });

    assert.equal(result.status, "done");
    assert.equal(result.summary, "Saved file");
    assert.equal(result.steps, 1);
  });
});
