const { parseCommand } = require("../commands");

/**
 * Returns true only for HTTP(S) loopback endpoints (127.0.0.1, localhost, [::1]).
 */
function isLoopbackEndpoint(url) {
  if (typeof url !== "string" || !url.trim()) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "[::1]" ||
      host === "::1"
    );
  } catch {
    return false;
  }
}

function isObservationBlocked(observation) {
  return Boolean(
    observation &&
      (observation.sensitiveContext ||
        observation.uiaUnavailable ||
        observation.privacyRedacted)
  );
}

/**
 * Resolves Tier 2 (local loopback VLM) vs Tier 3 (consented external cloud VLM).
 * Never authorizes external transmission unless cloudConsentGranted === true for the run.
 */
function resolveInferenceTarget({
  vlmEndpoint = "http://127.0.0.1:11434",
  vlmModel = "",
  cloudEndpoint = "",
  cloudApiKey = "",
  cloudModel = "",
  useCloudFallback = false,
  localAvailable = true,
  cloudConsentGranted = false,
  runId = null,
  consentedRunId = null,
  observation = null,
} = {}) {
  if (isObservationBlocked(observation)) {
    return {
      tier: 0,
      target: "blocked",
      endpoint: "",
      model: "",
      apiKey: "",
      allowCloud: false,
      requiresConsent: false,
      reason: "Sensitive context or unavailable UIA; inference blocked.",
    };
  }

  const cleanLocalEndpoint = typeof vlmEndpoint === "string" ? vlmEndpoint.trim() : "";
  const localIsLoopback = isLoopbackEndpoint(cleanLocalEndpoint);
  const hasValidLocal =
    localIsLoopback && Boolean(vlmModel) && localAvailable !== false && !useCloudFallback;

  if (hasValidLocal) {
    return {
      tier: 2,
      target: "local_vlm",
      endpoint: cleanLocalEndpoint,
      model: vlmModel,
      apiKey: "",
      allowCloud: false,
      requiresConsent: false,
    };
  }

  const cleanCloudEndpoint = typeof cloudEndpoint === "string" ? cloudEndpoint.trim() : "";
  const effectiveCloudEndpoint =
    cleanCloudEndpoint || (!localIsLoopback ? cleanLocalEndpoint : "");
  const effectiveCloudModel =
    (typeof cloudModel === "string" && cloudModel.trim()) || vlmModel || "";

  if (effectiveCloudEndpoint) {
    if (isLoopbackEndpoint(effectiveCloudEndpoint)) {
      return {
        tier: 2,
        target: "local_vlm",
        endpoint: effectiveCloudEndpoint,
        model: effectiveCloudModel,
        apiKey: cloudApiKey || "",
        allowCloud: false,
        requiresConsent: false,
      };
    }

    const consentMatchesRun =
      Boolean(runId) && (consentedRunId != null ? consentedRunId === runId : true);
    const hasConsent = cloudConsentGranted === true && consentMatchesRun;

    if (!hasConsent) {
      return {
        tier: 3,
        target: "cloud_consent_required",
        endpoint: effectiveCloudEndpoint,
        model: effectiveCloudModel,
        apiKey: cloudApiKey || "",
        allowCloud: false,
        requiresConsent: true,
        reason: "External cloud inference requires explicit task-level user consent.",
      };
    }

    return {
      tier: 3,
      target: "cloud_vlm",
      endpoint: effectiveCloudEndpoint,
      model: effectiveCloudModel,
      apiKey: cloudApiKey || "",
      allowCloud: true,
      requiresConsent: false,
    };
  }

  if (localIsLoopback) {
    return {
      tier: 2,
      target: "local_vlm",
      endpoint: cleanLocalEndpoint,
      model: vlmModel,
      apiKey: "",
      allowCloud: false,
      requiresConsent: false,
      localAvailable: localAvailable !== false,
    };
  }

  return {
    tier: 0,
    target: "unavailable",
    endpoint: "",
    model: "",
    apiKey: "",
    allowCloud: false,
    requiresConsent: false,
    reason: "No local or cloud VLM endpoint configured.",
  };
}

/**
 * 3-tier hybrid router:
 * Tier 1: Deterministic local command (when agentMode === "active" and confidence >= 0.85)
 * Tier 2: Local loopback VLM (127.0.0.1 / localhost / [::1])
 * Tier 3: Optional Cloud AI (requires explicit task-level consent)
 */
function routeDecision({
  goal = "",
  agentMode = "active",
  observation = null,
  ...inferenceOptions
} = {}) {
  if (isObservationBlocked(observation)) {
    return {
      tier: 0,
      target: "blocked",
      endpoint: "",
      model: "",
      apiKey: "",
      allowCloud: false,
      requiresConsent: false,
      reason: "Sensitive context or unavailable UIA; inference blocked.",
    };
  }

  if (agentMode === "active" && typeof goal === "string" && goal.trim()) {
    const fastMatch = parseCommand(goal);
    if (
      !fastMatch?.unknown &&
      !fastMatch?.blocked &&
      fastMatch?.commandId &&
      fastMatch.confidence >= 0.85
    ) {
      return {
        tier: 1,
        target: "local_command",
        command: {
          commandId: fastMatch.commandId,
          params: fastMatch.params || {},
          confidence: fastMatch.confidence,
        },
        allowCloud: false,
        requiresConsent: false,
      };
    }
  }

  return resolveInferenceTarget(inferenceOptions);
}

module.exports = {
  isLoopbackEndpoint,
  resolveInferenceTarget,
  routeDecision,
};
