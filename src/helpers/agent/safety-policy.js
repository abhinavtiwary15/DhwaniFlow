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

const BENIGN_CLICK_ROLES = new Set([
  "edit",
  "document",
  "tabitem",
  "scrollbar",
  "treeitem",
  "combobox",
  "listitem",
]);

const BENIGN_CLICK_LABELS = new Set([
  "back",
  "next",
  "previous",
  "prev",
  "cancel",
  "expand",
  "collapse",
  "minimize",
  "maximize",
  "restore",
  "next tab",
  "previous tab",
  "prev tab",
]);

const UNVERIFIED_CLICK_REASON =
  "Action effect on target control cannot be verified as non-mutating; confirm before clicking.";

function isBlockedObservation(observation) {
  return Boolean(!observation || observation.sensitiveContext || observation.uiaUnavailable);
}

function isDestructiveHotkey(keys = []) {
  if (!Array.isArray(keys) || keys.length === 0) return false;
  const normalized = keys.map((k) => String(k).toLowerCase());
  return DESTRUCTIVE_KEY_COMBOS.some((combo) =>
    combo.every((reqKey) => normalized.includes(reqKey))
  );
}

function getElementBounds(el) {
  if (!el || typeof el !== "object") return null;
  const src = el.bounds || el.rect || el;
  const x = Number(src.x);
  const y = Number(src.y);
  const width = Number(src.width);
  const height = Number(src.height);
  if (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return { x, y, width, height };
  }
  return null;
}

function pointInElement(el, px, py) {
  const bounds = getElementBounds(el);
  if (bounds) {
    return (
      px >= bounds.x &&
      px <= bounds.x + bounds.width &&
      py >= bounds.y &&
      py <= bounds.y + bounds.height
    );
  }
  const cx = Number(el?.cx);
  const cy = Number(el?.cy);
  if (Number.isFinite(cx) && Number.isFinite(cy)) {
    return Math.abs(px - cx) <= 4 && Math.abs(py - cy) <= 4;
  }
  return false;
}

function resolveTargetControl(action, observation) {
  if (!action || typeof action !== "object") return null;
  const elements = Array.isArray(observation?.elements) ? observation.elements : [];
  if (elements.length === 0) return null;

  if (action.elementId !== undefined && action.elementId !== null) {
    return elements.find((el) => el && el.id === action.elementId) || null;
  }

  const px = Number(action.x);
  const py = Number(action.y);
  if (Number.isFinite(px) && Number.isFinite(py)) {
    const byCoords = elements.filter((el) => el && pointInElement(el, px, py));
    return byCoords.length === 1 ? byCoords[0] : null;
  }

  if (typeof action.targetName === "string" && action.targetName.trim()) {
    const target = action.targetName.trim().toLowerCase();
    const matches = elements.filter((el) => {
        if (!el) return false;
        const name = String(el.name ?? el.label ?? "").trim().toLowerCase();
        return name.length > 0 && name === target;
    });
    return matches.length === 1 ? matches[0] : null;
  }

  return null;
}

function findConsequentialClickKeyword(action, matchedElement) {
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

function classifyClickEffect(action, observation) {
  if (action.isPasswordTarget) {
    return {
      required: true,
      reason: "Target element is a password field. Confirm before interacting.",
    };
  }

  const matchedElement = resolveTargetControl(action, observation);
  const keyword = findConsequentialClickKeyword(action, matchedElement);
  if (keyword) {
    return {
      required: true,
      reason: `Consequential click action ("${keyword}") requires confirmation.`,
    };
  }

  if (!matchedElement) {
    return {
      required: true,
      reason: UNVERIFIED_CLICK_REASON,
    };
  }

  const role = String(
    matchedElement.type || matchedElement.controlType || matchedElement.role || ""
  )
    .trim()
    .toLowerCase();

  if (matchedElement.isPassword || role === "password" || role === "passwordbox") {
    return {
      required: true,
      reason: "Target element is a password field. Confirm before interacting.",
    };
  }

  if (BENIGN_CLICK_ROLES.has(role)) {
    return { required: false, reason: "" };
  }

  const controlLabel = String(matchedElement.name ?? matchedElement.label ?? "")
    .trim()
    .toLowerCase();
  if (controlLabel && BENIGN_CLICK_LABELS.has(controlLabel)) {
    return { required: false, reason: "" };
  }

  return {
    required: true,
    reason: UNVERIFIED_CLICK_REASON,
  };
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
    return classifyClickEffect(subject, observation);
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
  getElementBounds,
  isDestructiveHotkey,
  requiresAffirmativeApproval,
  resolveTargetControl,
};
