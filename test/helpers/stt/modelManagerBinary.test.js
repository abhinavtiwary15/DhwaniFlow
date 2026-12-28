const ipcFixture = require("../harness/ipc-environment").installIpcEnvironment();
require("node:test").after(() => ipcFixture.restore());
process.env.NODE_ENV = "test";

const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const {
  downloadWhisperBinary,
  extractZipBinaryFiles,
  isBinaryInstalled,
} = require("../../../src/helpers/stt/model-manager");
const { handleInstallBinary } = require("../../../src/helpers/stt/stt-ipc");

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data, deflate = false } of entries) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const compressed = deflate ? zlib.deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const sum = crc32(raw);
    const nameBuf = Buffer.from(name, "utf8");

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);

    locals.push(lfh, compressed);
    centrals.push(cdh);
    offset += lfh.length + compressed.length;
  }

  const cdSize = centrals.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

describe("model-manager binary provisioning", () => {
  let tmpDir;
  let origBinDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "df-bin-test-"));
    origBinDir = process.env.DHWANIFLOW_BIN_DIR;
    process.env.DHWANIFLOW_BIN_DIR = tmpDir;
  });

  afterEach(() => {
    if (origBinDir === undefined) delete process.env.DHWANIFLOW_BIN_DIR;
    else process.env.DHWANIFLOW_BIN_DIR = origBinDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("downloads, SHA-256 verifies, and extracts whisper-cli.exe from DEFLATE zip", async () => {
    const zipBuf = createZipBuffer([
      { name: "Release/whisper-cli.exe", data: "MZ-fake-cli", deflate: true },
      { name: "Release/whisper.dll", data: "MZ-fake-dll", deflate: false },
      { name: "Release/README.txt", data: "ignore me", deflate: true },
    ]);
    const sha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Length": String(zipBuf.length) });
      res.end(zipBuf);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
      assert.equal(isBinaryInstalled("win32", "x64"), false);
      const res = await downloadWhisperBinary({
        binarySpec: {
          url: `http://127.0.0.1:${port}/whisper-bin-x64.zip`,
          sha256,
          sizeBytes: zipBuf.length,
          exeName: "whisper-cli.exe",
        },
      });
      assert.equal(res.success, true);
      assert.equal(res.extractedCount, 2);
      assert.equal(isBinaryInstalled("win32", "x64"), true);
      assert.equal(fs.existsSync(path.join(tmpDir, "whisper.dll")), true);
      assert.equal(fs.existsSync(path.join(tmpDir, "README.txt")), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("rejects archive on SHA-256 checksum mismatch", async () => {
    const zipBuf = createZipBuffer([{ name: "whisper-cli.exe", data: "tampered" }]);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Length": String(zipBuf.length) });
      res.end(zipBuf);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();

    try {
      await assert.rejects(
        () =>
          downloadWhisperBinary({
            binarySpec: {
              url: `http://127.0.0.1:${port}/whisper-bin-x64.zip`,
              sha256: "0".repeat(64),
              sizeBytes: zipBuf.length,
              exeName: "whisper-cli.exe",
            },
          }),
        /checksum mismatch/i
      );
      assert.equal(isBinaryInstalled("win32", "x64"), false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("extractZipBinaryFiles extracts basenames safely without escaping destDir", () => {
    const zipBuf = createZipBuffer([{ name: "../../evil/whisper-cli.exe", data: "MZ" }]);
    const extracted = extractZipBinaryFiles(zipBuf, tmpDir);
    assert.deepEqual(extracted, [path.resolve(tmpDir, "whisper-cli.exe")]);
  });

  test("handleInstallBinary rejects missing or foreign sender frames", async () => {
    await assert.rejects(() => handleInstallBinary(null), /IPC request rejected/i);
    await assert.rejects(
      () => handleInstallBinary({ senderFrame: { parent: null, url: "https://evil.example.com" } }),
      /IPC request rejected/i
    );
  });
});
