const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { app, screen } = require("electron");
const { observeScreen, hwndEquals } = require("./screen-observer");
const { planNextAction } = require("./vlm-client");
const {
  evaluateActionSafety,
  evaluateCommandSafety,
  getElementBounds,
  resolveTargetControl,
} = require("./safety-policy");
const { routeDecision, resolveInferenceTarget } = require("./smart-router");
const {
  decomposeGoal,
  startNextStep,
  completeStep,
  failStep,
  summarizePlan,
} = require("./task-planner");
const { saveTaskSession } = require("./task-store");
const { executeAction } = require("../commands/executor");
const { commandHandler } = require("../commands/handler");

const MUTATING_ACTIONS = new Set(["click", "type", "launch_app", "hotkey", "scroll"]);
const READ_ONLY_GOAL_RE =
  /^\s*(read|check|observe|inspect|view|list|find|verify|look|what|where|is|are|does|count|show)\b/i;

function isReadOnlyGoal(goal) {
  return READ_ONLY_GOAL_RE.test(String(goal || ""));
}
const DEFAULT_CONFIRM_TIMEOUT_MS = 60000;
const DEFAULT_CLOUD_CONSENT_TIMEOUT_MS = 60000;

function getEndpointProvider(endpoint) {
  try {
    if (endpoint) {
      return new URL(endpoint).hostname || "cloud";
    }
  } catch {}
  return "cloud";
}

function getObservationDataScope(observation) {
  const includesScreenshot = Boolean(observation?.screenshotBase64);
  const includesOcr =
    Boolean(observation?.ocrText) ||
    (Array.isArray(observation?.ocrLines) && observation.ocrLines.length > 0);
  const includesUia =
    Array.isArray(observation?.elements) && observation.elements.length > 0;
  return {
    includesScreenshot,
    includesOcr,
    includesUia,
  };
}

function isCloudConsentValid(
  record,
  {
    runId,
    endpoint,
    provider,
    targetHwnd,
    targetProcessName,
    requestedScope,
    nowMs = Date.now(),
  } = {}
) {
  if (!record || !runId || record.runId !== runId) return false;
  if (!Number.isFinite(record.expiresAt) || nowMs >= record.expiresAt) return false;
  if ((record.endpoint || "") !== (endpoint || "")) return false;
  if ((record.provider || "") !== (provider || "")) return false;

  if (!hwndEquals(record.targetHwnd, targetHwnd)) return false;
  const recProc = String(record.targetProcessName || "").toLowerCase();
  const curProc = String(targetProcessName || "").toLowerCase();
  if (recProc !== curProc) return false;

  const approved = record.approvedScope || {};
  if (requestedScope?.includesScreenshot && !approved.includesScreenshot) return false;
  if (requestedScope?.includesOcr && !approved.includesOcr) return false;
  if (requestedScope?.includesUia && !approved.includesUia) return false;

  return true;
}

function hasTargetWindowChanged(beforeObs, afterObs) {
  if (!beforeObs || !afterObs) return true;
  if ((beforeObs.windowTitle || "") !== (afterObs.windowTitle || "")) return true;
  if ((beforeObs.processName || "") !== (afterObs.processName || "")) return true;
  if (beforeObs.processId !== afterObs.processId) return true;
  if (String(beforeObs.hwnd ?? "") !== String(afterObs.hwnd ?? "")) return true;
  for (const key of ["windowBounds", "displayBounds"]) {
    const a = beforeObs[key];
    const b = afterObs[key];
    if ((a || b) && (!a || !b || ["x", "y", "width", "height"].some((axis) => a[axis] !== b[axis]))) {
      return true;
    }
  }
  return false;
}

function buildControlKey(action, resolvedEl) {
  if (resolvedEl) {
    const idPart =
      resolvedEl.id !== undefined && resolvedEl.id !== null ? String(resolvedEl.id) : "";
    const rolePart = String(
      resolvedEl.type || resolvedEl.controlType || resolvedEl.role || ""
    )
      .trim()
      .toLowerCase();
    const namePart = String(resolvedEl.name ?? resolvedEl.label ?? "").trim();
    return `${idPart}:${rolePart}:${namePart}`;
  }
  if (action?.elementId !== undefined && action?.elementId !== null) {
    return String(action.elementId);
  }
  if (typeof action?.targetName === "string" && action.targetName.trim()) {
    return action.targetName.trim();
  }
  return "";
}

function buildApprovalBinding({ runId, step, action, observation }) {
  const resolvedEl = resolveTargetControl(action, observation);
  return {
    runId,
    step,
    actionId: action?.actionId || crypto.randomUUID(),
    targetHwnd: observation?.hwnd ?? null,
    targetProcessName: observation?.processName || "",
    targetWindowTitle: observation?.windowTitle || "",
    controlKey: buildControlKey(action, resolvedEl),
    recipient: action?.recipient || resolvedEl?.recipient || observation?.recipient || "",
    text: action?.text || "",
  };
}

function hasElementMoved(beforeEl, afterEl) {
  if (
    Number.isFinite(Number(beforeEl.cx)) &&
    Number.isFinite(Number(afterEl.cx)) &&
    (Number(beforeEl.cx) !== Number(afterEl.cx) || Number(beforeEl.cy) !== Number(afterEl.cy))
  ) {
    return true;
  }
  const b = getElementBounds(beforeEl);
  const a = getElementBounds(afterEl);
  if (b && a) {
    return b.x !== a.x || b.y !== a.y || b.width !== a.width || b.height !== a.height;
  }
  return false;
}

function revalidateBeforeDispatch(beforeObs, afterObs, action = null, binding = null) {
  if (!afterObs || afterObs.sensitiveContext || afterObs.uiaUnavailable || afterObs.privacyRedacted) {
    return {
      ok: false,
      status: "blocked",
      reason: "sensitive_context",
      message: "Sensitive window detected or UIA unavailable during pre-dispatch revalidation.",
    };
  }
  if (hasTargetWindowChanged(beforeObs, afterObs)) {
    return {
      ok: false,
      status: "cancelled",
      reason: "target_changed",
      message: "Target window changed after confirmation; action aborted.",
    };
  }

  const boundRecipient = binding?.recipient || action?.recipient || beforeObs?.recipient || "";
  const currentRecipient = afterObs?.recipient || "";
  if (action?.action !== "click" && boundRecipient && boundRecipient !== currentRecipient) {
    return {
      ok: false,
      status: "cancelled",
      reason: "target_changed",
      message: "Target recipient changed before dispatch; action aborted.",
    };
  }

  const focusDirected = action?.action === "type" || action?.action === "hotkey";
  if (focusDirected && !afterObs.targetDirected &&
      (Object.hasOwn(beforeObs, "focusedControlId") || Object.hasOwn(afterObs, "focusedControlId")) &&
      (!beforeObs.focusedControlId || beforeObs.focusedControlId !== afterObs.focusedControlId)) {
    return {
      ok: false,
      status: "cancelled",
      reason: "control_changed",
      message: "Focused control could not be verified before dispatch.",
    };
  }

  if (action?.action === "click") {
    const rect = afterObs.windowBounds;
    if (rect && Number.isFinite(action.x) && Number.isFinite(action.y) &&
        (action.x < rect.x || action.x >= rect.x + rect.width ||
         action.y < rect.y || action.y >= rect.y + rect.height)) {
      return {
        ok: false,
        status: "cancelled",
        reason: "control_changed",
        message: "Click coordinates are outside the authorized window.",
      };
    }
    const beforeEl = resolveTargetControl(action, beforeObs);
    if (beforeObs.processId && !beforeEl) {
      return {
        ok: false,
        status: "cancelled",
        reason: "control_changed",
        message: "The target does not resolve to one live control. Use Guide or select it manually.",
      };
    }
    const hasBoundControl =
      Boolean(beforeEl) ||
      (action.elementId !== undefined && action.elementId !== null) ||
      Boolean(binding?.controlKey);

    if (hasBoundControl) {
      const afterEl = resolveTargetControl(action, afterObs);
      if (!afterEl) {
        return {
          ok: false,
          status: "cancelled",
          reason: "control_changed",
          message: "Target control disappeared before dispatch; action aborted.",
        };
      }
      if (beforeEl) {
        const beforeName = String(beforeEl.name ?? beforeEl.label ?? "");
        const afterName = String(afterEl.name ?? afterEl.label ?? "");
        const beforeRole = String(
          beforeEl.type || beforeEl.controlType || beforeEl.role || ""
        ).toLowerCase();
        const afterRole = String(
          afterEl.type || afterEl.controlType || afterEl.role || ""
        ).toLowerCase();
        const beforeRecipient = String(beforeEl.recipient ?? binding?.recipient ?? "");
        const afterRecipient = String(
          afterEl.recipient ?? afterObs?.recipient ?? ""
        );

        if (
          beforeName !== afterName ||
          beforeRole !== afterRole ||
          beforeEl.runtimeId !== afterEl.runtimeId ||
          beforeRecipient !== afterRecipient ||
          hasElementMoved(beforeEl, afterEl)
        ) {
          return {
            ok: false,
            status: "cancelled",
            reason: "control_changed",
            message: "Target control changed or moved before dispatch; action aborted.",
          };
        }
      }
    }
  }

  return { ok: true };
}

