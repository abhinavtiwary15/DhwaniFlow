const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { evaluateActionSafety } = require("../../../src/helpers/agent/safety-policy");

describe("safety-policy", () => {
  test("blocks any action when sensitiveContext is true", () => {
    const res = evaluateActionSafety(
      { action: "click", x: 100, y: 100 },
      { sensitiveContext: true },
      { agentMode: "active" }
    );
    assert.equal(res.decision, "block");
  });

  test("returns tutor_highlight by default in read-only tutor mode", () => {
    const res = evaluateActionSafety(
      { action: "click", x: 100, y: 100 },
      { sensitiveContext: false },
      { agentMode: "tutor" }
    );
    assert.equal(res.decision, "tutor_highlight");
  });

  test("requires confirmation for destructive shortcuts or password targets even in active mode", () => {
    const altF4 = evaluateActionSafety(
      { action: "hotkey", keys: ["alt", "f4"] },
      { sensitiveContext: false },
      { agentMode: "active" }
    );
    assert.equal(altF4.decision, "confirm");

    const pwClick = evaluateActionSafety(
      { action: "click", x: 10, y: 10, isPasswordTarget: true },
      { sensitiveContext: false },
      { agentMode: "active" }
    );
    assert.equal(pwClick.decision, "confirm");
  });
});
