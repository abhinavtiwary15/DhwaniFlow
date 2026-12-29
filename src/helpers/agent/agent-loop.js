const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { app, screen } = require("electron");
const { observeScreen } = require("./screen-observer");
const { planNextAction } = require("./vlm-client");
const { evaluateActionSafety } = require("./safety-policy");
const { routeDecision, resolveInferenceTarget } = require("./smart-router");
const { executeAction } = require("../commands/executor");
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
      if (pasteRes?.pasted !== true) {
        return {
          success: false,
          error: pasteRes?.error || "Clipboard paste failed",
        };
      }
      if (action.pressEnter) {
        const enterRes = await runHelperAction("press", "enter", "", signal);
        if (!enterRes?.success) {
          return enterRes;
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
    if (!this.pendingConfirmation) return false;
    if (token !== undefined && token !== null) {
      if (typeof token !== "object") return false;
      if (token.runId !== undefined && token.runId !== this.pendingConfirmation.runId) {
        return false;
      }
      if (token.step !== undefined && token.step !== this.pendingConfirmation.step) {
        return false;
      }
    }
    this.pendingConfirmation.resolve(Boolean(approved));
    this.pendingConfirmation = null;
    return true;
  }

  _waitForConfirmation(runId, step) {
    return new Promise((resolve) => {
      this.pendingConfirmation = { resolve, runId, step };
    });
  }

  confirmCloudConsent(approved, token) {
    if (!this.pendingCloudConsent) return false;
    if (token !== undefined && token !== null) {
      if (typeof token !== "object") return false;
      if (token.runId !== undefined && token.runId !== this.pendingCloudConsent.runId) {
        return false;
      }
    }
    this.pendingCloudConsent.resolve(Boolean(approved));
    this.pendingCloudConsent = null;
    return true;
  }

  _waitForCloudConsent(runId) {
    return new Promise((resolve) => {
      this.pendingCloudConsent = { resolve, runId };
    });
  }

  async run({
    goal,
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
    onUpdate,
    observe = observeScreen,
    plan = planNextAction,
    execute = (act, signal) => executeAgentAction(act, this.deps, signal),
  }) {
    if (this.activeRun) {
      return { status: "busy", error: "An agent run is already in progress." };
    }

    const runId = crypto.randomUUID();
    const controller = new AbortController();
    this.activeRun = { runId, goal, controller, startedAt: Date.now() };
    const history = [];

    const emit = (payload) => {
      onUpdate?.({ runId, goal, step: history.length, ...payload });
    };

    try {
      // 1. Smart Router Tier 1: Local Fast-Path (<50ms deterministic command tier)
      const initialRoute = routeDecision({
        goal,
        agentMode,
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
        emit({ status: "fast_path", message: `Fast-path: ${fastMatch.commandId}` });
        const cmd = { commandId: fastMatch.commandId, params: fastMatch.params || {} };
        const fastRes =
          typeof this.deps.executeCommand === "function"
            ? await this.deps.executeCommand(cmd)
            : await executeAction(cmd, {
                clipboardManager: this.deps.clipboardManager,
                signal: controller.signal,
              });
        if (typeof commandHandler?._remember === "function") {
          commandHandler._remember({
            text: goal,
            commandId: fastMatch.commandId,
            status: fastRes?.success ? "executed" : "failed",
            error: fastRes?.error,
          });
        }
        if (fastRes?.success) {
          emit({ status: "done", summary: `Executed local command: ${fastMatch.commandId}` });
          return {
            status: "done",
            runId,
            fastPath: true,
            summary: fastMatch.commandId,
            steps: 1,
          };
        }
      }

      let taskCloudConsent = Boolean(cloudConsentGranted);
      let isLocalAvailable = localAvailable !== false;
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

        let target = resolveInferenceTarget({
          vlmEndpoint,
          vlmModel,
          cloudEndpoint,
          cloudApiKey,
          cloudModel,
          useCloudFallback,
          localAvailable: isLocalAvailable,
          cloudConsentGranted: taskCloudConsent,
          runId,
        });

        const obtainCloudConsentIfNeeded = async () => {
          if (!target.requiresConsent) return true;
          const consentPromise = this._waitForCloudConsent(runId);
          emit({
            status: "cloud_consent_required",
            step,
            endpoint: target.endpoint,
            hasScreenshot: Boolean(observation?.screenshotBase64),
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
          taskCloudConsent = true;
          target = resolveInferenceTarget({
            vlmEndpoint,
            vlmModel,
            cloudEndpoint,
            cloudApiKey,
            cloudModel,
            useCloudFallback,
            localAvailable: isLocalAvailable,
            cloudConsentGranted: true,
            runId,
          });
          return true;
        };

        if (!(await obtainCloudConsentIfNeeded())) {
          return { status: "cancelled", runId, reason: "cloud_consent_declined", steps: history.length };
        }

        if (target.target === "unavailable") {
          emit({ status: "failed", step, error: target.reason });
          return { status: "failed", reason: target.reason, steps: history.length };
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
            history,
            endpoint: target.endpoint,
            model: target.model,
            apiKey: target.apiKey,
            allowCloud: target.allowCloud,
            signal: controller.signal,
          });
        } catch (planErr) {
          if (target.tier === 2 && cloudEndpoint && !controller.signal.aborted) {
            isLocalAvailable = false;
            target = resolveInferenceTarget({
              vlmEndpoint,
              vlmModel,
              cloudEndpoint,
              cloudApiKey,
              cloudModel,
              useCloudFallback: true,
              localAvailable: false,
              cloudConsentGranted: taskCloudConsent,
              runId,
            });
            if (!(await obtainCloudConsentIfNeeded())) {
              return { status: "cancelled", runId, reason: "cloud_consent_declined", steps: history.length };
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
                history,
                endpoint: target.endpoint,
                model: target.model,
                apiKey: target.apiKey,
                allowCloud: target.allowCloud,
                signal: controller.signal,
              });
            } else {
              throw planErr;
            }
          } else {
            throw planErr;
          }
        }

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
          emit({
            status: "tutor_suggestion",
            step,
            action,
            annotation,
            message: safety.reason,
          });
          return {
            status: "tutor_suggestion",
            action,
            annotation,
            steps: history.length + 1,
          };
        }

        if (safety.decision === "confirm") {
          const confirmationPromise = this._waitForConfirmation(runId, step);
          emit({
            status: "confirm_required",
            step,
            action,
            message: safety.reason,
          });
          const approved = await confirmationPromise;
          if (!approved || controller.signal.aborted) {
            emit({ status: "cancelled", step, message: "Action declined or cancelled" });
            return { status: "cancelled", runId, steps: history.length };
          }
        }

        emit({ status: "executing", step, action, message: `Step ${step}: ${action.action}` });
        const execResult = await execute(action, controller.signal);
        lastCursor = safeCursorPoint();

        await new Promise((r) => setTimeout(r, 250));

        let postObs = null;
        if (execResult?.success && !controller.signal.aborted && typeof observe === "function") {
          try {
            postObs = await observe();
          } catch {
            postObs = null;
          }
        }

        const execSuccess = Boolean(execResult?.success);
        history.push({
          step,
          action: action.action,
          execSuccess,
          verifiedWindowTitle: postObs?.windowTitle ?? "",
          verifiedProcessName: postObs?.processName ?? "",
          summary: `${action.action}${action.targetName ? ` "${action.targetName}"` : ""} -> ${
            execSuccess ? "ok" : execResult?.error || "failed"
          }`,
        });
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
      this.pendingCloudConsent = null;
    }
  }
}

module.exports = {
  SkydiveAgentLoop,
  executeAgentAction,
};
