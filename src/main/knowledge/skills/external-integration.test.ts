vi.mock("../../platform/browser/manual-browser-workspace", () => ({ createManualBrowserWorkspace: vi.fn() }));
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import type { CoreDependencies } from "../../app/core-bootstrap";
import type { ShellDependencies } from "../../app/shell-bootstrap";
import type { ExternalHostSession, ExternalSkillReview } from "./external-types";
const m = vi.hoisted(() => ({ exposed: new Map<string, any>(), handlers: new Map<string, any>(), event: null as any,
  dangerous: { mcpAdd: vi.fn(), connectorCreate: vi.fn(), channelRegister: vi.fn(), permissionSet: vi.fn(), browserGrant: vi.fn() },
  invoke: vi.fn(async (channel: string, payload: unknown): Promise<any> => { const handler = m.handlers.get(channel); if (!handler) throw Error("UNREGISTERED_TEST_IPC:" + channel); return handler(m.event, payload); }),
  storage: null as any, chat: null as any, core: null as CoreDependencies | null, shell: null as ShellDependencies | null, windowOptions: null as any,
  enableFailure: null as null | ((error: unknown) => void),
  events: [] as string[], reviews: [] as ExternalSkillReview[], hosts: [] as ExternalHostSession[], resources: new Map<string, { phase: string; dispose: () => Promise<void> | void }>(),
  app: { once: vi.fn(), on: vi.fn(), removeListener: vi.fn(), quit: vi.fn(), commandLine: { hasSwitch: () => false, appendSwitch: vi.fn() }, isPackaged: false,
    requestSingleInstanceLock: vi.fn(() => true), hasSingleInstanceLock:vi.fn(():boolean=>m.app.requestSingleInstanceLock.mock.results.at(-1)?.value===true), getPath: vi.fn((name: string): string => name === "exe" ? "/tmp/firefly-test/app.exe" : "/tmp/firefly-test"), setPath: vi.fn(), setName: vi.fn(), setAppUserModelId: vi.fn(), setAppLogsPath: vi.fn(), getAppPath: () => "/tmp/firefly-test", getVersion: () => "0.0.0-test" },
}));
vi.mock("electron", () => ({ app: m.app, BrowserWindow: { getAllWindows: () => [] }, dialog: {}, screen: {}, powerMonitor: { on: vi.fn(), removeListener: vi.fn() }, globalShortcut: { register: vi.fn(() => true), unregister: vi.fn(), isRegistered: vi.fn(() => false) },
  contextBridge: { exposeInMainWorld: (name: string, value: any) => m.exposed.set(name, value) },
  ipcRenderer: { invoke: m.invoke, on: vi.fn(), off: vi.fn(), removeListener: vi.fn(), send: vi.fn() }, webUtils: { getPathForFile: vi.fn() } }));
