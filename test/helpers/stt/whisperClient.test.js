const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());
process.env.NODE_ENV = process.env.NODE_ENV || "test";

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { createWavHeader } = require("../../../src/helpers/stt/wav-utils");
const {
  transcribe,
  FifoQueue,
  SttError,
  SttMissingModelError,
  SttMissingBinaryError,
  normalizeWhisperLanguage,
} = require("../../../src/helpers/stt/whisper-client");

function createTestWav(durationSec = 1.0) {
  const sampleRate = 16000;
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const header = createWavHeader(dataSize, sampleRate, 1, 16);
  const pcm = Buffer.alloc(dataSize);
  return Buffer.concat([header, pcm]);
}

describe("whisper-client local STT", () => {
  let tmpDir;
  let modelsDir;
  let fakeCliPath;
  let origCliEnv;
  let origModelsEnv;

  before(() => {
    origCliEnv = process.env.DHWANIFLOW_WHISPER_CLI;
    origModelsEnv = process.env.DHWANIFLOW_MODELS_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "df-whisper-test-"));
    modelsDir = path.join(tmpDir, "models");
    fs.mkdirSync(modelsDir, { recursive: true });

    // Create a fake GGML model file (> 1 MB to pass size check)
    fs.writeFileSync(path.join(modelsDir, "ggml-base-q5_1.bin"), Buffer.alloc(1024 * 1024 + 64));

    // Create a fake whisper-cli wrapper script (.cmd on Windows, .sh on POSIX)
    const scriptPath = path.join(tmpDir, "fake-whisper.js");
    fs.writeFileSync(
      scriptPath,
      `process.stdout.write(process.argv.includes('--prompt') ? 'hello skydive prompt' : 'hello local whisper');\n`
    );
    if (process.platform === "win32") {
      fakeCliPath = path.join(tmpDir, "whisper-cli.cmd");
      fs.writeFileSync(fakeCliPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    } else {
      fakeCliPath = path.join(tmpDir, "whisper-cli");
      fs.writeFileSync(fakeCliPath, `#!/usr/bin/env node\nrequire(${JSON.stringify(scriptPath)});\n`);
      fs.chmodSync(fakeCliPath, 0o755);
    }

    process.env.DHWANIFLOW_WHISPER_CLI = fakeCliPath;
    process.env.DHWANIFLOW_MODELS_DIR = modelsDir;
  });

  after(() => {
    if (origCliEnv === undefined) delete process.env.DHWANIFLOW_WHISPER_CLI;
    else process.env.DHWANIFLOW_WHISPER_CLI = origCliEnv;
    if (origModelsEnv === undefined) delete process.env.DHWANIFLOW_MODELS_DIR;
    else process.env.DHWANIFLOW_MODELS_DIR = origModelsEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("normalizeWhisperLanguage handles auto, indic-auto, and region codes", () => {
    assert.equal(normalizeWhisperLanguage("auto"), "auto");
    assert.equal(normalizeWhisperLanguage("indic-auto"), "auto");
    assert.equal(normalizeWhisperLanguage("hi-IN"), "hi");
    assert.equal(normalizeWhisperLanguage("en-IN"), "en");
    assert.equal(normalizeWhisperLanguage(""), "auto");
  });

  test("transcribe spawns local whisper-cli with installed model and returns transcript", async () => {
    const wav = createTestWav(1.0);
    const text = await transcribe({
      wav,
      modelId: "ggml-base-q5_1.bin",
      language: "hi-IN",
      keyterms: ["Kubernetes", "Docker"],
    });
    assert.equal(text, "hello skydive prompt");
  });

  test("transcribe throws SttMissingModelError when no model is installed", async () => {
    const emptyModelsDir = path.join(tmpDir, "empty-models");
    fs.mkdirSync(emptyModelsDir, { recursive: true });
    process.env.DHWANIFLOW_MODELS_DIR = emptyModelsDir;
    try {
      await assert.rejects(
        () => transcribe({ wav: createTestWav(1.0), modelId: "ggml-base-q5_1.bin" }),
        (err) => err instanceof SttMissingModelError && err.code === "NO_MODEL"
      );
    } finally {
      process.env.DHWANIFLOW_MODELS_DIR = modelsDir;
    }
  });

  test("transcribe throws SttMissingBinaryError when binary is missing", async () => {
    delete process.env.DHWANIFLOW_WHISPER_CLI;
    try {
      await assert.rejects(
        () => transcribe({ wav: createTestWav(1.0), modelId: "ggml-base-q5_1.bin" }),
        (err) => err instanceof SttMissingBinaryError && err.code === "NO_BINARY"
      );
    } finally {
      process.env.DHWANIFLOW_WHISPER_CLI = fakeCliPath;
    }
  });

  test("FifoQueue enforces max pending jobs and cancels cleanly", async () => {
    const queue = new FifoQueue();
    let releaseFirst;
    const p1 = queue.enqueue(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve("done-1");
        }),
      "req-1",
      100
    );
    const p2 = queue.enqueue(() => Promise.resolve("done-2"), "req-2", 100);
    const p3 = queue.enqueue(() => Promise.resolve("done-3"), "req-3", 100);
    const p4 = queue.enqueue(() => Promise.resolve("done-4"), "req-4", 100);

    await assert.rejects(
      () => queue.enqueue(() => Promise.resolve("done-5"), "req-5", 100),
      (err) => err instanceof SttError && err.code === "QUEUE_FULL"
    );

    assert.equal(queue.cancel("req-2"), true);
    await assert.rejects(() => p2, (err) => err.code === "CANCELLED");

    releaseFirst();
    assert.equal(await p1, "done-1");
    assert.equal(await p3, "done-3");
    assert.equal(await p4, "done-4");
  });
});
