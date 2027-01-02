/**
 * 无窗口核心底座装配（CLI-0）。
 * 与桌面版共用同一套存储上下文、单写者 SQLite transcript、WorkspaceBindingOwner、
 * 工具注册、SRT 沙箱检测、F1 只读召回记忆与 AgentRuntime；
 * 绝不创建 BrowserWindow / 桌宠 / 托盘 / 截图热键 / 主动后台 / 渲染端 IPC。
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { app } from "electron";
import { createStartupReadiness } from "../base/lifecycle/readiness";
import { createShutdownCoordinator, type ShutdownCoordinator } from "../base/lifecycle/shutdown";
import { logger, LogTag } from "../base/logging/logger";
import { getStorageContext, type StorageContext } from "../base/storage/storage-context";
import { loadUserProfile } from "../base/storage/settings-store";
import { initializeTelemetry, shutdownTelemetry } from "../base/telemetry";
import { updateLocaleContext } from "../base/identity/locale-context";
import { bootstrapConfigGetters } from "./bootstrap-config";
import { loadGeneralSettings } from "../platform/settings/settings-facade";
import { createGitService, type GitService } from "../platform/git/git-service";
import { resolveGitExecutable, type ResolvedGitExecutable } from "../platform/git/git-executable";
import { LspManager } from "../platform/lsp/manager";
import { loadModelSettings } from "../model/config/model-settings";
import { getConversationTranscriptStore } from "../conversation/transcript/conversation-transcript-store";
import { getAgentRunStore } from "../agent/loop/run-store";
import { initPlanPaths } from "../agent/tools/plan-mode";
import { initSandbox } from "../agent/sandbox/sandbox-exec";
import { createLlmClient, type LlmClient } from "../agent/services/llm/llm-client";
import { createAgentRuntime, type AgentRuntime } from "../agent/runtime/agent-runtime";
import { createMainCliReadonlyMemory, type MainCliReadonlyMemory } from "../agent/memory-runtime/main-cli-readonly-memory";
import { registerAllTools } from "../agent/tools/tool-registration";
import { toolRegistry } from "../tooling/registry/tool-registry";
import * as chatsStore from "../features/sessions/chats-store";
import { createWorkspaceBindingOwner } from "../features/sessions/workspace-binding-owner";
import { startTranscriptPersistence } from "./transcript-startup";

export interface HeadlessCoreOptions {
  isPrimaryLockOwned: () => boolean;
  onWillQuit?: (close: () => void) => void;
}

export interface HeadlessCoreHandle {
  readonly storage: StorageContext;
  readonly shutdown: ShutdownCoordinator;
  readonly runtime: AgentRuntime;
  readonly memory: MainCliReadonlyMemory;
  readonly llm: LlmClient;
  readonly git: GitService;
  readonly lsp: LspManager;
  readonly workspaceBindingOwner: ReturnType<typeof createWorkspaceBindingOwner>;
  dispose(reason?: string): Promise<void>;
}

/**
 * 在已获得单写者锁且进入会话内存权限模式后，装配无窗口流萤核心。
 * 失败时自动回滚已打开资源，不残留损坏状态。
 */
