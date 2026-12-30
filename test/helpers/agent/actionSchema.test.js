const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { validateAndResolveAction, extractJsonObject } = require("../../../src/helpers/agent/action-schema");

describe("action-schema", () => {
  test("extracts JSON inside markdown code fences", () => {
    const parsed = extractJsonObject('```json\n{"action":"done","summary":"ok"}\n```');
    assert.deepEqual(parsed, { action: "done", summary: "ok" });
  });

  test("resolves UIA elementId into exact screen coordinates", () => {
    const elements = [{ id: 3, name: "Save", isPassword: false, cx: 420, cy: 180 }];
    const res = validateAndResolveAction({ action: "click", elementId: 3 }, elements);
    assert.equal(res.x, 420);
    assert.equal(res.y, 180);
    assert.equal(res.targetName, "Save");
  });

  test("allows multi-monitor negative coordinates within [-16384, 16384]", () => {
    const leftMonitor = validateAndResolveAction({ action: "click", x: -1200, y: -300 });
    assert.equal(leftMonitor.x, -1200);
    assert.equal(leftMonitor.y, -300);

    const minBound = validateAndResolveAction({ action: "click", x: -16384, y: -16384 });
    assert.equal(minBound.x, -16384);
    assert.equal(minBound.y, -16384);

    const maxBound = validateAndResolveAction({ action: "click", x: 16384, y: 16384 });
    assert.equal(maxBound.x, 16384);
    assert.equal(maxBound.y, 16384);
  });

  test("rejects unknown actions or out-of-range coordinates", () => {
    assert.throws(() => validateAndResolveAction({ action: "run_shell", cmd: "rm -rf" }));
    assert.throws(() => validateAndResolveAction({ action: "click", x: -16385, y: 50 }));
    assert.throws(() => validateAndResolveAction({ action: "click", x: 50, y: 16385 }));
  });

  test("preserves UIA element targetBounds and falls back to 48x32 box for raw coordinates", () => {
    const elementsWithExplicitBounds = [
      { id: 1, name: "Submit", isPassword: false, cx: 420, cy: 180, x: 380, y: 165, width: 80, height: 30 },
      { id: 2, name: "Cancel", isPassword: false, cx: 200, cy: 100, width: 60, height: 24 },
      { id: 3, name: "NoSize", isPassword: false, cx: 100, cy: 50 },
    ];

    const explicit = validateAndResolveAction({ action: "click", elementId: 1 }, elementsWithExplicitBounds);
    assert.deepEqual(explicit.targetBounds, { x: 380, y: 165, width: 80, height: 30 });

    const centeredFromSize = validateAndResolveAction({ action: "click", elementId: 2 }, elementsWithExplicitBounds);
    assert.deepEqual(centeredFromSize.targetBounds, { x: 170, y: 88, width: 60, height: 24 });

    const elementWithoutSize = validateAndResolveAction({ action: "click", elementId: 3 }, elementsWithExplicitBounds);
    assert.deepEqual(elementWithoutSize.targetBounds, { x: 76, y: 34, width: 48, height: 32 });

    const rawCoords = validateAndResolveAction({ action: "click", x: 300, y: 200 });
    assert.deepEqual(rawCoords.targetBounds, { x: 276, y: 184, width: 48, height: 32 });
  });

  test("preserves stepCompleted, expectedEffect, expectedProcessName, expectedWindowTitle, and done evidence", () => {
    const clickAction = validateAndResolveAction(
      JSON.stringify({
        action: "click",
        x: 100,
        y: 200,
        stepCompleted: true,
        expectedEffect: "  Save dialog opens  ",
        expectedProcessName: "  NotePad  ",
        expectedWindowTitle: "  Save As  ",
      })
    );
    assert.equal(clickAction.stepCompleted, true);
    assert.equal(clickAction.expectedEffect, "Save dialog opens");
    assert.equal(clickAction.expectedProcessName, "notepad");
    assert.equal(clickAction.expectedWindowTitle, "Save As");

    const launchAction = validateAndResolveAction({
      action: "launch_app",
      appName: "Calculator",
      stepCompleted: 1,
      expectedProcessName: "Calc",
    });
    assert.equal(launchAction.stepCompleted, true);
    assert.equal(launchAction.expectedProcessName, "calc");
    assert.equal(launchAction.expectedEffect, "");
    assert.equal(launchAction.expectedWindowTitle, "");

    const doneAction = validateAndResolveAction({
      action: "done",
      summary: "All done",
      evidence: "Window title changed to Saved",
    });
    assert.equal(doneAction.evidence, "Window title changed to Saved");
    assert.equal(doneAction.stepCompleted, false);
  });
});
