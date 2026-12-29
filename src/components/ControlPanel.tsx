import React, { useState, useEffect, useCallback, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { Mic, Square, AlertTriangle } from "./icons";
import { useHotkey } from "../hooks/useHotkey";
import { useAudioRecording } from "../hooks/useAudioRecording";
import { useToast } from "./ui/useToast";
import {
  useTranscriptions,
  initializeTranscriptions,
  removeTranscription as removeFromStore,
  clearTranscriptions as clearStore,
} from "../stores/transcriptionStore";
import ControlPanelSidebar, { type ControlPanelView } from "./ControlPanelSidebar";
import ControlPanelTopBar from "./ControlPanelTopBar";
import HistoryView from "./HistoryView";
import SettingsModal from "./SettingsModal";
import CommandSearch from "./CommandSearch";

const DictionaryView = React.lazy(() => import("./DictionaryView"));

interface ControlPanelProps {
  initialSettingsSection?: string;
}

export default function ControlPanel({ initialSettingsSection }: ControlPanelProps = {}) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const history = useTranscriptions();
  const [activeTab, setActiveTab] = useState<ControlPanelView>("home");
  const [showSettings, setShowSettings] = useState(!!initialSettingsSection);
  const [settingsSection, setSettingsSection] = useState<string | undefined>(
    initialSettingsSection
  );
  const [showCommandSearch, setShowCommandSearch] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [showDiscarded, setShowDiscarded] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [agentGoal, setAgentGoal] = useState("");
  const [voiceMode, setVoiceMode] = useState<"dictation" | "agent">("agent");
  const [agentStatus, setAgentStatus] = useState<{
    runId?: string;
    status?: string;
    message?: string;
    summary?: string;
    error?: string;
    step?: number;
    endpoint?: string;
    hasScreenshot?: boolean;
    recoveryReason?: string;
    recoveryAttempt?: number;
    plan?: Array<{
      id: string;
      index: number;
      title: string;
      status: string;
      attempts?: number;
      error?: string;
    }>;
  } | null>(null);
  const [agentRunning, setAgentRunning] = useState(false);
  const [pendingCommand, setPendingCommand] = useState<{
    confirmId: string;
    commandId: string;
    params?: Record<string, any>;
    transcript: string;
    reason?: string;
    label?: string;
  } | null>(null);

  const hotkey = useHotkey();
  const {
    isRecording: isMicRecording,
    isProcessing: isMicProcessing,
    isPreparing: isMicPreparing,
    toggleListening,
  } = useAudioRecording(toast, {
    voiceDestination: voiceMode,
    registerGlobalHotkeys: false,
    onAgentTranscript: (spokenGoal) => {
      setAgentGoal(spokenGoal);
      setAgentRunning(true);
      setAgentStatus({ status: "starting", message: "Starting Skydive agent..." });
    },
  });

  useEffect(() => {
    const dispose = window.electronAPI?.onAgentStepUpdate?.((payload) => {
      setAgentStatus(payload);
      if (["done", "failed", "cancelled", "blocked", "tutor_suggestion"].includes(payload?.status)) {
        setAgentRunning(false);
      }
    });
    return () => dispose?.();
  }, []);

  useEffect(() => {
    const disposeConfirm = window.electronAPI?.onCommandConfirmRequired?.((payload) => {
      setPendingCommand(payload);
    });
    const disposeOverlay = window.electronAPI?.onCommandOverlayUpdate?.((payload) => {
      if (!payload || ["cancelled", "executed", "failed", "blocked"].includes(payload.state)) {
        setPendingCommand(null);
      }
    });
    return () => {
      disposeConfirm?.();
      disposeOverlay?.();
    };
  }, []);

  const handleRunAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agentGoal.trim() || agentRunning) return;
    setAgentRunning(true);
    setAgentStatus({ status: "starting", message: "Starting Skydive agent..." });
    try {
      const res = await window.electronAPI?.agentRun?.(agentGoal.trim());
      if (res) {
        setAgentStatus({
          runId: res.runId,
          status: res.status,
          summary: res.summary,
          error: res.error || res.reason,
          step: res.steps,
          plan: res.plan,
        });
      }
    } catch (err: any) {
      setAgentStatus({ status: "failed", error: err?.message || "Agent failed" });
    } finally {
      setAgentRunning(false);
    }
  };

  useEffect(() => {
    setIsLoading(true);
    initializeTranscriptions()
      .catch(() => {})
      .finally(() => setIsLoading(false));
  }, []);

  // Global hotkey for Command Search (Cmd+K / Ctrl+K)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowCommandSearch((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const copyToClipboard = useCallback(
    (text: string) => {
      if (window.electronAPI?.writeClipboard) {
        window.electronAPI.writeClipboard(text);
      } else {
        navigator.clipboard.writeText(text);
      }
      toast({
        title: t("controlPanel.copied", "Copied to clipboard"),
      });
    },
    [toast, t]
  );

  const deleteTranscription = useCallback(async (id: number) => {
    removeFromStore(id);
    if (window.electronAPI?.deleteTranscription) {
      await window.electronAPI.deleteTranscription(id);
    }
  }, []);

  const clearAllTranscriptions = useCallback(async () => {
    clearStore();
    if (window.electronAPI?.clearTranscriptions) {
      await window.electronAPI.clearTranscriptions();
    }
    toast({
      title: t("controlPanel.cleared", "All transcriptions cleared"),
    });
  }, [toast, t]);

  const openSettings = useCallback((section?: string) => {
    setSettingsSection(section);
    setShowSettings(true);
  }, []);
  useEffect(() => window.electronAPI?.onOpenSettingsSection?.(openSettings), [openSettings]);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background select-none">
      {/* Sidebar */}
      {!sidebarCollapsed && (
        <ControlPanelSidebar
          activeView={activeTab}
          onViewChange={setActiveTab}
          onOpenSettings={() => openSettings("general")}
        />
      )}

      {/* Main Content Area */}
      <div className="flex flex-1 flex-col min-w-0 overflow-hidden">
        <ControlPanelTopBar
          title={
            activeTab === "home" ? t("sidebar.home", "Home") : t("sidebar.dictionary", "Dictionary")
          }
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={() => setSidebarCollapsed(!sidebarCollapsed)}
          onOpenSearch={() => setShowCommandSearch(true)}
          isSidePanelLayout={false}
          onExitSidePanel={() => {}}
        />

        <main className="flex-1 overflow-y-auto">
          {activeTab === "home" && (
            <>
              <div className="px-6 pt-4 pb-2">
                <form
                  onSubmit={(e) => void handleRunAgent(e)}
                  className="flex items-center gap-2 rounded-xl border border-border/70 bg-card/50 p-2"
                >
                  <input
                    type="text"
                    value={agentGoal}
                    onChange={(e) => setAgentGoal(e.target.value)}
                    placeholder="Ask Skydive Agent to do something on screen (local VLM + UIA)..."
                    className="flex-1 bg-transparent px-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                  />
                  <div
                    role="group"
                    aria-label="Voice destination"
                    className="flex items-center rounded-lg border border-border/60 bg-background/60 p-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={() => setVoiceMode("dictation")}
                      className={`rounded-md px-2 py-1 font-medium transition-colors ${
                        voiceMode === "dictation"
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      Dictate
                    </button>
                    <button
                      type="button"
                      onClick={() => setVoiceMode("agent")}
                      className={`rounded-md px-2 py-1 font-medium transition-colors ${
                        voiceMode === "agent"
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      Agent
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={isMicProcessing || isMicPreparing || (voiceMode === "agent" && agentRunning)}
                    onClick={() => void toggleListening(voiceMode)}
                    className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                      isMicRecording
                        ? "border-destructive/60 bg-destructive/15 text-destructive"
                        : "border-border/70 bg-background/80 text-foreground hover:bg-muted"
                    }`}
                  >
                    {isMicRecording ? (
                      <>
                        <Square className="h-3 w-3 fill-current" />
                        Stop Mic
                      </>
                    ) : (
                      <>
                        <Mic className="h-3 w-3" />
                        {isMicProcessing
                          ? "Transcribing..."
                          : voiceMode === "agent"
                            ? "Speak Goal"
                            : "Dictate"}
                      </>
                    )}
                  </button>
                  {agentRunning ? (
                    <button
                      type="button"
                      onClick={() =>
                        void window.electronAPI?.agentCancel?.(
                          agentStatus?.runId ? { runId: agentStatus.runId } : undefined
                        )
                      }
                      className="rounded-lg bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground"
                    >
                      Stop (Esc)
                    </button>
                  ) : (
                    <button
                      type="submit"
                      disabled={!agentGoal.trim()}
                      className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
                    >
                      Run
                    </button>
                  )}
                </form>
                {pendingCommand && (
                  <div className="mt-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                        <div className="space-y-0.5">
                          <div className="font-semibold text-foreground">
                            Confirm Voice Command:{" "}
                            <span className="font-mono">
                              {pendingCommand.label || pendingCommand.commandId}
                            </span>
                          </div>
                          <p className="text-[11px] text-muted-foreground">
                            Heard: &ldquo;{pendingCommand.transcript}&rdquo;
                            {pendingCommand.reason ? ` (${pendingCommand.reason})` : ""}
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1.5">
                        <button
                          type="button"
                          onClick={async () => {
                            const id = pendingCommand.confirmId;
                            setPendingCommand(null);
                            await window.electronAPI?.confirmPendingCommand?.(true, id);
                          }}
                          className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground"
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const id = pendingCommand.confirmId;
                            setPendingCommand(null);
                            await window.electronAPI?.confirmPendingCommand?.(false, id);
                          }}
                          className="rounded-md bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {agentStatus && agentStatus.status === "cloud_consent_required" && (
                  <div className="mt-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                        <div className="space-y-1">
                          <div className="font-semibold text-foreground">
                            Cloud AI Consent Required
                          </div>
                          <p className="text-[11px] text-muted-foreground">
                            Local VLM is unavailable. Approve sending this task to external
                            endpoint{" "}
                            <span className="font-mono text-foreground">
                              {agentStatus.endpoint || "configured cloud AI"}
                            </span>
                            ?
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            {agentStatus.hasScreenshot !== false
                              ? "Notice: A screen screenshot and UI context will be transmitted externally for this task only."
                              : "Notice: Task context will be transmitted externally for this task only."}
                          </p>
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void window.electronAPI?.agentConfirmCloudConsent?.(true, {
                              runId: agentStatus.runId,
                            })
                          }
                          className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void window.electronAPI?.agentConfirmCloudConsent?.(false, {
                              runId: agentStatus.runId,
                            })
                          }
                          className="rounded-md bg-muted px-2.5 py-1 text-[11px] font-medium text-foreground"
                        >
                          Decline
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {agentStatus && agentStatus.status !== "cloud_consent_required" && (
                  <div className="mt-2 rounded-lg border border-border/50 bg-card/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5">
                        {agentStatus.status === "recovering" && (
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-500">
                            recovering
                            {agentStatus.recoveryAttempt ? ` #${agentStatus.recoveryAttempt}` : ""}
                          </span>
                        )}
                        <span>
                          [{agentStatus.status}]{" "}
                          {agentStatus.message ||
                            agentStatus.recoveryReason ||
                            agentStatus.summary ||
                            agentStatus.error ||
                            ""}
                        </span>
                      </span>
                      {agentStatus.status === "confirm_required" && (
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              void window.electronAPI?.agentConfirmStep?.(true, {
                                runId: agentStatus.runId,
                                step: agentStatus.step,
                              })
                            }
                            className="rounded bg-primary px-2 py-0.5 text-[11px] text-primary-foreground"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void window.electronAPI?.agentConfirmStep?.(false, {
                                runId: agentStatus.runId,
                                step: agentStatus.step,
                              })
                            }
                            className="rounded bg-muted px-2 py-0.5 text-[11px] text-foreground"
                          >
                            Decline
                          </button>
                        </div>
                      )}
                      {agentStatus.status === "tutor_suggestion" && (
                        <button
                          type="button"
                          onClick={() => void (window.electronAPI as any)?.agentHideGuide?.()}
                          className="rounded bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted/80"
                        >
                          Clear Guide
                        </button>
                      )}
                    </div>
                    {Array.isArray(agentStatus.plan) && agentStatus.plan.length > 0 && (
                      <ul className="mt-1.5 space-y-0.5 border-t border-border/40 pt-1.5">
                        {agentStatus.plan.map((p) => {
                          const marker =
                            p.status === "done"
                              ? "[x]"
                              : p.status === "in_progress"
                                ? "[>]"
                                : p.status === "failed"
                                  ? "[!]"
                                  : "[ ]";
                          return (
                            <li
                              key={p.id}
                              className="flex items-center gap-1.5 text-[10px] text-muted-foreground"
                            >
                              <span className="font-mono">{marker}</span>
                              <span
                                className={
                                  p.status === "done"
                                    ? "line-through opacity-70"
                                    : p.status === "in_progress"
                                      ? "font-medium text-foreground"
                                      : p.status === "failed"
                                        ? "text-destructive"
                                        : ""
                                }
                              >
                                {p.title}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>
              <HistoryView
              history={history}
              isLoading={isLoading}
              hotkey={hotkey.hotkey || "Control+Space"}
              copyToClipboard={copyToClipboard}
              deleteTranscription={deleteTranscription}
              clearAllTranscriptions={clearAllTranscriptions}
              onOpenSettings={openSettings}
                showDiscarded={showDiscarded}
                onToggleDiscarded={() => setShowDiscarded(!showDiscarded)}
              />
            </>
          )}

          {activeTab === "dictionary" && (
            <Suspense
              fallback={
                <div className="p-8 text-xs text-muted-foreground">
                  {t("common.loading", "Loading...")}
                </div>
              }
            >
              <DictionaryView />
            </Suspense>
          )}
        </main>
      </div>

      {/* Modals */}
      <SettingsModal
        open={showSettings}
        onOpenChange={setShowSettings}
        initialSection={settingsSection}
      />

      <CommandSearch
        open={showCommandSearch}
        onOpenChange={setShowCommandSearch}
        onNavigate={(view) => setActiveTab(view)}
        onOpenSettings={openSettings}
      />
    </div>
  );
}
