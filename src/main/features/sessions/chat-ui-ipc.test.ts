import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
const state = vi.hoisted(() => {
    const profiles = [
        { id: "reasoning-primary", provider: "ChatGPT（OpenAI）", model: "profile-reasoning-model", baseUrl: "https://api.openai.com/v1", apiKey: "primary-test-key", explicitTransport: "openai" as const, reasoning: { mode: "on" as const, effort: "high" as const } },
        { id: "reasoning-custom", provider: "自定义", model: "custom-reasoner", baseUrl: "https://reasoning.invalid/v1", apiKey: "custom-test-key", explicitTransport: "openai" as const, reasoningLevels: { efforts: ["low" as const, "high" as const], allowOff: true } },
    ];
    return { handlers: new Map<string, any>(), sessions: new Map<string, any>(), saveVariant: vi.fn(), saveProfile: vi.fn(), saveSettings: vi.fn(), sender: { id: 317, mainFrame: {}, isDestroyed: () => false, on: vi.fn(), once: vi.fn(), removeListener: vi.fn() }, settings: { defaultModelProfileId: undefined as string | undefined, provider: "MiniMax（稀宇科技）", model: "global-mirror-model", baseUrl: "https://api.minimaxi.com/anthropic", apiKey: "mirror-test-key", perProvider: {}, thinkingOverride: -1, modelProfiles: profiles } };
});
vi.mock("electron", () => ({ BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: () => [] }, screen: { getCursorScreenPoint: () => ({ x: 1, y: 1 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 900 } }) }, ipcMain: { handle: (channel: string, handler: any) => state.handlers.set(channel, handler), on: vi.fn() } }));
vi.mock("../../model/config/model-settings", () => ({
    loadModelSettings: () => state.settings, listSavedModelProfiles: (settings: any) => settings.modelProfiles,
    getDefaultModelProfile: (settings: any) => settings.modelProfiles.find((profile: any) => profile.id === settings.defaultModelProfileId) ?? (settings.defaultModelProfileId?.startsWith("variant-") ? undefined : settings.modelProfiles[0]),
    resolveModelSettingsProfile: (settings: any, id: string) => ({ ...settings, ...settings.modelProfiles.find((profile: any) => profile.id === id) }),
    saveVariantReasoning: state.saveVariant, saveModelProfile: state.saveProfile, saveModelSettings: state.saveSettings,
}));
vi.mock("./chats-store", () => ({ getSession: (id: string) => state.sessions.get(id) }));
vi.mock("../../platform/windows/window-state", () => ({ reactChatWindow: { webContents: state.sender, isDestroyed: () => false }, reactChatSession: {} }));
beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); state.handlers.clear(); state.sessions.clear(); state.settings.model = "global-mirror-model"; state.settings.defaultModelProfileId = undefined; });
async function register(onActiveTargetChanged?: (event: any, sessionId: string | null) => void) { const { registerChatUiIpc } = await import("./chat-ui-ipc"); registerChatUiIpc({ windowManager: null, live2dWindowLifecycle: { getDiagnostics: () => ({}) }, onActiveTargetChanged }); }
describe("reasoning profile selection", () => {
    it("reads the bound model's provider, transport, preference and override", async () => {
        state.sessions.set("bound-session", { id: "bound-session", modelProfileId: "reasoning-primary" });
        await register();
        expect(state.handlers.get(IPC.CHAT_GET_REASONING_STATE)({}, { sessionId: "bound-session" })).toMatchObject({ providerKey: "ChatGPT（OpenAI）", providerId: "chatgpt", model: "profile-reasoning-model", preference: { mode: "on", effort: "high" }, thinkingOverride: 0, transport: "openai", modelProfileId: "reasoning-primary" });
    });
    it("已移除的会话型号不显示默认型号的思考偏好", async () => {
        state.sessions.set("removed", { modelProfileId: "variant-removed" });
        await register();
        expect(() => state.handlers.get(IPC.CHAT_GET_REASONING_STATE)({}, { sessionId: "removed" })).toThrow("MODEL_PROFILE_NOT_FOUND");
    });
    it("returns custom API effort declarations in their original order", async () => {
        state.sessions.set("custom-session", { id: "custom-session", modelProfileId: "reasoning-custom" });
        await register();
        expect(state.handlers.get(IPC.CHAT_GET_REASONING_STATE)({}, { sessionId: "custom-session" })).toMatchObject({ model: "custom-reasoner", reasoningLevels: { efforts: ["low", "high"], allowOff: true } });
    });
    it("uses the default profile when the welcome screen mirror is empty", async () => {
        state.settings.model = "";
        await register();
        expect(state.handlers.get(IPC.CHAT_GET_REASONING_STATE)({}, {})).toMatchObject({ providerKey: "ChatGPT（OpenAI）", model: "profile-reasoning-model", modelProfileId: "reasoning-primary" });
    });
    it("honors the welcome screen's pending profile", async () => {
        await register();
        expect(state.handlers.get(IPC.CHAT_GET_REASONING_STATE)({}, { modelProfileId: "reasoning-primary" })).toMatchObject({ modelProfileId: "reasoning-primary", preference: { mode: "on", effort: "high" } });
    });
    it.each([false, true])("writes to the selected profile with bound session=%s", async (bound) => {
        if (bound)
            state.sessions.set("bound-session", { id: "bound-session", modelProfileId: "reasoning-primary" });
        await register();
        state.handlers.get(IPC.CHAT_SET_REASONING)({}, { ...(bound ? { sessionId: "bound-session" } : { modelProfileId: "reasoning-primary" }), providerKey: "ChatGPT（OpenAI）", preference: { mode: "on", effort: "max" } });
        expect(state.saveProfile).toHaveBeenCalledWith(expect.objectContaining({ id: "reasoning-primary", provider: "ChatGPT（OpenAI）", reasoning: { mode: "on", effort: "max" } }));
        expect(state.saveSettings).not.toHaveBeenCalled();
    });
    it("同一供应商的附加型号只保存自身偏好，迟到的写入不能覆盖另一型号", async () => {
        const base = state.settings.modelProfiles[0];
        const variant = { ...base, id: "variant-pro", model: "pro", connectionId: base.id };
        state.settings.modelProfiles.push(variant);
        try {
            await register();
            const write = state.handlers.get(IPC.CHAT_SET_REASONING);
            const preference = { mode: "on", effort: "high" };
            const request = { sessionId: "s", modelProfileId: variant.id, providerKey: base.provider, preference };
            state.sessions.set("s", { modelProfileId: variant.id });
            write({}, request);
            state.sessions.set("s", { modelProfileId: base.id });
            write({}, request);
            write({}, { ...request, sessionId: undefined, modelProfileId: "removed" });
            expect(state.saveVariant.mock.calls).toEqual([[variant.id, preference]]);
            expect(state.saveProfile).not.toHaveBeenCalled();
            expect(state.saveSettings).not.toHaveBeenCalled();
        } finally { state.settings.modelProfiles.pop(); }
    });
    it("rejects a provider mismatch without saving either profile or global settings", async () => {
        await register();
        state.handlers.get(IPC.CHAT_SET_REASONING)({}, { modelProfileId: "reasoning-primary", providerKey: "MiniMax（稀宇科技）", preference: { mode: "on", effort: "max" } });
        expect(state.saveProfile).not.toHaveBeenCalled();
        expect(state.saveSettings).not.toHaveBeenCalled();
    });
});
it("synchronously updates private browser ownership only for the trusted renderer", async () => {
    const { activeChatTargetRegistry: targets } = await import("../../platform/interaction/active-chat-target");
    const changes: Array<string | null> = [];
    await register(() => { changes.push(targets.getActive()?.sessionId ?? null); });
    const invoke = state.handlers.get(IPC.CHATS_SET_ACTIVE_SESSION);
    expect(invoke({ sender: {} }, { sessionId: "untrusted-session", mode: "chat", rendererTargetId: "renderer-317" })).toEqual(false);
    expect(changes).toEqual([]);
    expect(invoke({ sender: state.sender, senderFrame: state.sender.mainFrame }, { sessionId: "selected-session", mode: "code", rendererTargetId: "renderer-317" })).toEqual(true);
    expect(changes).toEqual(["selected-session"]);
    expect(invoke({ sender: state.sender, senderFrame: state.sender.mainFrame }, null)).toEqual(true);
    expect(changes).toEqual(["selected-session", null]);
    targets.dispose();
});

