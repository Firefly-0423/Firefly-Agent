import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
const boundary = vi.hoisted(() => ({ root: "", base: "", denyLookup: false, handlers: new Map<string, any>(), open: vi.fn(), save: vi.fn(), confirm: vi.fn() }));
vi.mock("electron", () => ({
    app: { getPath: () => { if (boundary.denyLookup)
            throw new Error("DIRECT_USERDATA_FORBIDDEN"); return boundary.root; } },
    ipcMain: { handle: (channel: string, handler: any) => boundary.handlers.set(channel, handler) },
    shell: { openPath: boundary.open }, BrowserWindow: { getAllWindows: () => [], fromWebContents: () => ({}) },
    dialog: { showSaveDialog: boundary.save, showMessageBox: boundary.confirm, showOpenDialog: vi.fn() },
}));
beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    boundary.handlers.clear();
    boundary.denyLookup = false;
    boundary.open.mockResolvedValue("");
    boundary.base = fs.mkdtempSync(join(tmpdir(), "chat-ipc-contract-"));
    const isolated = join(boundary.base, "isolated"), production = join(boundary.base, "production-fixture");
    fs.mkdirSync(isolated);
    fs.mkdirSync(production);
    const { resolveRuntimeProfile } = await import("../../base/identity/runtime-profile");
    const { initializeStorageContext } = await import("../../base/storage/storage-context");
    boundary.root = initializeStorageContext(resolveRuntimeProfile({ argv: ["--firefly-profile=test", "--firefly-isolation-root=" + isolated], env: {}, isPackaged: false, productionAppData: production })).dataRoot;
});
afterEach(() => fs.rmSync(boundary.base, { recursive: true, force: true }));
const event = () => ({ sender: {} });
const invoke = (channel: string, payload?: unknown, sender = event()): any => boundary.handlers.get(channel)(sender, payload);
async function register(options: any = {}) { const { registerChatsIpc } = await import("./chats-ipc"); registerChatsIpc(undefined, options); return import("./chats-store"); }
const pending = (id: string, rawContent = "Original queued instruction") => ({ id, rawContent, visibleContent: rawContent });
describe("session IPC persistence", () => {
    it.each(["complete", "http-error", "truncated"])("routes a bound compaction once and preserves history on failure (%s)", async outcomeKind => {
        const models = await import("../../model/config/model-settings");
        const make = (id: string) => ({id, model: id, provider: "fixture", baseUrl: "https://" + id + ".invalid/v1", apiKey: id + "-synthetic"});
        vi.spyOn(models, "loadModelSettings").mockReturnValue(models.normalizeModelSettings({
            modelProfiles: [{...make("primary"), summarizerProfileId: "small"}, make("small")], defaultModelProfileId: "primary",
        }));
        const {getSession} = await register();
        const session = invoke(IPC.CHATS_CREATE, {mode: "chat"});
        for (let i = 0; i < 10; i++) await invoke(IPC.CHATS_UPSERT, {
            id: session.id, message: {id:"fixture-" + i, role:i%2===0?"user":"model", content:"turn "+i, at:i+1},
        });
        const before = getSession(session.id)!.messages;
        const fetchFixture = vi.fn(async (input: string | Request, init?: RequestInit) => {
            const sent = new Request(input, init);
            expect(new URL(sent.url).hostname).toBe("small.invalid");
            expect(sent.headers.get("authorization")).toBe("Bearer small-synthetic");
            return outcomeKind === "http-error" ? Response.json({error:"synthetic-private"}, {status:500})
                : Response.json({choices:[{message:{content:"compact fixture"},finish_reason:outcomeKind === "truncated" ? "length" : "stop"}]});
        });
        vi.stubGlobal("fetch", fetchFixture);
        try {
            const outcome = await invoke(IPC.CHATS_COMPACT, {sessionId:session.id});
            expect(fetchFixture).toHaveBeenCalledTimes(1);
            if (outcomeKind !== "complete") {
                expect(outcome).toEqual({ok:false,error:"SECONDARY_SUMMARY_UNAVAILABLE"});
                expect(getSession(session.id)?.messages).toEqual(before);
            } else {
                expect(outcome).toMatchObject({ok:true,before:10,after:7});
                expect(getSession(session.id)?.messages.slice(1)).toEqual(before.slice(-6));
            }
        } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
    });
    it("filters modes and omits retired code-mode IPC", async () => {
        await register();
        invoke(IPC.CHATS_CREATE, { mode: "chat" });
        invoke(IPC.CHATS_CREATE, { mode: "work" });
        const code = invoke(IPC.CHATS_CREATE, { mode: "code" });
        expect(invoke(IPC.CHATS_LIST, { mode: "code" })).toEqual([expect.objectContaining({ id: code.id, mode: "code" })]);
        expect(boundary.handlers.get("chats:set-code-mode")).toBeUndefined();
    });
    it("propagates malformed history errors and preserves the unreadable bytes", async () => {
        const directory = join(boundary.root, "firefly-chats");
        fs.mkdirSync(directory, { recursive: true });
        const file = join(directory, "index.json");
        fs.writeFileSync(file, "{invalid-index");
        await register();
        for (const mode of ["chat", "work"])
            await expect(Promise.resolve().then(() => invoke(IPC.CHATS_LIST, { mode }))).rejects.toThrow("CHAT_HISTORY_READ_FAILED");
        expect(fs.readFileSync(file, "utf8")).toEqual("{invalid-index");
    });
    it.each([false, true])("rejects a retired public temporary request before session creation, even with the old support flag: %s", async oldSupportFlag => {
        const memory = { appendUser: vi.fn(), mutate: vi.fn(), ownsSession: () => true, supportsTemporarySessions: oldSupportFlag };
        const store = await register({ memory });
        const before = invoke(IPC.CHATS_LIST);
        const files = () => fs.existsSync(boundary.root) ? fs.readdirSync(boundary.root, { recursive: true }).map(String).sort() : [];
        const originalFiles = files();
        const create = vi.spyOn(store, "createSession");
        const fetchFixture = vi.fn(async () => { throw new Error("unexpected model request"); });
        vi.stubGlobal("fetch", fetchFixture);
        try {
            for (const mode of ["chat", "work", "code"]) {
                for (const temporary of [true, "false", null, 0, {}, undefined]) {
                    expect(() => invoke(IPC.CHATS_CREATE, { mode, temporary })).toThrow("TEMPORARY_CHAT_RETIRED");
                }
            }
            expect(create).not.toHaveBeenCalled();
            expect(invoke(IPC.CHATS_LIST)).toEqual(before);
            expect(files()).toEqual(originalFiles);
            expect(memory.appendUser).not.toHaveBeenCalled();
            expect(memory.mutate).not.toHaveBeenCalled();
            expect(fetchFixture).not.toHaveBeenCalled();
        } finally { create.mockRestore(); vi.unstubAllGlobals(); }
    });
    it("creates normal Chat, Work and Code, without a temporary marker; old explicit false stays ordinary", async () => {
        await register();
        for (const mode of ["chat", "work", "code"]) {
            const session = invoke(IPC.CHATS_CREATE, { mode });
            expect(session).toMatchObject({ mode });
            expect(session.temporary).toBeUndefined();
            expect(invoke(IPC.CHATS_LIST, { mode }).map((item: any) => item.id)).toContain(session.id);
        }
        const legacyFalse = invoke(IPC.CHATS_CREATE, { mode: "chat", temporary: false });
        expect(legacyFalse.temporary).toBeUndefined();
        expect(await invoke(IPC.CHATS_GET, legacyFalse.id)).toMatchObject({ id: legacyFalse.id, mode: "chat" });
    });
    it("validates checkpoint payloads before upserting a model message", async () => {
        await register();
        const session = invoke(IPC.CHATS_CREATE, { mode: "work" });
        expect(await invoke(IPC.CHATS_UPSERT, null)).toBeNull();
        expect(await invoke(IPC.CHATS_UPSERT, { id: session.id })).toBeNull();
        expect(await invoke(IPC.CHATS_UPSERT, { id: session.id, message: { id: "checkpoint-message", role: "model", content: "In progress", at: 13 } })).toMatchObject({ messages: [{ id: "checkpoint-message", content: "In progress" }] });
    });
    it("exports the pre-dialog Work snapshot with native overwrite confirmation and honors cancellation", async () => {
        await register();
        const session = invoke(IPC.CHATS_CREATE, { mode: "work" });
        const saveMessage = (content: string) => invoke(IPC.CHATS_UPSERT, { id: session.id, message: { id: "work-answer", role: "model", content, at: 11, runSnapshot: { status: "terminal", terminalStatus: "success", updatedAt: 11 } } });
        await saveMessage("Snapshot before selection");
        let select!: (answer: any) => void;
        boundary.save.mockImplementation(() => new Promise(resolve => { select = resolve; }));
        const saving = invoke(IPC.CHATS_EXPORT_WORK_MARKDOWN, session.id);
        await saveMessage("Changed while selecting");
        const file = join(boundary.root, "exported-work.md");
        select({ canceled: false, filePath: file });
        expect(await saving).toEqual({ ok: true });
        const bytes = fs.readFileSync(file, "utf8");
        expect(bytes).toContain("Snapshot before selection");
        expect(bytes).not.toContain("Changed while selecting");
        expect(boundary.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ properties: ["showOverwriteConfirmation"] }));
        boundary.save.mockResolvedValue({ canceled: true });
        expect(await invoke(IPC.CHATS_EXPORT_WORK_MARKDOWN, session.id)).toEqual({ ok: false, canceled: true });
        expect(fs.readFileSync(file, "utf8")).toEqual(bytes);
    });
});
describe("queued attachment and title contracts", () => {
    it.each(["work", "code"])("binds %s partial document confirmation to a version and refuses a file changed during confirmation", async (mode) => {
        await register();
        const session = invoke(IPC.CHATS_CREATE, { mode });
        const filePath = join(boundary.root, "selected-lines.txt");
        fs.writeFileSync(filePath, Array.from({ length: 2001 }, (_, n) => `record-${n}`).join("\n"));
        boundary.confirm.mockResolvedValue({ response: 1 });
        const request = { sessionId: session.id, entry: { ...pending("required-read"), requireDocumentRead: true, attachments: [{ kind: "document", name: "selected-lines.txt", filePath }] } };
        const result = await invoke(IPC.CHATS_PENDING_ENQUEUE, request);
        expect(result.ok).toEqual(true);
        expect(result.queue[0].attachments[0].readScope).toMatchObject({ endLine: 2000, totalLines: 2001, partialAccepted: true });
        expect((await invoke(IPC.CHATS_PENDING_CLAIM, session.id)).userMessage.attachments[0].readScope.endLine).toEqual(2000);
        expect(boundary.confirm).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ detail: expect.stringContaining("2001") }));
        boundary.confirm.mockImplementation(async () => { fs.appendFileSync(filePath, "\nrevision"); return { response: 1 }; });
        expect(await invoke(IPC.CHATS_PENDING_ENQUEUE, { ...request, entry: { ...request.entry, id: "changed-read" } })).toEqual({ ok: false, error: "file-changed-before-enqueue" });
    });
    it("drops renderer-forged read scopes when Main has not confirmed them", async () => {
        await register();
        const session = invoke(IPC.CHATS_CREATE, { mode: "work" });
        const result = await invoke(IPC.CHATS_PENDING_ENQUEUE, { sessionId: session.id, entry: { ...pending("forged-read"), attachments: [{ kind: "document", name: "notes.md", filePath: "E:\\fixtures\\notes.md", readScope: { endLine: 1, partialAccepted: true } }] } });
        expect(result.ok).toEqual(true);
        expect(result.queue[0].attachments[0].readScope).toBeUndefined();
    });
    it("schedules first-message titles in every mode using only visible queued text", async () => {
        const schedule = vi.fn(() => true);
        await register({ titleService: { schedule } });
        for (const mode of ["chat", "work", "code"]) {
            const session = invoke(IPC.CHATS_CREATE, { mode });
            await invoke(IPC.CHATS_PENDING_ENQUEUE, { sessionId: session.id, entry: { ...pending(`initial-${mode}`, `Plan ${mode}[sticker:smile]`), visibleContent: `Plan ${mode}`, attachments: [{ kind: "document", name: "brief.md", filePath: "E:\\fixtures\\brief.md" }] } });
            await invoke(IPC.CHATS_PENDING_CLAIM, session.id);
        }
        expect(schedule.mock.calls.map(([input]) => input)).toEqual(["chat", "work", "code"].map(mode => expect.objectContaining({ userMessageId: `initial-${mode}`, text: `Plan ${mode}` })));
    });
    it("strips sticker markers from legacy direct appends before title scheduling", async () => {
        const schedule = vi.fn(() => true);
        await register({ titleService: { schedule } });
        const session = invoke(IPC.CHATS_CREATE, { mode: "chat" });
        await invoke(IPC.CHATS_APPEND, { id: session.id, message: { id: "direct-user", role: "user", content: "  Summarize the brief [sticker:smile]  ", at: 17, attachments: [{ kind: "document", name: "private.md", filePath: "E:\\fixtures\\private.md", status: "pending" }] } });
        expect(schedule.mock.calls.map(([input]) => input)).toEqual([{ sessionId: session.id, userMessageId: "direct-user", text: "Summarize the brief" }]);
    });
});
describe("canonical conversation recovery and deletion", () => {
    it("projects settlement without mutating cached messages or transcript entries", async () => {
        const cache = await register();
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const { createTranscriptSink } = await import("../../agent/loop/transcript-sink");
        const session = cache.createSession({ mode: "chat" });
        const store = getConversationTranscriptStore(boundary.root);
        cache.appendMessage(session.id, { id: "human", role: "user", content: "A real question", at: 1 });
        cache.appendMessage(session.id, { id: "answer", role: "model", content: "Cached answer", answersUserMessageId: "human", at: 2, ttsCacheKey: "stale-tts", runSnapshot: { runId: "cached-run", status: "terminal", terminalStatus: "success", updatedAt: 2 } });
        await store.append(session.id, { kind: "user", id: "human", turnId: "human", revision: 1, at: 1, payload: { text: "A real question" } });
        const binding = { runId: "canonical-run", assistantTurnId: "answer", userTurnId: "human", userRevision: 1 };
        const sink = createTranscriptSink({ store, conversationId: session.id, runId: binding.runId, assistantTurnId: binding.assistantTurnId });
        const assistantEntryId = await sink.appendSAssistant({ message: { role: "assistant", content: "Canonical answer" }, binding });
        const before = JSON.stringify((await store.read(session.id)).entries), cacheBefore = JSON.stringify(cache.getSession(session.id));
        boundary.denyLookup = true;
        expect((await invoke(IPC.CHATS_GET, session.id)).messages.find((item: any) => item.id === "answer")).toMatchObject({ content: "", sSettlement: { state: "pending", originalText: "Canonical answer" } });
        expect(JSON.stringify((await store.read(session.id)).entries)).toEqual(before);
        expect(JSON.stringify(cache.getSession(session.id))).toEqual(cacheBefore);
        await sink.settleSAssistant({ binding: { ...binding, assistantEntryId }, result: "success", safeReason: "fixture_completion" });
        const recovered = (await invoke(IPC.CHATS_GET, session.id)).messages.find((item: any) => item.id === "answer");
        expect(recovered).toMatchObject({ content: "Canonical answer", sSettlement: { state: "success" }, runSnapshot: { status: "terminal", terminalStatus: "success" } });
        expect(JSON.stringify(cache.getSession(session.id))).toEqual(cacheBefore);
        expect(cache.getSession(session.id)!.messages[1].runSnapshot!.runId).toEqual("cached-run");
        expect((await invoke(IPC.CHATS_GET, session.id)).messages[1]).toMatchObject({ content: "Canonical answer", sSettlement: { state: "success" }, runSnapshot: { runId: "canonical-run" } });
        await invoke(IPC.CHATS_UPSERT, { id: session.id, message: { ...recovered, content: "Cache-only update" } });
        expect(cache.getSession(session.id)!.messages[1].sSettlement).toBeUndefined();
        expect((await invoke(IPC.CHATS_GET, session.id)).messages[1].content).toEqual("Canonical answer");
    });
    it("deletes only the selected conversation's tool outputs and transcript", async () => {
        await register();
        const { FileToolOutputStore } = await import("../../agent/loop/tool-output/file-tool-output-store");
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const first = invoke(IPC.CHATS_CREATE, { mode: "work" }), second = invoke(IPC.CHATS_CREATE, { mode: "work" });
        const outputs = new FileToolOutputStore(boundary.root), transcripts = getConversationTranscriptStore(boundary.root);
        const put = (id: string, output: string) => outputs.put({ conversationId: id, runId: "tool-run", toolCallId: "read-call", toolName: "read_file", outcome: "success", output, truncatedForModel: false });
        const a = await put(first.id, "Deleted output"), b = await put(second.id, "Retained output");
        for (const [n, session] of [first, second].entries())
            await transcripts.append(session.id, { kind: "user", id: `entry-${n}`, turnId: `turn-${n}`, revision: 1, at: 1, payload: { text: `Question ${n}` } });
        expect(await invoke(IPC.CHATS_DELETE, first.id)).toEqual(true);
        expect(await outputs.read({ conversationId: first.id, resultRef: a.resultRef, offset: 0, length: 100 })).toBeNull();
        expect(await outputs.read({ conversationId: second.id, resultRef: b.resultRef, offset: 0, length: 100 })).toMatchObject({ content: "Retained output" });
        expect(fs.existsSync(join(boundary.root, first.id))).toEqual(false);
        expect((await transcripts.read(first.id)).entries).toEqual([]);
        expect((await transcripts.read(second.id)).entries).toEqual([expect.objectContaining({ id: "entry-1" })]);
    });
    it("opens only a directory already bound to a project conversation", async () => {
        await register();
        const session = invoke(IPC.CHATS_CREATE, { mode: "work" });
        const workspaceRoot = join(boundary.base, "project"), unrelated = join(boundary.base, "other");
        fs.mkdirSync(workspaceRoot);
        fs.mkdirSync(unrelated);
        await invoke(IPC.CHATS_SET_WORKSPACE, { sessionId: session.id, workspaceRoot });
        expect(await invoke(IPC.CHATS_OPEN_WORKSPACE, unrelated)).toEqual({ ok: false, error: "workspace is not bound to a conversation" });
        expect(boundary.open).not.toHaveBeenCalled();
        expect(await invoke(IPC.CHATS_OPEN_WORKSPACE, workspaceRoot)).toEqual({ ok: true });
        expect(boundary.open).toHaveBeenCalledExactlyOnceWith(fs.realpathSync(workspaceRoot));
    });
});
describe("authenticated Main user admission", () => {
    it.each([false, true])("leaves cached history unchanged when Main denies queued=%s", async (queued) => {
        const appendUser = vi.fn(async () => { throw new Error("MEMORY_DESKTOP_SESSION_DENIED"); });
        const cache = await register({ memory: { appendUser, mutate: vi.fn() } });
        const session = cache.createSession({ mode: "chat" });
        if (queued)
            cache.enqueuePendingMessage(session.id, pending("denied-user"));
        const outcome = queued ? invoke(IPC.CHATS_PENDING_CLAIM, session.id) : invoke(IPC.CHATS_APPEND, { id: session.id, message: { id: "denied-user", role: "user", content: "Human input", at: 1 } });
        await expect(outcome).rejects.toThrow("MEMORY_DESKTOP_SESSION_DENIED");
        expect(cache.getSession(session.id)?.messages).toEqual([]);
        expect(appendUser).toHaveBeenCalledTimes(1);
        if (queued)
            expect(cache.getPendingMessages(session.id)?.map(item => item.id)).toEqual(["denied-user"]);
    });
    it("admits the stable queued document scope before changing history", async () => {
        const sender = event();
        let cache: any;
        const seen: any[] = [];
        cache = await register({ memory: { appendUser: async (received: any, id: string, message: any, commit: any) => { expect(received).toBe(sender); expect(cache.getSession(id).messages).toEqual([]); seen.push(message); return commit(); }, mutate: vi.fn() } });
        const session = cache.createSession({ mode: "work" });
        const readScope = { name: "approved.txt", path: "/fixtures/approved.txt", sha256: "b".repeat(64), totalLines: 7, endLine: 3, partialAccepted: true };
        cache.enqueuePendingMessage(session.id, { ...pending("approved-user"), visibleContent: "Visible instruction", attachments: [{ kind: "document", name: readScope.name, filePath: readScope.path, readScope }] });
        expect(await invoke(IPC.CHATS_PENDING_CLAIM, session.id, sender)).toMatchObject({ ok: true, claimed: true, userMessage: { id: "approved-user", content: "Original queued instruction", attachments: [{ readScope }] } });
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ id: "approved-user", role: "user", content: "Original queued instruction", attachments: [{ readScope }] });
    });
    it("does not promote a replacement head while source authorization is pending", async () => {
        let release!: () => void, entered!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
        const commits: any[] = [];
        const cache = await register({ memory: { appendUser: async (_e: any, _id: string, _message: any, commit: any) => { entered(); await wait; const result = commit(); commits.push(result); return result; }, mutate: vi.fn() } });
        const session = cache.createSession({ mode: "chat" });
        cache.enqueuePendingMessage(session.id, pending("head"));
        cache.enqueuePendingMessage(session.id, pending("next"));
        const checked = expect(invoke(IPC.CHATS_PENDING_CLAIM, session.id)).rejects.toThrow("MEMORY_SOURCE_STALE");
        await started;
        cache.removePendingMessage(session.id, "head");
        release();
        await checked;
        expect(commits).toEqual([false]);
        expect(cache.getSession(session.id)?.messages).toEqual([]);
        expect(cache.getPendingMessages(session.id)?.map(item => item.id)).toEqual(["next"]);
    });
    it("retains authorized attachment references on text edits and rejects replacement references", async () => {
        const mutate = vi.fn(async (_e, _id, ids, commit) => { expect(ids).toEqual(["editable-user"]); return commit(); });
        const cache = await register({ memory: { usesCanonicalUserContent: true, ownsSession: () => true, appendUser: vi.fn(), mutate } });
        const session = cache.createSession({ mode: "work" });
        const attachment = { kind: "document" as const, name: "same.md", filePath: "/fixtures/same.md", status: "pending" as const, readScope: { name: "same.md", path: "/fixtures/same.md", sha256: "c".repeat(64), endLine: 3, totalLines: 7, partialAccepted: true } };
        const user = { id: "editable-user", role: "user" as const, content: "Before edit", at: 1, attachments: [attachment] };
        cache.appendMessage(session.id, user);
        await expect(invoke(IPC.CHATS_REPLACE_TAIL, { id: session.id, startIndex: 0, messages: [{ ...user, content: "After edit" }] })).resolves.toMatchObject({ messages: [{ content: "After edit", attachments: [{ readScope: attachment.readScope }] }] });
        expect(mutate).toHaveBeenCalledTimes(1);
        await expect(invoke(IPC.CHATS_REPLACE_TAIL, { id: session.id, startIndex: 0, messages: [{ ...user, content: "Another edit", attachments: [{ ...attachment, filePath: "/fixtures/replacement.md" }] }] })).rejects.toThrow("MEMORY_ATTACHMENT_DENIED");
        expect(mutate).toHaveBeenCalledTimes(1);
    });
    it("issues a direct-user receipt containing the queued human text without attachment bytes", async () => {
        const { EventEmitter } = await import("node:events");
        const { createMainDesktopSessionAuthority } = await import("../../memory/sources/main-desktop-session-authority");
        const { createActiveChatTargetRegistry } = await import("../../platform/interaction/active-chat-target");
        const { createDesktopUserSourceProvider } = await import("../../memory/sources/desktop-user-source-provider");
        const { requireMainSourceProvider } = await import("../../memory/core/main-source-provider");
        const cache = await import("./chats-store");
        cache.initialize();
        const sender = Object.assign(new EventEmitter(), { id: 381, mainFrame: {}, isDestroyed: () => false }), targets = createActiveChatTargetRegistry(), received = { sender, senderFrame: sender.mainFrame };
        const session = cache.createSession({ mode: "chat" });
        targets.setActive({ sender: sender as any, sessionId: session.id, mode: "chat", rendererTargetId: "receipt-renderer" });
        const authority = createMainDesktopSessionAuthority({ enabled: true, scopeKey: "fixture-scope", actorKey: "fixture-actor", getChatWindow: () => ({ webContents: sender, isDestroyed: () => false }) as any, targets, getSession: id => cache.getSession(id), isControlledSession: () => true })!;
        const source = createDesktopUserSourceProvider({ authority, providerId: "receipt-provider", scopeKey: "fixture-scope", clock: () => 2300, readUser: identity => { const user = cache.getSession(identity.sessionId)?.messages.find(item => item.id === identity.messageId); return user?.role === "user" ? { role: user.role, text: user.content } : null; } });
        await register({ memory: { ownsSession: () => true, mutate: async (_e: any, _id: string, _ids: string[], commit: any) => commit(), appendUser: async (e: any, id: string, message: any, commit: any) => { const grant = authority.bind(e, id); return source.mutate(() => { const ticket = source.prepareUserCommit(grant, id, message.id), result = commit(); if (result === false)
                    source.cancelUserCommit(ticket);
                else
                    source.finishUserCommit(ticket); return result; }); } } });
        try {
            cache.enqueuePendingMessage(session.id, { ...pending("receipt-user", "I prefer coastal routes"), attachments: [{ kind: "document", name: "unread.md", filePath: "/fixtures/unread.md" }] });
            await invoke(IPC.CHATS_PENDING_CLAIM, session.id, received);
            const identity = { providerId: "receipt-provider", sessionId: session.id, messageId: "receipt-user" };
            const provider = requireMainSourceProvider(source.token, "fixture-scope", identity);
            const receipt = await provider.withLease(identity, read => read());
            expect(receipt).toMatchObject({ text: "I prefer coastal routes", role: "user", trust: "direct-user-event", contentRevision: 1 });
            expect(JSON.stringify(receipt)).not.toContain("unread.md");
        }
        finally {
            authority.dispose();
        }
    });
});


