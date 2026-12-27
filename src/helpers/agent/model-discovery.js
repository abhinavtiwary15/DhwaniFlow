const VISION_MODEL_HINTS = [
  "vl",
  "vision",
  "ui-tars",
  "minicpm-v",
  "llava",
  "qwen2.5vl",
  "qwen2-vl",
  "llama3.2-vision",
  "gemma3",
  "pixtral",
  "moondream",
];

function isLikelyVisionModel(name) {
  if (typeof name !== "string") return false;
  const lower = name.toLowerCase();
  return VISION_MODEL_HINTS.some((hint) => lower.includes(hint));
}

async function fetchJsonWithTimeout(url, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function probeOllama(baseUrl = "http://127.0.0.1:11434") {
  const clean = baseUrl.replace(/\/+$/, "");
  const data = await fetchJsonWithTimeout(`${clean}/api/tags`);
  if (!data || !Array.isArray(data.models)) {
    return { running: false, endpoint: clean, models: [], visionModels: [] };
  }
  const models = data.models.map((m) => m.name || m.model).filter(Boolean);
  return {
    running: true,
    endpoint: clean,
    models,
    visionModels: models.filter(isLikelyVisionModel),
  };
}

async function probeLmStudio(baseUrl = "http://127.0.0.1:1234") {
  const clean = baseUrl.replace(/\/+$/, "");
  const data = await fetchJsonWithTimeout(`${clean}/v1/models`);
  if (!data || !Array.isArray(data.data)) {
    return { running: false, endpoint: clean, models: [], visionModels: [] };
  }
  const models = data.data.map((m) => m.id).filter(Boolean);
  return {
    running: true,
    endpoint: clean,
    models,
    visionModels: models.filter(isLikelyVisionModel),
  };
}

async function discoverLocalRuntimes({ ollamaUrl, lmStudioUrl } = {}) {
  const [ollama, lmstudio] = await Promise.all([
    probeOllama(ollamaUrl),
    probeLmStudio(lmStudioUrl),
  ]);
  return { ollama, lmstudio };
}

module.exports = {
  isLikelyVisionModel,
  probeOllama,
  probeLmStudio,
  discoverLocalRuntimes,
};
