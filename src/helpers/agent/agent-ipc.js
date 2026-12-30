const fs = require("node:fs");
const path = require("node:path");
const { validateSender } = require("../ipc-security");
const { discoverLocalRuntimes } = require("./model-discovery");
const { AgentTaskManager } = require("./task-manager");
const { listTaskSessions } = require("./task-store");
const { listBackgroundWindows } = require("./background-executor");

const CLOUD_KEY_FILENAME = "cloud-key.enc";
const CLOUD_KEY_SECRET_NAME = "skydive_cloud_api_key";

function createCloudKeyStore({ databaseManager } = {}) {
  let memoryTestKey = "";

  function getElectronApis() {
    try {
      const electron = require("electron");
      return {
        app: electron?.app,
        safeStorage: electron?.safeStorage,
      };
    } catch {
      return {};
    }
  }

  function getSecretCrypto() {
    try {
      return require("../secretCrypto");
    } catch {
      return null;
    }
  }

  function getKeyFilePath() {
    const { app } = getElectronApis();
    if (!app || typeof app.getPath !== "function") return null;
    return path.join(app.getPath("userData"), CLOUD_KEY_FILENAME);
  }

  function canUseFileCrypto() {
    const { safeStorage } = getElectronApis();
    const secretCrypto = getSecretCrypto();
    if (secretCrypto && typeof secretCrypto.isAvailable === "function") {
      try {
        if (secretCrypto.isAvailable()) return { mode: "secretCrypto", secretCrypto, safeStorage };
      } catch {}
    }
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === "function") {
      try {
        if (safeStorage.isEncryptionAvailable()) return { mode: "safeStorage", safeStorage };
      } catch {}
    }
    return null;
  }

  function setKey(rawKey) {
    const normalized = rawKey.trim();

    if (
      databaseManager &&
      typeof databaseManager.setEncryptedSecret === "function"
    ) {
      databaseManager.setEncryptedSecret(CLOUD_KEY_SECRET_NAME, normalized);
      return Boolean(normalized);
    }

    const filePath = getKeyFilePath();
    const cryptoBackend = canUseFileCrypto();

    if (!normalized) {
      memoryTestKey = "";
      if (filePath) {
        try {
          fs.unlinkSync(filePath);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      }
      return false;
    }

    if (filePath && cryptoBackend) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const encrypted =
        cryptoBackend.mode === "secretCrypto"
          ? cryptoBackend.secretCrypto.encrypt(normalized)
          : cryptoBackend.safeStorage.encryptString(normalized);
      const tmpPath = `${filePath}.tmp`;
      fs.writeFileSync(tmpPath, encrypted, { mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
      return true;
    }

    if (process.env.NODE_ENV === "test") {
      memoryTestKey = normalized;
      return true;
    }

    throw new Error("Secure storage is unavailable for Cloud API key");
  }

  function getKey() {
    if (
      databaseManager &&
      typeof databaseManager.getEncryptedSecret === "function"
    ) {
      return databaseManager.getEncryptedSecret(CLOUD_KEY_SECRET_NAME) || "";
    }

    const filePath = getKeyFilePath();
    const cryptoBackend = canUseFileCrypto();

    if (filePath && cryptoBackend) {
      try {
        const buf = fs.readFileSync(filePath);
        if (cryptoBackend.mode === "secretCrypto") {
          return cryptoBackend.secretCrypto.decrypt(buf)?.value || "";
        }
        return cryptoBackend.safeStorage.decryptString(buf) || "";
      } catch (error) {
        if (error?.code === "ENOENT") return "";
        return "";
      }
    }

    if (process.env.NODE_ENV === "test") {
      return memoryTestKey;
    }

    return "";
  }

  function clearCloudApiKey() {
    memoryTestKey = "";

    if (databaseManager && typeof databaseManager.setEncryptedSecret === "function") {
      databaseManager.setEncryptedSecret(CLOUD_KEY_SECRET_NAME, "");
    }
    if (databaseManager && typeof databaseManager.deleteEncryptedSecret === "function") {
      databaseManager.deleteEncryptedSecret(CLOUD_KEY_SECRET_NAME);
    }

    const filePath = getKeyFilePath();
    if (filePath) {
      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }

    return true;
  }

  return {
    setKey,
    getKey,
    clearCloudApiKey,
    isConfigured: () => Boolean(getKey()),
  };
}

function registerAgentIpc({
  ipcMain = require("electron").ipcMain,
  databaseManager,
  windowManager,
  clipboardManager,
} = {}) {
  const taskManager = new AgentTaskManager({ clipboardManager });
  const cloudKeyStore = createCloudKeyStore({ databaseManager });
  taskManager.clearCloudKey = () => cloudKeyStore.clearCloudApiKey();
  taskManager.cloudKeyStore = cloudKeyStore;

  ipcMain.handle("agent:discover-models", async (event) => {
    validateSender(event);
    const endpoint = databaseManager?.getSetting?.("vlmEndpoint");
    return discoverLocalRuntimes({
      ollamaUrl: endpoint && endpoint.includes("11434") ? endpoint : undefined,
      lmStudioUrl: endpoint && endpoint.includes("1234") ? endpoint : undefined,
    });
  });

  ipcMain.handle("agent:run", async (event, input) => {
    validateSender(event);
    let goal;
    let executionMode = "foreground";
    let targetWindow = null;
    if (typeof input === "string") {
      goal = input;
    } else if (input && typeof input === "object") {
      goal = input.goal;
      if (input.executionMode !== undefined) {
        if (input.executionMode !== "foreground" && input.executionMode !== "background") {
          throw new Error("Invalid executionMode");
        }
        executionMode = input.executionMode;
      }
      if (input.targetWindow && typeof input.targetWindow === "object") {
        const hwnd =
          typeof input.targetWindow.hwnd === "string" ? input.targetWindow.hwnd.trim() : "";
        const processName =
          typeof input.targetWindow.processName === "string"
            ? input.targetWindow.processName.trim()
            : "";
        const windowTitle =
          typeof input.targetWindow.windowTitle === "string"
            ? input.targetWindow.windowTitle.trim()
            : "";
        if (hwnd) {
          targetWindow = { hwnd, processName, windowTitle };
        }
      }
    } else {
      throw new Error("Invalid agent goal");
    }
    if (typeof goal !== "string" || !goal.trim() || goal.length > 2000) {
      throw new Error("Invalid agent goal");
    }
    const agentMode = databaseManager?.getSetting?.("agentMode") || "tutor";
    const vlmEndpoint = databaseManager?.getSetting?.("vlmEndpoint") || "http://127.0.0.1:11434";
    const vlmModel = databaseManager?.getSetting?.("vlmModel") || "";
    const cloudProvider = databaseManager?.getSetting?.("cloudProvider") || "none";
    const cloudConsentMode = databaseManager?.getSetting?.("cloudConsentMode") || "ask_per_task";
    const cloudEnabled = cloudProvider !== "none" && cloudConsentMode !== "disabled";
    const cloudEndpoint = cloudEnabled
      ? databaseManager?.getSetting?.("cloudEndpoint") || ""
      : "";
    const cloudModel = cloudEnabled ? databaseManager?.getSetting?.("cloudModel") || "" : "";
    const cloudApiKey = cloudEnabled ? cloudKeyStore.getKey() : "";
    const useCloudFallback =
      cloudEnabled && Boolean(databaseManager?.getSetting?.("useCloudFallback"));

    return taskManager.startTask({
      goal: goal.trim(),
      executionMode,
      ...(executionMode === "background" && targetWindow ? { targetWindow } : {}),
      agentMode,
      vlmEndpoint,
      vlmModel,
      cloudEndpoint,
      cloudApiKey,
      cloudModel,
      useCloudFallback,
      onUpdate: (payload) => {
        const outgoingPayload =
          payload && payload.status === "cloud_consent_required"
            ? {
                ...payload,
                provider: payload.provider || cloudProvider,
                dataScope: payload.dataScope || {
                  screenshot: payload.hasScreenshot !== false,
                  ocr: true,
                  uia: true,
                  windowTitle: true,
                },
              }
            : payload;
        if (windowManager && typeof windowManager.sendToControlPanel === "function") {
          windowManager.sendToControlPanel("agent-step-update", outgoingPayload);
        }
        if (windowManager?.mainWindow && !windowManager.mainWindow.isDestroyed?.()) {
          windowManager.mainWindow.webContents.send("agent-step-update", outgoingPayload);
        }
        if (outgoingPayload?.status === "tutor_suggestion" && outgoingPayload?.annotation) {
          windowManager?.showGuideOverlay?.(outgoingPayload.annotation);
        } else if (
          outgoingPayload?.status === "cancelled" ||
          outgoingPayload?.status === "done" ||
          outgoingPayload?.status === "failed" ||
          outgoingPayload?.status === "blocked" ||
          outgoingPayload?.status === "executing"
        ) {
          windowManager?.hideGuideOverlay?.();
        }
      },
    });
  });

  ipcMain.handle("agent:cancel", async (event, token) => {
    validateSender(event);
    const runId =
      typeof token === "string"
        ? token
        : token && typeof token === "object"
          ? token.runId
          : undefined;
    return { cancelled: taskManager.cancelTask(runId) };
  });

  ipcMain.handle("agent:confirm-step", async (event, approved, token) => {
    validateSender(event);
    if (typeof approved !== "boolean") {
      throw new Error("Approval must be a literal boolean");
    }
    if (
      token !== undefined &&
      token !== null &&
      (typeof token !== "object" || Array.isArray(token))
    ) {
      throw new Error("Invalid confirmation token");
    }
    if (!token?.runId || !Number.isInteger(token.step) || !token.actionId) return { ok: false };
    return { ok: taskManager.confirmStep(approved, token) };
  });

  ipcMain.handle("agent:confirm-cloud-consent", async (event, approved, token) => {
    validateSender(event);
    if (typeof approved !== "boolean") {
      throw new Error("Approval must be a literal boolean");
    }
    if (
      token !== undefined &&
      token !== null &&
      (typeof token !== "object" || Array.isArray(token))
    ) {
      throw new Error("Invalid confirmation token");
    }
    if (!token?.runId || !token.requestId) return { ok: false };
    return { ok: taskManager.confirmCloudConsent(approved, token) };
  });

  ipcMain.handle("agent:set-cloud-key", async (event, apiKey) => {
    validateSender(event);
    if (typeof apiKey !== "string" || apiKey.length > 4096 || /[\x00-\x1f]/.test(apiKey)) {
      throw new Error("Invalid cloud API key");
    }
    const configured = cloudKeyStore.setKey(apiKey);
    return { ok: true, configured };
  });

  ipcMain.handle("agent:get-cloud-key-status", async (event) => {
    validateSender(event);
    return { configured: cloudKeyStore.isConfigured() };
  });

  ipcMain.handle("agent:get-status", async (event) => {
    validateSender(event);
    return {
      running: taskManager.isAnyRunning(),
      activeCount: taskManager.listActiveTasks().length,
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

  ipcMain.handle("agent:list-active", async (event) => {
    validateSender(event);
    return taskManager.listActiveTasks();
  });

  ipcMain.handle("agent:list-windows", async (event) => {
    validateSender(event);
    return listBackgroundWindows();
  });

  return taskManager;
}

module.exports = {
  registerAgentIpc,
  createCloudKeyStore,
};
