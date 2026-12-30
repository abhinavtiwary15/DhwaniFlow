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
  input = null,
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
        { windowsHide: true, stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] }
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
      if (input !== null) {
        child.stdin.on("error", () => finish(onError()));
        child.stdin.end(input, "ascii");
      }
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
    onSuccess: (parsed) => {
      const hwnd =
        parsed.hwnd != null && String(parsed.hwnd).trim() !== "" ? parsed.hwnd : null;
      const processName = String(parsed.processName || "").trim();
      const windowTitle = String(parsed.windowTitle || "").trim();
      const rawWindowBounds = hasBoundsRect(parsed.windowBounds);
      const displayBounds = normalizeBounds(parsed.displayBounds);
      const occluded = Boolean(parsed.occluded);
      const scaleFactor =
        Number.isFinite(Number(parsed.scaleFactor)) && Number(parsed.scaleFactor) > 0
          ? Number(parsed.scaleFactor)
          : 1;

      if (
        parsed.uiaUnavailable ||
        !hwnd ||
        !processName ||
        !windowTitle ||
        !rawWindowBounds ||
        !displayBounds
      ) {
        return failClosed();
      }

      return {
        windowTitle,
        processName,
        processId: parsed.processId ?? null,
        focusedControlId: String(parsed.focusedControlId || ""),
        hwnd,
        windowBounds: rawWindowBounds,
        displayBounds,
        scaleFactor,
        occluded,
        sensitiveContext: Boolean(parsed.sensitiveContext),
        uiaUnavailable: false,
        elements: Array.isArray(parsed.elements) ? parsed.elements : [],
      };
    },
  });
}

