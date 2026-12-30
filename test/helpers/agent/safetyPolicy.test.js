const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const {
  evaluateActionSafety,
  evaluateCommandSafety,
  requiresAffirmativeApproval,
} = require("../../../src/helpers/agent/safety-policy");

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

  test("evaluateCommandSafety blocks on sensitiveContext, uiaUnavailable, or blocked match", () => {
    assert.equal(
      evaluateCommandSafety({ commandId: "next_tab" }, { sensitiveContext: true }).decision,
      "block"
    );
    assert.equal(
      evaluateCommandSafety({ commandId: "copy" }, { uiaUnavailable: true }).decision,
      "block"
    );
    assert.equal(
      evaluateCommandSafety({ blocked: true, reason: "Prohibited" }, { sensitiveContext: false })
        .decision,
      "block"
    );
  });

  test("evaluateCommandSafety requires confirm for consequential commands", () => {
    for (const match of [
      { commandId: "open_app", params: { appKey: "chrome" } },
      { commandId: "close_tab", params: {} },
      { commandId: "type_text", params: { text: "hello" } },
      { commandId: "press", params: { key: "enter" } },
    ]) {
      const res = evaluateCommandSafety(match, { sensitiveContext: false });
      assert.equal(res.decision, "confirm", `expected confirm for ${match.commandId}`);
    }
  });

  test("evaluateCommandSafety allows safe non-destructive commands", () => {
    for (const commandId of [
      "next_tab",
      "previous_tab",
      "volume",
      "media",
      "copy",
      "select_all",
      "minimize",
      "maximize",
      "snap",
      "show_desktop",
    ]) {
      const res = evaluateCommandSafety({ commandId, params: {} }, { sensitiveContext: false });
      assert.equal(res.decision, "allow", `expected allow for ${commandId}`);
    }

    const escRes = evaluateCommandSafety(
      { commandId: "press", params: { key: "escape" } },
      { sensitiveContext: false }
    );
    assert.equal(escRes.decision, "allow");
  });

  test("classifies consequential click, launch_app, and hotkey actions via shared requiresAffirmativeApproval", () => {
    for (const label of [
      "Send",
      "Delete",
      "Submit",
      "Confirm",
      "Pay Now",
      "Checkout",
      "Save",
      "Uninstall",
    ]) {
      const clickByTarget = { action: "click", x: 10, y: 10, targetName: label };
      assert.equal(requiresAffirmativeApproval(clickByTarget, {}), true, `targetName=${label}`);
      assert.equal(
        evaluateActionSafety(clickByTarget, { sensitiveContext: false }, { agentMode: "active" })
          .decision,
        "confirm"
      );

      const clickByElement = { action: "click", elementId: 7, x: 10, y: 10 };
      const obs = { sensitiveContext: false, elements: [{ id: 7, name: label }] };
      assert.equal(requiresAffirmativeApproval(clickByElement, obs), true, `element=${label}`);
      assert.equal(
        evaluateActionSafety(clickByElement, obs, { agentMode: "active" }).decision,
        "confirm"
      );
    }

    const clickByThought = {
      action: "click",
      x: 10,
      y: 10,
      targetName: "Primary Button",
      thought: "Click to deploy to production",
    };
    assert.equal(
      evaluateActionSafety(clickByThought, { sensitiveContext: false }, { agentMode: "active" })
        .decision,
      "confirm"
    );

    const benignObs = {
      sensitiveContext: false,
      elements: [{ id: 1, type: "TabItem", name: "Next Tab", x: 0, y: 0, width: 40, height: 20 }],
    };
    const benignClick = { action: "click", x: 10, y: 10, targetName: "Next Tab" };
    assert.equal(requiresAffirmativeApproval(benignClick, benignObs), false);
    assert.equal(
      evaluateActionSafety(benignClick, benignObs, { agentMode: "active" }).decision,
      "allow"
    );

    const launchApp = { action: "launch_app", appName: "notepad" };
    assert.equal(requiresAffirmativeApproval(launchApp, {}), true);
    assert.equal(
      evaluateActionSafety(launchApp, { sensitiveContext: false }, { agentMode: "active" })
        .decision,
      "confirm"
    );

    const openAppCmd = { commandId: "open_app", params: { appKey: "notepad" } };
    assert.equal(requiresAffirmativeApproval(openAppCmd, {}), true);
    assert.equal(
      evaluateCommandSafety(openAppCmd, { sensitiveContext: false }, { agentMode: "tutor" })
        .decision,
      "tutor_highlight"
    );
  });

  test("Stage 2: requires confirmation for icon-only, empty-name, localized, or unresolved click controls", () => {
    const expectedReason =
      "Action effect on target control cannot be verified as non-mutating; confirm before clicking.";

    // Icon-only / empty-name / non-descriptive button controls
    for (const name of ["", "   ", "...", "×", "🔥", "Enviar", "Guardar", "Primary Action"]) {
      const obs = {
        sensitiveContext: false,
        elements: [{ id: 10, type: "Button", name, x: 10, y: 10, width: 30, height: 30 }],
      };
      const click = {
        action: "click",
        elementId: 10,
        x: 20,
        y: 20,
        thought: "Click to continue safely",
      };
      const res = evaluateActionSafety(click, obs, { agentMode: "active" });
      assert.equal(res.decision, "confirm", `expected confirm for button name="${name}"`);
      assert.equal(res.reason, expectedReason);
    }

    // Unresolved coordinates without a benign UIA control
    const unresolvedClick = {
      action: "click",
      x: 250,
      y: 350,
      targetName: "Next Tab",
      thought: "Click next tab",
    };
    const unresolvedRes = evaluateActionSafety(
      unresolvedClick,
      { sensitiveContext: false, elements: [] },
      { agentMode: "active" }
    );
    assert.equal(unresolvedRes.decision, "confirm");
    assert.equal(unresolvedRes.reason, expectedReason);

    // Safe UIA roles and known benign labels are allowed when resolved
    for (const el of [
      { id: 1, type: "Edit", name: "", x: 0, y: 0, width: 100, height: 24 },
      { id: 2, type: "TabItem", name: "Inbox", x: 0, y: 0, width: 80, height: 24 },
      { id: 3, type: "ScrollBar", name: "Vertical", x: 0, y: 0, width: 16, height: 200 },
      { id: 4, type: "Button", name: "Cancel", x: 0, y: 0, width: 60, height: 24 },
      { id: 5, type: "Button", name: "Back", x: 0, y: 0, width: 60, height: 24 },
    ]) {
      const obs = { sensitiveContext: false, elements: [el] };
      const res = evaluateActionSafety(
        { action: "click", elementId: el.id, x: 10, y: 10 },
        obs,
        { agentMode: "active" }
      );
      assert.equal(res.decision, "allow", `expected allow for ${el.type}:${el.name}`);
    }

    // Close is consequential even if on a Button
    const closeBtnObs = {
      sensitiveContext: false,
      elements: [{ id: 6, type: "Button", name: "Close", x: 0, y: 0, width: 24, height: 24 }],
    };
    assert.equal(
      evaluateActionSafety({ action: "click", elementId: 6 }, closeBtnObs, { agentMode: "active" })
        .decision,
      "confirm"
    );

    // Null/missing observation is blocked
    assert.equal(
      evaluateActionSafety({ action: "click", elementId: 1 }, null, { agentMode: "active" }).decision,
      "block"
    );
  });
});
