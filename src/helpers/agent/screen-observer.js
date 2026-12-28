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

  const script = resolveUiaHelperScript();
  if (!existsSyncFn(script)) {
    return Promise.resolve(failClosed());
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
          "-MaxElements",
          String(maxElements),
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );
      child.stdout?.on("data", (d) => {
        if (stdout.length < 512 * 1024) stdout += d.toString("utf8");
      });
      child.once("error", () => finish(failClosed()));
      child.once("close", (code) => {
        if (code !== 0 || !stdout.trim()) {
          finish(failClosed());
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          finish({
            windowTitle: String(parsed.windowTitle || ""),
            processName: String(parsed.processName || ""),
            sensitiveContext: Boolean(parsed.sensitiveContext),
            uiaUnavailable: false,
            elements: Array.isArray(parsed.elements) ? parsed.elements : [],
          });
        } catch {
          finish(failClosed());
        }
      });
      timer = setTimeout(() => {
        try {
          child?.kill();
        } catch {
          // Ignore kill errors after timeout.
        }
        finish(failClosed());
      }, timeoutMs);
    } catch {
      finish(failClosed());
    }
  });
}

async function capturePrimaryScreen({ maxWidth = 1280, maxHeight = 720 } = {}) {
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
  queryUia = queryWindowsUiaTree,
  captureScreen = capturePrimaryScreen,
} = {}) {
  const [uia, screenData] = await Promise.all([queryUia(), captureScreen()]);

  // ZeroDrag-style privacy protection: do not send screenshots when a password
  // manager, lock screen, or UAC prompt is active, or when UIA inspection fails.
  const uiaUnavailable = Boolean(uia?.uiaUnavailable);
  const sensitiveContext = Boolean(uia?.sensitiveContext) || uiaUnavailable;
  const screenshotBase64 = sensitiveContext ? "" : screenData.screenshotBase64;

  return {
    timestamp: Date.now(),
    windowTitle: uia?.windowTitle || "",
    processName: uia?.processName || "",
    sensitiveContext,
    uiaUnavailable,
    elements: Array.isArray(uia?.elements) ? uia.elements : [],
    screenshotBase64,
    screenWidth: screenData.screenWidth,
    screenHeight: screenData.screenHeight,
    scaleFactor: screenData.scaleFactor,
    displayBounds: screenData.displayBounds,
  };
}

module.exports = {
  resolveUiaHelperScript,
  queryWindowsUiaTree,
  capturePrimaryScreen,
  observeScreen,
};
