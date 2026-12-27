const DESTRUCTIVE_KEY_COMBOS = [
  ["alt", "f4"],
  ["ctrl", "alt", "delete"],
  ["win", "l"],
  ["shift", "delete"],
];

function isDestructiveHotkey(keys = []) {
  const normalized = keys.map((k) => k.toLowerCase());
  return DESTRUCTIVE_KEY_COMBOS.some((combo) =>
    combo.every((reqKey) => normalized.includes(reqKey))
  );
}

function evaluateActionSafety(action, observation, { agentMode = "tutor" } = {}) {
  if (observation?.sensitiveContext) {
    return {
      decision: "block",
      reason: "Sensitive window detected (password manager, lock screen, or UAC). Agent paused.",
    };
  }

  if (action.action === "done" || action.action === "fail" || action.action === "wait") {
    return { decision: "allow", reason: "Non-mutating control action" };
  }

  if (action.action === "click" && action.isPasswordTarget) {
    return {
      decision: "confirm",
      reason: "Target element is a password field. Confirm before interacting.",
    };
  }

  if (action.action === "hotkey" && isDestructiveHotkey(action.keys)) {
    return {
      decision: "confirm",
      reason: `Potentially destructive shortcut (${action.keys.join("+")}) requires confirmation.`,
    };
  }

  if (agentMode === "tutor") {
    return {
      decision: "tutor_highlight",
      reason: "Read-only Tutor mode: highlighting suggested action without executing input.",
    };
  }

  return { decision: "allow", reason: "Allowed in active control mode" };
}

module.exports = {
  evaluateActionSafety,
  isDestructiveHotkey,
};
