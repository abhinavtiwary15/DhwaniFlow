const { requiresConfirmation } = require("../commands/safety");

const DESTRUCTIVE_KEY_COMBOS = [
  ["alt", "f4"],
  ["ctrl", "alt", "delete"],
  ["win", "l"],
  ["shift", "delete"],
  ["ctrl", "w"],
  ["ctrl", "f4"],
  ["ctrl", "s"],
  ["ctrl", "enter"],
  ["enter"],
  ["return"],
];

const CONSEQUENTIAL_COMMANDS = new Set(["open_app", "close_tab", "type_text"]);

const CONSEQUENTIAL_CLICK_EFFECT_PATTERN =
  /\b(?:submit|send|delete|remove|erase|confirm|pay|purchase|checkout|transfer|publish|merge|deploy|reset|clear|format|shutdown|restart|close|exit|uninstall|save|post|reply|forward)\b/i;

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
  if (!Array.isArray(keys) || keys.length === 0) return false;
  const normalized = keys.map((k) => String(k).toLowerCase());
  return DESTRUCTIVE_KEY_COMBOS.some((combo) =>
    combo.every((reqKey) => normalized.includes(reqKey))
  );
}

function findMatchedElement(action, observation) {
  if (!action || action.elementId === undefined || action.elementId === null) {
    return null;
  }
  const elements = Array.isArray(observation?.elements) ? observation.elements : [];
  return elements.find((el) => el && el.id === action.elementId) || null;
}

function findConsequentialClickKeyword(action, observation) {
  const matchedElement = findMatchedElement(action, observation);
  const candidates = [
    action?.targetName,
    action?.thought,
    matchedElement?.name,
    matchedElement?.label,
  ];
  for (const text of candidates) {
    if (typeof text !== "string" || !text.trim()) continue;
    const match = CONSEQUENTIAL_CLICK_EFFECT_PATTERN.exec(text);
    if (match) {
      return match[0];
    }
  }
  return null;
}

function classifyConsequentialEffect(subject, observation) {
  if (!subject || typeof subject !== "object") {
    return { required: false, reason: "" };
  }

  // Command match path (voice command or fast-path command)
  if (typeof subject.commandId === "string") {
    const commandId = subject.commandId;
    const params = subject.params || {};
    const isPressEnter =
      commandId === "press" && String(params.key || "").toLowerCase() === "enter";

    if (
      CONSEQUENTIAL_COMMANDS.has(commandId) ||
      isPressEnter ||
      requiresConfirmation(commandId, params)
    ) {
      return {
        required: true,
        reason: `Command "${commandId}" requires confirmation before execution.`,
      };
    }
    return { required: false, reason: "" };
  }

  // Agent action path (VLM / background / foreground actions)
  if (subject.action === "launch_app") {
    return {
      required: true,
      reason: `Launching application "${subject.appName || "app"}" requires confirmation.`,
    };
  }

  if (subject.action === "click") {
    if (subject.isPasswordTarget) {
      return {
        required: true,
        reason: "Target element is a password field. Confirm before interacting.",
      };
    }
    const keyword = findConsequentialClickKeyword(subject, observation);
    if (keyword) {
      return {
        required: true,
        reason: `Consequential click action ("${keyword}") requires confirmation.`,
      };
    }
    return { required: false, reason: "" };
  }

  if (subject.action === "hotkey" && isDestructiveHotkey(subject.keys)) {
    return {
      required: true,
      reason: `Potentially destructive shortcut (${subject.keys.join("+")}) requires confirmation.`,
    };
  }

  if (subject.action === "type") {
    if (subject.isPasswordTarget) {
      return {
        required: true,
        reason: "Target element is a password field. Confirm before interacting.",
      };
    }
    if (subject.pressEnter) {
      return {
        required: true,
        reason: "Typing with automatic Enter submission requires confirmation.",
      };
    }
  }

  return { required: false, reason: "" };
}

function requiresAffirmativeApproval(subject, observation) {
  return classifyConsequentialEffect(subject, observation).required;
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

  const effect = classifyConsequentialEffect(action, observation);
  if (effect.required) {
    return {
      decision: "confirm",
      reason: effect.reason,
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
 * @returns {{ decision: "block" | "tutor_highlight" | "confirm" | "allow", reason: string }}
 */
function evaluateCommandSafety(commandMatch, observation, options = {}) {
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

  if (options?.agentMode === "tutor") {
    return {
      decision: "tutor_highlight",
      reason: "Read-only Tutor mode: highlighting suggested action without executing input.",
    };
  }

  const effect = classifyConsequentialEffect(commandMatch, observation);
  if (effect.required) {
    return {
      decision: "confirm",
      reason: effect.reason,
    };
  }

  if (SAFE_COMMANDS.has(commandMatch.commandId)) {
    return { decision: "allow", reason: "Safe non-destructive command" };
  }

  return { decision: "allow", reason: "Allowed non-consequential command" };
}

module.exports = {
  evaluateActionSafety,
  evaluateCommandSafety,
  isDestructiveHotkey,
  requiresAffirmativeApproval,
};