it("does not expose Main run identity records in reads or mutation replies", async () => {
    const store = await register();
    const session = invoke(IPC.CHATS_CREATE, { mode: "chat" });
    expect(store.registerRun({ profileId: store.RUN_PRESENTATION_PROFILE_ID, sessionId: session.id, assistantTurnId: "assistant", runId: "run" })).toBe(true);
    const reply = await invoke(IPC.CHATS_GET, session.id);
    expect(reply).not.toHaveProperty("runPresentations");
    const changed = await invoke(IPC.CHATS_APPEND, { id: session.id, message: { id: "user", role: "user", content: "hello", at: 1 } });
    expect(changed).not.toHaveProperty("runPresentations");
    expect(store.getSession(session.id)?.runPresentations).toBeDefined();
});

it("tells the page which turns Main still runs or settles, and stops once the run is finished", async () => {
    const store = await register();
    const session = invoke(IPC.CHATS_CREATE, { mode: "chat", initialMessages: [{ id: "u", role: "user", content: "hi", at: 1 }, { id: "assistant", role: "model", content: "", at: 2 }] });
    const identity = { profileId: store.RUN_PRESENTATION_PROFILE_ID, sessionId: session.id, assistantTurnId: "assistant", runId: "run" };
    expect(store.registerRun(identity)).toBe(true);
    expect((await invoke(IPC.CHATS_GET, session.id)).activeRunTurnIds).toEqual(["assistant"]);
    expect(store.beginRunSettlement(identity)).toBe(true);
    expect((await invoke(IPC.CHATS_GET, session.id)).activeRunTurnIds).toEqual(["assistant"]);
    const final = { id: "assistant", role: "model" as const, content: "done", at: 2, runSnapshot: { runId: "run", status: "terminal" as const, terminalStatus: "success" as const, updatedAt: 3 } };
    expect(store.commitRunTerminal(identity, final)).toBe(true);
    expect(await invoke(IPC.CHATS_GET, session.id)).not.toHaveProperty("activeRunTurnIds");
});

