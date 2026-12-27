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

  test("rejects unknown actions or out-of-range coordinates", () => {
    assert.throws(() => validateAndResolveAction({ action: "run_shell", cmd: "rm -rf" }));
    assert.throws(() => validateAndResolveAction({ action: "click", x: -10, y: 50 }));
  });
});
