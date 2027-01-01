import fs from "node:fs";
import { EventEmitter } from "node:events";
import { createActiveChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import { createMainDesktopMemory } from "../../agent/memory-runtime/main-desktop-memory";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Observable } from "rxjs";
import { IPC } from "../../../shared/ipc-channels";
const wire = vi.hoisted(() => ({
    root: "", handlers: new Map<string, any>(), notifications: new Map<string, any>(), sessions: new Map<string, any>(),
    run: vi.fn(), ask: vi.fn(), pending: vi.fn(), mark: vi.fn(), reset: vi.fn(), reads: [] as unknown[], events: [] as any[],
    terminal: undefined as any, localSettlement:false, duplicate: false, failure: null as Error | null, lateFailure: false, omitTerminal: false, keepOpen: false, finishOnAbort: false, subscriptions: [] as any[],
    commitInsertion: vi.fn(), writeCheckpoint: vi.fn(), terminalWrites: vi.fn(), holdTerminal:false, savedCallback:undefined as any, beginSettlement: vi.fn(), registerRun: vi.fn(), getRunStatus: vi.fn(), replaceTail: vi.fn(),
}));
vi.mock("fs", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    return { ...actual, readFileSync: (...args: any[]) => { wire.reads.push(args[0]); return (actual.readFileSync as any)(...args); } };
});
vi.mock("electron", () => ({ app: { getPath: () => wire.root }, BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle: (channel: string, callback: any) => wire.handlers.set(channel, callback), on: (channel: string, callback: any) => wire.notifications.set(channel, callback), removeListener: vi.fn() } }));
vi.mock("../sessions/chats-store", () => ({ RUN_PRESENTATION_PROFILE_ID: "desktop-local-profile-v1", getWorkspaceBinding:(id:string)=>wire.sessions.get(id)?.workspaceBinding, registerRun: wire.registerRun, writeRunCheckpoint: wire.writeCheckpoint, beginRunSettlement: wire.beginSettlement, retryRunTerminal: (identity:any,message:any,completed:any)=> {wire.terminalWrites(identity,message); if(wire.holdTerminal) wire.savedCallback=completed; else completed(true);}, getRunStatus: wire.getRunStatus, protectedRunTurnIds: () => [], replaceMessagesTail: wire.replaceTail, getSession: (id: string) => wire.sessions.get(id) ?? null, captureWorkspaceBindingForAccess:()=>undefined, getPendingMessages: wire.pending,
    listRunInsertions: () => [], commitPendingAdjust: wire.commitInsertion, markPendingAdjust: wire.mark, resetPendingAdjustByRun: wire.reset }));
vi.mock("../../platform/interaction/user-choice", () => ({ requestUserClarification: wire.ask, cancelPendingChoicesForRun: vi.fn() }));
vi.mock("../../platform/permission/permission", () => ({ cancelPendingApprovalsForRun: vi.fn(), checkPermission: vi.fn(), getCurrentLevel: () => "read-only" }));
vi.mock("../../agent/tools/history-tools", () => ({ indexConversationTurn: vi.fn() }));
vi.mock("../../agent/runtime/firefly-agent", () => ({ FireflyAgent: class {
        lastResult = { reply: "A helpful response", toolResults: [],...(wire.localSettlement?{localSettlement:"memory-forget"}:{}) };
        runWithEvents(options: any) {
            wire.run(options);
            return new Observable(subscriber => {
                wire.subscriptions.push(subscriber);
                subscriber.next({ type: "RUN_STARTED", runId: options.runId });
                wire.events.forEach(event => subscriber.next(event));
                if (wire.failure) {
                    subscriber.error(wire.failure);
                    return;
                }
                if (!wire.omitTerminal) {
                    const event = { type: "RUN_FINISHED", runId: options.runId, ...(wire.terminal === undefined ? {} : { result: wire.terminal }) };
                    subscriber.next(event);
                    if (wire.duplicate)
                        subscriber.next(event);
                    if (wire.lateFailure) {
                        subscriber.error(new Error("Late upstream failure"));
                        return;
                    }
                }
                if (wire.finishOnAbort)
                    options.signal.addEventListener("abort", () => { subscriber.next({ type: "RUN_FINISHED", runId: options.runId, result: { status: "cancelled", reason: "user_cancelled", externalEffectsMayContinue: true } }); subscriber.complete(); }, { once: true });
                if (!wire.keepOpen)
                    subscriber.complete();
            });
        }
    } }));
beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    wire.handlers.clear();
    wire.notifications.clear();
    wire.sessions.clear();
    wire.root = fs.mkdtempSync(join(tmpdir(), "agui-contract-"));
    wire.holdTerminal=false;wire.savedCallback=undefined;
    wire.events = [];
    wire.reads = [];
    wire.subscriptions = [];
    wire.terminal = undefined;
    wire.localSettlement = false;
    wire.duplicate = false;
    wire.failure = null;
    wire.lateFailure = false;
    wire.omitTerminal = false;
    wire.keepOpen = false;
    wire.finishOnAbort = false;
    wire.registerRun.mockReturnValue(true);
    wire.getRunStatus.mockReset();
    wire.replaceTail.mockImplementation((id, start, tail) => {
        const old = wire.sessions.get(id);
        const next = { ...old, messages: [...old.messages.slice(0, start), ...tail] };
        wire.sessions.set(id, next);
        return next;
    });
    wire.pending.mockReturnValue([]);
    wire.reset.mockReturnValue({ ok: true, reset: 0 });
});
afterEach(async () => {
    wire.subscriptions.forEach(subscriber => subscriber.unsubscribe());
    vi.useRealTimers();
    await new Promise<void>(resolve => setImmediate(resolve));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(wire.root, { recursive: true, force: true });
});
const question = "Plan a coastal trip";
function session(id = "conversation", mode = "chat", messages: any[] = []) { const value: any = { id, mode, messages, ...(mode === "chat" ? {} : { workspaceBinding: { workspaceRoot: wire.root, displayName: "fixture-project", boundAt: 23 } }) }; wire.sessions.set(id, value); return value; }
const user = (id: string, content = question, at = 1) => ({ id, role: "user", content, at });
const answer = (id: string, content: string, at = 2) => ({ id, role: "model", content, at });
const built = (patch: any = {}, text = question) => ({ boundRunWorkspace: { workspaceRoot: wire.root, boundAt: 23 }, options: { resolvedWorkspaceRoot: wire.root, settings: { provider: "fixture-vendor", baseUrl: "", model: "", apiKey: "", contextWindowTokens: 256000 }, messages: [], timeoutMs: 2000, toolSystemContent: "Fixture tools", soulSystemBaseContent: "Fixture persona", ...patch }, latestUserText: text });
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
async function bridge(options: {
    build?: any;
    effects?: any;
    pendingTurns?: any;
    memory?: any;
    ttsAutoRead?: any;
    taskRevisionMode?: "work" | "code";
} = {}) {
    const module = await import("./agui-bridge");
    const build = options.build ?? vi.fn(async () => built()), effects = options.effects ?? vi.fn(async () => ({})), sent: any[] = [];
    const sender = Object.assign(new EventEmitter(), { id: 7, mainFrame: {}, isDestroyed: () => false, send: vi.fn((_channel: string, event: any) => { sent.push(event); }) });
    const { activeChatTargetRegistry } = await import("../../platform/interaction/active-chat-target");
    if (options.taskRevisionMode) {
        activeChatTargetRegistry.setActive({ sender: sender as never, sessionId: "conversation", mode: options.taskRevisionMode, rendererTargetId: "desktop-frame" });
        wire.getRunStatus.mockImplementation((_sessionId, assistantId, snapshot) => {
            const message = snapshot?.messages.find((row: any) => row.id === assistantId);
            return message?.runSnapshot?.status === "terminal" ? { phase: "finished", runId: message.runSnapshot.runId, message } : undefined;
        });
    }
    const ingress=module.registerAgUiIpc(build, effects, () => options.taskRevisionMode ? { webContents: sender as never, isDestroyed: () => false } : null, undefined, undefined, options.pendingTurns, options.memory, options.ttsAutoRead);
    const run = (id = "conversation", patch: any = {}) => wire.handlers.get(IPC.AGUI_RUN)({ sender, senderFrame: sender.mainFrame }, { messages: [{ role: "user", content: question }], sessionId: id, ...patch });
    return { module, ingress, build, effects, sent, sender, run, cancel: (id?: string) => wire.handlers.get(IPC.AGUI_CANCEL)({}, id), adjust: (payload: any) => wire.handlers.get(IPC.CHATS_PENDING_ADJUST)({ sender }, payload), idle: async () => vi.waitFor(() => expect(module.hasActiveConversationRun()).toEqual(false)) };
}
function running(cooperative = false) { wire.omitTerminal = true; wire.keepOpen = true; wire.finishOnAbort = cooperative; }
const agentOptions = () => wire.run.mock.calls.at(-1)![0];
const terminals = (events: any[]) => events.filter(event => ["RUN_FINISHED", "RUN_ERROR"].includes(event.type));
describe("explicit March 7 Work ingress", () => {
    it.each([
        ["work", "三月七，观察合成灯板", "观察合成灯板"],
        ["work", "请用普通 Work 操作桌面，不要找三月七", undefined],
        ["work", "三月七测试授权选窗", "测试授权选窗"],
        ["code", "三月七：核对空白文档", "核对空白文档"],
    ] as const)("does not infer a Desktop Operator from %s history or another mode (%s)", async (mode, text, expected) => {
        session("conversation", mode, [user("old-march7", "三月七：这是历史消息", 1), user("march7-fixture-user", text, 2),
            { ...answer("march7-fixture-answer", "", 3), answersUserMessageId: "march7-fixture-user" }]);
        const build = vi.fn(async () => built({}, text));
        const f = await bridge({ taskRevisionMode: mode, build });
        const ack = await f.run("conversation", { userTurnId: "march7-fixture-user", assistantTurnId: "march7-fixture-answer",
            messages: [{ role: "user", content: text }] });
        await f.idle();
        expect(ack.success).toBe(true);
        expect(agentOptions().desktopOperatorRequest).toBe(expected);
        expect((build.mock.calls[0] as unknown as [unknown, {desktopOperator?:true}?])[1]?.desktopOperator).toBe(expected === undefined ? undefined : true);
    });
});