async function restartTaskEditFixture() {
    vi.resetModules();
    const { resolveRuntimeProfile } = await import("../../base/identity/runtime-profile");
    const { initializeStorageContext } = await import("../../base/storage/storage-context");
    const profile = resolveRuntimeProfile({ argv: ["--firefly-profile=test", "--firefly-isolation-root=" + join(boundary.base, "isolated")],
        env: {}, isPackaged: false, productionAppData: join(boundary.base, "production-fixture") });
    boundary.root = initializeStorageContext(profile).dataRoot;
    return register();
}

describe("Work / Code editing from the durable transcript", () => {
    it("does not repair or reject legacy generic rewinds when opening Work history", async () => {
        const cache = await register();
        const session = cache.createSession({ mode: "work", initialMessages: [
            { id: "original", role: "user", content: "original text", at: 1 },
        ] });
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const transcript = getConversationTranscriptStore(boundary.root);
        await transcript.append(session.id, { id: "old-run:rewind:original", kind: "turn_rewind", at: 5, runId: "old-run", revision: 2,
            turnId: "original", payload: { anchorUserTurnId: "original", disposition: "replace_user", reason: "edit", replacementUser: { text: "legacy replacement" } } });
        expect((await invoke(IPC.CHATS_GET, session.id)).messages).toEqual(session.messages);
        expect(cache.getSession(session.id)?.messages).toEqual(session.messages);
    });
    it.each([["work", false], ["code", true]] as const)("reopens %s on the saved edit after a process exit, projected=%s", async (mode, projected) => {
        const store = await register();
        const start = { id: "original", role: "user" as const, content: "original text", at: 1 };
        const oldReply = { id: "old", role: "model" as const, content: "original reply", at: 2, answersUserMessageId: start.id,
            runSnapshot: { runId: "old-run", status: "terminal" as const, terminalStatus: "success" as const, updatedAt: 3 } };
        const nextUser = { id: "later", role: "user" as const, content: "queued text never discard", at: 8 };
        const placeholder = { ...oldReply, id: "new-model", runSnapshot: undefined, content: "", at: 5 };
        const session = store.createSession({ mode, initialMessages: [
            ...(projected ? [{ ...start, content: "new edit", at: 5 }, placeholder] : [start, oldReply]), nextUser,
        ] });
        const taskEdit = { id: "new-run:work-code-edit:v1:new-model", kind: "turn_rewind" as const, at: 5, runId: "new-run",
            revision: 2, turnId: start.id, payload: { anchorUserTurnId: start.id, disposition: "replace_user" as const,
            reason: "edit" as const, replacementUser: { text: "new edit" } } };
        const initial = [
            { id: "original-entry", kind: "user" as const, at: 1, turnId: start.id, revision: 1, payload: { text: start.content } },
            { id: "old-entry", kind: "assistant" as const, at: 2, turnId: oldReply.id, runId: "old-run", payload: { role: "assistant" as const, content: oldReply.content } },
            taskEdit,
        ];
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const transcript = getConversationTranscriptStore(boundary.root);
        const owner = transcript.startSqliteOwner({ legacyDataRoot: boundary.root, assertPrimary: () => true });
        for (const row of initial) await transcript.append(session.id, row);
        const events = (await transcript.read(session.id)).entries;
        owner.close();
        const reopened = await restartTaskEditFixture();
        const lib = await import("../../conversation/transcript/conversation-transcript-store");
        const ledger = lib.getConversationTranscriptStore(boundary.root);
        const reopenedOwner = ledger.startSqliteOwner({ legacyDataRoot: boundary.root, assertPrimary: () => true });
        try {
            const read = await invoke(IPC.CHATS_GET, session.id);
            expect(read.messages).toEqual([
                { ...start, content: "new edit", at: 5 },
                expect.objectContaining({ id: placeholder.id, answersUserMessageId: start.id,
                    runSnapshot: { runId: "new-run", status: "terminal", terminalStatus: "runtime_error", updatedAt: 5 } }),
                nextUser,
            ]);
            expect((await invoke(IPC.CHATS_GET, session.id)).messages).toStrictEqual(read.messages);
            expect(reopened.getSession(session.id)?.messages).toStrictEqual(read.messages);
            expect((await ledger.read(session.id)).entries).toStrictEqual(events);
        } finally { reopenedOwner.close(); }
    });

    it.each(["running", "settling"] as const)("does not report an old %s presentation as live after restart when a new Work task finished", async (phase) => {
        const store = await register();
        const session = store.createSession({ mode: "work", initialMessages: [{ id: "prior", role: "model", content: "", at: 1 }] });
        const prior = { profileId: store.RUN_PRESENTATION_PROFILE_ID, sessionId: session.id, assistantTurnId: "prior", runId: "prior-run" };
        expect(store.registerRun(prior)).toBe(true);
        if (phase === "settling") expect(store.beginRunSettlement(prior)).toBe(true);
        store.appendMessage(session.id, { id: "fresh-user", role: "user", content: "complete this", at: 2 });
        const fresh = { ...prior, assistantTurnId: "fresh-answer", runId: "fresh-run" };
        expect(store.registerRun(fresh)).toBe(true);
        expect(store.commitRunTerminal(fresh, { id: "fresh-answer", role: "model", content: "done", at: 3, answersUserMessageId: "fresh-user",
            runSnapshot: { status: "terminal", terminalStatus: "success", updatedAt: 4, runId: fresh.runId } })).toBe(true);
        const reopened = await restartTaskEditFixture();
        expect(reopened.getRunStatus(session.id, "prior")?.phase).toBe("interrupted");
        expect(await invoke(IPC.CHATS_GET, session.id)).not.toHaveProperty("activeRunTurnIds");
        expect(reopened.getRunStatus(session.id, "fresh-answer")?.phase).toBe("finished");
    });
});

