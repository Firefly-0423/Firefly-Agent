vi.mock("../platform/browser/manual-browser-workspace", () => ({ createManualBrowserWorkspace: vi.fn() }));
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { MANUAL_BROWSER_WORKSPACE_IPC } from "../../shared/manual-browser";
import type { CoreDependencies } from "./core-bootstrap";
import type { ShellDependencies } from "./shell-bootstrap";
const m = vi.hoisted(() => ({ storage: null as any, chat: null as any, core: null as CoreDependencies | null, shell: null as ShellDependencies | null, windowOptions: null as any,
  events: [] as string[], resources: new Map<string, { phase: string; dispose: () => Promise<void> | void }>(),
  app: { once: vi.fn(), on: vi.fn(), removeListener: vi.fn(), quit: vi.fn(), commandLine: { hasSwitch: () => false, appendSwitch: vi.fn() }, isPackaged: false,
    requestSingleInstanceLock: vi.fn(() => true), hasSingleInstanceLock:vi.fn(():boolean=>m.app.requestSingleInstanceLock.mock.results.at(-1)?.value===true), getPath: vi.fn((name: string): string => name === "exe" ? "/tmp/firefly-test/app.exe" : "/tmp/firefly-test"), setPath: vi.fn(), setName: vi.fn(), setAppUserModelId: vi.fn(), setAppLogsPath: vi.fn(), getAppPath: () => "/tmp/firefly-test", getVersion: () => "0.0.0-test" },
}));
vi.mock("electron", () => ({ app: m.app, BrowserWindow: { getAllWindows: () => [] }, dialog: {}, screen: {}, globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() }, powerMonitor: { on: vi.fn(), removeListener: vi.fn() } }));
vi.mock("electron-updater", () => ({ autoUpdater: {} }));
vi.mock("../base/storage/storage-context", async load => ({ ...await load<typeof import("../base/storage/storage-context")>(), getStorageContext: () => m.storage }));
vi.mock("../platform/windows/window-state", () => ({ get reactChatWindow() { return m.chat; }, sidebarWindow: null, settingsWindow: null, setGetCurrentAppIconPath: vi.fn(), getCurrentAppIconPath: () => "", markStartupPhaseReady: vi.fn() }));
vi.mock("../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, LogTag: { Runtime: "runtime" } }));
vi.mock("./core-bootstrap", () => ({ startCore: vi.fn(async deps => { m.core = deps; return {} }) }));
vi.mock("./shell-bootstrap", () => ({ startShell: vi.fn(async deps => { m.shell = deps; return {} }) }));
vi.mock("../base/lifecycle/shutdown", () => ({ createShutdownCoordinator: () => ({ register: (input: any) => m.resources.set(input.id, input), registerEmergencyFlush: vi.fn(), requestControlledShutdown: vi.fn() }) }));
vi.mock("../base/lifecycle/readiness", () => ({ createStartupReadiness: () => ({ transition: vi.fn() }) }));
vi.mock("../platform/windows/window-activation", () => ({ createWindowActivationBroker: () => ({ request: vi.fn() }) }));
vi.mock("../platform/windows/window-manager", () => ({ createWindowManager: (options: any) => { m.windowOptions = options; return {} } }));
vi.mock("../agent/memory-runtime/main-default-memory", () => ({ createMainDefaultMemory: () => null }));
vi.mock("../features/plugins/host/pending-turn-lifecycle", () => ({ createPendingTurnLifecycle: () => ({ disposeAll: vi.fn() }) }));
vi.mock("../platform/browser/browser-host-owner", () => ({ registerManualBrowserHostOwner: () => ({ dispose: vi.fn() }) }));
vi.mock("../platform/speech/asr/desktop-asr-ipc", () => ({ registerDesktopAsrIpc: vi.fn(() => ({ dispose: vi.fn() })) }));
vi.mock("../model/config/model-settings", () => ({ getDefaultModelProfile: vi.fn(), acquireSavedModelProfileLease: vi.fn(), getCachedSavedModelProfile: vi.fn(), listCachedSavedModelProfileIds: vi.fn(), loadModelSettings: () => ({}), saveModelSettings: vi.fn(), onModelConnectionChanged: () => () => {} }));
vi.mock("../memory/policy/memory-settings-ipc", () => ({ registerMemorySettingsIpc: vi.fn() }));
vi.mock("../agent/tools/browser-workspace-executor", () => ({ createBrowserWorkspaceExecutor: vi.fn() }));
vi.mock("../agent/memory-runtime/main-desktop-memory", () => ({ createMainDesktopMemory: vi.fn() }));
vi.mock("../agent/memory-runtime/desktop-memory-backend", () => ({ openDesktopMemoryBackend: vi.fn(), desktopMemoryAdmissionMode: vi.fn() }));
// Primary startup uses the actual SQLite transcript owner in this fixture isolation root.
vi.mock("../agent/loop/run-store", () => ({ getAgentRunStore: vi.fn() }));
vi.mock("../base/identity/gpu-sandbox-acl", () => ({ ensureGpuSandboxAcl: vi.fn() }));
vi.mock("../base/storage/external-content-migration", () => ({ migrateStagedExternalContent: vi.fn() }));
vi.mock("../../shared/banner", () => ({ renderBanner: vi.fn() }));
vi.mock("../base/identity/env", () => ({ isDev: vi.fn() }));
vi.mock("../platform/settings/settings-facade", () => ({ loadGeneralSettings: () => ({}), saveGeneralSettings: vi.fn(), onGeneralSettingsChanged: vi.fn(), loadTtsSettings: vi.fn(), saveTtsSettings: vi.fn(), getTtsSettingsSnapshot: vi.fn(), toTtsSettingsSnapshot: vi.fn() }));
vi.mock("../features/settings/settings-ipc", () => ({ registerSettingsIpc: vi.fn() }));
vi.mock("../features/settings/general-settings-lifecycle", () => ({ applyGeneralSettings: vi.fn(), handleGeneralSettingsChanged: vi.fn(), syncVolcanoSearchMcp: vi.fn() }));
vi.mock("../knowledge/rag/document-index-queue", () => ({ configureDocumentIndexQueue: vi.fn() }));
vi.mock("../knowledge/rag/document-index-worker", () => ({ runDocumentIndexJob: vi.fn() }));
vi.mock("../agent/services/llm/llm-client", () => ({ createLlmClient: vi.fn() }));
vi.mock("../agent/services/embedding/embedding-index-service", () => ({ createEmbeddingIndexService: vi.fn() }));
vi.mock("../memory/legacy/rag-recall-source", () => ({}));
vi.mock("../knowledge/rag", () => ({ addL2MemoryVector: vi.fn(), deleteUserMemoryVectors: vi.fn(), flushRAGStore: vi.fn(), flushRAGStoreSync: vi.fn(), getEntriesBySource: vi.fn(), initRAG: vi.fn(), isUserMemoryVectorStoreReady: vi.fn() }));
vi.mock("../knowledge/rag/embedding", () => ({ getEmbeddingProvider: vi.fn() }));
vi.mock("../tooling/registry/tool-registry", () => ({ toolRegistry: vi.fn() }));
vi.mock("../agent/tools/built-in-tools", () => ({}));
vi.mock("../agent/tools/tool-registration", () => ({ registerAllTools: vi.fn() }));
vi.mock("../platform/lsp/manager", () => ({ LspManager: vi.fn() }));
vi.mock("../agent/sandbox/sandbox-exec", () => ({ initSandbox: vi.fn() }));
vi.mock("../agent/tools/plan-mode", () => ({ enterPlanDiscussing: vi.fn(), exitPlanMode: vi.fn(), getPlanState: vi.fn(), initPlanPaths: vi.fn(), initPlanStateBroadcaster: vi.fn() }));
vi.mock("../agent/mcp/mcp-manager", () => ({ initMcpManager: vi.fn(), pruneMcpServersByIds: vi.fn() }));
vi.mock("../agent/mcp/sync-mcp-builtin", () => ({ REMOVED_BUILTIN_MCP_IDS: vi.fn() }));
vi.mock("../platform/updater/app-update-ipc", () => ({ registerAppUpdateIpc: vi.fn() }));
vi.mock("../platform/updater/github-app-updater", () => ({ createGitHubAppUpdateService: vi.fn(), scheduleStartupUpdateCheck: vi.fn() }));
vi.mock("../features/sessions/window-system-ipc", () => ({ registerWindowSystemIpc: vi.fn() }));
vi.mock("../model/queue/llm-queue", () => ({ enqueueLLMTask: vi.fn() }));
vi.mock("./protocols-bootstrap", () => ({ registerPrivilegedSchemes: vi.fn(), registerProtocolHandlers: vi.fn() }));
vi.mock("../memory/legacy/memory-store", () => ({ memoryStore: vi.fn() }));
vi.mock("../memory/legacy/memory-rag-reconciliation", () => ({ backupMemoryRagFiles: vi.fn(), reconcileMemoryRag: vi.fn() }));
vi.mock("../features/sessions/chats-ipc", () => ({ registerChatsIpc: vi.fn() }));
vi.mock("../features/sessions/workspace-files-ipc", () => ({ registerWorkspaceFilesIpc: vi.fn() }));
vi.mock("../platform/browser/electron-browser-service", () => ({ createElectronBrowserService: vi.fn() }));
vi.mock("../platform/browser/browser-startup-config", () => ({ createStartupBrowserService: vi.fn() }));
vi.mock("../platform/browser/browser-service-ipc", async load => ({
  ...await load<typeof import("../platform/browser/browser-service-ipc")>(), installBrowserServiceLifecycle: vi.fn(),
}));
vi.mock("../platform/interaction/active-chat-target", async load => {
  const actual = await load<typeof import("../platform/interaction/active-chat-target")>();
  return { ...actual, activeChatTargetRegistry: actual.createActiveChatTargetRegistry() };
});
vi.mock("../features/sessions/open-in-app", () => ({ registerOpenInAppIpc: vi.fn() }));
vi.mock("../features/sessions/chat-ui-ipc", () => ({ registerChatUiIpc: vi.fn(), getActiveChatSessionId: vi.fn() }));
vi.mock("../platform/toast/toast-window", () => ({ createToastWindowController: vi.fn() }));
vi.mock("../platform/toast/toast-service", () => ({ createToastService: vi.fn() }));
vi.mock("../platform/interaction/toast-events", async () => {
  const actual = await vi.importActual<typeof import("../platform/interaction/toast-events")>("../platform/interaction/toast-events");
  return { ...actual, toastEvents: actual.createToastEventBus() };
});
vi.mock("../platform/windows/create-toast-window", () => ({ createToastWindowShell: vi.fn() }));
vi.mock("../base/storage/token-usage-store", () => ({ flush: vi.fn() }));
vi.mock("../base/storage/settings-store", () => ({ loadUserProfile: vi.fn() }));
vi.mock("../platform/windows/app-icon", () => ({ getAppIconPath: vi.fn() }));
vi.mock("../features/chat/agui-bridge", () => ({ hasActiveConversationRun: vi.fn(), findActiveConversationForRun: vi.fn(), isActiveConversationRun: vi.fn(), registerAgUiIpc: vi.fn() }));
vi.mock("../base/identity/locale-context", () => ({ updateLocaleContext: vi.fn() }));
vi.mock("../features/scheduler/bootstrap", () => ({ createSchedulerSubsystem: vi.fn() }));
vi.mock("../features/channels/bootstrap", () => ({ createChannelsSubsystem: vi.fn() }));
vi.mock("../agent/runtime/lifecycle-publisher", () => ({ createLifecyclePublisher: vi.fn() }));
vi.mock("./plugin-v2-bootstrap", () => ({ startPluginV2Bootstrap: vi.fn(async () => ({ controller: { status: () => "disabled", uninstallPlugin: vi.fn(), getTurnContextContributors: () => [] }, dispose: vi.fn() })) }));
vi.mock("../agent/runtime/agent-runtime", () => ({ createAgentRuntime: vi.fn() }));
vi.mock("../features/proactive/proactive-lifecycle", () => ({ createProactiveLifecycle: vi.fn() }));
vi.mock("../agent/services/social-context/social-context-service", () => ({ createSocialContextService: vi.fn() }));
vi.mock("../platform/git/git-service", () => ({ createGitService: vi.fn() }));
vi.mock("../platform/git/git-executable", () => ({ resolveGitExecutable: vi.fn() }));
vi.mock("../platform/git/code-git-ipc", () => ({ registerCodeGitIpc: vi.fn(() => ({ dispose: vi.fn() })) }));
vi.mock("../platform/windows/tray", () => ({ createTray: vi.fn() }));
vi.mock("../features/diagnostics/memory-online-once/runner", () => ({ ADMISSION_ROOT: vi.fn() }));
vi.mock("../features/diagnostics/memory-online-once/main-entry", () => ({ createMainProbeEntry: vi.fn() }));
vi.mock("../base/identity/create-splash-window", () => ({ createSplashWindow: vi.fn() }));
vi.mock("../base/identity/startup-window-reveal", () => ({ revealStartupWindows: vi.fn() }));
vi.mock("../features/music/bootstrap", () => ({ bootstrapMusicService: vi.fn() }));
vi.mock("../platform/screenshot/screenshot-lifecycle", () => ({ initializeScreenshotService: vi.fn() }));
vi.mock("./bootstrap-config", () => ({ bootstrapConfigGetters: vi.fn() }));
vi.mock("../platform/permission/bootstrap", () => ({ bootstrapPermission: vi.fn() }));
vi.mock("../agent/runtime/pop-quiz", () => ({ registerPopQuizIpc: vi.fn(), registerPopQuizTool: vi.fn() }));
vi.mock("./background", () => ({ startBackground: vi.fn() }));
vi.mock("./electron-lifecycle", () => ({ installUpdateShutdownFallback: vi.fn() }));
vi.mock("../agent/runtime/sticker-settings", () => ({ getStickerManagerConfig: vi.fn(), setStickerEnabled: vi.fn() }));
vi.mock("../knowledge/stickers/sticker-storage", () => ({ addUserSticker: vi.fn(), deleteUserSticker: vi.fn() }));
vi.mock("../memory/legacy/panel", () => ({ loadImportedDocumentPanelData: vi.fn(), loadMemoryPanelData: vi.fn() }));
vi.mock("../memory/legacy/memory-store", () => ({ memoryStore: vi.fn() }));
vi.mock("../memory/legacy/obsidian-exporter", () => ({ exportMemoryToObsidianVault: vi.fn(), syncToBoundVault: vi.fn() }));
vi.mock("../memory/legacy/obsidian-vault-config", () => ({ loadObsidianVaultConfig: () => ({}), saveObsidianVaultConfig: vi.fn(), unbindVault: vi.fn() }));
vi.mock("../features/sessions/chats-store", () => ({
  initialize:vi.fn(),getSession: vi.fn(), getSessionForWorkspaceAccess: vi.fn(), captureWorkspaceBindingForRun: vi.fn(), getSessionModelSelectionRevision: vi.fn(() => 0), getSessionKind: vi.fn(() => null), lookupSessionTitles: vi.fn(() => new Map<string, string>()),
  listSessions: () => [], onWorkspaceBindingChanged: () => () => undefined, onSessionModelSelectionChanged: () => () => undefined,
}));
vi.mock("../tooling/registry/tool-registry", () => ({ toolRegistry: { getAll: () => [], register: vi.fn() } }));
import { initialize as initializeChatsStore } from "../features/sessions/chats-store";
import { registerChatsIpc } from "../features/sessions/chats-ipc";
import { createDefaultApplicationDependencies } from "./default-dependencies";
import { createStorageContext } from "../base/storage/storage-context";
import { applyElectronPaths, resolveRuntimeProfile } from "../base/identity/runtime-profile";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const run of cleanup.splice(0).reverse()) await run(); m.resources.clear(); m.events.length = 0;  m.chat = null; m.app.requestSingleInstanceLock.mockReturnValue(true); });
function contents(id = 1) { return Object.assign(new EventEmitter(), { id, mainFrame: { processId: 10 + id, routingId: 20 + id, detached: false }, isDestroyed: () => false, send: vi.fn() }); }
function fixture() {
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "firefly-retired-entry-")));
  cleanup.push(() => fs.rmSync(root, { recursive:true, force:true }));
  fs.mkdirSync(path.join(root,"isolated"));
  const profile=resolveRuntimeProfile({argv:["--firefly-profile=test",`--firefly-isolation-root=${path.join(root,"isolated")}`],env:{},isPackaged:false,productionAppData:path.join(root,"unopened-production")});
  const storage=createStorageContext(profile);
  m.storage=storage;
  const dir=path.join(storage.dataRoot,"skills","my-private-original");
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,"SKILL.md");
  fs.writeFileSync(file,"Original synthetic user notes.");
  const fetch=vi.fn(() => {throw Error("Unexpected remote request");});
  vi.stubGlobal("fetch",fetch);
  return {root,storage,file,fetch};
}
async function wiring(primary = true, prepare = true) {
  const f = fixture(); m.events.push("profile-paths"); m.app.getPath.mockImplementation((name: string) => name === "exe" ? path.join(f.root, "app.exe") : f.storage.profile[name as "userData"]); applyElectronPaths(m.app as any, f.storage.profile);
  m.app.requestSingleInstanceLock.mockClear();
  m.app.requestSingleInstanceLock.mockImplementation(() => { m.events.push("single-instance"); return primary; });
  const deps = createDefaultApplicationDependencies();
  const admission=prepare?deps.prepare():undefined;
  let owner:Parameters<typeof initializeChatsStore>[0]=undefined;
  if(admission?.isPrimaryProcess){
    cleanup.push(async()=>{
    await m.resources.get("workspace-binding-owner")?.dispose();
    if(owner)expect(owner.isLive()).toBe(false);
    await m.resources.get("transcript-owner")?.dispose();
    await m.resources.get("telemetry")?.dispose();
  });
    const initialized=vi.mocked(initializeChatsStore).mock.calls.length;
    deps.startPersistence!();
    expect(vi.mocked(initializeChatsStore).mock.calls.length).toBe(initialized+1);
    owner=vi.mocked(initializeChatsStore).mock.calls.at(-1)?.[0];
    expect(owner?.isLive()).toBe(true);expect(m.resources.get("transcript-owner")?.phase).toBe("flushPersistence");
  }
  await deps.startShell(); m.shell!.createWindowManager();
  const handlers = new Map<string, any>(), ipc = { handle: (channel: string, handler: any) => handlers.set(channel, handler), on: vi.fn(), removeHandler: vi.fn(), dispose: vi.fn() };
  const chat = contents(); m.chat = { webContents: chat, isDestroyed: () => false }; await deps.startCore({ ipc, windowManager: {}, tray: {} } as any);
  return { ...f, deps, owner, handlers, ipc };
}
function register(f: Awaited<ReturnType<typeof wiring>>) {
  m.core!.registerCoreIpc({ ipc: f.ipc, runtime: { buildOptions: vi.fn(), onRunFinished: vi.fn() }, services: { screenshot: {}, proactive: {}, embedding: {}, update: {} } } as any);
  expect(f.owner?.isLive()).toBe(true);expect(vi.mocked(registerChatsIpc).mock.calls.at(-1)?.[1]?.workspaceBindingOwner).toBe(f.owner);
}

it("keeps browser, voice and workspace binding registration while retiring the legacy extension market", async () => {
  const f=await wiring();
  register(f);
  expect(m.core).not.toHaveProperty("initSkills");
  expect([...f.handlers.keys()].filter(k => typeof k === "string" && /^(?:external-skills|skill):/.test(k))).toEqual([]);
  expect(m.resources.has("external-skills")).toBe(false);
  // The real production registration exposes only the shared workspace bridge.
  expect([...f.handlers.keys()].filter(k => k.startsWith("browser:")).sort()).toEqual([
    MANUAL_BROWSER_WORKSPACE_IPC.availability, MANUAL_BROWSER_WORKSPACE_IPC.permission, MANUAL_BROWSER_WORKSPACE_IPC.command,
  ].sort());
  expect((await import("../platform/speech/asr/desktop-asr-ipc")).registerDesktopAsrIpc).toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(fs.readFileSync(f.file,"utf8")).toBe("Original synthetic user notes.");
});
