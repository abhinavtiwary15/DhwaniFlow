const ALLOWED_ACTIONS = new Set([
  "click",
  "type",
  "hotkey",
  "scroll",
  "launch_app",
  "wait",
  "done",
  "fail",
]);

function extractJsonObject(rawText) {
  if (typeof rawText !== "string") throw new Error("VLM response is not text");
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error("No JSON action object found in VLM response");
  }
  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
}

function validateAndResolveAction(rawAction, elements = []) {
  const obj = typeof rawAction === "string" ? extractJsonObject(rawAction) : rawAction;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("Action must be an object");
  }

  const action = String(obj.action || "").trim().toLowerCase();
  if (!ALLOWED_ACTIONS.has(action)) {
    throw new Error(`Unsupported agent action: ${action}`);
  }

  const thought = typeof obj.thought === "string" ? obj.thought.slice(0, 400) : "";
  const commonMeta = {
    stepCompleted: Boolean(obj.stepCompleted),
    expectedEffect:
      typeof obj.expectedEffect === "string" ? obj.expectedEffect.trim().slice(0, 200) : "",
    expectedProcessName:
      typeof obj.expectedProcessName === "string"
        ? obj.expectedProcessName.trim().toLowerCase().slice(0, 64)
        : "",
    expectedWindowTitle:
      typeof obj.expectedWindowTitle === "string"
        ? obj.expectedWindowTitle.trim().slice(0, 200)
        : "",
  };

  if (action === "click") {
    let x = obj.x;
    let y = obj.y;
    let targetElement = null;
    if (Number.isInteger(obj.elementId)) {
      targetElement = elements.find((el) => el.id === obj.elementId) || null;
      if (!targetElement) {
        throw new Error(`Element #${obj.elementId} not found in UIA tree`);
      }
      x = targetElement.cx;
      y = targetElement.cy;
    }
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < -16384 ||
      y < -16384 ||
      x > 16384 ||
      y > 16384
    ) {
      throw new Error("Click action requires valid elementId or (x, y) coordinates");
    }
    const button = ["left", "right", "double"].includes(obj.button) ? obj.button : "left";
    const hasElementBounds =
      targetElement &&
      Number.isFinite(targetElement.width) &&
      targetElement.width > 0 &&
      Number.isFinite(targetElement.height) &&
      targetElement.height > 0;
    const targetBounds = hasElementBounds
      ? {
          x: Math.round(targetElement.x ?? (x - targetElement.width / 2)),
          y: Math.round(targetElement.y ?? (y - targetElement.height / 2)),
          width: Math.round(targetElement.width),
          height: Math.round(targetElement.height),
        }
      : {
          x: Math.round(x - 24),
          y: Math.round(y - 16),
          width: 48,
          height: 32,
        };
    return {
      action: "click",
      thought,
      ...commonMeta,
      elementId: targetElement?.id ?? null,
      targetName: targetElement?.name || "",
      isPasswordTarget: Boolean(targetElement?.isPassword),
      x: Math.round(x),
      y: Math.round(y),
      targetBounds,
      button,
    };
  }

  if (action === "type") {
    if (typeof obj.text !== "string" || !obj.text.length || obj.text.length > 4000) {
      throw new Error("Type action requires non-empty text <= 4000 chars");
    }
    const editor = Number.isInteger(obj.elementId)
      ? elements.find((element) => element.id === obj.elementId)
      : null;
    if (Number.isInteger(obj.elementId) && !editor) throw new Error("Requested editor was not observed");
    return {
      action: "type",
      thought,
      ...commonMeta,
      text: obj.text,
      pressEnter: Boolean(obj.pressEnter),
      ...(editor ? {
        elementId: editor.id,
        targetName: editor.name || "",
        isPasswordTarget: Boolean(editor.isPassword),
      } : {}),
    };
  }

  if (action === "hotkey") {
    if (!Array.isArray(obj.keys) || obj.keys.length === 0 || obj.keys.length > 4) {
      throw new Error("Hotkey action requires 1-4 keys");
    }
    const keys = obj.keys.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
    if (!keys.length) throw new Error("Hotkey keys cannot be empty");
    return { action: "hotkey", thought, ...commonMeta, keys };
  }

  if (action === "scroll") {
    const direction = obj.direction === "up" ? "up" : "down";
    const amount = Number.isInteger(obj.amount) ? Math.max(1, Math.min(10, obj.amount)) : 3;
    return { action: "scroll", thought, ...commonMeta, direction, amount };
  }

  if (action === "launch_app") {
    if (typeof obj.appName !== "string" || !obj.appName.trim() || obj.appName.length > 64) {
      throw new Error("launch_app requires a valid appName");
    }
    return { action: "launch_app", thought, ...commonMeta, appName: obj.appName.trim().toLowerCase() };
  }

  if (action === "wait") {
    const ms = Number.isFinite(obj.ms) ? Math.max(100, Math.min(5000, Math.round(obj.ms))) : 1000;
    return { action: "wait", thought, ...commonMeta, ms };
  }

  if (action === "done") {
    return {
      action: "done",
      thought,
      ...commonMeta,
      summary: typeof obj.summary === "string" ? obj.summary.slice(0, 500) : "Task completed.",
      evidence: typeof obj.evidence === "string" ? obj.evidence.slice(0, 300) : "",
    };
  }

  return {
    action: "fail",
    thought,
    ...commonMeta,
    reason: typeof obj.reason === "string" ? obj.reason.slice(0, 500) : "Task could not be completed.",
  };
}

module.exports = {
  ALLOWED_ACTIONS,
  extractJsonObject,
  validateAndResolveAction,
};
