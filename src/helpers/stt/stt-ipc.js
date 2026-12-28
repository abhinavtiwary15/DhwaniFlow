const { validateSender } = require("../ipc-security");
const { buildKeyterms } = require("./keyterms");
const { validateWavHeader } = require("./wav-utils");
const {
  transcribe,
  defaultQueue,
  resolveWhisperBinary,
} = require("./whisper-client");
const {
  listModels,
  resolveAvailableModel,
  downloadModel,
  downloadWhisperBinary,
  getBinarySpec,
  deleteModel,
  getCatalogEntry,
} = require("./model-manager");

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const activeDownloads = new Map();

function invalid(message) {
  const err = new Error(message);
  err.code = "INVALID_INPUT";
  return err;
}

function getQueueLength() {
  return defaultQueue.getPendingCount();
}

function getActiveRequests() {
  return defaultQueue.getActiveCount();
}

async function handleTranscribe(event, audioBuffer, options = {}, databaseManager) {
  validateSender(event);
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw invalid("Invalid transcription options");
  }
  if (
    options.requestId !== undefined &&
    (typeof options.requestId !== "string" ||
      options.requestId.length > 128 ||
      /[\x00-\x1f]/.test(options.requestId))
  ) {
    throw invalid("Invalid request ID");
  }

  let wav;
  if (Buffer.isBuffer(audioBuffer)) wav = audioBuffer;
  else if (audioBuffer instanceof Uint8Array || audioBuffer instanceof ArrayBuffer)
    wav = Buffer.from(audioBuffer);
  else throw invalid("Invalid audio buffer");

  if (!wav.length || wav.length > MAX_AUDIO_BYTES) {
    throw invalid("Audio buffer size out of bounds");
  }

  validateWavHeader(wav);

  let dictionaryWords = [];
  if (databaseManager && typeof databaseManager.getDictionary === "function") {
    try {
      const words = databaseManager.getDictionary();
      if (Array.isArray(words)) dictionaryWords = words;
    } catch {}
  }

  let customKeyterms = [];
  if (Array.isArray(options.keyterms)) {
    if (
      options.keyterms.length > 100 ||
      options.keyterms.some((term) => typeof term !== "string" || term.length > 128)
    ) {
      throw invalid("Invalid keyterms");
    }
    customKeyterms = options.keyterms;
  }

  const keyterms = buildKeyterms([dictionaryWords, customKeyterms], {
    maxTerms: 100,
    maxChars: 512,
  });

  const preferredModel = databaseManager?.getSetting?.("whisperModel");
  const text = await transcribe({
    wav,
    modelId: options.modelId || preferredModel,
    language: options.language || databaseManager?.getSetting?.("speechLanguage") || "auto",
    keyterms,
    requestId: options.requestId,
  });

  return { text };
}

async function handleCancel(event, requestId) {
  validateSender(event);
  if (requestId !== undefined) {
    if (typeof requestId !== "string" || !requestId || requestId.length > 128) {
      throw invalid("Invalid request ID");
    }
    return { cancelled: defaultQueue.cancel(requestId) };
  }
  const active = defaultQueue.activeJob;
  if (active && active.requestId) {
    return { cancelled: defaultQueue.cancel(active.requestId) };
  }
  return { cancelled: false };
}

async function handleGetStatus(event, databaseManager) {
  validateSender(event);
  const preferredModel = databaseManager?.getSetting?.("whisperModel") || "ggml-base-q5_1.bin";
  const model = resolveAvailableModel(preferredModel);
  const binaryPath = resolveWhisperBinary();
  return {
    engine: "whisper.cpp",
    binaryAvailable: Boolean(binaryPath),
    binaryInstallSupported: Boolean(getBinarySpec()),
    modelInstalled: Boolean(model),
    activeModelId: model?.id || null,
    preferredModelId: preferredModel,
    queueLength: getQueueLength(),
    activeRequests: getActiveRequests(),
    defaultLanguage: "auto",
  };
}

async function handleListModels(event) {
  validateSender(event);
  return listModels();
}

async function handleDownloadModel(event, modelId, windowManager) {
  validateSender(event);
  if (typeof modelId !== "string" || !getCatalogEntry(modelId)) {
    throw invalid("Unsupported Whisper model");
  }
  if (activeDownloads.has(modelId)) {
    return { success: false, error: "Model download already in progress" };
  }
  const controller = new AbortController();
  activeDownloads.set(modelId, controller);
  try {
    return await downloadModel(modelId, {
      signal: controller.signal,
      onProgress: (progress) => {
        if (windowManager && typeof windowManager.sendToControlPanel === "function") {
          windowManager.sendToControlPanel("stt-model-progress", progress);
        }
      },
    });
  } finally {
    activeDownloads.delete(modelId);
  }
}

async function handleDeleteModel(event, modelId) {
  validateSender(event);
  if (typeof modelId !== "string" || !getCatalogEntry(modelId)) {
    throw invalid("Unsupported Whisper model");
  }
  return deleteModel(modelId);
}

async function handleInstallBinary(event, windowManager) {
  validateSender(event);
  if (activeDownloads.has("__binary__")) {
    return { success: false, error: "Speech engine installation already in progress" };
  }
  const controller = new AbortController();
  activeDownloads.set("__binary__", controller);
  try {
    return await downloadWhisperBinary({
      signal: controller.signal,
      onProgress: (progress) => {
        if (windowManager && typeof windowManager.sendToControlPanel === "function") {
          windowManager.sendToControlPanel("stt-model-progress", {
            modelId: "__binary__",
            ...progress,
          });
        }
      },
    });
  } finally {
    activeDownloads.delete("__binary__");
  }
}

function registerSttIpc({
  ipcMain = require("electron").ipcMain,
  databaseManager,
  windowManager,
} = {}) {
  ipcMain.handle("stt:transcribe", (event, audio, options) =>
    handleTranscribe(event, audio, options, databaseManager)
  );
  ipcMain.handle("stt:cancel", handleCancel);
  ipcMain.handle("stt:get-status", (event) => handleGetStatus(event, databaseManager));
  ipcMain.handle("stt:list-models", (event) => handleListModels(event));
  ipcMain.handle("stt:download-model", (event, modelId) =>
    handleDownloadModel(event, modelId, windowManager)
  );
  ipcMain.handle("stt:delete-model", (event, modelId) => handleDeleteModel(event, modelId));
  ipcMain.handle("stt:install-binary", (event) => handleInstallBinary(event, windowManager));
}

module.exports = {
  registerSttIpc,
  handleTranscribe,
  handleCancel,
  handleGetStatus,
  handleListModels,
  handleDownloadModel,
  handleDeleteModel,
  handleInstallBinary,
  getQueueLength,
  getActiveRequests,
};
