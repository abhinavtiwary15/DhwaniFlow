export type TranscriptionErrorCode = string;
export interface MainWindowInputRegion {
  [key: string]: any;
}
export type TranscriptionStatus = "completed" | "failed" | "pending" | "discarded";
export interface TranscriptionItem {
  id: number;
  text: string;
  raw_text?: string | null;
  timestamp: string;
  created_at?: string;
  has_audio?: number;
  audio_duration_ms?: number | null;
  provider?: string | null;
  model?: string | null;
  status: TranscriptionStatus;
  error_message?: string | null;
  error_code?: string | null;
  route_kind?: string | null;
  client_transcription_id?: string;
  cloud_id?: string | null;
  sync_status?: "synced" | "pending" | "error";
  deleted_at?: string | null;
}
export interface DictionaryEntryItem {
  id: number;
  word: string;
  source?: "manual" | "learned";
  created_at: string;
  updated_at: string;
  client_dict_id?: string;
  cloud_id?: string | null;
  sync_status?: "synced" | "pending" | "error";
  deleted_at?: string | null;
  shared_at?: string | null;
  shared_at_dirty?: number;
  fallback_retired?: number;
}
export interface SnippetEntryItem {
  id: number;
  trigger: string;
  replacement: string;
  prefixContext?: string;
  suffixContext?: string;
  caseSensitive?: boolean;
  wordBoundary?: boolean;
  created_at: string;
  updated_at: string;
  client_snippet_id?: string;
  cloud_id?: string | null;
  sync_status?: "synced" | "pending" | "error";
  deleted_at?: string | null;
}
export interface GpuDevice {
  name: string;
  vendor: string;
  type: string;
  driverVersion?: string;
  memoryMb?: number;
}
export interface GpuInfo {
  available: boolean;
  type?: string;
  name?: string;
  vendor?: string;
  memoryMb?: number;
  devices?: GpuDevice[];
  gpuDevice?: Array<{
    description?: string;
    driverVendor?: string;
  }>;
}
export interface FFmpegAvailabilityResult {
  available: boolean;
  path?: string;
}
export interface AudioDiagnosticsResult {
  sampleRate: number;
  channelCount: number;
  activeInputDevice?: string;
  hasAudioInput: boolean;
}
export interface PasteToolsResult {
  platform: "darwin" | "win32" | "linux";
  available: boolean;
  method: string | null;
  requiresPermission: boolean;
  isWayland?: boolean;
  xwaylandAvailable?: boolean;
  terminalAware?: boolean;
  hasNativeBinary?: boolean;
  hasUinput?: boolean;
  hasWtype?: boolean;
  isWlroots?: boolean;
  isCosmic?: boolean;
  wlCopyMissing?: boolean;
  tools?: string[];
  recommendedInstall?: string;
}
export interface AppVersionResult {
  version: string;
  channel?: string;
}
declare global {
  interface Window {
    electronAPI: {
      // Window operations
      hideWindow?: () => Promise<void>;
      showDictationPanel?: () => Promise<void>;
      openSettingsSection?: (section: string) => Promise<{
        success?: boolean;
      } | void>;
      onOpenSettingsSection?: (callback: (section: string) => void) => () => void;
      minimizeWindow?: () => Promise<void>;
      windowMinimize?: () => Promise<void>;
      windowMaximize?: () => Promise<void>;
      windowClose?: () => Promise<void>;
      windowIsMaximized?: () => Promise<boolean>;
      maximizeWindow?: () => Promise<void>;
      closeWindow?: () => Promise<void>;
      isWindowMaximized?: () => Promise<boolean>;
      onMaximizedStatusChanged?: (callback: (maximized: boolean) => void) => () => void;
      getAppVersion?: () => Promise<AppVersionResult | string>;
      getPlatform?: () => "darwin" | "win32" | "linux";
      openExternal?: (url: string) => Promise<void>;
      setMainWindowInputRegions?: (regions: MainWindowInputRegion[]) => Promise<void>;
      setMainWindowInputRegion?: (region: MainWindowInputRegion) => Promise<boolean>;
      onMainWindowVisibilityChanged?: (callback: (visible: boolean) => void) => () => void;
      setMainWindowInteractivity?: (interactive: boolean) => Promise<void>;
      onMainWindowHorizontalDirectionChanged?: (
        callback: (dir: "left" | "right") => void
      ) => () => void;
      getMainWindowHorizontalDirection?: () => Promise<"left" | "right">;
      resizeMainWindow?: (sizeKey: string) => Promise<void>;
      resizeDictationErrorWindowToContent?: (height: number) => Promise<any>;

      // Onboarding
      setOnboardingActive?: (active: boolean) => Promise<boolean>;
      setOnboardingWindowMode?: (mode: string) => Promise<any>;

      // Dictation & Audio

      onToggleDictation?: (callback: () => void) => () => void;
      onToggleCommand?: (callback: (opts?: any) => void) => () => void;
      onStartDictation?: (callback: () => void) => () => void;
      onStopDictation?: (callback: () => void) => () => void;
      onPrepareDictation?: (callback: (options: any) => void) => () => void;
      onCancelDictationPreparation?: (callback: () => void) => () => void;
      onCancelDictation?: (callback: () => void) => () => void;
      onDictationForceStopped?: (callback: (payload: any) => void) => () => void;
      dictationLifecycleStateChanged?: (state: string, inputKind?: string) => void;
      dictationAudioLevelChanged?: (level: number) => void;
      openMicrophoneSettings?: () => Promise<{
        success: boolean;
        error?: string;
      }>;
      openSoundInputSettings?: () => Promise<{
        success: boolean;
        error?: string;
      }>;
      requestMicrophoneAccess?: () => Promise<
        | {
            success: boolean;
            error?: string;
            granted?: boolean;
          }
        | boolean
      >;
      checkMicrophoneAccess?: () => Promise<{
        granted: boolean;
      }>;
      checkAccessibilityPermission?: (prompt?: boolean) => Promise<boolean>;
      openAccessibilitySettings?: () => Promise<{
        success: boolean;
        error?: string;
      }>;
      checkPasteTools?: () => Promise<PasteToolsResult>;

      // Paste, Selection & Clipboard
      pasteText?: (
        text: string,
        options?: any
      ) => Promise<{
        success: boolean;
        pasted?: boolean;
        reason?: string;
      }>;
      writeClipboard?: (text: string) => Promise<{
        success: boolean;
      }>;
      readClipboard?: () => Promise<string>;
      getPasteTools?: () => Promise<PasteToolsResult>;

      // Hotkeys & Push to talk
      registerHotkey?: (hotkey: string) => Promise<boolean>;
      unregisterHotkey?: () => Promise<boolean>;
      getRegisteredHotkey?: () => Promise<string | null>;
      getHotkeyModeInfo?: (key?: string) => Promise<any>;
      getHyprlandConfigStatus?: () => Promise<any>;
      getHotkey?: () => Promise<string>;
      setHotkey?: (hotkey: string) => Promise<boolean>;
      updateHotkey?: (hotkey: string) => Promise<{
        success: boolean;
        message?: string;
      }>;
      onHotkeyFallbackUsed?: (
        callback: (data: { original: string; fallback: string }) => void
      ) => () => void;
      onHotkeyRegistrationFailed?: (callback: (data: { error?: string }) => void) => () => void;
      getActivationMode?: () => Promise<"tap" | "push">;
      notifyActivationModeChanged?: (mode: "tap" | "push") => void;
      onPushToTalkDown?: (callback: () => void) => () => void;
      onPushToTalkUp?: (callback: () => void) => () => void;
      onToggleHotkeyDown?: (callback: () => void) => () => void;
      notifyHotkeyChanged?: (hotkey: string) => Promise<boolean>;
      registerCancelHotkey?: (hotkey?: string) => Promise<boolean>;
      unregisterCancelHotkey?: () => Promise<boolean>;
      onCancelHotkeyPressed?: (callback: () => void) => () => void;
      setHotkeyListeningMode?: (enabled: boolean) => Promise<boolean>;
      registerCommandHotkey?: (hotkey: string) => Promise<{
        success: boolean;
        message?: string;
      }>;
      getCommandModeEnabled?: () => Promise<boolean>;
      setCommandModeEnabled?: (enabled: boolean) => Promise<boolean>;
      getCommandHotkey?: () => Promise<string>;
      executeVoiceCommand?: (transcript: string) => Promise<any>;
      cancelVoiceCommand?: () => Promise<boolean>;
      confirmPendingCommand?: (
        approved: boolean,
        confirmId?: string
      ) => Promise<{ confirmed: boolean }>;
      getCommandHistory?: () => Promise<
        Array<{
          id: number;
          text: string;
          commandId?: string;
          status: string;
          timestamp: number;
        }>
      >;
      clearCommandHistory?: () => Promise<{
        success: boolean;
      }>;
      getCommandKeyterms?: () => Promise<string[]>;
      onCommandOverlayUpdate?: (
        callback: (
          payload: {
            state: string;
            text: string;
            durationMs?: number;
            confirmId?: string;
            commandId?: string;
            params?: Record<string, any>;
          } | null
        ) => void
      ) => () => void;
      onCommandConfirmRequired?: (
        callback: (payload: {
          confirmId: string;
          commandId: string;
          params?: Record<string, any>;
          transcript: string;
          reason?: string;
          label?: string;
        }) => void
      ) => () => void;
      onGlobeKeyPressed?: (callback: () => void) => () => void;
      onGlobeKeyReleased?: (callback: () => void) => () => void;

      // Settings Store
      getSetting?: <T = any>(key: string, defaultValue?: T) => Promise<T>;
      setSetting?: <T = any>(key: string, value: T) => Promise<boolean>;
      getSettings?: () => Promise<Record<string, any>>;
      onSettingsChanged?: (callback: (settings: Record<string, any>) => void) => () => void;
      onSettingUpdated?: (callback: (data: { key: string; value: any }) => void) => () => void;
      getUiLanguage?: () => Promise<string>;
      setUiLanguage?: (language: string) => Promise<boolean>;
      saveUiLanguage?: (language: string) => Promise<boolean>;
      notifyStartMinimizedChanged?: (startMinimized: boolean) => Promise<boolean>;
      onFloatingIconAutoHideChanged?: (callback: (autoHide: boolean) => void) => () => void;

      // Dictionary & Snippets (Local)
      getDictionary?: () => Promise<string[]>;
      setDictionary?: (words: string[]) => Promise<{
        success: boolean;
        added: number;
        removed: number;
      }>;
      applyDictionaryChanges?: (changes: { add?: string[]; remove?: string[] }) => Promise<{
        success: boolean;
        added: number;
        removed: number;
      }>;
      onDictionaryUpdated?: (callback: (words: string[]) => void) => () => void;
      getSnippets?: () => Promise<SnippetEntryItem[]>;
      setSnippets?: (snippets: SnippetEntryItem[]) => Promise<boolean>;
      onSnippetsUpdated?: (callback: (snippets: SnippetEntryItem[]) => void) => () => void;
      exportDictionary?: (format: "json" | "txt") => Promise<string | null>;
      getDictionaryEntries?: () => Promise<string[]>;
      addDictionaryEntries?: (
        entries: Array<{
          word: string;
          definition?: string;
        }>
      ) => Promise<any>;
      deleteDictionaryEntry?: (word: string) => Promise<any>;

      // Transcriptions (Local History)
      saveTranscription?: (
        text: string,
        rawText?: string | null,
        options?: {
          status?: "completed" | "failed" | "discarded";
          errorMessage?: string | null;
          errorCode?: string | null;
          routeKind?: string | null;
          clientTranscriptionId?: string;
          analyticsOccurredAt?: string;
        }
      ) => Promise<{
        success: boolean;
        id?: number;
        transcription?: TranscriptionItem;
      }>;
      getTranscriptions?: (
        limit?: number,
        options?: {
          includeDiscarded?: boolean;
        }
      ) => Promise<TranscriptionItem[]>;
      clearTranscriptions?: (...args: any[]) => Promise<{
        cleared: number;
        success: boolean;
      }>;
      deleteTranscription?: (id: number) => Promise<{
        success: boolean;
      }>;
      getTranscriptionById?: (id: number) => Promise<TranscriptionItem | null>;
      onTranscriptionAdded?: (callback: (item: TranscriptionItem) => void) => () => void;
      onTranscriptionUpdated?: (callback: (item: TranscriptionItem) => void) => () => void;
      onTranscriptionDeleted?: (callback: (payload: { id: number }) => void) => () => void;
      onTranscriptionsCleared?: (callback: () => void) => () => void;
      updateTranscriptionText?: (
        id: number,
        text: string,
        rawText?: string | null
      ) => Promise<boolean>;

      // GPU Info
      getGpuInfo?: () => Promise<GpuInfo>;

      // Media Playback control (during dictation)

      // Local Speech-to-Text
      sttTranscribe?: (
        audioBuffer: ArrayBuffer | Uint8Array,
        options?: {
          requestId?: string;
          language?: string;
          modelId?: string;
          keyterms?: string[];
        }
      ) => Promise<{ text: string }>;
      sttCancel?: (requestId?: string) => Promise<{ cancelled: boolean }>;
      sttGetStatus?: () => Promise<{
        engine: string;
        binaryAvailable: boolean;
        binaryInstallSupported?: boolean;
        modelInstalled: boolean;
        activeModelId: string | null;
        preferredModelId: string;
        queueLength?: number;
        activeRequests?: number;
        defaultLanguage?: string;
      }>;
      sttListModels?: () => Promise<
        Array<{
          id: string;
          name: string;
          sizeLabel: string;
          sizeBytes: number;
          recommended: boolean;
          description: string;
          installed: boolean;
          fileSize: number;
          path: string | null;
        }>
      >;
      sttDownloadModel?: (modelId: string) => Promise<{
        success: boolean;
        modelId?: string;
        error?: string;
      }>;
      sttDeleteModel?: (modelId: string) => Promise<{ success: boolean; modelId: string }>;
      sttInstallBinary?: () => Promise<{
        success: boolean;
        path?: string;
        extractedCount?: number;
        downloadedBytes?: number;
        error?: string;
      }>;
      onSttModelProgress?: (
        callback: (progress: {
          modelId: string;
          downloadedBytes: number;
          totalBytes: number;
          percent: number;
        }) => void
      ) => () => void;

      // Skydive Computer-Use Agent
      agentDiscoverModels?: () => Promise<{
        ollama: { running: boolean; endpoint: string; models: string[]; visionModels: string[] };
        lmstudio: { running: boolean; endpoint: string; models: string[]; visionModels: string[] };
      }>;
      agentRun?: (
        goal:
          | string
          | {
              goal: string;
              executionMode?: "foreground" | "background";
              targetWindow?: { hwnd: string; processName?: string; windowTitle?: string } | null;
            }
      ) => Promise<{
        status: string;
        runId?: string;
        executionMode?: "foreground" | "background";
        summary?: string;
        reason?: string;
        error?: string;
        steps?: number;
        action?: any;
        plan?: Array<{
          id: string;
          index: number;
          title: string;
          status: string;
          attempts?: number;
          error?: string;
        }>;
      }>;
      agentCancel?: (token?: { runId?: string }) => Promise<{ cancelled: boolean }>;
      agentConfirmStep?: (
        approved: boolean,
        token?: { runId?: string; step?: number; actionId?: string }
      ) => Promise<{ ok: boolean }>;
      agentConfirmCloudConsent?: (
        approved: boolean,
        token?: { runId?: string; requestId?: string }
      ) => Promise<{ ok: boolean }>;
      agentSetCloudKey?: (apiKey: string) => Promise<{ ok: boolean; configured: boolean }>;
      agentGetCloudKeyStatus?: () => Promise<{ configured: boolean }>;
      agentGetStatus?: () => Promise<{
        running: boolean;
        activeCount?: number;
        agentMode: "tutor" | "active";
        vlmProvider: string;
        vlmModel: string;
      }>;
      agentHideGuide?: () => Promise<{ ok: boolean }>;
      agentListTasks?: (limit?: number) => Promise<
        Array<{
          runId: string;
          goal: string;
          status: string;
          plan?: Array<{
            id: string;
            index: number;
            title: string;
            status: string;
            attempts?: number;
            error?: string;
          }>;
          startedAt?: number;
          updatedAt?: number;
        }>
      >;
      agentListActiveTasks?: () => Promise<
        Array<{
          runId: string;
          goal: string;
          executionMode: "foreground" | "background";
          targetWindow?: { hwnd: string; processName?: string; windowTitle?: string } | null;
          status: string;
          step: number;
          startedAt: number;
        }>
      >;
      agentListWindows?: () => Promise<
        Array<{
          hwnd: string;
          processName: string;
          windowTitle: string;
        }>
      >;
      onAgentStepUpdate?: (
        callback: (payload: {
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
          [key: string]: any;
        }) => void
      ) => () => void;
      onGuideAnnotationUpdate?: (callback: (payload: any) => void) => () => void;

      // Logging
      getLogLevel?: () => Promise<string>;
      log?: (entry: {
        level: string;
        message: string;
        meta?: any;
        scope?: string;
        source?: string;
      }) => Promise<void>;
      sendDebugLog?: (message: string) => void;
    };
  }
}