vi.mock("../../../preload/music", () => ({ exposeMusicApi: vi.fn() }));
vi.mock("../../platform/permission/permission", () => ({ setCurrentLevel: m.dangerous.permissionSet }));
vi.mock("../../platform/browser/browser-authorization-domain", () => ({ createBrowserAuthorizationDomainRegistry: m.dangerous.browserGrant }));
vi.mock("../../features/channels/manager", () => ({ channelManager: { register: m.dangerous.channelRegister } }));
vi.mock("electron-updater", () => ({ autoUpdater: {} }));
vi.mock("../../base/storage/storage-context", async load => ({ ...await load<typeof import("../../base/storage/storage-context")>(), getStorageContext: () => m.storage }));
vi.mock("../../platform/windows/window-state", () => ({ get reactChatWindow() { return m.chat; }, sidebarWindow: null, settingsWindow: null, setGetCurrentAppIconPath: vi.fn(), getCurrentAppIconPath: () => "", markStartupPhaseReady: vi.fn() }));
vi.mock("./external-reviews", () => ({ EXTERNAL_SKILL_REVIEWS: m.reviews }));
vi.mock("./", async load => { const real = await load<typeof import("./")>(); return { ...real, initSkills: vi.fn(async (storage, host) => { m.events.push("scan"); m.hosts.push(host); return real.initSkills(storage, host); }), setSkillEnabled: (...args: Parameters<typeof real.setSkillEnabled>) => { try { return real.setSkillEnabled(...args); } catch (error) { try { m.enableFailure?.(error); } catch { /* observation only */ } throw error; } } }; });
vi.mock("../../base/storage/external-content-paths", async load => ({ ...await load<typeof import("../../base/storage/external-content-paths")>(), getExternalContentPaths: () => ({ installRoot: path.join(m.storage.profile.isolationRoot, "app"), builtinSkillDirectory: path.join(m.storage.profile.isolationRoot, "builtin"), userSkillDirectories: [path.join(m.storage.dataRoot, "skills")], promptDirectories: [] }) }));
vi.mock("../../base/logging/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, LogTag: { Skills: "skills", Runtime: "runtime" } }));
vi.mock("./skill-tools", () => ({ registerSkillTools: vi.fn() }));
vi.mock("../../app/core-bootstrap", () => ({ startCore: vi.fn(async deps => { m.core = deps; return {} }) }));
vi.mock("../../app/shell-bootstrap", () => ({ startShell: vi.fn(async deps => { m.shell = deps; return {} }) }));
vi.mock("../../base/lifecycle/shutdown", () => ({ createShutdownCoordinator: () => ({ register: (input: any) => m.resources.set(input.id, input), registerEmergencyFlush: vi.fn(), requestControlledShutdown: vi.fn() }) }));
vi.mock("../../base/lifecycle/readiness", () => ({ createStartupReadiness: () => ({ transition: vi.fn() }) }));
vi.mock("../../platform/windows/window-activation", () => ({ createWindowActivationBroker: () => ({ request: vi.fn() }) }));
vi.mock("../../platform/windows/window-manager", () => ({ createWindowManager: (options: any) => { m.windowOptions = options; return {} } }));
vi.mock("../../agent/memory-runtime/main-default-memory", () => ({ createMainDefaultMemory: () => null }));
vi.mock("../../features/plugins/host/pending-turn-lifecycle", () => ({ createPendingTurnLifecycle: () => ({ disposeAll: vi.fn() }) }));
vi.mock("../../platform/browser/browser-host-owner", () => ({ registerBrowserHostOwner: () => ({ dispose: vi.fn() }), registerManualBrowserHostOwner: () => ({ dispose: vi.fn() }) }));
vi.mock("../../platform/speech/asr/desktop-asr-ipc", () => ({ registerDesktopAsrIpc: () => ({ dispose: vi.fn() }) }));
vi.mock("../../model/config/model-settings", () => ({ getDefaultModelProfile: vi.fn(), getCachedSavedModelProfile: vi.fn(), listCachedSavedModelProfileIds: vi.fn(), loadModelSettings: () => ({}), saveModelSettings: vi.fn(), onModelConnectionChanged: () => () => {} }));
vi.mock("../../memory/policy/memory-settings-ipc", () => ({ registerMemorySettingsIpc: vi.fn() }));
vi.mock("../../agent/tools/browser-workspace-executor", () => ({ createBrowserWorkspaceExecutor: vi.fn() }));
vi.mock("../../agent/memory-runtime/main-desktop-memory", () => ({ createMainDesktopMemory: vi.fn() }));
vi.mock("../../agent/memory-runtime/desktop-memory-backend", () => ({ openDesktopMemoryBackend: vi.fn(), desktopMemoryAdmissionMode: vi.fn() }));
// Primary startup uses the actual SQLite transcript owner in this fixture isolation root.
vi.mock("../../agent/loop/run-store", () => ({ getAgentRunStore: vi.fn() }));
vi.mock("../../base/identity/gpu-sandbox-acl", () => ({ ensureGpuSandboxAcl: vi.fn() }));
vi.mock("../../base/storage/external-content-migration", () => ({ migrateStagedExternalContent: vi.fn() }));
vi.mock("../../../shared/banner", () => ({ renderBanner: vi.fn() }));
vi.mock("../../base/identity/env", () => ({ isDev: vi.fn() }));
vi.mock("../../platform/settings/settings-facade", () => ({ loadGeneralSettings: () => ({}), saveGeneralSettings: vi.fn(), onGeneralSettingsChanged: vi.fn(), loadTtsSettings: vi.fn(), saveTtsSettings: vi.fn(), getTtsSettingsSnapshot: vi.fn(), toTtsSettingsSnapshot: vi.fn() }));
vi.mock("../../features/settings/settings-ipc", () => ({ registerSettingsIpc: vi.fn() }));
vi.mock("../../features/settings/general-settings-lifecycle", () => ({ applyGeneralSettings: vi.fn(), handleGeneralSettingsChanged: vi.fn(), syncVolcanoSearchMcp: vi.fn() }));
vi.mock("../rag/document-index-queue", () => ({ configureDocumentIndexQueue: vi.fn() }));
vi.mock("../rag/document-index-worker", () => ({ runDocumentIndexJob: vi.fn() }));
vi.mock("../../agent/services/llm/llm-client", () => ({ createLlmClient: vi.fn() }));
vi.mock("../../agent/services/embedding/embedding-index-service", () => ({ createEmbeddingIndexService: vi.fn() }));
vi.mock("../../memory/legacy/rag-recall-source", () => ({}));
vi.mock("../rag", () => ({ addL2MemoryVector: vi.fn(), deleteUserMemoryVectors: vi.fn(), flushRAGStore: vi.fn(), flushRAGStoreSync: vi.fn(), getEntriesBySource: vi.fn(), initRAG: vi.fn(), isUserMemoryVectorStoreReady: vi.fn() }));
vi.mock("../rag/embedding", () => ({ getEmbeddingProvider: vi.fn() }));
vi.mock("../../tooling/registry/tool-registry", () => ({ toolRegistry: vi.fn() }));
vi.mock("../../agent/tools/built-in-tools", () => ({}));
vi.mock("../../agent/tools/tool-registration", () => ({ registerAllTools: vi.fn() }));
vi.mock("../../platform/lsp/manager", () => ({ LspManager: vi.fn() }));
vi.mock("../../agent/sandbox/sandbox-exec", () => ({ initSandbox: vi.fn() }));
vi.mock("../../agent/tools/plan-mode", () => ({ enterPlanDiscussing: vi.fn(), exitPlanMode: vi.fn(), getPlanState: vi.fn(), initPlanPaths: vi.fn(), initPlanStateBroadcaster: vi.fn() }));
vi.mock("../../agent/mcp/mcp-manager", () => ({ initMcpManager: vi.fn(), pruneMcpServersByIds: vi.fn(), addMcpServer: m.dangerous.mcpAdd, removeMcpServer: vi.fn(), listMcpServers: vi.fn() }));
vi.mock("../../agent/mcp/sync-mcp-builtin", () => ({ syncPlaywrightMcp: vi.fn(), REMOVED_BUILTIN_MCP_IDS: vi.fn() }));
vi.mock("../../platform/updater/app-update-ipc", () => ({ registerAppUpdateIpc: vi.fn() }));
vi.mock("../../platform/updater/github-app-updater", () => ({ createGitHubAppUpdateService: vi.fn(), scheduleStartupUpdateCheck: vi.fn() }));
vi.mock("../../features/sessions/window-system-ipc", () => ({ registerWindowSystemIpc: vi.fn() }));
vi.mock("../../model/queue/llm-queue", () => ({ enqueueLLMTask: vi.fn() }));
vi.mock("../../app/protocols-bootstrap", () => ({ registerPrivilegedSchemes: vi.fn(), registerProtocolHandlers: vi.fn() }));
vi.mock("../../memory/legacy/memory-store", () => ({ memoryStore: vi.fn() }));
vi.mock("../../memory/legacy/memory-rag-reconciliation", () => ({ backupMemoryRagFiles: vi.fn(), reconcileMemoryRag: vi.fn() }));
vi.mock("../../features/sessions/chats-ipc", () => ({ registerChatsIpc: vi.fn() }));
vi.mock("../../features/sessions/workspace-files-ipc", () => ({ registerWorkspaceFilesIpc: vi.fn() }));
vi.mock("../../platform/browser/electron-browser-service", () => ({ createElectronBrowserService: vi.fn() }));
vi.mock("../../platform/browser/browser-startup-config", () => ({ createStartupBrowserService: vi.fn() }));
vi.mock("../../platform/browser/browser-service-ipc", () => ({ registerBrowserServiceIpc: vi.fn(), registerManualBrowserWorkspaceIpc: vi.fn(), installBrowserServiceLifecycle: vi.fn() }));
vi.mock("../../platform/interaction/active-chat-target", () => ({
  activeChatTargetRegistry: { onSessionDeleted: () => () => {}, onInvalidated: () => () => {} },
}));
vi.mock("../../features/sessions/open-in-app", () => ({ registerOpenInAppIpc: vi.fn() }));
vi.mock("../../features/sessions/chat-ui-ipc", () => ({ registerChatUiIpc: vi.fn(), getActiveChatSessionId: vi.fn() }));
vi.mock("../../platform/toast/toast-window", () => ({ createToastWindowController: vi.fn() }));
vi.mock("../../platform/toast/toast-service", () => ({ createToastService: vi.fn() }));
vi.mock("../../platform/interaction/toast-events", () => ({ toastEvents: vi.fn() }));
vi.mock("../../platform/windows/create-toast-window", () => ({ createToastWindowShell: vi.fn() }));
vi.mock("../../base/storage/token-usage-store", () => ({ flush: vi.fn() }));
vi.mock("../../base/storage/settings-store", () => ({ loadUserProfile: vi.fn() }));
vi.mock("../../platform/windows/app-icon", () => ({ getAppIconPath: vi.fn() }));
vi.mock("../../features/chat/agui-bridge", () => ({ hasActiveConversationRun: vi.fn(), isActiveConversationRun: vi.fn(), registerAgUiIpc: vi.fn() }));
vi.mock("../../base/identity/locale-context", () => ({ updateLocaleContext: vi.fn() }));
vi.mock("../../features/scheduler/bootstrap", () => ({ createSchedulerSubsystem: vi.fn() }));
vi.mock("../../features/channels/bootstrap", () => ({ createChannelsSubsystem: m.dangerous.connectorCreate }));
vi.mock("../../agent/runtime/lifecycle-publisher", () => ({ createLifecyclePublisher: vi.fn() }));
vi.mock("../../app/plugin-v2-bootstrap", () => ({ startPluginV2Bootstrap: vi.fn(async () => ({ controller: { status: () => "disabled", uninstallPlugin: vi.fn(), getTurnContextContributors: () => [] }, dispose: vi.fn() })) }));
vi.mock("../../agent/runtime/agent-runtime", () => ({ createAgentRuntime: vi.fn() }));
vi.mock("../../features/proactive/proactive-lifecycle", () => ({ createProactiveLifecycle: vi.fn() }));
vi.mock("../../agent/services/social-context/social-context-service", () => ({ createSocialContextService: vi.fn() }));
vi.mock("../../platform/git/git-service", () => ({ createGitService: vi.fn() }));
vi.mock("../../platform/git/git-executable", () => ({ resolveGitExecutable: vi.fn() }));
vi.mock("../../platform/git/code-git-ipc", () => ({ registerCodeGitIpc: vi.fn(() => ({ dispose: vi.fn() })) }));
vi.mock("../../platform/windows/tray", () => ({ createTray: vi.fn() }));
vi.mock("../../features/diagnostics/memory-online-once/runner", () => ({ ADMISSION_ROOT: vi.fn() }));
vi.mock("../../features/diagnostics/memory-online-once/main-entry", () => ({ createMainProbeEntry: vi.fn() }));
vi.mock("../../base/identity/create-splash-window", () => ({ createSplashWindow: vi.fn() }));
vi.mock("../../base/identity/startup-window-reveal", () => ({ revealStartupWindows: vi.fn() }));
vi.mock("../../features/music/bootstrap", () => ({ bootstrapMusicService: vi.fn() }));
vi.mock("../../platform/screenshot/screenshot-lifecycle", () => ({ initializeScreenshotService: vi.fn() }));
vi.mock("../../app/bootstrap-config", () => ({ bootstrapConfigGetters: vi.fn() }));
vi.mock("../../platform/permission/bootstrap", () => ({ bootstrapPermission: vi.fn() }));
vi.mock("../../agent/runtime/pop-quiz", () => ({ registerPopQuizIpc: vi.fn(), registerPopQuizTool: vi.fn() }));
vi.mock("../../app/background", () => ({ startBackground: vi.fn() }));
vi.mock("../../app/electron-lifecycle", () => ({ installUpdateShutdownFallback: vi.fn() }));
vi.mock("../../agent/runtime/sticker-settings", () => ({ getStickerManagerConfig: vi.fn(), setStickerEnabled: vi.fn() }));
vi.mock("../stickers/sticker-storage", () => ({ addUserSticker: vi.fn(), deleteUserSticker: vi.fn() }));
vi.mock("../../memory/legacy/panel", () => ({ loadImportedDocumentPanelData: vi.fn(), loadMemoryPanelData: vi.fn() }));
vi.mock("../../memory/legacy/memory-store", () => ({ memoryStore: vi.fn() }));
vi.mock("../../memory/legacy/obsidian-exporter", () => ({ exportMemoryToObsidianVault: vi.fn(), syncToBoundVault: vi.fn() }));
vi.mock("../../memory/legacy/obsidian-vault-config", () => ({ loadObsidianVaultConfig: () => ({}), saveObsidianVaultConfig: vi.fn(), unbindVault: vi.fn() }));
vi.mock("../../features/sessions/chats-store", () => ({
  initialize:vi.fn(),getSession: vi.fn(), getSessionForWorkspaceAccess: vi.fn(), captureWorkspaceBindingForRun: vi.fn(), getSessionKind: vi.fn(() => null), lookupSessionTitles: vi.fn(() => new Map<string, string>()), listSessions: () => [],
  getSessionModelSelectionRevision: vi.fn(() => 0),
  onWorkspaceBindingChanged: () => () => {},
}));
vi.mock("../../tooling/registry/tool-registry", () => ({ toolRegistry: { getAll: () => [], register: vi.fn() } }));
import { initialize as initializeChatsStore } from "../../features/sessions/chats-store";
import { registerChatsIpc } from "../../features/sessions/chats-ipc";
import { createDefaultApplicationDependencies } from "../../app/default-dependencies";
import { IPC } from "../../../shared/ipc-channels";
import type { ExternalResult, ExternalSkillSourceId } from "../../../shared/external-skills";
import type { SettingsApi } from "../../../renderer/settings/shared/types";
import { isolatedStorageContext, createExternalFixture, isRawFileUrl, rawFile } from "./testing/external-fixtures.test-support";
import { applyElectronPaths, within } from "../../base/identity/runtime-profile";
import { createStorageContext } from "../../base/storage/storage-context";
import * as skills from "./index";
import { AtomicJsonStore } from "../../base/storage/atomic-json-store";
import { ExternalSkillStateStore } from "./external-state";
import { externalSkillId, EXTERNAL_SOURCES } from "./external-policy";
import { digestExternalFiles } from "./external-review";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  // Dispose the real service before removing its injected test root.
  try { await m.resources.get("external-skills")?.dispose(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  for (const run of cleanup.splice(0).reverse()) await run();
  for (const skill of skills.skillRegistry.getAll()) skills.skillRegistry.unregister(skill.id);
  m.resources.clear(); m.handlers.clear(); m.events.length = 0; m.hosts.length = 0; m.reviews.length = 0; m.chat = null; m.event = null; vi.clearAllMocks();
});
function value<T>(result: ExternalResult<T>): T {
  expect(result.ok, result.ok ? undefined : result.code).toBe(true);
  if (!result.ok) throw Error(result.code); return result.value;
}
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const gitHash = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
function contents(id = 1) { return Object.assign(new EventEmitter(), { id, mainFrame: { processId: 10 + id, routingId: 20 + id, detached: false }, isDestroyed: () => false, send: vi.fn() }); }
async function until(check: () => boolean) { for (let i = 0; i < 100 && !check(); i++) await new Promise<void>(resolve => setImmediate(resolve)); expect(check()).toBe(true); }
function treeSnapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  function visit(directory: string) { for (const name of fs.readdirSync(directory)) { const file = path.join(directory, name), stat = fs.lstatSync(file); if (stat.isDirectory()) visit(file); else result[path.relative(root, file)] = stat.isSymbolicLink() ? "SYMLINK:" + fs.readlinkSync(file) : sha256(fs.readFileSync(file)); } }
  visit(root); return result;
}
function mutationAudit(root: string) {
  const paths: string[] = [], descriptors = new Map<number, string>();
  const owned = (location: unknown) => {
    const target = typeof location === "number" ? descriptors.get(location) : location instanceof URL ? location.pathname : String(location);
    expect(target, "Every mutated descriptor must come from an audited open").toBeDefined();
    expect(within(root, target!), "Mutation attempted outside injected test isolation").toBe(true); paths.push(target!);
  };
  for (const name of ["mkdirSync", "writeFileSync", "unlinkSync", "rmdirSync", "rmSync", "chmodSync", "truncateSync"] as const) {
    const original = fs[name] as (...args: any[]) => any;
    vi.spyOn(fs, name).mockImplementation(((...args: any[]) => { owned(args[0]); return original(...args); }) as any);
  }
  for (const name of ["renameSync", "copyFileSync", "cpSync", "linkSync", "symlinkSync"] as const) {
    const original = fs[name] as (...args: any[]) => any;
    vi.spyOn(fs, name).mockImplementation(((...args: any[]) => { owned(args[0]); owned(args[1]); return original(...args); }) as any);
  }
  const open = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation(((location: any, flags: any, mode: any) => {
    if (typeof flags === "string" ? /[wa+]/.test(flags) : !!(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC))) owned(location);
    const fd = open(location, flags, mode); descriptors.set(fd, String(location)); return fd;
  }) as typeof fs.openSync);
  return paths;
}
function dangerousSpies() {
  const spies = Object.values(m.dangerous);
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const) {
    spies.push(vi.spyOn(childProcess, name).mockImplementation((() => { throw Error("DANGEROUS_EXECUTION_DENIED"); }) as any) as any);
  }
  return () => { for (const spy of spies) expect(spy).not.toHaveBeenCalled(); };
}

