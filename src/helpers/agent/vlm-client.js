const { validateAndResolveAction } = require("./action-schema");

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
    '- {"action":"click","elementId":1,"button":"left","thought":"..."}',
    '- {"action":"click","x":500,"y":300,"button":"left","thought":"..."}',
    '- {"action":"type","text":"hello","pressEnter":true,"thought":"..."}',
    '- {"action":"hotkey","keys":["ctrl","s"],"thought":"..."}',
    '- {"action":"scroll","direction":"down","amount":3,"thought":"..."}',
    '- {"action":"launch_app","appName":"notepad","thought":"..."}',
    '- {"action":"wait","ms":1000,"thought":"..."}',
    '- {"action":"done","summary":"..."}',
    '- {"action":"fail","reason":"..."}',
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
  timeoutMs = 30000,
  signal,
}) {
  if (!model) {
    throw new Error("No local VLM model selected. Configure one in Settings -> AI Agent.");
  }

  const url = resolveChatCompletionsUrl(endpoint);
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error("Local-first policy requires loopback VLM endpoint (127.0.0.1 or localhost)");
  }

  const userParts = [
    {
      type: "text",
      text: [
        `Goal: ${goal}`,
        `Active Window: ${observation.windowTitle || "(unknown)"} (${observation.processName || "unknown"})`,
        `Screen Size: ${observation.screenWidth}x${observation.screenHeight}`,
        history.length
          ? `Previous Steps:\n${history.map((h, i) => `${i + 1}. ${h.summary}`).join("\n")}`
          : "Previous Steps: none",
        `Interactive UIA Elements:\n${formatElementsSummary(observation.elements)}`,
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

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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
      throw new Error(`Local VLM returned HTTP ${res.status}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("Local VLM returned empty completion");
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
