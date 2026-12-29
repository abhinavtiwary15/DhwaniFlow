const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { app, desktopCapturer, screen } = require("electron");

function resolveUiaHelperScript() {
  if (app?.isPackaged) {
    return path.join(process.resourcesPath, "windows-uia-helper.ps1");
  }
  return path.resolve(__dirname, "../../../resources/windows-uia-helper.ps1");
}

function resolveOcrHelperScript() {
  if (app?.isPackaged) {
    return path.join(process.resourcesPath, "windows-ocr-helper.ps1");
  }
  return path.resolve(__dirname, "../../../resources/windows-ocr-helper.ps1");
}

function runPowerShellJsonHelper({
  script,
  args = [],
  timeoutMs = 4000,
  existsSyncFn = fs.existsSync,
  spawnFn = spawn,
  onSuccess,
  onError,
}) {
  if (!existsSyncFn(script)) {
    return Promise.resolve(onError());
  }

  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let child;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawnFn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          script,
          ...args,
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );
      child.stdout?.on("data", (d) => {
        if (stdout.length < 512 * 1024) stdout += d.toString("utf8");
      });
      child.once("error", () => finish(onError()));
      child.once("close", (code) => {
        if (code !== 0 || !stdout.trim()) {
          finish(onError());
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          finish(onSuccess(parsed));
        } catch {
          finish(onError());
        }
      });
      timer = setTimeout(() => {
        try {
          child?.kill();
        } catch {
          // Ignore kill errors after timeout.
        }
        finish(onError());
      }, timeoutMs);
    } catch {
      finish(onError());
    }
  });
}

function normalizeHwndValue(value) {
  if (value === undefined || value === null) return "";
  const str = String(value).trim();
  if (!str) return "";
  try {
    return BigInt(str).toString(10);
  } catch {
    return str.toLowerCase();
  }
}