it("routes compact, read, append-version and cancellation to the real owner's contract without touching canonical messages", async () => {
  const checkpoint = {id:"checkpoint-1",version:1,text:"First",createdAt:1,reason:"manual",beforeTokens:4000,afterTokens:200};
  const compactConversation = vi.fn(async () => ({ok:true,checkpoint}));
  const store = await register({memory:{ownsSession:() => true,compactConversation}});
  const session = invoke(IPC.CHATS_CREATE,{mode:"chat"});
  const before = store.getSession(session.id), sender = event();
  const actions = [undefined,{type:"read"},{type:"edit",checkpointId:"checkpoint-1",text:"Second"},{type:"cancel"}];
  for (const action of actions)
    expect(await invoke(IPC.CHATS_COMPACT,{sessionId:session.id,action},sender)).toEqual({ok:true,checkpoint});
  expect(compactConversation.mock.calls).toEqual(actions.map(action => [sender,session.id,action ?? {type:"compact"}]));
  expect(store.getSession(session.id)).toEqual(before);
  compactConversation.mockClear();
  for (const action of [null, {}, {type:"read",sessionId:"other"}, {type:"edit",checkpointId:"id",text:"中文".repeat(1001)}])
    expect(await invoke(IPC.CHATS_COMPACT,{sessionId:session.id,action})).toEqual({ok:false,error:"INVALID_COMPACTION_ACTION"});
  expect(compactConversation).not.toHaveBeenCalled();
});

