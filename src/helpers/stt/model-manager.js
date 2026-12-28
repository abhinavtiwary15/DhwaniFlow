const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const https = require("node:https");
const http = require("node:http");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { app } = require("electron");

const WHISPER_BINARY_CATALOG = {
  "win32-x64": {
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip",
    sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
    sizeBytes: 9168428,
    exeName: "whisper-cli.exe",
  },
};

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

function getBinDir() {
  if (
    process.env.DHWANIFLOW_BIN_DIR &&
    (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test")
  ) {
    return path.resolve(process.env.DHWANIFLOW_BIN_DIR);
  }
  return path.join(app.getPath("userData"), "bin");
}

function getBinarySpec(platform = process.platform, arch = process.arch) {
  return WHISPER_BINARY_CATALOG[`${platform}-${arch}`] || null;
}

function getBinaryInstallPath(platform = process.platform, arch = process.arch) {
  const spec = getBinarySpec(platform, arch);
  const exeName = spec?.exeName || (platform === "win32" ? "whisper-cli.exe" : "whisper-cli");
  return path.join(getBinDir(), exeName);
}

function isBinaryInstalled(platform = process.platform, arch = process.arch) {
  const binPath = getBinaryInstallPath(platform, arch);
  try {
    const stat = fs.statSync(binPath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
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
    const allowTestHttp =
      process.env.NODE_ENV === "test" &&
      !app?.isPackaged &&
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (parsed.protocol !== "https:" && !allowTestHttp) {
      reject(new Error("Downloads require HTTPS"));
      return;
    }
    const client = allowTestHttp ? http : https;
    const req = client.get(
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

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function findZipEndOfCentralDir(buf) {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      return i;
    }
  }
  throw new Error("Invalid ZIP archive: End of Central Directory not found");
}

function extractZipBinaryFiles(zipBuffer, destDir) {
  const eocdOffset = findZipEndOfCentralDir(zipBuffer);
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const extracted = [];

  for (let i = 0; i < totalEntries; i++) {
    if (zipBuffer.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: bad Central Directory signature");
    }
    const method = zipBuffer.readUInt16LE(cdOffset + 10);
    const compressedSize = zipBuffer.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuffer.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuffer.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cdOffset + 42);
    const entryName = zipBuffer.toString("utf8", cdOffset + 46, cdOffset + 46 + nameLen);
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith("/")) continue;
    const baseName = path.basename(entryName);
    if (!/\.(exe|dll)$/i.test(baseName)) continue;

    const targetPath = path.resolve(destDir, baseName);
    const rel = path.relative(destDir, targetPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Unsafe ZIP entry path: ${entryName}`);
    }

    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error("Invalid ZIP archive: bad Local File Header signature");
    }
    const lfhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const compressedData = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let fileData;
    if (method === 0) {
      fileData = compressedData;
    } else if (method === 8) {
      fileData = zlib.inflateRawSync(compressedData);
    } else {
      throw new Error(`Unsupported ZIP compression method: ${method}`);
    }

    fs.writeFileSync(targetPath, fileData, { mode: 0o755 });
    extracted.push(targetPath);
  }

  return extracted;
}

async function downloadWhisperBinary({ onProgress, signal, binarySpec } = {}) {
  const spec = binarySpec || getBinarySpec();
  if (!spec) {
    throw new Error(`Automatic speech engine install is not configured for ${process.platform}-${process.arch}`);
  }

  const binDir = getBinDir();
  await fsp.mkdir(binDir, { recursive: true });
  const zipTmpPath = path.join(binDir, `whisper-bin.${crypto.randomUUID()}.zip.part`);

  const res = await followRedirectsGet(spec.url, signal);
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`Failed to download speech engine (HTTP ${res.statusCode})`);
  }

  const totalBytes = Number(res.headers["content-length"]) || spec.sizeBytes || 0;
  let downloadedBytes = 0;

  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(zipTmpPath);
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
          stage: "downloading",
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

    if (spec.sha256) {
      const actualHash = await computeFileSha256(zipTmpPath);
      if (actualHash.toLowerCase() !== spec.sha256.toLowerCase()) {
        throw new Error(`Speech engine checksum mismatch (expected ${spec.sha256}, got ${actualHash})`);
      }
    }

    onProgress?.({ stage: "extracting", downloadedBytes, totalBytes, percent: 100 });
    const zipBuffer = await fsp.readFile(zipTmpPath);
    const extracted = extractZipBinaryFiles(zipBuffer, binDir);
    const targetExe = path.join(binDir, spec.exeName || "whisper-cli.exe");
    if (!fs.existsSync(targetExe)) {
      throw new Error(`Downloaded archive did not contain ${spec.exeName || "whisper-cli.exe"}`);
    }

    return {
      success: true,
      path: targetExe,
      extractedCount: extracted.length,
      downloadedBytes,
    };
  } finally {
    await fsp.rm(zipTmpPath, { force: true }).catch(() => {});
  }
}

module.exports = {
  WHISPER_MODEL_CATALOG,
  WHISPER_BINARY_CATALOG,
  getModelsDir,
  getBinDir,
  getBinarySpec,
  getBinaryInstallPath,
  isBinaryInstalled,
  getCatalogEntry,
  getModelPath,
  listModels,
  resolveAvailableModel,
  downloadModel,
  downloadWhisperBinary,
  extractZipBinaryFiles,
  computeFileSha256,
  deleteModel,
};
