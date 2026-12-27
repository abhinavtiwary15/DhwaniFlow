const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const https = require("node:https");
const crypto = require("node:crypto");
const { app } = require("electron");

const WHISPER_MODEL_CATALOG = [
  {
    id: "ggml-tiny.bin",
    name: "Tiny (Fastest)",
    sizeLabel: "75 MB",
    sizeBytes: 77704715,
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin",
    recommended: false,
    description: "Ultra-fast CPU transcription for quick commands and low-RAM devices.",
  },
  {
    id: "ggml-base-q5_1.bin",
    name: "Base Q5_1 (Recommended)",
    sizeLabel: "60 MB",
    sizeBytes: 59707827,
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin",
    recommended: true,
    description: "Balanced speed and accuracy for daily dictation and voice commands.",
  },
  {
    id: "ggml-small-q5_1.bin",
    name: "Small Q5_1 (High Accuracy)",
    sizeLabel: "190 MB",
    sizeBytes: 190089499,
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
    recommended: false,
    description: "Strong multilingual and Hinglish accuracy with moderate CPU/GPU load.",
  },
  {
    id: "ggml-medium-q5_0.bin",
    name: "Medium Q5_0 (Best Quality)",
    sizeLabel: "539 MB",
    sizeBytes: 539212467,
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium-q5_0.bin",
    recommended: false,
    description: "Highest local accuracy for mixed Hindi-English and technical terms.",
  },
];

function getModelsDir() {
  if (
    process.env.DHWANIFLOW_MODELS_DIR &&
    (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test")
  ) {
    return path.resolve(process.env.DHWANIFLOW_MODELS_DIR);
  }
  return path.join(app.getPath("userData"), "models");
}

function getCatalogEntry(modelId) {
  return WHISPER_MODEL_CATALOG.find((entry) => entry.id === modelId) || null;
}

function getModelPath(modelId) {
  const entry = getCatalogEntry(modelId);
  if (!entry) {
    throw new Error(`Unsupported Whisper model: ${modelId}`);
  }
  return path.join(getModelsDir(), entry.id);
}

function listModels() {
  const modelsDir = getModelsDir();
  return WHISPER_MODEL_CATALOG.map((entry) => {
    const filePath = path.join(modelsDir, entry.id);
    let installed = false;
    let fileSize = 0;
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size > 1024 * 1024) {
        installed = true;
        fileSize = stat.size;
      }
    } catch {
      installed = false;
    }
    return {
      ...entry,
      installed,
      fileSize,
      path: installed ? filePath : null,
    };
  });
}

function resolveAvailableModel(preferredId) {
  const models = listModels();
  if (preferredId) {
    const match = models.find((m) => m.id === preferredId && m.installed);
    if (match) return match;
  }
  return models.find((m) => m.installed) || null;
}

function followRedirectsGet(url, signal, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Download cancelled"));
      return;
    }
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      reject(new Error("Model downloads require HTTPS"));
      return;
    }
    const req = https.get(
      url,
      {
        headers: { "User-Agent": "DhwaniFlow/1.11.0" },
        signal,
      },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          maxRedirects > 0
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          followRedirectsGet(nextUrl, signal, maxRedirects - 1).then(resolve, reject);
          return;
        }
        resolve(res);
      }
    );
    req.on("error", reject);
  });
}

async function downloadModel(modelId, { onProgress, signal } = {}) {
  const entry = getCatalogEntry(modelId);
  if (!entry) {
    throw new Error(`Unknown Whisper model: ${modelId}`);
  }
  const modelsDir = getModelsDir();
  await fsp.mkdir(modelsDir, { recursive: true });
  const targetPath = path.join(modelsDir, entry.id);
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.part`;

  const res = await followRedirectsGet(entry.url, signal);
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`Failed to download ${entry.id} (HTTP ${res.statusCode})`);
  }

  const totalBytes = Number(res.headers["content-length"]) || entry.sizeBytes;
  let downloadedBytes = 0;

  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpPath);
      const cleanup = (err) => {
        out.destroy();
        res.destroy();
        reject(err);
      };
      if (signal) {
        signal.addEventListener("abort", () => cleanup(new Error("Download cancelled")), {
          once: true,
        });
      }
      res.on("data", (chunk) => {
        downloadedBytes += chunk.length;
        onProgress?.({
          modelId: entry.id,
          downloadedBytes,
          totalBytes,
          percent: totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0,
        });
      });
      res.on("error", cleanup);
      out.on("error", cleanup);
      out.on("finish", resolve);
      res.pipe(out);
    });

    await fsp.rename(tmpPath, targetPath);
    return { success: true, modelId: entry.id, path: targetPath, downloadedBytes };
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function deleteModel(modelId) {
  const targetPath = getModelPath(modelId);
  await fsp.rm(targetPath, { force: true });
  return { success: true, modelId };
}

module.exports = {
  WHISPER_MODEL_CATALOG,
  getModelsDir,
  getCatalogEntry,
  getModelPath,
  listModels,
  resolveAvailableModel,
  downloadModel,
  deleteModel,
};