it("rejects explicit edits or compaction on a legacy session and masks owner exceptions", async () => {
  const compactConversation = vi.fn(async () => {throw Error("hidden owner text");});
  const store = await register({memory:{ownsSession:(id:string)=>id==="owned",compactConversation}});
  const legacy = invoke(IPC.CHATS_CREATE,{mode:"work"}).id;
  for (const action of [{type:"compact"},{type:"edit",checkpointId:"id",text:"First"}])
    expect(await invoke(IPC.CHATS_COMPACT,{sessionId:legacy,action})).toEqual({ok:false,error:"MEMORY_CONTEXT_LEGACY_COMPACTION_UNSUPPORTED"});
  expect(await invoke(IPC.CHATS_COMPACT,{sessionId:legacy,action:{type:"read"}})).toEqual({ok:true,checkpoint:null});
  expect(compactConversation).not.toHaveBeenCalled();
  expect(await invoke(IPC.CHATS_COMPACT,{sessionId:"owned"})).toEqual({ok:false,error:"MEMORY_CONTEXT_COMPACTION_FAILED"});
  expect(store.getSession(legacy)?.messages).toEqual([]);
});

it("the session tier override does not affect another session and resets only with auto",async () => {
  const store = await register();
  const {id} = invoke(IPC.CHATS_CREATE,{mode:"work"}), other = invoke(IPC.CHATS_CREATE,{mode:"chat"});
  expect(invoke(IPC.CHATS_SET_HARNESS_TIER,{id,tier:"frontier"})).toBe(true);
  expect(invoke(IPC.CHATS_SET_HARNESS_TIER,{id,tier:"fake"})).toBe(false);
  expect(store.getSession(id)?.harnessTier).toBe("frontier");
  expect(store.getSession(other.id)?.harnessTier).toBeUndefined();
  expect(invoke(IPC.CHATS_SET_HARNESS_TIER,{id,tier:"auto"})).toBe(true);
  expect(store.getSession(id)?.harnessTier).toBeUndefined();
});