async function fixture(sourceId: ExternalSkillSourceId = "anthropic", options: { extra?: Record<string, string>; review?: boolean; externalOrigin?: "url" | "git-subdir" } = {}) {
  const isolated = isolatedStorageContext(); cleanup.push(() => { isolated.dispose(); fs.rmSync(isolated.productionSentinelRoot, { recursive: true, force: true }); }); m.storage = isolated.storage;
  const sentinel = path.join(isolated.productionSentinelRoot, "keep.txt"); fs.writeFileSync(sentinel, "synthetic production sentinel"); const sentinelBefore = treeSnapshot(isolated.productionSentinelRoot);
  // Ordinary Skill regression remains fully synthetic; no bundled/vendor directory is scanned.
  const ordinary = path.join(isolated.root, "builtin", "ordinary"); fs.mkdirSync(ordinary, { recursive: true }); fs.writeFileSync(path.join(ordinary, "SKILL.md"), "---\nname: ordinary\ndescription: Synthetic ordinary.\n---\nordinary instructions\n");
  const example = createExternalFixture(), prefix = sourceId === "openai" ? example.review.path : "skills/synthetic-text", source = EXTERNAL_SOURCES[sourceId], commit = "a".repeat(40), treeSha = "b".repeat(40);
  const payload = new Map(Object.entries({ ...example.expectedFiles, ...options.extra }).map(([relative, text]) => [prefix + "/" + relative, Buffer.from(text)]));
  const files = [...payload].map(([path, bytes]) => ({ path, bytes: bytes.length, blobSha1: gitHash(bytes), sha256: sha256(bytes) }));
  if (options.review !== false) m.reviews.push({ ...example.review, sourceId, path: prefix, contentSha256: digestExternalFiles(files), licenses: [{ path: prefix + "/LICENSE", sha256: sha256(payload.get(prefix + "/LICENSE")!), spdx: "MIT", covers: files.map(file => file.path) }] });
  const catalog = sourceId === "openai" ? { plugins: [{ name: "synthetic", source: { source: "local", path: "./plugins/synthetic" } }, ...(options.externalOrigin ? [{ name: "foreign", source: { source: options.externalOrigin, url: "https://example.invalid/foreign/repository", ...(options.externalOrigin === "git-subdir" ? { path: "nested" } : {}) } }] : [])] }
    : { plugins: [{ name: "synthetic", source: "./", skills: ["./" + prefix], license: "MIT", version: "bundle-9" }] };
  const meta = new Map<string, Buffer>([[source.catalogPath, Buffer.from(JSON.stringify(catalog))]]);
  if (sourceId === "openai") meta.set("plugins/synthetic/.codex-plugin/plugin.json", Buffer.from(JSON.stringify({ name: "synthetic", skills: "./skills", license: "MIT", version: "bundle-9" })));
  const blobs = new Map([...meta, ...payload].map(([, bytes]) => [gitHash(bytes), bytes]));
  const tree = [...meta, ...payload].map(([path, bytes]) => ({ path, type: "blob", mode: "100644", sha: gitHash(bytes), size: bytes.length }));
  const base = "https://api.github.com/repos/" + source.repository;
  const route: typeof globalThis.fetch = async input => {
    const url = String(input);
    if (url === base) return Response.json({ default_branch: "main" });
    if (url === base + "/commits/main") return Response.json({ sha: commit });
    if (url === base + "/git/commits/" + commit) return Response.json({ sha: commit, tree: { sha: treeSha } });
    if (url === base + "/git/trees/" + treeSha + "?recursive=1") return Response.json({ sha: treeSha, tree, truncated: false });
    const raw = rawFile(url, source.repository, commit, filePath => { const entry = tree.find(item => item.path === filePath); return entry && blobs.get(entry.sha); }); if (raw) return raw;
    throw Error("UNEXPECTED_SYNTHETIC_ROUTE");
  };
  let hook: typeof globalThis.fetch | undefined;
  const transport = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { const url = String(input); expect(url.startsWith(base) || url.startsWith(`https://raw.githubusercontent.com/${source.repository}/${commit}/`)).toBe(true); expect(init?.credentials).toBe("omit"); expect(init?.redirect).toBe("manual"); expect(new Headers(init?.headers).has("authorization")).toBe(false); expect(new Headers(init?.headers).has("cookie")).toBe(false); return (hook ?? route)(input, init); });
  // Real default-dependencies composition uses Main's global fetch; this is a local mock only.
  vi.stubGlobal("fetch", transport);
  m.app.getPath.mockImplementation((name: string) => name === "exe" ? path.join(isolated.root, "app.exe") : isolated.storage.profile[name as "userData"]);
  applyElectronPaths(m.app as any, isolated.storage.profile);
  const deps = createDefaultApplicationDependencies(); const admission=deps.prepare(); expect(admission.isPrimaryProcess).toBe(true);
  let owner:Parameters<typeof initializeChatsStore>[0]=undefined;
  cleanup.push(async()=>{
    await m.resources.get("workspace-binding-owner")?.dispose();
    if(owner)expect(owner.isLive()).toBe(false);
    await m.resources.get("transcript-owner")?.dispose();
    await m.resources.get("telemetry")?.dispose();
  });
  const initialized=vi.mocked(initializeChatsStore).mock.calls.length;
  deps.startPersistence!();
  expect(vi.mocked(initializeChatsStore).mock.calls.length).toBe(initialized+1);
  owner=vi.mocked(initializeChatsStore).mock.calls.at(-1)?.[0];expect(owner?.isLive()).toBe(true);
  expect(m.resources.get("transcript-owner")?.phase).toBe("flushPersistence");
  await deps.startShell(); m.shell!.createWindowManager();
  const chat = contents(); m.chat = { webContents: chat, isDestroyed: () => false }; m.event = { sender: chat, senderFrame: chat.mainFrame };
  const ipc = { handle: (channel: string, handler: any) => m.handlers.set(channel, handler), on: vi.fn(), removeHandler: vi.fn(), dispose: vi.fn() };
  await deps.startCore({ ipc, windowManager: {}, tray: {} } as any); await m.core!.initSkills();
  m.core!.registerCoreIpc({ ipc, runtime: { buildOptions: vi.fn(), onRunFinished: vi.fn() }, services: { screenshot: {}, proactive: {}, embedding: {}, update: {} } } as any);
  expect(vi.mocked(registerChatsIpc).mock.calls.at(-1)?.[1]?.workspaceBindingOwner).toBe(owner);
  await import("../../../preload/index"); const settings = m.exposed.get("settings") as SettingsApi; expect(settings.externalSkills).toBeDefined();
  const api = settings.externalSkills!;
  const paths = mutationAudit(isolated.root);
  const id = externalSkillId(sourceId, source.repository, prefix), formal = path.join(isolated.storage.dataRoot, "skills", id), stateFile = path.join(isolated.storage.stateRoot, "external-skills", id + ".json");
  return { ...isolated, id, sourceId, api, settings, chat, files, prefix, payload, tree, formal, stateFile, transport, route, paths, deps,
    stages: () => { const root = path.join(isolated.storage.cacheRoot, "external-skills"); return fs.existsSync(root) ? fs.readdirSync(root) : []; },
    setHook: (next: typeof globalThis.fetch) => { hook = next; },
    preserved: () => { expect(treeSnapshot(isolated.productionSentinelRoot)).toEqual(sentinelBefore); expect(paths.every(file => within(isolated.root, file))).toBe(true); },
  };
}

