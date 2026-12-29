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

function queryWindowsUiaTree({
  maxElements = 60,
  timeoutMs = 4000,
  platform = process.platform,
  existsSyncFn = fs.existsSync,
  spawnFn = spawn,
} = {}) {
  if (platform !== "win32") {
    return Promise.resolve({
      windowTitle: "",
      processName: "",
      sensitiveContext: false,
      uiaUnavailable: false,
      elements: [],
    });
  }

  const failClosed = () => ({
    windowTitle: "",
    processName: "",
    sensitiveContext: true,
    uiaUnavailable: true,
    elements: [],
  });

  return runPowerShellJsonHelper({
    script: resolveUiaHelperScript(),
    args: ["-MaxElements", String(maxElements)],
    timeoutMs,
    existsSyncFn,
    spawnFn,
    onError: failClosed,
    onSuccess: (parsed) => ({
      windowTitle: String(parsed.windowTitle || ""),
      processName: String(parsed.processName || ""),
      sensitiveContext: Boolean(parsed.sensitiveContext),
      uiaUnavailable: false,
      elements: Array.isArray(parsed.elements) ? parsed.elements : [],
    }),
  });
}

function queryWindowsOcr({
  timeoutMs = 3500,
  platform = process.platform,
  existsSyncFn = fs.existsSync,
  spawnFn = spawn,
} = {}) {
  const fallback = () => ({
    ocrAvailable: false,
    text: "",
    lines: [],
  });

  if (platform !== "win32") {
    return Promise.resolve(fallback());
  }

  return runPowerShellJsonHelper({
    script: resolveOcrHelperScript(),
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

function getTargetDisplayInfo() {
  let display = null;
  try {
    const cursorPoint = screen?.getCursorScreenPoint?.();
    if (cursorPoint && typeof screen?.getDisplayNearestPoint === "function") {
      display = screen.getDisplayNearestPoint(cursorPoint);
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

async function capturePrimaryScreen({ maxWidth = 1280, maxHeight = 720 } = {}) {
  const { display, displaySize, displayBounds, scaleFactor } = getTargetDisplayInfo();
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

async function observeScreen({
  includeScreenshot = true,
  selectiveVision = false,
  forceVision = false,
  screenshotBudgetRemaining = Infinity,
  queryUia = queryWindowsUiaTree,
  queryOcr = queryWindowsOcr,
  captureScreen = capturePrimaryScreen,
} = {}) {
  const [uia, ocr] = await Promise.all([queryUia(), queryOcr()]);

  // ZeroDrag-style privacy protection: do not send screenshots or OCR text when
  // a password manager, lock screen, or UAC prompt is active, or when UIA fails.
  const uiaUnavailable = Boolean(uia?.uiaUnavailable);
  const sensitiveContext = Boolean(uia?.sensitiveContext) || uiaUnavailable;
  const elements = Array.isArray(uia?.elements) ? uia.elements : [];
  const rawOcrText = typeof ocr?.text === "string" ? ocr.text : "";
  const rawOcrLines = Array.isArray(ocr?.lines) ? ocr.lines : [];

  let screenshotBase64 = "";
  let screenshotSent = false;
  let screenshotSkippedReason = "";
  let ocrText = sensitiveContext ? "" : rawOcrText;
  let ocrLines = sensitiveContext ? [] : rawOcrLines;
  let screenData = null;

  if (sensitiveContext) {
    screenshotSkippedReason = "sensitive_context";
  } else if (!includeScreenshot || screenshotBudgetRemaining <= 0) {
    screenshotSkippedReason = "budget_exhausted";
  } else if (
    selectiveVision &&
    !forceVision &&
    (elements.length >= 5 || rawOcrText.length >= 40)
  ) {
    screenshotSkippedReason = "selective_context_sufficient";
  } else {
    screenData = await captureScreen();
    screenshotBase64 = screenData?.screenshotBase64 || "";
    screenshotSent = Boolean(screenshotBase64);
    if (!screenshotSent) {
      screenshotSkippedReason = "capture_empty";
    }
  }

  const fallbackDisplay =
    screenData?.screenWidth != null &&
    screenData?.screenHeight != null &&
    screenData?.scaleFactor != null &&
    screenData?.displayBounds != null
      ? null
      : getTargetDisplayInfo();

  return {
    timestamp: Date.now(),
    windowTitle: uia?.windowTitle || "",
    processName: uia?.processName || "",
    sensitiveContext,
    uiaUnavailable,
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