describe("run identity and terminal presentation", () => {
    it("uses canonical identity for acknowledgement, options, events and successful effects", async () => {
        session();
        const f = await bridge();
        const ack = await f.run("conversation", { modelProfileId: "pending-profile" });
        await f.idle();
        expect(ack.runId).toBeTruthy();
        expect(wire.run).toHaveBeenCalledWith(expect.objectContaining({ runId: ack.runId }));
        expect(f.sent.find(event => event.type === "RUN_STARTED").runId).toEqual(ack.runId);
        expect(f.sent.find(event => event.type === "RUN_FINISHED").runId).toEqual(ack.runId);
        expect(f.effects).toHaveBeenCalledWith(expect.objectContaining({ reply: "A helpful response" }), question, { source: "desktop", mode: "chat", conversationId: "conversation", runId: ack.runId, modelProfileId: "pending-profile" });
    });
    it("sends sticker effects before the sole terminal event", async () => {
        session();
        const f = await bridge({ effects: vi.fn(async () => ({ sticker: "smile" })) });
        await f.run();
        await f.idle();
        expect(f.sent.map(event => event.name ?? event.type)).toEqual(["RUN_STARTED", "firefly.sticker", "RUN_FINISHED"]);
    });
    it.each(["duplicate", "late-error", "bare-complete"])("settles once for %s upstream behavior", async (mode) => {
        session();
        wire.duplicate = mode === "duplicate";
        wire.lateFailure = mode === "late-error";
        wire.omitTerminal = mode === "bare-complete";
        const f = await bridge();
        const ack = await f.run();
        await f.idle();
        expect(terminals(f.sent)).toHaveLength(1);
        expect(terminals(f.sent)[0]).toMatchObject({ type: "RUN_FINISHED", runId: ack.runId });
        expect(f.sent.some(event => event.type === "RUN_ERROR")).toEqual(false);
        if (mode === "bare-complete")
            expect(terminals(f.sent)[0].result).toEqual({ status: "success", externalEffectsMayContinue: false });
    });
    it("does not emit success effects for a cancelled terminal", async () => {
        session();
        wire.terminal = { status: "cancelled", reason: "user_cancelled", externalEffectsMayContinue: true };
        const f = await bridge({ effects: vi.fn(async () => ({ sticker: "must-be-absent" })) });
        await f.run();
        await f.idle();
        expect(f.effects).not.toHaveBeenCalled();
        expect(f.sent.some(event => event.name === "firefly.sticker")).toEqual(false);
        expect(f.sent.some(event => event.type === "RUN_FINISHED")).toEqual(true);
    });
    it("does not keep a synchronously settled run cancellable", async () => {
        session();
        const f = await bridge();
        const ack = await f.run();
        await f.idle();
        const signal = agentOptions().signal;
        await f.cancel(ack.runId);
        expect(signal.aborted).toEqual(false);
        expect(f.module.isActiveConversationRun("conversation", ack.runId)).toEqual(false);
    });
    it.each([
        ["E_HARNESS_FAILURE", "E_HARNESS_FAILURE", "runtime", false], ["MEMORY_CONTEXT_TRANSCRIPT_SECRET", "MEMORY_CONTEXT_TRANSCRIPT_SECRET", "context", false], ["E_MODEL_REQUEST_FAILED", "E_MODEL_REQUEST_FAILED", "model", false], ["PRIVATE_PROVIDER_DETAIL_51", "E_HARNESS_FAILURE", "runtime", false], ["E_MODEL_HTTP_ERROR", "E_MODEL_HTTP_ERROR", "model", true], ["MEMORY_CONTEXT_TRANSCRIPT_SECRET", "MEMORY_CONTEXT_TRANSCRIPT_SECRET", "context", true], ["PRIVATE_PROVIDER_DETAIL_51", "E_HARNESS_FAILURE", "runtime", true],
    ])("exposes safe failure metadata for %s observable-error=%s", async (reason, code, source, direct) => {
        session();
        wire.terminal = { status: "runtime_error", reason, externalEffectsMayContinue: true };
        if (direct)
            wire.failure = Object.assign(new Error("PRIVATE_PROVIDER_DETAIL_51"), { code: reason });
        const f = await bridge({ effects: vi.fn(async () => ({ sticker: "must-be-absent" })) });
        await f.run();
        await f.idle();
        expect(f.sent.find(event => event.type === "RUN_ERROR")).toMatchObject({ message: code, code, errorSource: source });
        expect(JSON.stringify(f.sent)).not.toContain("PRIVATE_PROVIDER_DETAIL_51");
        expect(f.sent.some(event => event.type === "RUN_FINISHED")).toEqual(false);
        expect(f.effects).not.toHaveBeenCalled();
        expect(f.sent.some(event => event.name === "firefly.sticker")).toEqual(false);
    });
    it("separates overlapping completion timings until the callbacks actually finish", async () => {
        vi.stubEnv("FIREFLY_DEBUG_LOGS", "1");
        const { logger } = await import("../../base/logging/logger");
        const log = vi.spyOn(logger, "info").mockImplementation(() => undefined), gates = [deferred(), deferred()];
        let next = 0;
        const { perf } = await import("../../base/logging/perf-trace");
        const effects = vi.fn(async (_result, text) => { await perf.track(`finish-${text}`, () => gates[text === "north" ? 0 : 1].promise); return { sticker: null }; });
        session("north-session");
        session("south-session");
        const f = await bridge({ build: async () => built({}, next++ === 0 ? "north" : "south"), effects });
        const north = await f.run("north-session"), south = await f.run("south-session");
        await vi.waitFor(() => expect(effects).toHaveBeenCalledTimes(2));
        const output = () => log.mock.calls.flat().join("\n");
        expect(output()).not.toContain("TURN SUMMARY");
        log.mockClear();
        gates[1].resolve();
        await vi.waitFor(() => expect(output()).toContain("TURN SUMMARY"));
        expect(output()).toContain(south.runId);
        expect(output()).toContain("finish-south");
        expect(output()).not.toContain("finish-north");
        log.mockClear();
        gates[0].resolve();
        await f.idle();
        expect(output()).toContain(north.runId);
        expect(output()).toContain("finish-north");
        expect(output()).not.toContain("finish-south");
    });
});
describe("stream content and interactions", () => {
    it("delivers only embedded reasoning state before assistant text boundaries with one shared identity", async () => {
        session();
        wire.events = [{ type: "TEXT_MESSAGE_START", messageId: "reasoned-answer", role: "assistant" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "reasoned-answer", delta: "<think>Map" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "reasoned-answer", delta: " it</think>Route" }, { type: "TEXT_MESSAGE_END", messageId: "reasoned-answer" }];
        const f = await bridge();
        await f.run();
        await f.idle();
        expect(f.sent.map(event => event.type)).toEqual(["RUN_STARTED", "REASONING_MESSAGE_START", "REASONING_MESSAGE_END", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"]);
        expect(JSON.stringify(f.sent)).not.toContain("Map it");
        expect(f.sent.find(event => event.type === "TEXT_MESSAGE_CONTENT").delta).toEqual("Route");
        const runId = f.sent[0].runId;
        expect(runId).toEqual(expect.any(String));
        expect(f.sent.filter(event => event.type.startsWith("TEXT_MESSAGE")).every(event => event.runId === runId)).toEqual(true);
    });
    it.each(["chat", "work", "code"])("strips repeated leading timestamps in %s mode", async (mode) => {
        session("conversation", mode);
        wire.events = [{ type: "TEXT_MESSAGE_START", messageId: "dated-answer", role: "assistant" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "dated-answer", delta: "[2027-03-11 09:12, Europe/Paris]\n" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "dated-answer", delta: "[2027-03-11 09:12, Europe/Paris]A visible answer" }, { type: "TEXT_MESSAGE_END", messageId: "dated-answer" }];
        const f = await bridge();
        await f.run();
        await f.idle();
        expect(f.sent.filter(event => event.type === "TEXT_MESSAGE_CONTENT").map(event => event.delta).join("")).toEqual("A visible answer");
    });
    it("routes live choice cards and settlements to the invoking renderer", async () => {
        session("conversation", "work");
        wire.ask.mockImplementation(async (_card, send, settle, identity) => { send({ interactionId: "format-choice", ...identity, mode: "semantic_clarification", questions: [] }); settle({ id: "format-choice", ...identity, reason: "timeout" }); return { requestId: "format-choice", answers: [] }; });
        const f = await bridge();
        await f.run();
        await agentOptions().requestUserClarification({ intro: "Choose a format", questions: [], deferredFields: [] });
        expect(wire.ask).toHaveBeenCalledTimes(1);
        expect(f.sent).toContainEqual(expect.objectContaining({ type: "CUSTOM", name: "firefly.choice", value: expect.objectContaining({ interactionId: "format-choice", runId: expect.any(String), revision: 1 }) }));
        expect(f.sent).toContainEqual(expect.objectContaining({ type: "CUSTOM", name: "firefly.choice.dismiss", value: expect.objectContaining({ id: "format-choice", runId: expect.any(String), revision: 1, reason: "timeout" }) }));
    });
    it("completes local memory forget without opening an old Code plan or waking normal learner completion",async()=>{
        session("plan-session", "code");
        const plan=await import("../../agent/tools/plan-mode");
        plan.enterPlanDiscussing("plan-session",wire.root);
        plan.markPlanWritten("plan-session");
        const file=plan.getPlanPath("plan-session");
        fs.mkdirSync(dirname(file),{recursive:true});
        fs.writeFileSync(file,"# Prior synthetic plan\n");
        wire.localSettlement=true;
        wire.terminal={status:"success",externalEffectsMayContinue:false};
        wire.ask.mockResolvedValue({requestId:"unused",answers:[]});
        const onTurnSucceeded=vi.fn(async()=>{});
        const f=await bridge({memory:{authorizeRun:()=>undefined,afterTranscript:async()=>{},onTurnSucceeded}});
        const ack=await f.run("plan-session");
        await f.idle();
        expect(f.sent).toContainEqual(expect.objectContaining({type:"RUN_FINISHED",runId:ack.runId,result:{status:"success",externalEffectsMayContinue:false}}));
        expect(onTurnSucceeded).toHaveBeenCalledExactlyOnceWith({sessionId:"plan-session",runId:ack.runId,localSettlement:"memory-forget"});
        expect(plan.getPlanState("plan-session")).toBe("PLAN_DISCUSSING");
        expect(plan.hasPlanWrittenThisRun("plan-session")).toBe(true);
        expect(wire.ask).not.toHaveBeenCalled();
        expect(f.sent.some(event=>event.name==="firefly.plan.review")).toBe(false);
    });
    it.each([false, true])("tags post-run plan cards and their timeout dismissal=%s", async (dismiss) => {
        session("plan-session", "code");
        const plan = await import("../../agent/tools/plan-mode");
        plan.enterPlanDiscussing("plan-session", wire.root);
        plan.markPlanWritten("plan-session");
        const file = plan.getPlanPath("plan-session");
        fs.mkdirSync(dirname(file), { recursive: true });
        fs.writeFileSync(file, "# Coastal route plan\n");
        wire.ask.mockImplementation(async (_card, send, settled, identity) => { send({ interactionId: "plan-approval", ...identity, mode: "semantic_clarification", questions: [] }); if (dismiss)
            settled({ id: "plan-approval", ...identity, reason: "timeout" }); return { requestId: "plan-approval", answers: [] }; });
        const f = await bridge();
        await f.run("plan-session");
        await vi.waitFor(() => expect(f.sent.some(event => event.name === (dismiss ? "firefly.choice.dismiss" : "firefly.choice"))).toEqual(true));
        const card = f.sent.findIndex(event => event.name === "firefly.choice"), end = f.sent.findIndex(event => event.type === "RUN_FINISHED");
        expect(card).toBeGreaterThan(end);
        expect(f.sent[card].value).toMatchObject({ sessionId: "plan-session", interactionId: "plan-approval" });
        if (dismiss)
            expect(f.sent.find(event => event.name === "firefly.choice.dismiss").value).toMatchObject({ id: "plan-approval", runId: f.sent.find(event => event.type === "RUN_STARTED").runId, revision: 1, reason: "timeout" });
    });
    it("requires another preview and separate approval when the user edits the plan already on screen", async () => {
        session("plan-edit", "code");
        const plan = await import("../../agent/tools/plan-mode");
        plan.enterPlanDiscussing("plan-edit", wire.root);
        const file = plan.getPlanPath("plan-edit");
        fs.mkdirSync(dirname(file), { recursive: true });
        const first = "# Calendar cleanup\n- Sort completed appointments.\n";
        const edited = "# Calendar cleanup\n- Leave completed appointments as they are.\n";
        fs.writeFileSync(file, first);
        plan.markPlanWritten("plan-edit");
        const choices: Array<() => void> = [];
        wire.ask.mockImplementation((_card, send, dismiss, identity) => new Promise(resolve => {
            const interactionId = "plan-edit-" + identity.revision;
            send({ interactionId, ...identity, mode: "semantic_clarification", questions: [] });
            choices.push(() => {
                dismiss({ id: interactionId, ...identity, reason: "answered" });
                resolve({ requestId: interactionId, answers: [{ field: "plan_decision", selectedValues: ["approve"] }] });
            });
        }));
        const f = await bridge();
        await f.run("plan-edit");
        await vi.waitFor(() => expect(choices).toHaveLength(1));
        expect(f.sent.find(event => event.name === "firefly.plan.review")?.value.planContent).toBe(first);
        fs.writeFileSync(file, edited);
        choices[0]();
        await vi.waitFor(() => {
            expect(f.sent.filter(event => event.name === "firefly.plan.approved")).toEqual([]);
            expect(choices).toHaveLength(2);
        });
        expect(plan.getPlanState("plan-edit")).toBe("PLAN_REVIEW");
        expect(f.sent.filter(event => event.name === "firefly.plan.review").map(event => event.value.planContent)).toEqual([first, edited]);
        expect(f.sent.filter(event => event.name === "firefly.choice").map(event => event.value.revision)).toEqual([1, 2]);
        choices[1]();
        await vi.waitFor(() => expect(f.sent.filter(event => event.name === "firefly.plan.approved")).toHaveLength(1));
        expect(plan.getPlanState("plan-edit")).toBe("EXECUTING");
        expect(wire.run).toHaveBeenCalledTimes(1);
    });
    it("requires Main persistence before publishing managed completion despite a forged renderer receipt", async () => {
        session("conversation", "chat", [user("input"), { ...answer("output", ""), answersUserMessageId: "input" }]);
        const { createPendingTurnLifecycle } = await import("../plugins/host/pending-turn-lifecycle");
        const publisher = { publishTurnStarted: vi.fn(), publishTurnFinished: vi.fn(), publishSchedulerFinished: vi.fn() }, pendingTurns = createPendingTurnLifecycle({ publisher: publisher as any, now: () => 0 });
        wire.holdTerminal=true;
        const f = await bridge({ pendingTurns });
        const ack = await f.run("conversation", { userTurnId: "input", assistantTurnId: "output" });
        await vi.waitFor(()=>expect(wire.terminalWrites).toHaveBeenCalledTimes(1));
        expect(publisher.publishTurnStarted).toHaveBeenCalledExactlyOnceWith({ source: "desktop", runId: ack.runId, mode: "chat", conversationId: "conversation", inputMessageId: "input" });
        expect(pendingTurns.pendingCount()).toEqual(1);
        expect(publisher.publishTurnFinished).not.toHaveBeenCalled();
        wire.notifications.get(IPC.AGUI_RUN_PERSISTED)({}, { runId: ack.runId, finalMessageId: "output" });
        expect(publisher.publishTurnFinished).not.toHaveBeenCalled();
        wire.savedCallback(true);
        await vi.waitFor(() => expect(publisher.publishTurnFinished).toHaveBeenCalledTimes(1));
        expect(publisher.publishTurnFinished).toHaveBeenCalledWith(expect.objectContaining({ source: "desktop", runId: ack.runId, mode: "chat", conversationId: "conversation", inputMessageId: "input", finalMessageId: "output", status: "success" }));
        expect(pendingTurns.pendingCount()).toEqual(0);
    });
});
describe("session ownership, cancellation and takeover", () => {
    it.each(["chat", "work"])("uses the stored %s mode instead of renderer hints", async (mode) => {
        session("conversation", mode);
        const f = await bridge();
        await f.run("conversation", { executionMode: mode === "chat" ? "work" : "chat" });
        await f.idle();
        expect(f.build).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "conversation", executionMode: mode }));
        expect(wire.run).toHaveBeenCalledTimes(1);
        expect(wire.run).toHaveBeenCalledWith(expect.objectContaining({ executionMode: mode }));
    });
    it("rejects retired modes and project conversations lacking a trusted workspace", async () => {
        const value = session("conversation", "work");
        delete (value as any).workspaceBinding;
        const f = await bridge();
        await expect(f.run("conversation", { mode: "learn" })).rejects.toThrow("INVALID_CONVERSATION_MODE");
        expect(wire.run).not.toHaveBeenCalled();
        await expect(f.run()).rejects.toThrow("需要先绑定项目工作区");
        expect(wire.run).not.toHaveBeenCalled();
    });
    it("gives active runs separate signals and supports targeted cancellation and cancel-all", async () => {
        session("one");
        session("two");
        running();
        const f = await bridge();
        const first = await f.run("one"), signalA = agentOptions().signal;
        await f.run("two");
        const signalB = agentOptions().signal;
        expect(signalA).toBeDefined();
        expect(signalB).toBeDefined();
        expect(signalA).not.toBe(signalB);
        expect(signalA.aborted).toEqual(false);
        expect(signalB.aborted).toEqual(false);
        await f.cancel(first.runId);
        expect(signalA.aborted).toEqual(true);
        expect(signalB.aborted).toEqual(false);
        await f.cancel();
        expect(signalA.aborted).toEqual(true);
        expect(signalB.aborted).toEqual(true);
    });
    it("rejects overlapping and stale-takeover requests without releasing the owner", async () => {
        session();
        running();
        const f = await bridge();
        const first = await f.run();
        expect(f.module.isActiveConversationRun).toBeTypeOf("function");
        expect(f.module.isActiveConversationRun("conversation", first.runId)).toEqual(true);
        expect(f.module.isActiveConversationRun("another-session", first.runId)).toEqual(false);
        expect(f.module.isActiveConversationRun("conversation", "obsolete-run")).toEqual(false);
        for (const patch of [{}, { takeoverFromRunId: "obsolete-run" }])
            await expect(f.run("conversation", patch)).rejects.toThrow(`SESSION_RUN_ACTIVE:${first.runId}`);
        expect(f.module.isActiveConversationRun("conversation", first.runId)).toEqual(true);
    });
    it("allows later runs after build failure or normal settlement", async () => {
        session();
        const build = vi.fn().mockRejectedValueOnce(new Error("Options could not be prepared")).mockResolvedValue(built());
        const f = await bridge({ build });
        await expect(f.run()).rejects.toThrow("Options could not be prepared");
        expect(f.module.hasActiveConversationRun()).toEqual(false);
        expect(wire.reset).toHaveBeenCalled();
        await f.run();
        await f.idle();
        running();
        const next = await f.run();
        expect(next.runId).toBeTruthy();
        expect(f.module.isActiveConversationRun("conversation", next.runId)).toEqual(true);
    });
    it("waits for old settlement and preserves the replacement against stale cancellation", async () => {
        session();
        running(true);
        const f = await bridge();
        const first = await f.run(), original = agentOptions();
        const second = await f.run("conversation", { takeoverFromRunId: first.runId }), replacement = agentOptions();
        expect(wire.run).toHaveBeenCalledTimes(2);
        expect(original.signal.aborted).toEqual(true);
        expect(replacement.signal.aborted).toEqual(false);
        expect(f.module.isActiveConversationRun("conversation", second.runId)).toEqual(true);
        await f.cancel(first.runId);
        expect(f.module.isActiveConversationRun("conversation", second.runId)).toEqual(true);
        await f.cancel(second.runId);
        await f.idle();
        expect(f.module.isActiveConversationRun("conversation", second.runId)).toEqual(false);
    });
    it("names a run's session only while it is live: not after takeover, cancellation or for an unknown run", async () => {
        session();
        running(true);
        const f = await bridge();
        const first = await f.run();
        expect(f.module.findActiveConversationForRun(first.runId)).toEqual("conversation");
        expect(f.module.findActiveConversationForRun("obsolete-run")).toEqual(undefined);
        const second = await f.run("conversation", { takeoverFromRunId: first.runId });
        // The taken-over run is aborted, so an approval it still waits on cannot be verified.
        expect(f.module.findActiveConversationForRun(first.runId)).toEqual(undefined);
        expect(f.module.findActiveConversationForRun(second.runId)).toEqual("conversation");
        await f.cancel(second.runId);
        expect(f.module.findActiveConversationForRun(second.runId)).toEqual(undefined);
        await f.idle();
        expect(f.module.findActiveConversationForRun(second.runId)).toEqual(undefined);
    });
    it("bounds takeover waits for an aborted run that never settles", async () => {
        session();
        running();
        const f = await bridge();
        vi.useFakeTimers();
        const first = await f.run();
        const checked = expect(f.run("conversation", { takeoverFromRunId: first.runId })).rejects.toThrow(`SESSION_RUN_TAKEOVER_STUCK:${first.runId}`);
        await vi.advanceTimersByTimeAsync(10001);
        await checked;
    });
    it("admits one same-tick run and one concurrent takeover", async () => {
        session();
        running(true);
        const f = await bridge();
        const initial = await Promise.allSettled([f.run(), f.run()]);
        expect(initial.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
        expect((initial[1] as PromiseRejectedResult).reason.message).toMatch(/^SESSION_RUN_ACTIVE:/);
        const first = (initial[0] as PromiseFulfilledResult<any>).value;
        const results = await Promise.allSettled([f.run("conversation", { takeoverFromRunId: first.runId }), f.run("conversation", { takeoverFromRunId: first.runId })]);
        expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect((results.find(result => result.status === "rejected") as PromiseRejectedResult).reason.message).toMatch(/^SESSION_RUN_ACTIVE:/);
        const winner = (results.find(result => result.status === "fulfilled") as PromiseFulfilledResult<any>).value;
        expect(f.module.isActiveConversationRun("conversation", winner.runId)).toEqual(true);
    });
    it("binds controlled sinks and currentness to the owning run through takeover and cancel", async () => {
        session("conversation", "chat", [user("input"), { ...answer("output", ""), answersUserMessageId: "input" }]);
        running(true);
        const f = await bridge({ build: async () => built({ conversationId: "conversation", controlledResponses: vi.fn() }) });
        const patch = { userTurnId: "input", assistantTurnId: "output" };
        const first = await f.run("conversation", patch), original = agentOptions();
        const { requireTranscriptSinkBinding } = await import("../../agent/loop/transcript-sink");
        expect(() => requireTranscriptSinkBinding(original.transcriptSink, { conversationId: "conversation", runId: first.runId, assistantTurnId: "output" })).not.toThrow();
        expect(original.isControlledRunCurrent()).toEqual(true);
        const second = await f.run("conversation", { ...patch, takeoverFromRunId: first.runId }), replacement = agentOptions();
        expect(original.isControlledRunCurrent()).toEqual(false);
        expect(replacement.isControlledRunCurrent()).toEqual(true);
        expect(original.signal.aborted).toEqual(true);
        expect(replacement.runId).toEqual(second.runId);
        await f.cancel(second.runId);
        await f.idle();
        expect(replacement.isControlledRunCurrent()).toEqual(false);
    });
    it("fails a controlled bare completion without durable S confirmation", async () => {
        session("conversation", "chat", [user("input"), { ...answer("output", ""), answersUserMessageId: "input" }]);
        wire.omitTerminal = true;
        const f = await bridge({ build: async () => built({ conversationId: "conversation", controlledResponses: vi.fn() }) });
        await f.run("conversation", { userTurnId: "input", assistantTurnId: "output" });
        await f.idle();
        expect(f.sender.send).toHaveBeenCalledWith(IPC.AGUI_EVENT, expect.objectContaining({ type: "RUN_ERROR", code: "MEMORY_CONTEXT_SETTLEMENT_UNKNOWN" }));
        expect(f.effects).not.toHaveBeenCalled();
        expect(f.sent.some(event => event.type === "RUN_FINISHED")).toEqual(false);
    });
});
describe("live pending adjustments", () => {
    it.each([true, false])("broadcasts a scoped queue update before checkpoint only when history committed=%s", async committed => {
        session("conversation", "work"); running(true);
        const f = await bridge();
        const ack = await f.run();
        wire.pending.mockReturnValue([{ id: "supplement", rawContent: "More details", adjustRunId: ack.runId }]);
        wire.commitInsertion.mockReturnValueOnce(committed
            ? { ok: true, userMessage: { id: "supplement" }, remainingQueue: [] }
            : { ok: false, error: "write-failed" });
        await agentOptions().pollRunAdjustments();
        const notice = [IPC.CHATS_CHANGED, { runInsertionSessionId: "conversation" }];
        const notices = () => f.sender.send.mock.calls.filter(([channel]) => channel === IPC.CHATS_CHANGED);
        expect(notices()).toEqual(committed ? [notice] : []);
        if (committed) agentOptions().onRunInsertionsCheckpointed();
        expect(notices()).toEqual(committed ? [notice, notice] : []);
        expect(f.module.hasActiveConversationRun()).toBe(true);
        await f.cancel(ack.runId);
        await f.idle();
    });
    it("rejects malformed, missing, idle and Chat targets without marking messages", async () => {
        const f = await bridge();
        for (const payload of [null, { sessionId: "", messageId: "pending" }])
            expect(await f.adjust(payload)).toEqual({ ok: false, error: "invalid-payload" });
        expect(await f.adjust({ sessionId: "missing-session", messageId: "pending" })).toEqual({ ok: false, error: "session-not-found" });
        session("project", "work");
        wire.pending.mockReturnValue([{ id: "pending", rawContent: "Queued", visibleContent: "Queued", enqueuedAt: 12 }]);
        expect(await f.adjust({ sessionId: "project", messageId: "pending" })).toEqual({ ok: false, error: "no-active-run", queue: [expect.objectContaining({ id: "pending" })] });
        session();
        wire.registerRun.mockReturnValue(true);
    wire.getRunStatus.mockReset();
    wire.replaceTail.mockImplementation((id, start, tail) => {
        const old = wire.sessions.get(id);
        const next = { ...old, messages: [...old.messages.slice(0, start), ...tail] };
        wire.sessions.set(id, next);
        return next;
    });
    wire.pending.mockReturnValue([]);
        running();
        await f.run();
        expect(await f.adjust({ sessionId: "conversation", messageId: "pending" })).toEqual({ ok: false, error: "no-safe-next-step", queue: [] });
        expect(wire.mark).not.toHaveBeenCalled();
    });
    it("marks the trusted Work run and resets its remaining marks at settlement", async () => {
        session("project", "work");
        running(true);
        const f = await bridge();
        const ack = await f.run("project");
        wire.mark.mockReturnValue({ ok: true, queue: [{ id: "pending", adjustRunId: ack.runId }] });
        expect(await f.adjust({ sessionId: "project", messageId: "pending" })).toEqual({ ok: true, queue: [expect.objectContaining({ id: "pending", adjustRunId: ack.runId })] });
        expect(wire.mark).toHaveBeenCalledWith("project", "pending", ack.runId);
        await f.cancel(ack.runId);
        await f.idle();
        expect(wire.reset).toHaveBeenCalledWith("project", ack.runId);
    });
});
it("resets Work adjustment marks on both natural settlement and failed construction", async () => {
    session("project", "work");
    const build = vi.fn().mockResolvedValueOnce(built()).mockRejectedValueOnce(new Error("Work options unavailable"));
    const f = await bridge({ build });
    const completed = await f.run("project");
    await f.idle();
    expect(wire.reset).toHaveBeenCalledWith("project", completed.runId);
    wire.reset.mockClear();
    await expect(f.run("project")).rejects.toThrow("Work options unavailable");
    expect(wire.reset).toHaveBeenCalled();
    expect(f.module.hasActiveConversationRun()).toEqual(false);
});
describe("takeover regression (ChatPage B3/B4)", () => {
    const cancelled = { status: "cancelled", reason: "user_cancelled", externalEffectsMayContinue: true };
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-11-15T00:00:00Z"));
    });
    afterEach(() => vi.useRealTimers());

    it("rejects a missing or foreign takeover ID exactly without dispatch or transcript writes", async () => {
        session("conversation", "chat", [user("input")]);
        running();
        const f = await bridge();
        const first = await f.run("conversation", { userTurnId: "input" });
        const original = agentOptions();
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root);
        const before = (await store.read("conversation")).entries;
        const eventsBefore = [...f.sent];
        for (const patch of [{}, { takeoverFromRunId: "foreign-run" }]) {
            let outcome = "pending";
            const request = f.run("conversation", { userTurnId: "input", ...patch });
            const observed = request.then(() => { outcome = "accepted"; }, () => { outcome = "rejected"; });
            await vi.advanceTimersByTimeAsync(0);
            expect(outcome).toEqual("rejected");
            await expect(request).rejects.toMatchObject({ message: `SESSION_RUN_ACTIVE:${first.runId}` });
            await observed;
            expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(first.runId);
            expect(f.module.hasActiveConversationRun()).toEqual(true);
            expect(original.signal.aborted).toEqual(false);
            expect(wire.run).toHaveBeenCalledTimes(1);
            expect(f.build).toHaveBeenCalledTimes(1);
            expect(f.sent).toEqual(eventsBefore);
            expect((await store.read("conversation")).entries).toEqual(before);
            expect(wire.reset.mock.calls).toEqual([]);
        }
    });

    it("settles the old owner before replacement execution and isolates late terminal and cancel from its assistant", async () => {
        session("conversation", "chat", [user("input"), { ...answer("old-answer", ""), answersUserMessageId: "input" }]);
        running();
        const f = await bridge();
        const first = await f.run("conversation", { userTurnId: "input", assistantTurnId: "old-answer" });
        const original = agentOptions(), oldStream = wire.subscriptions[0];
        const order: string[] = [];
        wire.reset.mockImplementation(() => { order.push("old-settled"); return { ok: true, reset: 0 }; });
        f.build.prepareTranscript = async () => { order.push("new-prepare"); };
        wire.run.mockImplementation(() => order.push("new-start"));
        let accepted = false;
        session("conversation", "chat", [user("input"), { ...answer("new-answer", ""), answersUserMessageId: "input" }]);
        const takeover = f.run("conversation", { takeoverFromRunId: first.runId, userTurnId: "input", assistantTurnId: "new-answer" })
            .then((ack: any) => { accepted = true; return ack; });
        await vi.advanceTimersByTimeAsync(0);
        expect(original.signal.aborted).toEqual(true);
        expect(order).toEqual([]);
        expect(accepted).toEqual(false);
        expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(first.runId);
        expect(wire.run).toHaveBeenCalledTimes(1);
        oldStream.next({ type: "RUN_FINISHED", runId: first.runId, result: cancelled });
        await vi.advanceTimersByTimeAsync(0);
        expect(terminals(f.sent)).toEqual([]);
        expect(order).toEqual([]);
        oldStream.complete();
        const second = await takeover, replacement = agentOptions();
        expect(order).toEqual(["old-settled", "new-prepare", "new-start"]);
        expect(terminals(f.sent)).toEqual([{ type: "RUN_FINISHED", runId: first.runId, result: cancelled }]);
        const { readTranscriptSinkBinding } = await import("../../agent/loop/transcript-sink");
        expect(readTranscriptSinkBinding(replacement.transcriptSink)).toEqual({ conversationId: "conversation", runId: second.runId, assistantTurnId: "new-answer" });
        await replacement.transcriptSink.appendAssistant({ message: { role: "assistant", content: "Replacement answer" } });
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root);
        const before = (await store.read("conversation")).entries;
        expect(before.filter(entry => entry.kind === "assistant").map(entry => ({ runId: entry.runId, turnId: entry.turnId, content: entry.payload.content })))
            .toEqual([{ runId: second.runId, turnId: "new-answer", content: "Replacement answer" }]);
        const eventsBefore = [...f.sent];
        await f.cancel(first.runId);
        oldStream.next({ type: "RUN_FINISHED", runId: first.runId, result: { status: "success", externalEffectsMayContinue: false } });
        oldStream.complete();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(second.runId);
        expect(f.module.isActiveConversationRun("conversation", second.runId)).toEqual(true);
        expect(replacement.signal.aborted).toEqual(false);
        expect(f.sent).toEqual(eventsBefore);
        expect((await store.read("conversation")).entries).toEqual(before);
        expect(wire.run).toHaveBeenCalledTimes(2);
        expect(f.build).toHaveBeenCalledTimes(2);
        expect(f.effects).not.toHaveBeenCalled();
        expect(wire.reset.mock.calls).toEqual([["conversation", first.runId]]);
    });

    it("keeps conversation B ownership, events and targeted cancellation independent while A takes over", async () => {
        session("a", "chat", [user("a-input")]);
        session("b", "chat", [user("b-input")]);
        running();
        const f = await bridge();
        const a = await f.run("a", { userTurnId: "a-input" }), aOptions = agentOptions(), aStream = wire.subscriptions[0];
        const b = await f.run("b", { userTurnId: "b-input" }), bOptions = agentOptions(), bStream = wire.subscriptions[1];
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root);
        const bBefore = (await store.read("b")).entries;
        const bEvents = f.sent.filter(event => event.runId === b.runId);
        const takeover = f.run("a", { takeoverFromRunId: a.runId, userTurnId: "a-input" });
        await vi.advanceTimersByTimeAsync(0);
        expect(aOptions.signal.aborted).toEqual(true);
        expect(bOptions.signal.aborted).toEqual(false);
        expect(f.module.__getSessionActiveRunForTest("b")).toEqual(b.runId);
        expect(f.module.isActiveConversationRun("b", b.runId)).toEqual(true);
        expect(f.sent.filter(event => event.runId === b.runId)).toEqual(bEvents);
        const bPacket = { type: "CUSTOM", name: "fixture.progress", value: { step: 1 }, runId: b.runId };
        bStream.next(bPacket);
        expect(f.sent.filter(event => event.runId === b.runId)).toEqual([...bEvents, bPacket]);
        await f.cancel(b.runId);
        expect(bOptions.signal.aborted).toEqual(true);
        bStream.next({ type: "RUN_FINISHED", runId: b.runId, result: cancelled });
        bStream.complete();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.module.__getSessionActiveRunForTest("b")).toEqual(undefined);
        expect(f.module.__getSessionActiveRunForTest("a")).toEqual(a.runId);
        expect(f.module.hasActiveConversationRun()).toEqual(true);
        aStream.next({ type: "RUN_FINISHED", runId: a.runId, result: cancelled });
        aStream.complete();
        const replacement = await takeover, replacementOptions = agentOptions();
        await f.cancel(a.runId);
        await f.cancel(b.runId);
        expect(replacementOptions.signal.aborted).toEqual(false);
        expect(f.module.__getSessionActiveRunForTest("a")).toEqual(replacement.runId);
        expect(f.module.__getSessionActiveRunForTest("b")).toEqual(undefined);
        expect(f.sent.filter(event => event.runId === b.runId)).toEqual([
            ...bEvents, bPacket, { type: "RUN_FINISHED", runId: b.runId, result: cancelled },
        ]);
        expect(terminals(f.sent)).toEqual([
            { type: "RUN_FINISHED", runId: b.runId, result: cancelled },
            { type: "RUN_FINISHED", runId: a.runId, result: cancelled },
        ]);
        expect((await store.read("b")).entries).toEqual(bBefore);
        expect(wire.run.mock.calls.map(([options]) => options.runId)).toEqual([a.runId, b.runId, replacement.runId]);
        expect(f.build).toHaveBeenCalledTimes(3);
        expect(wire.reset.mock.calls).toEqual([["b", b.runId], ["a", a.runId]]);
        expect(f.effects).not.toHaveBeenCalled();
    });

    it.each([
        { settlementMs: 9_999, succeeds: true, label: "one millisecond before the deadline" },
        { settlementMs: 10_000, succeeds: true, label: "at the deadline with settlement queued first" },
        { settlementMs: 10_001, succeeds: false, label: "one millisecond after the deadline" },
        { settlementMs: null, succeeds: false, label: "never" },
    ])("uses the default two 5000ms waits when the old run settles $label", async ({ settlementMs, succeeds }) => {
        session("conversation", "chat", [user("input")]);
        running();
        const f = await bridge();
        const first = await f.run("conversation", { userTurnId: "input" }), original = agentOptions(), oldStream = wire.subscriptions[0];
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root);
        const before = (await store.read("conversation")).entries;
        // Register first to make the exact-deadline ordering deterministic.
        if (settlementMs !== null) setTimeout(() => {
            oldStream.next({ type: "RUN_FINISHED", runId: first.runId, result: cancelled });
            oldStream.complete();
        }, settlementMs);
        let outcome = "pending";
        const takeover = f.run("conversation", { takeoverFromRunId: first.runId, userTurnId: "input" });
        const observed = takeover.then(() => { outcome = "accepted"; }, () => { outcome = "rejected"; });
        await vi.advanceTimersByTimeAsync(0);
        expect(original.signal.aborted).toEqual(true);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(outcome).toEqual("pending");
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toEqual("pending");
        expect(wire.run).toHaveBeenCalledTimes(1);
        expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(first.runId);
        await vi.advanceTimersByTimeAsync(4_998);
        expect(outcome).toEqual("pending");
        if (succeeds) {
            await vi.advanceTimersByTimeAsync(settlementMs! - 9_998);
            const replacement = await takeover;
            await observed;
            expect(outcome).toEqual("accepted");
            expect(replacement).toEqual({ success: true, runId: agentOptions().runId });
            expect(wire.run.mock.calls.map(([options]) => options.runId)).toEqual([first.runId, replacement.runId]);
            expect(agentOptions().signal.aborted).toEqual(false);
            expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(replacement.runId);
            expect(f.module.hasActiveConversationRun()).toEqual(true);
            expect(f.module.__hasActiveRunForTest(first.runId)).toEqual(false);
            wire.subscriptions[1].next({ type: "RUN_FINISHED", runId: replacement.runId, result: cancelled });
            wire.subscriptions[1].complete();
            await vi.advanceTimersByTimeAsync(0);
            expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(undefined);
            expect(f.module.hasActiveConversationRun()).toEqual(false);
        } else {
            await vi.advanceTimersByTimeAsync(1);
            expect(outcome).toEqual("pending");
            await vi.advanceTimersByTimeAsync(1);
            expect(outcome).toEqual("rejected");
            await expect(takeover).rejects.toMatchObject({ message: `SESSION_RUN_TAKEOVER_STUCK:${first.runId}` });
            await observed;
            expect(wire.run).toHaveBeenCalledTimes(1);
            expect(f.build).toHaveBeenCalledTimes(1);
            expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(first.runId);
            expect(f.module.__hasActiveRunForTest(first.runId)).toEqual(true);
            expect(f.module.isActiveConversationRun("conversation", first.runId)).toEqual(false);
            expect(f.module.hasActiveConversationRun()).toEqual(true);
            expect(f.sent).toEqual([{ type: "RUN_STARTED", runId: first.runId }]);
            expect(wire.reset.mock.calls).toEqual([]);
            expect((await store.read("conversation")).entries).toEqual(before);
            // STUCK keeps the incumbent whose cancel was requested but not yet settled; only its real settlement
            // releases the guard, and the session then accepts a new submission.
            if (settlementMs !== null) await vi.advanceTimersByTimeAsync(1);
            else {
                oldStream.next({ type: "RUN_FINISHED", runId: first.runId, result: cancelled });
                oldStream.complete();
                await vi.advanceTimersByTimeAsync(0);
            }
            expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(undefined);
            expect(f.module.hasActiveConversationRun()).toEqual(false);
            expect(wire.run).toHaveBeenCalledTimes(1);
            expect(wire.reset.mock.calls).toEqual([["conversation", first.runId]]);
            const resubmitted = await f.run("conversation", { userTurnId: "input" });
            expect(resubmitted).toEqual({ success: true, runId: agentOptions().runId });
            expect(wire.run.mock.calls.map(([options]) => options.runId)).toEqual([first.runId, resubmitted.runId]);
            expect(f.module.__getSessionActiveRunForTest("conversation")).toEqual(resubmitted.runId);
            wire.subscriptions[1].next({ type: "RUN_FINISHED", runId: resubmitted.runId, result: cancelled });
            wire.subscriptions[1].complete();
            await vi.advanceTimersByTimeAsync(0);
        }
        expect(f.effects).not.toHaveBeenCalled();
        expect((await store.read("conversation")).entries).toEqual(before);
    });
});