export async function startHeadlessCore(options: HeadlessCoreOptions): Promise<HeadlessCoreHandle> {
  if (!options.isPrimaryLockOwned()) {
    throw new Error("CLI_HOST_PROFILE_BUSY");
  }

  const storage = getStorageContext();
  const { dataRoot, profile } = storage;
  const readiness = createStartupReadiness();
  const shutdown = createShutdownCoordinator({
    readiness,
    log: (message, error) => {
      if (error !== undefined) logger.warn(LogTag.Runtime, message, error);
      else logger.info(LogTag.Runtime, message);
    },
  });
  const registerWillQuit = options.onWillQuit ?? ((close: () => void) => { app.once("will-quit", close); });

  startTranscriptPersistence({
    dataRoot,
    legacyDataRoot: dataRoot,
    assertPrimary: options.isPrimaryLockOwned,
    shutdown,
    onWillQuit: registerWillQuit,
  });

  const workspaceBindingOwner = createWorkspaceBindingOwner();
  try {
    chatsStore.initialize(workspaceBindingOwner);
  } catch (error) {
    workspaceBindingOwner.dispose();
    throw error;
  }
  shutdown.register({
    id: "cli-workspace-binding-owner",
    phase: "quiesce",
    dispose: () => {
      workspaceBindingOwner.dispose();
    },
  });

  const telemetryDb = storage.files?.telemetryDb;
  if (telemetryDb) {
    const hash = createHash("sha256").update(profile.userData ?? "").digest("hex").slice(0, 16);
    initializeTelemetry({ dbPath: telemetryDb, accountScope: `profile:${profile.kind}:${hash}` });
    shutdown.register({ id: "cli-telemetry", phase: "flushPersistence", dispose: () => shutdownTelemetry() });
  }

  bootstrapConfigGetters({ loadGeneralSettings });
  const startupSettings = loadGeneralSettings();
  updateLocaleContext({
    uiLocale: startupSettings.language,
    dateLocale: startupSettings.language,
    asrLanguage: startupSettings.asrLanguage,
  });

  const llm = createLlmClient();
  let gitExecutable: ResolvedGitExecutable | null = null;
  const bundledGit = (): string =>
    app.isPackaged
      ? path.join(process.resourcesPath, "mingit", "cmd", "git.exe")
      : path.join(app.getAppPath(), "resources", "mingit", "cmd", "git.exe");
  const resolveCodeGit = async () => {
    gitExecutable ??= await resolveGitExecutable({ systemCommand: "git", bundledPath: bundledGit() });
    return gitExecutable;
  };
  const git = createGitService({
    getSession: (id) => {
      const kind = chatsStore.getSessionKind(id);
      return kind && !kind.temporary ? (chatsStore.getSessionForWorkspaceAccess(id) ?? null) : null;
    },
    resolveExecutable: resolveCodeGit,
    getBundledLocalReviewGitPath: bundledGit,
  });
  const lsp = new LspManager({ getServerOverrides: () => loadGeneralSettings().lspServerOverrides });

  shutdown.register({ id: "cli-lsp", phase: "stopLocalResources", dispose: () => lsp.disposeAll() });
  shutdown.register({ id: "cli-git", phase: "stopLocalResources", dispose: () => git.dispose() });

  try {
    await initSandbox();
  } catch (error) {
    logger.warn(LogTag.Runtime, "[CLI Host] initSandbox degraded:", error instanceof Error ? error.message : String(error));
  }

  initPlanPaths(dataRoot);
  registerAllTools({
    personalMemoryMode: "smh",
    codeGitService: git,
    lspManager: lsp,
  });

  const memory = createMainCliReadonlyMemory({
    isPrimaryLockOwned: options.isPrimaryLockOwned,
    getSession: chatsStore.getSession,
    getSessionKind: chatsStore.getSessionKind,
    listSessionIds: () => chatsStore.listSessions().map((session) => session.id),
    lookupSessionTitles: (ids) => {
      const titles = new Map<string, string>();
      for (const id of ids) {
        const title = chatsStore.getSession(id)?.title;
        if (title) titles.set(id, title);
      }
      return titles;
    },
    captureWorkspaceBindingForRun: chatsStore.captureWorkspaceBindingForRun,
    store: getConversationTranscriptStore(dataRoot),
    runReader: ((runs) => ({
      get: (runId: string) => runs.evidence(runId),
      session: (runId: string) => runs.session(runId),
    }))(getAgentRunStore(dataRoot)),
    settings: loadModelSettings,
  });
  shutdown.register({ id: "cli-memory-quiesce", phase: "quiesce", dispose: () => memory.quiesce() });
  shutdown.register({ id: "cli-memory-close", phase: "stopLocalResources", dispose: () => memory.close() });

  const runtime = createAgentRuntime({
    defaultMemory: memory,
    publishPluginHostEvent: async () => undefined,
    buildPluginPromptContext: async () => "",
    socialAtomStore: { listActive: () => [] },
    chatsStore,
    socialContextScheduler: { schedule: () => undefined },
    getEmbeddingProvider: () => null,
    getStickerEmbeddingIndex: () => null,
    toolRegistry,
    loadUserProfile,
    loadGeneralSettings,
    loadModelSettings,
    llmClient: llm,
  });

  return Object.freeze({
    storage,
    shutdown,
    runtime,
    memory,
    llm,
    git,
    lsp,
    workspaceBindingOwner,
    async dispose(reason = "cli-host-shutdown"): Promise<void> {
      await shutdown.requestControlledShutdown({ reason, finalAction: () => undefined });
    },
  });
}
