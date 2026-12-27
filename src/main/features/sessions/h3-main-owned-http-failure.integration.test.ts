import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import type { ModelSettings } from "../../model/config/model-settings";
import { IPC } from "../../../shared/ipc-channels";
import type { RunStatusItem } from "../../../shared/run-status";

const edge = vi.hoisted(() => ({
  profile: "", home: "", contents: undefined as any, window: undefined as any,
  handlers: new Map<string, (event: any, payload?: any) => any>(), dialog: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: (key: string) => {
    if (key === "userData") return edge.profile;
    if (key === "home") return edge.home;
    if (["desktop", "documents", "downloads"].includes(key)) return path.join(edge.home, key);
    throw Error("synthetic profile paths only");
  }},
  BrowserWindow: { getAllWindows: () => [], fromWebContents: (sender: unknown) => sender === edge.contents ? edge.window : null },
  dialog: { showOpenDialog: edge.dialog }, shell: { openPath: vi.fn() },
  ipcMain: { handle: (key: string, fn: (event: any, payload?: any) => any) => edge.handlers.set(key, fn),
    on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
}));

it("H3 actual Main-owned worldbook Chat: one verified HTTP 401, finite model notice and canonical run reference", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-h3-http-main-")), home = path.join(base, "home");
  const profileRoot = path.join(base, "profile"), production = path.join(base, "unopened-production");
  for (const directory of [home, profileRoot, production]) fs.mkdirSync(directory);
  for (const name of ["desktop", "documents", "downloads"]) fs.mkdirSync(path.join(home, name));
  edge.home = home;
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home);
  const query = "AR-26710 Firefly synthetic H3 failure", sentinel = "H3_PRIVATE_AUTH_PROVIDER_BODY";
  const wires: Array<{ status: number; worldbook: boolean }> = [], errors: string[] = [];
  const real = globalThis.fetch;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      try {
        const url = String(req.url), raw = Buffer.concat(chunks);
        if (url === "/api/ps" || url === "/api/show") { res.writeHead(404); res.end(); return; }
        if (url !== "/v1/chat/completions" || req.method !== "POST") throw Error("unexpected local request");
        const body = JSON.parse(raw.toString("utf8"));
        const worldbook = body.messages.some((m: any) => typeof m.content === "string" &&
          m.content.startsWith('<untrusted_memory source="worldbook">'));
        if (!body.messages.some((m: any) => m.role === "user" && m.content === query)) throw Error("unexpected current user");
        wires.push({ status: 401, worldbook });
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: sentinel, type: "invalid_request_error", code: "invalid_api_key" } }));
      } catch (error) { errors.push(error instanceof Error ? error.name : "unknown"); res.writeHead(400); res.end(); }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address(); if (!address || typeof address === "string") throw Error("local endpoint");
  const baseUrl = "http://127.0.0.1:" + address.port + "/v1", origin = new URL(baseUrl).origin;
  const config = { provider: "Offline H3 OpenAI compatible", model: "offline-fixture", baseUrl, apiKey: "synthetic-only", explicitTransport: "openai" as const };
  const settings = { ...config, contextWindowTokens: 128000,
    modelProfiles: [{ id: "offline-h3", ...config, contextWindowTokens: 128000 }],
    defaultModelProfileId: "offline-h3", chatRequestTimeoutSec: 15 } as ModelSettings;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== origin) throw Error("external network forbidden");
    return real(request, { redirect: "error" });
  });
  let close: (() => Promise<void>) | undefined;
  try {
    const { initializeStorageContext } = await import("../../base/storage/storage-context");
    const { resolveRuntimeProfile } = await import("../../base/identity/runtime-profile");
    edge.profile = initializeStorageContext(resolveRuntimeProfile({
      argv: ["--firefly-profile=test", "--firefly-isolation-root=" + profileRoot], env: {}, isPackaged: false, productionAppData: production,
    })).dataRoot;
    fs.mkdirSync(edge.profile, { recursive: true });
    for (const name of ["session", "logs"]) fs.mkdirSync(path.join(edge.profile, name), { recursive: true });
    const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
    const transcript = getConversationTranscriptStore(edge.profile);
    const transcriptOwner = transcript.startSqliteOwner({ assertPrimary: () => true, legacyDataRoot: edge.profile });
    const { openMemoryRepository } = await import("../../memory/database/repository");
    const repo = openMemoryRepository({ databasePath: path.join(base, "memory.sqlite"), key: randomBytes(32), clock: Date.now });
    const events: any[] = [];
    const contents = Object.assign(new EventEmitter(), { id: 37, mainFrame: {}, isDestroyed: () => false,
      send: vi.fn((channel: string, payload: unknown) => { if (channel === IPC.AGUI_EVENT) events.push(payload); }) });
    edge.contents = contents; edge.window = { webContents: contents, isDestroyed: () => false };
    const event = { sender: contents, senderFrame: contents.mainFrame };
    const store = await import("./chats-store"), { registerChatsIpc } = await import("./chats-ipc");
    const { createWorkspaceBindingOwner } = await import("./workspace-binding-owner");
    const { activeChatTargetRegistry: targets } = await import("../../platform/interaction/active-chat-target");
    const { createMainDefaultMemory } = await import("../../agent/memory-runtime/main-default-memory");
    const { getAgentRunStore } = await import("../../agent/loop/run-store");
    const runStore = getAgentRunStore(edge.profile);
    const memory = createMainDefaultMemory({
      getChatWindow: () => edge.window, targets, getSession: store.getSession,
      getSessionKind: store.getSessionKind, getSessionForWorkspaceAccess: store.getSessionForWorkspaceAccess,
      captureWorkspaceBindingForRun: store.captureWorkspaceBindingForRun, getSessionModelSelectionRevision: store.getSessionModelSelectionRevision,
      listSessionIds: () => store.listSessions().map(row => row.id), lookupSessionTitles: store.lookupSessionTitles,
      store: transcript, runReader: { get: id => runStore.evidence(id), session: id => runStore.session(id) }, settings: () => settings,
      openBackend: async () => ({ transport: { sourceCommand: async c => repo.sourceCommand(c), contextCommand: async c => repo.contextCommand(c),
        policyCommand: async c => repo.policyCommand(c), recallCommand: async c => repo.recallCommand(c), historyCommand: async c => repo.historyCommand(c) },
        endpointFactory: async () => { throw Error("requires real SQLite owner"); }, close: async () => {} }),
    });
    const owner = createWorkspaceBindingOwner();
    registerChatsIpc(undefined, { memory, workspaceBindingOwner: owner, getChatContents: () => contents as unknown as WebContents, isPrimaryModelBusy: () => false });
    const { setReactChatWindow } = await import("../../platform/windows/window-state"); setReactChatWindow(edge.window);
    const { registerChatUiIpc } = await import("./chat-ui-ipc");
    registerChatUiIpc({ windowManager: null, live2dWindowLifecycle: { getDiagnostics: () => ({}) }, onActiveTargetChanged: () => memory.refresh() });
    const { toolRegistry } = await import("../../tooling/registry/tool-registry");
    await import("../../agent/tools/fs-tools");
    const { createAgentRuntime } = await import("../../agent/runtime/agent-runtime"), hostSettings = await import("../../platform/settings/settings-facade");
    const runtime = createAgentRuntime({ chatsStore: store, toolRegistry, loadGeneralSettings: hostSettings.loadGeneralSettings, loadModelSettings: () => settings,
      loadUserProfile: () => ({}), skillRegistry: { getEnabled: () => [], getEnabledForMode: () => [], getBody: () => null },
      socialAtomStore: { listActive: () => [] }, socialContextScheduler: { schedule: vi.fn() }, getEmbeddingProvider: () => undefined,
      getStickerEmbeddingIndex: () => undefined, publishPluginHostEvent: async () => {}, buildPluginPromptContext: async () => "", defaultMemory: memory,
    } as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
    const agui = await import("../chat/agui-bridge");
    const { onTurnSucceeded: _unrelatedPostTurn, ...foreground } = memory;
    agui.registerAgUiIpc(runtime.buildOptions, () => {}, () => edge.window, undefined, undefined, undefined, foreground);
    close = async () => { expect(agui.hasActiveConversationRun()).toBe(false); await memory.close(); owner.dispose(); setReactChatWindow(null); transcriptOwner.close(); repo.close(); };
    const invoke = (channel: string, value?: unknown) => edge.handlers.get(channel)!(event, value);
    const id = invoke(IPC.CHATS_CREATE, { mode: "chat" }).id as string;
    expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION, { sessionId: id, mode: "chat", rendererTargetId: "h3-main" })).toBe(true);
    const user = randomUUID(), assistant = randomUUID(), at = Date.now();
    expect(await invoke(IPC.CHATS_APPEND, { id, message: { id: user, role: "user", content: query, at } })).toMatchObject({ id });
    expect(await invoke(IPC.CHATS_APPEND, { id, message: { id: assistant, role: "model", content: "", answersUserMessageId: user, at: at + 1 } })).toMatchObject({ id });
    const ack = await invoke(IPC.AGUI_RUN, { sessionId: id, messages: [{ role: "user", content: query }], userTurnId: user, assistantTurnId: assistant });
    expect(ack).toMatchObject({ success: true, mainOwnsTerminal: true, runId: expect.any(String) });
    await expect.poll(() => agui.hasActiveConversationRun(), { timeout: 20000 }).toBe(false);
    expect(wires).toEqual([{ status: 401, worldbook: true }]); expect(errors).toEqual([]);
    const terminal = events.filter(e => e.runId === ack.runId && e.type === "RUN_ERROR");
    expect(terminal).toHaveLength(1);
    expect(JSON.stringify(terminal)).not.toContain(sentinel);
    expect.soft(terminal[0]).toMatchObject({ type: "RUN_ERROR", code: "E_MODEL_HTTP_ERROR", errorSource: "model" });
    const session = store.getSession(id)!;
    const message = session.messages.find(m => m.id === assistant)!;
    expect(message.runSnapshot).toMatchObject({ status: "terminal", terminalStatus: "runtime_error", runId: ack.runId });
    expect(message.contextUsage?.evidenceDelivery).toMatchObject({ wireRequests: 1, sources: [{ source: "worldbook", status: "complete" }] });
    expect(JSON.stringify(message)).not.toContain(sentinel);
    expect.soft(message.processMessages?.map(entry => entry.content)).toContain("E_MODEL_HTTP_ERROR");
    const statuses = await invoke(IPC.AGUI_RUN_STATUS, { sessionId: id, candidates: [{ assistantTurnId: assistant, runId: ack.runId }] }) as RunStatusItem[];
    expect(statuses).toMatchObject([{ phase: "finished", sessionId: id, assistantTurnId: assistant, runId: ack.runId }]);
    const { toUiMessages } = await import("../../../renderer/react/features/chat/pages/chat-page-normalizers");
    const { t } = await import("../../../renderer/react/i18n");
    const view = toUiMessages(session, statuses).find(item => item.id === assistant)!;
    expect.soft(view.processMessages?.map(entry => entry.content)).toContain(
      t("chatPage.errorModelRequestFailedWith", { message: "E_MODEL_HTTP_ERROR" }) + "\n" + t("chatPage.errorRunSupport", { runId: ack.runId }),
    );
    expect(JSON.stringify(view)).not.toContain(sentinel);
  } finally {
    await close?.(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    vi.unstubAllGlobals(); vi.unstubAllEnvs();
    fs.rmSync(base, { recursive: true, force: true });
  }
}, 40000);
