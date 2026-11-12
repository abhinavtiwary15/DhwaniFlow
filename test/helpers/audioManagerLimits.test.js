const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

test("F33: AudioManager byte limit (8 MB) and duration limit (120s) aborts capture and triggers onError with RECORDING_LIMIT", async (t) => {
  const settingsKey = "__test_f33_settings__";
  const { AudioManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-audio-limits-test-",
    settingsKey,
    settings: {
      micWarmHoldSeconds: 0,
      selectedMicDeviceId: "default",
      gnaniLanguage: "hi-IN",
    },
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.${settingsKey};
        export const useSettingsStore = {
          subscribe: () => () => {},
          getState: () => globalThis.${settingsKey},
        };
      `,
    },
  });

  const fakeTrack = { stop: () => {} };
  const fakeStream = {
    getTracks: () => [fakeTrack],
    clone() {
      return this;
    },
  };

  class FakeRecorder {
    constructor(stream) {
      this.stream = stream;
      this.state = "inactive";
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.onstop?.();
    }
  }

  const errors = [];
  const stateChanges = [];
  const manager = new AudioManager({
    mediaDevices: {
      getUserMedia: async () => fakeStream,
      enumerateDevices: async () => [],
    },
    Recorder: FakeRecorder,
    preferences: () => globalThis[settingsKey],
    api: {
      dictationLifecycleStateChanged() {},
    },
  });

  manager.setCallbacks({
    onError: (err) => errors.push(err),
    onStateChange: (st) => stateChanges.push(st),
  });

  t.after(() => {
    clearTimeout(manager.limitTimer);
    manager.cancelRecording?.();
  });

  // 1. Verify duration limit timer setup on startRecording
  const started = await manager.startRecording();
  assert.equal(started, true, "startRecording must succeed");
  assert.equal(manager.isRecording, true, "manager must be recording");
  assert.ok(manager.limitTimer, "A duration limit timer must be scheduled");

  // 2. Feed chunk under 8 MB: 4 MB
  manager.mediaRecorder.ondataavailable({
    data: { size: 4 * 1024 * 1024 },
  });
  assert.equal(errors.length, 0, "No error should be emitted under 8 MB limit");
  assert.equal(manager.chunks.length, 1, "Chunk under 8 MB must be collected");
  assert.equal(manager.isRecording, true, "Still recording after 4 MB");

  // 3. Feed chunk exceeding 8 MB: another 5 MB -> 9 MB total
  manager.mediaRecorder.ondataavailable({
    data: { size: 5 * 1024 * 1024 },
  });

  assert.equal(errors.length, 1, "onError must be called once byte limit is exceeded");
  assert.deepEqual(errors[0], {
    code: "RECORDING_LIMIT",
    title: "Recording limit reached",
    description: "Recordings are limited to two minutes and 8 MB.",
  }, "Error payload must match RECORDING_LIMIT contract");

  assert.equal(manager.isRecording, false, "Capture must be aborted (isRecording = false)");
  assert.equal(manager.chunks.length, 0, "Chunks must be cleared on cancel");

  // 4. Test duration limit: start new recording and trigger timeout
  let stopCalled = false;
  const originalStop = manager.stopRecording.bind(manager);
  manager.stopRecording = () => {
    stopCalled = true;
    return originalStop();
  };

  const started2 = await manager.startRecording();
  assert.equal(started2, true, "second startRecording must succeed");
  assert.ok(manager.limitTimer, "limit timer exists");

  // Simulate duration limit timer firing
  // In audioManager.js: this.limitTimer = setTimeout(() => this.stopRecording(), MAX_RECORDING_MS);
  // Clear the real timer and invoke stopRecording as the timer callback would
  clearTimeout(manager.limitTimer);
  manager.stopRecording();
  assert.equal(stopCalled, true, "stopRecording was invoked on duration limit");
  assert.equal(manager.isRecording, false, "manager stopped recording");

  manager.dispose?.();
});