describe("transcript ownership and Work read evidence", () => {
    it.each(["transcript", "renderer"])("commits users while honoring the %s context source", async (source) => {
        vi.stubEnv("FIREFLY_TRANSCRIPT_CONTEXT_SOURCE", source);
        session("conversation", "chat", [user("old-user", "Earlier question"), answer("old-answer", "Earlier response"), user("input", question, 3)]);
        const f = await bridge();
        await f.run("conversation", { userTurnId: "input", useTranscriptContext: true });
        await f.idle();
        expect(f.build.mock.calls[0][0].useTranscriptContext).toEqual(source === "transcript");
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const entries = (await getConversationTranscriptStore(wire.root).read("conversation")).entries;
        expect(entries.some(entry => entry.kind === "backfill_boundary")).toEqual(true);
        expect(entries.some(entry => entry.kind === "user" && entry.turnId === "input")).toEqual(true);
        if (source === "transcript")
            expect(entries.some(entry => entry.kind === "assistant" && entry.payload.content === "Earlier response")).toEqual(true);
    });
    it("does not inject transcript context or sinks for calls without userTurnId", async () => {
        session();
        const f = await bridge();
        await f.run("conversation", { useTranscriptContext: true });
        await f.idle();
        expect(f.build.mock.calls[0][0].useTranscriptContext).toEqual(false);
        expect(wire.run).toHaveBeenCalled();
        expect(agentOptions().transcriptSink).toBeUndefined();
    });
    it("blocks model construction if the requested user cannot be committed", async () => {
        session("conversation", "chat", [user("known-user", "Earlier question")]);
        const f = await bridge();
        await expect(f.run("conversation", { userTurnId: "absent-turn" })).rejects.toThrow("TRANSCRIPT_USER_TURN_NOT_FOUND");
        expect(f.build).not.toHaveBeenCalled();
        expect(wire.run).not.toHaveBeenCalled();
    });
    it("retains both transcript and dispatch recovery context", async () => {
        session("conversation", "chat", [user("input")]);
        const f = await bridge({ build: async () => built({ recoveryContext: "Transcript: unconfirmed external effect" }) });
        await f.run("conversation", { userTurnId: "input", recoveryContext: "Dispatch: resumed channel state" });
        await f.idle();
        expect(agentOptions().recoveryContext).toContain("Transcript: unconfirmed external effect");
        expect(agentOptions().recoveryContext).toContain("Dispatch: resumed channel state");
    });
    it.each(["chat", "work", "code"])("materializes the next %s request from canonical history", async (mode) => {
        session("conversation", mode, [user("turn-alpha", "First question")]);
        let materialize = async (): Promise<any[]> => [];
        const f = await bridge({ build: async () => built({ messages: await materialize() }) });
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const { buildModelContext, resolveTranscriptRetainTokens } = await import("../../agent/loop/conversation-transcript-context");
        materialize = async () => (await buildModelContext({ store: getConversationTranscriptStore(wire.root), conversationId: "conversation", retainTokens: resolveTranscriptRetainTokens(256000), runReader: { get: () => null } })).messages;
        await f.run("conversation", { userTurnId: "turn-alpha" });
        await f.idle();
        const sink = agentOptions().transcriptSink;
        expect(sink).toBeDefined();
        const assistantEntryId = await sink.appendAssistant({ message: { role: "assistant", content: "First response", ...(mode === "chat" ? {} : { toolCalls: [{ id: "read-route", name: "read_file", arguments: '{"path":"routes.md"}' }] }) } });
        if (mode !== "chat")
            await sink.appendToolResult({ assistantEntryId, message: { role: "tool", toolCallId: "read-route", name: "read_file", content: "Route file contents" }, outcome: "success" });
        session("conversation", mode, [user("turn-alpha", "First question"), answer("cached-alpha", "First response"), user("turn-beta", "Second question", 3)]);
        await f.run("conversation", { userTurnId: "turn-beta" });
        await f.idle();
        const messages = agentOptions().messages;
        expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "user", content: "First question" }), expect.objectContaining({ role: "assistant", content: "First response" }), expect.objectContaining({ role: "user", content: "Second question" })]));
        if (mode !== "chat")
            expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "tool", toolCallId: "read-route", content: "Route file contents" })]));
        expect(agentOptions().executionMode).toEqual(mode === "chat" ? "chat" : "work");
    });
    it("keeps Chat history continuous across plain, tool-using and plain rounds", async () => {
        session("conversation", "chat", [user("turn-one", "Question one")]);
        let materialize = async (): Promise<any[]> => [];
        const f = await bridge({ build: async () => built({ messages: await materialize() }) });
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const { buildModelContext, resolveTranscriptRetainTokens } = await import("../../agent/loop/conversation-transcript-context");
        materialize = async () => (await buildModelContext({ store: getConversationTranscriptStore(wire.root), conversationId: "conversation", retainTokens: resolveTranscriptRetainTokens(256000), runReader: { get: () => null } })).messages;
        await f.run("conversation", { userTurnId: "turn-one" });
        await f.idle();
        expect(agentOptions().transcriptSink).toBeDefined();
        await agentOptions().transcriptSink.appendAssistant({ message: { role: "assistant", content: "Answer one" } });
        session("conversation", "chat", [user("turn-one", "Question one"), answer("cached-one", "Answer one"), user("turn-two", "Question two", 3)]);
        await f.run("conversation", { userTurnId: "turn-two" });
        await f.idle();
        const sink = agentOptions().transcriptSink;
        expect(sink).toBeDefined();
        const assistantEntryId = await sink.appendAssistant({ message: { role: "assistant", content: "Answer two", toolCalls: [{ id: "route-call", name: "read_file", arguments: '{"path":"routes.md"}' }] } });
        await sink.appendToolResult({ assistantEntryId, message: { role: "tool", toolCallId: "route-call", name: "read_file", content: "A route result" }, outcome: "success" });
        session("conversation", "chat", [user("turn-one", "Question one"), answer("cached-one", "Answer one"), user("turn-two", "Question two", 3), answer("cached-two", "Answer two", 4), user("turn-three", "Question three", 5)]);
        await f.run("conversation", { userTurnId: "turn-three" });
        await f.idle();
        expect(agentOptions().messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: "user", content: "Question one" }), expect.objectContaining({ role: "assistant", content: "Answer one" }), expect.objectContaining({ role: "user", content: "Question two" }), expect.objectContaining({ role: "assistant", content: "Answer two" }), expect.objectContaining({ role: "tool", toolCallId: "route-call", content: "A route result" }), expect.objectContaining({ role: "user", content: "Question three" })]));
    });
    it.each([["work", false], ["work", true], ["code", false], ["code", true]] as const)("validates %s Main-owned file version changed=%s", async (mode, changed) => {
        const file = join(wire.root, "required.txt");
        fs.writeFileSync(file, "Original document");
        const { inspectWorkReadFile } = await import("../sessions/work-read-scope");
        const scope = inspectWorkReadFile(file);
        if (changed)
            fs.writeFileSync(file, "New document version");
        session("conversation", mode, [{ ...user("input"), attachments: [{ kind: "document", name: "required.txt", filePath: file, status: "pending", readScope: scope }] }]);
        const f = await bridge();
        if (changed) {
            await expect(f.run("conversation", { userTurnId: "input" })).rejects.toThrow("WORK_READ_SCOPE_CHANGED");
            expect(f.build).not.toHaveBeenCalled();
            expect(wire.run).not.toHaveBeenCalled();
        }
        else {
            await f.run("conversation", { userTurnId: "input" });
            await f.idle();
            expect(f.build).toHaveBeenCalledWith(expect.objectContaining({ workDocuments: [expect.objectContaining({ path: scope.path, requiredEndLine: scope.endLine })] }));
            expect(wire.run).toHaveBeenCalledWith(expect.objectContaining({ workReadScopes: [scope] }));
            const evidence = f.sent.find(event => event.name === "firefly.workRead");
            expect(evidence.value.status).toEqual("missing");
            expect(f.sent.indexOf(evidence)).toBeLessThan(f.sent.findIndex(event => event.type === "RUN_FINISHED"));
        }
    });
    it("installs the controlled observer before the canonical user append", async () => {
        session("conversation", "chat", [user("fresh-user", "A fresh request", 100), { ...answer("fresh-answer", "", 101), answersUserMessageId: "fresh-user" }]);
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root), observed: string[] = [];
        let close: (() => void) | undefined;
        const build = Object.assign(async () => built(), { prepareTranscript: async () => { close = store.observeMutations("conversation", async (kind, entry) => { if (kind === "append" && entry?.kind === "user")
                observed.push(entry.payload.text); }); } });
        const f = await bridge({ build });
        try {
            await f.run("conversation", { userTurnId: "fresh-user", assistantTurnId: "fresh-answer" });
            await f.idle();
            expect(observed).toEqual(["A fresh request"]);
        }
        finally {
            close?.();
        }
    });
    it("denies unauthorized Main admission before preparation or canonical writes", async () => {
        session("conversation", "chat", [user("input")]);
        const prepareTranscript = vi.fn(), build = Object.assign(vi.fn(), { prepareTranscript });
        const f = await bridge({ build, memory: { authorizeRun: () => { throw new Error("MEMORY_DESKTOP_SESSION_DENIED"); }, afterTranscript: vi.fn() } });
        await expect(f.run("conversation", { userTurnId: "input", assistantTurnId: "output" })).rejects.toThrow("MEMORY_DESKTOP_SESSION_DENIED");
        expect(prepareTranscript).not.toHaveBeenCalled();
        expect(build).not.toHaveBeenCalled();
        expect(f.module.hasActiveConversationRun()).toEqual(false);
    });
    it.each(["denied", "revoked"])("does not read Work bytes for a %s attachment grant", async (state) => {
        const file = join(wire.root, "private-document.txt");
        fs.writeFileSync(file, "Original document");
        const { inspectWorkReadFile } = await import("../sessions/work-read-scope");
        const scope = inspectWorkReadFile(file);
        fs.writeFileSync(file, "Changed document");
        const current = session("conversation", "work", [{ ...user("input", "Read this document"), attachments: [{ kind: "document", name: "private-document.txt", filePath: file, status: "pending", readScope: scope }] }, { ...answer("output", ""), answersUserMessageId: "input" }]);
        const { createMainAttachmentProjectionAuthority } = await import("../../memory/context/main-attachment-projection");
        const authority = createMainAttachmentProjectionAuthority();
        const grant = authority.issue({ sessionId: "conversation", userTurnId: "input", userRevision: 1, userText: "Read this document", attachments: current.messages[0].attachments, assertCurrent() { } });
        const f = await bridge({ memory: { usesCanonicalUserContent: true, authorizeRun: () => ({ signal: new AbortController().signal, release() { } }), afterTranscript: async () => undefined, prepareAttachmentGrant: async () => { if (state === "denied")
                    throw new Error("MEMORY_ATTACHMENT_DENIED"); authority.revokeTurn("conversation", "input"); return grant; } } });
        expect(wire.reads.filter(value => value === file)).toHaveLength(1);
        wire.reads = [];
        await expect(f.run("conversation", { userTurnId: "input", assistantTurnId: "output" })).rejects.toThrow("MEMORY_ATTACHMENT_DENIED");
        expect(wire.reads.filter(value => value === file)).toHaveLength(0);
        expect(f.build).not.toHaveBeenCalled();
        expect(wire.run).not.toHaveBeenCalled();
    });
    it.each([[undefined, "transcript"], ["renderer", "renderer"], ["unknown-setting", "transcript"]])("selects a safe context source for %s", async (input, expected) => {
        const { resolveTranscriptContextSource } = await import("./agui-bridge");
        expect(resolveTranscriptContextSource(input)).toEqual(expected);
    });
});
describe("history index ownership", () => {
    it.each([false, true].flatMap(controlled => [[controlled, "success", false], [controlled, "success", true], [controlled, "cancelled", false], [controlled, "timeout", false], [controlled, "runtime_error", false]]))("indexes ordinary success only: controlled=%s status=%s bare=%s", async (controlled, status, bare) => {
        session("conversation", "chat", [user("input"), { ...answer("output", ""), answersUserMessageId: "input" }]);
        wire.omitTerminal = Boolean(bare);
        wire.terminal = { status, externalEffectsMayContinue: status !== "success" };
        const { controlledSettlement } = await import("../../agent/runtime/controlled-responses");
        wire.run.mockImplementationOnce(options => { if (controlled) {
            const settlement = controlledSettlement(options.transcriptSink), result = status === "success" ? "success" : "interrupted";
            expect(settlement.reserve(result)).toEqual(true);
            expect(settlement.confirm(result)).toEqual(true);
        } });
        const f = await bridge({ build: async () => built(controlled ? { controlledResponses: vi.fn() } : {}) });
        await f.run("conversation", { userTurnId: "input", assistantTurnId: "output" });
        await f.idle();
        const { indexConversationTurn } = await import("../../agent/tools/history-tools");
        if (status === "success") {
            expect(f.effects).toHaveBeenCalledTimes(1);
            expect(f.sender.send).toHaveBeenCalledWith(IPC.AGUI_EVENT, expect.objectContaining({ type: "RUN_FINISHED", result: { status: "success", externalEffectsMayContinue: false } }));
        }
        else
            expect(f.effects).not.toHaveBeenCalled();
        if (!controlled && status === "success")
            expect(indexConversationTurn).toHaveBeenCalledExactlyOnceWith("conversation", question, "A helpful response");
        else
            expect(indexConversationTurn).not.toHaveBeenCalled();
    });
    it.each([true, false])("honors the memory owner's retirement decision %s", async (retires) => {
        session("conversation", "chat", [user("input"), { ...answer("output", ""), answersUserMessageId: "input" }]);
        wire.terminal = { status: "success", externalEffectsMayContinue: false };
        const f = await bridge({ memory: { authorizeRun: () => undefined, afterTranscript: async () => undefined, ...(retires ? { retiresLegacyHistoryIndex: true } : {}) } });
        await f.run("conversation", { userTurnId: "input", assistantTurnId: "output" });
        await f.idle();
        const { indexConversationTurn } = await import("../../agent/tools/history-tools");
        if (retires)
            expect(indexConversationTurn).not.toHaveBeenCalled();
        else
            expect(indexConversationTurn).toHaveBeenCalledExactlyOnceWith("conversation", question, "A helpful response");
    });
});


