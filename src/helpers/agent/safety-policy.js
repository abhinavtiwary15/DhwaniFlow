const { requiresConfirmation } = require("../commands/safety");

const DESTRUCTIVE_KEY_COMBOS = [
  ["alt", "f4"],
  ["ctrl", "alt", "delete"],
  ["win", "l"],
  ["shift", "delete"],
];

const CONSEQUENTIAL_COMMANDS = new Set(["open_app", "close_tab", "type_text"]);

const SAFE_COMMANDS = new Set([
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
]);

function isBlockedObservation(observation) {
  return Boolean(observation?.sensitiveContext || observation?.uiaUnavailable);
}

function isDestructiveHotkey(keys = []) {
  const normalized = keys.map((k) => k.toLowerCase());
  return DESTRUCTIVE_KEY_COMBOS.some((combo) =>
    combo.every((reqKey) => normalized.includes(reqKey))
  );
}

function evaluateActionSafety(action, observation, { agentMode = "tutor" } = {}) {
  if (isBlockedObservation(observation)) {
    return {
      decision: "block",
      reason: "Sensitive window detected (password manager, lock screen, or UAC). Agent paused.",
    };
  }

  if (action.action === "done" || action.action === "fail" || action.action === "wait") {
    return { decision: "allow", reason: "Non-mutating control action" };
  }

  if (agentMode === "tutor") {
    return {
      decision: "tutor_highlight",
      reason: "Read-only Tutor mode: highlighting suggested action without executing input.",
    };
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

  if (action.action === "type" && action.pressEnter) {
    return {
      decision: "confirm",
      reason: "Typing with automatic Enter submission requires confirmation.",
    };
  }

  return { decision: "allow", reason: "Allowed in active control mode" };
}

/**
 * Evaluates a deterministic voice command match against the shared safety policy.
 *
 * @param {object} commandMatch - Parsed command object from parseCommand().
 * @param {object} [observation] - Current UI/system observation.
 * @param {object} [options] - Optional policy options.
 * @returns {{ decision: "block" | "confirm" | "allow", reason: string }}
 */
function evaluateCommandSafety(commandMatch, observation, _options = {}) {
  if (isBlockedObservation(observation)) {
    return {
      decision: "block",
      reason: "Sensitive window detected (password manager, lock screen, or UAC). Command blocked.",
    };
  }

  if (!commandMatch || commandMatch.blocked) {
    return {
      decision: "block",
      reason: commandMatch?.reason || "Blocked command.",
    };
  }

  if (commandMatch.unknown) {
    return {
      decision: "block",
      reason: "Unknown command.",
    };
  }

  const commandId = commandMatch.commandId;
  const params = commandMatch.params || {};
  const isPressEnter =
    commandId === "press" && String(params.key || "").toLowerCase() === "enter";

  if (
    CONSEQUENTIAL_COMMANDS.has(commandId) ||
    isPressEnter ||
    requiresConfirmation(commandId, params)
  ) {
    return {
      decision: "confirm",
      reason: `Command "${commandId}" requires confirmation before execution.`,
    };
  }

  if (SAFE_COMMANDS.has(commandId)) {
    return { decision: "allow", reason: "Safe non-destructive command" };
  }

  return { decision: "allow", reason: "Allowed non-consequential command" };
}

module.exports = {
  evaluateActionSafety,
  evaluateCommandSafety,
  isDestructiveHotkey,
};
