const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { app } = require("electron");
const { computeDuration } = require("./wav-utils");
const { splitWav, joinTranscripts } = require("./chunker");
const { resolveAvailableModel } = require("./model-manager");

class SttError extends Error {
  constructor(message, code = "STT_ERROR", details = {}) {
    super(message);
    this.name = "SttError";
    this.code = code;
    this.details = details;
  }
}

class SttMissingModelError extends SttError {
  constructor(
    message = "No local Whisper model is installed. Download one in Settings -> Speech.",
    details = {}
  ) {
    super(message, "NO_MODEL", details);
    this.name = "SttMissingModelError";
  }
}

class SttMissingBinaryError extends SttError {
  constructor(
    message = "Local whisper-cli binary not found. Reinstall or configure whisper.cpp binary.",
    details = {}
  ) {
    super(message, "NO_BINARY", details);
    this.name = "SttMissingBinaryError";
  }
}

class SttTimeoutError extends SttError {
  constructor(message = "Local speech transcription timed out.", details = {}) {
    super(message, "TIMEOUT", details);
    this.name = "SttTimeoutError";
  }
}

class SttAudioTooLongError extends SttError {
  constructor(
    message = "Audio clip exceeds the maximum supported duration (AUDIO_TOO_LONG).",
    details = {}
  ) {
    super(message, "AUDIO_TOO_LONG", details);
    this.name = "SttAudioTooLongError";
  }
}