describe("run lifetime is independent of the visible page",()=>{
 it.each(['switch','navigation','destroyed','cancel','delete'] as const)('%s keeps the run alive unless explicitly cancelled or deleted',async kind=>{
  session('conversation','chat',[user('u'),{...answer('a',''),answersUserMessageId:'u'}]);running(true);
  let host:any;
  const targets=createActiveChatTargetRegistry();
  const memory=createMainDesktopMemory({enabled:true,getChatWindow:()=>host,targets,getSession:id=>wire.sessions.get(id),listSessionIds:()=>[...wire.sessions.keys()],isControlledSession:()=>true,store:{} as any,openBackend:async()=>{throw Error('BACKEND_MUST_STAY_CLOSED')}})!;
  let accepted:ReturnType<typeof memory.authorizeRun>;
  const authorizeRun=vi.fn((event:any,id:string)=>accepted=memory.authorizeRun(event,id));
  const prepareAttachmentGrant=vi.fn(async(_event:any,_id:string,input:{userTurnId:string;authorization?:object})=>{
   expect(input).toEqual({userTurnId:'u',authorization:accepted});return undefined;
  });
  const f=await bridge({memory:{...memory,authorizeRun,prepareAttachmentGrant}});
  host={webContents:f.sender,isDestroyed:()=>false};
  targets.setActive({sender:f.sender as any,sessionId:'conversation',mode:'chat',rendererTargetId:'page-a'});
  try{
   const ack=await f.run('conversation',{userTurnId:'u',assistantTurnId:'a'});
   await vi.waitFor(()=>expect(wire.run).toHaveBeenCalledTimes(1));expect(authorizeRun).toHaveBeenCalledTimes(1);expect(prepareAttachmentGrant).toHaveBeenCalledTimes(1);
   if(kind==='switch'){session('other');targets.setActive({sender:f.sender as any,sessionId:'other',mode:'chat',rendererTargetId:'page-b'});memory.refresh()}
   if(kind==='navigation'||kind==='destroyed')f.sender.emit(kind==='navigation'?'did-start-navigation':'destroyed',{},'synthetic://next',false,true);
   if(kind==='cancel')await f.cancel(ack.runId);
   if(kind==='delete')targets.notifySessionDeleted('conversation');
   const cancelled=kind==='cancel'||kind==='delete';expect(agentOptions().signal.aborted).toBe(cancelled);
   if(!cancelled){expect(f.module.isActiveConversationRun('conversation',ack.runId)).toBe(true);const subscriber=wire.subscriptions[0];subscriber.next({type:'RUN_FINISHED',runId:ack.runId,result:{status:'success',externalEffectsMayContinue:false}});subscriber.complete()}
   await f.idle();
   expect(terminals(f.sent)).toEqual([{type:'RUN_FINISHED',runId:ack.runId,result:cancelled?{status:'cancelled',reason:'user_cancelled',externalEffectsMayContinue:true}:{status:'success',externalEffectsMayContinue:false}}]);
   if(cancelled)expect(f.effects).not.toHaveBeenCalled();else expect(f.effects).toHaveBeenCalledTimes(1);
   expect(memory.sContext.isControlledSession('conversation')).toBe(false);
  }finally{await memory.close();targets.dispose()}
 });
});


