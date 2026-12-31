import path from "node:path";
import { IPC } from "../../shared/ipc-channels";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { exactly } from "../../shared/testing/error-code.test-support";
import { resolveRuntimeProfile } from "../base/identity/runtime-profile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  const state: any = {
    storage: {
      profile: { kind: "test", isolationRoot: "C:/isolation" },
      dataRoot: "C:/data",
      files: { contentManifest: "C:/data/content-manifest.json", mcp: "C:/data/mcp.json" },
    },
    generalSettings: {
      language: "zh-CN",
      asrLanguage: "zh-CN",
      uiIcon: "default",
      screenshotHotkey: "Alt+Shift+S",
      musicEnabled: false,
      toastSoundEnabled: true,
      plugins: {},
    },
    modelSettings: {},
    chatWindow: null as any,
    settingsWindow: null as any,
    iconPathFn: null as any,
    modelChangedCb: null as any,
    resources: new Map<string, any>(),
    lockResult: true,
    onlineEntry: undefined as any,
    defaultMemory: null as any,
    controlledMemory: null as any,
    admissionMode: undefined as any,
    vectorReady: false,
  };
  state.app = {
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn(),
    quit: vi.fn(),
    getPath: vi.fn((name: string) => `C:/app/${name}`),
    getAppPath: vi.fn(() => "C:/app"),
    hasSingleInstanceLock: vi.fn(() => state.lockResult),
    getVersion: vi.fn(() => "1.2.3"),
    commandLine: { hasSwitch: vi.fn(() => false) },
  };
  state.dialog = { showMessageBox: vi.fn(), showSaveDialog: vi.fn(), showOpenDialog: vi.fn() };
  state.globalShortcut = { register: vi.fn(() => true), unregister: vi.fn() };
  state.powerMonitor = { on: vi.fn(), removeListener: vi.fn() };
  state.screen = { getDisplayMatching: vi.fn(), getCursorScreenPoint: vi.fn() };
  state.shell = { openPath: vi.fn(), showItemInFolder: vi.fn() };
  state.autoUpdater = {};
  state.readiness = { phase: "readiness" };
  state.activation = { phase: "activation" };
  state.shutdown = {
    register: vi.fn((resource: any) => state.resources.set(resource.id, resource)),
    registerEmergencyFlush: vi.fn(),
    requestControlledShutdown: vi.fn(),
    isStopping: vi.fn(() => false),
  };
  state.ipcScope = { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), dispose: vi.fn() };
  state.lifecyclePublisher = { publishToolFinished: vi.fn(async () => {}) };
  state.pendingLifecycle = { disposeAll: vi.fn() };
  state.transcriptStore = { kind: "transcript-store" };
  state.windowManager = { kind: "window-manager" };
  state.tray = { kind: "tray" };
  state.llmClient = { kind: "llm" };
  state.embedding = { getStickerEmbeddingIndex: vi.fn(), scheduleStartupRefreshes: vi.fn() };
  state.social = { scheduler: { kind: "scheduler" }, store: { kind: "social-store" } };
  state.proactive = {
    initializeProactiveChatService: vi.fn(),
    initializeProactiveTrigger: vi.fn(),
    close: vi.fn(),
    proactiveConversationLifecycle: { kind: "proactive-lifecycle" },
  };
  state.agentRuntime = { kind: "agent-runtime", buildOptions: vi.fn(), onRunFinished: vi.fn() };
  state.sideIngress = { startSide: vi.fn() };
  state.pluginManager = { kind: "plugin-manager", publishHostEvent: vi.fn(), isRunning: vi.fn(), stop: vi.fn(async () => {}) };
  state.pluginV2 = {
    stateStore: { get: vi.fn(() => undefined), isToolGranted: vi.fn(() => false) },
    status: vi.fn(() => "disabled"),
    collectTurnPluginContext: vi.fn(async () => "[v2 context]"),
    onContextChanged: vi.fn(),
    stopAll: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
  state.scheduler = { store: {}, engine: { refreshPluginTasks: vi.fn() } };
  state.channels = { kind: "channels" };
  state.browserService = { kind: "browser-service" };
  state.desktopAsr = { dispose: vi.fn(), cancelAll: vi.fn() };
  state.workspaceFiles = { confirmBeforeShutdown: vi.fn(async () => true) };
  state.screenshot = { prewarm: vi.fn() };
  state.update = { install: vi.fn() };
  state.settingsDispose = vi.fn();
  state.shellResult = { windowManager: state.windowManager, ipc: state.ipcScope, tray: state.tray };
  state.coreResult = { services: { screenshot: state.screenshot, proactive: state.proactive, embedding: state.embedding, update: state.update }, channels: state.channels, scheduler: state.scheduler, shell: state.shellResult };
  state.backgroundResult = { kind: "background" };
  state.prepareDeps = null as any;
  state.shellDeps = null as any;
  state.coreDeps = null as any;
  state.backgroundDeps = null as any;
  state.publisherOpts = null as any;
  state.pendingOpts = null as any;
  return state;
});

vi.mock("electron", () => ({
  app: m.app,
  BrowserWindow: { getAllWindows: () => [] },
  dialog: m.dialog,
  globalShortcut: m.globalShortcut,
  powerMonitor: m.powerMonitor,
  screen: m.screen,
  shell: m.shell,
}));
vi.mock("electron-updater", () => ({ autoUpdater: m.autoUpdater }));

// --- storage / memory ---
vi.mock("../base/storage/storage-context", () => ({ getStorageContext: () => m.storage, installedStorageContext: () => m.storage }));
vi.mock("../agent/memory-runtime/main-default-memory", () => ({
  createMainDefaultMemory: vi.fn((options: unknown) => {
    m.defaultMemoryOptions = options;
    return m.defaultMemory;
  }),
}));
vi.mock("../agent/memory-runtime/main-desktop-memory", () => ({
  createMainDesktopMemory: vi.fn((options: unknown) => {
    m.controlledMemoryOptions = options;
    return m.controlledMemory;
  }),
}));
vi.mock("../agent/memory-runtime/desktop-memory-backend", () => ({
  openDesktopMemoryBackend: vi.fn((options: unknown) => ({ options })),
  desktopMemoryAdmissionMode: vi.fn(() => m.admissionMode),
}));
vi.mock("../conversation/transcript/conversation-transcript-store", () => ({ getConversationTranscriptStore: vi.fn(() => m.transcriptStore) }));
vi.mock("../agent/loop/run-store", () => ({ getAgentRunStore: vi.fn(() => ({ get: vi.fn() })) }));
vi.mock("../memory/legacy/memory-store", () => ({
  memoryStore: { getAllL2: vi.fn(() => []), markL2SyncStatus: vi.fn() },
}));
vi.mock("../memory/legacy/memory-rag-reconciliation", () => ({
  backupMemoryRagFiles: vi.fn(),
  reconcileMemoryRag: vi.fn(async () => ({ reconciled: 0 })),
}));
vi.mock("../features/memory/memory-user-ipc", () => ({ registerMemoryUserToolIpc: vi.fn() }));
vi.mock("../memory/policy/memory-settings-ipc", () => ({ registerMemorySettingsIpc: vi.fn() }));
vi.mock("../memory/policy/memory-automation-settings-ipc", () => ({ registerMemoryAutomationSettingsIpc: vi.fn() }));

