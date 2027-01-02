/**
 * 桌面端与 CLI 无窗口宿主共用的最小核心装配工厂（P2-3）。
 * 统一构造模型客户端、配置与语言上下文、Git/LSP 本地能力、工具注册与 AgentRuntime；
 * 不包含任何 BrowserWindow、托盘、桌宠、IPC 或主动后台等外壳逻辑。
 */
import path from "node:path";
import { app } from "electron";
import { updateLocaleContext } from "../base/identity/locale-context";
import { loadUserProfile } from "../base/storage/settings-store";
import { loadModelSettings } from "../model/config/model-settings";
import { createGitService, type GitService } from "../platform/git/git-service";
import { resolveGitExecutable, type ResolvedGitExecutable } from "../platform/git/git-executable";
import { LspManager } from "../platform/lsp/manager";
import { loadGeneralSettings } from "../platform/settings/settings-facade";
import { createAgentRuntime, type AgentRuntime, type AgentRuntimeDeps } from "../agent/runtime/agent-runtime";
import { createLlmClient, type LlmClient } from "../agent/services/llm/llm-client";
import { registerAllTools } from "../agent/tools/tool-registration";
import type { BrowserWorkspaceExecutor } from "../agent/tools/browser-workspace-executor";
import { toolRegistry } from "../tooling/registry/tool-registry";
import * as chatsStore from "../features/sessions/chats-store";
import { bootstrapConfigGetters } from "./bootstrap-config";
import { readOrdinaryWorkspaceSession } from "./ordinary-session-reads";

export interface SharedCoreServices {
  readonly llm: LlmClient;
  readonly git: GitService;
  readonly resolveCodeGit: () => Promise<ResolvedGitExecutable | null>;
  readonly lsp: LspManager;
}

export interface CreateSharedCoreServicesOptions {
  getWorkspaceSession?: Parameters<typeof createGitService>[0]["getSession"];
}

/** 桌面与 CLI 共用：初始化配置 getter、locale、LLM 客户端、Git 与 LSP 本地能力。 */
export function createSharedCoreServices(options: CreateSharedCoreServicesOptions = {}): SharedCoreServices {
  const llm = createLlmClient();

  bootstrapConfigGetters({ loadGeneralSettings });
  const startupSettings = loadGeneralSettings();
  updateLocaleContext({
    uiLocale: startupSettings.language,
    dateLocale: startupSettings.language,
    asrLanguage: startupSettings.asrLanguage,
  });

  let gitExecutable: ResolvedGitExecutable | null = null;
  const bundledGit = (): string =>
    app.isPackaged
      ? path.join(process.resourcesPath, "mingit", "cmd", "git.exe")
      : path.join(app.getAppPath(), "resources", "mingit", "cmd", "git.exe");
  const resolveCodeGit = async (): Promise<ResolvedGitExecutable | null> => {
    gitExecutable ??= await resolveGitExecutable({ systemCommand: "git", bundledPath: bundledGit() });
    return gitExecutable;
  };
  const git = createGitService({
    getSession: options.getWorkspaceSession ?? readOrdinaryWorkspaceSession,
    resolveExecutable: resolveCodeGit,
    getBundledLocalReviewGitPath: bundledGit,
  });
  const lsp = new LspManager({ getServerOverrides: () => loadGeneralSettings().lspServerOverrides });

  return { llm, git, resolveCodeGit, lsp };
}

export interface RegisterSharedCoreToolsOptions {
  personalMemoryMode: "legacy" | "smh";
  codeGitService: GitService;
  lspManager: LspManager;
  browserWorkspace?: BrowserWorkspaceExecutor;
}

/** 桌面与 CLI 共用：统一注册流萤核心工具表。 */
export function registerSharedCoreTools(options: RegisterSharedCoreToolsOptions): void {
  registerAllTools({
    personalMemoryMode: options.personalMemoryMode,
    codeGitService: options.codeGitService,
    lspManager: options.lspManager,
    ...(options.browserWorkspace ? { browserWorkspace: options.browserWorkspace } : {}),
  });
}

export interface CreateSharedAgentRuntimeOptions {
  llmClient: LlmClient;
  defaultMemory?: AgentRuntimeDeps["defaultMemory"];
  sContext?: AgentRuntimeDeps["sContext"];
  publishToolFinished?: AgentRuntimeDeps["publishToolFinished"];
  publishPluginHostEvent?: AgentRuntimeDeps["publishPluginHostEvent"];
  buildPluginPromptContext?: AgentRuntimeDeps["buildPluginPromptContext"];
  collectTurnPluginContext?: AgentRuntimeDeps["collectTurnPluginContext"];
  socialAtomStore?: AgentRuntimeDeps["socialAtomStore"];
  socialContextScheduler?: AgentRuntimeDeps["socialContextScheduler"];
  getEmbeddingProvider?: AgentRuntimeDeps["getEmbeddingProvider"];
  getStickerEmbeddingIndex?: AgentRuntimeDeps["getStickerEmbeddingIndex"];
}

/** 桌面与 CLI 共用：装配同一套 AgentRuntime（共用模型、会话存储、工具注册表与配置入口）。 */
export function createSharedAgentRuntime(options: CreateSharedAgentRuntimeOptions): AgentRuntime {
  return createAgentRuntime({
    ...(options.sContext ? { sContext: options.sContext } : {}),
    ...(options.defaultMemory ? { defaultMemory: options.defaultMemory } : {}),
    ...(options.publishToolFinished ? { publishToolFinished: options.publishToolFinished } : {}),
    publishPluginHostEvent: options.publishPluginHostEvent ?? (async () => undefined),
    buildPluginPromptContext: options.buildPluginPromptContext ?? (async () => ""),
    ...(options.collectTurnPluginContext ? { collectTurnPluginContext: options.collectTurnPluginContext } : {}),
    socialAtomStore: options.socialAtomStore ?? { listActive: () => [] },
    chatsStore,
    socialContextScheduler: options.socialContextScheduler ?? { schedule: () => undefined },
    getEmbeddingProvider: options.getEmbeddingProvider ?? (() => null),
    getStickerEmbeddingIndex: options.getStickerEmbeddingIndex ?? (() => null),
    toolRegistry,
    loadUserProfile,
    loadGeneralSettings,
    loadModelSettings,
    llmClient: options.llmClient,
  });
}