describe("ordinary Code Main display admission",()=>{
  it.each(["no_change","same_root_rebind","same_root_aba"] as const)("binds the original Main project identity before async build-options: %s",async variant=>{
    const sessionRecord=session("conversation","code",[user("input"),{...answer("output",""),answersUserMessageId:"input"}]);
    sessionRecord.workspaceBinding={...sessionRecord.workspaceBinding,bindingId:"origin-a"};
    const {observePermissionRegistration}=await import("../../base/status/observed-permission-generation");
    const scope=observePermissionRegistration({handle:()=>{},removeHandler:()=>{},dispose:()=>{},on:()=>{}} as never,()=>"full");
    scope.handle(IPC.PERMISSION_SET_LEVEL,()=>({ok:true,level:"full"}));
    const {activateObservedCodeRuntime}=await import("../../agent/loop/observed-code-runtime");
    const start=deferred(),resume=deferred(),f=await bridge({taskRevisionMode:"code",build:async()=>{start.resolve();await resume.promise;return built();}});
    function freezePure(options:any){const input={...options,toolContext:{userQuery:"",runId:options.runId,conversationId:"conversation"}};
      activateObservedCodeRuntime(input,options.signal,()=>true)?.end();}
    wire.run.mockImplementationOnce(freezePure);
    wire.terminal={status:"success",externalEffectsMayContinue:false};
    try{
      const running=f.run("conversation",{userTurnId:"input",assistantTurnId:"output"});
      await start.promise;
      if(variant!=="no_change")wire.sessions.set("conversation",{...sessionRecord,workspaceBinding:{...sessionRecord.workspaceBinding,bindingId:"replacement-b"}});
      if(variant==="same_root_aba")wire.sessions.set("conversation",{...sessionRecord,workspaceBinding:{...sessionRecord.workspaceBinding,bindingId:"replacement-c"}});
      resume.resolve();const ack=await running;await f.idle();
      expect(ack.observedCodeTurn).toBe(true);
      expect(terminals(f.sent).at(-1)?.observedCode?.observation).toEqual(variant==="no_change"?{work:"analysis",verification:{}}:{work:"unknown",verification:"unavailable"});
      if(variant!=="no_change"){
        wire.run.mockImplementationOnce(freezePure);
        await f.run("conversation",{userTurnId:"input",assistantTurnId:"output"});await f.idle();
        expect(terminals(f.sent).at(-1)?.observedCode?.observation).toEqual({work:"analysis",verification:{}});
      }
    }finally{resume.resolve();scope.dispose()}
  });
  it.each(["code","work"] as const)("only real registered foreground Code owns a neutral report and ignores provider/request values: %s",async mode=>{
    session("conversation",mode,[user("input"),{...answer("output",""),answersUserMessageId:"input"}]);running();
    const f=await bridge({taskRevisionMode:mode});
    const ack=await f.run("conversation",{userTurnId:"input",assistantTurnId:"output",observedCodeTurn:true});
    expect(ack.observedCodeTurn).toBe(mode==="code"?true:undefined);
    const subscriber=wire.subscriptions.at(-1);
    subscriber.next({type:"RUN_FINISHED",threadId:"thread-supplier",runId:ack.runId,result:{status:"success",externalEffectsMayContinue:false},
      observedCode:{observation:{work:"changed",verification:{test:"exited_zero"}}}});
    subscriber.complete();await f.idle();
    const end=terminals(f.sent).at(-1);expect(end.result.status).toBe("success");
    if(mode==="code")expect(end.observedCode).toEqual({sessionId:"conversation",assistantTurnId:"output",runId:ack.runId,observation:{work:"unknown",verification:"unavailable"}});
    else expect(end.observedCode).toBeUndefined();
  });
  it("completing a real admitted IPC subscription without the terminal packet stays neutral and does not commit the candidate as successful work", async()=>{
    session("conversation","code",[user("input"),{...answer("output",""),answersUserMessageId:"input"}]);running();
    const f=await bridge({taskRevisionMode:"code"}), ack=await f.run("conversation",{userTurnId:"input",assistantTurnId:"output"});
    expect(ack.observedCodeTurn).toBe(true);
    const sub=wire.subscriptions.at(-1);
    sub.next({type:"TEXT_MESSAGE_START",runId:ack.runId,messageId:"m"});sub.next({type:"TEXT_MESSAGE_CONTENT",runId:ack.runId,messageId:"m",delta:"draft"});sub.next({type:"TEXT_MESSAGE_END",runId:ack.runId,messageId:"m"});sub.complete();await f.idle();
    expect(terminals(f.sent).at(-1)?.observedCode?.observation).toEqual({work:"unknown",verification:"unavailable"});
    expect(wire.terminalWrites.mock.calls.at(-1)?.[1]).toMatchObject({content:"",runSnapshot:{terminalStatus:"success"},runActivity:{observedCode:{work:"unknown",verification:"unavailable"}}});
  });
});
describe("local Code review run binding", () => {
  it("exposes only the active Code binding and retires the review without stopping the Code run", async () => {
    session("conversation", "code");
    running();
    const f = await bridge({ taskRevisionMode: "code" });
    const { sessionRunOwners } = await import("./session-run-owners");
    const { activeChatTargetRegistry } = await import("../../platform/interaction/active-chat-target");
    const ack = await f.run();
    const review = sessionRunOwners.get("conversation")?.localCodeReview;
    expect(review?.built).toEqual({
      options: { runId: ack.runId, conversationId: "conversation", conversationMode: "code", resolvedWorkspaceRoot: wire.root },
      boundRunWorkspace: { workspaceRoot: wire.root, boundAt: 23 },
    });
    expect(review?.signal.aborted).toBe(false);
    activeChatTargetRegistry.setActive({ sender: f.sender as never, sessionId: "another", mode: "code", rendererTargetId: "desktop-frame" });
    expect(review?.signal.aborted).toBe(true);
    expect(agentOptions().signal.aborted).toBe(false);
    const subscriber = wire.subscriptions[0];
    subscriber.next({ type: "RUN_FINISHED", runId: ack.runId, result: { status: "success", externalEffectsMayContinue: false } });
    subscriber.complete();
    await f.idle();
    expect(sessionRunOwners.get("conversation")).toBeUndefined();
  });
});

