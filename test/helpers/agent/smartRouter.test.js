const http = require("node:http");
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const {
  isLoopbackEndpoint,
  resolveInferenceTarget,
  routeDecision,
} = require("../../../src/helpers/agent/smart-router");
const { planNextAction } = require("../../../src/helpers/agent/vlm-client");
const { SkydiveAgentLoop } = require("../../../src/helpers/agent/agent-loop");
const { observeScreen } = require("../../../src/helpers/agent/screen-observer");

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

describe("privacy-first cloud boundary with controlled provider stub", () => {
  test("non-loopback vlmEndpoint cannot bypass cloud consent and blocked observation stops routing", () => {
    const noConsent = resolveInferenceTarget({
      vlmEndpoint: "https://remote-vlm.example.com/v1",
      vlmModel: "gpt-4o",
      cloudConsentGranted: false,
      runId: "run-1",
    });
    assert.equal(noConsent.tier, 3);
    assert.equal(noConsent.target, "cloud_consent_required");
    assert.equal(noConsent.allowCloud, false);
    assert.equal(noConsent.requiresConsent, true);

    const missingRunId = resolveInferenceTarget({
      vlmEndpoint: "https://192.168.1.44:11434",
      vlmModel: "qwen2.5vl:7b",
      cloudConsentGranted: true,
      runId: null,
    });
    assert.equal(missingRunId.target, "cloud_consent_required");
    assert.equal(missingRunId.allowCloud, false);

    const routeNoConsent = routeDecision({
      goal: "click save",
      agentMode: "active",
      vlmEndpoint: "https://remote-vlm.example.com/v1",
      vlmModel: "gpt-4o",
      cloudConsentGranted: false,
      runId: "run-1",
    });
    assert.equal(routeNoConsent.target, "cloud_consent_required");
    assert.equal(routeNoConsent.allowCloud, false);

    const blockedObs = routeDecision({
      goal: "open notepad",
      agentMode: "active",
      vlmEndpoint: "http://127.0.0.1:11434",
      vlmModel: "qwen2.5vl:7b",
      observation: { sensitiveContext: true, uiaUnavailable: false },
    });
    assert.equal(blockedObs.target, "blocked");
    assert.equal(blockedObs.allowCloud, false);
  });

  test("denial, cancellation, unavailable context, and target change send 0 bytes to controlled HTTP provider stub", async () => {
    let bytesReceived = 0;
    let requestCount = 0;

    const server = http.createServer((req, res) => {
      requestCount += 1;
      req.on("data", (chunk) => {
        bytesReceived += chunk.length;
      });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ action: "done", summary: "ok" }) } }],
          })
        );
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const originalFetch = global.fetch;

    // Route any fetch call to the controlled local HTTP stub while preserving non-loopback URL checks.
    global.fetch = async (url, init = {}) => {
      const targetUrl = String(url).replace("https://cloud-stub.example.com", `http://127.0.0.1:${port}`);
      return originalFetch(targetUrl, init);
    };

    try {
      const syntheticSafeObs = {
        windowTitle: "Synthetic Editor",
        processName: "editor",
        sensitiveContext: false,
        uiaUnavailable: false,
        elements: [{ id: 1, type: "Button", name: "Save", cx: 10, cy: 10 }],
        ocrText: "Save Document",
        ocrLines: ["Save Document"],
        screenshotBase64: "c3ludGhldGljLWltYWdl",
        screenWidth: 1280,
        screenHeight: 720,
      };

      // 1. Denial: user declines cloud_consent_required (and check payload dataScope)
      const denialLoop = new SkydiveAgentLoop();
      let consentPayload = null;
      const denialRes = await denialLoop.run({
        goal: "click save",
        agentMode: "active",
        vlmEndpoint: "https://cloud-stub.example.com/v1",
        vlmModel: "gpt-4o",
        observe: async () => syntheticSafeObs,
        onUpdate: (u) => {
          if (u.status === "cloud_consent_required") {
            consentPayload = u;
            denialLoop.confirmCloudConsent(false, { runId: u.runId });
          }
        },
      });
      assert.equal(denialRes.status, "cancelled");
      assert.equal(denialRes.reason, "cloud_consent_declined");
      assert.ok(consentPayload);
      assert.equal(consentPayload.runId, denialRes.runId);
      assert.equal(consentPayload.endpoint, "https://cloud-stub.example.com/v1");
      assert.equal(consentPayload.provider, "cloud-stub.example.com");
      assert.equal(consentPayload.hasScreenshot, true);
      assert.deepEqual(consentPayload.dataScope, {
        includesScreenshot: true,
        includesOcr: true,
        includesUia: true,
        windowTitle: "Synthetic Editor",
      });
      assert.equal(requestCount, 0);
      assert.equal(bytesReceived, 0);

      // 2. Cancellation while waiting for cloud consent
      const cancelLoop = new SkydiveAgentLoop();
      const cancelRes = await cancelLoop.run({
        goal: "click save",
        agentMode: "active",
        vlmEndpoint: "https://cloud-stub.example.com/v1",
        vlmModel: "gpt-4o",
        observe: async () => syntheticSafeObs,
        onUpdate: (u) => {
          if (u.status === "cloud_consent_required") {
            cancelLoop.cancel("user cancelled", { runId: u.runId });
          }
        },
      });
      assert.equal(cancelRes.status, "cancelled");
      assert.equal(requestCount, 0);
      assert.equal(bytesReceived, 0);

      // 3. Unavailable UIA context (even when cloudConsentGranted is true!)
      const unavailableLoop = new SkydiveAgentLoop();
      const unavailableRes = await unavailableLoop.run({
        goal: "click save",
        agentMode: "active",
        vlmEndpoint: "https://cloud-stub.example.com/v1",
        vlmModel: "gpt-4o",
        cloudConsentGranted: true,
        observe: async () => ({
          windowTitle: "",
          processName: "",
          sensitiveContext: true,
          uiaUnavailable: true,
          elements: [],
          ocrText: "",
          ocrLines: [],
          screenshotBase64: "",
          screenWidth: 1280,
          screenHeight: 720,
        }),
      });
      assert.equal(unavailableRes.status, "blocked");
      assert.equal(unavailableRes.reason, "sensitive_context");
      assert.equal(requestCount, 0);
      assert.equal(bytesReceived, 0);

      // 4. Target window changes during observation -> redacted -> blocked -> 0 bytes sent
      const targetChangeLoop = new SkydiveAgentLoop();
      const targetChangeRes = await targetChangeLoop.run({
        goal: "click save",
        agentMode: "active",
        vlmEndpoint: "https://cloud-stub.example.com/v1",
        vlmModel: "gpt-4o",
        cloudConsentGranted: true,
        observe: () =>
          observeScreen({
            targetHwnd: 1001,
            queryUia: async () => ({
              windowTitle: "Editor",
              processName: "editor",
              hwnd: 1001,
              windowBounds: { x: 0, y: 0, width: 800, height: 600 },
              displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
              sensitiveContext: false,
              uiaUnavailable: false,
              elements: [{ id: 1, type: "Button", name: "Save", cx: 10, cy: 10 }],
            }),
            recheckUia: async () => ({
              windowTitle: "Password Manager",
              processName: "1Password",
              hwnd: 2002,
              sensitiveContext: true,
              uiaUnavailable: false,
            }),
            queryOcr: async () => ({ ocrAvailable: true, text: "Save", lines: ["Save"] }),
            captureScreen: async () => ({
              screenshotBase64: "c3ludGhldGlj",
              screenWidth: 1280,
              screenHeight: 720,
              scaleFactor: 1,
            }),
          }),
      });
      assert.equal(targetChangeRes.status, "blocked");
      assert.equal(targetChangeRes.reason, "sensitive_context");
      assert.equal(requestCount, 0);
      assert.equal(bytesReceived, 0);
    } finally {
      global.fetch = originalFetch;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("enforces HTTPS on non-loopback cloud endpoints unless NODE_ENV=test + allowInsecureTestCloud", async () => {
    const blockedHttp = resolveInferenceTarget({
      vlmEndpoint: "http://192.168.1.44:11434",
      vlmModel: "gpt-4o",
      cloudConsentGranted: true,
      runId: "run-http",
    });
    assert.equal(blockedHttp.target, "blocked");
    assert.equal(blockedHttp.allowCloud, false);

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    try {
      const allowedTestHttp = resolveInferenceTarget({
        vlmEndpoint: "http://192.168.1.44:11434",
        vlmModel: "gpt-4o",
        cloudConsentGranted: true,
        runId: "run-http",
        consentedRunId: "run-http",
        allowInsecureTestCloud: true,
      });
      assert.equal(allowedTestHttp.target, "cloud_vlm");
      assert.equal(allowedTestHttp.allowCloud, true);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }

    await assert.rejects(
      () =>
        planNextAction({
          goal: "finish",
          observation: { windowTitle: "App", elements: [], screenWidth: 1280, screenHeight: 720 },
          endpoint: "http://remote-cloud.example.com/v1",
          model: "gpt-4o",
          allowCloud: true,
        }),
      /HTTPS/i
    );
  });

  test("controlled HTTP stub: 0 bytes on expired/stale/307-redirect, fresh consent on scope expansion, and inspects approved payload", async () => {
    let requestCount = 0;
    let lastRequestBody = null;
    let redirectMode = false;

    const server = http.createServer((req, res) => {
      requestCount += 1;
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (redirectMode) {
          res.writeHead(307, { Location: "https://evil-redirect.example.com/v1/chat/completions" });
          res.end();
          return;
        }
        lastRequestBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ action: "done", summary: "ok" }) } }],
          })
        );
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const originalFetch = global.fetch;
    global.fetch = async (url, init = {}) => {
      assert.equal(init.redirect, "error");
      const targetUrl = String(url).replace("https://cloud-stub.example.com", `http://127.0.0.1:${port}`);
      return originalFetch(targetUrl, init);
    };

    try {
      // 1. 307 Redirect is rejected by fetch(..., { redirect: "error" })
      redirectMode = true;
      await assert.rejects(() =>
        planNextAction({
          goal: "finish",
          observation: { windowTitle: "App", elements: [], screenWidth: 1280, screenHeight: 720 },
          endpoint: "https://cloud-stub.example.com/v1",
          model: "gpt-4o",
          allowCloud: true,
        })
      );
      assert.equal(requestCount, 1);
      redirectMode = false;
      requestCount = 0;

      // 2. Scope expansion (no screenshot -> screenshot) + expired consent -> fresh consent requested; approved payload inspected
      let nowMs = 10000;
      let planCalls = 0;
      const consentPrompts = [];
      const loop = new SkydiveAgentLoop();
      const res = await loop.run({
        goal: "save file",
        agentMode: "tutor",
        verifyAfterAction: false,
        vlmEndpoint: "https://cloud-stub.example.com/v1",
        vlmModel: "gpt-4o",
        cloudConsentTimeoutMs: 5000,
        now: () => nowMs,
        observe: async () => {
          if (planCalls === 0) {
            return {
              windowTitle: "Editor",
              processName: "editor",
              hwnd: 1001,
              sensitiveContext: false,
              uiaUnavailable: false,
              elements: [{ id: 1, type: "Button", name: "File", cx: 10, cy: 10 }],
              ocrText: "",
              ocrLines: [],
              screenshotBase64: "",
              screenWidth: 1280,
              screenHeight: 720,
            };
          }
          if (planCalls === 1) {
            // Scope expands to include screenshot!
            return {
              windowTitle: "Editor",
              processName: "editor",
              hwnd: 1001,
              sensitiveContext: false,
              uiaUnavailable: false,
              elements: [{ id: 1, type: "Button", name: "Save", cx: 20, cy: 20 }],
              ocrText: "Save",
              ocrLines: ["Save"],
              screenshotBase64: "c3ludGhldGljLXBuZw==",
              screenWidth: 1280,
              screenHeight: 720,
            };
          }
          // Step 3: Consent expired (advance clock past 5000ms)
          nowMs += 6000;
          return {
            windowTitle: "Editor",
            processName: "editor",
            hwnd: 1001,
            sensitiveContext: false,
            uiaUnavailable: false,
            elements: [{ id: 1, type: "Button", name: "Save", cx: 20, cy: 20 }],
            ocrText: "Save",
            ocrLines: ["Save"],
            screenshotBase64: "c3ludGhldGljLXBuZw==",
            screenWidth: 1280,
            screenHeight: 720,
          };
        },
        plan: async (args) => {
          planCalls += 1;
          await planNextAction(args);
          return { action: "wait", ms: 1, thought: "next" };
        },
        onUpdate: (u) => {
          if (u.status === "cloud_consent_required") {
            consentPrompts.push(u);
            // Approve step 1 & step 2, decline step 3 (expired)
            loop.confirmCloudConsent(consentPrompts.length < 3, { runId: u.runId });
          }
        },
      });

      assert.equal(consentPrompts.length, 3);
      assert.equal(consentPrompts[0].dataScope.includesScreenshot, false);
      assert.equal(consentPrompts[1].dataScope.includesScreenshot, true);
      assert.equal(consentPrompts[2].targetHwnd, 1001);
      assert.equal(consentPrompts[2].targetProcessName, "editor");
      assert.equal(res.status, "cancelled");
      assert.equal(res.reason, "cloud_consent_declined");
      assert.equal(requestCount, 2);
      assert.equal(lastRequestBody.model, "gpt-4o");
      assert.ok(JSON.stringify(lastRequestBody).includes("c3ludGhldGljLXBuZw=="));

      // 3. Stale targetHwnd / targetProcessName triggers fresh consent -> declined -> 0 requests
      requestCount = 0;
      let staleStep = 0;
      const stalePrompts = [];
      const staleLoop = new SkydiveAgentLoop();
      const staleRes = await staleLoop.run({
        goal: "click save",
        agentMode: "tutor",
        verifyAfterAction: false,
        vlmEndpoint: "https://cloud-stub.example.com/v1",
        vlmModel: "gpt-4o",
        observe: async () => {
          staleStep += 1;
          return {
            windowTitle: staleStep === 1 ? "Editor" : "Other App",
            processName: staleStep === 1 ? "editor" : "otherapp",
            hwnd: staleStep === 1 ? 1001 : 2002,
            sensitiveContext: false,
            uiaUnavailable: false,
            elements: [{ id: 1, type: "Button", name: "Save", cx: 10, cy: 10 }],
            ocrText: "",
            ocrLines: [],
            screenshotBase64: "",
            screenWidth: 1280,
            screenHeight: 720,
          };
        },
        plan: async (args) => {
          await planNextAction(args);
          return { action: "wait", ms: 1, thought: "next" };
        },
        onUpdate: (u) => {
          if (u.status === "cloud_consent_required") {
            stalePrompts.push(u);
            staleLoop.confirmCloudConsent(stalePrompts.length === 1, { runId: u.runId });
          }
        },
      });
      assert.equal(stalePrompts.length, 1);
      assert.equal(staleRes.status, "cancelled");
      assert.equal(requestCount, 0);
    } finally {
      global.fetch = originalFetch;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
