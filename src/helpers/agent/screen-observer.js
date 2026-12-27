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

function queryWindowsUiaTree({ maxElements = 60, timeoutMs = 4000 } = {}) {
  if (process.platform !== "win32") {
    return Promise.resolve({
      windowTitle: "",
      processName: "",
      sensitiveContext: false,
      elements: [],
    });
  }
  const script = resolveUiaHelperScript();
  if (!fs.existsSync(script)) {
    return Promise.resolve({
      windowTitle: "",
      processName: "",
      sensitiveContext: false,
      elements: [],
    });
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
      child = spawn(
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
      child.once("error", () =>
        finish({ windowTitle: "", processName: "", sensitiveContext: false, elements: [] })
      );
      child.once("close", (code) => {
        if (code !== 0 || !stdout.trim()) {
          finish({ windowTitle: "", processName: "", sensitiveContext: false, elements: [] });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          finish({
            windowTitle: String(parsed.windowTitle || ""),
            processName: String(parsed.processName || ""),
            sensitiveContext: Boolean(parsed.sensitiveContext),
            elements: Array.isArray(parsed.elements) ? parsed.elements : [],
          });
        } catch {
          finish({ windowTitle: "", processName: "", sensitiveContext: false, elements: [] });
        }
      });
      timer = setTimeout(() => {
        try {
          child?.kill();
        } catch {}
        finish({ windowTitle: "", processName: "", sensitiveContext: false, elements: [] });
      }, timeoutMs);
    } catch {
      finish({ windowTitle: "", processName: "", sensitiveContext: false, elements: [] });
    }
  });
}

async function capturePrimaryScreen({ maxWidth = 1280, maxHeight = 720 } = {}) {
  const display = screen?.getPrimaryDisplay?.();
  const displaySize = display?.size || { width: 1920, height: 1080 };
  const scaleFactor = display?.scaleFactor || 1;
  const targetWidth = Math.min(maxWidth, displaySize.width);
  const targetHeight = Math.min(maxHeight, displaySize.height);

  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: targetWidth, height: targetHeight },
  });
  const primary = sources[0];
  if (!primary || !primary.thumbnail) {
    return {
      screenshotBase64: "",
      screenWidth: displaySize.width,
      screenHeight: displaySize.height,
      scaleFactor,
    };
  }
  const jpegBuffer = primary.thumbnail.toJPEG(75);
  return {
    screenshotBase64: jpegBuffer.toString("base64"),
    screenWidth: displaySize.width,
    screenHeight: displaySize.height,
    scaleFactor,
  };
}

async function observeScreen({
  queryUia = queryWindowsUiaTree,
  captureScreen = capturePrimaryScreen,
} = {}) {
  const [uia, screenData] = await Promise.all([queryUia(), captureScreen()]);

  // ZeroDrag-style privacy protection: do not send screenshots when a password
  // manager, lock screen, or UAC prompt is active.
  const screenshotBase64 = uia.sensitiveContext ? "" : screenData.screenshotBase64;

  return {
    timestamp: Date.now(),
    windowTitle: uia.windowTitle,
    processName: uia.processName,
    sensitiveContext: uia.sensitiveContext,
    elements: uia.elements,
    screenshotBase64,
    screenWidth: screenData.screenWidth,
    screenHeight: screenData.screenHeight,
    scaleFactor: screenData.scaleFactor,
  };
}

module.exports = {
  resolveUiaHelperScript,
  queryWindowsUiaTree,
  capturePrimaryScreen,
  observeScreen,
};