it("starts entry work only on an actual target transition from the current top-level frame", async () => {
    const changed = vi.fn();
    await register(changed);
    const invoke = state.handlers.get(IPC.CHATS_SET_ACTIVE_SESSION);
    const event = { sender: state.sender, senderFrame: state.sender.mainFrame };
    const selected = { sessionId: "s-a", mode: "work", rendererTargetId: "renderer-317" };
    expect(invoke({ ...event, senderFrame: {} }, selected)).toBe(false);
    expect(invoke(event, { ...selected, mode: "forged" })).toBe(false);
    expect(invoke(event, selected)).toBe(true);
    expect(invoke(event, { ...selected })).toBe(true);
    expect(invoke(event, { ...selected, sessionId: "s-b" })).toBe(true);
    expect(invoke(event, null)).toBe(true);
    expect(invoke(event, null)).toBe(true);
    expect(changed.mock.calls).toEqual([[event, "s-a"], [event, "s-b"], [event, null]]);
});

it("a private side session from the host cannot become primary target or drive public reasoning settings", async () => {
    const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
    const { activeChatTargetRegistry: targets } = await import("../../platform/interaction/active-chat-target");
    const changed = vi.fn();
    await register(changed);
    const event = { sender: state.sender, senderFrame: state.sender.mainFrame };
    const primary = { sessionId: "primary", mode: "work", rendererTargetId: "renderer-317" };
    expect(state.handlers.get(IPC.CHATS_SET_ACTIVE_SESSION)(event, primary)).toBe(true);
    const scope = {}, document = new AbortController();
    state.sessions.set("private-side-fixture", { id: "private-side-fixture", mode: "chat", temporary: true, modelProfileId: "reasoning-custom" });
    const owner = createSideChatOwner({
        getDocumentSignal: (_caller, key) => key === "test-page-key" ? document.signal : undefined,
        targets, getChatWindow: () => ({ webContents: state.sender as never, isDestroyed: () => false }),
        readParent: () => ({ id: "primary", mode: "work", modelProfileId: "reasoning-custom", scope, selectionRevision: 0 }),
        acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
        createTemporary: () => state.sessions.get("private-side-fixture"),
        onRevoked() {}, onParentAuthorityChanged: () => () => {},
    });
    try {
        const lease = owner.open(event as never, "primary", "test-page-key");
        expect(state.handlers.get(IPC.CHATS_SET_ACTIVE_SESSION)(event, {
            sessionId: lease.sessionId, mode: "chat", rendererTargetId: "renderer-317",
        })).toBe(false);
        expect(targets.getActive()).toMatchObject(primary);
        expect(changed).toHaveBeenCalledTimes(1);
        expect(state.handlers.get(IPC.CHATS_OPEN_IN_REACT_WINDOW)(event, lease.sessionId)).toBe(false);
        expect(state.handlers.get(IPC.CHAT_GET_REASONING_STATE)(event, { sessionId: lease.sessionId }))
            .toEqual(state.handlers.get(IPC.CHAT_GET_REASONING_STATE)(event, {}));
        state.handlers.get(IPC.CHAT_SET_REASONING)(event, { sessionId: lease.sessionId, providerKey: "自定义", preference: { mode: "on", effort: "high" } });
        expect(state.saveProfile).not.toHaveBeenCalled();
        expect(state.saveSettings).not.toHaveBeenCalled();
        expect(lease.current()).toBe(true);
    } finally { owner.dispose(); targets.dispose(); }
});