function isUnpackagedDevOrTest() {
  return (
    !app?.isPackaged &&
    (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test")
  );
}

function resolveWhisperBinary() {
  if (isUnpackagedDevOrTest() && process.env.DHWANIFLOW_WHISPER_CLI) {
    const override = path.resolve(process.env.DHWANIFLOW_WHISPER_CLI);
    if (fs.existsSync(override)) return override;
  }

  const exeName = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
  const candidates = [
    ...(process.resourcesPath ? [path.join(process.resourcesPath, "bin", exeName)] : []),
    path.resolve(__dirname, "../../../resources/bin", exeName),
    path.join(app.getPath("userData"), "bin", exeName),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function normalizeWhisperLanguage(language) {
  if (!language || typeof language !== "string") return "auto";
  const trimmed = language.trim().toLowerCase();
  if (trimmed === "auto" || trimmed === "indic-auto") return "auto";
  const base = trimmed.split(/[-_,]/)[0];
  if (/^[a-z]{2,3}$/.test(base)) return base;
  return "auto";
}

class FifoQueue {
  constructor() {
    this.queue = [];
    this.activeJob = null;
    this.MAX_PENDING_JOBS = 3;
    this.MAX_PENDING_BYTES = 50 * 1024 * 1024;
  }

  getPendingCount() {
    return this.queue.length;
  }

  getActiveCount() {
    return this.activeJob ? 1 : 0;
  }

  getPendingBytes() {
    return this.queue.reduce((sum, item) => sum + (item.bytes || 0), 0);
  }

  enqueue(fn, requestId = null, bytes = 0) {
    if (this.queue.length >= this.MAX_PENDING_JOBS) {
      return Promise.reject(
        new SttError("Transcription queue is busy. Please wait a moment.", "QUEUE_FULL")
      );
    }
    if (this.getPendingBytes() + bytes > this.MAX_PENDING_BYTES) {
      return Promise.reject(
        new SttError("Transcription queue memory limit exceeded.", "QUEUE_FULL")
      );
    }

    return new Promise((resolve, reject) => {
      const abortController = new AbortController();
      this.queue.push({ fn, resolve, reject, requestId, abortController, bytes });
      this._processNext();
    });
  }

  _processNext() {
    if (this.activeJob || this.queue.length === 0) return;

    const job = this.queue.shift();
    this.activeJob = job;

    Promise.resolve()
      .then(() => job.fn(job.abortController.signal))
      .then(
        (res) => {
          this.activeJob = null;
          job.resolve(res);
          this._processNext();
        },
        (err) => {
          this.activeJob = null;
          job.reject(err);
          this._processNext();
        }
      );
  }

  cancel(requestId) {
    if (!requestId) return false;
    if (this.activeJob && this.activeJob.requestId === requestId) {
      this.activeJob.abortController.abort(new SttError("Transcription cancelled", "CANCELLED"));
      return true;
    }
    const idx = this.queue.findIndex((item) => item.requestId === requestId);
    if (idx !== -1) {
      const [removed] = this.queue.splice(idx, 1);
      removed.reject(new SttError("Transcription cancelled", "CANCELLED"));
      return true;
    }
    return false;
  }
}

const defaultQueue = new FifoQueue();

async function runWhisperOnChunk({
  binaryPath,
  modelPath,
  chunkBuffer,
  language,
  prompt,
  timeoutMs,
  signal,
}) {
  if (signal?.aborted) {
    throw new SttError("Transcription cancelled", "CANCELLED");
  }

  const tmpWav = path.join(os.tmpdir(), `df-stt-${crypto.randomUUID()}.wav`);
  await fsp.writeFile(tmpWav, chunkBuffer);

  try {
    const args = ["-m", modelPath, "-f", tmpWav, "-l", language, "-nt", "--no-prints"];
    if (prompt && typeof prompt === "string" && prompt.trim()) {
      args.push("--prompt", prompt.trim().slice(0, 512));
    }

    return await new Promise((resolve, reject) => {
      let child;
      let timer;
      let settled = false;
      let stdout = "";
      let stderr = "";

      const finish = (err, text) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(text);
      };

      const onAbort = () => {
        try {
          child?.kill();
        } catch {}
        finish(new SttError("Transcription cancelled", "CANCELLED"));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        const STATIC_SPAWN_TARGET = {
          "whisper-cli": "./whisper-cli",
          "whisper-cli.exe": ".\\whisper-cli.exe",
        };
        const STATIC_DEV_SCRIPT = {
          "whisper-cli.mjs": "./whisper-cli.mjs",
          "whisper-cli.js": "./whisper-cli.js",
        };
        const binName = path.basename(binaryPath).toLowerCase();
        const binDir = path.dirname(binaryPath);
        if (
          isUnpackagedDevOrTest() &&
          Object.prototype.hasOwnProperty.call(STATIC_DEV_SCRIPT, binName)
        ) {
          child = spawn(process.execPath, [STATIC_DEV_SCRIPT[binName], ...args], {
            cwd: binDir,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
            windowsHide: true,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } else if (Object.prototype.hasOwnProperty.call(STATIC_SPAWN_TARGET, binName)) {
          child = spawn(STATIC_SPAWN_TARGET[binName], args, {
            cwd: binDir,
            windowsHide: true,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } else {
          finish(new SttError("Unsupported speech binary", "BINARY_SPAWN_ERROR"));
          return;
        }
      } catch (err) {
        finish(new SttError(`Failed to start whisper-cli: ${err.message}`, "BINARY_SPAWN_ERROR"));
        return;
      }

      child.stdout?.on("data", (chunk) => {
        if (stdout.length < 256 * 1024) stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk) => {
        if (stderr.length < 16 * 1024) stderr += chunk.toString("utf8");
      });

      child.once("error", (err) => {
        finish(new SttError(`whisper-cli failed: ${err.message}`, "BINARY_ERROR"));
      });

      child.once("close", (code) => {
        if (code !== 0) {
          finish(new SttError(`whisper-cli exited with code ${code}`, "TRANSCRIPTION_FAILED"));
          return;
        }
        const cleaned = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .join(" ")
          .trim();
        finish(null, cleaned);
      });

      timer = setTimeout(() => {
        try {
          child?.kill();
        } catch {}
        finish(new SttTimeoutError());
      }, timeoutMs);
    });
  } finally {
    await fsp.rm(tmpWav, { force: true }).catch(() => {});
  }
}

async function transcribe({
  wav,
  modelId,
  language = "auto",
  keyterms,
  timeoutMs = 30000,
  signal,
  queue = defaultQueue,
  requestId = null,
}) {
  if (!Buffer.isBuffer(wav)) {
    throw new SttError("Audio input must be a Buffer.", "INVALID_AUDIO");
  }

  const duration = computeDuration(wav);
  if (duration > 125) {
    throw new SttAudioTooLongError("Audio recording exceeds 2-minute maximum limit.");
  }

  const binaryPath = resolveWhisperBinary();
  if (!binaryPath) {
    throw new SttMissingBinaryError();
  }

  const model = resolveAvailableModel(modelId);
  if (!model || !model.path) {
    throw new SttMissingModelError();
  }

  if (duration <= 0) {
    return "";
  }

  const effectiveLang = normalizeWhisperLanguage(language);
  const prompt = Array.isArray(keyterms)
    ? keyterms.join(", ")
    : typeof keyterms === "string"
      ? keyterms
      : "";
  const chunks = splitWav(wav);

  const jobFn = async (queueSignal) => {
    const combinedController = new AbortController();
    const abortHandler = () => {
      combinedController.abort(signal?.reason || queueSignal?.reason);
    };
    if (signal) {
      if (signal.aborted) abortHandler();
      else signal.addEventListener("abort", abortHandler, { once: true });
    }
    if (queueSignal) {
      if (queueSignal.aborted) abortHandler();
      else queueSignal.addEventListener("abort", abortHandler, { once: true });
    }

    try {
      const transcripts = [];
      for (const chunk of chunks) {
        if (combinedController.signal.aborted) {
          throw new SttError("Transcription cancelled", "CANCELLED");
        }
        const text = await runWhisperOnChunk({
          binaryPath,
          modelPath: model.path,
          chunkBuffer: chunk.buffer,
          language: effectiveLang,
          prompt,
          timeoutMs,
          signal: combinedController.signal,
        });
        transcripts.push(text);
      }
      return joinTranscripts(
        transcripts,
        chunks.map((c) => ({ cutType: c.cutType }))
      );
    } finally {
      if (signal) signal.removeEventListener("abort", abortHandler);
      if (queueSignal) queueSignal.removeEventListener("abort", abortHandler);
    }
  };

  return queue.enqueue(jobFn, requestId, wav.length);
}

module.exports = {
  SttError,
  SttMissingModelError,
  SttMissingBinaryError,
  SttTimeoutError,
  SttAudioTooLongError,
  FifoQueue,
  defaultQueue,
  resolveWhisperBinary,
  normalizeWhisperLanguage,
  transcribe,
};
