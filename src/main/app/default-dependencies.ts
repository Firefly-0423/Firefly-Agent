import {registerProjectRepairHost} from "../agent/tools/project-repair-observer";
import { availableDesktopControlModes } from "../platform/computer-use/desktop-control-availability";
import { DesktopControlGrant } from "../platform/computer-use/desktop-control-grant";
import { createDesktopControlOwner, type DesktopControlOwner } from "../agent/runtime/desktop-control-owner";
import { createDesktopControlTool } from "../agent/runtime/desktop-control-tool";
import {
  captureForegroundWindow,
  captureForegroundWindowPid,
  createForegroundExecutor,
  listDesktopWindowChoices,
  restoreForegroundWindow,
} from "../platform/computer-use/foreground-executor";
import { captureApprovalFocusSnapshot } from "../platform/computer-use/approval-focus-restore";
import { sameDesktopWindow } from "../platform/computer-use/desktop-action";
import { openDesktopControlDialog } from "../platform/windows/desktop-control-dialog";
import { selectDesktopWindow } from "../platform/windows/desktop-window-picker";
import { findPinnedForegroundDisplay, parseForegroundDisplayPin } from "../platform/computer-use/foreground-display-pin";
import { createSidebarLayoutStore } from "../features/sessions/sidebar-layout-store";
import { registerSidebarLayoutIpc } from "../features/sessions/sidebar-layout-ipc";
import { SIDEBAR_LAYOUT_IPC } from "../../shared/sidebar-layout";
import { registerDesktopAsrIpc } from "../platform/speech/asr/desktop-asr-ipc";
import type { TtsEngineId } from "../../shared/tts-types";
import { MinimaxTtsEngine } from "../platform/speech/tts/minimax-tts-engine";
import { MosslandTtsEngine } from "../platform/speech/tts/mossland-tts-engine";
import type { TtsEngine } from "../platform/speech/tts/tts-engine";
import { openTtsAudioCache } from "../platform/speech/tts/tts-cache";
import { ChatTtsService } from "../features/chat/chat-tts-service";
import { registerChatTtsIpc } from "../features/chat/chat-tts-ipc";
import { registerTtsSettingsIpc } from "../features/settings/tts-settings-ipc";
import { createMainDefaultMemory } from "../agent/memory-runtime/main-default-memory";
import { openProductionMemoryBackend } from "../memory/context/production-memory-backend";
import { registerMemorySettingsIpc } from "../memory/policy/memory-settings-ipc";
import { registerMemoryAutomationSettingsIpc } from "../memory/policy/memory-automation-settings-ipc";
import { registerTelemetryIpc } from "../features/telemetry/telemetry-ipc";
import {
  clearTelemetryData,
  exportTraceToOtlpJson,
  getTelemetryClearEpoch,
  getTelemetryTraceTree,
  initializeTelemetry,
  listTelemetryTraces,
  queryTelemetryDashboard,
  setTelemetryEnabled,
  shutdownTelemetry,
} from "../base/telemetry";
import { createBrowserWorkspaceExecutor } from "../agent/tools/browser-workspace-executor";
import { createMainDesktopMemory } from "../agent/memory-runtime/main-desktop-memory";
import { openDesktopMemoryBackend,desktopMemoryAdmissionMode } from "../agent/memory-runtime/desktop-memory-backend";
import { getConversationTranscriptStore } from "../conversation/transcript/conversation-transcript-store";
import { getAgentRunStore } from "../agent/loop/run-store";
import { startTranscriptPersistence } from "./transcript-startup";
import { createWorkspaceBindingOwner, type WorkspaceBindingOwner } from "../features/sessions/workspace-binding-owner";
import { createWorkspaceRestartLifecycle } from "../features/sessions/workspace-restart-lifecycle";
import { createIsolatedWorkspaceRestartCredentials,createPackagedWorkspaceRestartCredentials } from "../platform/security/workspace-restart-credentials";
import { FIREFLY_DATA_DIRECTORY,FIREFLY_V13_DATA_DIRECTORY } from "../base/identity/data-directory";
import { getStorageContext } from "../base/storage/storage-context";
import { app, BrowserWindow, dialog, globalShortcut, powerMonitor, screen, shell, type IpcMainInvokeEvent } from "electron";
import * as path from "path";
import * as fs from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { autoUpdater } from "electron-updater";
import { ensureGpuSandboxAcl } from "../base/identity/gpu-sandbox-acl";
import { getExternalContentPaths } from "../base/storage/external-content-paths";
import { migrateStagedExternalContent } from "../base/storage/external-content-migration";
import { logger, LogTag } from "../base/logging/logger";
import { renderBanner } from "../../shared/banner";
import { IPC } from "../../shared/ipc-channels";
import { isDev } from "../base/identity/env";
import {
  assertGeneralSettingsReadable,
  loadGeneralSettings,
  saveGeneralSettings,
  onGeneralSettingsChanged,
  loadTtsSettings,
  saveTtsSettings,
  getTtsSettingsSnapshot,
  toTtsSettingsSnapshot,
} from "../platform/settings/settings-facade";
import { getCurrentAppIconPath, markStartupPhaseReady, reactChatWindow, setGetCurrentAppIconPath, sidebarWindow, settingsWindow, } from "../platform/windows/window-state";
import { acquireSavedModelProfileLease, getDefaultModelProfile, getCachedSavedModelProfile, listCachedSavedModelProfileIds, loadModelSettings, saveModelSettings, onModelConnectionChanged } from "../model/config/model-settings";
import { registerSettingsIpc } from "../features/settings/settings-ipc";
import { applyGeneralSettings, handleGeneralSettingsChanged, syncVolcanoSearchMcp, } from "../features/settings/general-settings-lifecycle";
import { registerMemoryUserToolIpc } from "../features/memory/memory-user-ipc";
import { configureDocumentIndexQueue } from "../knowledge/rag/document-index-queue";
import { runDocumentIndexJob } from "../knowledge/rag/document-index-worker";
import { createLlmClient } from "../agent/services/llm/llm-client";
import { createEmbeddingIndexService } from "../agent/services/embedding/embedding-index-service";
import "../memory/legacy/rag-recall-source";
import { addL2MemoryVector, deleteUserMemoryVectors, flushRAGStore, flushRAGStoreSync, getEntriesBySource, initRAG, isUserMemoryVectorStoreReady, } from "../knowledge/rag";
import { createLocalEmbeddingProvider } from "../knowledge/rag/embedding";
import { toolRegistry } from "../tooling/registry/tool-registry";
import { setLive2dWorkSignalSender } from "../agent/runtime/live2d-work-signal";
import { registerAllTools } from "../agent/tools/tool-registration";
import { LspManager } from "../platform/lsp/manager";
import { initSandbox } from "../agent/sandbox/sandbox-exec";
import { assertPlanForRun, enterPlanDiscussing, exitPlanMode, getPlanState, initPlanPaths, initPlanStateBroadcaster, } from "../agent/tools/plan-mode";
import { initMcpManager, pruneMcpServersByIds } from "../agent/mcp/mcp-manager";
import { REMOVED_BUILTIN_MCP_IDS } from "../agent/mcp/sync-mcp-builtin";
import { registerAppUpdateIpc } from "../platform/updater/app-update-ipc";
import { createGitHubAppUpdateService, scheduleStartupUpdateCheck } from "../platform/updater/github-app-updater";
import { registerWindowSystemIpc } from "../features/sessions/window-system-ipc";
import { enqueueLLMTask } from "../model/queue/llm-queue";
import { registerPrivilegedSchemes, registerProtocolHandlers, } from "./protocols-bootstrap";
import { memoryStore } from "../memory/legacy/memory-store";
import { backupMemoryRagFiles, reconcileMemoryRag } from "../memory/legacy/memory-rag-reconciliation";
import { broadcastChatsChanged, projectSettledMessages, registerChatsIpc } from "../features/sessions/chats-ipc";
import { registerWorkspaceFilesIpc } from "../features/sessions/workspace-files-ipc";
import { createElectronBrowserService } from "../platform/browser/electron-browser-service";
import { createManualBrowserWorkspace } from "../platform/browser/manual-browser-workspace";
import { createBrowserDownloads } from "../platform/browser/browser-downloads";
import { createBrowserToolsHub } from "../platform/browser/browser-tools-hub";
import { createBrowserToolSettingsStore } from "../platform/browser/browser-tools-settings";
import { MANUAL_BROWSER_WORKSPACE_IPC } from "../../shared/manual-browser";
import { createStartupBrowserService } from "../platform/browser/browser-startup-config";
import { registerBrowserHostOwner, registerManualBrowserHostOwner } from "../platform/browser/browser-host-owner";
import { registerBrowserServiceIpc, registerManualBrowserWorkspaceIpc, installBrowserServiceLifecycle } from "../platform/browser/browser-service-ipc";
import { activeChatTargetRegistry } from "../platform/interaction/active-chat-target";
import { registerOpenInAppIpc } from "../features/sessions/open-in-app";
import { registerChatUiIpc, getActiveChatSessionId } from "../features/sessions/chat-ui-ipc";
import { createToastWindowController } from "../platform/toast/toast-window";
import { createToastService } from "../platform/toast/toast-service";
import { createApprovalReview } from "../platform/toast/approval-review";
import { answerApproval, getCurrentLevel, getPendingApproval } from "../platform/permission/permission";
import { toastEvents } from "../platform/interaction/toast-events";
import { createToastWindowShell } from "../platform/windows/create-toast-window";
import { clearComputerUseBannerPath, createComputerUseBannerWindowShell, positionComputerUseBannerWindow } from "../platform/windows/create-computer-use-banner-window";
import { createComputerUseOperatingEdge } from "../platform/windows/computer-use-operating-edge";
import { createBackgroundExecutor, createCuaComputerUseDriver } from "../platform/computer-use/cua-driver";
import { resolveCuaSupervisorPath } from "../platform/computer-use/job-supervisor";
import type { ComputerUseDriver } from "../platform/computer-use/driver";
import { ComputerUseLeaseGate } from "../platform/computer-use/lease-gate";
import {
  ComputerUseEmergencyStopController,
  DEFAULT_EMERGENCY_STOP_ACCELERATOR,
} from "../platform/computer-use/emergency-stop";
import { createComputerUseBannerController } from "../platform/computer-use/stop-banner";
import * as chatsStore from "../features/sessions/chats-store";
import { flush as flushTokenUsage } from "../base/storage/token-usage-store";
import { loadUserProfile } from "../base/storage/settings-store";
import { getAppIconPath } from "../platform/windows/app-icon";
import { findActiveConversationForRun, hasActiveConversationRun, isActiveConversationRun, registerAgUiIpc, type AguiTtsAutoReadHook } from "../features/chat/agui-bridge";
import { updateLocaleContext } from "../base/identity/locale-context";
import { initSkills, readExplicitlyEnabledSkills, rescanSkills, shippedSkillIds, skillRegistry } from "../knowledge/skills";
import { createExternalSkillService } from "../knowledge/skills/external-service";
import { registerExternalSkillsIpc } from "../knowledge/skills/external-ipc";
import { recoverExternalSkills } from "../knowledge/skills/external-install";
import { ExternalSkillStateStore } from "../knowledge/skills/external-state";
import { EXTERNAL_SKILL_REVIEWS } from "../knowledge/skills/external-reviews";
import type { ExternalHostSession } from "../knowledge/skills/external-types";
import { isPluginTaskRunnable } from "./plugin-task-runnable";
import { createSchedulerSubsystem } from "../features/scheduler/bootstrap";
import type { SchedulerSubsystem } from "../features/scheduler/bootstrap";
import { createChannelsSubsystem } from "../features/channels/bootstrap";
import { createLifecyclePublisher } from "../agent/runtime/lifecycle-publisher";
import { createPendingTurnLifecycle } from "../features/plugins/host/pending-turn-lifecycle";
import { forwardHostEventToPluginV2, startPluginV2Bootstrap } from "./plugin-v2-bootstrap";
import type { PluginV2HostController } from "../features/plugins/host/plugin-v2-services";
import { createAgentRuntime } from "../agent/runtime/agent-runtime";
import { createProactiveLifecycle } from "../features/proactive/proactive-lifecycle";
import { createSocialContextService } from "../agent/services/social-context/social-context-service";
import { createGitService } from "../platform/git/git-service";
import { resolveGitExecutable, type ResolvedGitExecutable } from "../platform/git/git-executable";
import { registerCodeGitIpc } from "../platform/git/code-git-ipc";
import { registerCodeReviewConfirmationIpc } from "../features/sessions/code-review-confirmation-ipc";
import { createLocalCodeReviewConfirmation } from "../features/sessions/code-review-confirmation";
import { createCodeWritePilot, getCodeWritePilotIsolationRoot } from "../features/sessions/code-write-pilot";
import { registerCodeWritePilotIpc } from "../features/sessions/code-write-pilot-ipc";
import { sessionRunOwners } from "../features/chat/session-run-owners";
import { within } from "../base/identity/runtime-profile";
import { workspaceHelperPath } from "../agent/tools/workspace-handle";
import { installSingleInstanceGuard } from "../base/identity/single-instance";
import { createWindowManager, type WindowManager } from "../platform/windows/window-manager";
import { createTray } from "../platform/windows/tray";
import { ADMISSION_ROOT } from "../features/diagnostics/memory-online-once/runner";
import { createMainProbeEntry } from "../features/diagnostics/memory-online-once/main-entry";
import { diagnosticSwitchesAllowed } from "../base/identity/startup-entry";
import { createSplashWindow } from "../base/identity/create-splash-window";
import { revealStartupWindows } from "../base/identity/startup-window-reveal";
import { bootstrapMusicService } from "../features/music/bootstrap";
import { initializeScreenshotService } from "../platform/screenshot/screenshot-lifecycle";
import { bootstrapConfigGetters } from "./bootstrap-config";
import { bootstrapPermission } from "../platform/permission/bootstrap";
import { observePermissionRegistration } from "../base/status/observed-permission-generation";
import { createInteractiveExecutionExclusion } from "../base/lifecycle/interactive-execution-exclusion";
import { registerInspectorBackends } from "./inspector-backends";
import { listOrdinarySessions, readOrdinarySession, readOrdinaryWorkspaceSession } from "./ordinary-session-reads";
import { isPrivateSideSession } from "../platform/interaction/side-chat-owner";
import { registerPopQuizIpc, registerPopQuizTool } from "../agent/runtime/pop-quiz";
import { createIpcScope } from "../base/ipc/ipc-scope";
import type { IpcScope } from "../base/ipc/ipc-scope";
import { createShutdownCoordinator } from "../base/lifecycle/shutdown";
import type { ShutdownCoordinator } from "../base/lifecycle/shutdown";
import { createStartupReadiness } from "../base/lifecycle/readiness";
import type { StartupReadiness } from "../base/lifecycle/readiness";
import { createWindowActivationBroker } from "../platform/windows/window-activation";
import type { WindowActivationBroker } from "../platform/windows/window-activation";
import { prepareBeforeReady } from "./pre-ready";
import { startShell } from "./shell-bootstrap";
import type { ShellResult } from "./shell-bootstrap";
import { startCore } from "./core-bootstrap";
import type { CoreServices, RegisterCoreIpcInput } from "./core-bootstrap";
import type { CoreResult } from "./core-bootstrap";
import { startBackground } from "./background";
import type { BackgroundDependencies } from "./background";
import { installUpdateShutdownFallback, type UpdateLifecycleLike } from "./electron-lifecycle";
import type { ApplicationDependencies } from "./application";

