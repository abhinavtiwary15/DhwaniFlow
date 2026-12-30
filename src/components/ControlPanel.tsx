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

const TERMINAL_AGENT_STATUSES = new Set([
  "done",
  "failed",
  "cancelled",
  "blocked",
  "tutor_suggestion",
]);

interface AgentPlanItem {
  id: string;
  index: number;
  title: string;
  status: string;
  attempts?: number;
  error?: string;
}

interface AgentStatusState {
  actionId?: string;
  requestId?: string;
  runId?: string;
  goal?: string;
  executionMode?: "foreground" | "background";
  status?: string;
  message?: string;
  summary?: string;
  error?: string;
  step?: number;
  endpoint?: string;
  provider?: string;
  hasScreenshot?: boolean;
  dataScope?: {
    screenshot?: boolean;
    ocr?: boolean;
    uia?: boolean;
    includesScreenshot?: boolean;
    includesOcr?: boolean;
    includesUia?: boolean;
    windowTitle?: boolean | string;
  };
  recoveryReason?: string;
  recoveryAttempt?: number;
  plan?: AgentPlanItem[];
}

interface ActiveAgentTask extends AgentStatusState {
  runId: string;
  status: string;
  startedAt?: number;
}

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
  const [executionMode, setExecutionMode] = useState<"foreground" | "background">("foreground");
  const [availableWindows, setAvailableWindows] = useState<
    Array<{ hwnd: string; processName: string; windowTitle: string }>
  >([]);
  const [selectedTargetHwnd, setSelectedTargetHwnd] = useState<string>("");
  const [agentStatus, setAgentStatus] = useState<AgentStatusState | null>(null);
  const [agentRunning, setAgentRunning] = useState(false);
  const [activeTasks, setActiveTasks] = useState<Record<string, ActiveAgentTask>>({});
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
    window.electronAPI
      ?.agentListActiveTasks?.()
      .then((tasks) => {
        if (!Array.isArray(tasks) || tasks.length === 0) return;
        setActiveTasks((prev) => {
          const next = { ...prev };
          for (const task of tasks) {
            if (task?.runId) {
              next[task.runId] = { ...next[task.runId], ...task };
            }
          }
          return next;
        });
        const activeFg = tasks.find((task) => task?.executionMode !== "background");
        if (activeFg) {
          setAgentRunning(true);
        }
      })
      .catch(() => {});
  }, []);

  const refreshBackgroundWindows = useCallback(() => {
    window.electronAPI
      ?.agentListWindows?.()
      .then((windows) => {
        if (Array.isArray(windows)) {
          setAvailableWindows(windows);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (executionMode === "background") {
      refreshBackgroundWindows();
    }
  }, [executionMode, refreshBackgroundWindows]);

  useEffect(() => {
    const dispose = window.electronAPI?.onAgentStepUpdate?.((payload) => {
      const isTerminal = TERMINAL_AGENT_STATUSES.has(payload?.status);
      if (payload?.runId) {
        setActiveTasks((prev) => {
          const next = { ...prev };
          if (isTerminal) {
            delete next[payload.runId];
          } else {
            next[payload.runId] = {
              ...next[payload.runId],
              ...payload,
            };
          }
          return next;
        });
      }

      if (payload?.executionMode !== "background") {
        setAgentStatus(payload);
        if (isTerminal) {
          setAgentRunning(false);
        }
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
    const trimmedGoal = agentGoal.trim();
    if (!trimmedGoal) return;
    if (executionMode === "foreground" && agentRunning) return;

    const mode = executionMode;
    if (mode === "foreground") {
      setAgentRunning(true);
      setAgentStatus({
        status: "starting",
        executionMode: "foreground",
        goal: trimmedGoal,
        message: "Starting Skydive agent...",
      });
    } else {
      setAgentGoal("");
    }

    try {
      const selectedTargetWindow =
        mode === "background" && selectedTargetHwnd
          ? availableWindows.find((w) => w.hwnd === selectedTargetHwnd) || null
          : null;
      const res = await window.electronAPI?.agentRun?.({
        goal: trimmedGoal,
        executionMode: mode,
        ...(selectedTargetWindow ? { targetWindow: selectedTargetWindow } : {}),
      });
      if (res) {
        if (res.runId && TERMINAL_AGENT_STATUSES.has(res.status)) {
          setActiveTasks((prev) => {
            const next = { ...prev };
            delete next[res.runId!];
            return next;
          });
        }
        if (mode === "foreground") {
          setAgentStatus({
            runId: res.runId,
            executionMode: res.executionMode || "foreground",
            status: res.status,
            summary: res.summary,
            error: res.error || res.reason,
            step: res.steps,
            plan: res.plan,
          });
        } else if (res.status === "failed" || res.status === "blocked") {
          toast({
            title: "Background task failed",
            description: res.error || res.reason || "Task failed",
            variant: "destructive",
          });
        }
      }
    } catch (err: any) {
      if (mode === "foreground") {
        setAgentStatus({ status: "failed", error: err?.message || "Agent failed" });
      } else {
        toast({
          title: "Background task failed",
          description: err?.message || "Agent failed",
          variant: "destructive",
        });
      }
    } finally {
      if (mode === "foreground") {
        setAgentRunning(false);
      }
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
                    aria-label="Execution mode"
                    className="flex items-center rounded-lg border border-border/60 bg-background/60 p-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={() => setExecutionMode("foreground")}
                      title="Run in foreground (controls mouse/keyboard)"
                      className={`rounded-md px-2 py-1 font-medium transition-colors ${
                        executionMode === "foreground"
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      Foreground
                    </button>
                    <button
                      type="button"
                      onClick={() => setExecutionMode("background")}
                      title="Run in background (isolated window, no mouse/keyboard lock)"
                      className={`rounded-md px-2 py-1 font-medium transition-colors ${
                        executionMode === "background"
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      Background
                    </button>
                  </div>
                  {executionMode === "background" && (
                    <div className="flex items-center gap-1">
                      <select
                        aria-label="Target window"
                        value={selectedTargetHwnd}
                        onChange={(e) => setSelectedTargetHwnd(e.target.value)}
                        className="h-7 max-w-[180px] rounded-lg border border-border/60 bg-background/80 px-2 text-[11px] text-foreground focus:outline-none"
                      >
                        <option value="">Auto-bind (confirm first)</option>
                        {availableWindows.map((win) => (
                          <option key={win.hwnd} value={win.hwnd}>
                            {win.windowTitle} ({win.processName || win.hwnd})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={refreshBackgroundWindows}
                        title="Refresh target windows"
                        className="h-7 rounded-lg border border-border/60 bg-background/80 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        ↻
                      </button>
                    </div>
                  )}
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
                    disabled={
                      isMicProcessing ||
                      isMicPreparing ||
                      (voiceMode === "agent" && executionMode === "foreground" && agentRunning)
                    }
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
                  {executionMode === "foreground" && agentRunning ? (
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
                      {executionMode === "background" ? "Run Bg" : "Run"}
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
                            provider{" "}
                            <span className="font-semibold text-foreground">
                              {agentStatus.provider && agentStatus.provider !== "none"
                                ? agentStatus.provider
                                : "custom"}
                            </span>{" "}
                            at{" "}
                            <span className="font-mono text-foreground">
                              {agentStatus.endpoint || "configured cloud AI"}
                            </span>
                            ?
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                            <span className="font-medium text-foreground">Data scope:</span>
                            {(agentStatus.dataScope?.includesScreenshot ??
                              agentStatus.dataScope?.screenshot ??
                              agentStatus.hasScreenshot !== false) && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-foreground">
                                Screenshot
                              </span>
                            )}
                            {(agentStatus.dataScope?.includesOcr ??
                              agentStatus.dataScope?.ocr ??
                              true) && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-foreground">
                                OCR
                              </span>
                            )}
                            {(agentStatus.dataScope?.includesUia ??
                              agentStatus.dataScope?.uia ??
                              true) && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-foreground">
                                UIA
                              </span>
                            )}
                            {agentStatus.dataScope?.windowTitle !== false && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-foreground">
                                Window Title
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void window.electronAPI?.agentConfirmCloudConsent?.(true, {
                              runId: agentStatus.runId,
                              requestId: agentStatus.requestId,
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
                              requestId: agentStatus.requestId,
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
                                actionId: agentStatus.actionId,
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
                                actionId: agentStatus.actionId,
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
                {Object.keys(activeTasks).length > 0 && (
                  <div className="mt-2 rounded-lg border border-border/60 bg-card/40 px-3 py-2 text-[11px]">
                    <div className="mb-1.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                      <span>Active Tasks ({Object.keys(activeTasks).length})</span>
                    </div>
                    <ul className="space-y-1.5">
                      {Object.values(activeTasks).map((task) => {
                        const isBg = task.executionMode === "background";
                        return (
                          <li
                            key={task.runId}
                            className="flex items-center justify-between gap-2 rounded-md border border-border/40 bg-background/50 px-2.5 py-1.5"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    isBg
                                      ? "bg-blue-500/15 text-blue-500"
                                      : "bg-primary/15 text-primary"
                                  }`}
                                >
                                  {isBg ? "Background" : "Foreground"}
                                </span>
                                <span className="font-mono text-[10px] text-muted-foreground">
                                  [{task.status}]
                                  {typeof task.step === "number" ? ` step ${task.step}` : ""}
                                </span>
                                <span className="truncate text-foreground">
                                  {task.goal || task.message || task.runId}
                                </span>
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {isBg && task.status === "confirm_required" && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void window.electronAPI?.agentConfirmStep?.(true, {
                                        runId: task.runId,
                                        actionId: task.actionId,
                                        step: task.step,
                                      })
                                    }
                                    className="rounded bg-primary px-2 py-0.5 text-[10px] font-medium text-primary-foreground"
                                  >
                                    Approve
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void window.electronAPI?.agentConfirmStep?.(false, {
                                        runId: task.runId,
                                        actionId: task.actionId,
                                        step: task.step,
                                      })
                                    }
                                    className="rounded bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground"
                                  >
                                    Decline
                                  </button>
                                </>
                              )}
                              {isBg && task.status === "cloud_consent_required" && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void window.electronAPI?.agentConfirmCloudConsent?.(true, {
                                        runId: task.runId,
                                        requestId: task.requestId,
                                      })
                                    }
                                    className="rounded bg-primary px-2 py-0.5 text-[10px] font-medium text-primary-foreground"
                                  >
                                    Approve
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void window.electronAPI?.agentConfirmCloudConsent?.(false, {
                                        runId: task.runId,
                                        requestId: task.requestId,
                                      })
                                    }
                                    className="rounded bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground"
                                  >
                                    Decline
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  void window.electronAPI?.agentCancel?.({ runId: task.runId })
                                }
                                className="rounded bg-destructive/15 px-2 py-0.5 text-[10px] font-medium text-destructive hover:bg-destructive/25"
                              >
                                Cancel
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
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