function sameApprovalContext(before, after) {
  const signature = (observation) => JSON.stringify({
    text: observation.ocrText || "",
    controls: (observation.elements || []).map(({ id, runtimeId, name, value, type, state }) =>
      [id, runtimeId, name, value, type, state]),
  });
  return signature(before) === signature(after);
}

function mapFastMatchToAction(fastMatch) {
  const commandId = fastMatch?.commandId;
  const params = fastMatch?.params || {};
  switch (commandId) {
    case "open_app":
      return { action: "launch_app", appName: params.appKey || "" };
    case "type_text":
      return { action: "type", text: params.text || "", pressEnter: false };
    case "press":
      return { action: "hotkey", keys: [String(params.key || "").toLowerCase()] };
    case "copy":
      return { action: "hotkey", keys: ["ctrl", "c"] };
    case "select_all":
      return { action: "hotkey", keys: ["ctrl", "a"] };
    case "close_tab":
      return { action: "hotkey", keys: ["ctrl", "w"] };
    default:
      return { action: commandId, params };
  }
}

function haveElementsChanged(beforeObs, afterObs) {
  const beforeEls = Array.isArray(beforeObs?.elements) ? beforeObs.elements : [];
  const afterEls = Array.isArray(afterObs?.elements) ? afterObs.elements : [];
  if (beforeEls.length !== afterEls.length) return true;
  for (let i = 0; i < beforeEls.length; i++) {
    if ((beforeEls[i]?.name || "") !== (afterEls[i]?.name || "")) return true;
    if ((beforeEls[i]?.value || "") !== (afterEls[i]?.value || "")) return true;
    if ((beforeEls[i]?.text || "") !== (afterEls[i]?.text || "")) return true;
    if ((beforeEls[i]?.state || "") !== (afterEls[i]?.state || "")) return true;
    if (Boolean(beforeEls[i]?.focused) !== Boolean(afterEls[i]?.focused)) return true;
    if (Boolean(beforeEls[i]?.selected) !== Boolean(afterEls[i]?.selected)) return true;
    if (Boolean(beforeEls[i]?.checked) !== Boolean(afterEls[i]?.checked)) return true;
    if (Boolean(beforeEls[i]?.expanded) !== Boolean(afterEls[i]?.expanded)) return true;
  }
  return false;
}

function hasTypedTextEvidence(action, before, after, execResult) {
  const typed = String(action?.text || "").trim().toLowerCase();
  if (!typed) return false;
  const afterOcr = String(after?.ocrText || "").toLowerCase();
  const beforeOcr = String(before?.ocrText || "").toLowerCase();
  if (afterOcr.includes(typed) && !beforeOcr.includes(typed)) return true;
  const readback = String(after?.readbackText || execResult?.readbackText || "").toLowerCase();
  const previousReadback = String(execResult?.beforeReadbackText ?? before?.readbackText ?? "").toLowerCase();
  if (readback.includes(typed) && !previousReadback.includes(typed)) {
    return true;
  }
  const beforeEls = Array.isArray(before?.elements) ? before.elements : [];
  const afterEls = Array.isArray(after?.elements) ? after.elements : [];
  for (let i = 0; i < afterEls.length; i++) {
    const afterEl = afterEls[i];
    if (!afterEl) continue;
    const val = String(afterEl.value ?? "").toLowerCase();
    const txt = String(afterEl.text ?? "").toLowerCase();
    const beforeEl =
      beforeEls.find((b) => b && afterEl.id !== undefined && b.id === afterEl.id) ||
      beforeEls[i];
    if (action.elementId != null && afterEl.id !== action.elementId) continue;
    if (beforeEl && (
      (val.includes(typed) && !String(beforeEl.value ?? "").toLowerCase().includes(typed)) ||
      (txt.includes(typed) && !String(beforeEl.text ?? "").toLowerCase().includes(typed))
    )) return true;
  }
  return false;
}

function buildObservationTextHaystack(obs) {
  const els = Array.isArray(obs?.elements) ? obs.elements : [];
  return [
    obs?.windowTitle || "",
    obs?.ocrText || "",
    ...els.map((e) => `${e?.name || ""} ${e?.value || ""} ${e?.text || ""} ${e?.state || ""}`),
  ]
    .join(" ")
    .toLowerCase();
}

function hasExpectedEffectEvidence(expectedEffect, before, after) {
  const expectedLower = String(expectedEffect || "").trim().toLowerCase();
  if (!expectedLower) return false;
  const afterHaystack = buildObservationTextHaystack(after);
  const beforeHaystack = buildObservationTextHaystack(before);
  return afterHaystack.includes(expectedLower) && !beforeHaystack.includes(expectedLower);
}

function hasUsableObservationContext(obs) {
  if (!obs || typeof obs !== "object") return false;
  if (typeof obs.windowTitle === "string" && obs.windowTitle.trim().length > 0) return true;
  if (typeof obs.processName === "string" && obs.processName.trim().length > 0) return true;
  if (typeof obs.ocrText === "string" && obs.ocrText.trim().length > 0) return true;
  if (Array.isArray(obs.elements) && obs.elements.length > 0) return true;
  if (obs.hwnd !== undefined && obs.hwnd !== null && String(obs.hwnd).trim().length > 0) return true;
  return false;
}