describe("run identity admission", () => {
    it("registers the exact session and assistant identity before invoking the model", async () => {
        session(); running();
        const f = await bridge();
        wire.run.mockImplementationOnce(options => {
            expect(wire.registerRun).toHaveBeenCalledExactlyOnceWith({ profileId: "desktop-local-profile-v1", sessionId: "conversation", assistantTurnId: "assistant", runId: options.runId }, undefined, undefined);
        });
        const ack = await f.run("conversation", { assistantTurnId: "assistant" });
        expect(wire.registerRun).toHaveBeenCalledExactlyOnceWith({ profileId: "desktop-local-profile-v1", sessionId: "conversation", assistantTurnId: "assistant", runId: ack.runId }, undefined, undefined);
    });
    it("rejects a failed identity write without model execution or a retained session guard", async () => {
        session();
        const f = await bridge();
        wire.registerRun.mockImplementationOnce(() => { throw Error("DISK_FULL"); });
        await expect(f.run("conversation", { assistantTurnId: "assistant" })).rejects.toThrow("DISK_FULL");
        expect(wire.run).not.toHaveBeenCalled();
        expect(f.module.hasActiveConversationRun()).toBe(false);
        expect(f.sent).toEqual([]);
    });
});

describe("Main managed terminal timing",()=>{
 it("checkpoints visible progress immediately after a tool result before completion",async()=>{
  session("conversation","chat",[user("input"),{...answer("output",""),answersUserMessageId:"input"}]);
  wire.keepOpen=true;
  wire.events=[{type:"TEXT_MESSAGE_START",messageId:"answer"},{type:"TEXT_MESSAGE_CONTENT",delta:"visible progress"},
   {type:"TOOL_CALL_START",toolCallId:"t",toolCallName:"read_file"},
   {type:"TOOL_CALL_RESULT",toolCallId:"t",content:"visible result"}];
  const f=await bridge();
  const ack=await f.run("conversation",{userTurnId:"input",assistantTurnId:"output"});
  expect(wire.writeCheckpoint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({runId:ack.runId}),expect.objectContaining({
   id:"output",content:"visible progress",toolExecutions:[expect.objectContaining({id:"t",status:"success",result:"visible result"})],
   runSnapshot:expect.objectContaining({runId:ack.runId,status:"running"}),
  }));
  expect(wire.terminalWrites).not.toHaveBeenCalled();
 });
 it("freezes only after post-turn effects and keeps ownership until the history write completes",async()=>{
  session("conversation","chat",[user("input"),{...answer("output",""),answersUserMessageId:"input"}]);
  let release!:()=>void;const barrier=new Promise<void>(resolve=>release=resolve);
  const effects=vi.fn(async()=>{await barrier;return {sticker:"happy"}});
  wire.events=[{type:"CUSTOM",name:"firefly.round",value:{action:"start",roundId:"one"}},{type:"TEXT_MESSAGE_START",messageId:"answer"},{type:"TEXT_MESSAGE_CONTENT",delta:"[2027-03-11 09:12, Europe/Paris]visible answer"},{type:"TEXT_MESSAGE_END"}];
  wire.holdTerminal=true;const f=await bridge({effects});
  const ack=await f.run("conversation",{userTurnId:"input",assistantTurnId:"output"});
  expect(ack.mainOwnsTerminal).toBe(true);
  expect(wire.terminalWrites).not.toHaveBeenCalled();
  expect(f.module.hasActiveConversationRun()).toBe(true);
  release();await vi.waitFor(()=>expect(wire.terminalWrites).toHaveBeenCalledTimes(1));
  expect(wire.terminalWrites).toHaveBeenCalledTimes(1);
  const [identity,message]=wire.terminalWrites.mock.calls[0];
  expect(identity).toEqual({profileId:"desktop-local-profile-v1",sessionId:"conversation",assistantTurnId:"output",runId:ack.runId});
  expect(message.content).toBe("visible answer");expect(message.sticker).toBe("happy");
  expect(message.agentRounds).toEqual([{id:"one",status:"completed",startedAt:expect.any(Number),completedAt:expect.any(Number)}]);
  expect(f.module.hasActiveConversationRun()).toBe(true);
  wire.savedCallback(true);
  expect(f.module.hasActiveConversationRun()).toBe(false);
 });
 it("writes one safe partial message on observable failure without replaying the model",async()=>{
  session("conversation","chat",[user("input"),{...answer("output",""),answersUserMessageId:"input"}]);
  wire.events=[{type:"TEXT_MESSAGE_START",messageId:"answer"},{type:"TEXT_MESSAGE_CONTENT",delta:"visible partial"}];
  wire.failure=new Error("PRIVATE_SECRET_PROVIDER");const f=await bridge();
  const ack=await f.run("conversation",{userTurnId:"input",assistantTurnId:"output"});await f.idle();
  expect(wire.run).toHaveBeenCalledTimes(1);expect(wire.terminalWrites).toHaveBeenCalledTimes(1);
  const message=wire.terminalWrites.mock.calls[0][1];
  expect(message.runSnapshot).toEqual({runId:ack.runId,status:"terminal",terminalStatus:"runtime_error",updatedAt:expect.any(Number)});
  expect(message.content).toBe("");
  expect(message.processMessages.map((row:any)=>row.content)).toEqual(["E_HARNESS_FAILURE","visible partial"]);
  expect(JSON.stringify(message)).not.toContain("PRIVATE_SECRET_PROVIDER");expect(f.effects).not.toHaveBeenCalled();
 });
});

it("does not publish a persisted turn after Main rejects the write and a renderer forges a receipt", async () => {
  session("conversation", "chat", [user("input"), { ...answer("output", ""), answersUserMessageId: "input" }]);
  const { createPendingTurnLifecycle } = await import("../plugins/host/pending-turn-lifecycle");
  const publisher = { publishTurnStarted: vi.fn(), publishTurnFinished: vi.fn(), publishSchedulerFinished: vi.fn() };
  const pendingTurns = createPendingTurnLifecycle({ publisher: publisher as any, now: () => 0 });
  wire.holdTerminal = true;
  const f = await bridge({ pendingTurns });
  const ack = await f.run("conversation", { userTurnId: "input", assistantTurnId: "output" });
  await vi.waitFor(() => expect(wire.terminalWrites).toHaveBeenCalledTimes(1));
  wire.savedCallback(false);
  wire.notifications.get(IPC.AGUI_RUN_PERSISTED)({}, { runId: ack.runId, finalMessageId: "output" });
  expect(publisher.publishTurnFinished).not.toHaveBeenCalled();
  expect(pendingTurns.pendingCount()).toBe(0);
  expect(f.module.hasActiveConversationRun()).toBe(false);
});