function hwndEquals(a, b) {
  const na = normalizeHwndValue(a);
  const nb = normalizeHwndValue(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return na === nb;
}

function queryWindowsUiaTree({
  maxElements = 60,
  targetHwnd = null,
  timeoutMs = 4000,
  platform = process.platform,
  existsSyncFn = fs.existsSync,
  spawnFn = spawn,
} = {}) {
  if (platform !== "win32") {
    return Promise.resolve({
      windowTitle: "",
      processName: "",
      hwnd: null,
      sensitiveContext: false,
      uiaUnavailable: false,
      elements: [],
    });
  }

  const failClosed = () => ({
    windowTitle: "",
    processName: "",
    hwnd: null,
    sensitiveContext: true,
    uiaUnavailable: true,
    elements: [],
  });

  const args = ["-MaxElements", String(maxElements)];
  if (targetHwnd != null && String(targetHwnd).trim() !== "") {
    args.push("-TargetHwnd", String(targetHwnd));
  }

  return runPowerShellJsonHelper({
    script: resolveUiaHelperScript(),
    args,
    timeoutMs,
    existsSyncFn,
    spawnFn,
    onError: failClosed,
    onSuccess: (parsed) => ({
      windowTitle: String(parsed.windowTitle || ""),
      processName: String(parsed.processName || ""),
      hwnd: parsed.hwnd ?? null,
      windowBounds: parsed.windowBounds ?? null,
      sensitiveContext: Boolean(parsed.sensitiveContext),
      uiaUnavailable: false,
      elements: Array.isArray(parsed.elements) ? parsed.elements : [],
    }),
  });
}

function normalizeBounds(bounds) {
  if (!bounds || typeof bounds !== "object") return null;
  const x = Number(bounds.x);
  const y = Number(bounds.y);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  if (width <= 0 || height <= 0) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function queryWindowsOcr({
  timeoutMs = 3500,
  platform = process.platform,
  existsSyncFn = fs.existsSync,
  spawnFn = spawn,
  displayBounds = null,
  windowBounds = null,
  cropBounds = null,
} = {}) {
  const fallback = () => ({
    ocrAvailable: false,
    text: "",
    lines: [],
  });

  if (platform !== "win32") {
    return Promise.resolve(fallback());
  }

  const targetBounds = normalizeBounds(cropBounds || windowBounds || displayBounds);
  const args = targetBounds
    ? [
        "-X",
        String(targetBounds.x),
        "-Y",
        String(targetBounds.y),
        "-Width",
        String(targetBounds.width),
        "-Height",
        String(targetBounds.height),
      ]
    : [];

  return runPowerShellJsonHelper({
    script: resolveOcrHelperScript(),
    args,
    timeoutMs,
    existsSyncFn,
    spawnFn,
    onError: fallback,
    onSuccess: (parsed) => ({
      ocrAvailable: Boolean(parsed.ocrAvailable),
      text: typeof parsed.text === "string" ? parsed.text : String(parsed.text || ""),
      lines: Array.isArray(parsed.lines) ? parsed.lines.map((l) => String(l)) : [],
    }),
  });
}

function getTargetDisplayInfo(targetDisplayBounds = null) {
  let display = null;
  try {
    const normalized = normalizeBounds(targetDisplayBounds);
    if (normalized && typeof screen?.getDisplayMatching === "function") {
      display = screen.getDisplayMatching(normalized);
    }
    if (!display) {
      const cursorPoint = screen?.getCursorScreenPoint?.();
      if (cursorPoint && typeof screen?.getDisplayNearestPoint === "function") {
        display = screen.getDisplayNearestPoint(cursorPoint);
      }
    }
  } catch {
    display = null;
  }
  if (!display) {
    display = screen?.getPrimaryDisplay?.() || null;
  }

  const displaySize = display?.size || { width: 1920, height: 1080 };
  const displayBounds = display?.bounds || {
    x: 0,
    y: 0,
    width: displaySize.width,
    height: displaySize.height,
  };
  const scaleFactor = display?.scaleFactor || 1;
  return { display, displaySize, displayBounds, scaleFactor };
}

async function capturePrimaryScreen({
  maxWidth = 1280,
  maxHeight = 720,
  displayBounds: targetDisplayBounds = null,
} = {}) {
  const { display, displaySize, displayBounds, scaleFactor } = getTargetDisplayInfo(targetDisplayBounds);
  const targetWidth = Math.min(maxWidth, displaySize.width);
  const targetHeight = Math.min(maxHeight, displaySize.height);

  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: targetWidth, height: targetHeight },
  });
  const displayId = display?.id != null ? String(display.id) : null;
  const primary =
    (displayId
      ? sources.find((s) => s?.display_id != null && String(s.display_id) === displayId)
      : null) || sources[0];

  if (!primary || !primary.thumbnail) {
    return {
      screenshotBase64: "",
      screenWidth: displaySize.width,
      screenHeight: displaySize.height,
      scaleFactor,
      displayBounds,
    };
  }
  const jpegBuffer = primary.thumbnail.toJPEG(75);
  return {
    screenshotBase64: jpegBuffer.toString("base64"),
    screenWidth: displaySize.width,
    screenHeight: displaySize.height,
    scaleFactor,
    displayBounds,
  };
}

function buildRedactedObservation({
  uiaUnavailable = false,
  screenshotSkippedReason = "sensitive_context",
  fallbackDisplay = null,
} = {}) {
  const displayInfo = fallbackDisplay || getTargetDisplayInfo();
  return {
    timestamp: Date.now(),
    windowTitle: "",
    processName: "",
    hwnd: null,
    sensitiveContext: true,
    uiaUnavailable: Boolean(uiaUnavailable),
    privacyRedacted: true,
    elements: [],
    ocrText: "",
    ocrLines: [],
    screenshotBase64: "",
    screenshotSent: false,
    screenshotSkippedReason,
    screenWidth: displayInfo.displaySize.width,
    screenHeight: displayInfo.displaySize.height,
    scaleFactor: displayInfo.scaleFactor,
    displayBounds: displayInfo.displayBounds,
  };
}

function hasUiaIdentityChanged(beforeUia, afterUia, targetHwnd = null) {
  if (!afterUia) return true;
  if ((beforeUia?.windowTitle || "") !== (afterUia?.windowTitle || "")) return true;
  if ((beforeUia?.processName || "") !== (afterUia?.processName || "")) return true;
  if (beforeUia?.hwnd != null || afterUia?.hwnd != null) {
    if (!hwndEquals(beforeUia?.hwnd, afterUia?.hwnd)) return true;
  }
  if (targetHwnd != null && afterUia?.hwnd != null && !hwndEquals(afterUia.hwnd, targetHwnd)) {
    return true;
  }
  return false;
}

