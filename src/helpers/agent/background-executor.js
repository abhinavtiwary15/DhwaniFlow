const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const targetLocks = new Map();

async function withTargetLock(targetKey, fn) {
  const key = String(targetKey || "default");
  const prev = targetLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const queued = prev.then(() => next);
  targetLocks.set(key, queued);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (targetLocks.get(key) === queued) {
      targetLocks.delete(key);
    }
  }
}

function getElectronApp() {
  try {
    return require("electron")?.app || null;
  } catch {
    return null;
  }
}

function resolveBackgroundHelperScript() {
  const app = getElectronApp();
  if (app?.isPackaged) {
    return path.join(process.resourcesPath, "windows-background-helper.ps1");
  }
  return path.resolve(__dirname, "../../../resources/windows-background-helper.ps1");
}

function buildHelperCliArgs(payload = {}) {
  const args = ["-Action", String(payload.action || "")];
  if (payload.processName) {
    args.push("-ProcessName", String(payload.processName));
  }
  if (payload.windowTitle) {
    args.push("-WindowTitle", String(payload.windowTitle));
  }
  if (payload.hwnd) {
    args.push("-Hwnd", String(payload.hwnd));
  }
  if (Number.isInteger(payload.elementId) && payload.elementId > 0) {
    args.push("-ElementId", String(payload.elementId));
  }
  if (payload.targetName) {
    args.push("-ElementName", String(payload.targetName));
  }
  if (Number.isFinite(payload.x)) {
    args.push("-X", String(Math.round(payload.x)));
  }
  if (Number.isFinite(payload.y)) {
    args.push("-Y", String(Math.round(payload.y)));
  }
  if (payload.button) {
    args.push("-Button", String(payload.button));
  }
  if (typeof payload.text === "string" && payload.text.length > 0) {
    args.push("-Text", payload.text);
  }
  if (payload.pressEnter) {
    args.push("-PressEnter");
  }
  if (payload.direction) {
    args.push("-Direction", String(payload.direction));
  }
  if (Number.isInteger(payload.amount)) {
    args.push("-Amount", String(payload.amount));
  }
  if (payload.keys) {
    args.push("-Keys", Array.isArray(payload.keys) ? payload.keys.join("+") : String(payload.keys));
  }
  return args;
}

function runBackgroundHelper(payload, deps = {}, signal) {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") {
    return Promise.resolve({
      success: false,
      background: true,
      method: "none",
      error: "Windows background helper unavailable on this OS",
    });
  }

  if (signal?.aborted) {
    return Promise.resolve({
      success: false,
      background: true,
      method: "cancelled",
      error: "Action cancelled",
    });
  }

  const script = deps.scriptPath || resolveBackgroundHelperScript();
  const existsSyncFn = deps.existsSyncFn || fs.existsSync;
  if (!existsSyncFn(script)) {
    return Promise.resolve({
      success: false,
      background: true,
      method: "none",
      error: `Background helper script not found: ${script}`,
    });
  }

  const spawnFn = deps.spawnFn || spawn;
  const timeoutMs = Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : 5000;
  const cliArgs = buildHelperCliArgs(payload);

  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let child;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      try {
        child?.kill();
      } catch {
        // Ignore kill errors on abort.
      }
      finish({
        success: false,
        background: true,
        method: "cancelled",
        error: "Action cancelled",
      });
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawnFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...cliArgs],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );

      child.stdout?.on("data", (chunk) => {
        if (stdout.length < 256 * 1024) {
          stdout += chunk.toString("utf8");
        }
      });

      child.once("error", () => {
        finish({
          success: false,
          background: true,
          method: "none",
          error: "Background helper failed to start",
        });
      });

      child.once("close", (code) => {
        const trimmed = stdout.trim();
        if (trimmed) {
          try {
            const parsed = JSON.parse(trimmed);
            finish({
              success: Boolean(parsed.success),
              background: true,
              method: String(parsed.method || "none"),
              hwnd: parsed.hwnd ? String(parsed.hwnd) : "",
              ...(parsed.text !== undefined ? { text: String(parsed.text) } : {}),
              ...(parsed.windowTitle !== undefined ? { windowTitle: String(parsed.windowTitle) } : {}),
              ...(parsed.processName !== undefined ? { processName: String(parsed.processName) } : {}),
              error: String(parsed.error || ""),
            });
            return;
          } catch {
            // Fall through to generic exit error.
          }
        }
        finish({
          success: false,
          background: true,
          method: "none",
          error: code === 0 ? "Background helper returned empty output" : `Background helper exited ${code}`,
        });
      });

      timer = setTimeout(() => {
        try {
          child?.kill();
        } catch {
          // Ignore kill errors on timeout.
        }
        finish({
          success: false,
          background: true,
          method: "none",
          error: "Background helper timed out",
        });
      }, timeoutMs);
    } catch {
      finish({
        success: false,
        background: true,
        method: "none",
        error: "Background helper spawn error",
      });
    }
  });
}