it("forwards only public answer deltas to ttsAutoRead and excludes thinking, tool output, and candidate_text", async () => {
  session("conversation", "work", [user("input"), { ...answer("output", ""), answersUserMessageId: "input" }]);
  const ttsAutoRead = {
    startAutoReadRun: vi.fn(() => true),
    pushAutoReadDelta: vi.fn(),
    finishAutoReadRun: vi.fn(),
    abortAutoReadRun: vi.fn(),
  };
  wire.events = [
    { type: "CUSTOM", name: "firefly.candidate_text", value: { text: "candidate secret" } },
    { type: "CUSTOM", name: "firefly.process_text", value: { text: "process secret" } },
    { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "read_file" },
    { type: "TOOL_CALL_RESULT", toolCallId: "t1", content: "tool output secret" },
    { type: "TEXT_MESSAGE_START", messageId: "answer" },
    { type: "TEXT_MESSAGE_CONTENT", delta: "<think>hidden reasoning</think>" },
    { type: "TEXT_MESSAGE_CONTENT", delta: "正式回答第一句。" },
    { type: "TEXT_MESSAGE_CONTENT", delta: "第二句" },
    { type: "TEXT_MESSAGE_END" },
  ];
  const f = await bridge({ ttsAutoRead });
  const ack = await f.run("conversation", { mode: "work", userTurnId: "input", assistantTurnId: "output" });
  await f.idle();

  expect(ttsAutoRead.startAutoReadRun).toHaveBeenCalledWith({
    ownerId: 7,
    sessionId: "conversation",
    runId: ack.runId,
    mode: "work",
  });
  const spoken = ttsAutoRead.pushAutoReadDelta.mock.calls.map((c) => c[1]).join("");
  expect(spoken).toBe("正式回答第一句。第二句");
  expect(spoken).not.toContain("candidate secret");
  expect(spoken).not.toContain("process secret");
  expect(spoken).not.toContain("tool output secret");
  expect(spoken).not.toContain("hidden reasoning");
  expect(ttsAutoRead.finishAutoReadRun).toHaveBeenCalledWith(ack.runId);
  expect(ttsAutoRead.abortAutoReadRun).not.toHaveBeenCalled();
});
describe("desktop Work / Code last-turn editing", () => {
    const completed = () => ({ ...answer("old-answer", "original answer"), answersUserMessageId: "old-user",
        runSnapshot: { runId: "old-run", status: "terminal", terminalStatus: "success", updatedAt: 2 } });
    function completedSession(mode: "work" | "code") {
        const value = session("conversation", mode, [user("old-user", "original question"), completed()]);
        value.runPresentations = { "old-answer": { runId: "old-run", workspaceScope: { workspaceRoot: wire.root, boundAt: 23 } } };
        return value;
    }
    function editInput(extra = {}) {
        return { userTurnId: "old-user", assistantTurnId: "new-answer",
            transcriptRewind: { disposition: "replace_user", anchorUserTurnId: "old-user" },
            workCodeTurnEdit: { previousAssistantTurnId: "old-answer", workspaceRoot: wire.root, boundAt: 23, text: "Revised request", ...extra } };
    }
    it.each(["work", "code"] as const)("admits a fresh %s run and never feeds the old tool result into it", async (mode) => {
        const previous = completedSession(mode);
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const { buildModelContext, resolveTranscriptRetainTokens } = await import("../../agent/loop/conversation-transcript-context");
        const store = getConversationTranscriptStore(wire.root);
        const owner = store.startSqliteOwner({ legacyDataRoot: wire.root, assertPrimary: () => true });
        try {
            const established = [
                await store.append(previous.id, { kind: "backfill_boundary", id: "backfill:v1:conversation", at: 0, payload: { note: "fixture" } }),
                await store.append(previous.id, { kind: "user", id: "original-user", turnId: "old-user", revision: 1, at: 1, payload: { text: "original question" } }),
                await store.append(previous.id, { kind: "assistant", id: "original-answer", at: 2, runId: "old-run", turnId: "old-answer",
                    payload: { role: "assistant", content: "original answer", toolCalls: [{ id: "old-read", name: "read_file", arguments: "{}" }] } }),
                await store.append(previous.id, { kind: "tool_result", id: "original-tool", at: 3, runId: "old-run",
                    payload: { assistantEntryId: "original-answer", toolCallId: "old-read", outcome: "success",
                        message: { role: "tool", toolCallId: "old-read", name: "read_file", content: "Original isolated tool evidence" } } }),
            ];
            const build = vi.fn(async () => built({ messages: (await buildModelContext({
                store, conversationId: previous.id, retainTokens: resolveTranscriptRetainTokens(256000), runReader: { get: () => null },
            })).messages }));
            const f = await bridge({ taskRevisionMode: mode, build });
            const ack = await f.run(previous.id, editInput());
            await f.idle();
            expect(ack.success).toBe(true);
            expect(ack.runId).not.toBe("old-run");
            const entries = (await store.read(previous.id)).entries;
            expect(entries.slice(0,4)).toStrictEqual(established);
            expect(entries.slice(4)).toEqual([expect.objectContaining({ kind: "turn_rewind", runId: ack.runId, revision: 2,
                payload: { anchorUserTurnId: "old-user", disposition: "replace_user", reason: "edit", replacementUser: { text: "Revised request" } } })]);
            expect(agentOptions().messages).toEqual([expect.objectContaining({ role: "user", content: "Revised request" })]);
            expect(agentOptions()).toMatchObject({ conversationMode: mode, executionMode: "work" });
            expect(agentOptions().resumeFromRunId).toBeUndefined();
            expect(wire.replaceTail).toHaveBeenCalledOnce();
            expect(wire.sessions.get(previous.id).workspaceBinding).toStrictEqual(previous.workspaceBinding);
        } finally { owner.close(); }
    });

    it("keeps the current owner and the original task unchanged when an edit races an active run", async () => {
        const before = completedSession("code");
        const f = await bridge({ taskRevisionMode: "code" });
        running(true);
        const active = await f.run(before.id);
        try {
            await expect(f.run(before.id, editInput())).rejects.toThrow("SESSION_RUN_ACTIVE:" + active.runId);
            expect(wire.run).toHaveBeenCalledOnce();
            expect(wire.replaceTail).not.toHaveBeenCalled();
            expect(wire.sessions.get(before.id)).toBe(before);
        } finally { await f.cancel(active.runId); await f.idle(); }
    });
    it("refuses a workspace change during admission without modifying the original ledger", async () => {
        const before = completedSession("work");
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root);
        const owner = store.startSqliteOwner({ legacyDataRoot: wire.root, assertPrimary: () => true });
        try {
            await store.append(before.id, { kind: "user", id: "original-user", turnId: "old-user", revision: 1, at: 1, payload: { text: "original question" } });
            await store.append(before.id, { kind: "assistant", id: "original-answer", at: 2, runId: "old-run", turnId: "old-answer",
                payload: { role: "assistant", content: "original answer" } });
            const events = (await store.read(before.id)).entries;
            const build = Object.assign(async () => built(), { prepareTranscript: async () => {
                before.workspaceBinding!.boundAt = 99;
            } });
            const f = await bridge({ taskRevisionMode: "work", build });
            await expect(f.run(before.id, editInput())).rejects.toThrow("WORK_CODE_TURN_EDIT_DENIED");
            expect((await store.read(before.id)).entries).toStrictEqual(events);
            expect(wire.replaceTail).not.toHaveBeenCalled();
            expect(wire.run).not.toHaveBeenCalled();
        } finally { owner.close(); }
    });
    it("retains both versions and never dispatches or replays an edit after its SQLite write but failed display write", async () => {
        const before = completedSession("code");
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root);
        const owner = store.startSqliteOwner({ legacyDataRoot: wire.root, assertPrimary: () => true });
        try {
            await store.append(before.id, { kind: "user", id: "original-user", turnId: "old-user", revision: 1, at: 1, payload: { text: "original question" } });
            await store.append(before.id, { kind: "assistant", id: "original-answer", at: 2, runId: "old-run", turnId: "old-answer",
                payload: { role: "assistant", content: "original answer" } });
            const original = (await store.read(before.id)).entries;
            const f = await bridge({ taskRevisionMode: "code" });
            wire.replaceTail.mockReturnValueOnce(null);
            await expect(f.run(before.id, editInput())).rejects.toThrow("WORK_CODE_TURN_EDIT_PROJECTION_FAILED");
            await expect(f.run(before.id, editInput())).rejects.toThrow("WORK_CODE_TURN_EDIT_DENIED");
            const entries = (await store.read(before.id)).entries;
            expect(entries.slice(0, 2)).toStrictEqual(original);
            expect(entries.slice(2)).toEqual([expect.objectContaining({ kind: "turn_rewind", revision: 2,
                payload: { anchorUserTurnId: "old-user", disposition: "replace_user", reason: "edit", replacementUser: { text: "Revised request" } } })]);
            expect(wire.sessions.get(before.id).messages).toEqual([
                expect.objectContaining({ id: "old-user", content: "Revised request" }),
                expect.objectContaining({ id: "new-answer", runSnapshot: { runId: entries.at(-1)!.runId, status: "terminal", terminalStatus: "runtime_error", updatedAt: entries.at(-1)!.at } }),
            ]);
            expect(wire.replaceTail).toHaveBeenCalledTimes(2);
            expect(wire.run).not.toHaveBeenCalled();
        } finally { owner.close(); }
    });
    it.each(["hidden-attachment", "stale-text"] as const)("fails closed if Main display loses canonical anchor evidence: %s", async (scenario) => {
        const before = completedSession("work");
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root);
        await store.append(before.id, { kind: "user", id: "original-user", turnId: "old-user", revision: 1, at: 1,
            payload: scenario === "hidden-attachment" ? { text: "original question",
                attachments: [{ kind: "document", filePath: "/fixture/doc", name: "doc" }] } : { text: "authoritative question" } });
        await store.append(before.id, { kind: "assistant", id: "original-answer", at: 2, runId: "old-run", turnId: "old-answer",
            payload: { role: "assistant", content: "original answer" } });
        const original = (await store.read(before.id)).entries;
        const f = await bridge({ taskRevisionMode: "work" });
        await expect(f.run(before.id, editInput())).rejects.toThrow("WORK_CODE_TURN_EDIT_DENIED");
        expect((await store.read(before.id)).entries).toStrictEqual(original);
        expect(wire.replaceTail).not.toHaveBeenCalled();
        expect(wire.run).not.toHaveBeenCalled();
    });
    it("recovers before the next fresh request even when renderer-context override is set; never replays the committed edit", async () => {
        vi.stubEnv("FIREFLY_TRANSCRIPT_CONTEXT_SOURCE", "renderer");
        const before = completedSession("code");
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const { buildModelContext, resolveTranscriptRetainTokens } = await import("../../agent/loop/conversation-transcript-context");
        const store = getConversationTranscriptStore(wire.root);
        await store.append(before.id, { kind: "backfill_boundary", id: "backfill:v1:" + before.id, at: 0, payload: { note: "fixture" } });
        await store.append(before.id, { kind: "user", id: "original-user", turnId: "old-user", revision: 1, at: 1, payload: { text: "original question" } });
        await store.append(before.id, { kind: "assistant", id: "original-answer", at: 2, runId: "old-run", turnId: "old-answer",
            payload: { role: "assistant", content: "original answer" } });
        const build = vi.fn(async (input) => built({ messages: input.useTranscriptContext
            ? (await buildModelContext({ store, conversationId: before.id, retainTokens: resolveTranscriptRetainTokens(256000), runReader: { get: () => null } })).messages
            : input.messages }));
        const f = await bridge({ taskRevisionMode: "code", build });
        wire.replaceTail.mockReturnValueOnce(null);
        await expect(f.run(before.id, editInput())).rejects.toThrow("WORK_CODE_TURN_EDIT_PROJECTION_FAILED");
        await expect(f.run(before.id, { userTurnId: "old-user", assistantTurnId: "wrong-replay" })).rejects.toThrow("WORK_CODE_TURN_EDIT_DENIED");
        expect(wire.run).not.toHaveBeenCalled();
        wire.sessions.get(before.id).messages.push(user("fresh-user", "Separate requested task"), {
            ...answer("fresh-answer", ""), answersUserMessageId: "fresh-user",
        });
        await f.run(before.id, { userTurnId: "fresh-user", assistantTurnId: "fresh-answer",
            messages: [{ role: "user", content: "original question" }, { role: "assistant", content: "original answer" }] });
        await f.idle();
        expect(agentOptions().messages).toEqual([
            expect.objectContaining({ role: "user", content: "Revised request" }),
            expect.objectContaining({ role: "user", content: "Separate requested task" }),
        ]);
        expect(wire.registerRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ assistantTurnId: "fresh-answer" }), "fresh-user",
            { workspaceRoot: wire.root, boundAt: 23 });
    });
    it.each([["work", "rebound"], ["code", "legacy-unverified"]] as const)("rejects %s editing when the completed turn's workspace provenance is %s", async (mode, scenario) => {
        const before = completedSession(mode);
        before.runPresentations = { "old-answer": { runId: "old-run", ...(scenario === "rebound" ? {
            workspaceScope: { workspaceRoot: wire.root, boundAt: 8 },
        } : {}) } };
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        const store = getConversationTranscriptStore(wire.root);
        await store.append(before.id, { kind: "user", id: "original-user", turnId: "old-user", revision: 1, at: 1, payload: { text: "original question" } });
        await store.append(before.id, { kind: "assistant", id: "original-answer", at: 2, runId: "old-run", turnId: "old-answer",
            payload: { role: "assistant", content: "original answer" } });
        const original = (await store.read(before.id)).entries;
        const f = await bridge({ taskRevisionMode: mode });
        await expect(f.run(before.id, editInput())).rejects.toThrow("WORK_CODE_TURN_EDIT_DENIED");
        expect((await store.read(before.id)).entries).toStrictEqual(original);
        expect(wire.replaceTail).not.toHaveBeenCalled();
        expect(wire.run).not.toHaveBeenCalled();
    });
    it.each(["wrong-workspace", "wrong-tail", "queued", "attachment", "external", "external-channel-hint", "invalid-assistant-id"] as const)("denies %s before saving, writing events or invoking a model", async (scenario) => {
        const before = completedSession("work");
        if (scenario === "queued") Object.assign(before, { pendingMessages: [{ id: "queued-message" }] });
        if (scenario === "attachment") before.messages[0].attachments = [{ kind: "document", filePath: "/fixture/plain", name: "plain" }];
        if (scenario === "external") before.messages[0].channelSource = { channel: "wechat" };
        const f = await bridge({ taskRevisionMode: "work" });
        const requested = editInput(scenario === "wrong-workspace" ? { boundAt: 25 } : scenario === "wrong-tail"
            ? { previousAssistantTurnId: "an-earlier-answer" } : {});
        const malformed = scenario === "external-channel-hint" ? { promptChannel: "external" }
            : scenario === "invalid-assistant-id" ? { assistantTurnId: ["not-a-string"] } : {};
        await expect(f.run(before.id, { ...requested, ...malformed })).rejects.toThrow("WORK_CODE_TURN_EDIT_DENIED");
        expect(wire.replaceTail).not.toHaveBeenCalled();
        expect(wire.run).not.toHaveBeenCalled();
        const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
        expect((await getConversationTranscriptStore(wire.root).read(before.id)).entries).toStrictEqual([]);
        expect(wire.sessions.get(before.id).messages).toStrictEqual(before.messages);
    });
});

it("ordinary AGUI cannot dispatch a known private side session or inspect its pending queue", async () => {
    const f = await bridge({ taskRevisionMode: "code" });
    const { activeChatTargetRegistry: targets } = await import("../../platform/interaction/active-chat-target");
    const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
    const scope = {}, document = new AbortController();
    session("conversation", "code");
    const owner = createSideChatOwner({
        getDocumentSignal: (_caller, key) => key === "test-page-key" ? document.signal : undefined,
        targets, getChatWindow: () => ({ webContents: f.sender as never, isDestroyed: () => false }),
        readParent: () => ({ id: "conversation", mode: "code", modelProfileId: "saved-model", scope, selectionRevision: 0 }),
        createTemporary: modelProfileId => {
            const created = session("private-side-agui-fixture", "chat");
            created.modelProfileId = modelProfileId;
            created.temporary = true;
            return created;
        },
        acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
        onRevoked() {}, onParentAuthorityChanged: () => () => {},
    });
    try {
        const lease = owner.open({ sender: f.sender as never, senderFrame: f.sender.mainFrame as never }, "conversation", "test-page-key");
        await expect(f.run(lease.sessionId)).rejects.toThrow(`AGUI_RUN 会话不存在: ${lease.sessionId}`);
        expect(f.adjust({ sessionId: lease.sessionId, messageId: "pending" }))
            .toEqual({ ok: false, error: "session-not-found" });
        expect(f.build).not.toHaveBeenCalled();
        expect(wire.run).not.toHaveBeenCalled();
        expect(f.sent).toEqual([]);
        expect(f.module.hasActiveConversationRun()).toBe(false);
        expect(targets.getActive()).toMatchObject({ sessionId: "conversation", mode: "code" });
        expect(lease.current()).toBe(true);
    } finally { owner.dispose(); targets.dispose(); }
});

