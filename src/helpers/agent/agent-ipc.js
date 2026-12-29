const { validateSender } = require("../ipc-security");
const { discoverLocalRuntimes } = require("./model-discovery");
const { SkydiveAgentLoop } = require("./agent-loop");
const { listTaskSessions } = require("./task-store");

function registerAgentIpc({
  ipcMain = require("electron").ipcMain,
  databaseManager,
  windowManager,
  clipboardManager,
} = {}) {
  const agentLoop = new SkydiveAgentLoop({ clipboardManager });

  ipcMain.handle("agent:discover-models", async (event) => {
    validateSender(event);
    const endpoint = databaseManager?.getSetting?.("vlmEndpoint");
    return discoverLocalRuntimes({
      ollamaUrl: endpoint && endpoint.includes("11434") ? endpoint : undefined,
      lmStudioUrl: endpoint && endpoint.includes("1234") ? endpoint : undefined,
    });
  });

  ipcMain.handle("agent:run", async (event, goal) => {
    validateSender(event);
    if (typeof goal !== "string" || !goal.trim() || goal.length > 2000) {
      throw new Error("Invalid agent goal");
    }
    const agentMode = databaseManager?.getSetting?.("agentMode") || "tutor";
    const vlmEndpoint = databaseManager?.getSetting?.("vlmEndpoint") || "http://127.0.0.1:11434";
    const vlmModel = databaseManager?.getSetting?.("vlmModel") || "";
    const cloudEndpoint = databaseManager?.getSetting?.("cloudEndpoint") || "";
    const cloudApiKey = databaseManager?.getSetting?.("cloudApiKey") || "";
    const cloudModel = databaseManager?.getSetting?.("cloudModel") || "";
    const useCloudFallback = Boolean(databaseManager?.getSetting?.("useCloudFallback"));

    return agentLoop.run({
      goal: goal.trim(),
      agentMode,
      vlmEndpoint,
      vlmModel,
      cloudEndpoint,
      cloudApiKey,
      cloudModel,
      useCloudFallback,
      onUpdate: (payload) => {
        if (windowManager && typeof windowManager.sendToControlPanel === "function") {
          windowManager.sendToControlPanel("agent-step-update", payload);
        }
        if (windowManager?.mainWindow && !windowManager.mainWindow.isDestroyed?.()) {
          windowManager.mainWindow.webContents.send("agent-step-update", payload);
        }
        if (payload?.status === "tutor_suggestion" && payload?.annotation) {
          windowManager?.showGuideOverlay?.(payload.annotation);
        } else if (
          payload?.status === "cancelled" ||
          payload?.status === "done" ||
          payload?.status === "failed" ||
          payload?.status === "blocked" ||
          payload?.status === "executing"
        ) {
          windowManager?.hideGuideOverlay?.();
        }
      },
    });
  });

  ipcMain.handle("agent:cancel", async (event, token) => {
    validateSender(event);
    return { cancelled: agentLoop.cancel("Cancelled by user", token) };
  });

  ipcMain.handle("agent:confirm-step", async (event, approved, token) => {
    validateSender(event);
    return { ok: agentLoop.confirmStep(Boolean(approved), token) };
  });

  ipcMain.handle("agent:confirm-cloud-consent", async (event, approved, token) => {
    validateSender(event);
    return { ok: agentLoop.confirmCloudConsent(Boolean(approved), token) };
  });

  ipcMain.handle("agent:get-status", async (event) => {
    validateSender(event);
    return {
      running: agentLoop.isRunning(),
      agentMode: databaseManager?.getSetting?.("agentMode") || "tutor",
      vlmProvider: databaseManager?.getSetting?.("vlmProvider") || "ollama",
      vlmModel: databaseManager?.getSetting?.("vlmModel") || "",
    };
  });

  ipcMain.handle("agent:hide-guide", async (event) => {
    validateSender(event);
    windowManager?.hideGuideOverlay?.();
    return { ok: true };
  });

  ipcMain.handle("agent:list-tasks", async (event, limit) => {
    validateSender(event);
    return listTaskSessions(limit);
  });

  return agentLoop;
}

module.exports = {
  registerAgentIpc,
};