/**
 * 默认依赖装配：真正把各业务子系统接到启动阶段上的胶水层。
 * 只有 index.ts 会引用这里；application.ts 与各 bootstrap 模块看不到具体实现。
 * 本文件里的闭包只负责构造和转发，长期运行的任务必须由对应阶段显式启动。
 */

/** Loading 窗口最短展示毫秒数，从真正 show 的时刻开始算 */
const SPLASH_MIN_MS = 2500;
/** 受控退出的总超时毫秒数 */
const SHUTDOWN_TIMEOUT_MS = 10_000;

type DefaultMemory = ReturnType<typeof createMainDefaultMemory>;
type DesktopMemory = NonNullable<DefaultMemory> | ReturnType<typeof createMainDesktopMemory>;

// 向辅助窗口（聊天、侧栏、设置）逐个广播，已销毁的跳过
function broadcastToAuxWindows(channel: string, payload: unknown): void {
  [reactChatWindow, sidebarWindow, settingsWindow].forEach((win) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send(channel, payload);
  });
}

async function reconcileUserMemoryIndex(): Promise<void> {
  if (!isUserMemoryVectorStoreReady()) {
    console.warn("[Memory/RAG] reconciliation skipped: vector store is not writable");
    return;
  }
  const memoryAccess = {
    getMemories: () => memoryStore.getAllL2(),
    getVectors: () => getEntriesBySource("user_memory"),
    backup: async () => backupMemoryRagFiles(app.getPath("userData")),
    addVector: addL2MemoryVector,
  };
  const reconciliation: Parameters<typeof reconcileMemoryRag>[0] = {
    ...memoryAccess,
    markSynced: (l2Id, ragId) => memoryStore.markL2SyncStatus(l2Id, "synced", ragId),
    markSyncFailed: (l2Id, error) => memoryStore.markL2SyncStatus(l2Id, "sync_failed", undefined, error),
    deleteVectors: (ids) => deleteUserMemoryVectors(ids),
    warn: (message, error) => console.warn(`[Memory/RAG] ${message}:`, error),
  };
  const outcome = await reconcileMemoryRag(reconciliation);
  logger.info(LogTag.RAG, "reconciliation:", outcome);
}

// ---- 计划模式 IPC ----

type PlanSetModePayload = { conversationId?: string; target?: "on" | "off"; workspaceRoot?: string };

function handlePlanSetMode(event:IpcMainInvokeEvent,payload: PlanSetModePayload) {
  const conversationId = payload?.conversationId;
  const target = payload?.target;
  if (!conversationId) return { ok: false, reason: "缺少 conversationId" };
  if (target !== "on" && target !== "off") return { ok: false, reason: "target 必须是 on/off" };

  const host=reactChatWindow?.webContents;
  const trusted=()=>Boolean(host&&!host.isDestroyed()&&host===reactChatWindow?.webContents&&event.sender===host&&event.senderFrame===host.mainFrame);
  const authority=chatsStore.captureWorkspaceBindingForAccess(conversationId, trusted);
  if(authority!==undefined){
    if(!trusted()||!authority||!authority.directoryCurrent())return {ok:false,reason:"PLAN_WORKSPACE_NOT_CURRENT"};
    const active=activeChatTargetRegistry.getActive();
    if(active?.sessionId!==conversationId||active.mode!=="code"||active.webContentsId!==host?.id||
      chatsStore.getSessionKind(conversationId)?.mode!=="code")return {ok:false,reason:"PLAN_WORKSPACE_NOT_CURRENT"};
    if(payload.workspaceRoot!==undefined&&path.resolve(payload.workspaceRoot)!==authority.binding.workspaceRoot)return {ok:false,reason:"PLAN_WORKSPACE_NOT_CURRENT"};
  }
  const current = getPlanState(conversationId);
  if (target === "on") {
    // 已经处于计划模式时不做任何事
    if (current !== "NORMAL") {
      if(authority!==undefined){try{assertPlanForRun(conversationId,authority);}catch{return {ok:false,reason:"PLAN_WORKSPACE_NOT_CURRENT",state:current};}}
      return { ok: true, state: current };
    }
    const entered = enterPlanDiscussing(conversationId,authority===undefined?payload.workspaceRoot:authority?.binding.workspaceRoot,authority);
    return entered.ok
      ? { ok: true, state: getPlanState(conversationId) }
      : { ok: false, reason: entered.reason, state: current };
  }

  if(authority!==undefined&&current!=="NORMAL"){
    try{assertPlanForRun(conversationId,authority);}catch{
      // Explicit user off after a new authorized selection is recovery, not
      // an automatic downgrade of the stale execution into unrestricted tools.
      exitPlanMode(conversationId);return {ok:true,state:getPlanState(conversationId)};
    }
  }
  if (current === "EXECUTING") {
    return { ok: false, reason: "计划执行中，不可手动退出", state: current };
  }
  if (current === "NORMAL") return { ok: true, state: current };
  exitPlanMode(conversationId);
  return { ok: true, state: getPlanState(conversationId) };
}

function handlePlanGetState(payload: { conversationId?: string }) {
  const conversationId = payload?.conversationId;
  return conversationId ? { state: getPlanState(conversationId) } : { state: "NORMAL" as const };
}

// ---- 低成本服务 ----

