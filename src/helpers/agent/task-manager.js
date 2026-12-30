const crypto = require("node:crypto");
const { SkydiveAgentLoop } = require("./agent-loop");

class AgentTaskManager {
  /**
   * Manages concurrent foreground (max 1) and background (max `maxConcurrentBackground`) agent runs.
   *
   * @param {object} [deps]
   */
  constructor(deps = {}) {
    const { maxConcurrentBackground = 3, LoopClass = SkydiveAgentLoop, ...loopDeps } = deps;
    this.deps = loopDeps;
    this.LoopClass = LoopClass;
    this.maxConcurrentBackground =
      Number.isFinite(maxConcurrentBackground) && maxConcurrentBackground >= 1
        ? Math.floor(maxConcurrentBackground)
        : 3;
    this.tasks = new Map();
    this.activePromises = new Map();
    this.isResetting = false;
  }

  _countByMode(mode) {
    let count = 0;
    for (const entry of this.tasks.values()) {
      if (entry.executionMode === mode) {
        count += 1;
      }
    }
    return count;
  }

  isAnyRunning() {
    return this.tasks.size > 0;
  }

  listActiveTasks() {
    return Array.from(this.tasks.values()).map((entry) => ({
      runId: entry.runId,
      goal: entry.goal,
      executionMode: entry.executionMode,
      targetWindow: entry.targetWindow || null,
      status: entry.status,
      step: entry.step,
      actionId: entry.actionId,
      requestId: entry.requestId,
      startedAt: entry.startedAt,
    }));
  }

  async startTask(options = {}) {
    if (this.isResetting) {
      return { status: "resetting", error: "App data reset in progress." };
    }

    const executionMode = options.executionMode ?? "foreground";
    if (executionMode !== "foreground" && executionMode !== "background") {
      throw new Error(`Invalid executionMode: ${executionMode}`);
    }

    if (executionMode === "foreground" && this._countByMode("foreground") >= 1) {
      return { status: "busy", error: "A foreground agent run is already in progress." };
    }

    if (
      executionMode === "background" &&
      this._countByMode("background") >= this.maxConcurrentBackground
    ) {
      return {
        status: "busy",
        error: `Maximum concurrent background tasks (${this.maxConcurrentBackground}) reached.`,
      };
    }

    const runId = options.runId || crypto.randomUUID();
    const loop = new this.LoopClass(this.deps);
    const startedAt = Date.now();
    const targetWindow =
      executionMode === "background" && options.targetWindow && typeof options.targetWindow === "object"
        ? {
            hwnd: options.targetWindow.hwnd || "",
            processName: options.targetWindow.processName || "",
            windowTitle: options.targetWindow.windowTitle || "",
          }
        : null;
    const taskEntry = {
      runId,
      goal: options.goal || "",
      executionMode,
      targetWindow,
      status: "starting",
      step: 0,
      startedAt,
      loop,
    };
    this.tasks.set(runId, taskEntry);

    const userOnUpdate = options.onUpdate;
    const wrappedOnUpdate = (payload) => {
      if (payload && typeof payload === "object") {
        taskEntry.actionId = payload.actionId;
        taskEntry.requestId = payload.requestId;
        if (typeof payload.status === "string") {
          taskEntry.status = payload.status;
        }
        if (typeof payload.step === "number") {
          taskEntry.step = payload.step;
        }
      }
      userOnUpdate?.(payload);
    };

    const runPromise = (async () => {
      try {
        return await loop.run({
          ...options,
          runId,
          executionMode,
          ...(targetWindow ? { targetWindow } : {}),
          onUpdate: wrappedOnUpdate,
        });
      } finally {
        this.tasks.delete(runId);
        this.activePromises.delete(runId);
      }
    })();

    this.activePromises.set(runId, runPromise);
    return await runPromise;
  }

  async beginResetAndDrain() {
    this.isResetting = true;
    this.cancelTask();
    const pending = Array.from(this.activePromises.values());
    await Promise.allSettled(pending);
    return { drainedCount: pending.length };
  }

  endReset() {
    this.isResetting = false;
  }

  cancelTask(runId) {
    const resolvedRunId =
      typeof runId === "string"
        ? runId
        : runId && typeof runId === "object" && typeof runId.runId === "string"
          ? runId.runId
          : undefined;

    if (resolvedRunId) {
      const entry = this.tasks.get(resolvedRunId);
      if (!entry) return false;
      return entry.loop.cancel("Cancelled by user", { runId: resolvedRunId });
    }

    let anyCancelled = false;
    for (const entry of this.tasks.values()) {
      if (entry.loop.cancel("Cancelled by user", { runId: entry.runId })) {
        anyCancelled = true;
      }
    }
    return anyCancelled;
  }

  confirmStep(approved, token = {}) {
    const { runId, step, actionId } = token && typeof token === "object" ? token : {};
    if (runId) {
      const entry = this.tasks.get(runId);
      if (!entry) return false;
      return entry.loop.confirmStep(Boolean(approved), { runId, step, ...(actionId !== undefined ? { actionId } : {}) });
    }

    const pending = [];
    for (const entry of this.tasks.values()) {
      if (entry.loop.pendingConfirmation) {
        pending.push(entry);
      }
    }
    if (pending.length !== 1) return false;
    return pending[0].loop.confirmStep(Boolean(approved), {
      runId: pending[0].runId,
      step,
    });
  }

  confirmCloudConsent(approved, token = {}) {
    const { runId, requestId } = token && typeof token === "object" ? token : {};
    if (runId) {
      const entry = this.tasks.get(runId);
      if (!entry) return false;
      return entry.loop.confirmCloudConsent(Boolean(approved), { runId, ...(requestId !== undefined ? { requestId } : {}) });
    }

    const pending = [];
    for (const entry of this.tasks.values()) {
      if (entry.loop.pendingCloudConsent) {
        pending.push(entry);
      }
    }
    if (pending.length !== 1) return false;
    return pending[0].loop.confirmCloudConsent(Boolean(approved), {
      runId: pending[0].runId,
    });
  }
}

module.exports = {
  AgentTaskManager,
};