function hasBoundsRect(bounds) {
  if (!bounds || typeof bounds !== "object") return null;
  const x = Number(bounds.x);
  const y = Number(bounds.y);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function normalizeBounds(bounds) {
  const rect = hasBoundsRect(bounds);
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}

function queryWindowsOcr({
  timeoutMs = 3500,
  platform = process.platform,
  existsSyncFn = fs.existsSync,
  spawnFn = spawn,
  displayBounds = null,
  windowBounds = null,
  cropBounds = null,
  imageBase64 = null,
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
  const args = imageBase64 ? ["-ImageStdin"] : targetBounds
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
    input: imageBase64,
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
  windowBounds: targetWindowBounds = null,
  hwnd = null,
} = {}) {
  const { display, displaySize, displayBounds, scaleFactor } = getTargetDisplayInfo(targetDisplayBounds);
  const normWinBounds = normalizeBounds(targetWindowBounds);
  const targetWidth = Math.min(maxWidth, displaySize.width);
  const targetHeight = Math.min(maxHeight, displaySize.height);

  const sources = await desktopCapturer.getSources({
    types: [hwnd == null ? "screen" : "window"],
    thumbnailSize: { width: targetWidth, height: targetHeight },
  });
  const displayId = display?.id != null ? String(display.id) : null;
  const primary = hwnd != null
    ? sources.find((source) => {
        const match = /^window:(\d+):0$/.exec(source.id || "");
        return match && hwndEquals(match[1], hwnd);
      })
    : (displayId
      ? sources.find((s) => s?.display_id != null && String(s.display_id) === displayId)
      : null);

  if (!primary || !primary.thumbnail) {
    return {
      screenshotBase64: "",
      screenWidth: displaySize.width,
      screenHeight: displaySize.height,
      scaleFactor,
      displayBounds,
      windowBounds: normWinBounds,
    };
  }

  let thumbnailToEncode = primary.thumbnail;
  if (normWinBounds && hwnd == null) {
    const relX = normWinBounds.x - displayBounds.x;
    const relY = normWinBounds.y - displayBounds.y;
    const clampedX = Math.max(0, Math.min(displayBounds.width, relX));
    const clampedY = Math.max(0, Math.min(displayBounds.height, relY));
    const clampedRight = Math.max(0, Math.min(displayBounds.width, relX + normWinBounds.width));
    const clampedBottom = Math.max(0, Math.min(displayBounds.height, relY + normWinBounds.height));
    const clampedW = clampedRight - clampedX;
    const clampedH = clampedBottom - clampedY;
    if (clampedW <= 0 || clampedH <= 0) {
      return {
        screenshotBase64: "",
        screenWidth: displaySize.width,
        screenHeight: displaySize.height,
        scaleFactor,
        displayBounds,
        windowBounds: normWinBounds,
      };
    }
    if (typeof primary.thumbnail.crop === "function") {
      const thumbSize =
        typeof primary.thumbnail.getSize === "function"
          ? primary.thumbnail.getSize()
          : { width: targetWidth, height: targetHeight };
      const scaleX = thumbSize.width / displayBounds.width;
      const scaleY = thumbSize.height / displayBounds.height;
      const cropX = Math.max(0, Math.min(thumbSize.width - 1, Math.floor(clampedX * scaleX)));
      const cropY = Math.max(0, Math.min(thumbSize.height - 1, Math.floor(clampedY * scaleY)));
      const cropW = Math.max(1, Math.min(thumbSize.width - cropX, Math.round(clampedW * scaleX)));
      const cropH = Math.max(1, Math.min(thumbSize.height - cropY, Math.round(clampedH * scaleY)));
      thumbnailToEncode = primary.thumbnail.crop({
        x: cropX,
        y: cropY,
        width: cropW,
        height: cropH,
      });
    }
  }

  const jpegBuffer = thumbnailToEncode.toJPEG(75);
  return {
    screenshotBase64: jpegBuffer.toString("base64"),
    screenWidth: displaySize.width,
    screenHeight: displaySize.height,
    scaleFactor,
    displayBounds,
    windowBounds: normWinBounds,
  };
}

function buildRedactedObservation({
  uiaUnavailable = false,
  sensitiveContext = true,
  backgroundOccluded = false,
  screenshotSkippedReason = "sensitive_context",
  fallbackDisplay = null,
} = {}) {
  const displayInfo = fallbackDisplay || getTargetDisplayInfo();
  return {
    timestamp: Date.now(),
    windowTitle: "",
    processName: "",
    hwnd: null,
    sensitiveContext: Boolean(sensitiveContext),
    uiaUnavailable: Boolean(uiaUnavailable),
    backgroundOccluded: Boolean(backgroundOccluded),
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
    windowBounds: null,
  };
}

function hasUiaIdentityChanged(beforeUia, afterUia, targetHwnd = null) {
  if (!afterUia) return true;
  if ((beforeUia?.windowTitle || "") !== (afterUia?.windowTitle || "")) return true;
  if ((beforeUia?.processName || "") !== (afterUia?.processName || "")) return true;
  if (beforeUia?.processId !== afterUia.processId || afterUia.occluded) return true;
  for (const key of ["windowBounds", "displayBounds"]) {
    const before = normalizeBounds(beforeUia?.[key]);
    const after = normalizeBounds(afterUia[key]);
    if (JSON.stringify(before) !== JSON.stringify(after)) return true;
  }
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
  readPixelsForOcr = false,
  selectiveVision = false,
  forceVision = false,
  screenshotBudgetRemaining = Infinity,
  targetHwnd = null,
  targetProcessName = null,
  executionMode = "foreground",
  validateTargetIdentity = true,
  queryUia = queryWindowsUiaTree,
  recheckUia = null,
  queryOcr = queryWindowsOcr,
  captureScreen = capturePrimaryScreen,
} = {}) {
  // Privacy-first: always inspect UIA foreground context BEFORE OCR or screen capture.
  const uia = await queryUia(targetHwnd != null ? { targetHwnd } : undefined);

  const isRealWin32 = queryUia === queryWindowsUiaTree && process.platform === "win32";
  const uiaUnavailable = Boolean(uia?.uiaUnavailable);
  const sensitiveContext = Boolean(uia?.sensitiveContext) || uiaUnavailable;

  const rawWinBounds = hasBoundsRect(uia?.windowBounds);
  const isZeroOrNegativeWindowBounds =
    rawWinBounds && (rawWinBounds.width <= 0 || rawWinBounds.height <= 0);
  if (
    executionMode === "background" &&
    (Boolean(uia?.occluded) || isZeroOrNegativeWindowBounds)
  ) {
    return buildRedactedObservation({
      uiaUnavailable: true,
      sensitiveContext: Boolean(uia?.sensitiveContext),
      backgroundOccluded: true,
      screenshotSkippedReason: "background_occluded",
    });
  }

  if (!sensitiveContext && (validateTargetIdentity !== false || isRealWin32)) {
    const hasValidIdentity =
      uia?.hwnd != null &&
      String(uia.hwnd).trim() !== "" &&
      typeof uia?.processName === "string" &&
      uia.processName.trim() !== "" &&
      typeof uia?.windowTitle === "string" &&
      uia.windowTitle.trim() !== "" &&
      normalizeBounds(uia?.windowBounds) !== null &&
      normalizeBounds(uia?.displayBounds) !== null;
    if (!hasValidIdentity) {
      return buildRedactedObservation({
        uiaUnavailable: true,
        sensitiveContext: true,
        screenshotSkippedReason: "uia_unavailable",
      });
    }
  }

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

  const normWindowBounds = normalizeBounds(uia?.windowBounds);
  const normDisplayBounds = normalizeBounds(uia?.displayBounds);
  const targetDisplay = getTargetDisplayInfo(normDisplayBounds || null);
  const effectiveDisplayBounds = normDisplayBounds || targetDisplay.displayBounds;
  const targetBinding = {
    hwnd: uia?.hwnd ?? targetHwnd ?? null,
    processName: uia?.processName || "",
    windowTitle: uia?.windowTitle || "",
    displayBounds: effectiveDisplayBounds,
    windowBounds: normWindowBounds,
    cropBounds: normWindowBounds || effectiveDisplayBounds,
  };

  const elements = Array.isArray(uia?.elements) ? uia.elements : [];
  // OCR and vision must use the same HWND-bound image. Never sample the desktop
  // when a window source is missing or when it contains password controls.
  const usesNativeOcr = queryOcr === queryWindowsOcr;
  const canCapture = (readPixelsForOcr || (includeScreenshot && screenshotBudgetRemaining > 0)) &&
    !uia?.occluded && !elements.some((element) => element.isPassword);
  const windowFrame = usesNativeOcr && canCapture &&
    (readPixelsForOcr || !selectiveVision || forceVision || elements.length < 5)
    ? await captureScreen(targetBinding) : null;
  const ocr = usesNativeOcr
    ? (windowFrame?.screenshotBase64
      ? await queryOcr({ imageBase64: windowFrame.screenshotBase64 })
      : null)
    : await queryOcr(targetBinding);
  const rawOcrText = typeof ocr?.text === "string" ? ocr.text : "";
  const rawOcrLines = Array.isArray(ocr?.lines) ? ocr.lines : [];

  let screenshotBase64 = "";
  let screenshotSent = false;
  let screenshotSkippedReason = "";
  const ocrText = rawOcrText;
  const ocrLines = rawOcrLines;
  let screenData = null;

  if (!includeScreenshot || !canCapture) {
    screenshotSkippedReason = "budget_exhausted";
  } else if (
    selectiveVision &&
    !forceVision &&
    (elements.length >= 5 || rawOcrText.length >= 40)
  ) {
    screenshotSkippedReason = "selective_context_sufficient";
  } else {
    screenData = usesNativeOcr ? windowFrame : await captureScreen(targetBinding);
    screenshotBase64 = screenData?.screenshotBase64 || "";
    screenshotSent = Boolean(screenshotBase64);
    if (!screenshotSent) {
      screenshotSkippedReason = "capture_empty";
    }
  }

  const recheckFn = typeof recheckUia === "function" ? recheckUia : queryUia;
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
    processId: uia?.processId,
    ...(Object.hasOwn(uia || {}, "focusedControlId") ? { focusedControlId: uia.focusedControlId } : {}),
    targetDirected: executionMode === "background",
    hwnd: targetBinding.hwnd,
    sensitiveContext: false,
    uiaUnavailable: false,
    backgroundOccluded: false,
    privacyRedacted: false,
    elements,
    ocrText,
    ocrLines,
    screenshotBase64,
    screenshotSent,
    screenshotSkippedReason,
    screenWidth: screenData?.screenWidth ?? fallbackDisplay.displaySize.width,
    screenHeight: screenData?.screenHeight ?? fallbackDisplay.displaySize.height,
    scaleFactor: screenData?.scaleFactor ?? uia?.scaleFactor ?? fallbackDisplay.scaleFactor,
    displayBounds: screenData?.displayBounds ?? fallbackDisplay.displayBounds,
    windowBounds: screenData?.windowBounds ?? targetBinding.windowBounds,
  };
}

module.exports = {
  hwndEquals,
  resolveUiaHelperScript,
  resolveOcrHelperScript,
  queryWindowsUiaTree,
  queryWindowsOcr,
  capturePrimaryScreen,
  observeScreen,
};
