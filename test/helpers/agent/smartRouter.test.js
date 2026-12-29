const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const {
  isLoopbackEndpoint,
  resolveInferenceTarget,
  routeDecision,
} = require("../../../src/helpers/agent/smart-router");
const { planNextAction } = require("../../../src/helpers/agent/vlm-client");

describe("smart-router", () => {
  test("isLoopbackEndpoint recognizes 127.0.0.1, localhost, and [::1] only", () => {
    assert.equal(isLoopbackEndpoint("http://127.0.0.1:11434"), true);
    assert.equal(isLoopbackEndpoint("http://localhost:1234/v1"), true);
    assert.equal(isLoopbackEndpoint("http://[::1]:11434"), true);
    assert.equal(isLoopbackEndpoint("https://localhost:8443"), true);

    assert.equal(isLoopbackEndpoint("https://api.openai.com/v1"), false);
    assert.equal(isLoopbackEndpoint("http://192.168.1.50:11434"), false);
    assert.equal(isLoopbackEndpoint("ftp://localhost:21"), false);
    assert.equal(isLoopbackEndpoint(""), false);
    assert.equal(isLoopbackEndpoint(null), false);
    assert.equal(isLoopbackEndpoint("not-a-url"), false);
  });

  test("routes deterministic commands to Tier 1 in active mode and skips Tier 1 in tutor mode", () => {
    const activeRoute = routeDecision({
      goal: "open notepad",
      agentMode: "active",
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
    });
    assert.equal(activeRoute.tier, 1);
    assert.equal(activeRoute.target, "local_command");
    assert.equal(activeRoute.command.commandId, "open_app");
    assert.equal(activeRoute.allowCloud, false);

    const tutorRoute = routeDecision({
      goal: "open notepad",
      agentMode: "tutor",
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
    });
    assert.equal(tutorRoute.tier, 2);
    assert.equal(tutorRoute.target, "local_vlm");
    assert.equal(tutorRoute.allowCloud, false);
  });

  test("prefers Tier 2 local loopback VLM over cloud when local is available", () => {
    const route = routeDecision({
      goal: "click the submit button",
      agentMode: "active",
      vlmEndpoint: "http://localhost:11434",
      vlmModel: "qwen2.5vl:7b",
      cloudEndpoint: "https://api.openai.com/v1",
      cloudApiKey: "sk-test",
      cloudModel: "gpt-4o",
      localAvailable: true,
      useCloudFallback: false,
    });
    assert.equal(route.tier, 2);
    assert.equal(route.target, "local_vlm");
    assert.equal(route.endpoint, "http://localhost:11434");
    assert.equal(route.allowCloud, false);
    assert.equal(route.requiresConsent, false);
  });

  test("blocks non-loopback cloud endpoint without task-level consent", () => {
    const route = resolveInferenceTarget({
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      cloudEndpoint: "https://api.openai.com/v1",
      cloudApiKey: "sk-test",
      cloudModel: "gpt-4o",
      localAvailable: false,
      cloudConsentGranted: false,
      runId: "run-123",
    });
    assert.equal(route.tier, 3);
    assert.equal(route.target, "cloud_consent_required");
    assert.equal(route.allowCloud, false);
    assert.equal(route.requiresConsent, true);

    const mismatchedRun = resolveInferenceTarget({
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      cloudEndpoint: "https://api.openai.com/v1",
      cloudModel: "gpt-4o",
      useCloudFallback: true,
      cloudConsentGranted: true,
      runId: "run-123",
      consentedRunId: "run-other",
    });
    assert.equal(mismatchedRun.target, "cloud_consent_required");
    assert.equal(mismatchedRun.allowCloud, false);

    const consented = resolveInferenceTarget({
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      cloudEndpoint: "https://api.openai.com/v1",
      cloudApiKey: "sk-secret",
      cloudModel: "gpt-4o",
      localAvailable: false,
      cloudConsentGranted: true,
      runId: "run-123",
      consentedRunId: "run-123",
    });
    assert.equal(consented.tier, 3);
    assert.equal(consented.target, "cloud_vlm");
    assert.equal(consented.allowCloud, true);
    assert.equal(consented.requiresConsent, false);
    assert.equal(consented.apiKey, "sk-secret");
  });
});

describe("vlm-client cloud consent enforcement", () => {
  test("rejects non-loopback endpoint unless allowCloud is explicitly true", async () => {
    const originalFetch = global.fetch;
    let fetchCalled = false;
    global.fetch = async () => {
      fetchCalled = true;
      return { ok: true, json: async () => ({}) };
    };

    try {
      await assert.rejects(
        () =>
          planNextAction({
            goal: "click save",
            observation: { windowTitle: "App", elements: [], screenWidth: 1280, screenHeight: 720 },
            endpoint: "https://api.openai.com/v1",
            model: "gpt-4o",
            apiKey: "sk-test",
          }),
        /loopback/i
      );
      assert.equal(fetchCalled, false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  test("sends Authorization Bearer header when allowCloud is true", async () => {
    const originalFetch = global.fetch;
    let capturedHeaders = null;
    let capturedUrl = null;
    global.fetch = async (url, init) => {
      capturedUrl = url;
      capturedHeaders = init.headers;
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ action: "done", summary: "ok" }) } }],
        }),
      };
    };

    try {
      const action = await planNextAction({
        goal: "finish",
        observation: { windowTitle: "App", elements: [], screenWidth: 1280, screenHeight: 720 },
        endpoint: "https://api.openai.com/v1",
        model: "gpt-4o",
        apiKey: "sk-cloud-key",
        allowCloud: true,
      });
      assert.equal(action.action, "done");
      assert.equal(capturedUrl, "https://api.openai.com/v1/chat/completions");
      assert.equal(capturedHeaders.Authorization, "Bearer sk-cloud-key");
    } finally {
      global.fetch = originalFetch;
    }
  });
});