function verifyPostActionEffect({
  action,
  execResult,
  beforeObservation,
  afterObservation,
  beforeObs,
  afterObs,
  readbackError,
  expectedTargetHwnd,
  expectedProcessName,
  verifyAfterAction,
}) {
  const before = beforeObservation ?? beforeObs;
  const after = afterObservation ?? afterObs;

  if (!execResult?.success) {
    return {
      verificationStatus: execResult?.dispatched ? "unknown" : "no_effect",
      verificationReason: execResult?.error || "Action execution failed",
    };
  }

  const isMutating = MUTATING_ACTIONS.has(action?.action);
  if (!isMutating) {
    if (verifyAfterAction !== false && readbackError) {
      return {
        verificationStatus: "unknown",
        verificationReason: `Post-action readback failed: ${readbackError.message || "unknown error"}`,
      };
    }
    return {
      verificationStatus: "verified",
      verificationReason: "Non-mutating action succeeded",
    };
  }

  if (verifyAfterAction === false) {
    return {
      verificationStatus: "verified",
      verificationReason: "Post-action verification disabled",
    };
  }

  if (readbackError) {
    return {
      verificationStatus: "unknown",
      verificationReason: `Post-action readback failed: ${readbackError.message || "unknown error"}`,
    };
  }

  if (!hasUsableObservationContext(after)) {
    return {
      verificationStatus: "unknown",
      verificationReason: "Post-action observation returned no usable context",
    };
  }

  const boundHwnd = expectedTargetHwnd ?? before?.hwnd ?? null;
  if (
    action?.action !== "launch_app" &&
    boundHwnd !== null &&
    boundHwnd !== undefined &&
    String(boundHwnd).trim() !== "" &&
    after?.hwnd !== null &&
    after?.hwnd !== undefined &&
    String(after.hwnd).trim() !== "" &&
    !hwndEquals(boundHwnd, after.hwnd)
  ) {
    return {
      verificationStatus: "wrong_window",
      verificationReason: `Target window hwnd changed from "${boundHwnd}" to "${after.hwnd}"`,
    };
  }

  const targetExpectedProc = String(expectedProcessName || action?.expectedProcessName || "")
    .trim()
    .toLowerCase();
  const afterProc = String(after?.processName || "").trim().toLowerCase();
  if (targetExpectedProc && afterProc !== targetExpectedProc) {
    return {
      verificationStatus: "wrong_window",
      verificationReason: `Expected process "${targetExpectedProc}", observed "${after?.processName || "unknown"}"`,
    };
  }

  const beforeTitle = String(before?.windowTitle || "");
  const afterTitle = String(after?.windowTitle || "");
  const beforeProc = String(before?.processName || "").trim().toLowerCase();
  const ocrChanged = String(before?.ocrText || "") !== String(after?.ocrText || "");
  const elementsChanged = haveElementsChanged(before, after);
  const titleChanged = beforeTitle !== afterTitle;
  const windowChanged = titleChanged || beforeProc !== afterProc;

  switch (action.action) {
    case "launch_app": {
      const targetApp = String(action.expectedProcessName || action.appName || "")
        .trim()
        .toLowerCase();
      const targetTitle = String(action.expectedWindowTitle || "").trim().toLowerCase();
      if (targetApp) {
        const procMatches = afterProc.includes(targetApp);
        const titleMatches =
          afterTitle.toLowerCase().includes(targetApp) ||
          (Boolean(targetTitle) && afterTitle.toLowerCase().includes(targetTitle));
        if (procMatches || titleMatches) {
          return {
            verificationStatus: "verified",
            verificationReason: `Target app "${action.appName || targetApp}" matched observed window/process`,
          };
        }
        if (windowChanged) {
          return {
            verificationStatus: "wrong_window",
            verificationReason: `Expected app "${action.appName || targetApp}", observed "${afterTitle || after?.processName || "unknown"}"`,
          };
        }
        return {
          verificationStatus: "no_effect",
          verificationReason: `Target app "${action.appName || targetApp}" did not appear after launch`,
        };
      }
      if (windowChanged || elementsChanged) {
        return {
          verificationStatus: "verified",
          verificationReason: "Window or screen state changed after launch_app",
        };
      }
      return {
        verificationStatus: "no_effect",
        verificationReason: "Screen state did not change after launch_app",
      };
    }

    case "type": {
      if (beforeProc && afterProc && beforeProc !== afterProc) {
        return {
          verificationStatus: "wrong_window",
          verificationReason: `Focus changed from "${before?.processName}" to "${after?.processName}" during type`,
        };
      }
      if (action.pressEnter) {
        const confirmedEffect = hasExpectedEffectEvidence(action.expectedEffect, before, after);
        return {
          verificationStatus: confirmedEffect ? "verified" : "unknown",
          verificationReason: confirmedEffect
            ? "Observed the expected submission outcome"
            : "Submission was dispatched but its outcome could not be verified",
        };
      }
      if (hasTypedTextEvidence(action, before, after, execResult)) {
        return {
          verificationStatus: "verified",
          verificationReason: "Observed typed text in OCR, input element value/text, or readback",
        };
      }
      return {
        verificationStatus: "no_effect",
        verificationReason: "No target text, input element value/text, or readback evidence observed after type",
      };
    }

    case "click": {
      if (beforeProc && afterProc && beforeProc !== afterProc) {
        return {
          verificationStatus: "wrong_window",
          verificationReason: `Focus changed from "${before?.processName}" to "${after?.processName}" during click`,
        };
      }
      if (action.expectedEffect) {
        if (hasExpectedEffectEvidence(action.expectedEffect, before, after)) {
          return {
            verificationStatus: "verified",
            verificationReason: `Observed expectedEffect "${action.expectedEffect}" on target`,
          };
        }
        return {
          verificationStatus: "no_effect",
          verificationReason: `Expected effect "${action.expectedEffect}" was not observed after click`,
        };
      }
      const targetBefore = resolveTargetControl(action, before);
      const targetAfter = resolveTargetControl(action, after);
      if (targetBefore && targetAfter && buildControlKey(action, targetBefore) === buildControlKey(action, targetAfter) &&
          ["value", "state", "selected", "checked"].some((key) => targetBefore[key] !== targetAfter[key])) {
        return {
          verificationStatus: "verified",
          verificationReason: "Observed a state change on the clicked control",
        };
      }
      return {
        verificationStatus: "no_effect",
        verificationReason: "No target element, windowTitle, or readback change observed after click",
      };
    }

    case "hotkey":
      return hasExpectedEffectEvidence(action.expectedEffect, before, after)
        ? { verificationStatus: "verified", verificationReason: "Observed the expected shortcut outcome" }
        : { verificationStatus: "unknown", verificationReason: "Shortcut outcome could not be verified" };
    case "scroll":
    default: {
      if (beforeProc && afterProc && beforeProc !== afterProc) {
        return {
          verificationStatus: "wrong_window",
          verificationReason: `Focus changed from "${before?.processName}" to "${after?.processName}" during ${action.action}`,
        };
      }
      const actionReadbackChanged =
        typeof execResult?.readbackText === "string" &&
        execResult.readbackText.length > 0 &&
        execResult.readbackText !== String(before?.readbackText ?? "");
      if (elementsChanged || titleChanged || ocrChanged || actionReadbackChanged) {
        return {
          verificationStatus: "verified",
          verificationReason: `Observed elements, windowTitle, OCR, or readback delta on target after ${action.action}`,
        };
      }
      return {
        verificationStatus: "no_effect",
        verificationReason: `No target elements, windowTitle, OCR, or readback change observed after ${action.action}`,
      };
    }
  }
}

function runHelperAction(action, param1 = "", param2 = "", signal) {
  if (signal?.aborted) {
    return Promise.resolve({ success: false, cancelled: true, error: "Action cancelled" });
  }
  if (!app?.isPackaged && process.env.NODE_ENV === "test" && process.env.DHWANIFLOW_TEST_INPUT_SINK) {
    try {
      const sinkPath = process.env.DHWANIFLOW_TEST_INPUT_SINK;
      fs.mkdirSync(path.dirname(sinkPath), { recursive: true });
      fs.appendFileSync(
        sinkPath,
        `${JSON.stringify({
          ts: Date.now(),
          action,
          param1: String(param1),
          param2: String(param2),
        })}\n`,
        "utf8"
      );
      return Promise.resolve({ success: true, inert: true });
    } catch (err) {
      return Promise.resolve({ success: false, error: err?.message || "Failed to write test input sink" });
    }
  }
  if (process.platform !== "win32") {
    return Promise.resolve({ success: false, error: "Windows helper unavailable on this OS" });
  }
  const script = app?.isPackaged
    ? path.join(process.resourcesPath, "windows-command-helper.ps1")
    : path.resolve(__dirname, "../../../resources/windows-command-helper.ps1");

  return new Promise((resolve) => {
    let child;
    let timer;
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };
    const onAbort = () => {
      try {
        child?.kill();
      } catch {}
      finish({ success: false, cancelled: true, error: "Action cancelled" });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          script,
          action,
          String(param1),
          String(param2),
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );
      child.once("error", () => finish({ success: false, error: "Helper failed to start" }));
      child.once("close", (code) =>
        finish(code === 0 ? { success: true } : { success: false, error: `Helper exited ${code}` })
      );
      timer = setTimeout(() => {
        try {
          child?.kill();
        } catch {}
        finish({ success: false, error: "Helper timed out" });
      }, 5000);
    } catch {
      finish({ success: false, error: "Helper spawn error" });
    }
  });
}

async function executeAgentAction(action, { clipboardManager, executeCommand, maySubmit } = {}, signal) {
  switch (action.action) {
    case "click": {
      const cmd =
        action.button === "double"
          ? "double_click_at"
          : action.button === "right"
            ? "right_click_at"
            : "click_at";
      return await runHelperAction(cmd, action.x, action.y, signal);
    }
    case "scroll":
      return await runHelperAction("scroll", action.direction, action.amount, signal);
    case "type": {
      if (!clipboardManager?.pasteText) {
        return { success: false, error: "Clipboard paste manager unavailable" };
      }
      const pasteRes = await clipboardManager.pasteText(action.text);
      if (pasteRes?.pasted !== true) {
        return {
          success: false,
          error: pasteRes?.error || "Clipboard paste failed",
        };
      }
      if (action.pressEnter) {
        if (maySubmit && !(await maySubmit())) {
          return { success: false, dispatched: true, error: "Focused field changed after paste" };
        }
        const enterRes = await runHelperAction("press", "enter", "", signal);
        if (!enterRes?.success) {
          return { ...enterRes, dispatched: true };
        }
      }
      return { success: true };
    }
    case "hotkey": {
      const joined = action.keys.join("+");
      if (joined === "ctrl+c") return await runHelperAction("copy", "", "", signal);
      if (joined === "ctrl+v") return await runHelperAction("paste", "", "", signal);
      if (joined === "ctrl+z") return await runHelperAction("undo", "", "", signal);
      if (joined === "ctrl+a") return await runHelperAction("select_all", "", "", signal);
      if (joined === "enter" || joined === "escape" || joined === "tab" || joined === "backspace") {
        return await runHelperAction("press", joined, "", signal);
      }
      return { success: false, error: `Unsupported hotkey combo: ${joined}` };
    }
    case "launch_app": {
      const cmd = { commandId: "open_app", params: { appKey: action.appName } };
      if (typeof executeCommand === "function") {
        return await executeCommand(cmd);
      }
      return await executeAction(cmd, { clipboardManager, signal });
    }
    case "wait":
      await new Promise((r) => setTimeout(r, action.ms));
      return { success: true };
    default:
      return { success: true };
  }
}

function safeCursorPoint() {
  try {
    return typeof screen?.getCursorScreenPoint === "function" ? screen.getCursorScreenPoint() : null;
  } catch {
    return null;
  }
}

class SkydiveAgentLoop {
  constructor(deps = {}) {
    this.deps = deps;
    this.activeRun = null;
    this.pendingConfirmation = null;
    this.pendingCloudConsent = null;
  }

  isRunning() {
    return Boolean(this.activeRun);
  }

  cancel(reason = "Cancelled by user", token) {
    if (token !== undefined && token !== null) {
      if (typeof token !== "object") return false;
      if (token.runId !== undefined && (!this.activeRun || token.runId !== this.activeRun.runId)) {
        return false;
      }
    }
    if (this.pendingConfirmation) {
      this.pendingConfirmation.resolve(false);
      this.pendingConfirmation = null;
    }
    if (this.pendingCloudConsent) {
      this.pendingCloudConsent.resolve(false);
      this.pendingCloudConsent = null;
    }
    if (this.activeRun) {
      this.activeRun.controller.abort(new Error(reason));
      return true;
    }
    return false;
  }