function waitWithSignal(ms, signal) {
  const duration = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (signal?.aborted) {
    return Promise.resolve({
      success: false,
      background: true,
      method: "cancelled",
      error: "Action cancelled",
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      finish({
        success: false,
        background: true,
        method: "cancelled",
        error: "Action cancelled",
      });
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      finish({
        success: true,
        background: true,
        method: "wait",
        error: "",
      });
    }, duration);
  });
}

async function executeBackgroundAction(action, observation, deps = {}, signal) {
  if (signal?.aborted) {
    return {
      success: false,
      dispatched: false,
      background: true,
      method: "cancelled",
      hwnd: "",
      error: "Action cancelled",
    };
  }

  if (!action || typeof action !== "object") {
    return {
      success: false,
      dispatched: false,
      background: true,
      method: "validation",
      hwnd: "",
      error: "Invalid action",
    };
  }

  if (observation?.sensitiveContext || observation?.uiaUnavailable) {
    return {
      success: false,
      dispatched: false,
      background: true,
      method: "blocked",
      hwnd: "",
      error: observation?.sensitiveContext
        ? "Blocked: sensitive context"
        : "Blocked: UIA unavailable",
    };
  }

  const runHelper = deps.runHelper || runBackgroundHelper;
  const boundHwnd = observation?.hwnd || action?.targetHwnd || "";
  const targetWindow = {
    processName: observation?.processName || action?.targetProcessName || "",
    windowTitle: observation?.windowTitle || action?.targetWindowTitle || "",
    hwnd: boundHwnd ? String(boundHwnd) : "",
  };

  const windowDirected = new Set(["click", "type", "scroll", "hotkey"]);
  if (windowDirected.has(action.action) && !targetWindow.hwnd) {
    return {
      success: false,
      dispatched: false,
      background: true,
      method: "validation",
      hwnd: "",
      error: "Missing bound target hwnd for background action",
    };
  }

  const lockKey = targetWindow.hwnd.toLowerCase();
  const dispatchToHelper = (payload) =>
    withTargetLock(lockKey, async () => {
      const res = await runHelper(payload, deps, signal);
      const success = Boolean(res?.success);
      return {
        success,
        dispatched: success,
        background: true,
        method: String(res?.method || "background-helper"),
        hwnd: String(res?.hwnd || targetWindow.hwnd || ""),
        error: String(res?.error || ""),
      };
    });

  switch (action.action) {
    case "click":
      return await dispatchToHelper({
        action: "click",
        ...targetWindow,
        elementId: action.elementId ?? 0,
        targetName: action.targetName || "",
        x: action.x ?? 0,
        y: action.y ?? 0,
        button: action.button || "left",
      });

    case "type":
      // Never touch system clipboard or foreground focus in background mode.
      return await dispatchToHelper({
        action: "type",
        ...targetWindow,
        elementId: action.elementId ?? 0,
        targetName: action.targetName || "",
        text: action.text || "",
        pressEnter: Boolean(action.pressEnter),
      });

    case "scroll":
      return await dispatchToHelper({
        action: "scroll",
        ...targetWindow,
        elementId: action.elementId ?? 0,
        targetName: action.targetName || "",
        direction: action.direction === "up" ? "up" : "down",
        amount: Number.isInteger(action.amount) ? action.amount : 3,
        x: action.x ?? 0,
        y: action.y ?? 0,
      });

    case "hotkey":
      return await dispatchToHelper({
        action: "hotkey",
        ...targetWindow,
        keys: Array.isArray(action.keys) ? action.keys.join("+") : String(action.keys || ""),
      });

    case "wait": {
      const waitRes = await waitWithSignal(action.ms, signal);
      return {
        ...waitRes,
        dispatched: false,
        hwnd: "",
      };
    }

    case "launch_app": {
      const execFn = deps.executeAction || require("../commands/executor").executeAction;
      const cmd = { commandId: "open_app", params: { appKey: action.appName } };
      const res = await execFn(cmd, { clipboardManager: deps.clipboardManager, signal });
      const success = Boolean(res?.success);
      return {
        success,
        dispatched: success,
        background: true,
        method: "launch_app",
        hwnd: "",
        error: success ? "" : String(res?.error || "Failed to launch app"),
      };
    }

    default:
      return {
        success: false,
        dispatched: false,
        background: true,
        method: "unsupported",
        hwnd: "",
        error: `Unsupported background action: ${action.action}`,
      };
  }
}

module.exports = {
  executeBackgroundAction,
  runBackgroundHelper,
  resolveBackgroundHelperScript,
  buildHelperCliArgs,
  withTargetLock,
};