// --- app shell / windows / settings ---
vi.mock("../platform/windows/window-state", () => ({
  get reactChatWindow() {
    return m.chatWindow;
  },
  get sidebarWindow() {
    return null;
  },
  get settingsWindow() {
    return m.settingsWindow;
  },
  getCurrentAppIconPath: vi.fn(() => ""),
  markStartupPhaseReady: vi.fn(),
  setGetCurrentAppIconPath: vi.fn((fn: unknown) => {
    m.iconPathFn = fn;
  }),
}));
vi.mock("../platform/windows/app-icon", () => ({ getAppIconPath: vi.fn(() => "app-icon") }));
vi.mock("../base/identity/env", () => ({ isDev: false }));
vi.mock("../base/logging/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  LogTag: { Runtime: "runtime", RAG: "rag", Reranker: "reranker", MCP: "mcp" },
}));
vi.mock("../../shared/banner", () => ({ renderBanner: () => "BANNER" }));
vi.mock("../../shared/ipc-channels", () => ({
  IPC: new Proxy({}, { get: (_target, key) => String(key) }),
}));
vi.mock("../../shared/sidebar-layout", () => ({ SIDEBAR_LAYOUT_IPC: { changed: "sidebar:changed" } }));
vi.mock("../../shared/manual-browser", () => ({
  MANUAL_BROWSER_WORKSPACE_IPC: { toolsChanged: "manual:tools", changed: "manual:changed" },
}));
vi.mock("../platform/settings/settings-facade", () => ({
  loadGeneralSettings: vi.fn(() => m.generalSettings),
  saveGeneralSettings: vi.fn(),
  onGeneralSettingsChanged: vi.fn(),
  loadTtsSettings: vi.fn(), getTtsSettingsSnapshot: vi.fn(), saveTtsSettings: vi.fn(), toTtsSettingsSnapshot: vi.fn(),
}));
vi.mock("../model/config/model-settings", () => ({
  getDefaultModelProfile: vi.fn(() => undefined),
  getCachedSavedModelProfile: vi.fn(),
  listCachedSavedModelProfileIds: vi.fn(() => []),
  acquireSavedModelProfileLease: vi.fn(),
  loadModelSettings: vi.fn(() => m.modelSettings),
  saveModelSettings: vi.fn(),
  onModelConnectionChanged: vi.fn((callback: unknown) => {
    m.modelChangedCb = callback;
    return m.settingsDispose;
  }),
}));
vi.mock("../features/settings/settings-ipc", () => ({ registerSettingsIpc: vi.fn(() => m.settingsDispose) }));
vi.mock("../features/settings/general-settings-lifecycle", () => ({
  applyGeneralSettings: vi.fn(),
  handleGeneralSettingsChanged: vi.fn(),
  syncVolcanoSearchMcp: vi.fn(),
}));
vi.mock("../base/storage/settings-store", () => ({ loadUserProfile: vi.fn(() => ({})) }));
vi.mock("../base/identity/locale-context", () => ({ updateLocaleContext: vi.fn() }));
vi.mock("../base/identity/single-instance", () => ({ installSingleInstanceGuard: vi.fn(() => m.lockResult) }));
vi.mock("../platform/windows/tray", () => ({ createTray: vi.fn(() => m.tray) }));
vi.mock("../platform/windows/window-manager", () => ({ createWindowManager: vi.fn(() => m.windowManager) }));
vi.mock("../features/sessions/window-system-ipc", () => ({ registerWindowSystemIpc: vi.fn() }));
vi.mock("../platform/windows/create-toast-window", () => ({ createToastWindowShell: vi.fn() }));
vi.mock("../platform/toast/toast-window", () => ({
  createToastWindowController: vi.fn(() => ({ preload: vi.fn(), dispose: vi.fn() })),
}));
vi.mock("../platform/toast/toast-service", () => ({
  createToastService: vi.fn(() => ({ registerIpc: vi.fn(), dispose: vi.fn() })),
}));
vi.mock("../platform/interaction/toast-events", async () => {
  const actual = await vi.importActual<typeof import("../platform/interaction/toast-events")>("../platform/interaction/toast-events");
  return { ...actual, toastEvents: actual.createToastEventBus() };
});
vi.mock("../base/identity/create-splash-window", () => ({ createSplashWindow: vi.fn(() => ({})) }));
vi.mock("../base/identity/startup-window-reveal", () => ({ revealStartupWindows: vi.fn() }));
vi.mock("./bootstrap-config", () => ({ bootstrapConfigGetters: vi.fn() }));

// --- startup phases ---
vi.mock("./pre-ready", () => ({
  prepareBeforeReady: vi.fn(async (deps: unknown) => {
    m.prepareDeps = deps;
    return "prepared";
  }),
}));
vi.mock("./shell-bootstrap", () => ({
  startShell: vi.fn(async (deps: unknown) => {
    m.shellDeps = deps;
    return m.shellResult;
  }),
}));
vi.mock("./core-bootstrap", () => ({
  startCore: vi.fn(async (deps: unknown) => {
    m.coreDeps = deps;
    return m.coreResult;
  }),
}));
vi.mock("./background", () => ({
  startBackground: vi.fn(async (deps: unknown) => {
    m.backgroundDeps = deps;
    return m.backgroundResult;
  }),
}));
vi.mock("../base/ipc/ipc-scope", () => ({ createIpcScope: vi.fn(() => m.ipcScope) }));
vi.mock("../base/lifecycle/readiness", () => ({ createStartupReadiness: vi.fn(() => m.readiness) }));
vi.mock("../platform/windows/window-activation", () => ({ createWindowActivationBroker: vi.fn(() => m.activation) }));
vi.mock("../base/lifecycle/shutdown", () => ({
  createShutdownCoordinator: vi.fn((options: unknown) => {
    m.shutdownOptions = options;
    return m.shutdown;
  }),
}));
vi.mock("./electron-lifecycle", () => ({ installUpdateShutdownFallback: vi.fn() }));

// --- plugins / schedulers ---
vi.mock("../platform/interaction/active-chat-target", () => ({ activeChatTargetRegistry: {
  onSessionDeleted: vi.fn(() => vi.fn()), onInvalidated: vi.fn(() => vi.fn()), getActive: vi.fn(()=>null), captureActiveSignal: vi.fn(()=>undefined),
} }));
vi.mock("../agent/runtime/lifecycle-publisher", () => ({
  createLifecyclePublisher: vi.fn((options: unknown) => {
    m.publisherOpts = options;
    return m.lifecyclePublisher;
  }),
}));
vi.mock("../features/plugins/host/pending-turn-lifecycle", () => ({
  createPendingTurnLifecycle: vi.fn((options: unknown) => {
    m.pendingOpts = options;
    return m.pendingLifecycle;
  }),
}));
vi.mock("../features/plugins/host/plugin-runtime", () => ({ startPluginRuntime: vi.fn(async () => m.pluginManager) }));
vi.mock("./plugin-v2-bootstrap", () => ({
  startPluginV2Bootstrap: vi.fn(async () => m.pluginV2),
  forwardHostEventToPluginV2: vi.fn(),
}));
vi.mock("../features/scheduler/bootstrap", () => ({ createSchedulerSubsystem: vi.fn(() => m.scheduler) }));
vi.mock("../features/channels/bootstrap", () => ({ createChannelsSubsystem: vi.fn(() => m.channels) }));
vi.mock("../agent/runtime/agent-runtime", () => ({
  createAgentRuntime: vi.fn((options: unknown) => {
    m.agentRuntimeOptions = options;
    return m.agentRuntime;
  }),
}));
vi.mock("../features/proactive/proactive-lifecycle", () => ({
  createProactiveLifecycle: vi.fn(() => m.proactive),
}));
vi.mock("../agent/services/social-context/social-context-service", () => ({ createSocialContextService: vi.fn(() => m.social) }));

// --- tools / rag / llm ---
vi.mock("../knowledge/rag/document-index-queue", () => ({ configureDocumentIndexQueue: vi.fn() }));
vi.mock("../knowledge/rag/document-index-worker", () => ({ runDocumentIndexJob: vi.fn() }));
vi.mock("../agent/services/llm/llm-client", () => ({ createLlmClient: vi.fn(() => m.llmClient) }));
vi.mock("../agent/services/embedding/embedding-index-service", () => ({ createEmbeddingIndexService: vi.fn(() => m.embedding) }));
vi.mock("../memory/legacy/rag-recall-source", () => ({}));
vi.mock("../knowledge/rag", () => ({
  addL2MemoryVector: vi.fn(),
  deleteUserMemoryVectors: vi.fn(),
  flushRAGStore: vi.fn(),
  flushRAGStoreSync: vi.fn(),
  getEntriesBySource: vi.fn(() => []),
  initRAG: vi.fn(),
  isUserMemoryVectorStoreReady: vi.fn(() => m.vectorReady),
}));
vi.mock("../knowledge/rag/embedding", () => ({ getEmbeddingProvider: vi.fn() }));
vi.mock("../tooling/registry/tool-registry", () => ({
  toolRegistry: { register: vi.fn(), unregister: vi.fn(), getById: vi.fn(), getAll: vi.fn(() => []) },
}));
vi.mock("../agent/tools/tool-registration", () => ({ registerAllTools: vi.fn() }));
vi.mock("../agent/runtime/live2d-work-signal", () => ({ setLive2dWorkSignalSender: vi.fn() }));
vi.mock("../platform/lsp/manager", () => ({ LspManager: class {} }));
vi.mock("../agent/sandbox/sandbox-exec", () => ({ initSandbox: vi.fn() }));
vi.mock("../agent/tools/plan-mode", () => ({
  assertPlanForRun:vi.fn(),
  markUserPlanning: vi.fn(),enterPlanDiscussing: vi.fn(),
  exitPlanMode: vi.fn(),
  getPlanState: vi.fn(() => "NORMAL"),
  initPlanPaths: vi.fn(),
  initPlanStateBroadcaster: vi.fn(),
}));
vi.mock("../agent/mcp/mcp-manager", () => ({
  initMcpManager: vi.fn(async () => {}),
  pruneMcpServersByIds: vi.fn(async () => ["removed-a"]),
}));
vi.mock("../agent/mcp/sync-mcp-builtin", () => ({ REMOVED_BUILTIN_MCP_IDS: ["removed-a"] }));
vi.mock("../model/queue/llm-queue", () => ({ enqueueLLMTask: vi.fn() }));
vi.mock("../agent/runtime/pop-quiz", () => ({ registerPopQuizIpc: vi.fn(), registerPopQuizTool: vi.fn() }));
vi.mock("../platform/permission/bootstrap", () => ({ bootstrapPermission: vi.fn() }));

