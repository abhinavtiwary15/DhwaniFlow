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

  test("blocks any action when uiaUnavailable is true", () => {
    const activeRes = evaluateActionSafety(
      { action: "click", x: 100, y: 100 },
      { sensitiveContext: false, uiaUnavailable: true },
      { agentMode: "active" }
    );
    assert.equal(activeRes.decision, "block");

    const tutorRes = evaluateActionSafety(
      { action: "click", x: 100, y: 100 },
      { sensitiveContext: false, uiaUnavailable: true },
      { agentMode: "tutor" }
    );
    assert.equal(tutorRes.decision, "block");
  });

  test("returns tutor_highlight by default in read-only tutor mode", () => {
    const res = evaluateActionSafety(
      { action: "click", x: 100, y: 100 },
      { sensitiveContext: false },
      { agentMode: "tutor" }
    );
    assert.equal(res.decision, "tutor_highlight");
  });

  test("tutor mode always returns tutor_highlight before confirm checks for password, hotkey, or type+enter", () => {
    const pwClick = evaluateActionSafety(
      { action: "click", x: 10, y: 10, isPasswordTarget: true },
      { sensitiveContext: false },
      { agentMode: "tutor" }
    );
    assert.equal(pwClick.decision, "tutor_highlight");

    const altF4 = evaluateActionSafety(
      { action: "hotkey", keys: ["alt", "f4"] },
      { sensitiveContext: false },
      { agentMode: "tutor" }
    );
    assert.equal(altF4.decision, "tutor_highlight");

    const typeEnter = evaluateActionSafety(
      { action: "type", text: "rm -rf", pressEnter: true },
      { sensitiveContext: false },
      { agentMode: "tutor" }
    );
    assert.equal(typeEnter.decision, "tutor_highlight");

    const doneAction = evaluateActionSafety(
      { action: "done", summary: "ok" },
      { sensitiveContext: false },
      { agentMode: "tutor" }
    );
    assert.equal(doneAction.decision, "allow");
  });

  test("requires confirmation for destructive shortcuts, password targets, or type+enter in active mode", () => {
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

    const typeEnter = evaluateActionSafety(
      { action: "type", text: "hello", pressEnter: true },
      { sensitiveContext: false },
      { agentMode: "active" }
    );
    assert.equal(typeEnter.decision, "confirm");
    assert.equal(typeEnter.reason, "Typing with automatic Enter submission requires confirmation.");

    const typeNoEnter = evaluateActionSafety(
      { action: "type", text: "hello", pressEnter: false },
      { sensitiveContext: false },
      { agentMode: "active" }
    );
    assert.equal(typeNoEnter.decision, "allow");
  });
});
