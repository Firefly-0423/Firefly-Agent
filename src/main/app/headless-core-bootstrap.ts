/**
 * 无窗口核心底座装配（CLI-0）。
 * 与桌面版共用同一套存储上下文、单写者 SQLite transcript、WorkspaceBindingOwner、
 * 工具注册、SRT 沙箱检测、F1 只读召回记忆与 AgentRuntime；
 * 绝不创建 BrowserWindow / 桌宠 / 托盘 / 截图热键 / 主动后台 / 渲染端 IPC。
 */
import { createHash } from "node:crypto";
import { app } from "electron";
import { createStartupReadiness } from "../base/lifecycle/readiness";
import { createShutdownCoordinator, type ShutdownCoordinator } from "../base/lifecycle/shutdown";
import { logger, LogTag } from "../base/logging/logger";
import { getStorageContext, type StorageContext } from "../base/storage/storage-context";
import { initializeTelemetry, shutdownTelemetry } from "../base/telemetry";
import type { GitService } from "../platform/git/git-service";
import type { LspManager } from "../platform/lsp/manager";
import { loadModelSettings } from "../model/config/model-settings";
import { getConversationTranscriptStore } from "../conversation/transcript/conversation-transcript-store";
import { getAgentRunStore } from "../agent/loop/run-store";
import { initPlanPaths } from "../agent/tools/plan-mode";
import { initSandbox } from "../agent/sandbox/sandbox-exec";
import type { LlmClient } from "../agent/services/llm/llm-client";
import type { AgentRuntime } from "../agent/runtime/agent-runtime";
import { createMainCliReadonlyMemory, type MainCliReadonlyMemory } from "../agent/memory-runtime/main-cli-readonly-memory";
import * as chatsStore from "../features/sessions/chats-store";
import { createWorkspaceBindingOwner } from "../features/sessions/workspace-binding-owner";
import {
  createSharedAgentRuntime,
  createSharedCoreServices,
  registerSharedCoreTools,
} from "./shared-core-assembly";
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

  const { llm, git, lsp } = createSharedCoreServices();

  shutdown.register({ id: "cli-lsp", phase: "stopLocalResources", dispose: () => lsp.disposeAll() });
  shutdown.register({ id: "cli-git", phase: "stopLocalResources", dispose: () => git.dispose() });

  try {
    await initSandbox();
  } catch (error) {
    logger.warn(LogTag.Runtime, "[CLI Host] initSandbox degraded:", error instanceof Error ? error.message : String(error));
  }

  initPlanPaths(dataRoot);
  registerSharedCoreTools({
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

  const runtime = createSharedAgentRuntime({
    defaultMemory: memory,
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
