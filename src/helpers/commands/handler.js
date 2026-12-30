const { randomUUID } = require("node:crypto");
const { parseCommand } = require("./index");
const { executeAction } = require("./executor");
const { evaluateCommandSafety } = require("../agent/safety-policy");

const CONFIRM_TIMEOUT_MS = 15000,
  EXECUTION_TIMEOUT_MS = 6000,
  OVERLAY_DISMISS_MS = 1200;

function hasTargetWindowChanged(beforeObs, afterObs) {
  if (!beforeObs || !afterObs) return false;
  if ((beforeObs.windowTitle || "") !== (afterObs.windowTitle || "")) return true;
  if ((beforeObs.processName || "") !== (afterObs.processName || "")) return true;
  if (String(beforeObs.hwnd ?? "") !== String(afterObs.hwnd ?? "")) return true;
  return false;
}

class CommandHandler {
  constructor({
    execute = executeAction,
    getObservation = () => ({}),
    confirmTimeoutMs = CONFIRM_TIMEOUT_MS,
  } = {}) {
    this.execute = execute;
    this.getObservation = getObservation;
    this.confirmTimeoutMs = confirmTimeoutMs;
    this.history = [];
    this.pending = null;
    this.historyEnabled = () => true;
    this.pasteOptions = () => ({});
  }
  setDependencies({
    windowManager,
    clipboardManager,
    historyEnabled,
    pasteOptions,
    getObservation,
  }) {
    this.windowManager = windowManager;
    this.clipboardManager = clipboardManager;
    if (historyEnabled) this.historyEnabled = historyEnabled;
    if (pasteOptions) this.pasteOptions = pasteOptions;
    if (getObservation) this.getObservation = getObservation;
  }
  getHistory() {
    if (!this.historyEnabled()) this.history = [];
    return this.history.slice();
  }
  clearHistory() {
    this.history = [];
    return { success: true };
  }
  _remember(entry) {
    if (!this.historyEnabled()) {
      this.history = [];
      return;
    }
    this.history.unshift({ id: Date.now() + Math.random(), timestamp: Date.now(), ...entry });
    this.history.length = Math.min(50, this.history.length);
  }
  _getActiveWindow() {
    const win = this.windowManager?.mainWindow;
    return win && !win.isDestroyed() ? win : null;
  }
  _notifyOverlay(payload) {
    clearTimeout(this.dismissTimer);
    const win = this._getActiveWindow();
    if (win) win.webContents.send("command-overlay-update", payload);
    this.windowManager?.sendToControlPanel?.("command-overlay-update", payload);
  }
  _dismissAfter(ms) {
    clearTimeout(this.dismissTimer);
    this.dismissTimer = setTimeout(() => this._notifyOverlay(null), ms);
  }
  _cancelPendingEntry(pending, { timedOut = false, reason, error } = {}) {
    this.pending = null;
    clearTimeout(pending.timer);
    pending.controller.abort();
    const resolvedReason = reason || (timedOut ? "Confirmation timed out" : undefined);
    this._remember({
      text: pending.raw,
      commandId: pending.parsed.commandId,
      status: "cancelled",
      ...(resolvedReason ? { reason: resolvedReason } : {}),
    });
    pending.resolve(
      timedOut
        ? {
            success: false,
            cancelled: true,
            timedOut: true,
            confirmId: pending.confirmId,
            error: "Command confirmation timed out",
          }
        : reason
          ? {
              success: false,
              cancelled: true,
              reason,
              confirmId: pending.confirmId,
              error: error || "Command confirmation cancelled",
            }
          : { success: true, cancelled: true, confirmId: pending.confirmId }
    );
    this._notifyOverlay({
      state: "cancelled",
      text: timedOut ? "timed out" : reason || "cancelled",
    });
    this._dismissAfter(800);
  }
  cancelPending() {
    const pending = this.pending;
    if (!pending) return false;
    this._cancelPendingEntry(pending);
    return true;
  }
  confirmPending(approved, confirmId, observation) {
    if (typeof approved !== "boolean") return false;
    const pending = this.pending;
    if (!pending || !pending.awaitingConfirmation) return false;
    if (confirmId !== undefined && pending.confirmId !== confirmId) return false;
    if (!approved) {
      this._cancelPendingEntry(pending);
      return true;
    }

    const recheckObservation = observation ?? this.getObservation();
    if (
      !recheckObservation ||
      recheckObservation.sensitiveContext ||
      recheckObservation.uiaUnavailable
    ) {
      this.pending = null;
      clearTimeout(pending.timer);
      pending.controller.abort();
      const reason =
        "Sensitive window detected or UIA unavailable during pre-dispatch revalidation.";
      this._remember({
        text: pending.raw,
        commandId: pending.parsed.commandId,
        status: "blocked",
        reason,
      });
      this._notifyOverlay({ state: "blocked", text: "blocked" });
      this._dismissAfter(OVERLAY_DISMISS_MS);
      pending.resolve({
        blocked: true,
        reason,
        commandId: pending.parsed.commandId,
      });
      return false;
    }

    if (
      hasTargetWindowChanged(pending.observation, recheckObservation) ||
      (["type_text", "press"].includes(pending.parsed.commandId) &&
        Object.hasOwn(pending.observation, "focusedControlId") &&
        (!pending.observation.focusedControlId ||
          pending.observation.focusedControlId !== recheckObservation.focusedControlId)) ||
      (pending.binding?.recipient &&
        pending.binding.recipient !== recheckObservation.recipient)
    ) {
      this._cancelPendingEntry(pending, {
        reason: "target_changed",
        error: "Target window changed after confirmation",
      });
      return false;
    }

    this.pending = null;
    clearTimeout(pending.timer);
    this._executeCommand(pending.parsed, pending.raw, pending.controller).then(pending.resolve);
    return true;
  }
  _executeCommand(parsed, raw, controller = new AbortController()) {
    return new Promise((resolve) => {
      const active = { parsed, raw, resolve, controller, timer: null };
      this.pending = active;
      const timeout = setTimeout(() => controller.abort(), EXECUTION_TIMEOUT_MS);
      const cancelled = new Promise((done) =>
        controller.signal.addEventListener(
          "abort",
          () => done({ success: false, cancelled: true, error: "Command cancelled or timed out" }),
          { once: true }
        )
      );
      Promise.race([
        this.execute(
          { commandId: parsed.commandId, params: parsed.params },
          {
            clipboardManager: this.clipboardManager,
            pasteOptions: this.pasteOptions(),
            signal: controller.signal,
          }
        ),
        cancelled,
      ])
        .catch(() => ({ success: false, error: "Command execution failed" }))
        .then((result) => {
          clearTimeout(timeout);
          if (this.pending !== active) return;
          this.pending = null;
          this._remember({
            text: raw,
            commandId: parsed.commandId,
            status: result.success ? "executed" : "failed",
            error: result.error,
          });
          this._notifyOverlay(null);
          resolve(result);
        });
    });
  }
  async handleTranscript(transcript, options = {}) {
    if (typeof transcript !== "string" || !transcript.trim() || transcript.length > 5000)
      return { unknown: true };
    this.cancelPending();
    const raw = transcript.trim(),
      parsed = parseCommand(raw);
    if (parsed.unknown) {
      this._notifyOverlay({ state: "unknown", text: "samajh nahi aaya" });
      this._dismissAfter(OVERLAY_DISMISS_MS);
      this._remember({ text: raw, status: "unknown", reason: parsed.reason });
      return parsed;
    }
    if (parsed.commandId === "cancel") {
      this._remember({ text: raw, commandId: "cancel", status: "cancelled" });
      this._notifyOverlay({ state: "cancelled", text: "cancelled" });
      this._dismissAfter(800);
      return { success: true, cancelled: true };
    }
    const observed = options.observation ?? this.getObservation();
    const observation = typeof observed?.then === "function" ? await observed : observed;
    const safety = evaluateCommandSafety(parsed, observation, options);
    if (safety.decision === "block") {
      this._notifyOverlay({ state: "blocked", text: "blocked" });
      this._dismissAfter(OVERLAY_DISMISS_MS);
      this._remember({
        text: raw,
        commandId: parsed.commandId,
        status: "blocked",
        reason: safety.reason || parsed.reason,
      });
      return parsed.blocked
        ? parsed
        : { blocked: true, reason: safety.reason, commandId: parsed.commandId };
    }
    if (safety.decision === "tutor_highlight") {
      this._remember({
        text: raw,
        commandId: parsed.commandId,
        status: "tutor_highlight",
        reason: safety.reason,
      });
      return {
        tutorHighlight: true,
        reason: safety.reason,
        commandId: parsed.commandId,
      };
    }
    if (safety.decision === "allow") {
      if (options.observation === undefined) {
        const recheckObservation = await this.getObservation();
        if (
          !recheckObservation ||
          recheckObservation.sensitiveContext ||
          recheckObservation.uiaUnavailable
        ) {
          const reason =
            "Sensitive window detected or UIA unavailable during pre-dispatch revalidation.";
          this._notifyOverlay({ state: "blocked", text: "blocked" });
          this._dismissAfter(OVERLAY_DISMISS_MS);
          this._remember({
            text: raw,
            commandId: parsed.commandId,
            status: "blocked",
            reason,
          });
          return { blocked: true, reason, commandId: parsed.commandId };
        }
        if (hasTargetWindowChanged(observation, recheckObservation)) {
          this._notifyOverlay({ state: "cancelled", text: "target_changed" });
          this._dismissAfter(800);
          this._remember({
            text: raw,
            commandId: parsed.commandId,
            status: "cancelled",
            reason: "target_changed",
          });
          return {
            success: false,
            cancelled: true,
            reason: "target_changed",
            error: "Target window changed before dispatch",
          };
        }
      }
      return this._executeCommand(parsed, raw);
    }
    const confirmId = randomUUID();
    const binding = {
      runId: options.runId || confirmId,
      step: options.step ?? 1,
      actionId: confirmId,
      targetHwnd: observation?.hwnd ?? null,
      targetProcessName: observation?.processName || "",
      targetWindowTitle: observation?.windowTitle || "",
      controlKey: parsed.commandId,
      recipient: options.recipient || observation?.recipient || "",
      text: raw,
    };
    return new Promise((resolve) => {
      const controller = new AbortController(),
        pending = {
          confirmId,
          awaitingConfirmation: true,
          binding,
          parsed,
          raw,
          observation,
          resolve,
          controller,
          timer: null,
        };
      this.pending = pending;
      pending.timer = setTimeout(() => {
        if (this.pending !== pending) return;
        this._cancelPendingEntry(pending, { timedOut: true });
      }, this.confirmTimeoutMs);
      const confirmation = {
        confirmId,
        commandId: parsed.commandId,
        params: parsed.params,
        transcript: raw,
        reason: safety.reason,
        label: this._formatActionLabel(parsed),
      };
      this._getActiveWindow()?.webContents.send("command-confirm-required", confirmation);
      this.windowManager?.sendToControlPanel?.("command-confirm-required", confirmation);
      this._notifyOverlay({
        state: "confirming",
        confirmId,
        text: `confirm: ${raw} → ${this._formatActionLabel(parsed)}`,
      });
    });
  }
  _formatActionLabel(result) {
    const values = Object.values(result.params || {});
    return (
      result.commandId +
      (result.commandId !== "type_text" && values.length ? `(${values.join(", ")})` : "")
    );
  }
}
const commandHandler = new CommandHandler();
module.exports = { CommandHandler, commandHandler, CONFIRM_TIMEOUT_MS, OVERLAY_DISMISS_MS };