it.each([false, true])("does not read or mutate the global mirror when the fixed default was removed (session=%s)", async bound => {
    state.settings.defaultModelProfileId = "variant-removed";
    if (bound) state.sessions.set("follows-default", { id: "follows-default" });
    const target = bound ? { sessionId: "follows-default" } : {};
    await register();
    const read = state.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    const write = state.handlers.get(IPC.CHAT_SET_REASONING);
    expect.soft(() => read({}, target)).toThrow("MODEL_PROFILE_NOT_FOUND");
    write({}, { ...target, providerKey: state.settings.provider, preference: { mode: "on", effort: "high" } });
    expect(state.saveProfile).not.toHaveBeenCalled();
    expect(state.saveVariant).not.toHaveBeenCalled();
    expect(state.saveSettings).not.toHaveBeenCalled();

    const pending = state.settings.modelProfiles[0];
    expect(read({}, { ...target, modelProfileId: pending.id })).toMatchObject({ model: pending.model, modelProfileId: pending.id });
    write({}, { ...target, modelProfileId: pending.id, providerKey: pending.provider, preference: { mode: "on", effort: "high" } });
    expect(state.saveProfile).toHaveBeenCalledTimes(1);
    expect(state.saveSettings).not.toHaveBeenCalled();
});

it("keeps legacy default fallback and mirror behavior when no fixed default exists", async () => {
    const profiles = state.settings.modelProfiles;
    state.settings.defaultModelProfileId = "old-connection-id";
    await register();
    const read = state.handlers.get(IPC.CHAT_GET_REASONING_STATE);
    const write = state.handlers.get(IPC.CHAT_SET_REASONING);
    expect(read({}, {})).toMatchObject({ modelProfileId: profiles[0].id });
    state.settings.modelProfiles = [];
    try {
        expect(read({}, {})).toMatchObject({ model: state.settings.model, modelProfileId: null });
        write({}, { providerKey: state.settings.provider, preference: { mode: "on", effort: "high" } });
        expect(state.saveSettings).toHaveBeenCalledExactlyOnceWith({ reasoning: { mode: "on", effort: "high" } });
    } finally { state.settings.modelProfiles = profiles; }
});