function buildLowCostServices(shell: ShellResult, defaultMemory: DefaultMemory | null): CoreServices {
  const llm = createLlmClient();
  const embedding = createEmbeddingIndexService();
  const social = createSocialContextService({ llmClient: llm, enqueueLLMTask });
  const proactive = createProactiveLifecycle({ loadGeneralSettings, memoryHost:defaultMemory?.backgroundHost });
  // 主动聊天只做装配，触发器由 background 阶段启动
  proactive.initializeProactiveChatService();

  bootstrapConfigGetters({ loadGeneralSettings });

  // 把语言设置同步到 Locale Context
  const startupSettings = loadGeneralSettings();
  updateLocaleContext({
    uiLocale: startupSettings.language,
    dateLocale: startupSettings.language,
    asrLanguage: startupSettings.asrLanguage,
  });

  // 桌宠“工作中”信号：Agent 调用工具期间为 true
  setLive2dWorkSignalSender((working) => shell.windowManager.sendToPetWindow(IPC.LIVE2D_WORKING_CHANGED, working));

  // Git 可执行文件的探测结果在进程内缓存：成功一次后不再重复探测，
  // 免得启动高峰的偶发超时让 Git 面板误报；失败不缓存，下次重试
  let gitExecutable: ResolvedGitExecutable | null = null;
  const bundledGit = (): string =>
    app.isPackaged
      ? path.join(process.resourcesPath, "mingit", "cmd", "git.exe")
      : path.join(app.getAppPath(), "resources", "mingit", "cmd", "git.exe");
  const resolveCodeGit = async () => {
    gitExecutable ??= await resolveGitExecutable({ systemCommand: "git", bundledPath: bundledGit() });
    return gitExecutable;
  };
  const git = createGitService({ getSession: readOrdinaryWorkspaceSession, resolveExecutable: resolveCodeGit, getBundledLocalReviewGitPath: bundledGit });

  const lsp = new LspManager({ getServerOverrides: () => loadGeneralSettings().lspServerOverrides });

  // 截图服务：热键与原生 helper 的 IPC 在这里接好，预热留给 background
  const settingsForShell = loadGeneralSettings();
  const screenshot = initializeScreenshotService({
    initialHotkey: settingsForShell.screenshotHotkey ?? "Alt+Shift+S",
    getReactChatWindow: () => reactChatWindow,
    capturePetWindow: () => shell.windowManager.capturePetWindow(),
    ipc: shell.ipc,
  });

  const music = bootstrapMusicService({ enabled: settingsForShell.musicEnabled });

  // 更新服务：检查和下载按需触发，安装必须走受控退出
  const update = createGitHubAppUpdateService({ currentVersion: app.getVersion(), isPackaged: app.isPackaged });

  return { llm, social, embedding, proactive, git, resolveCodeGit, lsp, screenshot, music, update };
}

// ---- 提醒中心 ----

function wireToasts(
  input: { ipc: IpcScope; windowManager: unknown },
  activation: WindowActivationBroker,
  shutdown: ShutdownCoordinator,
): void {
  const windowCtl = createToastWindowController({
    createWindow: createToastWindowShell,
    getChatWindow: () => reactChatWindow,
    getDisplayMatching: (bounds) => screen.getDisplayMatching(bounds),
    getCursorScreenPoint: () => screen.getCursorScreenPoint(),
  });
  const service = createToastService({
    bus: toastEvents,
    window: windowCtl,
    activate: (request) => {
      activation.request(request);
    },
    // 音效开关每次弹出时现读，设置修改立刻生效
    isSoundEnabled: () => loadGeneralSettings().toastSoundEnabled,
    // 仅当事件带会话、聊天窗口聚焦且当前会话一致时才抑制通知；
    // 调度任务结果没有会话落点，永不抑制
    shouldSuppressNotify: (event) => {
      if (!event.sessionId) return false;
      const chat = reactChatWindow;
      if (!chat || chat.isDestroyed() || !chat.isFocused()) return false;
      return getActiveChatSessionId() === event.sessionId;
    },
    // toast“查看审批”：按审批 id 找原请求，原运行必须仍在它的会话里进行，才给批准。
    review: createApprovalReview({
      getPendingApproval,
      findActiveSessionForRun: findActiveConversationForRun,
      getSessionTitle: (sessionId) => readOrdinarySession(sessionId)?.title,
      answerApproval,
    }),
  });
  service.registerIpc(input.ipc);
  // 先建好隐藏窗口并预载页面，首次弹出没有延迟
  windowCtl.preload();
  shutdown.register({
    id: "toast-center",
    phase: "stopLocalResources",
    dispose: async () => {
      service.dispose();
      windowCtl.dispose();
    },
  });
}

// ---- 后台阶段依赖 ----

function buildBackgroundDeps(
  core: CoreResult,
  readiness: StartupReadiness,
  shutdown: ShutdownCoordinator,
  defaultMemory: DefaultMemory | null,
): BackgroundDependencies {
  const { services } = core;
  return {
    core,
    readiness,
    shutdown,
    channels: core.channels,
    scheduler: core.scheduler,
    pruneRemovedMcp: async () => {
      // 一次性清掉已下架的内置 MCP（如托管版 Firecrawl）
      const removedIds = await pruneMcpServersByIds([...REMOVED_BUILTIN_MCP_IDS]);
      if (removedIds.length) {
        logger.info(LogTag.MCP, "已清理遗留的已下架内置 MCP:", removedIds.join(", "));
      }
    },
    restoreMcp: (signal) => initMcpManager({ signal }),
    reconcileMemory: async (signal) => {
      if (signal.aborted || defaultMemory) return;
      try {
        await reconcileUserMemoryIndex();
      } catch (err) {
        console.warn("[Memory/RAG] startup reconciliation failed:", err);
        throw err;
      }
    },
    // Work/Code and application start do not initialize retrieval models. Chat loads opted-in local models on demand.
    scheduleEmbeddingRefresh: async () => {},
    initializeReranker: async () => {},
    prewarmScreenshot: async () => {
      await services.screenshot.prewarm();
    },
    scheduleUpdateCheck: async () => ({ dispose: scheduleStartupUpdateCheck(services.update) }),
    startProactiveTrigger: async () => {
      services.proactive.initializeProactiveTrigger();
      return { dispose: () => core.services.proactive.close() };
    },
  };
}

/** Binds the source window's cancellation before an auto-read run takes the playback seat. */
function withOwnerLifecycle(
  hook: AguiTtsAutoReadHook,
  bindOwner: ((ownerId: number) => boolean) | null,
): AguiTtsAutoReadHook {
  return {
    startAutoReadRun: (params) => {
      bindOwner?.(params.ownerId);
      return hook.startAutoReadRun(params);
    },
    pushAutoReadDelta: (runId, delta) => hook.pushAutoReadDelta(runId, delta),
    finishAutoReadRun: (runId) => hook.finishAutoReadRun(runId),
    abortAutoReadRun: (runId) => hook.abortAutoReadRun(runId),
  };
}

function readSkillModeOverrides() {
  assertGeneralSettingsReadable();
  return loadGeneralSettings().skillModeOverrides;
}