describe("private side admitted AGUI", () => {
    it.each(["work","code"] as const)("preserves the live %s execution lane across the admitted private Chat AGUI entry", async (mode) => {
        running(true);
        const { createSideChatOwner, isLiveSideChatLease } = await import("../../platform/interaction/side-chat-owner");
        const { ephemeralConversations } = await import("../../base/storage/ephemeral-conversations");
        const parent = session("conversation", mode);
        const sideId = "side-agui-mode-" + mode;
        const doc = new AbortController(), scope = {};
        const binding = { workspaceRoot: wire.root, bindingId: "side-workspace-a", displayName: "fixture", boundAt: 23 };
        const workspaceAuthority = {
            binding, directoryCurrent: () => !doc.signal.aborted, observedDirectoryKey: () => !doc.signal.aborted,
        };
        const memory = {
            authorizeSideRun: vi.fn((lease: any) => ({ signal: lease.signal, release: vi.fn() })),
            usesCanonicalUserContent: true, onTurnSucceeded: vi.fn(),
        };
        const build = vi.fn(async (_input: any, context: any) => ({
            ...built({
                privateSide: context.sideChat, conversationMode: mode, executionMode: "work",
                resolvedWorkspaceRoot: binding.workspaceRoot, workspaceAuthority,
                tools: [], capabilities: { mode, tools: [], toolIds: new Set() },
                allowedBuiltinToolIds: new Set(["update_todo","read_tool_result"]), allowDelegation: false,
                openMemoryRun: async () => { throw Error("synthetic runner observes the actual AGUI handoff"); },
            }),
            boundRunWorkspace: undefined,
        }));
        const f = await bridge({ taskRevisionMode: mode, memory, build });
        const { activeChatTargetRegistry: targets } = await import("../../platform/interaction/active-chat-target");
        const owner = createSideChatOwner({
            targets, getChatWindow: () => ({ webContents: f.sender as never, isDestroyed: () => false }),
            getDocumentSignal: (_caller, key) => key === "page-key" ? doc.signal : undefined,
            readParent: () => ({ id: parent.id, mode, modelProfileId: "saved-side", scope, selectionRevision: 0 }),
            readParentWorkspace: () => ({ root: binding.workspaceRoot, bindingId: binding.bindingId, current: workspaceAuthority.directoryCurrent }),
            parentFileAccessLevel: () => "per-action",
            createTemporary: modelProfileId => {
                const s = session(sideId, "chat", [user("side-u", "Read the selected fixture."),
                    { ...answer("side-a", ""), answersUserMessageId: "side-u" }]);
                s.modelProfileId = modelProfileId; s.temporary = true; ephemeralConversations.mark(s.id); return s;
            },
            acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
            onRevoked() {}, onParentAuthorityChanged: () => () => {},
        });
        const caller = { sender: f.sender as never, senderFrame: f.sender.mainFrame as never };
        const completed = vi.fn(), cancel = new AbortController();
        try {
            const lease = owner.open(caller, parent.id, "page-key");
            expect(isLiveSideChatLease(lease)).toBe(true);
            expect(lease.mode).toBe(mode);
            expect(lease.workspaceBindingId).toBe(binding.bindingId);
            const ack = await f.ingress.startSide(caller, "page-key", {
                lease, userTurnId: "side-u", assistantTurnId: "side-a", signal: cancel.signal,
                onPacket: vi.fn(), onSettled: completed,
            });
            expect(ack.success).toBe(true);
            expect(build.mock.calls[0][0]).toMatchObject({ sessionId: lease.sessionId, mode: "chat", executionMode: "chat" });
            expect(build.mock.calls[0][1].sideChat).toBe(lease);
            // AGUI must not replace the verified live execution mode with the temporary storage identity.
            expect(wire.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                conversationId: lease.sessionId, privateSide: lease,
                conversationMode: mode, executionMode: "work", resolvedWorkspaceRoot: binding.workspaceRoot,
                workspaceAuthority, allowDelegation: false,
            }));
            expect(wire.sessions.get(lease.sessionId)).toMatchObject({ mode: "chat", temporary: true });
            expect(targets.getActive()).toMatchObject({ sessionId: parent.id, mode });
        } finally {
            cancel.abort();
            await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1));
            await f.idle();
            await owner.dispose();
            targets.dispose();
            ephemeralConversations.release(sideId);
        }
    });
    it("routes independently via existing guarded AGUI, rejects forged owner, and cannot be stopped by primary cancel-all", async () => {
        wire.keepOpen = true; wire.omitTerminal = true; wire.finishOnAbort = true;
        const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
        const { ephemeralConversations } = await import("../../base/storage/ephemeral-conversations");
        const fakeMainGrant = new AbortController();
        const authorizedSide = vi.fn((lease: any) => ({ signal: lease.signal, release: vi.fn() }));
        const memory = { authorizeRun: vi.fn(() => ({ signal: fakeMainGrant.signal, release: vi.fn() })),
            authorizeSideRun: authorizedSide, afterTranscript: vi.fn(), usesCanonicalUserContent: true, onTurnSucceeded: vi.fn() };
        const build = vi.fn(async (input: any, context?: any) => context?.sideChat
            ? { ...built({ conversationMode:"chat",executionMode:"chat",resolvedWorkspaceRoot: undefined, privateSide: context.sideChat, tools: [],
                capabilities: { mode: "chat", tools: [], toolIds: new Set() },
                openMemoryRun: async () => { throw new Error("synthetic runner owns execution"); } }, "SIDE_RUNTIME_ONLY"),
                boundRunWorkspace: undefined }
            : built());
        const f = await bridge({ taskRevisionMode: "code", memory, build });
        const { activeChatTargetRegistry: targets } = await import("../../platform/interaction/active-chat-target");
        const parent = session("conversation", "code", [user("parent-u", "PRIMARY_RUNTIME_ONLY"), { ...answer("parent-a", ""), answersUserMessageId: "parent-u" }]);
        const doc = new AbortController(), scope = {};
        const owner = createSideChatOwner({
            targets, getChatWindow: () => ({ webContents: f.sender as never, isDestroyed: () => false }),
            getDocumentSignal: (_caller, key) => key === "page-key" ? doc.signal : undefined,
            readParent: () => ({ id: parent.id, mode: "code", modelProfileId: "saved-side", scope, selectionRevision: 0 }),
            createTemporary: modelProfileId => {
                const s = session("side-agui-own-run-fixture", "chat", [user("side-u", "SIDE_RUNTIME_ONLY"), { ...answer("side-a", ""), answersUserMessageId: "side-u" }]);
                s.modelProfileId = modelProfileId; s.temporary = true; ephemeralConversations.mark(s.id); return s;
            },
            acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
            onRevoked() {}, onParentAuthorityChanged: () => () => {},
        });
        const caller = { sender: f.sender as never, senderFrame: f.sender.mainFrame as never };
        const packets: any[] = [], completed = vi.fn(), cancel = new AbortController();
        try {
            const primary = await f.run("conversation", { userTurnId: "parent-u", assistantTurnId: "parent-a", messages: [{ role: "user", content: "PRIMARY_RUNTIME_ONLY" }] });
            const lease = owner.open(caller, "conversation", "page-key");
            const request = { lease, userTurnId: "side-u", assistantTurnId: "side-a", signal: cancel.signal,
                onPacket: (packet: any) => packets.push(packet), onSettled: completed };
            await expect(f.ingress.startSide(caller, "page-key", { ...request, lease: { ...lease, current: () => true } }))
                .rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
            const side = await f.ingress.startSide(caller, "page-key", request);
            expect(side.success).toBe(true);
            expect(side.runId).not.toBe(primary.runId);
            expect(authorizedSide).toHaveBeenCalledExactlyOnceWith(lease);
            expect(memory.authorizeRun).toHaveBeenCalledTimes(1);
            expect(wire.run).toHaveBeenCalledTimes(2);
            expect(build.mock.calls[1][0]).toMatchObject({ sessionId: lease.sessionId, mode: "chat", executionMode: "chat", useTranscriptContext: true });
            expect(JSON.stringify(build.mock.calls[1][0])).not.toContain("PRIMARY_RUNTIME_ONLY");
            expect(JSON.stringify(build.mock.calls[1][0])).toContain("SIDE_RUNTIME_ONLY");
            expect(build.mock.calls[1][1]).toMatchObject({ sideChat: lease });
            expect(wire.run.mock.calls[1][0]).toMatchObject({ conversationId: lease.sessionId, conversationMode: "chat", tools: [] });
            expect(packets.some(packet => packet.type === "RUN_STARTED")).toBe(true);
            expect(f.sent.some(packet => packet.runId === side.runId)).toBe(false);
            wire.subscriptions[0].next({ type: "REASONING_MESSAGE_START", messageId: "primary-thinking", runId: primary.runId });
            wire.subscriptions[0].next({ type: "REASONING_MESSAGE_CONTENT", messageId: "primary-thinking", runId: primary.runId, delta: "PRIVATE_PRIMARY_REASONING" });
            wire.subscriptions[0].next({ type: "REASONING_MESSAGE_END", messageId: "primary-thinking", runId: primary.runId });
            wire.subscriptions[1].next({ type: "REASONING_MESSAGE_START", messageId: "side-thinking", runId: side.runId });
            wire.subscriptions[1].next({ type: "REASONING_MESSAGE_CONTENT", messageId: "side-thinking", runId: side.runId, delta: "PRIVATE_SIDE_REASONING_NOT_RETAINED" });
            wire.subscriptions[1].next({ type: "REASONING_MESSAGE_END", messageId: "side-thinking", runId: side.runId });
            wire.subscriptions[1].next({ type: "CUSTOM", name: "firefly.process_text", runId: side.runId, value: { content: "PRIVATE_SIDE_PROCESS_NOT_RETAINED" } });
            wire.subscriptions[1].next({ type: "TEXT_MESSAGE_START", messageId: "side-visible", runId: side.runId, role: "assistant" });
            wire.subscriptions[1].next({ type: "TEXT_MESSAGE_CONTENT", messageId: "side-visible", runId: side.runId, delta: "SIDE_VISIBLE_TEXT" });
            wire.subscriptions[1].next({ type: "TEXT_MESSAGE_END", messageId: "side-visible", runId: side.runId });
            f.cancel(side.runId); f.cancel();
            expect(wire.run.mock.calls[0][0].signal.aborted).toBe(true);
            expect(wire.run.mock.calls[1][0].signal.aborted).toBe(false);
            expect(completed).not.toHaveBeenCalled();
            expect(lease.current()).toBe(true);
            cancel.abort();
            await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1));
            expect(completed.mock.calls[0][0]).toMatchObject({ runId: side.runId, status: "cancelled", saved: true });
            const primaryDisplay = wire.terminalWrites.mock.calls.find(([identity]) => identity.runId === primary.runId)?.[1];
            const sideDisplay = wire.terminalWrites.mock.calls.find(([identity]) => identity.runId === side.runId)?.[1];
            expect(primaryDisplay).toBeDefined();
            expect(sideDisplay).toBeDefined();
            // H1 now protects primary reasoning too; status/timing remains available without exposing the thought.
            expect(JSON.stringify(primaryDisplay)).not.toContain("PRIVATE_PRIMARY_REASONING");
            expect(primaryDisplay).toMatchObject({runActivity:{reasoningMs:expect.any(Number)}});
            expect(JSON.stringify(sideDisplay)).toContain("SIDE_VISIBLE_TEXT");
            expect(JSON.stringify(sideDisplay)).not.toContain("PRIVATE_SIDE_REASONING_NOT_RETAINED");
            expect(JSON.stringify(sideDisplay)).not.toContain("PRIVATE_SIDE_PROCESS_NOT_RETAINED");
            expect(f.sent.some(packet => packet.runId === side.runId)).toBe(false);
            expect(f.effects).not.toHaveBeenCalled();
            expect(memory.onTurnSucceeded).not.toHaveBeenCalled();
            expect(targets.getActive()).toMatchObject({ sessionId: "conversation", mode: "code" });
            await f.idle();
        } finally { owner.dispose(); targets.dispose(); ephemeralConversations.release("side-agui-own-run-fixture"); }
    });
});

it("drops native private reasoning packets before renderer broadcast and Main checkpoint/final", async()=>{
  session("conversation","chat",[user("input"),{...answer("output",""),answersUserMessageId:"input"}]);
  wire.events=[
    {type:"REASONING_MESSAGE_START",messageId:"native-state",role:"assistant",signature:"PRIVATE_NATIVE_SIGNATURE"},
    {type:"REASONING_MESSAGE_CONTENT",messageId:"native-state",delta:"PRIVATE_NATIVE_THOUGHT",rawAssistant:["PRIVATE_NATIVE_RAW"]},
    {type:"REASONING_MESSAGE_END",messageId:"native-state",encrypted_content:"PRIVATE_NATIVE_ENCRYPTED"},
    {type:"TEXT_MESSAGE_START",messageId:"output",role:"assistant"},
    {type:"TEXT_MESSAGE_CONTENT",messageId:"output",delta:"Visible native answer"},
    {type:"TEXT_MESSAGE_END",messageId:"output"}
  ];
  const f=await bridge();const ack=await f.run("conversation",{userTurnId:"input",assistantTurnId:"output"});
  await f.idle();
  expect(f.sent.filter(event=>event.type.startsWith("REASONING_")).map(event=>event.type)).toEqual(["REASONING_MESSAGE_START","REASONING_MESSAGE_END"]);
  expect(f.sent.filter(event=>event.type.startsWith("REASONING_")).every(event=>event.runId===ack.runId)).toBe(true);
  expect(JSON.stringify(f.sent)).not.toContain("PRIVATE_NATIVE_");
  expect(wire.terminalWrites).toHaveBeenCalledTimes(1);
  expect(wire.terminalWrites.mock.calls[0][1]).toMatchObject({content:"Visible native answer",runActivity:{reasoningMs:expect.any(Number)}});
  expect(JSON.stringify(wire.terminalWrites.mock.calls)).not.toContain("PRIVATE_NATIVE_");
});

describe("ordinary desktop public-query authority", () => {
  it.each(["chat", "work", "code"])("passes a host-issued admission on a real %s turn", async mode => {
    session("conversation", mode, [user("input"), {...answer("output", ""), answersUserMessageId: "input"}]);
    const f=await bridge();
    await f.run("conversation", { userTurnId:"input", assistantTurnId:"output" });
    expect(f.build.mock.calls[0][1]).toMatchObject({foregroundPublicQuery:true});
    await f.idle();
  });
  it("does not trust a renderer assertion without a canonical turn", async () => {
    session("conversation","chat");
    const f=await bridge();
    await f.run("conversation",{foregroundPublicQuery:true});
    expect(f.build.mock.calls[0][1]?.foregroundPublicQuery).toBeUndefined();
    await f.idle();
  });
});

it("does not dispatch a claimed continuation as an ordinary new user turn after renderer restart",async()=>{
 const current=session("conversation","work",[user("continue-claimed","continue")]);
 current.pendingDispatch={messageId:"continue-claimed",claimedAt:2,resumeFromRunId:"interrupted-before-refresh"};
 const f=await bridge({taskRevisionMode:"work"});
 await expect(f.run("conversation",{userTurnId:"continue-claimed",assistantTurnId:"continue-answer"})).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
 expect(wire.run).not.toHaveBeenCalled();
});
it("fails closed for an unclaimed or stale ordinary continuation instead of copying the old run",async()=>{
 session("conversation","work",[user("continue-unclaimed","continue")]);
 const f=await bridge({taskRevisionMode:"work"});
 await expect(f.run("conversation",{userTurnId:"continue-unclaimed",assistantTurnId:"continue-answer",resumeFromRunId:"unproven-old-run"})).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
 expect(wire.run).not.toHaveBeenCalled();
});

describe("planning-only pending dispatch", () => {
  it.each([true,false])("refuses an expired planning turn before preparation after restart (claim=%s)",async pending=>{
    const intent={sessionId:"conversation",bindingId:"workspace-binding",generation:"expired-plan",permissionGeneration:"expired-permission"};
    const id="planning-user";
    const stored=session("conversation","code",[{...user(id),planIntent:intent}]);
    stored.workspaceBinding.bindingId=intent.bindingId;
    if(pending)stored.pendingDispatch={messageId:id,claimedAt:1,planIntent:intent};
    const fixture=await bridge({taskRevisionMode:"code"});
    await expect(fixture.run("conversation",{userTurnId:id,assistantTurnId:"plan-answer"})).rejects.toThrow("PLAN_REQUEST_NEEDS_CONFIRMATION");
    expect(fixture.build).not.toHaveBeenCalled();
    expect(wire.run).not.toHaveBeenCalled();
  });
});
