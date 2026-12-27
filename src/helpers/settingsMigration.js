const ALLOWED_SETTINGS_KEYS = new Set([
  "uiLanguage",
  "dictationKey",
  "activeDictationKey",
  "activationMode",
  "commandKey",
  "commandModeEnabled",
  "audioCuesEnabled",
  "floatingIconAutoHide",
  "startMinimized",
  "panelStartPosition",
  "microphoneSelectionMode",
  "preferBuiltInMic",
  "selectedMicDeviceId",
  "selectedMicDeviceLabel",
  "micWarmHoldSeconds",
  "autoPasteEnabled",
  "keepTranscriptionInClipboard",
  "transcriptRetentionDays",
  "dataRetentionEnabled",
  "customDictionary",
  "snippets",
  "speechLanguage",
  "whisperModel",
  "agentMode",
  "vlmProvider",
  "vlmEndpoint",
  "vlmModel",
  "showLatencyBadge",
]);

function isRetiredKey(key) {
  return !ALLOWED_SETTINGS_KEYS.has(key);
}

function migrateSettings(profile) {
  const migrated = {
    speechLanguage: "auto",
    whisperModel: "ggml-base-q5_1.bin",
    agentMode: "tutor",
    vlmProvider: "ollama",
    vlmEndpoint: "http://127.0.0.1:11434",
    vlmModel: "",
    showLatencyBadge: true,
  };
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) return migrated;
  for (const [key, value] of Object.entries(profile))
    if (ALLOWED_SETTINGS_KEYS.has(key)) migrated[key] = value;
  if (!profile.speechLanguage && typeof profile.gnaniLanguage === "string" && profile.gnaniLanguage) {
    migrated.speechLanguage =
      profile.gnaniLanguage === "indic-auto" ? "auto" : profile.gnaniLanguage.split("-")[0];
  }
  if (typeof migrated.speechLanguage !== "string" || !migrated.speechLanguage)
    migrated.speechLanguage = "auto";
  if (typeof migrated.whisperModel !== "string" || !migrated.whisperModel.endsWith(".bin"))
    migrated.whisperModel = "ggml-base-q5_1.bin";
  if (typeof migrated.showLatencyBadge !== "boolean") migrated.showLatencyBadge = true;
  return migrated;
}

export { migrateSettings, isRetiredKey, ALLOWED_SETTINGS_KEYS };
const m = typeof module !== "undefined" ? module : null;
if (m && m.exports) m.exports = { migrateSettings, isRetiredKey, ALLOWED_SETTINGS_KEYS };
