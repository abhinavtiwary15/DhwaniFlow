import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Download, Check, Cpu, AlertTriangle } from "../icons";
import OnboardingShell from "./OnboardingShell";
import { Button } from "../ui/button";
import { useSettingsStore } from "../../stores/settingsStore";
import { SPEECH_LANGUAGES } from "./speechLanguages";
import type { OnboardingProgressState } from "./flow";

interface LocalSetupStepProps {
  onBack: () => void;
  onContinue: () => void;
  progress: OnboardingProgressState;
}

interface WhisperModelInfo {
  id: string;
  name: string;
  sizeLabel: string;
  recommended: boolean;
  description: string;
  installed: boolean;
}

export default function LocalSetupStep({
  onBack,
  onContinue,
  progress,
}: LocalSetupStepProps) {
  const { t } = useTranslation();
  const speechLanguage = useSettingsStore((s) => s.speechLanguage);
  const setSpeechLanguage = useSettingsStore((s) => s.setSpeechLanguage);
  const whisperModel = useSettingsStore((s) => s.whisperModel);
  const setWhisperModel = useSettingsStore((s) => s.setWhisperModel);

  const [models, setModels] = useState<WhisperModelInfo[]>([]);
  const [binaryAvailable, setBinaryAvailable] = useState<boolean>(true);
  const [binaryInstallSupported, setBinaryInstallSupported] = useState<boolean>(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadPercent, setDownloadPercent] = useState<number>(0);
  const [feedback, setFeedback] = useState<{ status: "success" | "error"; message: string } | null>(
    null
  );

  const refreshStatus = async () => {
    try {
      const [status, list] = await Promise.all([
        window.electronAPI?.sttGetStatus?.(),
        window.electronAPI?.sttListModels?.(),
      ]);
      if (status) {
        setBinaryAvailable(Boolean(status.binaryAvailable));
        setBinaryInstallSupported(Boolean(status.binaryInstallSupported));
      }
      if (Array.isArray(list)) {
        setModels(list);
      }
    } catch {}
  };

  useEffect(() => {
    void refreshStatus();
    const dispose = window.electronAPI?.onSttModelProgress?.((p) => {
      if (p?.modelId === downloadingId) {
        setDownloadPercent(p.percent || 0);
      }
    });
    return () => dispose?.();
  }, [downloadingId]);

  const handleInstallBinary = async () => {
    setDownloadingId("__binary__");
    setDownloadPercent(0);
    setFeedback(null);
    try {
      const res = await window.electronAPI?.sttInstallBinary?.();
      if (res?.success) {
        setFeedback({ status: "success", message: "Speech engine installed locally." });
        await refreshStatus();
      } else {
        setFeedback({ status: "error", message: res?.error || "Speech engine install failed." });
      }
    } catch (err: any) {
      setFeedback({ status: "error", message: err?.message || "Speech engine install failed." });
    } finally {
      setDownloadingId(null);
    }
  };

  const handleDownload = async (modelId: string) => {
    setDownloadingId(modelId);
    setDownloadPercent(0);
    setFeedback(null);
    try {
      const res = await window.electronAPI?.sttDownloadModel?.(modelId);
      if (res?.success) {
        setWhisperModel(modelId);
        setFeedback({ status: "success", message: `Model ${modelId} installed locally.` });
        await refreshStatus();
      } else {
        setFeedback({ status: "error", message: res?.error || "Download failed." });
      }
    } catch (err: any) {
      setFeedback({ status: "error", message: err?.message || "Download failed." });
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <OnboardingShell
      onBack={onBack}
      onContinue={onContinue}
      continueLabel={t("common.continue", "Continue")}
      progress={progress}
    >
      <div className="space-y-4">
        <div>
          <h2 className="text-xl font-semibold text-foreground flex items-center gap-2">
            <Cpu size={20} className="text-primary" />
            {t("onboarding.local.title", "Local Speech Setup")}
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {t(
              "onboarding.local.subtitle",
              "100% offline speech recognition with whisper.cpp. No API keys or accounts required."
            )}
          </p>
        </div>

        {!binaryAvailable && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-300 flex items-center justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle size={14} className="shrink-0 mt-0.5" />
              <span>
                Speech engine binary was not found locally. Install it to enable offline dictation.
              </span>
            </div>
            {binaryInstallSupported && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={downloadingId !== null}
                onClick={handleInstallBinary}
                className="shrink-0 h-7 text-[11px] border-amber-400/50 text-amber-200 hover:bg-amber-500/20"
              >
                {downloadingId === "__binary__" ? `${downloadPercent}%` : "Install (~9 MB)"}
              </Button>
            )}
          </div>
        )}

        <div className="space-y-2">
          <label className="text-xs font-medium text-foreground">
            {t("onboarding.local.modelLabel", "Local Whisper Model")}
          </label>
          <div className="space-y-2 max-h-44 overflow-y-auto pr-1">
            {models.map((m) => {
              const selected = whisperModel === m.id;
              const isDownloading = downloadingId === m.id;
              return (
                <div
                  key={m.id}
                  onClick={() => m.installed && setWhisperModel(m.id)}
                  className={`flex items-center justify-between gap-2 rounded-lg border p-2.5 text-xs transition-colors ${
                    selected
                      ? "border-primary bg-primary/10"
                      : "border-border bg-card/50 hover:bg-card"
                  } ${m.installed ? "cursor-pointer" : ""}`}
                >
                  <div className="min-w-0">
                    <div className="font-medium text-foreground flex items-center gap-1.5">
                      <span>{m.name}</span>
                      <span className="text-[11px] text-muted-foreground">({m.sizeLabel})</span>
                    </div>
                    <p className="text-[11px] text-muted-foreground truncate">{m.description}</p>
                  </div>
                  <div className="shrink-0">
                    {m.installed ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400">
                        <Check size={13} />
                        {selected ? "Active" : "Installed"}
                      </span>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={Boolean(downloadingId)}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDownload(m.id);
                        }}
                        className="h-7 text-[11px]"
                      >
                        <Download size={12} className="mr-1" />
                        {isDownloading ? `${downloadPercent}%` : "Download"}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="local-speech-lang" className="text-xs font-medium text-foreground">
            {t("onboarding.local.languageLabel", "Speech Language")}
          </label>
          <select
            id="local-speech-lang"
            value={speechLanguage || "auto"}
            onChange={(e) => setSpeechLanguage(e.target.value)}
            className="w-full h-9 rounded-md border border-border bg-background px-3 text-xs text-foreground"
          >
            {SPEECH_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {lang.label}
              </option>
            ))}
          </select>
        </div>

        {feedback && (
          <p
            className={`text-xs ${
              feedback.status === "success" ? "text-emerald-400" : "text-destructive"
            }`}
          >
            {feedback.message}
          </p>
        )}
      </div>
    </OnboardingShell>
  );
}