  confirmStep(approved, token) {
    if (typeof approved !== "boolean") return false;
    if (!this.pendingConfirmation) return false;
    if (token !== undefined && token !== null) {
      if (typeof token !== "object" || Array.isArray(token)) return false;
      if (token.runId !== undefined && token.runId !== this.pendingConfirmation.runId) {
        return false;
      }
      if (token.step !== undefined && token.step !== this.pendingConfirmation.step) {
        return false;
      }
      if (
        token.actionId !== undefined &&
        token.actionId !== this.pendingConfirmation.actionId
      ) {
        return false;
      }
    }
    const pending = this.pendingConfirmation;
    this.pendingConfirmation = null;
    pending.resolve(approved);
    return true;
  }

  _waitForConfirmation(runId, step, confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS, binding = {}) {
    return new Promise((resolve) => {
      const timeoutMs =
        Number.isFinite(confirmTimeoutMs) && confirmTimeoutMs > 0
          ? confirmTimeoutMs
          : DEFAULT_CONFIRM_TIMEOUT_MS;
      let settled = false;
      let timer = null;
      const finish = (approved) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.pendingConfirmation?.resolve === finish) {
          this.pendingConfirmation = null;
        }
        resolve(approved);
      };
      timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);
      this.pendingConfirmation = {
        resolve: finish,
        runId,
        step,
        actionId: binding.actionId || null,
        targetHwnd: binding.targetHwnd ?? null,
        targetProcessName: binding.targetProcessName || "",
        targetWindowTitle: binding.targetWindowTitle || "",
        controlKey: binding.controlKey || "",
        recipient: binding.recipient || "",
        text: binding.text || "",
      };
    });
  }

  confirmCloudConsent(approved, token) {
    if (typeof approved !== "boolean") return false;
    if (!this.pendingCloudConsent) return false;
    if (token !== undefined && token !== null) {
      if (typeof token !== "object" || Array.isArray(token)) return false;
      if (token.runId !== undefined && token.runId !== this.pendingCloudConsent.runId) {
        return false;
      }
      if (token.requestId !== undefined && token.requestId !== this.pendingCloudConsent.requestId) {
        return false;
      }
    }
    this.pendingCloudConsent.resolve(approved);
    this.pendingCloudConsent = null;
    return true;
  }

  _waitForCloudConsent(runId, requestId, timeoutMs) {
    return new Promise((resolve) => {
      const finish = (approved) => {
        clearTimeout(timer);
        if (this.pendingCloudConsent?.requestId === requestId) this.pendingCloudConsent = null;
        resolve(approved);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.pendingCloudConsent = { resolve: finish, runId, requestId };
    });
  }

  async run({
    goal,
    runId: providedRunId,
    executionMode = "foreground",
    targetWindow = null,
    maxSteps = 15,
    agentMode = "tutor",
    vlmEndpoint = "http://127.0.0.1:11434",
    vlmModel = "",
    cloudEndpoint = "",
    cloudApiKey = "",
    cloudModel = "",
    useCloudFallback = false,
    localAvailable = true,
    cloudConsentGranted = false,
    cloudConsentTimeoutMs = DEFAULT_CLOUD_CONSENT_TIMEOUT_MS,
    allowInsecureTestCloud = false,
    now = Date.now,
    screenshotBudget = 8,
    selectiveVision = false,
    verifyAfterAction = true,
    requireMutationEvidence = true,
    maxRecoveryAttempts = 2,
    confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
    onUpdate,
    observe = this.deps?.observe || observeScreen,
    plan = this.deps?.plan || planNextAction,
    execute,
  }) {
    if (this.activeRun) {
      return { status: "busy", error: "An agent run is already in progress." };
    }

    const mode = executionMode === "background" ? "background" : "foreground";
    const runExecute =
      typeof execute === "function"
        ? execute
        : mode === "background"
          ? (act, sig, obs) => {
              const { executeBackgroundAction } = require("./background-executor");
              return executeBackgroundAction(act, obs, this.deps, sig);
            }
          : (act, sig, obs) => executeAgentAction(act, {
              ...this.deps,
              maySubmit: Object.hasOwn(obs || {}, "focusedControlId")
                ? async () => revalidateBeforeDispatch(
                    obs, await observe({ includeScreenshot: false }), act
                  ).ok
                : this.deps.maySubmit,
            }, sig);

    const runId = providedRunId || crypto.randomUUID();
    const controller = new AbortController();
    const startedAt = Date.now();
    this.activeRun = { runId, goal, executionMode: mode, controller, startedAt };
    const history = [];
    let taskPlan = decomposeGoal(goal);
    const initialStart = startNextStep(taskPlan);
    taskPlan = initialStart.plan;
    let currentStep = initialStart.currentStep;
    let screenshotBudgetUsed = 0;
    let forceVision = false;
    let consecutiveNoEffect = 0;
    let currentStepVerified = false;
    let prematureDoneRejected = false;
    let missingCompletionEvidenceRejected = false;
    let verifiedMutationCount = 0;
    let hasVerifiedAction = false;
    let boundTarget =
      mode === "background" && targetWindow?.hwnd
        ? {
            hwnd: targetWindow.hwnd,
            processName: targetWindow.processName || "",
            windowTitle: targetWindow.windowTitle || "",
          }
        : null;
    let backgroundTargetConfirmed = Boolean(mode === "background" && boundTarget?.hwnd);

    const bindTargetFromObservation = (obs) => {
      if (mode !== "background" || boundTarget?.hwnd || !obs?.hwnd) return;
      boundTarget = {
        hwnd: obs.hwnd,
        processName: obs.processName || "",
        windowTitle: obs.windowTitle || "",
      };
    };

    const emit = (payload) => {
      onUpdate?.({ runId, goal, executionMode: mode, step: history.length, plan: taskPlan, ...payload });
    };

    const persistSession = async (status, extra = {}) => {
      if (controller.signal.aborted && status !== "cancelled") {
        return null;
      }
      try {
        return await saveTaskSession({
          runId,
          goal,
          agentMode,
          executionMode: mode,
          status,
          plan: taskPlan,
          planSummary: summarizePlan(taskPlan),
          steps: history.length,
          screenshotBudget,
          screenshotBudgetUsed,
          startedAt,
          updatedAt: Date.now(),
          ...extra,
        });
      } catch {
        return null;
      }
    };

    const abortIfCancelled = async () => {
      if (!controller.signal.aborted) return null;
      if (currentStep) {
        taskPlan = failStep(taskPlan, currentStep.id, "Cancelled by user");
      }
      await persistSession("cancelled");
      emit({ status: "cancelled", message: "Stopped by user" });
      return { status: "cancelled", runId, executionMode: mode, steps: history.length, plan: taskPlan };
    };

    const callObserve = async (opts = {}) => {
      const mergedOpts =
        mode === "background" && boundTarget?.hwnd
          ? {
              ...opts,
              executionMode: mode,
              targetHwnd: boundTarget.hwnd,
              targetProcessName: boundTarget.processName,
            }
          : {
              ...opts,
              executionMode: mode,
            };
      if (observe === observeScreen || observe.length > 0) {
        return observe(mergedOpts);
      }
      return observe();
    };

    try {
      // 1. Smart Router Tier 1: Local Fast-Path (<50ms deterministic command tier)
      const initialRoute = routeDecision({
        goal,
        agentMode: "active",
        vlmEndpoint,
        vlmModel,
        cloudEndpoint,
        cloudApiKey,
        cloudModel,
        useCloudFallback,
        localAvailable,
        cloudConsentGranted: false,
        runId,
      });

      if (initialRoute.tier === 1 && initialRoute.target === "local_command") {
        const fastMatch = initialRoute.command;
        const fastStep = 1;
        emit({ status: "observing", step: fastStep, message: "Checking screen context..." });
        let fastObservation = await callObserve({
          includeScreenshot: false,
          selectiveVision: true,
          forceVision: false,
          screenshotBudgetRemaining: Math.max(0, screenshotBudget - screenshotBudgetUsed),
        });
        if (controller.signal.aborted) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, "Cancelled by user");
          }
          await persistSession("cancelled", { fastPath: true });
          emit({ status: "cancelled", message: "Stopped by user" });
          return { status: "cancelled", runId, executionMode: mode, steps: history.length, plan: taskPlan };
        }

        if (fastObservation?.backgroundOccluded) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, "background_occluded");
          }
          await persistSession("paused", { error: "background_occluded", fastPath: true });
          emit({
            status: "paused",
            step: fastStep,
            reason: "background_occluded",
            message:
              "Background target window is minimized, occluded, or unobservable; paused safely without falling back to full-screen capture.",
          });
          return {
            status: "paused",
            runId,
            executionMode: mode,
            reason: "background_occluded",
            steps: history.length,
            plan: taskPlan,
          };
        }

        if (
          fastObservation?.sensitiveContext ||
          fastObservation?.uiaUnavailable ||
          fastObservation?.privacyRedacted
        ) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, "sensitive_context");
          }
          await persistSession("blocked", { error: "sensitive_context", fastPath: true });
          emit({
            status: "blocked",
            step: fastStep,
            reason: "sensitive_context",
            message: "Sensitive window detected or UIA unavailable; action blocked.",
          });
          return {
            status: "blocked",
            runId,
            executionMode: mode,
            reason: "sensitive_context",
            steps: history.length,
            plan: taskPlan,
          };
        }
        bindTargetFromObservation(fastObservation);

        const fastSafety = evaluateCommandSafety(fastMatch, fastObservation, {
          agentMode,
          executionMode: mode,
        });

        if (fastSafety.decision === "block") {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, fastSafety.reason);
          }
          await persistSession("blocked", { error: fastSafety.reason, fastPath: true });
          emit({ status: "blocked", step: fastStep, message: fastSafety.reason });
          return {
            status: "blocked",
            runId,
            executionMode: mode,
            reason: fastSafety.reason,
            steps: history.length,
            plan: taskPlan,
          };
        }

        if (fastSafety.decision === "tutor_highlight") {
          const fastAction = mapFastMatchToAction(fastMatch);
          const annotation = {
            runId,
            step: fastStep,
            action: fastAction.action,
            targetBounds: null,
            x: null,
            y: null,
            label: fastMatch.params?.appKey || fastMatch.commandId,
            stepCue: fastSafety.reason,
            displayBounds: fastObservation?.displayBounds || null,
            windowTitle: fastObservation?.windowTitle || "",
          };
          await persistSession("tutor_suggestion", { fastPath: true });
          emit({
            status: "tutor_suggestion",
            step: fastStep,
            action: fastAction,
            annotation,
            message: fastSafety.reason,
          });
          return {
            status: "tutor_suggestion",
            runId,
            executionMode: mode,
            fastPath: true,
            action: fastAction,
            annotation,
            steps: 1,
            plan: taskPlan,
          };
        }

        const fastAction = mapFastMatchToAction(fastMatch);
        const fastBinding = buildApprovalBinding({
          runId,
          step: fastStep,
          action: fastAction,
          observation: fastObservation,
        });

        const needsFastTargetBindingConfirm =
          mode === "background" &&
          !backgroundTargetConfirmed &&
          MUTATING_ACTIONS.has(fastAction?.action);

        if (fastSafety.decision === "confirm" || needsFastTargetBindingConfirm) {
          const boundTitle = boundTarget?.windowTitle || fastObservation?.windowTitle || "unknown";
          const boundProc = boundTarget?.processName || fastObservation?.processName || "unknown";
          const boundHwndVal = boundTarget?.hwnd || fastObservation?.hwnd || "unknown";
          const bindingPrompt = `Background execution bound to target window ${boundTitle} (${boundProc}, hwnd=${boundHwndVal}). Confirm to proceed?`;
          const confirmMessage = needsFastTargetBindingConfirm
            ? fastSafety.decision === "confirm"
              ? `${bindingPrompt} (${fastSafety.reason})`
              : bindingPrompt
            : fastSafety.reason;

          const confirmationPromise = this._waitForConfirmation(
            runId,
            fastStep,
            confirmTimeoutMs,
            fastBinding
          );
          emit({
            status: "confirm_required",
            step: fastStep,
            actionId: fastBinding.actionId,
            action: fastAction,
            message: confirmMessage,
          });
          const approved = await confirmationPromise;
          if (!approved || controller.signal.aborted) {
            if (currentStep) {
              taskPlan = failStep(taskPlan, currentStep.id, "Action declined or cancelled");
            }
            await persistSession("cancelled", { fastPath: true });
            emit({ status: "cancelled", step: fastStep, message: "Action declined or cancelled" });
            return { status: "cancelled", runId, executionMode: mode, steps: history.length, plan: taskPlan };
          }
          if (needsFastTargetBindingConfirm) {
            backgroundTargetConfirmed = true;
          }
        }

        let recheckObservation = null;
        try {
          recheckObservation = await callObserve({
            includeScreenshot: false,
            selectiveVision: true,
            forceVision: false,
            screenshotBudgetRemaining: Math.max(0, screenshotBudget - screenshotBudgetUsed),
          });
        } catch {
          recheckObservation = null;
        }
        const fastRecheck = revalidateBeforeDispatch(
          fastObservation,
          recheckObservation,
          fastAction,
          fastBinding
        );
        if (!fastRecheck.ok) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, fastRecheck.reason);
          }
          await persistSession(fastRecheck.status, {
            reason: fastRecheck.reason,
            error: fastRecheck.message,
            fastPath: true,
          });
          emit({
            status: fastRecheck.status,
            step: fastStep,
            reason: fastRecheck.reason,
            message: fastRecheck.message,
          });
          return {
            status: fastRecheck.status,
            runId,
            executionMode: mode,
            reason: fastRecheck.reason,
            steps: history.length,
            plan: taskPlan,
          };
        }
        fastObservation = recheckObservation;

        emit({ status: "fast_path", message: `Fast-path: ${fastMatch.commandId}` });
        const cmd = { commandId: fastMatch.commandId, params: fastMatch.params || {} };
        let fastRes;
        if (mode === "background") {
          fastRes = await runExecute(mapFastMatchToAction(fastMatch), controller.signal, fastObservation);
        } else {
          fastRes =
            typeof this.deps.executeCommand === "function"
              ? await this.deps.executeCommand(cmd)
              : await executeAction(cmd, {
                  clipboardManager: this.deps.clipboardManager,
                  signal: controller.signal,
                });
        }
        if (typeof commandHandler?._remember === "function") {
          commandHandler._remember({
            text: goal,
            commandId: fastMatch.commandId,
            status: fastRes?.success ? "executed" : "failed",
            error: fastRes?.error,
          });
        }
        const cancelledAfterFastExec = await abortIfCancelled();
        if (cancelledAfterFastExec) return cancelledAfterFastExec;
        if (fastRes?.success) {
          const isFastMutating = MUTATING_ACTIONS.has(fastAction?.action);
          let fastPostObs = null;
          let fastReadbackError = null;
          if (
            !controller.signal.aborted &&
            typeof observe === "function" &&
            (isFastMutating ? verifyAfterAction !== false : true)
          ) {
            try {
              fastPostObs = await callObserve({
                includeScreenshot: false,
                selectiveVision: true,
                forceVision: false,
                screenshotBudgetRemaining: Math.max(0, screenshotBudget - screenshotBudgetUsed),
              });
            } catch (err) {
              fastPostObs = null;
              fastReadbackError =
                err instanceof Error ? err : new Error(String(err || "Readback failed"));
            }
            const cancelledAfterFastObs = await abortIfCancelled();
            if (cancelledAfterFastObs) return cancelledAfterFastObs;
          }
          if (
            mode === "background" &&
            fastPostObs &&
            typeof fastRes?.readbackText === "string" &&
            fastPostObs.readbackText === undefined
          ) {
            fastPostObs = { ...fastPostObs, readbackText: fastRes.readbackText };
          }

          let { verificationStatus, verificationReason } = verifyPostActionEffect({
            action: fastAction,
            beforeObservation: fastObservation,
            afterObservation: fastPostObs,
            execResult: fastRes,
            readbackError: fastReadbackError,
            expectedTargetHwnd: fastObservation?.hwnd ?? boundTarget?.hwnd ?? null,
            expectedProcessName: fastAction?.expectedProcessName || "",
            verifyAfterAction,
          });

          if (isFastMutating && verificationStatus === "unknown" && typeof observe === "function") {
            emit({
              status: "read_only_reconcile",
              step: fastStep,
              action: fastAction,
              message:
                "Fast-path action outcome is unknown; performing read-only reconciliation check...",
            });
            let reconcileFastObs = null;
            let reconcileFastErr = null;
            try {
              reconcileFastObs = await callObserve({
                includeScreenshot: false,
                selectiveVision: true,
                forceVision: false,
                screenshotBudgetRemaining: Math.max(0, screenshotBudget - screenshotBudgetUsed),
              });
            } catch (err) {
              reconcileFastErr =
                err instanceof Error ? err : new Error(String(err || "Reconcile readback failed"));
            }
            const cancelledAfterFastReconcile = await abortIfCancelled();
            if (cancelledAfterFastReconcile) return cancelledAfterFastReconcile;

            if (!reconcileFastErr && hasUsableObservationContext(reconcileFastObs)) {
              fastPostObs = reconcileFastObs;
              ({ verificationStatus, verificationReason } = verifyPostActionEffect({
                action: fastAction,
                beforeObservation: fastObservation,
                afterObservation: fastPostObs,
                execResult: fastRes,
                readbackError: null,
                expectedTargetHwnd: fastObservation?.hwnd ?? boundTarget?.hwnd ?? null,
                expectedProcessName: fastAction?.expectedProcessName || "",
                verifyAfterAction,
              }));
            }
          }

          if (verificationStatus !== "verified") {
            const failReason =
              verificationStatus === "unknown" ? "unknown_outcome" : verificationStatus;
            if (currentStep) {
              taskPlan = failStep(taskPlan, currentStep.id, verificationReason);
            }
            await persistSession("failed", {
              reason: failReason,
              error: verificationReason,
              verificationStatus,
              verificationReason,
              fastPath: true,
            });
            emit({
              status: "failed",
              step: fastStep,
              reason: failReason,
              error: verificationReason,
              verificationStatus,
              verificationReason,
            });
            return {
              status: "failed",
              runId,
              executionMode: mode,
              fastPath: true,
              reason: failReason,
              error: verificationReason,
              verificationStatus,
              verificationReason,
              steps: 1,
              plan: taskPlan,
            };
          }

          if (isFastMutating) {
            verifiedMutationCount += 1;
          }
          hasVerifiedAction = true;
          if (currentStep) {
            taskPlan = completeStep(taskPlan, currentStep.id, fastMatch.commandId);
          }
          await persistSession("done", {
            summary: fastMatch.commandId,
            fastPath: true,
            verificationStatus,
            verificationReason,
          });
          emit({
            status: "done",
            summary: `Executed local command: ${fastMatch.commandId}`,
            verificationStatus,
            verificationReason,
          });
          return {
            status: "done",
            runId,
            executionMode: mode,
            fastPath: true,
            summary: fastMatch.commandId,
            verificationStatus,
            verificationReason,
            steps: 1,
            plan: taskPlan,
          };
        }
      }

      void cloudConsentGranted;
      let cloudConsentRecord = null;
      let isLocalAvailable = localAvailable !== false;
      let lastCursor = mode === "background" ? null : safeCursorPoint();

      for (let step = 1; step <= maxSteps; step++) {
        if (controller.signal.aborted) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, "Cancelled by user");
          }
          await persistSession("cancelled");
          emit({ status: "cancelled", message: "Stopped by user" });
          return { status: "cancelled", runId, executionMode: mode, steps: history.length, plan: taskPlan };
        }

        // Physical mouse-movement kill switch check (foreground only)
        if (mode !== "background") {
          const currentCursor = safeCursorPoint();
          if (lastCursor && currentCursor) {
            const dx = Math.abs(currentCursor.x - lastCursor.x);
            const dy = Math.abs(currentCursor.y - lastCursor.y);
            if (dx > 120 || dy > 120) {
              if (currentStep) {
                taskPlan = failStep(taskPlan, currentStep.id, "mouse_override");
              }
              await persistSession("cancelled", { reason: "mouse_override" });
              emit({ status: "cancelled", message: "Paused: physical mouse movement detected" });
              return {
                status: "cancelled",
                runId,
                executionMode: mode,
                reason: "mouse_override",
                steps: history.length,
                plan: taskPlan,
              };
            }
          }
        }

        emit({ status: "observing", step, message: `Step ${step}: Observing screen...` });
        const usedForceVision = forceVision;
        const observation = await callObserve({
          selectiveVision,
          forceVision,
          screenshotBudgetRemaining: Math.max(0, screenshotBudget - screenshotBudgetUsed),
        });
        if (usedForceVision) {
          forceVision = false;
        }
        if (observation?.screenshotSent || Boolean(observation?.screenshotBase64)) {
          screenshotBudgetUsed += 1;
        }
        if (controller.signal.aborted) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, "Cancelled by user");
          }
          await persistSession("cancelled");
          emit({ status: "cancelled", message: "Stopped by user" });
          return { status: "cancelled", runId, executionMode: mode, steps: history.length, plan: taskPlan };
        }

        if (observation?.backgroundOccluded) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, "background_occluded");
          }
          await persistSession("paused", { error: "background_occluded" });
          emit({
            status: "paused",
            step,
            reason: "background_occluded",
            message:
              "Background target window is minimized, occluded, or unobservable; paused safely without falling back to full-screen capture.",
          });
          return {
            status: "paused",
            runId,
            executionMode: mode,
            reason: "background_occluded",
            steps: history.length,
            plan: taskPlan,
          };
        }

        if (
          observation?.sensitiveContext ||
          observation?.uiaUnavailable ||
          observation?.privacyRedacted
        ) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, "sensitive_context");
          }
          await persistSession("blocked", { error: "sensitive_context" });
          emit({
            status: "blocked",
            step,
            reason: "sensitive_context",
            message: "Sensitive window detected or UIA unavailable; screen observation blocked.",
          });
          return {
            status: "blocked",
            runId,
            executionMode: mode,
            reason: "sensitive_context",
            steps: history.length,
            plan: taskPlan,
          };
        }
        bindTargetFromObservation(observation);

        const requestedScope = getObservationDataScope(observation);
        const obsTargetHwnd = observation?.hwnd ?? boundTarget?.hwnd ?? null;
        const obsTargetProcessName =
          observation?.processName || boundTarget?.processName || "";

        const resolveTargetWithConsent = (
          forceCloudFallback = false,
          localAvail = isLocalAvailable
        ) => {
          const provisional = resolveInferenceTarget({
            vlmEndpoint,
            vlmModel,
            cloudEndpoint,
            cloudApiKey,
            cloudModel,
            useCloudFallback: forceCloudFallback || useCloudFallback,
            localAvailable: localAvail,
            cloudConsentGranted: false,
            runId,
            consentedRunId: null,
            observation,
            allowInsecureTestCloud,
          });
          if (provisional.tier !== 3) {
            return provisional;
          }
          const provider = getEndpointProvider(provisional.endpoint);
          const consentValid = isCloudConsentValid(cloudConsentRecord, {
            runId,
            endpoint: provisional.endpoint,
            provider,
            targetHwnd: obsTargetHwnd,
            targetProcessName: obsTargetProcessName,
            requestedScope,
            nowMs: now(),
          });
          if (!consentValid) {
            return provisional;
          }
          return resolveInferenceTarget({
            vlmEndpoint,
            vlmModel,
            cloudEndpoint,
            cloudApiKey,
            cloudModel,
            useCloudFallback: forceCloudFallback || useCloudFallback,
            localAvailable: localAvail,
            cloudConsentGranted: true,
            runId,
            consentedRunId: runId,
            observation,
            allowInsecureTestCloud,
          });
        };

        let target = resolveTargetWithConsent(false, isLocalAvailable);

        const obtainCloudConsentIfNeeded = async () => {
          if (!target.requiresConsent) return true;
          const requestId = crypto.randomUUID();
          const consentPromise = this._waitForCloudConsent(runId, requestId, cloudConsentTimeoutMs);
          const windowTitle = observation?.windowTitle || "";
          const provider = getEndpointProvider(target.endpoint);
          emit({
            status: "cloud_consent_required",
            requestId,
            step,
            endpoint: target.endpoint,
            provider,
            targetHwnd: obsTargetHwnd,
            targetProcessName: obsTargetProcessName,
            hasScreenshot: requestedScope.includesScreenshot,
            dataScope: {
              ...requestedScope,
              windowTitle,
            },
            message: "Cloud AI fallback requires explicit user consent before transmitting screen context.",
          });
          const approved = await consentPromise;
          if (!approved || controller.signal.aborted) {
            emit({
              status: "cancelled",
              step,
              message: "Cloud AI consent declined or cancelled; no external data transmitted.",
            });
            return false;
          }
          const freshTarget = await callObserve({ includeScreenshot: false, selectiveVision: true });
          if (controller.signal.aborted || !revalidateBeforeDispatch(observation, freshTarget).ok) {
            return false;
          }
          const grantedAt = now();
          cloudConsentRecord = {
            runId,
            endpoint: target.endpoint,
            provider,
            targetHwnd: obsTargetHwnd,
            targetProcessName: obsTargetProcessName,
            approvedScope: { ...requestedScope },
            grantedAt,
            expiresAt: grantedAt + cloudConsentTimeoutMs,
          };
          target = resolveInferenceTarget({
            vlmEndpoint,
            vlmModel,
            cloudEndpoint,
            cloudApiKey,
            cloudModel,
            useCloudFallback: useCloudFallback || !isLocalAvailable,
            localAvailable: isLocalAvailable,
            cloudConsentGranted: true,
            runId,
            consentedRunId: runId,
            observation,
            allowInsecureTestCloud,
          });
          return true;
        };

        if (!(await obtainCloudConsentIfNeeded())) {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, "cloud_consent_declined");
          }
          await persistSession("cancelled", { reason: "cloud_consent_declined" });
          return { status: "cancelled", runId, executionMode: mode, reason: "cloud_consent_declined", steps: history.length, plan: taskPlan };
        }

        if (target.target === "blocked") {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, target.reason || "blocked");
          }
          await persistSession("blocked", { error: target.reason || "blocked" });
          emit({ status: "blocked", step, reason: target.reason, message: target.reason });
          return { status: "blocked", runId, executionMode: mode, reason: target.reason, steps: history.length, plan: taskPlan };
        }

        if (target.target === "unavailable") {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, target.reason);
          }
          await persistSession("failed", { error: target.reason });
          emit({ status: "failed", step, error: target.reason });
          return { status: "failed", runId, executionMode: mode, reason: target.reason, steps: history.length, plan: taskPlan };
        }

        emit({
          status: "planning",
          step,
          tier: target.tier,
          endpoint: target.endpoint,
          message: `Step ${step}: Thinking (${target.model || "local"})...`,
        });

        let action;
        try {
          action = await plan({
            goal,
            observation,
            history: target.allowCloud ? [] : history,
            endpoint: target.endpoint,
            model: target.model,
            apiKey: target.apiKey,
            allowCloud: target.allowCloud,
            allowInsecureTestCloud,
            signal: controller.signal,
          });
        } catch (planErr) {
          if (target.tier === 2 && cloudEndpoint && !controller.signal.aborted) {
            isLocalAvailable = false;
            target = resolveTargetWithConsent(true, false);
            if (!(await obtainCloudConsentIfNeeded())) {
              if (currentStep) {
                taskPlan = failStep(taskPlan, currentStep.id, "cloud_consent_declined");
              }
              await persistSession("cancelled", { reason: "cloud_consent_declined" });
              return { status: "cancelled", runId, executionMode: mode, reason: "cloud_consent_declined", steps: history.length, plan: taskPlan };
            }
            if (target.target === "cloud_vlm") {
              emit({
                status: "planning",
                step,
                tier: target.tier,
                endpoint: target.endpoint,
                message: `Step ${step}: Retrying with consented cloud VLM (${target.model || "cloud"})...`,
              });
              action = await plan({
                goal,
                observation,
                history: target.allowCloud ? [] : history,
                endpoint: target.endpoint,
                model: target.model,
                apiKey: target.apiKey,
                allowCloud: target.allowCloud,
                allowInsecureTestCloud,
                signal: controller.signal,
              });
            } else {
              throw planErr;
            }
          } else {
            throw planErr;
          }
        }

        const cancelledAfterPlan = await abortIfCancelled();
        if (cancelledAfterPlan) return cancelledAfterPlan;

        if (action.action === "done") {
          const planSummary = summarizePlan(taskPlan);
          const hasIncompleteSubgoals =
            planSummary.pending > 0 ||
            (taskPlan.length > 1 && planSummary.inProgress > 0 && !currentStepVerified);
          if (hasIncompleteSubgoals) {
            prematureDoneRejected = true;
            const incompleteMsg = "Cannot finish: remaining subgoals are incomplete";
            history.push({
              step,
              action: "done",
              dispatched: false,
              verificationStatus: "no_effect",
              verificationReason: incompleteMsg,
              summary: incompleteMsg,
            });
            emit({
              status: "recovering",
              step,
              recoveryReason: "incomplete_plan",
              message: incompleteMsg,
            });
            await persistSession("recovering", { recoveryReason: "incomplete_plan" });
            continue;
          }
          const needsMutationEvidence = requireMutationEvidence !== false && !isReadOnlyGoal(goal);
          if (needsMutationEvidence && verifiedMutationCount === 0) {
            missingCompletionEvidenceRejected = true;
            const missingMsg = "Cannot complete task without verified execution evidence on the target.";
            history.push({
              step,
              action: "done",
              dispatched: false,
              verificationStatus: "no_effect",
              verificationReason: missingMsg,
              summary: missingMsg,
            });
            emit({
              status: "recovering",
              step,
              recoveryReason: "missing_completion_evidence",
              message: missingMsg,
            });
            await persistSession("recovering", { recoveryReason: "missing_completion_evidence" });
            continue;
          }
          if (currentStep) {
            taskPlan = completeStep(taskPlan, currentStep.id, action.summary);
          }
          await persistSession("done", {
            summary: action.summary,
            verifiedMutationCount,
            hasVerifiedAction,
          });
          emit({
            status: "done",
            step,
            summary: action.summary,
            verifiedMutationCount,
            hasVerifiedAction,
          });
          return {
            status: "done",
            runId,
            executionMode: mode,
            summary: action.summary,
            steps: history.length,
            plan: taskPlan,
            screenshotBudgetUsed,
            verifiedMutationCount,
            hasVerifiedAction,
          };
        }
        if (action.action === "fail") {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, action.reason);
          }
          await persistSession("failed", { error: action.reason });
          emit({ status: "failed", step, error: action.reason });
          return { status: "failed", runId, executionMode: mode, reason: action.reason, steps: history.length, plan: taskPlan };
        }

        const safety = evaluateActionSafety(action, observation, { agentMode });
        if (safety.decision === "block") {
          if (currentStep) {
            taskPlan = failStep(taskPlan, currentStep.id, safety.reason);
          }
          await persistSession("blocked", { error: safety.reason });
          emit({ status: "blocked", step, message: safety.reason });
          return { status: "blocked", runId, executionMode: mode, reason: safety.reason, steps: history.length, plan: taskPlan };
        }

        if (safety.decision === "tutor_highlight") {
          const annotation = {
            runId,
            step,
            action: action.action,
            targetBounds: action.targetBounds || null,
            x: action.x ?? null,
            y: action.y ?? null,
            label: action.targetName || action.appName || action.action,
            stepCue: action.thought || safety.reason,
            displayBounds: observation.displayBounds || null,
            windowTitle: observation.windowTitle || "",
          };
          await persistSession("tutor_suggestion");
          emit({
            status: "tutor_suggestion",
            step,
            action,
            annotation,
            message: safety.reason,
          });
          return {
            status: "tutor_suggestion",
            runId,
            executionMode: mode,
            action,
            annotation,
            steps: history.length + 1,
            plan: taskPlan,
          };
        }

        let activeObservation = observation;
        const actionBinding = buildApprovalBinding({
          runId,
          step,
          action,
          observation,
        });
        const needsTargetBindingConfirm =
          mode === "background" &&
          !backgroundTargetConfirmed &&
          MUTATING_ACTIONS.has(action?.action);

        if (safety.decision === "confirm" || needsTargetBindingConfirm) {
          const boundTitle = boundTarget?.windowTitle || observation?.windowTitle || "unknown";
          const boundProc = boundTarget?.processName || observation?.processName || "unknown";
          const boundHwndVal = boundTarget?.hwnd || observation?.hwnd || "unknown";
          const bindingPrompt = `Background execution bound to target window ${boundTitle} (${boundProc}, hwnd=${boundHwndVal}). Confirm to proceed?`;
          const confirmMessage = needsTargetBindingConfirm
            ? safety.decision === "confirm"
              ? `${bindingPrompt} (${safety.reason})`
              : bindingPrompt
            : safety.reason;

          const confirmationPromise = this._waitForConfirmation(
            runId,
            step,
            confirmTimeoutMs,
            actionBinding
          );
          emit({
            status: "confirm_required",
            step,
            actionId: actionBinding.actionId,
            action,
            message: confirmMessage,
          });
          const approved = await confirmationPromise;
          if (!approved || controller.signal.aborted) {
            if (currentStep) {
              taskPlan = failStep(taskPlan, currentStep.id, "Action declined or cancelled");
            }
            await persistSession("cancelled");
            emit({ status: "cancelled", step, message: "Action declined or cancelled" });
            return { status: "cancelled", runId, executionMode: mode, steps: history.length, plan: taskPlan };
          }
          if (needsTargetBindingConfirm) {
            backgroundTargetConfirmed = true;
          }
        }

        if (safety.decision === "confirm" || MUTATING_ACTIONS.has(action.action)) {
          let recheckObservation = null;
          try {
            recheckObservation = await callObserve({
              includeScreenshot: false,
              readPixelsForOcr: safety.decision === "confirm" && Boolean(observation.ocrText),
              selectiveVision: true,
              forceVision: false,
              screenshotBudgetRemaining: Math.max(0, screenshotBudget - screenshotBudgetUsed),
            });
          } catch {
            recheckObservation = null;
          }
          const recheck = revalidateBeforeDispatch(
            observation,
            recheckObservation,
            action,
            actionBinding
          );
          if (recheck.ok && safety.decision === "confirm" && observation.processId &&
              !sameApprovalContext(observation, recheckObservation)) {
            recheck.ok = false;
            recheck.status = "cancelled";
            recheck.reason = "target_changed";
            recheck.message = "The visible context changed after approval. Review a fresh proposal.";
          }
          if (!recheck.ok) {
            if (currentStep) {
              taskPlan = failStep(taskPlan, currentStep.id, recheck.reason);
            }
            await persistSession(recheck.status, { reason: recheck.reason, error: recheck.message });
            emit({ status: recheck.status, step, reason: recheck.reason, message: recheck.message });
            return { status: recheck.status, runId, executionMode: mode, reason: recheck.reason, steps: history.length, plan: taskPlan };
          }
          activeObservation = recheckObservation;
        }

        emit({ status: "executing", step, action, message: `Step ${step}: ${action.action}` });
        const execResult = await runExecute(action, controller.signal, activeObservation);
        const cancelledAfterExec = await abortIfCancelled();
        if (cancelledAfterExec) return cancelledAfterExec;
        if (mode !== "background") {
          lastCursor = safeCursorPoint();
        }

        await new Promise((r) => setTimeout(r, 250));
        const cancelledAfterWait = await abortIfCancelled();
        if (cancelledAfterWait) return cancelledAfterWait;

        const isMutating = MUTATING_ACTIONS.has(action.action);
        let postObs = null;
        let readbackError = null;
        if (
          !controller.signal.aborted &&
          typeof observe === "function" &&
          (isMutating ? verifyAfterAction !== false : execResult?.success)
        ) {
          try {
            postObs = await callObserve({
              includeScreenshot: false,
              readPixelsForOcr: true,
              selectiveVision: true,
              forceVision: false,
              screenshotBudgetRemaining: Math.max(0, screenshotBudget - screenshotBudgetUsed),
            });
          } catch (err) {
            postObs = null;
            readbackError = err instanceof Error ? err : new Error(String(err || "Readback failed"));
          }
          const cancelledAfterObserve = await abortIfCancelled();
          if (cancelledAfterObserve) return cancelledAfterObserve;
        }
        if (
          mode === "background" &&
          postObs &&
          typeof execResult?.readbackText === "string" &&
          postObs.readbackText === undefined
        ) {
          postObs = { ...postObs, readbackText: execResult.readbackText };
        }

        let { verificationStatus, verificationReason } = verifyPostActionEffect({
          action,
          execResult,
          beforeObservation: activeObservation,
          afterObservation: postObs,
          readbackError,
          expectedTargetHwnd: activeObservation?.hwnd ?? boundTarget?.hwnd ?? null,
          expectedProcessName: action?.expectedProcessName || "",
          verifyAfterAction,
        });

        // Reconcile uncertain writes before any retry to prevent duplicate submissions
        if (isMutating && verificationStatus === "unknown" && typeof observe === "function") {
          emit({
            status: "read_only_reconcile",
            step,
            action,
            message: "Action outcome is unknown; performing read-only reconciliation check...",
          });
          let reconcileObs = null;
          let reconcileErr = null;
          try {
            reconcileObs = await callObserve({
              includeScreenshot: false,
              readPixelsForOcr: true,
              selectiveVision: true,
              forceVision: false,
              screenshotBudgetRemaining: Math.max(0, screenshotBudget - screenshotBudgetUsed),
            });
          } catch (err) {
            reconcileErr = err instanceof Error ? err : new Error(String(err || "Reconcile readback failed"));
          }
          const cancelledAfterReconcile = await abortIfCancelled();
          if (cancelledAfterReconcile) return cancelledAfterReconcile;

          if (!reconcileErr && hasUsableObservationContext(reconcileObs)) {
            postObs = reconcileObs;
            ({ verificationStatus, verificationReason } = verifyPostActionEffect({
              action,
              execResult,
              beforeObservation: activeObservation,
              afterObservation: postObs,
              readbackError: null,
              expectedTargetHwnd: activeObservation?.hwnd ?? boundTarget?.hwnd ?? null,
              expectedProcessName: action?.expectedProcessName || "",
              verifyAfterAction,
            }));
          }
        }

        const dispatched = Boolean(execResult?.dispatched || execResult?.success);
        const execSuccess = Boolean(execResult?.success);
        if (verificationStatus === "unknown" && isMutating) {
          forceVision = true;
          history.push({
            step,
            action: action.action,
            dispatched,
            execSuccess,
            verificationStatus,
            verificationReason,
            recoveryHint: `Previous ${action.action} had unknown outcome (${verificationReason}). Do not blindly retry without confirmation.`,
            verifiedWindowTitle: postObs?.windowTitle ?? "",
            verifiedProcessName: postObs?.processName ?? "",
            summary: `${action.action}${action.targetName ? ` "${action.targetName}"` : ""} -> unknown: ${verificationReason}`,
          });
          const unknownConfirmReason = "Action outcome is unknown; confirm before retrying to avoid duplicate submission.";
          const retryBinding = buildApprovalBinding({ runId, step, action, observation });
          const retryConfirmPromise = this._waitForConfirmation(runId, step, confirmTimeoutMs, retryBinding);
          emit({
            status: "confirm_required",
            step,
            actionId: retryBinding.actionId,
            action,
            reason: unknownConfirmReason,
            message: unknownConfirmReason,
          });
          const retryApproved = await retryConfirmPromise;
          if (!retryApproved || controller.signal.aborted) {
            if (currentStep) {
              taskPlan = failStep(taskPlan, currentStep.id, "unknown_outcome_unconfirmed");
            }
            await persistSession("cancelled", {
              reason: "unknown_outcome_unconfirmed",
              error: unknownConfirmReason,
            });
            emit({
              status: "cancelled",
              step,
              reason: "unknown_outcome_unconfirmed",
              message: unknownConfirmReason,
            });
            return {
              status: "cancelled",
              runId,
              executionMode: mode,
              reason: "unknown_outcome_unconfirmed",
              steps: history.length,
              plan: taskPlan,
            };
          }
        } else if (verificationStatus !== "verified") {
          consecutiveNoEffect += 1;
          forceVision = true;
          history.push({
            step,
            action: action.action,
            dispatched,
            execSuccess,
            verificationStatus,
            verificationReason,
            recoveryHint: `Previous ${action.action} had ${verificationStatus} (${verificationReason}). Re-inspect the screen and try an alternative approach.`,
            verifiedWindowTitle: postObs?.windowTitle ?? "",
            verifiedProcessName: postObs?.processName ?? "",
            summary: `${action.action}${action.targetName ? ` "${action.targetName}"` : ""} -> ${verificationStatus}: ${verificationReason}`,
          });
          if (consecutiveNoEffect > maxRecoveryAttempts) {
            if (currentStep) {
              taskPlan = failStep(taskPlan, currentStep.id, "recovery_limit_reached");
            }
            await persistSession("failed", { error: "recovery_limit_reached" });
            emit({ status: "failed", step, error: "recovery_limit_reached" });
            return {
              status: "failed",
              runId,
              executionMode: mode,
              reason: "recovery_limit_reached",
              steps: history.length,
              plan: taskPlan,
            };
          }
          emit({
            status: "recovering",
            step,
            recoveryReason: verificationReason,
            recoveryAttempt: consecutiveNoEffect,
            message: `Step ${step}: Recovering (${verificationStatus}, attempt ${consecutiveNoEffect}/${maxRecoveryAttempts})...`,
          });
          await persistSession("recovering", {
            recoveryReason: verificationReason,
            recoveryAttempt: consecutiveNoEffect,
          });
        } else {
          consecutiveNoEffect = 0;
          currentStepVerified = true;
          hasVerifiedAction = true;
          if (isMutating && dispatched) {
            verifiedMutationCount += 1;
          }
          const shouldAdvanceSubgoal =
            taskPlan.length > 1
              ? action.stepCompleted === true || action.action === "launch_app"
              : action.stepCompleted === true;
          if (currentStep && shouldAdvanceSubgoal) {
            taskPlan = completeStep(taskPlan, currentStep.id, action.thought || action.action);
            const next = startNextStep(taskPlan);
            taskPlan = next.plan;
            currentStep = next.currentStep;
            currentStepVerified = false;
          }
          await persistSession("running");
          history.push({
            step,
            action: action.action,
            dispatched,
            execSuccess,
            verificationStatus: "verified",
            verificationReason,
            verifiedWindowTitle: postObs?.windowTitle ?? "",
            verifiedProcessName: postObs?.processName ?? "",
            summary: `${action.action}${action.targetName ? ` "${action.targetName}"` : ""} -> ${
              execSuccess ? "ok" : execResult?.error || "failed"
            }`,
          });
        }
      }

      const endReason = missingCompletionEvidenceRejected
        ? "missing_completion_evidence"
        : prematureDoneRejected
          ? "incomplete_plan"
          : "max_steps_reached";
      if (currentStep) {
        taskPlan = failStep(taskPlan, currentStep.id, endReason);
      }
      await persistSession("failed", { error: endReason });
      emit({ status: "failed", reason: endReason, error: `Reached max steps (${maxSteps})` });
      return { status: "failed", runId, executionMode: mode, reason: endReason, steps: history.length, plan: taskPlan };
    } catch (err) {
      if (controller.signal.aborted) {
        if (currentStep) {
          taskPlan = failStep(taskPlan, currentStep.id, "Cancelled by user");
        }
        await persistSession("cancelled");
        emit({ status: "cancelled", message: "Stopped by user" });
        return { status: "cancelled", runId, executionMode: mode, steps: history.length, plan: taskPlan };
      }
      if (currentStep) {
        taskPlan = failStep(taskPlan, currentStep.id, err.message);
      }
      await persistSession("failed", { error: err.message });
      emit({ status: "failed", error: err.message });
      return { status: "failed", runId, executionMode: mode, reason: err.message, steps: history.length, plan: taskPlan };
    } finally {
      this.activeRun = null;
      this.pendingConfirmation = null;
      this.pendingCloudConsent = null;
    }
  }
}

module.exports = {
  SkydiveAgentLoop,
  executeAgentAction,
  verifyPostActionEffect,
};