describe("private side session cannot enter the ordinary session IPC", () => {
    async function privateSideFixture() {
        const store = await register();
        const { EventEmitter } = await import("node:events");
        const { createActiveChatTargetRegistry } = await import("../../platform/interaction/active-chat-target");
        const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
        const targets = createActiveChatTargetRegistry();
        const sender = Object.assign(new EventEmitter(), { id: 45, mainFrame: {}, isDestroyed: () => false });
        const parent = store.createSession({ mode: "work", modelProfileId: "saved-profile" });
        targets.setActive({ sender: sender as never, sessionId: parent.id, mode: "work", rendererTargetId: "trusted" });
        const scope = {}, document = new AbortController();
        const owner = createSideChatOwner({
            getDocumentSignal: (_caller, key) => key === "test-page-key" ? document.signal : undefined,
            targets, getChatWindow: () => ({ webContents: sender as never, isDestroyed: () => false }),
            readParent: () => ({ id: parent.id, mode: parent.mode, modelProfileId: "saved-profile", scope, selectionRevision: 0 }),
            createTemporary: modelProfileId => store.createSession({ mode: "chat", temporary: true, modelProfileId }),
            acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
            onRevoked() {}, onParentAuthorityChanged: () => () => {},
        });
        const lease = owner.open({ sender: sender as never, senderFrame: sender.mainFrame as never }, parent.id, "test-page-key");
        store.appendMessage(lease.sessionId, { id: "side-private-user", role: "user", content: "SIDE_PRIVATE_FIXTURE_ONLY", at: 12 });
        return { store, parent, lease, owner, sender, targets };
    }
    it("denies a known private side ID in ordinary read API without affecting normal Chat", async () => {
        const f = await privateSideFixture();
        try {
            const ordinary = invoke(IPC.CHATS_CREATE, { mode: "chat" });
            expect(await invoke(IPC.CHATS_GET, f.lease.sessionId)).toBeNull();
            expect(await invoke(IPC.CHATS_GET, ordinary.id)).toMatchObject({ id: ordinary.id, mode: "chat" });
            expect(invoke(IPC.CHATS_LIST).map((meta: any) => meta.id)).toContain(ordinary.id);
            expect(f.store.getSession(f.lease.sessionId)?.temporary).toBe(true);
            expect(invoke(IPC.CHATS_LIST).map((meta: any) => meta.id)).not.toContain(f.lease.sessionId);
            expect(f.store.getSession(f.lease.sessionId)?.messages).toHaveLength(1);
        } finally { f.owner.dispose(); f.targets.dispose(); }
    });
    it("denies a known private side ID across ordinary chat mutations and queue/workspace/model routes", async () => {
        const f = await privateSideFixture(), id = f.lease.sessionId;
        const before = f.store.getSession(id);
        const message = { id: "injection", role: "user", content: "not-authorized", at: 13 };
        const sender = { sender: f.sender, senderFrame: f.sender.mainFrame };
        try {
            const calls: Array<[string, unknown, unknown]> = [
                [IPC.CHATS_APPEND, { id, message }, null],
                [IPC.CHATS_UPSERT, { id, message }, null],
                [IPC.CHATS_REPLACE_TAIL, { id, startIndex: 0, messages: [message] }, null],
                [IPC.CHATS_RENAME, { id, title: "wrong" }, null],
                [IPC.CHATS_SET_PINNED, { id, pinned: true }, null],
                [IPC.CHATS_SET_HARNESS_TIER, { id, tier: "auto" }, false],
                [IPC.CHATS_SET_MODEL_PROFILE, { id, modelProfileId: "foreign" }, null],
                [IPC.CHATS_COMPACT, { sessionId: id }, { ok: false, error: "session-not-found" }],
                [IPC.CHATS_PENDING_ENQUEUE, { sessionId: id, entry: pending("side-injection") }, { ok: false, error: "session-not-found" }],
                [IPC.CHATS_PENDING_LIST, id, null],
                ...[IPC.CHATS_PENDING_UNMARK, IPC.CHATS_PENDING_REMOVE, IPC.CHATS_PENDING_COMPLETE_DISPATCH, IPC.CHATS_PENDING_EDIT]
                    .map(channel => [channel, { sessionId: id, messageId: "side-injection", rawContent: "wrong" }, { ok: false, error: "session-not-found" }] as [string, unknown, unknown]),
                [IPC.CHATS_PENDING_CLAIM, id, { ok: false, error: "session-not-found" }],
                [IPC.CHATS_SET_WORKSPACE, { sessionId: id, workspaceRoot: boundary.root }, { ok: false, error: "session not found" }],
                [IPC.CHATS_EXPORT_WORK_MARKDOWN, id, { ok: false, error: "work-task-not-finished" }],
                [IPC.CHATS_DELETE, id, false],
            ];
            const actual: unknown[] = [];
            const fetchGuard = vi.fn(async () => { throw new Error("unexpected external request"); });
            vi.stubGlobal("fetch", fetchGuard);
            try {
                for (const [channel, body] of calls) {
                    try { actual.push([channel, await invoke(channel, body, sender)]); }
                    catch (error) { actual.push([channel, { thrown: error instanceof Error ? error.message : "error" }]); }
                }
                expect(fetchGuard).not.toHaveBeenCalled();
            } finally { vi.unstubAllGlobals(); }
            expect(actual).toEqual(calls.map(([channel, , expected]) => [channel, expected]));
            expect(boundary.save).not.toHaveBeenCalled();
            expect(f.store.getSession(id)).toEqual(before);
        } finally { f.owner.dispose(); f.targets.dispose(); }
    });
    it("changing the actual parent model selection revokes side authority synchronously and restoration does not revive it", async () => {
        const store = await register();
        const { EventEmitter } = await import("node:events");
        const { createActiveChatTargetRegistry } = await import("../../platform/interaction/active-chat-target");
        const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
        const sender = Object.assign(new EventEmitter(), { id: 62, mainFrame: {}, isDestroyed: () => false });
        const targets = createActiveChatTargetRegistry();
        const parent = store.createSession({ mode: "work", modelProfileId: "first-model" });
        targets.setActive({ sender: sender as never, sessionId: parent.id, mode: "work", rendererTargetId: "trusted" });
        const scope = {}, document = new AbortController();
        const owner = createSideChatOwner({
            getDocumentSignal: (_caller, key) => key === "test-page-key" ? document.signal : undefined,
            targets, getChatWindow: () => ({ webContents: sender as never, isDestroyed: () => false }),
            readParent: id => {
                const session = store.getSession(id);
                return session?.modelProfileId ? { id, mode: session.mode, modelProfileId: session.modelProfileId,
                    scope, selectionRevision: store.getSessionModelSelectionRevision(id) } : null;
            },
            createTemporary: modelProfileId => store.createSession({ mode: "chat", temporary: true, modelProfileId }),
            acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
            onRevoked() {}, onParentAuthorityChanged: store.onSessionModelSelectionChanged,
        });
        try {
            const lease = owner.open({ sender: sender as never, senderFrame: sender.mainFrame as never }, parent.id, "test-page-key");
            expect(invoke(IPC.CHATS_SET_MODEL_PROFILE, { id: parent.id, modelProfileId: "next-model" }, { sender }))
                .toMatchObject({ modelProfileId: "next-model" });
            expect(lease.signal.aborted).toBe(true);
            invoke(IPC.CHATS_SET_MODEL_PROFILE, { id: parent.id, modelProfileId: "first-model" }, { sender });
            expect(lease.current()).toBe(false);
            expect(targets.getActive()).toMatchObject({ sessionId: parent.id, mode: "work" });
        } finally { owner.dispose(); targets.dispose(); }
    });

});

