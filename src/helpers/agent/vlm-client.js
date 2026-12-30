const { validateAndResolveAction } = require("./action-schema");
const { isLoopbackEndpoint, validateInferenceEndpoint } = require("./smart-router");

function formatElementsSummary(elements = []) {
  if (!elements.length) return "No interactive UIA elements detected.";
  return elements
    .slice(0, 60)
    .map(
      (el) =>
        `[#${el.id}] ${el.type} "${el.name || "(unnamed)"}" @ (${el.cx}, ${el.cy})${
          el.isPassword ? " [PASSWORD]" : ""
        }`
    )
    .join("\n");
}

function buildSystemPrompt() {
  return [
    "You are a local-first Windows desktop computer-use agent.",
    "You observe the active window screenshot and numbered Windows UI Automation elements.",
    "Respond with ONLY a single JSON object representing the next action:",
    '- {"action":"click","elementId":1,"button":"left","expectedEffect":"...","stepCompleted":false,"thought":"..."}',
    '- {"action":"click","x":500,"y":300,"button":"left","expectedEffect":"...","stepCompleted":false,"thought":"..."}',
    '- {"action":"type","text":"hello","pressEnter":true,"expectedEffect":"...","stepCompleted":false,"thought":"..."}',
    '- {"action":"hotkey","keys":["ctrl","s"],"expectedEffect":"...","stepCompleted":false,"thought":"..."}',
    '- {"action":"scroll","direction":"down","amount":3,"expectedEffect":"...","stepCompleted":false,"thought":"..."}',
    '- {"action":"launch_app","appName":"notepad","expectedProcessName":"notepad","expectedEffect":"...","stepCompleted":true,"thought":"..."}',
    '- {"action":"wait","ms":1000,"thought":"..."}',
    '- {"action":"done","summary":"...","evidence":"..."}',
    '- {"action":"fail","reason":"..."}',
    'Include "stepCompleted" for each completed subgoal and "expectedEffect" as exact new text expected on the target, especially after submission. Prefer a current UIA element ID to coordinates.',
    "Prefer referencing elementId from the UIA list whenever available. Keep steps minimal and safe.",
  ].join("\n");
}

function resolveChatCompletionsUrl(endpoint) {
  const clean = (endpoint || "http://127.0.0.1:11434").replace(/\/+$/, "");
  if (clean.endsWith("/v1/chat/completions")) return clean;
  if (clean.endsWith("/v1")) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

async function planNextAction({
  goal,
  observation,
  history = [],
  endpoint = "http://127.0.0.1:11434",
  model,
  apiKey = "",
  allowCloud = false,
  allowInsecureTestCloud = false,
  timeoutMs = 30000,
  signal,
}) {
  if (!model) {
    throw new Error("No VLM model selected. Configure one in Settings -> AI Agent.");
  }

  const url = resolveChatCompletionsUrl(endpoint);
  const isLocal = isLoopbackEndpoint(url);
  if (!isLocal && allowCloud !== true) {
    throw new Error(
      "Local-first policy requires loopback VLM endpoint (127.0.0.1, localhost, or [::1]) unless cloud consent is granted"
    );
  }
  const endpointCheck = validateInferenceEndpoint(url, { allowInsecureTestCloud });
  if (!endpointCheck.valid) {
    throw new Error(endpointCheck.reason || "Invalid VLM endpoint URL");
  }

  const ocrText =
    typeof observation.ocrText === "string" && observation.ocrText.trim()
      ? observation.ocrText.trim().slice(0, 1500)
      : "";

  const userParts = [
    {
      type: "text",
      text: [
        `Goal: ${goal}`,
        `Active Window: ${observation.windowTitle || "(unknown)"} (${observation.processName || "unknown"})`,
        `Screen Size: ${observation.screenWidth}x${observation.screenHeight}`,
        observation.windowBounds
          ? `Window rectangle in desktop pixels (x, y, width, height): ${Object.values(observation.windowBounds).join(", ")}. Any supplied click coordinates must be desktop pixels within this rectangle.`
          : "",
        history.length
          ? `Previous Steps:\n${history.map((h, i) => `${i + 1}. ${h.summary}`).join("\n")}`
          : "Previous Steps: none",
        `Interactive UIA Elements:\n${formatElementsSummary(observation.elements)}`,
        ocrText ? `Visible OCR Text:\n${ocrText}` : "Visible OCR Text: (none)",
      ].join("\n\n"),
    },
  ];

  if (observation.screenshotBase64) {
    userParts.push({
      type: "image_url",
      image_url: { url: `data:image/jpeg;base64,${observation.screenshotBase64}` },
    });
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error("VLM request timed out")), timeoutMs);

  const headers = { "Content-Type": "application/json" };
  if (typeof apiKey === "string" && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({
        model,
        temperature: 0.1,
        max_tokens: 300,
        messages: [
          { role: "system", content: buildSystemPrompt() },
          { role: "user", content: userParts },
        ],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`${isLocal ? "Local" : "Cloud"} VLM returned HTTP ${res.status}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error(`${isLocal ? "Local" : "Cloud"} VLM returned empty completion`);
    }
    return validateAndResolveAction(content, observation.elements);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

module.exports = {
  formatElementsSummary,
  buildSystemPrompt,
  resolveChatCompletionsUrl,
  planNextAction,
};