export function createDefaultApplicationDependencies(options?:{finishMigrationCredentialReview:()=>{cleared:number}}): ApplicationDependencies {
  const interactiveExecution = createInteractiveExecutionExclusion();
  // 只有真正拿到单实例锁之后才记为主进程
  let primaryProcess = false;
  let workspaceBindingOwner: WorkspaceBindingOwner | undefined;
  let workspaceRestart:ReturnType<typeof createWorkspaceRestartLifecycle>|undefined;
  const externalHost: ExternalHostSession = { runId: randomUUID(), isPrimaryProcess: () => primaryProcess };
  let externalSkillsIpc: ReturnType<typeof registerExternalSkillsIpc> | undefined;
  let workspaceFiles: ReturnType<typeof registerWorkspaceFilesIpc> | undefined;
  let desktopAsr: ReturnType<typeof registerDesktopAsrIpc> | undefined;
  // Agent Runtime 比插件管理器先构造，这里用一个可后填的引用在运行期转发宿主事件
  let pluginV2: PluginV2HostController | undefined;

  const hasSwitch = (name: string): boolean => app.commandLine?.hasSwitch(name) === true;

  // 仅限显式的诊断启动。开关只启用界面，不会创建或重置额度；
  // 启动期绑定只触碰固定的 E: 盘非密钥准入文件，Profile 查询只读缓存。
  // 安装版忽略一次性诊断参数，与 src/main/index.ts 的入口分流使用同一判定。
  const memoryOnlineEntry = createMainProbeEntry(hasSwitch("firefly-memory-online-once") && diagnosticSwitchesAllowed(app.isPackaged), {
    root: ADMISSION_ROOT,
    resolveProfile: getCachedSavedModelProfile,
    listProfileIds: listCachedSavedModelProfileIds,
    fetch: (...args) => globalThis.fetch(...args),
    now: Date.now,
    show: (options) => dialog.showMessageBox(options),
  });
  app.once("will-quit", () => memoryOnlineEntry?.cancel());

  const forwardToPlugins = (event: string, payload: unknown): Promise<void> => {
    if (pluginV2) {
      forwardHostEventToPluginV2(pluginV2, event, payload);
    }
    return Promise.resolve();
  };

  // 插件系统就绪之前发布的事件没人监听，直接丢弃
  const lifecyclePublisher = createLifecyclePublisher({ publish: forwardToPlugins });
  // 桌面轮次协调器：turn:finished 要等到“终态”和“渲染端落盘确认”都满足；
  // 计时器都是 unref 的，退出前统一清理，不会发布任何事件
  const pendingTurnLifecycle = createPendingTurnLifecycle({
    publisher: lifecyclePublisher,
    onAbandon: (runId, reason) => {
      console.warn(`[plugins] 桌面轮次事件放弃发布: runId=${runId} reason=${reason}`);
    },
  });
  app.on("will-quit", () => pendingTurnLifecycle.disposeAll());

  const readiness = createStartupReadiness();
  const activation = createWindowActivationBroker();
  const shutdown = createShutdownCoordinator({
    readiness,
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    beforeShutdown: () => workspaceFiles?.confirmBeforeShutdown() ?? Promise.resolve(true),
    prepareCleanShutdown: reason=>workspaceRestart?.prepareCleanQuit(reason),
  });
  // Confirmed quit closes grants before any later quiesce resource can run.
  shutdown.register({ id: "workspace-binding-owner", phase: "quiesce", dispose: () => {if(workspaceRestart)workspaceRestart.freeze();else workspaceBindingOwner?.dispose();} });

  // ---- 电脑操作安全门与急停（C1：总开关默认关闭，输入保持禁用） ----
  let computerUseDriver: ComputerUseDriver | null = null;
  let desktopOwner: DesktopControlOwner | undefined;
  const getOrCreateComputerUseDriver = (): ComputerUseDriver => {
    if (!computerUseDriver) {
      computerUseDriver = createCuaComputerUseDriver({
        resourcesDirectory: process.resourcesPath,
        manifestPath: path.join(app.getAppPath(), "vendor", "cua-driver-manifest.json"),
      });
    }
    return computerUseDriver;
  };
  // Declared before the gate reads it; the controller is created right below.
  let computerUseInputReady = (): boolean => false;
  let onComputerUseLeaseAcquired: (() => void) | undefined;
  let onComputerUseLeaseEnded: (() => void) | undefined;
  let restoredDesktopControl: DesktopControlGrant | undefined;
  const computerUseGate = new ComputerUseLeaseGate({
    enabled: false,
    inputEnabled: false,
    inputPreconditions: () => computerUseInputReady(),
    onLeaseAcquired: () => onComputerUseLeaseAcquired?.(),
    onLeaseEnded: () => onComputerUseLeaseEnded?.(),
  });
  const computerUseEmergencyStop = new ComputerUseEmergencyStopController({
    gate: computerUseGate,
    getDriver: source => {
      const driver = computerUseDriver;
      const target = desktopOwner?.captureStopTarget();
      if (!target) return driver;
      const generation = computerUseGate.getGeneration();
      return {
        isCurrent: target.isCurrent,
        cancel: async () => {
          const reason = source === "shortcut" || source === "banner" ? "interrupted" : undefined;
          await Promise.all([target.stop(reason), driver?.cancel()]);
        },
        emergencyStop: async () => {
          const [, report] = await Promise.all([target.stop(), driver?.emergencyStop()]);
          return report ?? { generation, processExited: true, processTreeReaped: true };
        },
      };
    },
    shortcut: globalShortcut,
    accelerator: DEFAULT_EMERGENCY_STOP_ACCELERATOR,
  });
  onComputerUseLeaseAcquired = () => {
    computerUseEmergencyStop.registerShortcut();
  };
  onComputerUseLeaseEnded = () => {
    computerUseEmergencyStop.unregisterShortcut();
  };
  let foregroundDisplay: ReturnType<typeof screen.getPrimaryDisplay> | undefined;
  const computerUseBanner = createComputerUseBannerController({
    createWindow: createComputerUseBannerWindowShell,
    positionWindow: (win, detailed) => positionComputerUseBannerWindow(win, detailed, foregroundDisplay?.workArea),
    operatingEdge: createComputerUseOperatingEdge(() => foregroundDisplay?.bounds),
    onTriggerStop: () => computerUseEmergencyStop.trigger("banner"),
    accelerator: DEFAULT_EMERGENCY_STOP_ACCELERATOR,
  });
  computerUseEmergencyStop.attachBanner(computerUseBanner);
  const desktopLocations = () => {
    const appPath = app.getAppPath();
    return { appPath, binaryPath: path.join(appPath, "native", "target", "debug", "firefly-desktop-input.exe"),
      resourcesDirectory: path.join(appPath, "resources"), manifestPath: path.join(appPath, "vendor", "cua-driver-manifest.json") };
  };
  function getDesktopControlAvailableModes() {
    const locations = desktopLocations();
    const isFile = (file: string) => {
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      return entry?.isFile() === true && !entry.isSymbolicLink();
    };
    return availableDesktopControlModes({
      platform: process.platform, arch: process.arch, packaged: app.isPackaged,
      development: getStorageContext().profile.kind === "development", registered: !!desktopOwner,
      hasInputHelper: () => isFile(locations.binaryPath),
      hasBackgroundDriver: () => !!resolveCuaSupervisorPath(locations) && isFile(locations.manifestPath)
        && isFile(path.join(locations.resourcesDirectory, "bin", "cua-driver", "cua-driver.exe")),
    });
  }
  function registerDesktopControl(windowManager: WindowManager, desktopControl: DesktopControlGrant): void {
    if (process.platform !== "win32" || app.isPackaged || desktopOwner || getStorageContext().profile.kind !== "development") return;
    const { appPath, binaryPath, resourcesDirectory, manifestPath } = desktopLocations();
    const privateObservationTrial = hasSwitch("firefly-p21-private-desktop") && !!getStorageContext().profile.isolationRoot;
    const privateClickTrial = privateObservationTrial && hasSwitch("firefly-p21-private-desktop-click");
    const pinRequested = hasSwitch("firefly-p21-private-display-pin");
    const pin = privateObservationTrial && pinRequested
      ? parseForegroundDisplayPin(app.commandLine.getSwitchValue("firefly-p21-private-display-pin")) : undefined;
    const physical = (display: ReturnType<typeof screen.getPrimaryDisplay>) => {
      const { x, y, width, height } = screen.dipToScreenRect(null, display.bounds);
      return { left: x, top: y, width, height };
    };
    const desktopAppearance = () => {
      const { uiTheme, uiColors, uiFontSize } = loadGeneralSettings();
      return { uiTheme, uiColors, uiFontSize };
    };
    const approvalFocusPorts = {
      capture: (signal: AbortSignal) => captureForegroundWindow(binaryPath, signal),
      restore: (expectedCurrentPid: number, target: Parameters<typeof restoreForegroundWindow>[2], signal: AbortSignal) =>
        restoreForegroundWindow(binaryPath, expectedCurrentPid, target, signal),
    };
    let foregroundSessionGeneration = 0;
    const owner = createDesktopControlOwner({
      tryAcquireExclusive: () => interactiveExecution.tryAcquire("cua"),
      getGrant: () => desktopControl.getGrant(),
      getSelectedMode: () => desktopControl.selectedMode,
      async authorize(mode, access) {
        const host = reactChatWindow;
        const scoped = access.lane === "march7";
        const modeCurrent = () => scoped
          ? mode === "background" && desktopControl.selectedMode !== "readonly"
          : desktopControl.selectedMode === mode;
        if (!host || host.isDestroyed() || !access.valid() || !modeCurrent()) return null;
        const before = scoped ? undefined : desktopControl.getGrant();
        const epoch = desktopControl.signal;
        const signal = AbortSignal.any([access.signal, epoch]);
        if (signal.aborted) return null;
        const current = () => !signal.aborted && !host.isDestroyed() && reactChatWindow === host && access.valid() && modeCurrent();
        const focusSnapshot = await captureApprovalFocusSnapshot(approvalFocusPorts, signal, current);
        let focusIntact = true;
        let focusLostReason: string | undefined;
        let focusRestored = false;
        const restoreFocus = async () => {
          if (focusRestored) return;
          focusRestored = true;
          if (!focusSnapshot) {
            logger.info(LogTag.Runtime, "desktop-control.focus-restore", {
              phase: "authorize", hasSnapshot: false, focusIntact, focusLostReason, reason: "no_snapshot",
            });
            return;
          }
          const outcome = await focusSnapshot.restore(process.pid, signal, current, { focusIntact });
          logger.info(LogTag.Runtime, "desktop-control.focus-restore", {
            phase: "authorize", hasSnapshot: true, focusIntact, focusLostReason, reason: outcome.reason,
          });
        };
        try {
          const result = await openDesktopControlDialog(host, {
            kind: "consent", actor: scoped ? "三月七" : "流萤", mode, duration: scoped ? "task" : "day",
          }, signal, current, desktopAppearance(), {
            onFocusLost: (reason) => { focusIntact = false; focusLostReason ??= reason ?? "unknown"; },
            verifyOsForeground: async () => (await captureForegroundWindowPid(binaryPath, signal).catch(() => null)) === process.pid,
          });
          if (result?.kind !== "allow" || !current()) {
            await restoreFocus();
            return null;
          }
          if (scoped) {
            await restoreFocus();
            if (!current()) return null;
            return desktopControl.grantBackgroundTask(epoch, access.signal);
          }
          if (!before) {
            await restoreFocus();
            return null;
          }
          await restoreFocus();
          if (!current()) return null;
          if (mode === "foreground") {
            // Windows may still be compositing the dismissed native dialog.
            // Never send that transition frame as the first authorized observation.
            await new Promise<void>(resolve => setTimeout(resolve, 180));
            if (!current()) return null;
          }
          try { return desktopControl.grant(mode, before); }
          catch { return null; }
        } finally {
          await restoreFocus();
        }
      },
      ...(privateClickTrial ? { async approvePrivateClick(click, access, signal) {
        const host = reactChatWindow;
        const current = () => !signal.aborted && access.valid() && reactChatWindow === host && !!host && !host.isDestroyed();
        if (!host || host.isDestroyed() || !host.isVisible() || signal.aborted || !access.valid()) return false;
        const focusSnapshot = await captureApprovalFocusSnapshot(approvalFocusPorts, signal, current);
        let focusIntact = true;
        let focusRestored = false;
        const onHostBlur = () => { focusIntact = false; };
        host.on("blur", onHostBlur);
        const restoreFocus = async () => {
          if (focusRestored || !focusSnapshot) return;
          focusRestored = true;
          await focusSnapshot.restore(process.pid, signal, current, { focusIntact });
        };
        try {
          const result = await dialog.showMessageBox(host, {
            type: "warning", title: "流萤 · 三月七单次点击", buttons: ["取消", "允许这一次点击"],
            defaultId: 0, cancelId: 0, signal,
            message: "是否允许在当前授权显示器上执行一次点击？",
            detail: "本轮目标：" + click.goal.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 240)
              + "\n原图位置：(" + click.x + ", " + click.y + ")\n只允许这一处点击；审批期间画面变化就不执行。",
          });
          if (result.response !== 1 || !current()) {
            await restoreFocus();
            return false;
          }
          await restoreFocus();
          if (!current()) return false;
          await new Promise<void>(resolve => setTimeout(resolve, 180));
          return current();
        } finally {
          host.off("blur", onHostBlur);
          await restoreFocus();
        }
      } } : {}),
      grantSignal: () => desktopControl.signal,
      releaseBackgroundTask: grant => desktopControl.releaseBackgroundTask(grant),
      isGrantCurrent: grant => grant.mode !== "readonly" && desktopControl.accepts(grant, grant.mode),
      getForegroundDisplay() {
        foregroundDisplay = pinRequested
          ? findPinnedForegroundDisplay(pin, screen.getAllDisplays(), screen.getPrimaryDisplay().id, physical)
          : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        return foregroundDisplay ? physical(foregroundDisplay) : null;
      },
      screenExecutor: () => createForegroundExecutor({ binaryPath, authority: desktopControl,
        clearBannerPath: (display, action) => clearComputerUseBannerPath(display, action, foregroundDisplay?.workArea) }),
      executor: () => createBackgroundExecutor({ resourcesDirectory, manifestPath, binaryPath,
          supervisorPath: resolveCuaSupervisorPath({ appPath, resourcesDirectory }) ?? undefined }, desktopControl),
      async refreshWindow(window, signal) {
        const candidates = await listDesktopWindowChoices(binaryPath, signal);
        return candidates.find(next => sameDesktopWindow(next.window, window))?.window ?? null;
      },
      async pick(_mode, signal, access) {
        const host = reactChatWindow;
        if (!host) return null;
        const current = () => reactChatWindow === host && !host.isDestroyed() && host.isVisible() && access.valid();
        return selectDesktopWindow({
          actor: access.lane === "march7" ? "三月七" : "流萤", signal, isCurrent: current,
          list: scope => listDesktopWindowChoices(binaryPath, scope),
          async icon(file) {
            const image = await app.getFileIcon(file, { size: "small" });
            return image.isEmpty() ? undefined : image.toDataURL();
          },
          async present(view) {
            const focusSnapshot = await captureApprovalFocusSnapshot(approvalFocusPorts, signal, current);
            let focusIntact = true;
            let focusLostReason: string | undefined;
            try {
              const selected = await openDesktopControlDialog(host, view, signal, current, desktopAppearance(), {
                onFocusLost: (reason) => { focusIntact = false; focusLostReason ??= reason ?? "unknown"; },
                verifyOsForeground: async () => (await captureForegroundWindowPid(binaryPath, signal).catch(() => null)) === process.pid,
              });
              return selected?.kind === "choose" ? selected : null;
            } finally {
              if (!focusSnapshot) {
                logger.info(LogTag.Runtime, "desktop-control.focus-restore", {
                  phase: "pick", hasSnapshot: false, focusIntact, focusLostReason, reason: "no_snapshot",
                });
              } else {
                const outcome = await focusSnapshot.restore(process.pid, signal, current, { focusIntact });
                logger.info(LogTag.Runtime, "desktop-control.focus-restore", {
                  phase: "pick", hasSnapshot: true, focusIntact, focusLostReason, reason: outcome.reason,
                });
              }
            }
          },
        });
      },
      beginForeground() {
        computerUseBanner.preload();
        if (!computerUseEmergencyStop.isBannerAlive() || !computerUseEmergencyStop.registerShortcut()) return null;
        const sessionGeneration = ++foregroundSessionGeneration;
        const pet = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && windowManager.isPetWindowSender(w.webContents.id));
        const restorePet = !!pet?.isVisible();
        if (restorePet) pet!.hide();
        computerUseBanner.setStatus("observing");
        return {
          acting: () => {
            if (sessionGeneration === foregroundSessionGeneration) computerUseBanner.setStatus("acting");
          },
          release(reaped) {
            if (sessionGeneration !== foregroundSessionGeneration) return;
            if (!reaped) {
              computerUseBanner.setStoppedConfirmed({ generation: computerUseGate.getGeneration(), processExited: false, processTreeReaped: false });
              return;
            }
            computerUseEmergencyStop.unregisterShortcut();
            if (restorePet && pet && !pet.isDestroyed() && !pet.isVisible()) pet.showInactive();
            computerUseBanner.hide();
            foregroundDisplay = undefined;
          },
        };
      },
    });
    desktopOwner = owner;
    toolRegistry.register(createDesktopControlTool(owner, lane => {
      const mode = owner.selectedMode(lane);
      return mode !== "readonly" && getDesktopControlAvailableModes().includes(mode);
    }, privateObservationTrial ? { privateObservationTrial: true } : undefined));
  }
  computerUseInputReady = () => computerUseEmergencyStop.isShortcutRegistered() && computerUseEmergencyStop.isBannerAlive()
    && resolveCuaSupervisorPath({ resourcesDirectory: process.resourcesPath, appPath: app.getAppPath() }) !== null;
  shutdown.register({
    id: "computer-use-emergency-stop",
    phase: "stopActiveWork",
    dispose: async () => {
      restoredDesktopControl?.dispose();
      await computerUseEmergencyStop.dispose();
      computerUseBanner.dispose();
      computerUseDriver = null;
    },
  });

  // ---- 桌面记忆：仅由 Main 在启动时显式开启，渲染端没有开关、凭据、根目录或 actor 令牌 ----
  const memoryAdmissionMode = desktopMemoryAdmissionMode(hasSwitch, getStorageContext().profile.kind);
  const memoryEnabled = hasSwitch("firefly-memory-controlled");
  const memoryProfileId = () => getDefaultModelProfile(loadModelSettings())?.id;
  const controlledMemory = memoryEnabled
    ? createMainDesktopMemory({
        enabled: true,
        getChatWindow: () => reactChatWindow,
        targets: activeChatTargetRegistry,
        getSession: readOrdinarySession,
        listSessionIds: () => listOrdinarySessions({ mode: "chat" }).map((session) => session.id),
        isControlledSession: (session) => session.modelProfileId === memoryProfileId(),
        store: getConversationTranscriptStore(getStorageContext().dataRoot),
        openBackend: () =>
          openDesktopMemoryBackend({
            profileId: memoryProfileId,
            ...(memoryAdmissionMode ? { admissionMode: memoryAdmissionMode } : {}),
          }),
      })
    : null;
  const batchPreview = getStorageContext().profile.kind === "smoke" && hasSwitch("firefly-f1-preview");
  let lessonEvidence:ReturnType<typeof createMainDefaultMemory>["projectLessons"]["prepare"]|undefined;
  const defaultMemory = memoryEnabled
    ? null
    : createMainDefaultMemory({
        ...{prepareRunEvidence: (...args:Parameters<NonNullable<typeof lessonEvidence>>)=>lessonEvidence?.(...args)??Promise.resolve([])},
        systemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
        getChatWindow: () => reactChatWindow,
        getSettingsWindow: () => settingsWindow,
        targets: activeChatTargetRegistry,
        getSession: chatsStore.getSession,
        getSessionModelSelectionRevision: chatsStore.getSessionModelSelectionRevision,
        getSessionForWorkspaceAccess: chatsStore.getSessionForWorkspaceAccess,
        captureWorkspaceBindingForRun: chatsStore.captureWorkspaceBindingForRun,
        getSessionKind: chatsStore.getSessionKind,
        lookupSessionTitles: chatsStore.lookupSessionTitles,
        listSessionIds: () => listOrdinarySessions().map((session) => session.id),
        listProjectBindings: () =>
          listOrdinarySessions().map((session) => ({
            workspaceRoot: session.workspaceRoot,
            displayName: session.workspaceDisplayName,
          })),
        store: getConversationTranscriptStore(getStorageContext().dataRoot),
        settings: loadModelSettings,
        onCheckpointChanged: () => broadcastChatsChanged(),
        ...(batchPreview?{batchPreviewUseModel:true,batchPreviewRestrictLoopback:true,openBackend:()=>openProductionMemoryBackend({enableBatchJournal:true})}:{}),
        runReader:(runs=>({get:(runId:string)=>runs.evidence(runId),session:(runId:string)=>runs.session(runId)}))(getAgentRunStore(getStorageContext().dataRoot)),
      });
  lessonEvidence=defaultMemory?.projectLessons.prepare;
  const releaseRepairObserver=defaultMemory?registerProjectRepairHost(defaultMemory.projectLessons.resolveHost):()=>{};
  shutdown.register({id:"project-repair-observer",phase:"quiesce",dispose:releaseRepairObserver});
  const desktopMemory: DesktopMemory | null = defaultMemory ?? controlledMemory;

  const releaseMemoryModelRefresh = onModelConnectionChanged(() => defaultMemory?.refreshModels());
  shutdown.register({ id: "memory-model-refresh", phase: "quiesce", dispose: releaseMemoryModelRefresh });
  if (desktopMemory) {
    shutdown.register({ id: "desktop-memory-admission", phase: "quiesce", dispose: () => desktopMemory.quiesce() });
    shutdown.register({ id: "desktop-memory-resources", phase: "stopLocalResources", dispose: () => desktopMemory.close() });
  }

  // ---- 浏览器宿主 ----
  let browserService: ReturnType<typeof createElectronBrowserService> | undefined;
  let manualBrowserService: ReturnType<typeof createManualBrowserWorkspace> | undefined;
  type BrowserHost = {
    window: BrowserWindow;
    binding: ReturnType<typeof registerBrowserHostOwner>;
    manualBinding: ReturnType<typeof registerManualBrowserHostOwner>;
  };
  const browserHosts = new Map<BrowserWindow, BrowserHost>();

  const liveBrowserHosts = (): BrowserHost[] => {
    const live: BrowserHost[] = [];
    for (const [win, host] of browserHosts) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) {
        browserHosts.delete(win);
        continue;
      }
      live.push(host);
    }
    return live;
  };

  // 当前宿主窗口仍然存活，且满足筛选条件时返回
  const liveHostFor = (accept: (win: BrowserWindow) => boolean = () => true) =>
    liveBrowserHosts().find((host) => accept(host.window));

  // 统一裁决聊天主窗关闭时受影响的浏览器租约：只收回租约与页面，不中止智能体运行本身
  const collectHostCloseDecision = (closingHost: unknown): { revokeAllLeases?: boolean; affectedConversations?: readonly string[] } => {
    const closing = [...browserHosts.values()].find((entry) => entry.window === closingHost);
    const remaining = liveBrowserHosts().filter((entry) => entry.window !== closingHost);
    if (remaining.length === 0) return { revokeAllLeases: true };
    return { affectedConversations: closing?.binding.listLeasedConversations?.() ?? [] };
  };

  const getBrowserService = () => {
    if (browserService) return browserService;
    const created = createStartupBrowserService({
      profile: getStorageContext().profile,
      onChanged: (owner, page) => {
        const host = liveHostFor((win) => win === owner.host);
        if (!host) return;
        const currentOwner = host.binding.getCurrentOwner?.();
        if (!currentOwner || currentOwner.conversationId !== page.conversationId || currentOwner.generation !== owner.generation) {
          return;
        }
        host.window.webContents.send(IPC.BROWSER_CHANGED, page);
      },
    });
    created?.setHostClosePolicy?.(collectHostCloseDecision);
    browserService = created;
    app.once("will-quit", installBrowserServiceLifecycle(app, created, shutdown, "browser-service"));
    return created;
  };

  const getManualBrowserWorkspace = () => {
    if (manualBrowserService) return manualBrowserService;
    // 窗口级浏览器工具：下载及其设置对整个窗口生效，标签页工具直接作用于标签自己的页面
    const toolSettings = createBrowserToolSettingsStore(
      path.join(getStorageContext().dataRoot, "browser", "tools-settings.json"),
    );
    const sendToBrowserWindow = (channel: string, payload: unknown, only?: unknown) => {
      const host = liveHostFor((win) => only === undefined || win === only);
      if (host) host.window.webContents.send(channel, payload);
    };
    const browserDownloads = createBrowserDownloads({
      getSettings: () => toolSettings.get(),
      defaultDirectory: () => app.getPath("downloads"),
      exists: (candidate) => fs.existsSync(candidate),
      ensureDirectory: (directory) => {
        fs.mkdirSync(directory, { recursive: true });
      },
      openPath: (target) => shell.openPath(target),
      showInFolder: (target) => shell.showItemInFolder(target),
      now: () => Date.now(),
      newId: () => randomUUID(),
      onChange: (downloads) => sendToBrowserWindow(MANUAL_BROWSER_WORKSPACE_IPC.toolsChanged, { kind: "downloads", downloads }),
    });
    shutdown.register({ id: "browser-downloads", phase: "quiesce", dispose: () => browserDownloads.dispose() });

    const toolsHub = createBrowserToolsHub({
      downloads: browserDownloads,
      settings: toolSettings,
      now: () => new Date(),
      emit: (host, change) => sendToBrowserWindow(MANUAL_BROWSER_WORKSPACE_IPC.toolsChanged, change, host),
      dialogs: {
        saveScreenshot: async (host, png, suggestedName) => {
          const picked = await dialog.showSaveDialog(host as BrowserWindow, {
            defaultPath: path.join(app.getPath("pictures"), suggestedName),
            filters: [{ name: "PNG", extensions: ["png"] }],
          });
          if (picked.canceled || !picked.filePath) return false;
          await fs.promises.writeFile(picked.filePath, png);
          return true;
        },
        chooseFolder: async (host) => {
          const picked = await dialog.showOpenDialog(host as BrowserWindow, {
            properties: ["openDirectory", "createDirectory"],
          });
          return picked.canceled ? null : picked.filePaths[0] ?? null;
        },
      },
    });

    const created = createManualBrowserWorkspace({
      tools: toolsHub,
      isRunActive: isActiveConversationRun,
      captureTaskForeground: (owner,run) => {
        const target=activeChatTargetRegistry.getActive();
        if (!target || target.mode==="chat" || target.sessionId!==run.conversationId || target.webContentsId!==owner.host.webContents.id || !isActiveConversationRun(run.conversationId,run.runId)) return;
        return activeChatTargetRegistry.captureActiveSignal();
      },
      onTaskEntryChanged: owner => sendToBrowserWindow(MANUAL_BROWSER_WORKSPACE_IPC.taskEntryChanged, null, owner.host),
      createService: (onChanged) =>
        createStartupBrowserService({
          profile: getStorageContext().profile,
          onChanged,
          acceptDownload: (_owner, item) => browserDownloads.handle(item),
        }),
      onChanged: (owner, page) => {
        const host = liveHostFor((win) => win === owner.host);
        if (host) host.window.webContents.send(MANUAL_BROWSER_WORKSPACE_IPC.changed, page);
      },
    });
    manualBrowserService = created;
    const offSessionDeleted = activeChatTargetRegistry.onSessionDeleted?.((id) => {
      created.revokeConversation(id);
    });
    if (offSessionDeleted) {
      shutdown.register({ id: "manual-browser-session-deleted", phase: "quiesce", dispose: () => offSessionDeleted() });
    }
    app.once("will-quit", installBrowserServiceLifecycle(app, created, shutdown, "manual-browser-service"));
    return created;
  };

  const bindBrowserHost = (window: BrowserWindow): void => {
    externalSkillsIpc?.refreshHost();
    const existing = browserHosts.get(window);
    if (existing) {
      existing.binding.dispose();
      existing.manualBinding.dispose();
      browserHosts.delete(window);
    }
    const binding = registerBrowserHostOwner({
      host: window,
      profile: getStorageContext().profile,
      targets: activeChatTargetRegistry,
      service: getBrowserService(),
      readSession: readOrdinarySession,
      validateSession: (id) => readOrdinarySession(id) !== null,
      isRunActive: isActiveConversationRun,
    });
    const manualBinding = registerManualBrowserHostOwner({
      host: window,
      profile: getStorageContext().profile,
      service: getManualBrowserWorkspace(),
    });
    const current: BrowserHost = { window, binding, manualBinding };
    browserHosts.set(window, current);
    window.once("closed", () => {
      externalSkillsIpc?.refreshHost();
      const decision = collectHostCloseDecision(window);
      browserHosts.delete(window);
      if (decision.revokeAllLeases) {
        browserService?.revokeAllLeases?.();
      }
      binding.dispose();
      manualBinding.dispose();
    });
  };

  const makeShellWindowManager = () => createWindowManager({
    onChatWindowCreated: bindBrowserHost,
    getCurrentAppIconPath,
    isDev,
    loadPetWindowSettingsSlice: loadGeneralSettings,
    persistPetWindowPosition: ({ x, y }) => saveGeneralSettings({ petWindowX: x, petWindowY: y }),
  });

  // 应用图标路径 getter 必须先于 shell 阶段注入：聊天窗口壳和托盘在 shell 阶段创建时就会读取，
  // 等到 core 阶段才注入的话托盘会拿到空路径，显示成 Electron 默认图标。
  // getter 是惰性的，注册时不会读磁盘。
  setGetCurrentAppIconPath(() => getAppIconPath(loadGeneralSettings().uiIcon));

  // ---- core 阶段的 IPC 注册，按分组拆开，调用顺序保持不变 ----

  const registerSkillAndInputIpc = (ipc: IpcScope): void => {
    const externalService = createExternalSkillService({
      storage: getStorageContext(),
      host: externalHost,
      fetch: (...args) => globalThis.fetch(...args),
      now: Date.now,
      diagnose: (diagnostic) => logger.warn(LogTag.Skills, "external-marketplace", diagnostic),
      randomToken: () => randomBytes(32).toString("hex"),
      reviews: EXTERNAL_SKILL_REVIEWS,
      rescan: rescanSkills,
      builtInSkillIds: shippedSkillIds,
    });
    externalSkillsIpc = registerExternalSkillsIpc({
      ipc,
      getHostWebContents: () => (reactChatWindow && !reactChatWindow.isDestroyed() ? reactChatWindow.webContents : null),
      service: externalService,
    });
    shutdown.register({ id: "external-skills", phase: "quiesce", dispose: () => externalSkillsIpc!.dispose() });
    desktopAsr = registerDesktopAsrIpc({ ipc, getChatContents: () => reactChatWindow?.webContents });
    shutdown.register({ id: "desktop-asr", phase: "quiesce", dispose: () => desktopAsr?.dispose() });
    registerBrowserServiceIpc(ipc, getBrowserService());
    registerManualBrowserWorkspaceIpc(ipc, getManualBrowserWorkspace());
  };

  let chatTtsService: ChatTtsService | null = null;
  let bindChatTtsOwner: ((ownerId: number) => boolean) | null = null;
  const registerSettingsRelatedIpc = (input: RegisterCoreIpcInput, shell: ShellResult, desktopControl: DesktopControlGrant): void => {
    const { ipc, services } = input;
    // 设置变化后联动窗口、托盘、截图热键和主动服务
    onGeneralSettingsChanged((before, after) => {
      if (Boolean(before.computerUseEnabled) !== Boolean(after.computerUseEnabled)) {
        const enabled = Boolean(after.computerUseEnabled);
        computerUseGate.updateSettings({ enabled, inputEnabled: false });
        if (!enabled) {
          computerUseEmergencyStop.unregisterShortcut();
          void computerUseEmergencyStop.trigger("settings");
        }
      }
      return handleGeneralSettingsChanged(before, after, {
        windowManager: shell.windowManager,
        tray: shell.tray,
        screenshotService: services.screenshot,
        proactiveLifecycle: services.proactive,
        broadcastToAuxWindows,
      });
    });

    const releaseSettingsConnections = registerSettingsIpc({
      desktopControl,
      getDesktopControlAvailableModes,
      ipc,
      windowManager: shell.windowManager,
      getGeneralSettings: loadGeneralSettings,
      saveGeneralSettings,
      getModelSettings: loadModelSettings,
      saveModelSettings: (settingsInput) => {
        const saved = saveModelSettings(settingsInput);
        defaultMemory?.refreshModels();
        return saved;
      },
      proactiveLifecycle: services.proactive,
      reconcileUserMemoryIndex:defaultMemory?async()=>{}:reconcileUserMemoryIndex,
      embeddingIndexService: services.embedding,
      syncVolcanoSearchMcp,
    });
    shutdown.register({ id: "model-connection-listener", phase: "quiesce", dispose: releaseSettingsConnections });

    const settingsContents = () => (settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow.webContents : null);
    const ttsEngines: Record<TtsEngineId, TtsEngine> = {
      mossland: new MosslandTtsEngine({
        getApiKey: () => loadTtsSettings().mossland.apiKey,
      }),
      minimax: new MinimaxTtsEngine({
        getApiKey: () => loadTtsSettings().minimax.apiKey,
      }),
    };
    const ttsAudioCache = openTtsAudioCache({ cacheRoot: getStorageContext().cacheRoot }, (reason) => {
      logger.warn(LogTag.Runtime, "tts.cache.unavailable", { reason });
    });
    const service = new ChatTtsService({
      getSettings: loadTtsSettings,
      getEngine: (engineId) => ttsEngines[engineId],
      getSession: async (sessionId) => {
        const session = readOrdinarySession(sessionId);
        return session ? { ...session, messages: await projectSettledMessages(sessionId, session.messages) } : null;
      },
      cache: ttsAudioCache,
      notifyEvent: (ownerId, event) => {
        [reactChatWindow, settingsWindow].forEach((win) => {
          if (win && !win.isDestroyed() && win.webContents.id === ownerId) {
            win.webContents.send(IPC.CHAT_TTS_EVENT, event);
          }
        });
      },
    });
    chatTtsService = service;
    const chatTtsIpc = registerChatTtsIpc({
      ipc,
      getChatContents: () => (reactChatWindow && !reactChatWindow.isDestroyed() ? reactChatWindow.webContents : null),
      service,
    });
    const ttsSettingsIpc = registerTtsSettingsIpc({
      ipc,
      getSettingsContents: settingsContents,
      getTtsSettingsSnapshot,
      saveTtsSettings,
      toSnapshot: toTtsSettingsSnapshot,
      service,
      cache: ttsAudioCache,
      broadcastChanged: (snapshot) => broadcastToAuxWindows(IPC.SETTINGS_TTS_CHANGED, snapshot),
    });
    bindChatTtsOwner = (ownerId) => chatTtsIpc.bindOwnerId(ownerId);
    shutdown.register({ id: "chat-tts", phase: "quiesce", dispose: () => chatTtsIpc.dispose() });
    shutdown.register({ id: "tts-settings", phase: "quiesce", dispose: () => ttsSettingsIpc.dispose() });
    registerMemorySettingsIpc({ ipc, getSettingsWindow: () => settingsWindow, host:defaultMemory?.settingsHost ?? null });
    registerMemoryAutomationSettingsIpc({
      ipc,
      getSettingsWindow: () => settingsWindow,
      host: defaultMemory?.automationHost ?? null,
    });
    registerMemoryUserToolIpc({ personalMemoryMode:defaultMemory?"smh":"legacy",
      ipc,
      windowManager: shell.windowManager,
      embeddingIndexService: services.embedding,
    });
    const resolveTelemetryAccountScope = (): string => {
      const { profile } = getStorageContext();
      const hash = createHash("sha256").update(profile.userData ?? "").digest("hex").slice(0, 16);
      return `profile:${profile.kind}:${hash}`;
    };
    registerTelemetryIpc({
      ipc,
      getSettingsWindow: () => settingsWindow,
      getAccountScope: resolveTelemetryAccountScope,
      host: {
        queryDashboard: (query) => queryTelemetryDashboard(query),
        listTraces: (query) => listTelemetryTraces(query),
        getTraceTree: (traceId, accountScope) => getTelemetryTraceTree(traceId, accountScope),
        setEnabled: (enabled) => setTelemetryEnabled(enabled, resolveTelemetryAccountScope()),
        exportTraceToOtlpJson: (traceId, accountScope) => exportTraceToOtlpJson(traceId, accountScope),
        clearData: (accountScope) => clearTelemetryData(accountScope),
        getClearEpoch: (accountScope) => getTelemetryClearEpoch(accountScope),
      },
      showSaveDialog: (win, options) => dialog.showSaveDialog(win as BrowserWindow, options),
    });
  };

  const registerWorkspaceAndRunIpc = (input: RegisterCoreIpcInput): void => {
    const { ipc, runtime, services } = input;
    // 会话存储 IPC（chats-store.initialize 会建好 firefly-chats 目录并载入索引）
    if (!workspaceBindingOwner?.isLive()) throw new Error("WORKSPACE_OWNER_UNAVAILABLE");
    registerChatsIpc(ipc, {
      workspaceBindingOwner,
      getChatContents: () => reactChatWindow?.webContents,
      ...(desktopMemory ? { memory: desktopMemory } : {}),
      llmClient: services.llm,
      isPrimaryModelBusy: hasActiveConversationRun,
    });
    registerSidebarLayoutIpc(ipc, {
      store: createSidebarLayoutStore(getStorageContext(), () => listOrdinarySessions()),
      getChatContents: () => reactChatWindow?.webContents,
      onChanged: () => {
        if (reactChatWindow && !reactChatWindow.isDestroyed()) {
          reactChatWindow.webContents.send(SIDEBAR_LAYOUT_IPC.changed);
        }
      },
    });
    const codeGitIpc = registerCodeGitIpc({ ipc, service: services.git, getChatContents: () => reactChatWindow?.webContents });
    shutdown.register({ id: "code-git-ipc", phase: "quiesce", dispose: () => codeGitIpc.dispose() });
    const localCodeReview = createLocalCodeReviewConfirmation({
      git: services.git,
      currentRun: id => sessionRunOwners.get(id)?.localCodeReview,
      getLocalModelProfiles: () => loadModelSettings().modelProfiles ?? [],
      acquireLocalModelLease: id => acquireSavedModelProfileLease(id),
      binding: id => {
        const session = readOrdinaryWorkspaceSession(id);
        return session?.mode === "code" ? session.workspaceBinding ?? undefined : undefined;
      },
    });
    const codeReviewIpc = registerCodeReviewConfirmationIpc({ ipc, controller: localCodeReview,
      getChatContents: () => reactChatWindow?.webContents, getActiveTarget: () => activeChatTargetRegistry.getActive(),
      captureTargetSignal: () => activeChatTargetRegistry.captureActiveSignal() });
    shutdown.register({ id: "code-review-ipc", phase: "quiesce", dispose: () => codeReviewIpc.dispose() });
    const pilotTestRoot = () => getCodeWritePilotIsolationRoot(getStorageContext().profile, app.isPackaged);
    const pilotAvailable = () => process.platform === "win32" && primaryProcess && app.hasSingleInstanceLock()
      && !!pilotTestRoot() && fs.existsSync(workspaceHelperPath(app, process.resourcesPath));
    const codeWritePilot = createCodeWritePilot({
      available: pilotAvailable, resolveGit: () => services.resolveCodeGit?.() ?? Promise.resolve(null),
      canSelect: id => !sessionRunOwners.has(id),
      allowWorkspace: root => {
        const testRoot = pilotTestRoot();
        return !!testRoot && within(testRoot, fs.realpathSync.native(root));
      },
    });
    const stopPilotOnDeletion = activeChatTargetRegistry.onSessionDeleted(codeWritePilot.invalidateSession);
    const stopPilotOnNavigation = activeChatTargetRegistry.onInvalidated(reason => {
      if (reason !== "session-deleted") codeWritePilot.invalidateSelection();
    });
    shutdown.register({ id: "code-write-pilot", phase: "quiesce", dispose: () => {
      stopPilotOnDeletion(); stopPilotOnNavigation(); codeWritePilot.dispose();
    } });
    registerCodeWritePilotIpc({ ipc, pilot: codeWritePilot, available: pilotAvailable, getWindow: () => reactChatWindow,
      getTarget: () => activeChatTargetRegistry.getActive(),
      getCodeBinding: id => {
        if (isPrivateSideSession(id)) return undefined;
        const kind = chatsStore.getSessionKind(id);
        return kind?.mode === "code" && !kind.temporary ? chatsStore.getWorkspaceBinding(id) : undefined;
      },
      pickDirectory: async (window, root, index) => {
        const picked = await dialog.showOpenDialog(window as BrowserWindow, {
          title: index === 0 ? "选择第一个 Code 任务的目录 / Choose the first Code task’s directory"
            : "选择第二个 Code 任务的目录 / Choose the second Code task’s directory",
          defaultPath: root, properties: ["openDirectory"],
        });
        return !picked.canceled && picked.filePaths.length === 1 ? picked.filePaths[0] : undefined;
      },
      confirm: async (window, scopes) => {
        if (getCurrentLevel() !== "per-action") return false;
        const answer = await dialog.showMessageBox(window as BrowserWindow, {
          type: "question", title: "双 Code 任务试点 / Two Code tasks pilot",
          message: "启用两个已选目录的试点？ / Enable the pilot for these two directories?",
          detail: scopes.map(scope => path.join(scope.root, scope.relativeDirectory)).join("\n")
            + "\n\n只启用试点；文件写入仍需逐次审批。\nThis does not approve a file write. Each write still needs approval.",
          buttons: ["取消 / Cancel", "启用试点 / Enable pilot"], defaultId: 0, cancelId: 0, noLink: true,
        });
        return answer.response === 1 && getCurrentLevel() === "per-action";
      },
    });
    // 会话工作区的只读文件（右侧文件树与预览）
    workspaceFiles = registerWorkspaceFilesIpc(ipc, { getChatContents: () => reactChatWindow?.webContents,projectGrant:defaultMemory?.projectLessonGrant });
    // 工作区右上角“打开”菜单：探测本机应用并执行打开
    registerOpenInAppIpc(ipc,{getChatContents:()=>reactChatWindow?.webContents});

    // AG-UI 事件桥：渲染端 invoke(AGUI_RUN) 后由 FireflyAgent 跑 Agent 循环并透传事件
    const sideIngress = registerAgUiIpc(
      runtime.buildOptions,
      (result, latestUserText, context) => runtime.onRunFinished(result, latestUserText, context),
      () => reactChatWindow,
      {
        ...services.proactive.proactiveConversationLifecycle,
        onConversationStarted(){defaultMemory?.onForegroundStarted();services.proactive.proactiveConversationLifecycle.onConversationStarted()},
        onConversationEnded(){try{services.proactive.proactiveConversationLifecycle.onConversationEnded()}finally{defaultMemory?.onForegroundEnded()}},
        onConversationRunEnded: (conversationId, runId) => {
          defaultMemory?.projectLessons.endRun(runId);
          for (const host of liveBrowserHosts()) {
            host.binding.releaseRunLease(conversationId, runId);
          }
        },
      },
      ipc,
      pendingTurnLifecycle,
      desktopMemory ?? undefined,
      chatTtsService ? withOwnerLifecycle(chatTtsService, bindChatTtsOwner) : undefined,
      codeWritePilot,
    );

    // 应用更新：安装走受控退出；autoUpdater 的兜底路径汇入同一个协调器
    registerAppUpdateIpc({
      ipc,
      service: services.update,
      requestControlledShutdown: (request) => shutdown.requestControlledShutdown(request),
    });
    installUpdateShutdownFallback({
      updater: autoUpdater as unknown as UpdateLifecycleLike,
      coordinator: shutdown,
      finalAction: () => services.update.install(),
    });

    ipc.handle(IPC.PLAN_SET_MODE, (event, payload: PlanSetModePayload) => handlePlanSetMode(event,payload));
    ipc.handle(IPC.PLAN_GET_STATE, (_event, payload: { conversationId?: string }) => handlePlanGetState(payload));

    // 权限模块：从磁盘加载并注册权限/选择卡片 IPC（要在 createWindow 之后、任何工具调用之前）
    bootstrapPermission(observePermissionRegistration(ipc,getCurrentLevel));
    const inspectorBackends = registerInspectorBackends({
      ipc, sideIngress, getChatWindow: () => reactChatWindow,
      isReady: () => primaryProcess && app.hasSingleInstanceLock() && !!workspaceBindingOwner?.isLive() && !shutdown.isStopping(),
      tryAcquireTerminalExclusion: () => interactiveExecution.tryAcquire("terminal"),
    });
    shutdown.register({ id: "inspector-backends", phase: "quiesce", dispose: () => inspectorBackends.dispose() });
    // pop_quiz 抽查：提交/跳过的 IPC，以及仅 Work 模式可见的工具
    registerPopQuizIpc(ipc);
    registerPopQuizTool();
  };

  return {
    app,
    dialog,
    readiness,
    activation,
    shutdown,

    prepare: () =>
      prepareBeforeReady({
        configureDocumentIndex: () => configureDocumentIndexQueue(runDocumentIndexJob),
        installSingleInstance: (onSecondInstance) => {
          primaryProcess = installSingleInstanceGuard(app, onSecondInstance);
          return primaryProcess;
        },
        registerPrivilegedSchemes,
        ensureGpuSandboxAcl: () =>
          ensureGpuSandboxAcl({
            isPackaged: app.isPackaged,
            exeDir: path.dirname(app.getPath("exe")),
            userDataDir: app.getPath("userData"),
          }),
        activation,
      }),

    // SQLite is the only writer after the primary lock; do not fall back to the import source.
    startPersistence: () => {
      const storage = getStorageContext();
      const { dataRoot, profile } = storage;
      const productionRestart=app.isPackaged&&profile.kind==="production"&&path.basename(dataRoot)===FIREFLY_V13_DATA_DIRECTORY;
      const assertPrimary=()=>primaryProcess&&app.hasSingleInstanceLock();
      // Claim the actual Global handle before the canonical SQLite epoch rotates.
      const restartCredentials=productionRestart?createPackagedWorkspaceRestartCredentials({resourcesPath:process.resourcesPath,profile,assertPrimary})
        :hasSwitch("firefly-workspace-restart-probe")&&!app.isPackaged&&(profile.kind==="test"||profile.kind==="smoke")
          ?createIsolatedWorkspaceRestartCredentials({appRoot:app.getAppPath(),profile,assertPrimary}):undefined;
      if(productionRestart){
        if(!options)throw Error("FIREFLY_MIGRATION_CREDENTIAL_REVIEW");
        const reviewed=options.finishMigrationCredentialReview();
        if(reviewed.cleared)logger.warn(LogTag.Runtime,"migration credentials require re-entry",{fields:reviewed.cleared});
      }
      startTranscriptPersistence({
        dataRoot, shutdown,
        assertPrimary,
        // The production 1.3 pre-ready transaction has verified and bound the migrated source inside this slot.
        legacyDataRoot: profile.kind === "production"&&!productionRestart ? path.join(profile.appData, FIREFLY_DATA_DIRECTORY) : dataRoot,
        onWillQuit: close => { app.once("will-quit", close); },
      });
      if (workspaceBindingOwner) throw new Error("WORKSPACE_OWNER_ALREADY_SELECTED");
      if(restartCredentials)workspaceRestart=createWorkspaceRestartLifecycle({
        root:dataRoot,transcript:getConversationTranscriptStore(dataRoot),credentials:restartCredentials
      });
      workspaceBindingOwner = workspaceRestart?.owner??createWorkspaceBindingOwner();
      try { chatsStore.initialize(workspaceBindingOwner); workspaceRestart?.restore(); }
      catch (error) { workspaceBindingOwner.dispose(); throw error; }
      const telemetryDb = storage.files?.telemetryDb;
      if (telemetryDb) {
        const hash = createHash("sha256").update(profile.userData ?? "").digest("hex").slice(0, 16);
        initializeTelemetry({ dbPath: telemetryDb, accountScope: `profile:${profile.kind}:${hash}` });
        shutdown.register({ id: "telemetry", phase: "flushPersistence", dispose: () => shutdownTelemetry() });
      }
    },
    startShell: () =>
      startShell({
        readiness,
        activation,
        shutdown,
        // banner 是纯文本，不带颜色和日志前缀，以便和 logger 输出区分
        writeStartupLog: () => {
          process.stdout.write("\n" + renderBanner() + "\n\n");
          logger.info(LogTag.Runtime, "starting Firefly_Agent");
        },
        createIpcScope: () => createIpcScope(),
        onWillQuit: (callback) => {
          app.once("will-quit", callback);
        },
        createSplashWindow: (options) => createSplashWindow({ isDev, onShown: options.onShown }),
        createWindowManager: makeShellWindowManager,
        createChatShell: (windowManager) => windowManager.createReactChatWindowShell(),
        registerProtocolHandlers,
        registerShellIpc: ({ ipc, windowManager, live2dWindowLifecycle }) => {
          // quit 由这里注入，窗口系统 IPC 不直接依赖 electron app，退出仍走受控链路
          registerWindowSystemIpc({ ipc, windowManager, quit: () => app.quit() });
          registerChatUiIpc({
            ipc,
            live2dWindowLifecycle,
            windowManager,
            onActiveTargetChanged: (event, sessionId) => {
              desktopAsr?.cancelAll();
              for (const host of liveBrowserHosts()) host.binding.refresh();
              desktopMemory?.refresh();
              defaultMemory?.cancelInactiveCompaction();
              if (sessionId) void defaultMemory?.checkIdleConversation(event, sessionId);
              pluginV2?.onContextChanged();
            },
          });
        },
        createTray: (input) =>
          createTray({
            togglePetWindow: input.togglePetWindow,
            requestActivation: input.requestActivation,
            quit: () => app.quit(),
            memoryOnlineOnce: memoryOnlineEntry
              ? { run: () => { void memoryOnlineEntry.run(); }, cancel: () => memoryOnlineEntry.cancel() }
              : undefined,
          }),
        flushTokenUsage,
      }),

    startCore: (shell) =>
      startCore({
        minimumSplashMs: SPLASH_MIN_MS,
        markStartupWindowsReady: () => markStartupPhaseReady(),
        shell,
        shutdown,
        activation,
        readiness,

        // NSIS 暂存的安装目录用户内容要合并进 userData，
        // 必须早于任何 prompts/skills 读取（initSkills、prompt 加载）
        migrateStagedExternalContent: () => {
          const storage = getStorageContext();
          const production = storage.profile.kind === "production";
          migrateStagedExternalContent({
            manifestFile: storage.files.contentManifest,
            allowStagedMigration: production,
            isPackaged: app.isPackaged,
            explicitlyEnabledSkills: production && app.isPackaged ? readExplicitlyEnabledSkills(storage, readSkillModeOverrides) : undefined,
            ...getExternalContentPaths(),
          });
        },
        // 技能系统：扫描现有 skills 并注册 meta-tool，不再安装预设
        initSkills: async () => {
          if (!externalHost.isPrimaryProcess()) throw new Error("STATE_INVALID");
          const storage = getStorageContext();
          recoverExternalSkills(storage, new ExternalSkillStateStore(storage, externalHost));
          await initSkills(storage, externalHost, readSkillModeOverrides, app.getVersion());
        },

        createLowCostServices: () => buildLowCostServices(shell, defaultMemory),

        // SRT 沙箱：检测安装状态但不弹 UAC。要早于 registerAllTools，
        // 这样 run_shell 的 workspace_mutation 分支才能用上沙箱；失败不阻塞启动
        initSandbox: () => initSandbox(),

        initPlanMode: () => {
          // 计划模式的路径根：write_plan 与 plan.md 读写都在 userData/plans/<conversationId>/ 下
          initPlanPaths(app.getPath("userData"));
          // 状态每次切换都广播给所有窗口
          initPlanStateBroadcaster((conversationId, state) => {
            const payload = { conversationId, state };
            BrowserWindow.getAllWindows().forEach((win) => win.webContents.send(IPC.PLAN_STATE_CHANGED, payload));
          });
        },

        // 工具集中在这一个入口注册（依赖沙箱、Git、LSP 已就绪）
        registerAllTools: (services) =>
          registerAllTools({
            personalMemoryMode:defaultMemory?"smh":"legacy",
            codeGitService: services.git,
            lspManager: services.lsp,
            browserWorkspace: createBrowserWorkspaceExecutor({
              currentOwner: (conversationId) => {
                for (const host of liveBrowserHosts()) {
                  const owner = host.manualBinding.getCurrentOwner?.();
                  if (owner) return owner;
                }
                for (const host of liveBrowserHosts()) {
                  const owner = host.binding.getCurrentOwner?.();
                  if (!owner) continue;
                  if (conversationId === undefined || owner.conversationId === conversationId) return owner;
                }
                return null;
              },
              getRunLease: (conversationId, runId) => getManualBrowserWorkspace().getRunLease(conversationId, runId),
              service: getManualBrowserWorkspace,
              isRunCurrent: isActiveConversationRun,
            }),
          }),

        initRag: async () => {
          const modelSettings = loadModelSettings();
          await initRAG(
            "auto",
            undefined,
            undefined,
            modelSettings.embeddingModel,
            modelSettings.embeddingDimensions,
            { personalMemoryMode:defaultMemory?"smh":"legacy" },
          );
          // RAG 落盘：受控退出时在 flushPersistence 阶段刷盘；
          // Windows 会话结束（断电或强制关机）则走同步紧急落盘兜底
          shutdown.register({
            id: "rag-store",
            phase: "flushPersistence",
            dispose: async () => {
              await flushRAGStore();
            },
          });
          shutdown.registerEmergencyFlush("rag-store", () => flushRAGStoreSync());
          logger.info(LogTag.RAG, "RAG initialized OK");
        },

        createRuntime: (services) =>
          createAgentRuntime({
            ...(controlledMemory ? { sContext: controlledMemory.sContext } : {}),
            ...(defaultMemory ? { defaultMemory:defaultMemory } : {}),
            publishToolFinished: (event) => lifecyclePublisher.publishToolFinished(event),
            publishPluginHostEvent: forwardToPlugins,
            buildPluginPromptContext: async () => "",
            collectTurnPluginContext: (input) => pluginV2 ? pluginV2.collectTurnPluginContext(input) : Promise.resolve(""),
            socialAtomStore: services.social.store,
            chatsStore,
            socialContextScheduler: services.social.scheduler,
            getEmbeddingProvider:()=>createLocalEmbeddingProvider("bgem3"),
            getStickerEmbeddingIndex: () => services.embedding.ensureChatStickerIndex(),
            skillRegistry,
            toolRegistry,
            loadUserProfile,
            loadGeneralSettings,
            loadModelSettings,
            llmClient: services.llm,
          }),

        createChannels: (runtime) =>
          createChannelsSubsystem({
            agentRuntime: runtime,
            memory:defaultMemory?.channelHost,
            getReactChatWindow: () => reactChatWindow,
            ipc: shell.ipc,
            publishLifecycle: lifecyclePublisher,
          }),

        startPlugins: async (services, scheduler: SchedulerSubsystem, runtime) => {
          pluginV2 = await startPluginV2Bootstrap({
            ipc: shell.ipc,
            llmClient: services.llm,
            buildRunOptions: runtime.buildOptions,
            schedulerStore: scheduler.store,
            runAgentTask: scheduler.runAgentTask,
            getChatWebContents: () => reactChatWindow?.webContents ?? null,
            getPanelWebContents: () => settingsWindow?.webContents ?? null,
            focusMainWindow: () => {
              const chat = reactChatWindow;
              if (!chat || chat.isDestroyed()) return;
              if (chat.isMinimized()) chat.restore();
              chat.show();
              chat.focus();
            },
            onRunningStateChange: () => scheduler.engine.refreshPluginTasks(),
          });
          return {
            stop: async () => {
              await pluginV2?.stopAll("quit");
              pluginV2?.dispose();
            },
          };
        },

        createScheduler: (runtime) =>
          createSchedulerSubsystem({
            agentRuntime: runtime,
            memoryHost:defaultMemory?.backgroundHost,
            getReactChatWindow: () => reactChatWindow,
            ipc: shell.ipc,
            publishLifecycle: lifecyclePublisher,
            // 插件任务只有所属插件在运行时才可触发，用户任务不受影响
            canRunTask: (task) => isPluginTaskRunnable(task, undefined, pluginV2),
            // v2 插件任务若每次运行都要审批，1.2.0 没有无人值守审批入口，不允许保存为启用
            guardPluginTaskEnable: (task) => {
              if (task.ownerPluginId) {
                if (!pluginV2 || pluginV2.status(task.ownerPluginId) !== "enabled") {
                  throw new Error("plugin host unavailable");
                }
                pluginV2.scheduleService.assertTaskCanRunUnattended(task);
              }
            },
            // v2 插件任务统一走 v2 调度服务准入门控，绝不回落到通用智能体运行器
            runPluginTask: (task, scheduledFireAt, manual, context) =>
              task.ownerPluginId && pluginV2?.status(task.ownerPluginId) === "enabled"
                ? pluginV2.scheduleService.runScheduledTask(task, scheduledFireAt, manual, context)
                : undefined,
          }),

        registerCoreIpc: (input) => {
          registerSkillAndInputIpc(input.ipc);
          // Windows/Linux 的 safeStorage 要等 Electron ready，不能在装配依赖时提前缓存读取失败的设置。
          const settings = loadGeneralSettings();
          restoredDesktopControl ??= new DesktopControlGrant(
            () => settings.desktopControlGrant,
            value => saveGeneralSettings({ desktopControlGrant: value }),
          );
          computerUseGate.updateSettings({ enabled: Boolean(settings.computerUseEnabled), inputEnabled: false });
          registerSettingsRelatedIpc(input, shell, restoredDesktopControl);
          registerWorkspaceAndRunIpc(input);
          computerUseBanner.registerIpc(input.ipc);
          registerDesktopControl(shell.windowManager, restoredDesktopControl);
          const onLockScreen = () => {
            void computerUseEmergencyStop.trigger("lock-screen");
          };
          powerMonitor?.on?.("lock-screen", onLockScreen);
          powerMonitor?.on?.("suspend", onLockScreen);
          shutdown.register({
            id: "computer-use-power-monitor",
            phase: "quiesce",
            dispose: () => {
              powerMonitor?.removeListener?.("lock-screen", onLockScreen);
              powerMonitor?.removeListener?.("suspend", onLockScreen);
            },
          });
        },

        loadGeneralSettings,
        applyGeneralSettings: (settings, services) =>
          applyGeneralSettings(settings, {
            windowManager: shell.windowManager,
            tray: shell.tray,
            screenshotService: services.screenshot,
            proactiveLifecycle: services.proactive,
            broadcastToAuxWindows,
          }),
        // 提醒中心：窗口控制器、生命周期服务和事件总线订阅在此汇合
        wireToastCenter: (input) => wireToasts(input, activation, shutdown),
        revealStartupWindows,
      }),

    startBackground: (core) => startBackground(buildBackgroundDeps(core, readiness, shutdown, defaultMemory)),

    logFatal: (error) => {
      console.error("[Firefly] fatal startup error:", error);
      logger.error(LogTag.Runtime, "fatal startup error:", error);
    },
  };
}