it("only projects old private reasoning out of real history IPC without rewriting saved records", async () => {
  const store=await register();
  const session=invoke(IPC.CHATS_CREATE,{mode:"chat"});
  const stored={id:"old-answer",role:"model" as const,content:"Visible old answer",at:7,reasoning:"PRIVATE_OLD_HISTORY",reasoningBlocks:[{id:"thought",content:"PRIVATE_OLD_BLOCK",afterToolCount:0}],runActivity:{startedAt:2,reasoningMs:4,completedAt:7}};
  store.appendMessage(session.id,stored);
  const before=store.getSession(session.id)!.messages;
  const projected=await invoke(IPC.CHATS_GET,session.id);
  expect(projected.messages[0]).toMatchObject({id:"old-answer",content:"Visible old answer",runActivity:stored.runActivity});
  expect(JSON.stringify(projected)).not.toContain("PRIVATE_OLD_");
  expect(store.getSession(session.id)!.messages).toEqual(before);
  expect(before[0].reasoning).toBe("PRIVATE_OLD_HISTORY");
  const appended=await invoke(IPC.CHATS_APPEND,{id:session.id,message:{id:"next",role:"user",content:"Continue",at:8}});
  expect(JSON.stringify(appended)).not.toContain("PRIVATE_OLD_");
  expect(store.getSession(session.id)!.messages[0].reasoningBlocks?.[0].content).toBe("PRIVATE_OLD_BLOCK");
});

it("does not turn a stale or unverified planning enqueue request into ordinary text",async()=>{
  const store=await register();
  const session=invoke(IPC.CHATS_CREATE,{mode:"code"});
  expect(await invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:session.id,entry:{...pending("plan-1"),planningOnly:true}}))
    .toMatchObject({ok:false,error:"PLAN_REQUEST_NEEDS_CONFIRMATION"});
  expect(store.getPendingMessages(session.id)).toEqual([]);
  expect(await invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:session.id,entry:pending("ordinary")})).toMatchObject({ok:true,enqueued:true});
});