// --- I/O services / updates / protocols ---
vi.mock("../base/identity/gpu-sandbox-acl", () => ({ ensureGpuSandboxAcl: vi.fn() }));
vi.mock("../base/storage/external-content-paths", () => ({
  getExternalContentPaths: () => ({ installRoot: "", promptDirectories: [] }),
}));
vi.mock("../base/storage/external-content-migration", () => ({ migrateStagedExternalContent: vi.fn() }));
vi.mock("../platform/updater/app-update-ipc", () => ({ registerAppUpdateIpc: vi.fn() }));
vi.mock("../platform/updater/github-app-updater", () => ({
  createGitHubAppUpdateService: vi.fn(() => m.update),
  scheduleStartupUpdateCheck: vi.fn(() => vi.fn()),
}));
vi.mock("./protocols-bootstrap", () => ({ registerPrivilegedSchemes: vi.fn(), registerProtocolHandlers: vi.fn() }));
vi.mock("../features/diagnostics/memory-online-once/runner", () => ({ ADMISSION_ROOT: "E:/admission" }));
vi.mock("../features/diagnostics/memory-online-once/main-entry", () => ({ createMainProbeEntry: vi.fn(() => m.onlineEntry) }));
vi.mock("../platform/screenshot/screenshot-lifecycle", () => ({ initializeScreenshotService: vi.fn(() => m.screenshot) }));
vi.mock("../platform/git/git-service", () => ({ createGitService: vi.fn(() => ({})) }));
vi.mock("../platform/git/git-executable", () => ({ resolveGitExecutable: vi.fn(async () => ({})) }));
vi.mock("../platform/git/code-git-ipc", () => ({ registerCodeGitIpc: vi.fn(() => ({ dispose: vi.fn() })) }));

// --- chats / browser / asr ---
vi.mock("../features/sessions/sidebar-layout-store", () => ({ createSidebarLayoutStore: vi.fn(() => ({})) }));
vi.mock("../features/sessions/sidebar-layout-ipc", () => ({ registerSidebarLayoutIpc: vi.fn() }));
vi.mock("../features/sessions/chats-ipc", () => ({ registerChatsIpc: vi.fn(), broadcastChatsChanged: vi.fn() }));
vi.mock("../features/sessions/chats-store", () => ({ initialize: vi.fn(), getSession: vi.fn(), getSessionForWorkspaceAccess: vi.fn(), captureWorkspaceBindingForRun: vi.fn(), captureWorkspaceBindingForAccess: vi.fn(), getWorkspaceBinding: vi.fn(), getSessionModelSelectionRevision: vi.fn(() => 0), isSessionQueueIdle: vi.fn(()=>true),getSessionKind: vi.fn(() => null), lookupSessionTitles: vi.fn(() => new Map<string, string>()), listSessions: vi.fn(() => []), onWorkspaceBindingChanged: vi.fn(() => vi.fn()), onSessionModelSelectionChanged: vi.fn(() => vi.fn()) }));
vi.mock("../features/sessions/workspace-files-ipc", () => ({ registerWorkspaceFilesIpc: vi.fn(() => m.workspaceFiles) }));
vi.mock("../features/sessions/open-in-app", () => ({ registerOpenInAppIpc: vi.fn() }));
vi.mock("../features/sessions/chat-ui-ipc", () => ({ registerChatUiIpc: vi.fn(), getActiveChatSessionId: vi.fn() }));
vi.mock("../agent/tools/browser-workspace-executor", () => ({ createBrowserWorkspaceExecutor: vi.fn() }));
vi.mock("../platform/browser/electron-browser-service", () => ({ createElectronBrowserService: vi.fn(() => ({})) }));
vi.mock("../platform/browser/manual-browser-workspace", () => ({ createManualBrowserWorkspace: vi.fn(() => ({})) }));
vi.mock("../platform/browser/browser-downloads", () => ({
  createBrowserDownloads: vi.fn(() => ({ dispose: vi.fn(), handle: vi.fn() })),
}));
vi.mock("../platform/browser/browser-tools-hub", () => ({ createBrowserToolsHub: vi.fn(() => ({})) }));
vi.mock("../platform/browser/browser-tools-settings", () => ({ createBrowserToolSettingsStore: vi.fn(() => ({ get: vi.fn() })) }));
vi.mock("../platform/browser/browser-startup-config", () => ({ createStartupBrowserService: vi.fn(() => m.browserService) }));
vi.mock("../platform/browser/browser-host-owner", () => ({
  registerManualBrowserHostOwner: vi.fn(() => ({ dispose: vi.fn() })),
}));
vi.mock("../platform/browser/browser-service-ipc", () => ({
  registerManualBrowserWorkspaceIpc: vi.fn(),
  installBrowserServiceLifecycle: vi.fn(() => vi.fn()),
}));
vi.mock("../platform/speech/asr/desktop-asr-ipc", () => ({ registerDesktopAsrIpc: vi.fn(() => m.desktopAsr) }));
vi.mock("../features/chat/agui-bridge", () => ({
  hasActiveConversationRun: vi.fn(() => false),
  isActiveConversationRun: vi.fn(() => false),
  registerAgUiIpc: vi.fn(() => m.sideIngress),
  findActiveConversationForRun: vi.fn(() => undefined),
}));

import { createDefaultApplicationDependencies } from "./default-dependencies";
import { getConversationTranscriptStore } from "../conversation/transcript/conversation-transcript-store";
import { createMainProbeEntry } from "../features/diagnostics/memory-online-once/main-entry";

function createDeps() {
  return createDefaultApplicationDependencies();
}

function device() {
  return { isDestroyed: () => false, webContents: { send: vi.fn(), isDestroyed: () => false } };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.storage.profile = { kind: "test", isolationRoot: "C:/isolation" };
  m.generalSettings = {
    language: "zh-CN",
    asrLanguage: "zh-CN",
    uiIcon: "default",
    screenshotHotkey: "Alt+Shift+S",
    musicEnabled: false,
    toastSoundEnabled: true,
    plugins: {},
  };
  m.modelSettings = {};
  m.chatWindow = device();
  m.settingsWindow = device();
  m.lockResult = true;
  m.onlineEntry = undefined;
  m.admissionMode = undefined;
  m.vectorReady = false;
  m.resources.clear();
  m.prepareDeps = null;
  m.shellDeps = null;
  m.coreDeps = null;
  m.backgroundDeps = null;
  m.publisherOpts = null;
  m.pendingOpts = null;
  m.defaultMemoryOptions = undefined;
  m.controlledMemoryOptions = undefined;
  m.agentRuntimeOptions = undefined;
  m.app.commandLine.hasSwitch.mockImplementation(() => false);
  m.defaultMemory = {
    refreshModels: vi.fn(),
    quiesce: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    backgroundHost: {},
    settingsHost: {},
    automationHost: {},
    channelHost: {},
    projectLessons: {
      prepare: vi.fn(async () => []),
      resolveHost: vi.fn(() => null),
      endRun: vi.fn(),
    },
    projectLessonGrant: vi.fn(async () => { throw new Error("MEMORY_RUN_READ_DENIED"); }),
    onForegroundStarted: vi.fn(),
    onForegroundEnded: vi.fn(),
  };
  m.controlledMemory = {
    refreshModels: vi.fn(),
    quiesce: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    sContext: {},
  };
  m.settingsWindow.webContents = { send: vi.fn(), isDestroyed: () => false };
});

afterEach(async () => {
  await m.resources.get("mail-host")?.dispose();
  await m.resources.get("inspector-backends")?.dispose();
  m.resources.get("project-repair-observer")?.dispose();
  vi.restoreAllMocks();
});

