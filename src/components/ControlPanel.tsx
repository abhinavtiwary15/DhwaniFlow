import React, { useState, useEffect, useCallback, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useHotkey } from "../hooks/useHotkey";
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
  const [agentStatus, setAgentStatus] = useState<{
    runId?: string;
    status?: string;
    message?: string;
    summary?: string;
    error?: string;
    step?: number;
  } | null>(null);
  const [agentRunning, setAgentRunning] = useState(false);

  const hotkey = useHotkey();

  useEffect(() => {
    const dispose = window.electronAPI?.onAgentStepUpdate?.((payload) => {
      setAgentStatus(payload);
      if (["done", "failed", "cancelled", "blocked", "tutor_suggestion"].includes(payload?.status)) {
        setAgentRunning(false);
      }
    });
    return () => dispose?.();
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
          status: res.status,
          summary: res.summary,
          error: res.error || res.reason,
          step: res.steps,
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
                {agentStatus && (
                  <div className="mt-2 flex items-center justify-between rounded-lg border border-border/50 bg-card/30 px-3 py-1.5 text-[11px] text-muted-foreground">
                    <span>
                      [{agentStatus.status}]{" "}
                      {agentStatus.message || agentStatus.summary || agentStatus.error || ""}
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