async function observeScreen({
  includeScreenshot = true,
  selectiveVision = false,
  forceVision = false,
  screenshotBudgetRemaining = Infinity,
  targetHwnd = null,
  targetProcessName = null,
  queryUia = queryWindowsUiaTree,
  recheckUia = null,
  queryOcr = queryWindowsOcr,
  captureScreen = capturePrimaryScreen,
} = {}) {
  // Privacy-first: always inspect UIA foreground context BEFORE OCR or screen capture.
  const uia = await queryUia(targetHwnd != null ? { targetHwnd } : undefined);

  const uiaUnavailable = Boolean(uia?.uiaUnavailable);
  const sensitiveContext = Boolean(uia?.sensitiveContext) || uiaUnavailable;
  const initialTargetMismatch =
    (targetHwnd != null && uia?.hwnd != null && !hwndEquals(uia.hwnd, targetHwnd)) ||
    (targetProcessName &&
      uia?.processName &&
      String(uia.processName).toLowerCase() !== String(targetProcessName).toLowerCase());

  if (sensitiveContext || initialTargetMismatch) {
    return buildRedactedObservation({
      uiaUnavailable,
      screenshotSkippedReason: sensitiveContext ? "sensitive_context" : "target_changed",
    });
  }

  const targetDisplay = getTargetDisplayInfo(uia?.displayBounds || null);
  const targetBinding = {
    hwnd: uia?.hwnd ?? targetHwnd ?? null,
    processName: uia?.processName || "",
    windowTitle: uia?.windowTitle || "",
    displayBounds: uia?.displayBounds || targetDisplay.displayBounds,
    windowBounds: uia?.windowBounds || null,
  };

  const ocr = await queryOcr(targetBinding);
  const elements = Array.isArray(uia?.elements) ? uia.elements : [];
  const rawOcrText = typeof ocr?.text === "string" ? ocr.text : "";
  const rawOcrLines = Array.isArray(ocr?.lines) ? ocr.lines : [];

  let screenshotBase64 = "";
  let screenshotSent = false;
  let screenshotSkippedReason = "";
  const ocrText = rawOcrText;
  const ocrLines = rawOcrLines;
  let screenData = null;

  if (!includeScreenshot || screenshotBudgetRemaining <= 0) {
    screenshotSkippedReason = "budget_exhausted";
  } else if (
    selectiveVision &&
    !forceVision &&
    (elements.length >= 5 || rawOcrText.length >= 40)
  ) {
    screenshotSkippedReason = "selective_context_sufficient";
  } else {
    screenData = await captureScreen(targetBinding);
    screenshotBase64 = screenData?.screenshotBase64 || "";
    screenshotSent = Boolean(screenshotBase64);
    if (!screenshotSent) {
      screenshotSkippedReason = "capture_empty";
    }
  }

  const recheckFn =
    typeof recheckUia === "function" ? recheckUia : screenData ? queryUia : null;
  if (recheckFn) {
    const afterUia = await recheckFn(targetHwnd != null ? { targetHwnd } : undefined);
    const afterUnavailable = Boolean(afterUia?.uiaUnavailable);
    const afterSensitive = Boolean(afterUia?.sensitiveContext) || afterUnavailable;
    const identityChanged = hasUiaIdentityChanged(uia, afterUia, targetHwnd);
    if (afterSensitive || identityChanged) {
      return buildRedactedObservation({
        uiaUnavailable: afterUnavailable,
        screenshotSkippedReason: afterSensitive ? "sensitive_context" : "target_changed",
      });
    }
  }

  const fallbackDisplay =
    screenData?.screenWidth != null &&
    screenData?.screenHeight != null &&
    screenData?.scaleFactor != null &&
    screenData?.displayBounds != null
      ? null
      : targetDisplay;

  return {
    timestamp: Date.now(),
    windowTitle: targetBinding.windowTitle,
    processName: targetBinding.processName,
    hwnd: targetBinding.hwnd,
    sensitiveContext: false,
    uiaUnavailable: false,
    privacyRedacted: false,
    elements,
    ocrText,
    ocrLines,
    screenshotBase64,
    screenshotSent,
    screenshotSkippedReason,
    screenWidth: screenData?.screenWidth ?? fallbackDisplay.displaySize.width,
    screenHeight: screenData?.screenHeight ?? fallbackDisplay.displaySize.height,
    scaleFactor: screenData?.scaleFactor ?? fallbackDisplay.scaleFactor,
    displayBounds: screenData?.displayBounds ?? fallbackDisplay.displayBounds,
  };
}

module.exports = {
  resolveUiaHelperScript,
  resolveOcrHelperScript,
  queryWindowsUiaTree,
  queryWindowsOcr,
  capturePrimaryScreen,
  observeScreen,
};