async function preparedTranscriptStartup(development=false) {
  const root = mkdtempSync(path.join(tmpdir(), "ff-installed-transcript-"));
  const originalStorage = m.storage;
  const realStore = await vi.importActual<typeof import("../conversation/transcript/conversation-transcript-store")>(
    "../conversation/transcript/conversation-transcript-store",
  );
  if(development)mkdirSync(path.join(root,"isolated"));
  const profile = resolveRuntimeProfile({ argv: development ? ["--firefly-profile=development","--firefly-isolation-root="+path.join(root,"isolated")] : [], env: {}, isPackaged: !development, applicationVersion: "1.2.2", productionAppData: development ? path.join(root,"production-fixture") : root });
  m.storage = { ...originalStorage, profile, dataRoot: profile.userData };
  vi.mocked(getConversationTranscriptStore).mockImplementation(realStore.getConversationTranscriptStore);
  m.app.isPackaged = !development;
  const deps = createDeps();
  await deps.prepare();
  m.prepareDeps.installSingleInstance(vi.fn());
  const dataRoot = profile.userData;
  mkdirSync(dataRoot,{recursive:true});
  return {
    deps, dataRoot,
    legacy: new realStore.ConversationTranscriptStore(dataRoot),
    active: realStore.getConversationTranscriptStore(dataRoot),
    close() {
      m.resources.get("workspace-binding-owner")?.dispose();
      m.resources.get("transcript-owner")?.dispose();
      m.app.isPackaged = false;
      m.storage = originalStorage;
      vi.mocked(getConversationTranscriptStore).mockImplementation(() => m.transcriptStore);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("default installed transcript startup", () => {
  it("uses SQLite for new events in the same 1.2.x root without rewriting imported files", async () => {
    const f = await preparedTranscriptStartup();
    const transcriptRoot = path.join(f.dataRoot, "transcripts", "session");
    const archivedFiles = ["transcript.jsonl", "snapshot.json"].map((name) => path.join(transcriptRoot, name));
    const eventsDb = path.join(f.dataRoot, "session-events", "active", "events.sqlite");
    try {
      await f.legacy.append("session", { id: "legacy", kind: "user", turnId: "t1", revision: 1, payload: { text: "legacy text" } });
      await f.legacy.checkpoint("session");
      const baseline = archivedFiles.map((file) => readFileSync(file));

      f.deps.startPersistence?.();
      expect(existsSync(eventsDb)).toBe(true);
      await f.active.append("session", { id: "sqlite", kind: "user", turnId: "t2", revision: 1, payload: { text: "sqlite text" } });
      expect((await f.active.read("session")).entries.map(({ id }) => id)).toEqual(["legacy", "sqlite"]);
      expect(archivedFiles.map((file) => readFileSync(file))).toEqual(baseline);
      expect(m.resources.get("transcript-owner")).toMatchObject({ phase: "flushPersistence" });
    } finally { f.close(); }
  });

  it("stops rather than opening a legacy writer when the installed primary cannot import history", async () => {
    const f = await preparedTranscriptStartup();
    try {
      const archive = path.join(f.dataRoot, "transcripts", "session", "transcript.jsonl");
      mkdirSync(path.dirname(archive), { recursive: true });
      writeFileSync(archive, "not-json\n");
      expect(() => f.deps.startPersistence?.()).toThrow(exactly("SQLITE_TRANSCRIPT_IMPORT_INVALID"));
      expect(existsSync(path.join(f.dataRoot, "session-events", "active", "events.sqlite"))).toBe(false);
      expect(readFileSync(archive, "utf8")).toBe("not-json\n");
      expect(m.resources.has("transcript-owner")).toBe(false);
    } finally { f.close(); }
  });
});

describe("composition root", () => {
  it("returns the Electron handles and shared coordination objects", () => {
    const deps = createDeps();
    expect(deps.app).toBe(m.app);
    expect(deps.dialog).toBe(m.dialog);
    expect(deps.readiness).toBe(m.readiness);
    expect(deps.activation).toBe(m.activation);
    expect(deps.shutdown).toBe(m.shutdown);
    expect(typeof deps.prepare).toBe("function");
    expect(typeof deps.startShell).toBe("function");
    expect(typeof deps.startCore).toBe("function");
    expect(typeof deps.startBackground).toBe("function");
    expect(typeof deps.logFatal).toBe("function");
    expect(m.app.once).toHaveBeenCalledWith("will-quit", expect.any(Function));
    expect(m.app.on).toHaveBeenCalledWith("will-quit", expect.any(Function));
  });

  it("composes the default memory backend and registers its shutdown resources", async () => {
    const deps = createDeps();
    expect(m.defaultMemoryOptions.getChatWindow()).toBe(m.chatWindow);
    expect(m.defaultMemoryOptions.getSettingsWindow()).toBe(m.settingsWindow);
    expect(m.defaultMemoryOptions.settings).toBeDefined();
    const target = { sessionId: "no-project", projectKey: null };
    const signal = new AbortController().signal;
    await expect(m.defaultMemoryOptions.prepareRunEvidence(target, signal)).resolves.toEqual([]);
    expect(m.defaultMemory.projectLessons.prepare).toHaveBeenCalledExactlyOnceWith(target, signal);
    expect(m.defaultMemory.projectLessonGrant).not.toHaveBeenCalled();
    expect(m.resources.get("project-repair-observer")).toMatchObject({ phase: "quiesce" });
    expect(m.controlledMemoryOptions).toBeUndefined();
    expect(m.resources.get("memory-model-refresh")).toBeDefined();
    expect(m.resources.get("desktop-memory-admission")).toMatchObject({ phase: "quiesce" });
    expect(m.resources.get("desktop-memory-resources")).toMatchObject({ phase: "stopLocalResources" });
    expect(m.modelChangedCb).toEqual(expect.any(Function));
    m.modelChangedCb();
    expect(m.defaultMemory.refreshModels).toHaveBeenCalledTimes(1);
    expect(deps).toBeDefined();
  });

  it.each([
    { build: "development", isPackaged: false, enabled: true },
    { build: "installed", isPackaged: true, enabled: false },
  ])("enables the online-once probe entry for the switch only in a $build build", ({ isPackaged, enabled }) => {
    m.app.commandLine.hasSwitch.mockImplementation((name: string) => name === "firefly-memory-online-once");
    m.app.isPackaged = isPackaged;
    try {
      createDeps();
      expect(vi.mocked(createMainProbeEntry).mock.calls.at(-1)?.[0]).toBe(enabled);
    } finally {
      m.app.isPackaged = false;
    }
  });

  it("uses the controlled memory backend when the explicit switch is present", () => {
    m.app.commandLine.hasSwitch.mockImplementation((name: string) => name === "firefly-memory-controlled");
    m.admissionMode = "bounded";
    createDeps();
    expect(m.defaultMemoryOptions).toBeUndefined();
    expect(m.controlledMemoryOptions).toMatchObject({ enabled: true, getChatWindow: expect.any(Function) });
    expect(m.controlledMemoryOptions.openBackend()).toMatchObject({ options: expect.objectContaining({ admissionMode: "bounded" }) });
    expect(m.resources.get("desktop-memory-admission")).toBeDefined();
  });

  it("applies the lazy tray icon getter from general settings", () => {
    createDeps();
    expect(m.iconPathFn()).toBe("app-icon");
  });

  it("logs fatal startup failures through both console and the logger", async () => {
    const { logger } = await import("../base/logging/logger");
    const error = new Error("fatal");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    createDeps().logFatal(error);
    expect(consoleError).toHaveBeenCalledWith("[Firefly] fatal startup error:", error);
    expect(logger.error).toHaveBeenCalledWith("runtime", "fatal startup error:", error);
  });
});

describe("prepare phase", () => {
  it("does not read or write general settings before Electron is ready, even on early shutdown", async () => {
    const { loadGeneralSettings, saveGeneralSettings } = await import("../platform/settings/settings-facade");
    const deps = createDeps();
    await deps.prepare();
    await m.resources.get("computer-use-emergency-stop").dispose();
    expect(loadGeneralSettings).not.toHaveBeenCalled();
    expect(saveGeneralSettings).not.toHaveBeenCalled();
  });

  it("restores the desktop preference after ready and disposes it if IPC startup fails", async () => {
    const { loadGeneralSettings, saveGeneralSettings } = await import("../platform/settings/settings-facade");
    const { registerSettingsIpc } = await import("../features/settings/settings-ipc");
    const deps = createDeps();
    await deps.prepare();
    expect(loadGeneralSettings).not.toHaveBeenCalled();
    m.generalSettings.desktopControlGrant = { selectedMode: "background" };
    await deps.startShell();
    await deps.startCore(m.shellResult);
    const ipcFailure = new Error("settings IPC registration failed");
    vi.mocked(registerSettingsIpc).mockImplementationOnce(() => { throw ipcFailure; });
    expect(() => m.coreDeps.registerCoreIpc({ ipc: m.ipcScope, services: m.coreResult.services })).toThrow(ipcFailure);
    const grant = vi.mocked(registerSettingsIpc).mock.calls.at(-1)?.[0].desktopControl;
    expect(grant?.status()).toEqual({ mode: "background", grantStatus: "pending", grantedAt: 0, expiresAt: 0 });
    const signal = grant?.signal;
    await m.resources.get("computer-use-emergency-stop").dispose();
    expect(signal?.aborted).toBe(true);
    expect(saveGeneralSettings).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")("uses one-task native consent for March 7 without changing Firefly foreground", async () => {
    const { registerSettingsIpc } = await import("../features/settings/settings-ipc");
    const { saveGeneralSettings } = await import("../platform/settings/settings-facade");
    const { registeredDesktopControl } = await import("../agent/runtime/desktop-control-tool");
    const { toolRegistry } = await import("../tooling/registry/tool-registry");
    const native = await import("../platform/computer-use/foreground-executor");
    const windows = vi.spyOn(native, "listDesktopWindowChoices").mockResolvedValue([]);
    const dialogs = await import("../platform/windows/desktop-control-dialog");
    const show = vi.spyOn(dialogs, "openDesktopControlDialog").mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce({ kind: "allow" });
    m.chatWindow = { ...device(), isVisible: () => true };
    const fixture=await preparedTranscriptStartup(true);
    const deps=fixture.deps;
    try {
      deps.startPersistence?.();
      await deps.startShell();
      await deps.startCore(m.shellResult);
      m.coreDeps.registerCoreIpc({ ipc: m.ipcScope, runtime: m.agentRuntime, services: m.coreResult.services });
      const ctl = vi.mocked(registerSettingsIpc).mock.calls.at(-1)?.[0].desktopControl;
      const tool = vi.mocked(toolRegistry.register).mock.calls.map(args => args[0]).find(entry => entry.id === "computer_use_desktop")!;
      const owner = registeredDesktopControl(tool)!.owner;
      const access = (runId: string, lane: "firefly" | "march7") => ({
        runId, lane, signal: new AbortController().signal, valid: () => true, receiveImage: vi.fn(), reportBackgroundFailure: vi.fn(),
      });
      const focusGuard = {
        onFocusLost: expect.any(Function),
        verifyOsForeground: expect.any(Function),
      };
      expect(ctl?.status()).toMatchObject({ mode: "foreground", grantStatus: "pending" });
      expect(await owner.execute(access("regular-denied", "firefly"), { kind: "observe" })).toMatchObject({ reason: "desktop_grant_not_approved" });
      expect(show).toHaveBeenLastCalledWith(
        m.chatWindow,
        { kind: "consent", actor: "流萤", mode: "foreground", duration: "day" },
        expect.any(AbortSignal),
        expect.any(Function),
        expect.any(Object),
        focusGuard,
      );
      expect(await owner.execute(access("operator-denied", "march7"), { kind: "observe" })).toMatchObject({ reason: "desktop_grant_not_approved" });
      expect(windows).not.toHaveBeenCalled();
      expect(show).toHaveBeenLastCalledWith(
        m.chatWindow,
        { kind: "consent", actor: "三月七", mode: "background", duration: "task" },
        expect.any(AbortSignal),
        expect.any(Function),
        expect.any(Object),
        focusGuard,
      );
      const approved = access("operator-approved", "march7");
      await owner.execute(approved, { kind: "observe" });
      expect(windows).toHaveBeenCalledOnce();
      expect(approved.reportBackgroundFailure).toHaveBeenCalledExactlyOnceWith("E_DESKTOP_WINDOW_LIST_UNAVAILABLE");
      expect(approved.receiveImage).not.toHaveBeenCalled();
      expect(ctl?.status()).toMatchObject({ mode: "foreground", grantStatus: "pending" });
      expect(saveGeneralSettings).not.toHaveBeenCalled();
    } finally {
      show.mockRestore();
      windows.mockRestore();
      try { await m.resources.get("computer-use-emergency-stop").dispose(); }
      finally { fixture.close(); }
    }
  });

  it("wires document indexing, privileged schemes, GPU ACL and activation", async () => {
    const deps = createDeps();
    await expect(deps.prepare()).resolves.toBe("prepared");
    const { configureDocumentIndexQueue } = await import("../knowledge/rag/document-index-queue");
    const { runDocumentIndexJob } = await import("../knowledge/rag/document-index-worker");
    const { registerPrivilegedSchemes } = await import("./protocols-bootstrap");
    const { ensureGpuSandboxAcl } = await import("../base/identity/gpu-sandbox-acl");
    m.prepareDeps.configureDocumentIndex();
    expect(configureDocumentIndexQueue).toHaveBeenCalledWith(runDocumentIndexJob);
    expect(m.prepareDeps.registerPrivilegedSchemes).toBe(registerPrivilegedSchemes);
    expect(m.prepareDeps.activation).toBe(m.activation);
    m.prepareDeps.ensureGpuSandboxAcl();
    expect(ensureGpuSandboxAcl).toHaveBeenCalledWith({
      isPackaged: false,
      exeDir: path.dirname("C:/app/exe"),
      userDataDir: "C:/app/userData",
    });
  });

  it("installs the single-instance guard and exposes its acquisition result", async () => {
    const { installSingleInstanceGuard } = await import("../base/identity/single-instance");
    const deps = createDeps();
    await deps.prepare();
    const callback = vi.fn();
    expect(m.prepareDeps.installSingleInstance(callback)).toBe(true);
    expect(installSingleInstanceGuard).toHaveBeenCalledWith(m.app, callback);
    m.lockResult = false;
    expect(m.prepareDeps.installSingleInstance(callback)).toBe(false);
  });
});

describe("shell phase", () => {
  it("delegates shell creation with the shared coordinators", async () => {
    const deps = createDeps();
    await expect(deps.startShell()).resolves.toBe(m.shellResult);
    expect(m.shellDeps.readiness).toBe(m.readiness);
    expect(m.shellDeps.activation).toBe(m.activation);
    expect(m.shellDeps.shutdown).toBe(m.shutdown);
    expect(m.shellDeps.createIpcScope()).toBe(m.ipcScope);
    expect(m.shellDeps.flushTokenUsage).toBeDefined();
  });

  it("writes the banner and start log without ANSI decoration", async () => {
    const { logger } = await import("../base/logging/logger");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const deps = createDeps();
    await deps.startShell();
    m.shellDeps.writeStartupLog();
    expect(write).toHaveBeenCalledWith("\nBANNER\n\n");
    expect(logger.info).toHaveBeenCalledWith("runtime", "starting Firefly_Agent");
  });

  it("passes the dev flag and onShown callback into the splash factory", async () => {
    const { createSplashWindow } = await import("../base/identity/create-splash-window");
    const deps = createDeps();
    await deps.startShell();
    const onShown = vi.fn();
    m.shellDeps.createSplashWindow({ onShown });
    expect(createSplashWindow).toHaveBeenCalledWith({ isDev: false, onShown });
  });

  it("registers a quit-capable tray and forwards the token flush", async () => {
    const { createTray } = await import("../platform/windows/tray");
    const deps = createDeps();
    await deps.startShell();
    const tray = m.shellDeps.createTray({ togglePetWindow: vi.fn(), requestActivation: vi.fn() });
    expect(tray).toBe(m.tray);
    const options = (createTray as unknown as { mock: { calls: any[][] } }).mock.calls.at(-1)![0];
    expect(options.memoryOnlineOnce).toBeUndefined();
    options.quit();
    expect(m.app.quit).toHaveBeenCalled();
  });

  it("wires will-quit callbacks through app.once", async () => {
    const deps = createDeps();
    await deps.startShell();
    const callback = vi.fn();
    m.shellDeps.onWillQuit(callback);
    expect(m.app.once).toHaveBeenCalledWith("will-quit", callback);
  });
});

describe("core phase", () => {
  it("delegates core startup and exposes the splash minimum", async () => {
    const deps = createDeps();
    await expect(deps.startCore(m.shellResult)).resolves.toBe(m.coreResult);
    expect(m.coreDeps.shell).toBe(m.shellResult);
    expect(m.coreDeps.minimumSplashMs).toBe(2500);
    const { markStartupPhaseReady } = await import("../platform/windows/window-state");
    m.coreDeps.markStartupWindowsReady();
    expect(markStartupPhaseReady).toHaveBeenCalled();
  });

  it("does not expose the retired catalog startup hook to secondary processes", async () => {
    const deps = createDeps();
    await deps.prepare();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    m.lockResult = false;
    await m.prepareDeps.installSingleInstance(vi.fn());
    expect(m.coreDeps).not.toHaveProperty("initSkills");
  });

  it("assembles low-cost services and locale/bootstrap configuration", async () => {
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    const services = m.coreDeps.createLowCostServices();
    expect(services).toMatchObject({
      llm: m.llmClient,
      social: m.social,
      embedding: m.embedding,
      proactive: m.proactive,
      update: m.update,
    });
    expect(services.git).toBeDefined();
    expect(services.lsp).toBeDefined();
    expect(services.screenshot).toBe(m.screenshot);
    const { bootstrapConfigGetters } = await import("./bootstrap-config");
    const { updateLocaleContext } = await import("../base/identity/locale-context");
    const { setLive2dWorkSignalSender } = await import("../agent/runtime/live2d-work-signal");
    expect(bootstrapConfigGetters).toHaveBeenCalled();
    expect(updateLocaleContext).toHaveBeenCalledWith({ uiLocale: "zh-CN", dateLocale: "zh-CN", asrLanguage: "zh-CN" });
    expect(setLive2dWorkSignalSender).toHaveBeenCalledWith(expect.any(Function));
  });

  it("creates the agent runtime with the selected memory backend", async () => {
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    const runtime = m.coreDeps.createRuntime({ llm: m.llmClient, embedding: m.embedding, social: m.social });
    expect(runtime).toBe(m.agentRuntime);
    expect(m.agentRuntimeOptions.llmClient).toBe(m.llmClient);
    expect(m.agentRuntimeOptions.defaultMemory).toBe(m.defaultMemory);
    expect(m.agentRuntimeOptions.loadModelSettings).toBeDefined();
    expect(m.agentRuntimeOptions.buildPluginPromptContext).toEqual(expect.any(Function));
    expect(m.agentRuntimeOptions.collectTurnPluginContext).toEqual(expect.any(Function));
  });

  it("wires v2 plugins into startPlugins, turn context, host events, target changes, and shutdown", async () => {
    const { startPluginV2Bootstrap, forwardHostEventToPluginV2 } = await import("./plugin-v2-bootstrap");
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    m.coreDeps.createRuntime({ llm: m.llmClient, embedding: m.embedding, social: m.social });

    await expect(
      m.agentRuntimeOptions.collectTurnPluginContext({ source: "user", mode: "chat", sessionId: "s-0" }),
    ).resolves.toBe("");

    const startedPlugins = await m.coreDeps.startPlugins(
      { llm: m.llmClient, embedding: m.embedding, social: m.social },
      m.scheduler,
      m.agentRuntime,
    );
    expect(startPluginV2Bootstrap).toHaveBeenCalledWith(expect.objectContaining({
      ipc: m.ipcScope,
      llmClient: m.llmClient,
      buildRunOptions: m.agentRuntime.buildOptions,
      schedulerStore: m.scheduler.store,
      getChatWebContents: expect.any(Function),
    }));

    await expect(
      m.agentRuntimeOptions.collectTurnPluginContext({ source: "user", mode: "work", sessionId: "s-1" }),
    ).resolves.toBe("[v2 context]");

    m.defaultMemory.refresh = vi.fn();
    m.defaultMemory.cancelInactiveCompaction = vi.fn();
    m.defaultMemory.checkIdleConversation = vi.fn(async () => {});
    const { registerChatUiIpc } = await import("../features/sessions/chat-ui-ipc");
    m.shellDeps.registerShellIpc({ ipc: m.ipcScope, windowManager: m.windowManager, live2dWindowLifecycle: {} });
    const chatUiCall = (registerChatUiIpc as unknown as { mock: { calls: any[][] } }).mock.calls.at(-1)?.[0];
    const entry = { sender: {}, senderFrame: {} };
    chatUiCall?.onActiveTargetChanged?.(entry, "session-entry");
    expect(m.defaultMemory.cancelInactiveCompaction).toHaveBeenCalledOnce();
    expect(m.defaultMemory.checkIdleConversation).toHaveBeenCalledExactlyOnceWith(entry, "session-entry");
    expect(m.pluginV2.onContextChanged).toHaveBeenCalled();

    await m.publisherOpts.publish("turn:started", { runId: "r-1", mode: "work", source: "desktop", conversationId: "s-1" });
    expect(forwardHostEventToPluginV2).toHaveBeenCalledWith(
      m.pluginV2,
      "turn:started",
      expect.objectContaining({ runId: "r-1" }),
    );

    await startedPlugins.stop();
    expect(m.pluginV2.stopAll).toHaveBeenCalledWith("quit");
    expect(m.pluginV2.dispose).toHaveBeenCalled();
  });

  it("initializes RAG and registers flush resources", async () => {
    const { initRAG } = await import("../knowledge/rag");
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    await m.coreDeps.initRag();
    expect(initRAG).toHaveBeenCalledWith(
      "auto",
      undefined,
      undefined,
      undefined,
      undefined,
      { personalMemoryMode: "smh" },
    );
    expect(m.resources.get("rag-store")).toMatchObject({ phase: "flushPersistence" });
    expect(m.shutdown.registerEmergencyFlush).toHaveBeenCalledWith("rag-store", expect.any(Function));
  });
});

describe("background phase", () => {
  it("prunes removed built-in MCP servers and logs the removals", async () => {
    const { pruneMcpServersByIds } = await import("../agent/mcp/mcp-manager");
    const { logger } = await import("../base/logging/logger");
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    await deps.startBackground(m.coreResult);
    await m.backgroundDeps.pruneRemovedMcp();
    expect(pruneMcpServersByIds).toHaveBeenCalledWith(["removed-a"]);
    expect(logger.info).toHaveBeenCalledWith("mcp", "已清理遗留的已下架内置 MCP:", "removed-a");
  });

  it("syncs and restores MCP configuration", async () => {
    const { initMcpManager } = await import("../agent/mcp/mcp-manager");
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    await deps.startBackground(m.coreResult);
    const signal = new AbortController().signal;
    m.backgroundDeps.restoreMcp(signal);
    expect(initMcpManager).toHaveBeenCalledWith({ signal });
  });

  it("skips memory reconciliation when aborted or a personal-memory backend is active", async () => {
    const { reconcileMemoryRag } = await import("../memory/legacy/memory-rag-reconciliation");
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    await deps.startBackground(m.coreResult);
    const controller = new AbortController();
    controller.abort();
    await m.backgroundDeps.reconcileMemory(controller.signal);
    expect(reconcileMemoryRag).not.toHaveBeenCalled();
    await m.backgroundDeps.reconcileMemory(new AbortController().signal);
    expect(reconcileMemoryRag).not.toHaveBeenCalled();
  });

  it("reconciles user memory when the legacy backend is active", async () => {
    m.defaultMemory = null;
    m.vectorReady = true;
    const { reconcileMemoryRag } = await import("../memory/legacy/memory-rag-reconciliation");
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    await deps.startBackground(m.coreResult);
    reconcileMemoryRag.mockResolvedValue({ reconciled: 1 });
    await m.backgroundDeps.reconcileMemory(new AbortController().signal);
    expect(reconcileMemoryRag).toHaveBeenCalledWith(expect.objectContaining({ addVector: expect.any(Function) }));
  });

  it("wires update checks and proactive lifecycle disposal", async () => {
    const { scheduleStartupUpdateCheck } = await import("../platform/updater/github-app-updater");
    const disposeUpdate = vi.fn();
    scheduleStartupUpdateCheck.mockReturnValue(disposeUpdate);
    const deps = createDeps();
    await deps.startShell();
    await deps.startCore(m.shellResult);
    await deps.startBackground(m.coreResult);
    await expect(m.backgroundDeps.scheduleUpdateCheck()).resolves.toEqual({ dispose: disposeUpdate });
    const proactive = await m.backgroundDeps.startProactiveTrigger();
    expect(m.proactive.initializeProactiveTrigger).toHaveBeenCalled();
    proactive.dispose();
    expect(m.proactive.close).toHaveBeenCalled();
  });
  it("actual shutdown coordinator leaves the installed Owner live on editor veto then quiesces before confirmed exit",async()=>{
    const f=await preparedTranscriptStartup();
    try{
      const {initialize}=await import("../features/sessions/chats-store");
      const {createShutdownCoordinator}=await vi.importActual<typeof import("../base/lifecycle/shutdown")>("../base/lifecycle/shutdown");
      const {createStartupReadiness}=await vi.importActual<typeof import("../base/lifecycle/readiness")>("../base/lifecycle/readiness");
      f.deps.startPersistence?.();
      const owner=vi.mocked(initialize).mock.calls.at(-1)?.[0];
      expect(owner?.isLive()).toBe(true);
      await f.deps.startShell();await f.deps.startCore(m.shellResult);
      m.coreDeps.registerCoreIpc({ipc:m.ipcScope,runtime:m.agentRuntime,services:m.coreResult.services});
      // Use the exact production preflight closure and registered Owner disposer, not a fabricated close.
      const coordinator=createShutdownCoordinator({readiness:createStartupReadiness(),beforeShutdown:m.shutdownOptions.beforeShutdown});
      coordinator.register(m.resources.get("workspace-binding-owner"));
      const observedLive:boolean[]=[];
      const later=vi.fn(()=>{observedLive.push(owner?.isLive()===true);});
      coordinator.register({id:"later-controlled-quiesce",phase:"quiesce",dispose:later});
      const finalAction=vi.fn(()=>{observedLive.push(owner?.isLive()===true);});
      m.workspaceFiles.confirmBeforeShutdown.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      expect(await coordinator.requestControlledShutdown({reason:"editor-veto",finalAction})).toBe(false);
      expect(owner?.isLive()).toBe(true);expect(later).not.toHaveBeenCalled();expect(finalAction).not.toHaveBeenCalled();expect(observedLive).toEqual([]);
      expect(await coordinator.requestControlledShutdown({reason:"editor-confirmed",finalAction})).toBe(true);
      expect(owner?.isLive()).toBe(false);expect(later).toHaveBeenCalledTimes(1);expect(finalAction).toHaveBeenCalledTimes(1);expect(observedLive).toEqual([false,false]);
    }finally{f.close();}
  });
});


// Real composition root (business store boundary mocked only; actual Owner instance).
describe("default nonpersistent workspace Owner startup and confirmed terminal wiring",()=>{
  it("primary persistence installs one live Owner before shell and passes identical instance to core; earliest quiesce closes it",async()=>{
    const f=await preparedTranscriptStartup();
    // Production creates the canonical root before startup; the current controlled prepare mock does not.
    mkdirSync(f.dataRoot,{recursive:true});
    try{
      const {initialize}=await import("../features/sessions/chats-store");
      const {registerChatsIpc}=await import("../features/sessions/chats-ipc");
      f.deps.startPersistence?.();
      const first=vi.mocked(initialize).mock.calls.at(-1)?.[0];
      const wasInstalled=!!first,wasLive=first?.isLive()===true;
      await f.deps.startShell();await f.deps.startCore(m.shellResult);
      m.coreDeps.registerCoreIpc({ipc:m.ipcScope,runtime:m.agentRuntime,services:m.coreResult.services});
      const opts=vi.mocked(registerChatsIpc).mock.calls.at(-1)?.[1];
      const registrations=Array.from(m.resources.values()) as {id:string;phase:string;dispose:()=>unknown}[];
      const quiesce=registrations.filter(x=>x.phase==="quiesce");
      const authority=quiesce.find(x=>x.id==="workspace-binding-owner");
      const prior=first?.isLive();
      if(authority)await authority.dispose();
      const evidence={installed:wasInstalled,liveBeforeShell:wasLive,sameOwner:!!first&&opts?.workspaceBindingOwner===first,
        hasRealContentsCallback:typeof opts?.getChatContents==="function"&&opts.getChatContents()===m.chatWindow.webContents,firstQuiesce:quiesce[0]?.id,liveBeforeDispose:prior===true,terminal:first?.isLive()===false};
      console.log("B3_RESELECT_DEFAULT_EVIDENCE "+JSON.stringify(evidence));
      expect(evidence).toEqual({installed:true,liveBeforeShell:true,sameOwner:true,hasRealContentsCallback:true,firstQuiesce:"workspace-binding-owner",liveBeforeDispose:true,terminal:true});
    }finally{f.close();}
  });
});

describe("actual registered PLAN_SET_MODE IPC",()=>{
  it("requires the trusted active Code frame and its real host grant, never the renderer workspace spelling",async()=>{
    const {IPC}=await import("../../shared/ipc-channels");
    const {EventEmitter}=await import("node:events");
    const {directoryKey}=await import("../features/sessions/workspace-binding-owner");
    const actualStore=await vi.importActual<typeof import("../features/sessions/chats-store")>("../features/sessions/chats-store");
    const store=await import("../features/sessions/chats-store");
    const actualPlan=await vi.importActual<typeof import("../agent/tools/plan-mode")>("../agent/tools/plan-mode");
    const plans=await import("../agent/tools/plan-mode");
    const active=await vi.importActual<typeof import("../platform/interaction/active-chat-target")>("../platform/interaction/active-chat-target");
    const registry=active.createActiveChatTargetRegistry();
    const {activeChatTargetRegistry}=await import("../platform/interaction/active-chat-target");
    const root=mkdtempSync(path.join(tmpdir(),"firefly-plan-host-")),selected=path.join(root,"selected"),outside=path.join(root,"outside");
    mkdirSync(selected);mkdirSync(outside);
    const {realpathSync}=await import("node:fs");
    const canonical=realpathSync(selected);
    const fixture=await preparedTranscriptStartup(true);
    m.app.getPath.mockImplementation((name:string)=>name==="userData"?fixture.dataRoot:path.join(root,name));
    const contents=Object.assign(new EventEmitter(),{id:719,mainFrame:{},isDestroyed:()=>false,send:vi.fn()});
    m.chatWindow={...device(),webContents:contents,isVisible:()=>true};
    const deps=fixture.deps;
    let sessionId:string|undefined;
    try{
      // The default startup installs the only Owner into the actual store. No second authority.
      vi.mocked(store.initialize).mockImplementation(actualStore.initialize);
      deps.startPersistence?.();
      const owner=vi.mocked(store.initialize).mock.calls.at(-1)?.[0];
      expect(owner?.isLive()).toBe(true);
      if(!owner)throw new Error("fixture did not install workspace owner");
      const session=actualStore.createSession({mode:"code"},owner);sessionId=session.id;
      actualStore.setWorkspaceBinding(session.id,{workspaceRoot:canonical,boundAt:Date.now(),displayName:"selected"},{root:canonical,key:directoryKey(canonical)!});
      const binding=actualStore.getWorkspaceBinding(session.id);expect(binding?.bindingId).toBeTypeOf("string");
      registry.setActive({sender:contents as never,mode:"code",sessionId:session.id,rendererTargetId:"plan-active"});
      vi.mocked(store.captureWorkspaceBindingForAccess).mockImplementation(actualStore.captureWorkspaceBindingForAccess);
      vi.mocked(store.captureWorkspaceBindingForRun).mockImplementation(actualStore.captureWorkspaceBindingForRun);
      vi.mocked(store.getSessionForWorkspaceAccess).mockImplementation(actualStore.getSessionForWorkspaceAccess);
      vi.mocked(store.getSession).mockImplementation(actualStore.getSession);
      vi.mocked(store.getWorkspaceBinding).mockImplementation(actualStore.getWorkspaceBinding);
      vi.mocked(store.getSessionKind).mockImplementation(actualStore.getSessionKind);
      vi.mocked(activeChatTargetRegistry.getActive).mockImplementation(registry.getActive);
      vi.mocked(activeChatTargetRegistry.captureActiveSignal).mockImplementation(registry.captureActiveSignal);
      vi.mocked(plans.assertPlanForRun).mockImplementation(actualPlan.assertPlanForRun);
      vi.mocked(plans.getPlanState).mockImplementation(actualPlan.getPlanState);
      vi.mocked(plans.enterPlanDiscussing).mockImplementation(actualPlan.enterPlanDiscussing);
      vi.mocked(plans.exitPlanMode).mockImplementation(actualPlan.exitPlanMode);
      await deps.startShell();await deps.startCore(m.shellResult);
      m.coreDeps.registerCoreIpc({ipc:m.ipcScope,runtime:m.agentRuntime,services:m.coreResult.services});
      const {registerChatsIpc}=await import("../features/sessions/chats-ipc");
      expect(vi.mocked(registerChatsIpc).mock.calls.at(-1)?.[1]?.workspaceBindingOwner).toBe(owner);
      const registered=m.ipcScope.handle.mock.calls.find(([channel]:[string])=>channel===IPC.PLAN_SET_MODE);
      expect(registered).toBeDefined();
      const invoke=registered[1] as (event:unknown,payload:unknown)=>{ok:boolean};
      const event={sender:contents,senderFrame:contents.mainFrame};
      const foreign=await invoke({...event,senderFrame:{}},{conversationId:session.id,target:"on",workspaceRoot:canonical});
      actualPlan.exitPlanMode(session.id);
      const wrong=await invoke(event,{conversationId:session.id,target:"on",workspaceRoot:outside});
      const wrongPath=actualPlan.getPlanState(session.id)==="NORMAL"?null:path.resolve(actualPlan.getPlanPath(session.id));
      actualPlan.exitPlanMode(session.id);
      const bridge=await import("../features/chat/agui-bridge");
      vi.mocked(bridge.hasActiveConversationRun).mockImplementation(id=>id===session.id);
      expect(await invoke(event,{conversationId:session.id,target:"on"})).toMatchObject({ok:false,reason:"PLAN_SESSION_BUSY"});
      vi.mocked(bridge.hasActiveConversationRun).mockReturnValue(false);
      vi.mocked(store.isSessionQueueIdle).mockImplementation(actualStore.isSessionQueueIdle);
      actualStore.enqueuePendingMessage(session.id,{id:"queue-test",rawContent:"wait",visibleContent:"wait",attachments:[]});
      expect(await invoke(event,{conversationId:session.id,target:"on"})).toMatchObject({ok:false,reason:"PLAN_SESSION_BUSY"});
      expect(actualStore.claimPendingMessage(session.id)).toMatchObject({ok:true,claimed:true});
      expect(await invoke(event,{conversationId:session.id,target:"on"})).toMatchObject({ok:false,reason:"PLAN_SESSION_BUSY"});
      actualStore.completePendingDispatch(session.id,"queue-test");
      expect(actualPlan.getPlanState(session.id)).toBe("NORMAL");
      const legal=await invoke(event,{conversationId:session.id,target:"on",workspaceRoot:canonical});
      expect(legal.ok).toBe(true);expect(path.relative(canonical,path.resolve(actualPlan.getPlanPath(session.id))).startsWith("..")).toBe(false);
      expect({foreign:foreign.ok,wrong:wrong.ok,wrongPath}).toEqual({foreign:false,wrong:false,wrongPath:null});
    }finally{
      if(sessionId)actualPlan.exitPlanMode(sessionId);registry.dispose();
      fixture.close();vi.mocked(store.initialize).mockReset();
      for(const mock of [store.captureWorkspaceBindingForAccess,store.captureWorkspaceBindingForRun,store.getSessionForWorkspaceAccess,store.getSession,store.getWorkspaceBinding,activeChatTargetRegistry.getActive,activeChatTargetRegistry.captureActiveSignal,plans.enterPlanDiscussing,plans.exitPlanMode,plans.assertPlanForRun])vi.mocked(mock).mockReset();
      vi.mocked(store.getSessionKind).mockReset().mockReturnValue(null);
      vi.mocked(plans.getPlanState).mockReset().mockReturnValue("NORMAL");
      m.app.getPath.mockImplementation((name:string)=>"C:/app/"+name);
      rmSync(root,{recursive:true,force:true});
    }
  });
});


it("composes exactly the real terminal and private side IPC owners in the desktop startup, never admitting a foreign frame", async () => {
  const f = await preparedTranscriptStartup(true);
  try {
    f.deps.startPersistence?.();
    await f.deps.startShell(); await f.deps.startCore(m.shellResult);
    m.coreDeps.registerCoreIpc({ ipc: m.ipcScope, runtime: m.agentRuntime, services: m.coreResult.services });
    const terminalChannels = [IPC.USER_TERMINAL_OPEN, IPC.USER_TERMINAL_WRITE, IPC.USER_TERMINAL_RESIZE, IPC.USER_TERMINAL_READ,
      IPC.USER_TERMINAL_CLOSE, IPC.USER_TERMINAL_LIST_JOBS, IPC.USER_TERMINAL_STOP_JOB];
    const sideChannels = [IPC.SIDE_CHAT_OPEN, IPC.SIDE_CHAT_SEND, IPC.SIDE_CHAT_STATUS, IPC.SIDE_CHAT_CANCEL, IPC.SIDE_CHAT_CLOSE, IPC.SIDE_CHAT_CONFIGURE, IPC.SIDE_CHAT_APPROVAL_RESOLVE, IPC.SIDE_TASK_STATUS, IPC.SIDE_TASK_CONFIGURE];
    const calls = m.ipcScope.handle.mock.calls as Array<[string, (...args: unknown[]) => unknown]>;
    for (const channel of [...terminalChannels, ...sideChannels]) expect(calls.filter(([value]) => value === channel), channel).toHaveLength(1);
    expect(calls.some(([channel]) => channel === IPC.USER_TERMINAL_CHANGED || channel === IPC.SIDE_CHAT_EVENT)).toBe(false);
    const get = (channel: string) => calls.find(([key]) => key === channel)![1];
    const otherFrame = { sender: { id: 777 }, senderFrame: {} };
    const modalCalls = m.dialog.showMessageBox.mock.calls.length;
    expect(await get(IPC.USER_TERMINAL_OPEN)(otherFrame, "foreign-page", { sessionId: "parent", cols: 80, rows: 24 })).toEqual({ ok: false, code: "unauthorized" });
    await expect(get(IPC.SIDE_CHAT_OPEN)(otherFrame, "foreign-page", "parent")).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(m.dialog.showMessageBox.mock.calls).toHaveLength(modalCalls);
    expect(m.sideIngress.startSide).not.toHaveBeenCalled();
    const inspector = m.resources.get("inspector-backends");
    expect(inspector?.phase).toBe("quiesce");
    const registrations = [...m.resources.values()];
    expect(registrations.find((resource: { phase: string }) => resource.phase === "quiesce")?.id).toBe("workspace-binding-owner");
    await inspector.dispose();
    for (const channel of sideChannels) expect(m.ipcScope.removeHandler).toHaveBeenCalledWith(channel);
    expect(await get(IPC.USER_TERMINAL_OPEN)(otherFrame, "foreign-page", { sessionId: "parent", cols: 80, rows: 24 })).toEqual({ ok: false, code: "unauthorized" });
  } finally { f.close(); }
});

describe("real core order with the default MailHost assembly", () => {
  async function actualCoreFixture() {
    const fixture = await preparedTranscriptStartup(true);
    const deps = fixture.deps;
    deps.startPersistence?.();
    await deps.startShell();
    await deps.startCore(m.shellResult); // existing test seam only captures the real default dependency object
    const actual = await vi.importActual<typeof import("./core-bootstrap")>("./core-bootstrap");
    const services = { ...m.coreResult.services, llm: m.llmClient };
    const noOp = () => {};
    const core = {
      ...m.coreDeps,
      // Retain actual default startPlugins and registerCoreIpc. Only unrelated OS/UI startup is inert.
      migrateStagedExternalContent: noOp, createLowCostServices: () => services,
      initSandbox: noOp, initPlanMode: noOp, registerAllTools: noOp, initRag: noOp,
      createRuntime: () => m.agentRuntime,
      createChannels: () => ({ initialize: noOp, adaptersRegistered: Promise.resolve() }),
      createScheduler: () => ({ ...m.scheduler, initialize: noOp }),
      wireToastCenter: noOp,
      shell: { ...m.shellResult, chat: { load: noOp }, windowManager: {
        createPetWindow: noOp, onPetWindowReady: noOp, onPetWindowClosed: noOp,
        setPetWindowAlwaysOnTop: noOp, applyPetWindowZoom: noOp,
      } },
      readiness: { transition: noOp, markDegraded: noOp }, activation: { markReady: noOp },
      applyGeneralSettings: noOp, revealStartupWindows: async () => {}, markStartupWindowsReady: noOp,
    };
    return { start: () => actual.startCore(core), close: () => fixture.close(), root: fixture.dataRoot };
  }

  it("hands the same initialized MailHost to plugin bootstrap before Settings IPC and closes it once", async () => {
    const { startPluginV2Bootstrap } = await import("./plugin-v2-bootstrap");
    const { registerSettingsIpc } = await import("../features/settings/settings-ipc");
    const { start, close: cleanup, root } = await actualCoreFixture();
    try {
      let host: NonNullable<Parameters<typeof startPluginV2Bootstrap>[0]["mailHost"]> | undefined;
      let close: ReturnType<typeof vi.spyOn> | undefined;
      vi.mocked(startPluginV2Bootstrap).mockImplementationOnce(async input => {
        host = input.mailHost;
        expect(host, "MailHost must already exist when the real core starts plugins").toBeDefined();
        close = vi.spyOn(host!, "close");
        expect(m.resources.get("mail-host")?.phase).toBe("quiesce");
        // During bootstrap the controller has not been assigned. A compose must fail before load/transport.
        await expect(host!.compose({}, { caller: "firefly" } as never)).rejects.toThrow("MAIL_REVOKED");
        expect(existsSync(path.join(root, "mail-accounts.json"))).toBe(false);
        return m.pluginV2;
      });
      await start();
      const settings = vi.mocked(registerSettingsIpc).mock.calls.at(-1)?.[0];
      expect(settings?.mail).toBe(host?.command);
      expect(m.shutdown.register.mock.calls.filter(([r]:[{id:string}])=>r.id==="mail-host")).toHaveLength(1);
      await m.resources.get("mail-host").dispose();
      await m.resources.get("mail-host").dispose();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await m.resources.get("mail-host")?.dispose();
      cleanup();
    }
  });

  it("closes the initialized host exactly once when plugin bootstrap fails before Settings IPC", async () => {
    const { startPluginV2Bootstrap } = await import("./plugin-v2-bootstrap");
    const { registerSettingsIpc } = await import("../features/settings/settings-ipc");
    const { start, close: cleanup } = await actualCoreFixture();
    try {
      let close: ReturnType<typeof vi.spyOn> | undefined;
      vi.mocked(startPluginV2Bootstrap).mockImplementationOnce(async input => {
        expect(input.mailHost, "startup failure must still own an initialized MailHost").toBeDefined();
        close = vi.spyOn(input.mailHost!, "close");
        throw Error("TRUSTED_FIXTURE_PLUGIN_START_FAILED");
      });
      await expect(start()).rejects.toThrow("TRUSTED_FIXTURE_PLUGIN_START_FAILED");
      expect(registerSettingsIpc).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      await m.resources.get("mail-host").dispose();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await m.resources.get("mail-host")?.dispose();
      cleanup();
    }
  });
});