/** Temporary CI diagnosis. Observe existing synthetic operations only; never re-read a file or change an assertion. */
function observeSkillCi(f: Awaited<ReturnType<typeof fixture>>, scenario: "bridge" | "retry", before?: Buffer) {
  type Phase = "restart" | "first-enable" | "expected-injected-failure" | "explicit-retry";
  type Identity = { dev: number; ino: number; nlink: number; size: number; mtimeMs: number; kind: "file" | "directory" | "other" };
  let phase: Phase = scenario === "bridge" ? "restart" : "expected-injected-failure";
  const events: unknown[] = [], failures: unknown[] = [], seenErrors = new Set<string>(), restorers: Array<() => void> = [];
  let observerErrors = 0, dropped = 0, droppedFailures = 0, sequence = 0, installed = false, finished = false;
  const safe = (fn: () => void) => { try { fn(); } catch { observerErrors++; } };
  const phaseCounts = new Map<Phase, number>();
  const note = (event: string, details: unknown) => { const count = phaseCounts.get(phase) ?? 0; phaseCounts.set(phase, count + 1); const seq = ++sequence; if (count < 240) events.push({ seq, phase, event, details }); else dropped++; };
  const codes = new Set(["STATE_INVALID", "STORAGE_FAILED", "TARGET_EXISTS", "ROLLBACK_FAILED", "PATH_INVALID", "DIGEST_MISMATCH", "LIMIT_EXCEEDED", "DEPENDENCY_BLOCKED",
    "SKILL_EXTERNAL_UNAVAILABLE", "SKILL_STORAGE_NOT_INITIALIZED", "SKILL_ENABLE_ARGUMENT_INVALID", "SKILL_DIRECTORY_LINK", "ATOMIC_JSON_WRITE_FAILED",
    "ATOMIC_JSON_READ_FAILED", "ATOMIC_JSON_EXISTING_INVALID", "ATOMIC_JSON_SHAPE_INVALID", "EACCES", "EPERM", "EBUSY", "ENOENT", "EEXIST", "EINVAL", "ENOSPC",
    "EMFILE", "ENFILE", "EIO", "ELOOP", "ENOTDIR", "EISDIR", "EROFS", "ENOTEMPTY", "ETIMEDOUT"]);
  const allowed = (value: unknown) => typeof value === "string" && codes.has(value) ? value : undefined;
  const errorInfo = (error: unknown, depth = 0): unknown => {
    const e = error as NodeJS.ErrnoException;
    return { name: ["Error", "ExternalStorageError", "TypeError", "AggregateError", "AssertionError"].includes(e?.name) ? e.name : "other",
      code: allowed(e?.code), reason: typeof e?.message === "string" && e.message.startsWith("INJECTED_ENABLE_FAILURE:") ? "expected-injected-enable-failure" : allowed(e?.message),
      errno: typeof e?.errno === "number" && Number.isFinite(e.errno) ? e.errno : undefined,
      frames: [...String(e?.stack ?? "").replaceAll("\\", "/").matchAll(/(src\/main\/(?:knowledge\/skills\/(?:external-state|external-scan|index|skill-path-safety|external-integration\.test)|base\/storage\/atomic-json-store|features\/memory\/memory-user-ipc)\.ts:\d+:\d+)/g)].map(x => x[1]).slice(0, 8),
      ...(depth < 2 && e?.cause ? { cause: errorInfo(e.cause, depth + 1) } : {}),
      ...(depth < 2 && error instanceof AggregateError ? { causes: [...error.errors].slice(0, 3).map(child => errorInfo(child, depth + 1)) } : {}) };
  };
  const firstError = (operation: string, error: unknown, target?: string) => {
    const key = JSON.stringify([phase, operation, target, allowed((error as NodeJS.ErrnoException)?.code), allowed((error as Error)?.message)]);
    if (seenErrors.has(key)) return;
    seenErrors.add(key); if (failures.length < 80) failures.push({ seq: ++sequence, phase, operation, target, error: errorInfo(error) }); else droppedFailures++;
  };
  const canonical = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const state = canonical(f.stateFile), directory = canonical(path.dirname(f.stateFile));
  const profile = canonical(f.storage.stateRoot), formal = canonical(f.formal);
  const expected = new Map(f.files.map(file => [canonical(path.join(f.formal, "content", file.path.slice(f.prefix.length + 1))), file.sha256]));
  const descriptors = new Map<number, { key: string; label: string; writer: boolean }>();
  const identify = (value: unknown) => {
    if (typeof value === "number") return descriptors.get(value);
    if (typeof value !== "string") return undefined;
    const key = canonical(value), label =
      key === state ? "state" : key === state + ".lock" ? "lock" : key === state + ".bak" ? "backup" :
      key === directory ? "state-directory" : key === profile ? "profile-directory" :
      key.startsWith(directory + path.sep + "." + path.basename(state)) ? "state-temp" :
      key === formal || key.startsWith(formal + path.sep) ? "installed-content" : undefined;
    return label ? { key, label, writer: false } : undefined;
  };
  const status = (value: any) => ({ present: !!value, enabled: typeof value?.enabled === "boolean" ? value.enabled : undefined,
    status: ["ready", "reimport-required", "committed", "prepared"].includes(value?.external?.status ?? value?.status) ? value.external?.status ?? value.status : undefined });
  const identity = (info: fs.Stats): Identity => ({ dev: info.dev, ino: info.ino, nlink: info.nlink, size: info.size, mtimeMs: info.mtimeMs,
    kind: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other" });
  const equal = (a: Identity, b: Identity) => ({ dev: a.dev === b.dev, ino: a.ino === b.ino, nlink: a.nlink === b.nlink,
    size: a.size === b.size, mtime: a.mtimeMs === b.mtimeMs, kind: a.kind === b.kind });
  let initialStateDigest: string | undefined, lockDigest: string | undefined, acquired: Identity | undefined, written: Identity | undefined, lockPath: Identity | undefined, closed = false;
  safe(() => { if (before) initialStateDigest = sha256(before); });
  const present: Record<string, boolean> = {}, rootIdentity = new Map<string, Identity>();
  const observeExistence = (label: string, exists: boolean) => {
    if (!["state", "backup", "lock"].includes(label) || present[label] === exists) return;
    present[label] = exists; note("existence", { label, exists });
  };
  const restore = () => { while (restorers.length) safe(restorers.pop()!); };
  const method = (owner: any, name: string, relevant: (self: any, args: any[]) => boolean, shape?: (value: any) => unknown) => {
    const original = owner[name];
    if (typeof original !== "function" || vi.isMockFunction(original)) throw Error("DIAGNOSTIC_METHOD_UNAVAILABLE");
    const spy = vi.spyOn(owner, name).mockImplementation(function (this: any, ...args: any[]) {
      let active = false; safe(() => { active = relevant(this, args); if (active) note(name + ":enter", null); });
      try {
        const value = Reflect.apply(original, this, args);
        if (active) safe(() => note(name + ":return", shape?.(value) ?? null));
        return value;
      } catch (error) { if (active) safe(() => firstError(name, error)); throw error; }
    });
    restorers.push(() => spy.mockRestore());
  };
  // In this fixture mutationAudit owns open/write/rename/unlink spies. Keep their original implementations in the chain.
  const io = (name: string, success: (value: any, args: any[], selected: NonNullable<ReturnType<typeof identify>>) => void, at = 0) => {
    const owner = fs as any, current = owner[name], existing = vi.isMockFunction(current);
    const original = existing ? current.getMockImplementation() : current;
    if (typeof original !== "function") throw Error("DIAGNOSTIC_IO_UNAVAILABLE");
    const spy = existing ? current : vi.spyOn(owner, name);
    spy.mockImplementation(function (this: any, ...args: any[]) {
      let selected: ReturnType<typeof identify>;
      safe(() => { selected = identify(args[at]); });
      try {
        const value = Reflect.apply(original, this, args);
        if (name === "openSync") safe(() => { descriptors.delete(value as number); });
        if (name === "closeSync") safe(() => { descriptors.delete(args[0]); });
        if (selected) safe(() => success(value, args, selected!));
        return value;
      } catch (error) {
        if (selected) safe(() => {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (name === "lstatSync" && code === "ENOENT" && ["state", "backup", "lock"].includes(selected!.label)) observeExistence(selected!.label, false);
          else firstError(name, error, selected!.label);
        });
        throw error;
      }
    });
    restorers.push(() => { if (existing) spy.mockImplementation(original); else spy.mockRestore(); });
  };
  const targetId = (_: unknown, args: any[]) => args[0] === f.id;
  const watchWrite = () => { if (installed) safe(() => method(AtomicJsonStore.prototype, "write", self => identify(self.file)?.label === "state")); };
  try {
    m.enableFailure = error => safe(() => firstError("setSkillEnabled:original", error));
    restorers.push(() => { m.enableFailure = null; });
    method(skills.skillRegistry, "getById", targetId, status);
    const targetStore = (self: any) => typeof self?.storage?.stateRoot === "string" && canonical(self.storage.stateRoot) === profile;
    method(ExternalSkillStateStore.prototype, "assertRoot", targetStore);
    method(ExternalSkillStateStore.prototype, "assertWritable", targetStore);
    method(ExternalSkillStateStore.prototype, "read", targetId, status);
    method(ExternalSkillStateStore.prototype, "unlockedRecord", targetId, value => status(value?.record));
    method(ExternalSkillStateStore.prototype, "hasLock", (_, args) => identify(args[0])?.label === "state", value => { observeExistence("lock", value === true); return { exists: value === true }; });
    method(ExternalSkillStateStore.prototype, "setEnabledOwned", targetId);
    method(ExternalSkillStateStore.prototype, "mutate", targetId);
    io("openSync", (fd, args, target) => {
      const writer = target.label === "lock" && args[1] === "wx";
      descriptors.set(fd, { ...target, writer });
      if (writer) { acquired = written = lockPath = undefined; lockDigest = undefined; closed = false; observeExistence("lock", true); note("lock-acquired", null); }
    });
    io("lstatSync", (info, _, target) => {
      observeExistence(target.label, true);
      if (target.label === "lock") {
        lockPath = identity(info);
        if (written) note("lock-path-vs-write", { afterClose: closed, same: equal(written, lockPath) });
      } else if (target.label === "state-directory" || target.label === "profile-directory") {
        const current = identity(info), previous = rootIdentity.get(target.label);
        if (!previous) note("directory-observed", { target: target.label });
        if (previous) { const same = equal(previous, current); if (Object.values(same).some(value => !value)) note("directory-identity-changed", { target: target.label, same }); }
        rootIdentity.set(target.label, current);
      }
    });
    io("fstatSync", (info, _, target) => {
      if (target.label !== "lock") return;
      const current = identity(info);
      if (target.writer) { if (lockDigest) { written = current; if (acquired) note("lock-written-vs-acquired", { same: equal(acquired, current) }); } else acquired = current; }
      else if (lockPath) note("lock-reader-vs-path", { afterClose: closed, same: equal(lockPath, current) });
    });
    io("closeSync", (_, __, target) => { if (target.writer) { closed = true; note("lock-writer-closed", null); } });
    io("writeFileSync", (_, args, target) => {
      if (target.writer && (typeof args[1] === "string" || Buffer.isBuffer(args[1]))) { lockDigest = sha256(args[1]); note("lock-bytes-written", null); }
    });
    io("fsyncSync", (_, __, target) => { if (target.writer) note("lock-writer-fsync", null); });
    io("readFileSync", (value, _, target) => {
      if (typeof value !== "string" && !Buffer.isBuffer(value)) return;
      if (target.label === "lock") note("lock-bytes-vs-write", { afterClose: closed, equal: lockDigest === undefined ? "unknown" : sha256(value) === lockDigest });
      else if (target.label === "state" || target.label === "backup") {
        if (target.label === "state" && initialStateDigest === undefined) initialStateDigest = sha256(value);
        let enabled: boolean | "unknown" = "unknown";
        try { const parsed = JSON.parse(typeof value === "string" ? value : value.toString("utf8")); if (typeof parsed?.enabled === "boolean") enabled = parsed.enabled; } catch { /* shape not observed */ }
        note("state-bytes", { target: target.label, enabled, equalToBefore: initialStateDigest === undefined ? "unknown" : sha256(value) === initialStateDigest });
      } else if (expected.has(target.key)) note("installed-content-version", { equal: sha256(value) === expected.get(target.key) });
    });
    io("renameSync", (_, __, target) => { observeExistence(target.label, true); note("rename-to", { target: target.label }); }, 1);
    io("unlinkSync", (_, __, target) => { observeExistence(target.label, false); note("unlink", { target: target.label }); });
    io("readdirSync", () => {});
    installed = true;
    if (scenario === "bridge") watchWrite();
  } catch (error) { observerErrors++; safe(() => firstError("observer-setup", error)); restore(); }
  return {
    next(value: Phase) { phase = value; if (value === "explicit-retry") watchWrite(); },
    injectionCalls(count: number) { safe(() => note("expected-injection-call-count", count)); },
    finish() {
      if (finished) return;
      finished = true; restore();
      safe(() => console.log("FF_SKILL_CI_DIAG " + JSON.stringify({ scenario, source: f.sourceId === "anthropic" ? "anthropic" : "other", installed, observerErrors, dropped, droppedFailures, events, failures })));
    },
  };
}


function beginSkillCi(f: Awaited<ReturnType<typeof fixture>>, scenario: "bridge" | "retry", before?: Buffer) {
  try { return observeSkillCi(f, scenario, before); }
  catch { try { console.log("FF_SKILL_CI_DIAG " + JSON.stringify({ scenario, installed: false, observerErrors: 1 })); } catch { /* original test continues */ } return undefined; }
}

it.each(["openai", "anthropic"] as const)("no_execution_or_permission_expansion: end_to_end_isolated %s bridge through real Main assembly/fs/registry stays disabled until explicit enable and persists restart", async sourceId => {
  const f = await fixture(sourceId); const checkDangerous = dangerousSpies();
  // Real Main uses the injected global mock transport; unknown routes throw locally.
  // No synthetic response ever falls through to the network.
  const listed = value(await f.api.list(sourceId)); expect(listed.map(skill => skill.id)).toEqual([f.id]);
  const detail = value(await f.api.detail(sourceId, f.id)); expect(detail.review).toBe("unreviewed"); expect(detail.files).toEqual([]); expect(detail.preview?.complete).toBe(false); expect(detail.version).toBeUndefined(); expect(detail.bundle.version).toBe("bundle-9");
  const ready = value(await f.api.prepare(sourceId, f.id)); expect(ready.skill.files).toEqual(f.files); expect(ready.skill.review).toBe("approved"); expect(ready.skill).not.toHaveProperty("preview"); expect(f.stages()).toHaveLength(1);
  expect(value(await f.api.commit(ready.token))).toEqual({ id: f.id, enabled: false, contentSha256: ready.contentSha256 }); expect(f.stages()).toEqual([]);
  for (const [file, bytes] of f.payload) expect(fs.readFileSync(path.join(f.formal, "content", file.slice(f.prefix.length + 1)))).toEqual(bytes);
  expect(skills.listSkillsForUi()).toContainEqual(expect.objectContaining({ id: f.id, enabled: false, tools: [] }));
  expect(skills.skillRegistry.getBody(f.id)).toBeNull(); expect(skills.skillRegistry.getReference(f.id, "guide.md")).toBeNull();
  for (const mode of ["work", "code"] as const) expect(skills.skillRegistry.getEnabledForMode(mode).map(skill => skill.id)).not.toContain(f.id);
  const restartStorage = createStorageContext(f.storage.profile), restartHost = { runId: randomUUID(), isPrimaryProcess: () => true };
  const diagnosis = sourceId === "anthropic" ? beginSkillCi(f, "bridge") : undefined;
  try {
    await skills.initSkills(restartStorage, restartHost); expect(skills.skillRegistry.getById(f.id)?.enabled).toBe(false); expect(skills.skillRegistry.getBody(f.id)).toBeNull();
    diagnosis?.next("first-enable");
    expect(await f.settings.setSkillEnabled!(f.id, true)).toEqual({ ok: true });
    expect(new ExternalSkillStateStore(restartStorage, restartHost).read(f.id)?.enabled).toBe(true);
  } finally { diagnosis?.finish(); }
  for (const mode of ["work", "code"] as const) expect(skills.skillRegistry.getEnabledForMode(mode).map(skill => skill.id)).toContain(f.id);
  expect(skills.skillRegistry.getBody(f.id)).toContain("Synthetic text"); expect(skills.skillRegistry.getReference(f.id, "guide.md")).toContain("Synthetic guide");
  await skills.initSkills(createStorageContext(f.storage.profile), { ...restartHost, runId: randomUUID() }); expect(skills.skillRegistry.getBody(f.id)).toContain("Synthetic text");
  expect(await f.settings.setSkillEnabled!(f.id, false)).toEqual({ ok: true }); expect(skills.skillRegistry.getBody(f.id)).toBeNull();
  await skills.initSkills(createStorageContext(f.storage.profile), { ...restartHost, runId: randomUUID() }); expect(skills.skillRegistry.getById(f.id)?.enabled).toBe(false);
  expect(skills.skillRegistry.getBody("ordinary")).toBe("ordinary instructions");
  expect(await f.settings.setSkillEnabled!("ordinary", false)).toEqual({ ok: true }); expect(JSON.parse(fs.readFileSync(path.join(f.storage.configRoot, "skills-enabled.json"), "utf8"))).toEqual({ ordinary: false });
  checkDangerous(); f.preserved(); expect(f.paths.length).toBeGreaterThan(0);
});

it("end_to_end_isolated exact static review is required despite explicit Renderer confirmation", async () => {
  const f = await fixture("openai", { review: false }); const check = dangerousSpies();
  expect(value(await f.api.detail("openai", f.id)).blockers).toContain("REVIEW_REQUIRED");
  expect(await f.api.prepare("openai", f.id)).toMatchObject({ ok: false, code: "REVIEW_REQUIRED" });
  expect(await f.api.commit("0".repeat(64))).toMatchObject({ ok: false, code: "TOKEN_INVALID" }); expect(f.stages()).toEqual([]); expect(fs.existsSync(f.formal)).toBe(false); check(); f.preserved();
});
it.each(["url", "git-subdir"] as const)("end_to_end_isolated OpenAI %s external source remains informational and cannot issue preparation", async externalOrigin => {
  const f = await fixture("openai", { externalOrigin }); const check = dangerousSpies();
  const candidate = value(await f.api.list("openai")).find(skill => skill.id !== f.id)!; expect(candidate.review).toBe("blocked");
  expect(value(await f.api.detail("openai", candidate.id)).blockers).toContain("DEPENDENCY_BLOCKED");
  expect(await f.api.prepare("openai", candidate.id)).toMatchObject({ ok: false, code: "DEPENDENCY_BLOCKED" });
  expect(f.transport.mock.calls.every(([url]) => String(url).startsWith("https://api.github.com/repos/openai/plugins") || String(url).startsWith("https://raw.githubusercontent.com/openai/plugins/"))).toBe(true); expect(f.stages()).toEqual([]); check(); f.preserved();
});
it.each([
  ["script", { "scripts/run.py": "synthetic forbidden script, never execute" }],
  ["nested-reference", { "references/nested/info.md": "unsupported nested text" }],
  ["connector", { "SKILL.md": "---\nname: synthetic-text\ndescription: Synthetic.\n---\nRequires a connector to summarize.\n" }],
  ["binary", { "opaque.bin": "synthetic forbidden binary inventory" }],
] as const)("end_to_end_isolated %s dependency blocks whole import and executes nothing", async (_name, extra) => {
  const f = await fixture("anthropic", { extra }); const check = dangerousSpies();
  const detail = value(await f.api.detail("anthropic", f.id)); expect(detail.review).toBe("unreviewed"); expect(detail.preview?.complete).toBe(false);
  expect(await f.api.prepare("anthropic", f.id)).toMatchObject({ ok: false, code: "DEPENDENCY_BLOCKED" }); expect(f.stages()).toEqual([]); expect(fs.existsSync(f.formal)).toBe(false); check(); f.preserved();
});
it.each(["publish-rename", "state-persist"] as const)("end_to_end_isolated %s failure rolls back real commit without outside writes", async failure => {
  const f = await fixture(); const check = dangerousSpies(); const ready = value(await f.api.prepare("anthropic", f.id));
  if (failure === "publish-rename") { const rename = fs.renameSync; vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to) === path.join(f.formal, "content")) throw Error("INJECTED_PUBLISH_FAILURE"); return rename(from, to); }); }
  else { vi.spyOn(AtomicJsonStore.prototype, "write").mockImplementation(() => { throw Error("INJECTED_STATE_FAILURE:" + f.root); }); }
  const result = await f.api.commit(ready.token); expect(result).toMatchObject({ ok: false, code: "STORAGE_FAILED" }); expect(JSON.stringify(result)).not.toContain(f.root);
  expect(fs.existsSync(f.formal)).toBe(false); expect(fs.existsSync(f.stateFile)).toBe(false); expect(f.stages()).toEqual([]); expect(skills.skillRegistry.getById(f.id)).toBeUndefined(); check(); f.preserved();
});
it("end_to_end_isolated enable write failure leaves disabled bytes and registry, then explicit retry succeeds", async () => {
  const f = await fixture(); const check = dangerousSpies(); const ready = value(await f.api.prepare("anthropic", f.id)); value(await f.api.commit(ready.token)); const before = fs.readFileSync(f.stateFile);
  const failing = vi.spyOn(AtomicJsonStore.prototype, "write").mockImplementation(() => { throw Error("INJECTED_ENABLE_FAILURE:" + f.root); });
  const diagnosis = beginSkillCi(f, "retry", before);
  try {
    try {
      const result = await f.settings.setSkillEnabled!(f.id, true); expect(result).toMatchObject({ ok: false }); expect(JSON.stringify(result)).not.toContain(f.root); expect(fs.readFileSync(f.stateFile)).toEqual(before); expect(skills.skillRegistry.getBody(f.id)).toBeNull();
      for (const mode of ["work", "code"] as const) expect(skills.skillRegistry.getEnabledForMode(mode).map(skill => skill.id)).not.toContain(f.id);
    } finally { diagnosis?.injectionCalls(failing.mock.calls.length); }
    failing.mockRestore(); diagnosis?.next("explicit-retry"); expect(await f.settings.setSkillEnabled!(f.id, true)).toEqual({ ok: true }); expect(skills.skillRegistry.getBody(f.id)).toContain("Synthetic text");
  } finally { diagnosis?.finish(); }
  check(); f.preserved();
});
it("end_to_end_isolated target collision preserves unowned content and never enables it", async () => {
  const f = await fixture(); const check = dangerousSpies(); fs.mkdirSync(f.formal, { recursive: true }); fs.writeFileSync(path.join(f.formal, "keep.txt"), "unowned sentinel"); const before = treeSnapshot(f.formal);
  const ready = value(await f.api.prepare("anthropic", f.id)); expect(await f.api.commit(ready.token)).toMatchObject({ ok: false, code: "TARGET_EXISTS" }); expect(treeSnapshot(f.formal)).toEqual(before); expect(fs.existsSync(f.stateFile)).toBe(false); expect(f.stages()).toEqual([]); check(); f.preserved();
});
it("end_to_end_isolated cancel and refresh revoke review tokens, while duplicate confirmation commits exactly once", async () => {
  const f = await fixture(); const check = dangerousSpies(); let ready = value(await f.api.prepare("anthropic", f.id));
  expect(value(await f.api.cancel())).toEqual({ status: "cancelled" }); expect(f.stages()).toEqual([]); expect(await f.api.commit(ready.token)).toMatchObject({ code: "TOKEN_INVALID" });
  ready = value(await f.api.prepare("anthropic", f.id)); value(await f.api.list("anthropic", true)); expect(await f.api.commit(ready.token)).toMatchObject({ code: "STALE_SNAPSHOT" }); expect(f.stages()).toEqual([]);
  ready = value(await f.api.prepare("anthropic", f.id)); const results = await Promise.all([f.api.commit(ready.token), f.api.commit(ready.token)]); expect(results.filter(result => result.ok)).toHaveLength(1); expect(results.find(result => !result.ok)).toMatchObject({ code: "TOKEN_INVALID" });
  expect(new ExternalSkillStateStore(f.storage).read(f.id)?.enabled).toBe(false); check(); f.preserved();
});
it("end_to_end_isolated main-frame navigation and close revoke preparation before legacy enable", async () => {
  const f = await fixture(); const check = dangerousSpies(); const ready = value(await f.api.prepare("anthropic", f.id));
  f.chat.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true }); expect(f.stages()).toEqual([]); expect(await f.api.commit(ready.token)).toMatchObject({ code: "FORBIDDEN" });
  f.chat.emit("did-navigate-in-page", {}, "file://test#back", true); expect(await f.api.commit(ready.token)).toMatchObject({ code: "STALE_SNAPSHOT" });
  const next = value(await f.api.prepare("anthropic", f.id)); value(await f.api.commit(next.token));
  m.event = { sender: contents(9), senderFrame: f.chat.mainFrame }; expect(await f.settings.setSkillEnabled!(f.id, true)).toMatchObject({ ok: false }); expect(skills.skillRegistry.getBody(f.id)).toBeNull();
  m.event = { sender: f.chat, senderFrame: f.chat.mainFrame }; const window = Object.assign(new EventEmitter(), m.chat); m.windowOptions.onChatWindowCreated(window); m.chat = null; window.emit("closed");
  expect(await f.settings.setSkillEnabled!(f.id, true)).toMatchObject({ ok: false }); expect(skills.skillRegistry.getBody(f.id)).toBeNull(); check(); f.preserved();
});
it("end_to_end_isolated cancel during pre-token transport releases transaction without publication", async () => {
  const f = await fixture(); const check = dangerousSpies(); let entered = false;
  f.setHook(async (_input, init) => { entered = true; return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(Error("SYNTHETIC_CANCEL")), { once: true })); });
  const pending = f.api.prepare("anthropic", f.id); await until(() => entered); expect(value(await f.api.cancel())).toEqual({ status: "cancelled" }); expect(await pending).toMatchObject({ ok: false, code: "CANCELLED" }); expect(f.stages()).toEqual([]); expect(fs.existsSync(f.formal)).toBe(false); check(); f.preserved();
});
it.each(["rate-limit", "redirect", "blob-mismatch"] as const)("end_to_end_isolated %s fails through bridge without fallback or publication", async kind => {
  const f = await fixture(); const check = dangerousSpies();
  f.setHook(async (input, init) => {
    if (kind === "rate-limit") return Response.json({}, { status: 429 });
    if (kind === "redirect") return new Response(null, { status: 302, headers: { location: "https://example.invalid/fallback" } });
    const result = await f.route(input, init); if (isRawFileUrl(String(input))) return new Response("tampered"); return result;
  });
  const result = await f.api.prepare("anthropic", f.id); expect(result).toMatchObject({ ok: false, code: kind === "rate-limit" ? "RATE_LIMITED" : kind === "redirect" ? "NETWORK_FAILED" : "BLOB_MISMATCH" });
  expect(f.stages()).toEqual([]); expect(fs.existsSync(f.formal)).toBe(false); check(); f.preserved();
});
it("end_to_end_isolated request timeout is bounded through the real bridge and never publishes", async () => {
  const f = await fixture(); const check = dangerousSpies(); let entered = false;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  f.setHook(async (_input, init) => { entered = true; return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(Error("SYNTHETIC_REQUEST_TIMEOUT")), { once: true })); });
  const pending = f.api.prepare("anthropic", f.id); await until(() => entered); await vi.advanceTimersByTimeAsync(15000);
  expect(await pending).toMatchObject({ ok: false, code: "REQUEST_TIMEOUT", retryable: true }); expect(f.stages()).toEqual([]); expect(fs.existsSync(f.formal)).toBe(false); check(); f.preserved();
});
it.each(["link", "traversal", "oversize"] as const)("end_to_end_isolated unsafe %s inventory is rejected before publication", async kind => {
  const f = await fixture(); const check = dangerousSpies(); const item = f.tree.find(entry => entry.path.endsWith("/SKILL.md"))!;
  if (kind === "link") item.mode = "120000";
  if (kind === "traversal") item.path = "../outside/SKILL.md";
  if (kind === "oversize") item.size = 1048577;
  const result = await f.api.prepare("anthropic", f.id);
  expect(result).toMatchObject({ ok: false, code: kind === "link" ? "TREE_INVALID" : kind === "traversal" ? "PATH_INVALID" : "LIMIT_EXCEEDED" });
  expect(f.stages()).toEqual([]); expect(fs.existsSync(f.formal)).toBe(false); check(); f.preserved();
});
it.each([
  ["unknown-license", { "LICENSE": "Proprietary License\nSynthetic terms; redistribution is forbidden.\n" }],
  ["license-name-only", { "LICENSE": "MIT\n" }],
] as const)("end_to_end_isolated %s cannot be approved by a matching name or confirmation", async (_name, extra) => {
  const f = await fixture("anthropic", { extra }); const check = dangerousSpies();
  expect(value(await f.api.detail("anthropic", f.id))).toMatchObject({ review: "unreviewed", files: [], licenses: [], preview: { complete: false } });
  expect(await f.api.prepare("anthropic", f.id)).toMatchObject({ ok: false, code: "LICENSE_BLOCKED" }); expect(f.stages()).toEqual([]); expect(fs.existsSync(f.formal)).toBe(false); check(); f.preserved();
});
it("end_to_end_isolated staging mkdir failure rolls back its own partial preparation", async () => {
  const f = await fixture(); const check = dangerousSpies(); const mkdir = fs.mkdirSync;
  vi.spyOn(fs, "mkdirSync").mockImplementation(((directory: any, options: any) => { if (String(directory).endsWith(path.sep + "payload")) throw Error("INJECTED_STAGE_FAILURE:" + f.root); return mkdir(directory, options); }) as typeof fs.mkdirSync);
  const result = await f.api.prepare("anthropic", f.id); expect(result).toMatchObject({ ok: false, code: "STORAGE_FAILED" }); expect(JSON.stringify(result)).not.toContain(f.root); expect(f.stages()).toEqual([]); expect(fs.existsSync(f.formal)).toBe(false); check(); f.preserved();
});
it("end_to_end_isolated changed staged digest prevents commit and preserves unexpected bytes instead of broad rollback", async () => {
  const f = await fixture(); const check = dangerousSpies(); const ready = value(await f.api.prepare("anthropic", f.id));
  const staged = path.join(f.storage.cacheRoot, "external-skills", f.stages()[0], "payload", f.id, "SKILL.md"); fs.writeFileSync(staged, "unexpected changed digest");
  expect(await f.api.commit(ready.token)).toMatchObject({ ok: false, code: "ROLLBACK_FAILED" }); expect(fs.readFileSync(staged, "utf8")).toBe("unexpected changed digest"); expect(fs.existsSync(f.formal)).toBe(false); expect(fs.existsSync(f.stateFile)).toBe(false); expect(await f.api.commit(ready.token)).toMatchObject({ code: "TOKEN_INVALID" });
  const resource = m.resources.get("external-skills")!; await expect(resource.dispose()).rejects.toMatchObject({ code: "ROLLBACK_FAILED" }); m.resources.delete("external-skills");
  check(); f.preserved(); // Fixture creator removes only its temporary test root after the asserted terminal failure.
});
