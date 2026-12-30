const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const targetLocks = new Map();

function hwndEquals(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const sa = String(a).trim().toLowerCase();
  const sb = String(b).trim().toLowerCase();
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  const na = Number(sa);
  const nb = Number(sb);
  return Number.isFinite(na) && Number.isFinite(nb) && na === nb;
}

function processNameMatches(expected, actual) {
  const e = String(expected || "")
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, "");
  const a = String(actual || "")
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (!e || !a) return true;
  return e === a;
}

async function withTargetLock(targetKey, fn, signal) {
  if (signal?.aborted) {
    return {
      success: false,
      cancelled: true,
      error: "Cancelled while waiting for target lock",
    };
  }

  const key = String(targetKey || "default");
  const prev = targetLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const queued = prev.then(() => next);
  targetLocks.set(key, queued);
  try {
    if (signal) {
      const abortedWhileWaiting = await new Promise((resolve) => {
        if (signal.aborted) {
          resolve(true);
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          resolve(true);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        prev.then(() => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(false);
        });
      });
      if (abortedWhileWaiting || signal.aborted) {
        return {
          success: false,
          cancelled: true,
          error: "Cancelled while waiting for target lock",
        };
      }
    } else {
      await prev;
    }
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
  if (payload.controlId) args.push("-ControlId", String(payload.controlId));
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
              dispatched: parsed.dispatched === true,
              controlId: String(parsed.controlId || ""),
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
  const dispatchToHelper = async (payload) => {
    const lockedRes = await withTargetLock(
      lockKey,
      async () => {
        const readbackTarget = {
          ...targetWindow,
          ...(payload.action === "type" ? {
            elementId: payload.elementId,
            targetName: payload.targetName,
          } : {}),
        };
        const preCheck = await readbackBackgroundTarget(readbackTarget, deps, signal);
        if (signal?.aborted || preCheck?.method === "cancelled") {
          return {
            success: false,
            dispatched: false,
            cancelled: true,
            background: true,
            method: "cancelled",
            hwnd: targetWindow.hwnd,
            error: "Action cancelled",
          };
        }

        const hwndMismatch = Boolean(preCheck?.hwnd) && !hwndEquals(preCheck.hwnd, targetWindow.hwnd);
        const procMismatch = !processNameMatches(targetWindow.processName, preCheck?.processName);
        if (!preCheck?.success || hwndMismatch || procMismatch) {
          return {
            success: false,
            dispatched: false,
            background: true,
            method: "validation",
            hwnd: targetWindow.hwnd,
            error: "Bound target window closed or changed",
          };
        }

        if (payload.action === "type" && runHelper === runBackgroundHelper && !preCheck.controlId) {
          return { success: false, dispatched: false, background: true, method: "validation", error: "Editor identity unavailable" };
        }
        const res = await runHelper({ ...payload, ...(payload.action === "type" && preCheck.controlId ? { controlId: preCheck.controlId } : {}) }, deps, signal);
        const success = Boolean(res?.success);
        const method = String(res?.method || "background-helper");
        const resolvedHwnd = String(res?.hwnd || targetWindow.hwnd || "");
        if (!success) {
          return {
            success: false,
            dispatched: res?.dispatched === true || res?.method === "cancelled" ||
              /timed out|empty output|exited/.test(String(res?.error || "")),
            background: true,
            method,
            hwnd: resolvedHwnd,
            readbackText: "",
            readbackVerified: false,
            error: String(res?.error || ""),
          };
        }

        if (deps.skipReadback === true) {
          return {
            success: true,
            dispatched: true,
            background: true,
            method,
            hwnd: resolvedHwnd,
            readbackVerified: false,
            error: String(res?.error || ""),
          };
        }

        const postReadback = await readbackBackgroundTarget(
          {
            hwnd: resolvedHwnd || targetWindow.hwnd,
            processName: targetWindow.processName,
            windowTitle: targetWindow.windowTitle,
            elementId: payload.elementId,
            targetName: payload.targetName,
          },
          deps,
          signal
        );
        const matchingControl = !preCheck.controlId || preCheck.controlId === postReadback?.controlId;
        const readbackText = matchingControl && typeof postReadback?.text === "string" ? postReadback.text : "";
        const beforeReadbackText = typeof preCheck?.text === "string" ? preCheck.text : "";
        let readbackVerified = matchingControl && Boolean(postReadback?.success);
        if (readbackVerified && payload.action === "type" && typeof payload.text === "string" && payload.text.trim()) {
          const typed = payload.text.trim().toLowerCase();
          readbackVerified = readbackText.toLowerCase().includes(typed) &&
            !beforeReadbackText.toLowerCase().includes(typed);
        }

        return {
          success: true,
          dispatched: true,
          background: true,
          method,
          hwnd: resolvedHwnd,
          readbackText,
          beforeReadbackText,
          readbackVerified,
          error: String(res?.error || ""),
        };
      },
      signal
    );

    if (lockedRes?.cancelled && lockedRes.dispatched === undefined) {
      return {
        success: false,
        dispatched: false,
        cancelled: true,
        background: true,
        method: "cancelled",
        hwnd: targetWindow.hwnd,
        error: lockedRes.error || "Cancelled while waiting for target lock",
      };
    }
    return lockedRes;
  };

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

function readbackBackgroundTarget(target = {}, deps = {}, signal) {
  const runHelper = deps.runHelper || runBackgroundHelper;
  return runHelper(
    {
      action: "readback",
      hwnd: target?.hwnd ? String(target.hwnd) : "",
      processName: target?.processName || "",
      windowTitle: target?.windowTitle || "",
      ...(Number.isInteger(target?.elementId) && target.elementId > 0
        ? { elementId: target.elementId }
        : {}),
      ...(target?.targetName ? { targetName: String(target.targetName) } : {}),
    },
    deps,
    signal
  );
}

function listBackgroundWindows(deps = {}, signal) {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") {
    return Promise.resolve([]);
  }
  if (signal?.aborted) {
    return Promise.resolve([]);
  }
  if (typeof deps.listWindowsFn === "function") {
    return Promise.resolve(deps.listWindowsFn(signal));
  }

  const spawnFn = deps.spawnFn || spawn;
  const timeoutMs = Number.isFinite(deps.timeoutMs) ? deps.timeoutMs : 5000;
  const psCommand = [
    "Add-Type @'",
    "using System;",
    "using System.Collections.Generic;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public class DhwaniFlowWinEnum {",
    "  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
    "  public static List<IntPtr> List() {",
    "    var res = new List<IntPtr>();",
    "    EnumWindows((h, l) => { if (IsWindowVisible(h)) res.Add(h); return true; }, IntPtr.Zero);",
    "    return res;",
    "  }",
    "}",
    "'@",
    "$out = @()",
    "foreach ($h in [DhwaniFlowWinEnum]::List()) {",
    "  $sb = New-Object System.Text.StringBuilder 512",
    "  [void][DhwaniFlowWinEnum]::GetWindowText($h, $sb, 512)",
    "  $title = $sb.ToString().Trim()",
    "  if ([string]::IsNullOrWhiteSpace($title)) { continue }",
    "  $wpid = [uint32]0",
    "  [void][DhwaniFlowWinEnum]::GetWindowThreadProcessId($h, [ref]$wpid)",
    '  $procName = ""',
    "  if ($wpid -ne 0) { try { $p = Get-Process -Id $wpid -ErrorAction SilentlyContinue; if ($p) { $procName = [string]$p.ProcessName } } catch {} }",
    '  $out += [pscustomobject]@{ hwnd = ("0x{0:X}" -f $h.ToInt64()); processName = $procName; windowTitle = $title }',
    "}",
    "$out | ConvertTo-Json -Compress",
  ].join("; ");

  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let child;
    let timer;

    const finish = (rows) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(rows);
    };

    const onAbort = () => {
      try {
        child?.kill();
      } catch {}
      finish([]);
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      child = spawnFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psCommand],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );

      child.stdout?.on("data", (chunk) => {
        if (stdout.length < 256 * 1024) {
          stdout += chunk.toString("utf8");
        }
      });

      child.once("error", () => finish([]));
      child.once("close", () => {
        const trimmed = stdout.trim();
        if (!trimmed) {
          finish([]);
          return;
        }
        try {
          const parsed = JSON.parse(trimmed);
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          finish(
            arr
              .filter((w) => w && typeof w === "object" && w.hwnd)
              .map((w) => ({
                hwnd: String(w.hwnd),
                processName: String(w.processName || ""),
                windowTitle: String(w.windowTitle || ""),
              }))
          );
        } catch {
          finish([]);
        }
      });

      timer = setTimeout(() => {
        try {
          child?.kill();
        } catch {}
        finish([]);
      }, timeoutMs);
    } catch {
      finish([]);
    }
  });
}

module.exports = {
  executeBackgroundAction,
  runBackgroundHelper,
  readbackBackgroundTarget,
  listBackgroundWindows,
  resolveBackgroundHelperScript,
  buildHelperCliArgs,
  withTargetLock,
};
