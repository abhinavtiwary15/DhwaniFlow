const path = require("node:path");
const { spawn } = require("node:child_process");
const { app, screen } = require("electron");
const { observeScreen } = require("./screen-observer");
const { planNextAction } = require("./vlm-client");
const { evaluateActionSafety } = require("./safety-policy");
const { parseCommand } = require("../commands");
const { commandHandler } = require("../commands/handler");

function runHelperAction(action, param1 = "", param2 = "", signal) {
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

async function executeAgentAction(action, { clipboardManager, executeCommand } = {}, signal) {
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
      if (action.pressEnter) {
        await runHelperAction("press", "enter", "", signal);
      }
      return { success: Boolean(pasteRes?.pasted ?? true) };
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
      if (typeof executeCommand === "function") {
        return await executeCommand({ id: "open_app", params: { app: action.appName } });
      }
      return await commandHandler.executeMatched({ id: "open_app", params: { app: action.appName } });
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
  }

  isRunning() {
    return Boolean(this.activeRun);
  }

  cancel(reason = "Cancelled by user") {
    if (this.pendingConfirmation) {
      this.pendingConfirmation.resolve(false);
      this.pendingConfirmation = null;
    }
    if (this.activeRun) {
      this.activeRun.controller.abort(new Error(reason));
      return true;
    }
    return false;
  }

  confirmStep(approved) {
    if (!this.pendingConfirmation) return false;
    this.pendingConfirmation.resolve(Boolean(approved));
    this.pendingConfirmation = null;
    return true;
  }

  _waitForConfirmation() {
    return new Promise((resolve) => {
      this.pendingConfirmation = { resolve };
    });
  }

  async run({
    goal,
    maxSteps = 15,
    agentMode = "tutor",
    vlmEndpoint = "http://127.0.0.1:11434",
    vlmModel = "",
    onUpdate,
    observe = observeScreen,
    plan = planNextAction,
    execute = (act, signal) => executeAgentAction(act, this.deps, signal),
  }) {
    if (this.activeRun) {
      return { status: "busy", error: "An agent run is already in progress." };
    }

    const controller = new AbortController();
    this.activeRun = { goal, controller, startedAt: Date.now() };
    const history = [];

    const emit = (payload) => {
      onUpdate?.({ goal, step: history.length, ...payload });
    };

    try {
      // 1. Local Fast-Path (<50ms deterministic command tier, inspired by ZeroDrag/opensky)
      if (agentMode === "active") {
        const fastMatch = parseCommand(goal);
        if (fastMatch?.matched && fastMatch.command && fastMatch.confidence >= 0.85) {
          emit({ status: "fast_path", message: `Fast-path: ${fastMatch.command.id}` });
          const fastRes = await commandHandler.executeMatched({
            id: fastMatch.command.id,
            params: fastMatch.params,
          });
          if (fastRes?.success) {
            emit({ status: "done", summary: `Executed local command: ${fastMatch.command.id}` });
            return { status: "done", fastPath: true, summary: fastMatch.command.id, steps: 1 };
          }
        }
      }

      let lastCursor = safeCursorPoint();

      for (let step = 1; step <= maxSteps; step++) {
        if (controller.signal.aborted) {
          emit({ status: "cancelled", message: "Stopped by user" });
          return { status: "cancelled", steps: history.length };
        }

        // Physical mouse-movement kill switch check
        const currentCursor = safeCursorPoint();
        if (lastCursor && currentCursor) {
          const dx = Math.abs(currentCursor.x - lastCursor.x);
          const dy = Math.abs(currentCursor.y - lastCursor.y);
          if (dx > 120 || dy > 120) {
            emit({ status: "cancelled", message: "Paused: physical mouse movement detected" });
            return { status: "cancelled", reason: "mouse_override", steps: history.length };
          }
        }

        emit({ status: "observing", step, message: `Step ${step}: Observing screen...` });
        const observation = await observe();
        if (controller.signal.aborted) break;

        emit({ status: "planning", step, message: `Step ${step}: Thinking (${vlmModel || "local"})...` });
        const action = await plan({
          goal,
          observation,
          history,
          endpoint: vlmEndpoint,
          model: vlmModel,
          signal: controller.signal,
        });

        if (action.action === "done") {
          emit({ status: "done", step, summary: action.summary });
          return { status: "done", summary: action.summary, steps: history.length };
        }
        if (action.action === "fail") {
          emit({ status: "failed", step, error: action.reason });
          return { status: "failed", reason: action.reason, steps: history.length };
        }

        const safety = evaluateActionSafety(action, observation, { agentMode });
        if (safety.decision === "block") {
          emit({ status: "blocked", step, message: safety.reason });
          return { status: "blocked", reason: safety.reason, steps: history.length };
        }

        if (safety.decision === "tutor_highlight") {
          emit({
            status: "tutor_suggestion",
            step,
            action,
            message: safety.reason,
          });
          return {
            status: "tutor_suggestion",
            action,
            steps: history.length + 1,
          };
        }

        if (safety.decision === "confirm") {
          emit({
            status: "confirm_required",
            step,
            action,
            message: safety.reason,
          });
          const approved = await this._waitForConfirmation();
          if (!approved || controller.signal.aborted) {
            emit({ status: "cancelled", step, message: "Action declined or cancelled" });
            return { status: "cancelled", steps: history.length };
          }
        }

        emit({ status: "executing", step, action, message: `Step ${step}: ${action.action}` });
        const execResult = await execute(action, controller.signal);
        lastCursor = safeCursorPoint();

        history.push({
          step,
          action: action.action,
          summary: `${action.action}${action.targetName ? ` "${action.targetName}"` : ""} -> ${
            execResult?.success ? "ok" : execResult?.error || "failed"
          }`,
        });

        await new Promise((r) => setTimeout(r, 250));
      }

      emit({ status: "failed", error: `Reached max steps (${maxSteps})` });
      return { status: "failed", reason: "max_steps_reached", steps: history.length };
    } catch (err) {
      if (controller.signal.aborted) {
        emit({ status: "cancelled", message: "Stopped by user" });
        return { status: "cancelled", steps: history.length };
      }
      emit({ status: "failed", error: err.message });
      return { status: "failed", reason: err.message, steps: history.length };
    } finally {
      this.activeRun = null;
      this.pendingConfirmation = null;
    }
  }
}

module.exports = {
  SkydiveAgentLoop,
  executeAgentAction,
};
