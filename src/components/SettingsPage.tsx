import React, { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import { Sliders, Mic, Shield, Wrench, Keyboard, Info, Trash2, Cpu, Check } from "./icons";
import { useSettings } from "../hooks/useSettings";
import { SettingsSection, SettingsRow } from "./ui/SettingsSection";
import MicrophoneSettings from "./ui/MicrophoneSettings";
import HotkeyInput from "./ui/HotkeyInput";
import { useToast } from "./ui/useToast";
import { useHotkeyRegistration } from "../hooks/useHotkeyRegistration";
import type { SettingsSectionType } from "../lib/settingsNav";
import type { GpuInfo } from "../types/electron";

interface SettingsPageProps {
  section: SettingsSectionType;
}

export default function SettingsPage({ section }: SettingsPageProps) {
  const { t } = useTranslation();
  const settings = useSettings();
  const { toast } = useToast();

  const {
    registerHotkey,
    lastError: hotkeyError,
    clearError,
  } = useHotkeyRegistration({
    onSuccess: (val) => {
      settings.setDictationKey(val);
    },
    showAlert: ({ title, description }) => {
      toast({ title, description, variant: "destructive" });
    },
  });

  const [gpuInfo, setGpuInfo] = useState<GpuInfo | null>(null);
  const [appVersion, setAppVersion] = useState<string>("");
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);

  const [sttModels, setSttModels] = useState<
    Array<{
      id: string;
      name: string;
      sizeLabel: string;
      description: string;
      installed: boolean;
    }>
  >([]);
  const [sttBinaryReady, setSttBinaryReady] = useState<boolean>(false);
  const [sttBinarySupported, setSttBinarySupported] = useState<boolean>(false);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);
  const [downloadPercent, setDownloadPercent] = useState<number>(0);
  const [sttFeedback, setSttFeedback] = useState<{
    status?: string;
    message?: string;
    error?: string;
  } | null>(null);
  const [vlmDiscovery, setVlmDiscovery] = useState<{
    ollama?: { running: boolean; endpoint: string; models: string[]; visionModels: string[] };
    lmstudio?: { running: boolean; endpoint: string; models: string[]; visionModels: string[] };
  } | null>(null);
  const [discoveringVlm, setDiscoveringVlm] = useState(false);
  const [cloudApiKeyInput, setCloudApiKeyInput] = useState("");
  const [cloudKeyConfigured, setCloudKeyConfigured] = useState(false);
  const [savingCloudKey, setSavingCloudKey] = useState(false);
  const [cloudKeyFeedback, setCloudKeyFeedback] = useState<string | null>(null);

  const handleDiscoverVlm = async () => {
    setDiscoveringVlm(true);
    try {
      const res = await window.electronAPI?.agentDiscoverModels?.();
      if (res) {
        setVlmDiscovery(res);
        if (!settings.vlmModel) {
          const autoModel =
            res.ollama?.visionModels?.[0] ||
            res.lmstudio?.visionModels?.[0] ||
            res.ollama?.models?.[0] ||
            res.lmstudio?.models?.[0];
          if (autoModel) settings.setVlmModel(autoModel);
        }
      }
    } catch {}
    setDiscoveringVlm(false);
  };

  const refreshSttState = async () => {
    try {
      const [status, list] = await Promise.all([
        window.electronAPI?.sttGetStatus?.(),
        window.electronAPI?.sttListModels?.(),
      ]);
      if (status) {
        setSttBinaryReady(Boolean(status.binaryAvailable));
        setSttBinarySupported(Boolean(status.binaryInstallSupported));
      }
      if (Array.isArray(list)) setSttModels(list);
    } catch {}
  };

  useEffect(() => {
    if (window.electronAPI?.getGpuInfo) {
      window.electronAPI
        .getGpuInfo()
        .then(setGpuInfo)
        .catch(() => {});
    }
    if (window.electronAPI?.getAppVersion) {
      window.electronAPI
        .getAppVersion()
        .then((v) => {
          setAppVersion(typeof v === "string" ? v : v.version || "");
        })
        .catch(() => {});
    }
    if (window.electronAPI?.agentGetCloudKeyStatus) {
      window.electronAPI
        .agentGetCloudKeyStatus()
        .then((res) => setCloudKeyConfigured(Boolean(res?.configured)))
        .catch(() => {});
    }
    void refreshSttState();
  }, []);

  useEffect(() => {
    const dispose = window.electronAPI?.onSttModelProgress?.((p) => {
      if (p?.modelId === downloadingModelId) {
        setDownloadPercent(p.percent || 0);
      }
    });
    return () => dispose?.();
  }, [downloadingModelId]);

  const handleInstallBinary = async () => {
    setDownloadingModelId("__binary__");
    setDownloadPercent(0);
    setSttFeedback(null);
    try {
      const res = await window.electronAPI?.sttInstallBinary?.();
      if (res?.success) {
        setSttFeedback({ status: "success", message: "Local speech engine installed." });
        await refreshSttState();
      } else {
        setSttFeedback({ error: res?.error || "Failed to install speech engine" });
      }
    } catch (err: any) {
      setSttFeedback({ error: err?.message || "Failed to install speech engine" });
    } finally {
      setDownloadingModelId(null);
    }
  };

  const handleDownloadModel = async (modelId: string) => {
    setDownloadingModelId(modelId);
    setDownloadPercent(0);
    setSttFeedback(null);
    try {
      const res = await window.electronAPI?.sttDownloadModel?.(modelId);
      if (res?.success) {
        settings.setWhisperModel(modelId);
        setSttFeedback({ status: "success", message: `Installed ${modelId} locally.` });
        await refreshSttState();
      } else {
        setSttFeedback({ error: res?.error || "Failed to download model" });
      }
    } catch (err: any) {
      setSttFeedback({ error: err?.message || "Failed to download model" });
    } finally {
      setDownloadingModelId(null);
    }
  };

  const handleDeleteModel = async (modelId: string) => {
    setSttFeedback(null);
    try {
      await window.electronAPI?.sttDeleteModel?.(modelId);
      await refreshSttState();
    } catch (err: any) {
      setSttFeedback({ error: err?.message || "Failed to remove model" });
    }
  };

  const handleClearHistory = async () => {
    if (window.electronAPI?.clearTranscriptions) {
      await window.electronAPI.clearTranscriptions();
      setConfirmClearHistory(false);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl pb-10">
      {/* General Settings */}
      {section === "general" && (
        <div className="space-y-6">
          <div>
            <h3 className="text-lg font-medium text-foreground flex items-center gap-2">
              <Sliders size={18} className="text-primary" />
              {t("settings.general.title", "General")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t("settings.general.description", "Application behavior and system integration.")}
            </p>
          </div>

          <SettingsSection title={t("settings.general.behavior", "Dictation Behavior")}>
            <SettingsRow
              label={t("settings.general.autoPaste", "Auto-paste into active application")}
              description={t(
                "settings.general.autoPasteDesc",
                "Automatically paste recognized speech into the focused application upon completion."
              )}
            >
              <input
                type="checkbox"
                checked={settings.autoPasteEnabled}
                onChange={(e) => settings.setAutoPasteEnabled(e.target.checked)}
                className="rounded border-border"
              />
            </SettingsRow>

            <SettingsRow
              label={t("settings.general.keepClipboard", "Keep in clipboard")}
              description={t(
                "settings.general.keepClipboardDesc",
                "Keep transcriptions copied in system clipboard after dictation."
              )}
            >
              <input
                type="checkbox"
                checked={settings.keepTranscriptionInClipboard}
                onChange={(e) => settings.setKeepTranscriptionInClipboard(e.target.checked)}
                className="rounded border-border"
              />
            </SettingsRow>

            <SettingsRow
              label={t("settings.general.audioCues", "Sound cues")}
              description={t(
                "settings.general.audioCuesDesc",
                "Play audio chimes when dictation starts and stops."
              )}
            >
              <input
                type="checkbox"
                checked={settings.audioCuesEnabled}
                onChange={(e) => settings.setAudioCuesEnabled(e.target.checked)}
                className="rounded border-border"
              />
            </SettingsRow>

            <SettingsRow
              label={t("settings.general.startMinimized", "Start minimized")}
              description={t(
                "settings.general.startMinimizedDesc",
                "Launch DhwaniFlow silently to system tray on start."
              )}
            >
              <input
                type="checkbox"
                checked={settings.startMinimized}
                onChange={(e) => settings.setStartMinimized(e.target.checked)}
                className="rounded border-border"
              />
            </SettingsRow>

            <SettingsRow
              label={t("settings.general.latencyBadge", "Show latency badge")}
              description={t(
                "settings.general.latencyBadgeDesc",
                "Display dictation latency badge (key release to paste) after completion."
              )}
            >
              <input
                type="checkbox"
                checked={settings.showLatencyBadge}
                onChange={(e) => settings.setShowLatencyBadge(e.target.checked)}
                className="rounded border-border"
              />
            </SettingsRow>
          </SettingsSection>
        </div>
      )}

      {/* Hotkeys Settings */}
      {section === "hotkeys" && (
        <div className="space-y-6">
          <div>
            <h3 className="text-lg font-medium text-foreground flex items-center gap-2">
              <Keyboard size={18} className="text-primary" />
              {t("settings.hotkeys.title", "Hotkeys")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t(
                "settings.hotkeys.description",
                "Customize global keyboard shortcuts and recording mode."
              )}
            </p>
          </div>

          <SettingsSection title={t("settings.hotkeys.primary", "Primary Dictation Shortcut")}>
            <div className="py-2">
              <HotkeyInput
                value={settings.dictationKey}
                onChange={async (val) => {
                  clearError();
                  await registerHotkey(val);
                }}
              />
              {hotkeyError && (
                <p className="text-xs text-destructive mt-1.5 font-medium">{hotkeyError}</p>
              )}
            </div>

            <SettingsRow
              label={t("settings.hotkeys.mode", "Activation Mode")}
              description={t(
                "settings.hotkeys.modeDesc",
                "Choose between Push-to-Talk (hold hotkey) or Tap-to-Toggle (press to start, press to stop)."
              )}
            >
              <div className="flex rounded-md border border-border/80 bg-background/50 p-0.5">
                <button
                  type="button"
                  onClick={() => settings.setActivationMode("push")}
                  className={`px-3 py-1 text-xs rounded transition-colors ${
                    settings.activationMode === "push"
                      ? "bg-primary text-primary-foreground font-medium"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t("settings.hotkeys.pushToTalk", "Push-to-Talk")}
                </button>
                <button
                  type="button"
                  onClick={() => settings.setActivationMode("tap")}
                  className={`px-3 py-1 text-xs rounded transition-colors ${
                    settings.activationMode === "tap"
                      ? "bg-primary text-primary-foreground font-medium"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {t("settings.hotkeys.tapToToggle", "Tap-to-Toggle")}
                </button>
              </div>
            </SettingsRow>
          </SettingsSection>

          <SettingsSection title={t("settings.commands.title", "Voice Command Mode")}>
            <SettingsRow
              label={t("settings.commands.enable", "Enable Command Mode")}
              description={t(
                "settings.commands.enableDesc",
                "Control apps, windows, browser tabs, media, and text using natural Hinglish voice commands."
              )}
            >
              <input
                type="checkbox"
                checked={settings.commandModeEnabled}
                onChange={(e) => settings.setCommandModeEnabled(e.target.checked)}
                className="rounded border-border"
              />
            </SettingsRow>

            {settings.commandModeEnabled && (
              <>
                <div className="py-2">
                  <span className="text-xs font-medium text-foreground">
                    {t("settings.commands.hotkey", "Command Shortcut")}
                  </span>
                  <p className="text-[11px] text-muted-foreground mb-2">
                    {t(
                      "settings.commands.hotkeyDesc",
                      "Hold or press this shortcut while speaking your command."
                    )}
                  </p>
                  <HotkeyInput
                    value={settings.commandKey}
                    onChange={(val) => settings.setCommandKey(val)}
                  />
                </div>

                <div className="mt-4 rounded-xl border border-border/70 bg-card/40 p-4 space-y-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
                    <span>{t("settings.commands.catalogTitle", "Supported Commands")}</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    {t(
                      "settings.commands.catalogDesc",
                      "Commands are matched deterministically against a safe, fixed grammar. Arbitrary system commands and shell scripts are never executed."
                    )}
                  </p>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs">
                    <div className="p-2.5 rounded-lg bg-background/50 border border-border/40">
                      <span className="font-semibold text-foreground">Apps & Windows</span>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        "Chrome kholo", "VS Code band karo", "minimize karo", "maximize karo", "left
                        snap karo", "desktop dikhao"
                      </p>
                    </div>
                    <div className="p-2.5 rounded-lg bg-background/50 border border-border/40">
                      <span className="font-semibold text-foreground">Browser Tabs</span>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        "Naya tab kholo", "tab band karo", "agla tab", "pichhla tab"
                      </p>
                    </div>
                    <div className="p-2.5 rounded-lg bg-background/50 border border-border/40">
                      <span className="font-semibold text-foreground">Media & Volume</span>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        "Aawaz badhao", "aawaz kam karo", "mute karo", "gana roko", "gana chalao",
                        "agla gana"
                      </p>
                    </div>
                    <div className="p-2.5 rounded-lg bg-background/50 border border-border/40">
                      <span className="font-semibold text-foreground">Edit & Text</span>
                      <p className="text-[11px] text-muted-foreground mt-0.5">
                        "Copy karo", "paste karo", "undo karo", "sab select karo", "type karo
                        &lt;text&gt;"
                      </p>
                    </div>
                  </div>
                </div>
              </>
            )}
          </SettingsSection>
        </div>
      )}

      {/* Speech-to-Text */}
      {section === "speechToText" && (
        <div className="space-y-6">
          <div>
            <h3 className="text-lg font-medium text-foreground flex items-center gap-2">
              <Mic size={18} className="text-primary" />
              {t("settings.speech.title", "Speech")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t(
                "settings.speech.description",
                "Local offline speech recognition powered by whisper.cpp (zero API keys)."
              )}
            </p>
          </div>

          <SettingsSection title={t("settings.speech.engine", "Local Whisper Engine")}>
            <div className="space-y-3 py-2">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-medium text-foreground">
                    {t("settings.speech.localRuntime", "whisper.cpp Runtime")}
                  </h4>
                  <p className="text-xs text-muted-foreground">
                    {t(
                      "settings.speech.localRuntimeDesc",
                      "Select and manage GGML models stored locally on your machine."
                    )}
                  </p>
                </div>
                {sttBinaryReady ? (
                  <Badge
                    variant="outline"
                    className="text-[11px] border-emerald-500/40 text-emerald-500 bg-emerald-500/10 flex items-center gap-1"
                  >
                    <Check size={12} />
                    {t("settings.speech.ready", "Binary Ready")}
                  </Badge>
                ) : (
                  <div className="flex items-center gap-2">
                    <Badge
                      variant="outline"
                      className="text-[11px] border-amber-500/40 text-amber-500 bg-amber-500/10"
                    >
                      {t("settings.speech.binaryMissing", "Binary Missing")}
                    </Badge>
                    {sttBinarySupported && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={downloadingModelId !== null}
                        onClick={handleInstallBinary}
                        className="h-7 text-[11px]"
                      >
                        {downloadingModelId === "__binary__"
                          ? `Installing ${downloadPercent}%`
                          : "Install Engine"}
                      </Button>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                {sttModels.map((model) => {
                  const isActive = settings.whisperModel === model.id;
                  const isDownloading = downloadingModelId === model.id;
                  return (
                    <div
                      key={model.id}
                      className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 text-xs ${
                        isActive ? "border-primary bg-primary/10" : "border-border bg-card/40"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-foreground">
                          {model.name}{" "}
                          <span className="text-[11px] text-muted-foreground">
                            ({model.sizeLabel})
                          </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground truncate">
                          {model.description}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {model.installed ? (
                          <>
                            <Button
                              size="sm"
                              variant={isActive ? "default" : "outline"}
                              onClick={() => settings.setWhisperModel(model.id)}
                              className="h-7 text-[11px]"
                            >
                              {isActive ? "Active" : "Use"}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void handleDeleteModel(model.id)}
                              className="h-7 text-[11px] text-destructive"
                            >
                              Delete
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={Boolean(downloadingModelId)}
                            onClick={() => void handleDownloadModel(model.id)}
                            className="h-7 text-[11px]"
                          >
                            {isDownloading ? `${downloadPercent}%` : "Download"}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {sttFeedback?.message && (
                <p className="text-xs text-emerald-500">{sttFeedback.message}</p>
              )}
              {sttFeedback?.error && (
                <p className="text-xs text-destructive">{sttFeedback.error}</p>
              )}
            </div>

            <SettingsRow
              label={t("settings.speech.language", "Dictation Language")}
              description={t(
                "settings.speech.languageDesc",
                "Target language for local whisper.cpp transcription."
              )}
            >
              <select
                value={settings.speechLanguage || "auto"}
                onChange={(e) => settings.setSpeechLanguage(e.target.value)}
                className="text-xs rounded border border-border bg-background p-1.5 text-foreground"
              >
                <option value="auto">Auto-detect (Multilingual / Hinglish)</option>
                <option value="en">English (en)</option>
                <option value="hi">Hindi / Hinglish (hi)</option>
                <option value="ta">Tamil (ta)</option>
                <option value="te">Telugu (te)</option>
                <option value="kn">Kannada (kn)</option>
                <option value="mr">Marathi (mr)</option>
                <option value="bn">Bengali (bn)</option>
                <option value="gu">Gujarati (gu)</option>
                <option value="pa">Punjabi (pa)</option>
                <option value="ml">Malayalam (ml)</option>
                <option value="ur">Urdu (ur)</option>
              </select>
            </SettingsRow>
          </SettingsSection>

          <SettingsSection title={t("settings.agent.title", "Skydive Local AI Agent (Ollama / LM Studio)")}>
            <div className="space-y-3 py-1">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-medium text-foreground">Local Vision Runtime</p>
                  <p className="text-[11px] text-muted-foreground">
                    Auto-detect local Ollama (11434) or LM Studio (1234) vision models for screen control.
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleDiscoverVlm()}
                  disabled={discoveringVlm}
                  className="h-7 text-xs"
                >
                  {discoveringVlm ? "Detecting..." : "Detect Local Models"}
                </Button>
              </div>

              {vlmDiscovery && (
                <div className="rounded-lg border border-border/60 bg-card/40 p-2.5 text-[11px] space-y-1">
                  <div>
                    Ollama ({vlmDiscovery.ollama?.endpoint}):{" "}
                    <span className={vlmDiscovery.ollama?.running ? "text-emerald-400" : "text-muted-foreground"}>
                      {vlmDiscovery.ollama?.running
                        ? `Running (${vlmDiscovery.ollama.visionModels.length} vision / ${vlmDiscovery.ollama.models.length} total)`
                        : "Not detected"}
                    </span>
                  </div>
                  <div>
                    LM Studio ({vlmDiscovery.lmstudio?.endpoint}):{" "}
                    <span className={vlmDiscovery.lmstudio?.running ? "text-emerald-400" : "text-muted-foreground"}>
                      {vlmDiscovery.lmstudio?.running
                        ? `Running (${vlmDiscovery.lmstudio.visionModels.length} vision / ${vlmDiscovery.lmstudio.models.length} total)`
                        : "Not detected"}
                    </span>
                  </div>
                </div>
              )}
            </div>

            <SettingsRow
              label={t("settings.agent.mode", "Agent Control Mode")}
              description={t(
                "settings.agent.modeDesc",
                "Tutor mode highlights suggested actions without clicking; Active mode executes mouse/keyboard actions."
              )}
            >
              <select
                value={settings.agentMode || "tutor"}
                onChange={(e) => settings.setAgentMode(e.target.value as "tutor" | "active")}
                className="text-xs rounded border border-border bg-background p-1.5 text-foreground"
              >
                <option value="tutor">Read-Only Tutor (Safe Default)</option>
                <option value="active">Active Desktop Control</option>
              </select>
            </SettingsRow>

            <SettingsRow
              label={t("settings.agent.provider", "Local Runtime")}
              description={t("settings.agent.providerDesc", "OpenAI-compatible loopback VLM backend.")}
            >
              <select
                value={settings.vlmProvider || "ollama"}
                onChange={(e) => {
                  const next = e.target.value as "ollama" | "lmstudio" | "custom";
                  settings.setVlmProvider(next);
                  if (next === "ollama") settings.setVlmEndpoint("http://127.0.0.1:11434");
                  else if (next === "lmstudio") settings.setVlmEndpoint("http://127.0.0.1:1234");
                }}
                className="text-xs rounded border border-border bg-background p-1.5 text-foreground"
              >
                <option value="ollama">Ollama (127.0.0.1:11434)</option>
                <option value="lmstudio">LM Studio (127.0.0.1:1234)</option>
                <option value="custom">Custom Local Endpoint</option>
              </select>
            </SettingsRow>

            <SettingsRow
              label={t("settings.agent.model", "Vision Model Name")}
              description={t("settings.agent.modelDesc", "e.g. qwen2.5vl:7b, ui-tars, llama3.2-vision")}
            >
              <input
                type="text"
                value={settings.vlmModel || ""}
                onChange={(e) => settings.setVlmModel(e.target.value)}
                placeholder="qwen2.5vl:7b"
                className="w-48 rounded border border-border bg-background px-2.5 py-1 text-xs text-foreground"
              />
            </SettingsRow>
          </SettingsSection>

          <SettingsSection title={t("settings.cloud.title", "Optional Cloud Fallback")}>
            <SettingsRow
              label={t("settings.cloud.provider", "Cloud Provider")}
              description={t(
                "settings.cloud.providerDesc",
                "Local-only by default. External cloud inference is only used when explicitly enabled and approved per task."
              )}
            >
              <select
                value={settings.cloudProvider || "none"}
                onChange={(e) => {
                  const next = e.target.value as "none" | "openai" | "openrouter" | "custom";
                  settings.setCloudProvider(next);
                  if (next === "openai" && !settings.cloudEndpoint) {
                    settings.setCloudEndpoint("https://api.openai.com/v1");
                  } else if (next === "openrouter" && !settings.cloudEndpoint) {
                    settings.setCloudEndpoint("https://openrouter.ai/api/v1");
                  }
                }}
                className="text-xs rounded border border-border bg-background p-1.5 text-foreground"
              >
                <option value="none">Off (Local-Only Default)</option>
                <option value="openai">OpenAI</option>
                <option value="openrouter">OpenRouter</option>
                <option value="custom">Custom OpenAI-Compatible</option>
              </select>
            </SettingsRow>

            <SettingsRow
              label={t("settings.cloud.consentMode", "Cloud Consent Policy")}
              description={t(
                "settings.cloud.consentModeDesc",
                "Require explicit per-task approval or disable all external cloud transmission."
              )}
            >
              <select
                value={settings.cloudConsentMode || "ask_per_task"}
                onChange={(e) =>
                  settings.setCloudConsentMode(e.target.value as "ask_per_task" | "disabled")
                }
                className="text-xs rounded border border-border bg-background p-1.5 text-foreground"
              >
                <option value="ask_per_task">Ask Per Task (Recommended)</option>
                <option value="disabled">Disabled (Never Transmit)</option>
              </select>
            </SettingsRow>

            <SettingsRow
              label={t("settings.cloud.endpoint", "Cloud Endpoint")}
              description={t("settings.cloud.endpointDesc", "External OpenAI-compatible base URL.")}
            >
              <input
                type="text"
                value={settings.cloudEndpoint || ""}
                onChange={(e) => settings.setCloudEndpoint(e.target.value)}
                placeholder="https://api.openai.com/v1"
                disabled={settings.cloudProvider === "none"}
                className="w-56 rounded border border-border bg-background px-2.5 py-1 text-xs text-foreground disabled:opacity-50"
              />
            </SettingsRow>

            <SettingsRow
              label={t("settings.cloud.model", "Cloud Vision Model")}
              description={t("settings.cloud.modelDesc", "e.g. gpt-4o-mini, anthropic/claude-3.5-sonnet")}
            >
              <input
                type="text"
                value={settings.cloudModel || ""}
                onChange={(e) => settings.setCloudModel(e.target.value)}
                placeholder="gpt-4o-mini"
                disabled={settings.cloudProvider === "none"}
                className="w-48 rounded border border-border bg-background px-2.5 py-1 text-xs text-foreground disabled:opacity-50"
              />
            </SettingsRow>

            <SettingsRow
              label={t("settings.cloud.apiKey", "Cloud API Key")}
              description={t(
                "settings.cloud.apiKeyDesc",
                cloudKeyConfigured
                  ? "Stored securely in OS encrypted storage. Never exposed to the UI."
                  : "Stored securely in OS encrypted storage when saved."
              )}
            >
              <div className="flex items-center gap-1.5">
                <input
                  type="password"
                  value={cloudApiKeyInput}
                  onChange={(e) => setCloudApiKeyInput(e.target.value)}
                  placeholder={cloudKeyConfigured ? "•••••••• (Configured)" : "sk-..."}
                  className="w-44 rounded border border-border bg-background px-2.5 py-1 text-xs text-foreground"
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={savingCloudKey || !cloudApiKeyInput.trim()}
                  onClick={async () => {
                    setSavingCloudKey(true);
                    setCloudKeyFeedback(null);
                    try {
                      const res = await window.electronAPI?.agentSetCloudKey?.(cloudApiKeyInput);
                      setCloudKeyConfigured(Boolean(res?.configured));
                      setCloudApiKeyInput("");
                      setCloudKeyFeedback("Saved securely.");
                    } catch {
                      setCloudKeyFeedback("Failed to save key.");
                    } finally {
                      setSavingCloudKey(false);
                    }
                  }}
                  className="h-7 text-xs"
                >
                  Save
                </Button>
                {cloudKeyConfigured && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={savingCloudKey}
                    onClick={async () => {
                      setSavingCloudKey(true);
                      setCloudKeyFeedback(null);
                      try {
                        const res = await window.electronAPI?.agentSetCloudKey?.("");
                        setCloudKeyConfigured(Boolean(res?.configured));
                        setCloudApiKeyInput("");
                        setCloudKeyFeedback("Key cleared.");
                      } catch {
                        setCloudKeyFeedback("Failed to clear key.");
                      } finally {
                        setSavingCloudKey(false);
                      }
                    }}
                    className="h-7 text-xs text-destructive"
                  >
                    Clear
                  </Button>
                )}
              </div>
            </SettingsRow>
            {cloudKeyFeedback && (
              <p className="text-[11px] text-muted-foreground">{cloudKeyFeedback}</p>
            )}
          </SettingsSection>
        </div>
      )}

      {/* Privacy & Data Settings */}
      {section === "privacyData" && (
        <div className="space-y-6">
          <div>
            <h3 className="text-lg font-medium text-foreground flex items-center gap-2">
              <Shield size={18} className="text-primary" />
              {t("settings.privacy.title", "Privacy")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t("settings.privacy.description", "Control local data retention and storage.")}
            </p>
          </div>

          <SettingsSection title={t("settings.privacy.history", "Local History Retention")}>
            <SettingsRow
              label={t("settings.privacy.enableHistory", "Store transcription history locally")}
              description={t(
                "settings.privacy.enableHistoryDesc",
                "Keep a history of your past dictations on this device. Disabling will stop saving new dictations."
              )}
            >
              <input
                type="checkbox"
                checked={settings.dataRetentionEnabled}
                onChange={(e) => settings.setDataRetentionEnabled(e.target.checked)}
                className="rounded border-border"
              />
            </SettingsRow>

            <SettingsRow
              label={t("settings.privacy.retentionDays", "History retention period")}
              description={t(
                "settings.privacy.retentionDaysDesc",
                "Automatically purge transcriptions older than the specified number of days."
              )}
            >
              <select
                value={settings.transcriptRetentionDays}
                onChange={(e) => settings.setTranscriptRetentionDays(Number(e.target.value))}
                className="text-xs rounded border border-border bg-background p-1"
              >
                <option value={7}>7 days</option>
                <option value={30}>30 days</option>
                <option value={90}>90 days</option>
                <option value={365}>1 year</option>
              </select>
            </SettingsRow>

            <div className="pt-2 flex items-center justify-between border-t border-border/50">
              <div>
                <p className="text-xs font-medium text-foreground">
                  {t("settings.privacy.clearHistory", "Clear all history")}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {t(
                    "settings.privacy.clearHistoryDesc",
                    "Permanently delete all stored dictations from local database."
                  )}
                </p>
              </div>
              <Button
                variant={confirmClearHistory ? "destructive" : "outline"}
                size="sm"
                onClick={() => {
                  if (confirmClearHistory) {
                    void handleClearHistory();
                  } else {
                    setConfirmClearHistory(true);
                  }
                }}
                className="h-8 text-xs"
              >
                <Trash2 size={13} className="mr-1" />
                {confirmClearHistory
                  ? t("common.confirm", "Confirm Delete?")
                  : t("settings.privacy.clearBtn", "Clear History")}
              </Button>
            </div>
          </SettingsSection>
        </div>
      )}

      {/* System Settings */}
      {section === "system" && (
        <div className="space-y-6">
          <div>
            <h3 className="text-lg font-medium text-foreground flex items-center gap-2">
              <Wrench size={18} className="text-primary" />
              {t("settings.system.title", "System")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t(
                "settings.system.description",
                "Input devices, GPU acceleration, and diagnostics."
              )}
            </p>
          </div>

          <SettingsSection title={t("settings.system.audioInput", "Audio Input")}>
            <MicrophoneSettings
              microphoneSelectionMode={settings.microphoneSelectionMode}
              selectedMicDeviceId={settings.selectedMicDeviceId}
              selectedMicDeviceLabel={settings.selectedMicDeviceLabel}
              micWarmHoldSeconds={settings.micWarmHoldSeconds}
              onSelectionModeChange={settings.setMicrophoneSelectionMode}
              onDeviceSelect={settings.setSelectedMicDevice}
              onMicWarmHoldSecondsChange={settings.setMicWarmHoldSeconds}
            />
          </SettingsSection>

          <SettingsSection title={t("settings.system.hardware", "Hardware Acceleration & GPU")}>
            <div className="p-3 rounded-lg border border-border/60 bg-card/40 space-y-2">
              <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                <Cpu size={14} className="text-primary" />
                <span>Detected Graphics Hardware</span>
              </div>
              {gpuInfo && gpuInfo.gpuDevice && gpuInfo.gpuDevice.length > 0 ? (
                <div className="space-y-1">
                  {gpuInfo.gpuDevice.map((dev, idx) => (
                    <div key={idx} className="text-xs text-muted-foreground flex justify-between">
                      <span>{dev.description || "Generic GPU"}</span>
                      {dev.driverVendor && (
                        <span className="text-[11px] opacity-75">{dev.driverVendor}</span>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Standard system display adapter detected.
                </p>
              )}
            </div>
          </SettingsSection>

          <div className="text-center pt-4 text-xs text-muted-foreground/60">
            DhwaniFlow {appVersion ? `v${appVersion}` : ""} · Windows First Desktop Voice Dictation
          </div>
        </div>
      )}

      {/* About Settings */}
      {section === "about" && (
        <div className="space-y-6">
          <div>
            <h3 className="text-lg font-medium text-foreground flex items-center gap-2">
              <Info size={18} className="text-primary" />
              {t("settings.about.title", "About")}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t(
                "settings.about.description",
                "Application version, licensing, and upstream attribution."
              )}
            </p>
          </div>

          <SettingsSection title={t("settings.about.appInfo", "Application Information")}>
            <SettingsRow
              label={t("settings.about.versionLabel", "Version")}
              description={t("settings.about.versionDesc", "Installed DhwaniFlow release")}
            >
              <Badge variant="outline" className="font-mono text-xs">
                {appVersion ? `v${appVersion}` : "v1.11.0"}
              </Badge>
            </SettingsRow>

            <SettingsRow
              label={t("settings.about.licenseLabel", "License")}
              description={t("settings.about.licenseDesc", "Open-source software license")}
            >
              <span>MIT License</span>
            </SettingsRow>

            <SettingsRow
              label={t("settings.about.repoLabel", "Source Repository")}
              description={t("settings.about.repoDesc", "Official GitHub repository")}
            >
              <span>github.com/abhinavtiwary15/DhwaniFlow</span>
            </SettingsRow>
          </SettingsSection>

          <SettingsSection title={t("settings.about.creditsTitle", "Credits & Attribution")}>
            <div className="p-3 rounded-lg border border-border/60 bg-card/40 space-y-2">
              <p className="text-xs text-foreground font-medium">
                Independent Local-First Open-Source Desktop Voice & Computer-Use Agent (MIT)
              </p>
              <p className="text-[11px] text-muted-foreground">
                Powered locally by whisper.cpp and local Vision-Language Models (Ollama / LM Studio).
              </p>
            </div>
          </SettingsSection>
        </div>
      )}
    </div>
  );
}
