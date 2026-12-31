// @vitest-environment jsdom
// ChatPage regression packages B and G (docs/superpowers/plans/chatpage-regression.md): the real ChatPage, its
// pending-queue flow and run controller run together. Only IPC (chat store, AG-UI, file intake) and layout shells
// are replaced. The fake store follows the Main contracts in src/main/features/sessions/chats-store.ts.
import React, { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, ChatSession, ConversationMode, PendingChatMessage, RunInsertionChanged } from "../../../../../shared/chat-types";
import type { InterruptedRunSummary } from "../../../../../shared/run-recovery";
import type { AguiApi, AguiEvent, ChatStoreApi, PermissionApprovalRequest, SettingsApprovalApi } from "./chat-page-bridge";
import type { ChatMessageItem } from "../components/ChatMessageList";
import { t } from "../../../i18n";

vi.mock("react-resizable-panels", () => ({
  Group: ({ children, elementRef }: { children: React.ReactNode; elementRef: React.Ref<HTMLDivElement> }) => createElement("div", { ref: elementRef }, children),
  Panel: ({ children }: { children: React.ReactNode }) => createElement("section", null, children),
  Separator: () => null,
  useDefaultLayout: () => ({}),
  usePanelRef: () => useRef({ expand() {}, collapse() {} }),
}));
vi.mock("../components/ChatMessageList", async () => {
  const { placeRunInsertionBubbles } = await import("../components/run-insertion-bubbles");
  const { buildFlatRunTimeline } = await import("../components/agent-rounds");
  return {
    ChatMessageList: ({ messages, mode }: { messages: ChatMessageItem[]; mode: ConversationMode }) =>
      createElement("ol", { id: "messages" }, ...placeRunInsertionBubbles(messages, mode).map(item => {
        const timeline = item.insertionBubbles ? buildFlatRunTimeline({
          tools: item.toolExecutions ?? [], reasoningBlocks: [], taskDelegations: [], processMessages: [],
          insertionBubbles: item.insertionBubbles,
        }).map(step => createElement("div", { key: step.key, "data-timeline-step": step.kind },
          step.insertion?.content ?? step.tool?.name)) : [];
        return createElement("li", { key: item.id, "data-id": item.id, "data-role": item.role, "data-process": JSON.stringify(item.processMessages?.map(entry => entry.content) ?? []) }, item.content, ...timeline);
      })),
  };
});
// A thin composer: ChatPage owns the draft, attachments and queue projection, so the real page logic stays in play.
vi.mock("../components/ChatComposer", () => ({
  parseComposerMessage: (_mode: string, content: string) => ({ rawContent: content.trim(), visibleContent: content.trim() }),
  ChatComposer: (props: {
    value: string; attachments: Array<{ name: string }>; pendingQueue: Array<{ id: string; content: string }>;
    onChange(value: string): void; onSubmit(value: string): void; onQueueMessage(value: string): void;
    onChooseFiles(files: File[]): void; onRemoveQueuedMessage(id: string): void;
  }) => createElement("form", { id: "composer" },
    createElement("output", { id: "draft" }, props.value),
    createElement("ul", { id: "attachments" }, ...props.attachments.map(file => createElement("li", { key: file.name }, file.name))),
    createElement("ul", { id: "queue" }, ...props.pendingQueue.map(item => createElement("li", { key: item.id, "data-id": item.id },
      item.content, createElement("button", { type: "button", "data-remove": item.id, onClick: () => props.onRemoveQueuedMessage(item.id) }, "x")))),
    createElement("button", { type: "button", id: "send", onClick: () => props.onSubmit(props.value) }, "send"),
    createElement("button", { type: "button", id: "queue-draft", onClick: () => props.onQueueMessage(props.value) }, "queue"),
    // Tests drive typing and file choice through these hooks on the element.
    createElement("input", { id: "typing", onChange: (event: { target: { value: string } }) => props.onChange(event.target.value) }),
    createElement("button", { type: "button", id: "attach", onClick: () => props.onChooseFiles(nextFiles.splice(0)) }, "attach")),
}));
vi.mock("../components/ChatPageNavigation", () => ({
  ChatPageNavigation: ({ onSelectSession }: { onSelectSession: (id: string) => void }) =>
    createElement("nav", null, ...["a", "b"].map(id => createElement("button", { key: id, id: `select-${id}`, onClick: () => onSelectSession(`session-${id}`) }, id))),
}));
vi.mock("../components/ChatPageInspector", () => ({ ChatPageInspector: () => null }));
vi.mock("../components/ChatPagePanelHost", () => ({ ChatPagePanelHost: () => null }));
import { ChatPage } from "./ChatPage";
import { FeedbackProvider } from "../../../components/feedback/FeedbackProvider";

type Ack = { success: boolean; runId?: string; error?: string; mainOwnsTerminal?: boolean; resumedFromRunId?: string };
/** The renderer bridges ChatPage reads from window (the preload exposes them; the renderer has no global types). */
const page = window as typeof window & { agui: AguiApi; chatStore: ChatStoreApi };
const nextFiles: File[] = [];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let listeners: Set<(event: AguiEvent) => void>;
let historyChange: ((notice?: RunInsertionChanged) => void) | undefined;
let sessions: Record<string, ChatSession>;
let queues: Record<string, PendingChatMessage[]>;
let dispatching: Record<string, string | undefined>;
let dispatchResumeIds: Record<string, string | undefined>;
let runCalls: Array<Parameters<AguiApi["run"]>[0]>;
let acks: Array<Ack | Promise<Ack> | Error>;
let enqueueReplies: Array<"ok" | "error" | Error | Promise<void>>;
let interrupted: Record<string, InterruptedRunSummary | null>;
let uuid: number;
let approvalListeners: Set<(request: PermissionApprovalRequest) => void>;
/** window.settings is the full settings bridge; ChatPage only reads its approval half, installed in installBridges. */
let approvals: SettingsApprovalApi;

const flush = () => act(async () => { for (let turn = 0; turn < 6; turn++) await new Promise<void>(resolve => setTimeout(resolve, 0)); });
const emit = (event: AguiEvent) => { for (const listener of [...listeners]) listener(event); };
const $ = <T extends Element>(selector: string) => host.querySelector<T>(selector);
const texts = (selector: string) => [...host.querySelectorAll(selector)].map(node => node.textContent);
const click = (selector: string) => act(async () => { $<HTMLButtonElement>(selector)!.click(); });
const buttonByText = (text: string) => [...host.querySelectorAll("button")].find(button => button.textContent === text);
async function type(value: string) {
  await act(async () => {
    const input = $<HTMLInputElement>("#typing")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function finishRun(runId: string, status: "success" | "cancelled" | "timeout" = "success") {
  emit({ type: "RUN_FINISHED", runId, result: { status, externalEffectsMayContinue: status !== "success" } });
}
/** Every claim the page made, in order, as [sessionId, outcome]. */
async function claims(): Promise<Array<[string, string]>> {
  const mock = page.chatStore!.pendingClaim as unknown as { mock: { calls: string[][]; results: Array<{ value: Promise<any> }> } };
  const outcomes = await Promise.all(mock.mock.results.map(result => result.value));
  return outcomes.map((reply, index) => [mock.mock.calls[index][0], reply.ok ? (reply.claimed ? `claimed ${reply.userMessage.id}` : "empty") : reply.error]);
}
function session(id: string, mode: ConversationMode, messages: ChatMessage[] = []): ChatSession {
  return { schemaVersion: 1, id, mode, title: id, identityId: null, createdAt: 1, updatedAt: 1, messages } as ChatSession;
}

function installBridges() {
  page.agui = {
    onEvent: (callback: (event: AguiEvent) => void) => { listeners.add(callback); return () => { listeners.delete(callback); }; },
    run: async (input: Parameters<AguiApi["run"]>[0]) => {
      runCalls.push(structuredClone(input));
      const next = acks.shift() ?? { success: true, runId: `run-${runCalls.length}` };
      const ack = next instanceof Error ? (() => { throw next; })() : await next;
      if (ack.success && ack.runId) emit({ type: "RUN_STARTED", runId: ack.runId });
      return ack;
    },
    cancel: vi.fn(async () => undefined),
    reportRunPersisted: vi.fn(),
    getInterruptedRun: vi.fn(async (id: string) => interrupted[id] ?? null),
  } as unknown as AguiApi;
  const store: Partial<ChatStoreApi> = {
    list: async options => Object.values(sessions).filter(item => !options?.mode || item.mode === options.mode).map(item => ({ ...item, messageCount: item.messages.length })) as never,
    get: async id => sessions[id] ? structuredClone({
      ...sessions[id],
      pendingDispatch: dispatching[id] ? { messageId: dispatching[id], claimedAt: 2, ...(dispatchResumeIds[id] ? { resumeFromRunId:dispatchResumeIds[id] }: {}) } : undefined,
    }) : null,
    append: vi.fn(async (id: string, message: ChatMessage) => { sessions[id].messages.push(message); return structuredClone(sessions[id]); }),
    upsert: vi.fn(async (id: string, message: ChatMessage) => {
      const list = sessions[id].messages; const index = list.findIndex(item => item.id === message.id);
      if (index >= 0) list[index] = message; else list.push(message);
      return structuredClone(sessions[id]);
    }),
    pendingEnqueue: vi.fn(async (id: string, entry: Omit<PendingChatMessage, "enqueuedAt">) => {
      const reply = enqueueReplies.shift() ?? "ok";
      if (reply instanceof Error) throw reply;
      if (reply instanceof Promise) await reply;
      if (reply === "error") return { ok: false as const, error: "write-failed" as const };
      const queue = queues[id] ??= [];
      // Main absorbs a repeated id with the same content instead of adding it twice.
      if (!queue.some(item => item.id === entry.id)) queue.push({ ...structuredClone(entry), enqueuedAt: 1 });
      return { ok: true as const, enqueued: true, queue: structuredClone(queue) };
    }),
    pendingList: async id => structuredClone(queues[id] ?? []),
    pendingRemove: vi.fn(async (id: string, messageId: string) => {
      queues[id] = (queues[id] ?? []).filter(item => item.id !== messageId);
      return { ok: true, removed: true };
    }),
    pendingClaim: vi.fn(async (id: string) => {
      if (dispatching[id]) return { ok: false as const, error: "already-dispatching" as const };
      const entry = queues[id]?.shift();
      if (!entry) return { ok: true as const, claimed: false as const };
      const userMessage: ChatMessage = { id: entry.id, role: "user", content: entry.rawContent, at: 2 };
      sessions[id].messages.push(userMessage); dispatching[id] = entry.id; dispatchResumeIds[id]=entry.resumeFromRunId;
      return {
        ok: true as const, claimed: true as const, userMessage, visibleContent: entry.visibleContent,
        remainingQueue: structuredClone(queues[id]), session: structuredClone(sessions[id]),
        ...(entry.resumeFromRunId ? { resumeFromRunId: entry.resumeFromRunId } : {}),
      };
    }),
    pendingCompleteDispatch: vi.fn(async (id: string) => { dispatching[id] = undefined; dispatchResumeIds[id]=undefined; return { ok: true }; }),
    setActiveSession: vi.fn(async () => {}), onChanged: (() => {
      const observers = new Set<(notice?: RunInsertionChanged) => void>();
      return (receive: (notice?: RunInsertionChanged) => void) => {
        observers.add(receive); historyChange = notice => { for (const observer of [...observers]) observer(notice); };
        return () => { observers.delete(receive); };
      };
    })(),
    onReactSwitchSession: () => () => {},
    notifyReactReady() {},
  };
  page.chatStore = store as ChatStoreApi;
  approvals = {
    onPermissionApprovalRequest: callback => { approvalListeners.add(callback); return () => { approvalListeners.delete(callback); }; },
    onPermissionApprovalSettled: () => () => {},
    resolvePermissionApproval: vi.fn(async () => ({ ok: true })),
    onPopQuizRequest: () => () => {}, onPopQuizSettled: () => () => {},
    skipPopQuiz: vi.fn(async () => ({ ok: true })), resolvePopQuiz: vi.fn(async () => ({ ok: true }) as never),
  };
  Object.assign(window, { settings: approvals });
  // ChatPage only reads file intake from window.chat; the rest of that bridge is not part of these scenarios.
  Object.assign(window, { chat: {
    ingestDroppedFiles: vi.fn(async (files: File[]) => files.map(file => ({ kind: "document", name: file.name, filePath: `C:/fixture/${file.name}`, status: "done" }))),
  } });
}

async function mount(mode: ConversationMode, configure?: () => void) {
  installBridges();
  configure?.();
  localStorage.setItem("firefly-react-last-mode", mode);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(FeedbackProvider, null, createElement(ChatPage))));
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addListener() {}, removeListener() {} });
  uuid = 0; vi.spyOn(crypto, "randomUUID").mockImplementation(() => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`);
  listeners = new Set(); approvalListeners = new Set(); queues = {}; dispatching = {}; dispatchResumeIds = {}; runCalls = []; acks = []; enqueueReplies = []; interrupted = {}; nextFiles.length = 0;
  sessions = {};
});

describe("C7 read-only run status recovery", () => {
  test.each([false,true])("a current Main-owned Chat HTTP failure stays localized after real store change reselection (concurrent=%s)", async concurrent=>{
    sessions={"session-a":session("session-a","chat")};
    acks=[{success:true,runId:"run-http-current",mainOwnsTerminal:true}];
    let finished:ChatMessage|undefined;
    const query=vi.fn<NonNullable<AguiApi["getRunStatus"]>>(async request=>{
      if(!finished)return [];
      if(request.sessionId!=="session-a"||!request.candidates.some(c=>c.assistantTurnId===finished!.id&&c.runId==="run-http-current"))return [];
      return [{sessionId:"session-a",assistantTurnId:finished.id,runId:"run-http-current",seq:5,phase:"finished",message:finished}];
    });
    await mount("chat",()=>{page.agui.getRunStatus=query;});
    await type("ordinary model request");await click("#send");await flush();
    expect(runCalls).toHaveLength(1);
    const assistantId=runCalls[0].assistantTurnId,userId=runCalls[0].userTurnId;
    finished={id:assistantId,role:"model",at:2,content:"",answersUserMessageId:userId,
      processMessages:[{id:"main-note",content:"Main interrupted candidate",interrupted:true},{id:"main-error",content:"E_MODEL_HTTP_ERROR"}],
      runSnapshot:{runId:"run-http-current",status:"terminal",terminalStatus:"runtime_error",updatedAt:3}};
    const rows=sessions["session-a"].messages;const index=rows.findIndex(row=>row.id===assistantId);
    if(index>=0)rows[index]=finished;else rows.push(finished);
    await act(async()=>{if(concurrent)historyChange?.();emit({type:"RUN_ERROR",runId:"run-http-current",code:"E_MODEL_HTTP_ERROR",errorSource:"model"});});await flush();
    const notice=t("chatPage.errorModelRequestFailedWith",{message:"E_MODEL_HTTP_ERROR"})+"\n"+t("chatPage.errorRunSupport",{runId:"run-http-current"});
    const process=()=>JSON.parse($<HTMLElement>('#messages li[data-id="'+assistantId+'"]')!.getAttribute("data-process")!);
    expect(query).toHaveBeenCalledExactlyOnceWith({sessionId:"session-a",candidates:[{assistantTurnId:assistantId,runId:"run-http-current"}]});
    await act(async()=>historyChange?.());await flush();
    expect(process()).toEqual(["Main interrupted candidate",notice]);
    await act(async()=>historyChange?.());await flush();
    expect(process()).toEqual(["Main interrupted candidate",notice]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(runCalls).toHaveLength(1);
    expect(page.agui.reportRunPersisted).not.toHaveBeenCalled();
    expect(sessions["session-a"].messages.at(-1)?.processMessages?.at(-1)?.content).toBe("E_MODEL_HTTP_ERROR");
    // An edited/stale snapshot cannot borrow the observed terminal status.
    sessions["session-a"].messages[sessions["session-a"].messages.length-1]={...finished,runSnapshot:{...finished.runSnapshot!,runId:"changed-run"}};
    await act(async()=>historyChange?.());await flush();
    expect(process()).toEqual(["Main interrupted candidate","E_MODEL_HTTP_ERROR"]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  test.each(["chat", "work", "code"] as const)("%s reload before ack finds the same assistant row, waits through settling, fills the terminal and then resumes the queue", async mode => {
    const partial: ChatMessage = { id: "original-assistant", role: "model", at: 2, content: "partial",
      toolExecutions: [{ id: "tool", name: "ask_user", status: "running" }] };
    sessions = { "session-a": session("session-a", mode, [{ id: "u", role: "user", at: 1, content: "task" }, partial]) };
    const waiting = { id: "queued-next", rawContent: "next task", visibleContent: "next task", enqueuedAt: 3 };
    queues["session-a"] = [waiting];
    let phase: "running" | "settling" | "finished" = "running";
    let seq = 1;
    const query = vi.fn(async (request: Parameters<NonNullable<AguiApi["getRunStatus"]>>[0]) => {
      expect(page.chatStore.setActiveSession).toHaveBeenCalledWith("session-a", mode);
      expect(request).toEqual({ sessionId: "session-a", candidates: [{ assistantTurnId: "original-assistant" }] });
      return [{ sessionId: "session-a", assistantTurnId: "original-assistant", runId: "main-run", seq, phase,
        ...(phase === "finished" ? { message: { ...partial, content: "final answer", toolExecutions: [{ id: "tool", name: "ask_user", status: "success" as const, result: "approved" }],
          runSnapshot: { runId: "main-run", status: "terminal" as const, terminalStatus: "success" as const, updatedAt: 10 } } } : {}) }];
    });
    await mount(mode, () => { page.agui.getRunStatus = query as NonNullable<AguiApi["getRunStatus"]>; });
    expect(texts("#messages li")).toEqual(["task", "partial"]);
    await act(async () => emit({ type: "RUN_ERROR", runId: "main-run", code: "E_HARNESS_FAILURE" }));
    phase = "settling"; seq++;
    await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await flush();
    expect(texts("#messages li")).toEqual(["task", "partial"]);
    expect(runCalls).toEqual([]);
    expect(page.chatStore.upsert).not.toHaveBeenCalled();
    expect(approvals.resolvePermissionApproval).not.toHaveBeenCalled();
    expect(page.chatStore.pendingClaim).not.toHaveBeenCalled();
    expect(queues["session-a"]).toEqual([waiting]);
    phase = "finished"; seq++;
    await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await flush();
    expect(texts("#messages li").slice(0, 2)).toEqual(["task", "final answer"]);
    expect(page.chatStore.upsert).not.toHaveBeenCalledWith("session-a", expect.objectContaining({ id: "original-assistant" }));
    expect(page.agui.reportRunPersisted).not.toHaveBeenCalledWith(expect.objectContaining({ runId: "main-run" }));
    // The reload dropped the controller that would resume the queue, so the observed finish hands over once.
    expect(page.chatStore.pendingClaim).toHaveBeenCalledWith("session-a");
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].sessionId).toBe("session-a");
    expect(queues["session-a"] ?? []).toEqual([]);
  });

  test("an older interrupted reply does not pause the queue when the observed run finishes", async () => {
    const old: ChatMessage = { id: "old", role: "model", at: 2, content: "half", runSnapshot: { runId: "r-old", status: "running", updatedAt: 2 } };
    const current: ChatMessage = { id: "b", role: "model", at: 4, content: "partial", runSnapshot: { runId: "r-b", status: "running", updatedAt: 4 } };
    sessions = { "session-a": session("session-a", "work", [{ id: "u1", role: "user", at: 1, content: "first" }, old, { id: "u2", role: "user", at: 3, content: "second" }, current]) };
    const waiting = { id: "queued-next", rawContent: "next task", visibleContent: "next task", enqueuedAt: 5 };
    queues["session-a"] = [waiting];
    let done = false;
    const query = vi.fn(async () => [
      { sessionId: "session-a", assistantTurnId: "old", runId: "r-old", seq: 3, phase: "interrupted" as const },
      { sessionId: "session-a", assistantTurnId: "b", runId: "r-b", seq: done ? 2 : 1, phase: done ? "finished" as const : "running" as const,
        ...(done ? { message: { ...current, content: "final", runSnapshot: { runId: "r-b", status: "terminal" as const, terminalStatus: "success" as const, updatedAt: 9 } } } : {}) },
    ]);
    await mount("work", () => { page.agui.getRunStatus = query as NonNullable<AguiApi["getRunStatus"]>; });
    expect(runCalls).toEqual([]);
    done = true;
    await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await flush();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].sessionId).toBe("session-a");
    expect(queues["session-a"] ?? []).toEqual([]);
  });

  test("an observed run that ends interrupted leaves the queue paused", async () => {
    const partial: ChatMessage = { id: "a", role: "model", at: 2, content: "partial", runSnapshot: { runId: "r", status: "running", updatedAt: 2 } };
    sessions = { "session-a": session("session-a", "work", [{ id: "u", role: "user", at: 1, content: "task" }, partial]) };
    const waiting = { id: "queued-next", rawContent: "next task", visibleContent: "next task", enqueuedAt: 3 };
    queues["session-a"] = [waiting];
    let phase: "running" | "interrupted" = "running";
    const query = vi.fn(async () => [{ sessionId: "session-a", assistantTurnId: "a", runId: "r", seq: phase === "running" ? 1 : 2, phase }]);
    await mount("work", () => { page.agui.getRunStatus = query as NonNullable<AguiApi["getRunStatus"]>; });
    phase = "interrupted";
    await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await flush();
    expect(query).toHaveBeenCalledTimes(2);
    expect(page.chatStore.pendingClaim).not.toHaveBeenCalled();
    expect(runCalls).toEqual([]);
    expect(queues["session-a"]).toEqual([waiting]);
  });

  test.each(["manual", "queued"] as const)("returning to a session completed in the background releases observed busy state for %s work", async source => {
    const partial: ChatMessage = { id: "a", role: "model", at: 1, content: "partial",
      runSnapshot: { runId: "r", status: "running", updatedAt: 1 } };
    sessions = { "session-a": session("session-a", "work", [partial]),
      "session-b": session("session-b", "work", [{ id: "b", role: "model", at: 1, content: "other answer" }]) };
    const query = vi.fn(async () => [{ sessionId: "session-a", assistantTurnId: "a", runId: "r", seq: 1, phase: "running" as const }]);
    await mount("work", () => { page.agui.getRunStatus = query; });
    expect(runCalls).toEqual([]);
    await click("#select-b"); await flush();
    sessions["session-a"].messages = [{ ...partial, content: "final answer",
      runSnapshot: { runId: "r", status: "terminal", terminalStatus: "success", updatedAt: 2 } }];
    if (source === "queued") queues["session-a"] = [{ id: "queued-next", rawContent: "next task", visibleContent: "next task", enqueuedAt: 3 }];
    await click("#select-a"); await flush();
    expect(texts("#messages li")[0]).toBe("final answer");
    if (source === "manual") { await type("next task"); await click("#send"); await flush(); }
    // Once on load, once by the watcher kept for A while B was shown; returning to A stops it.
    expect(query).toHaveBeenCalledTimes(2);
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].sessionId).toBe("session-a");
    expect(queues["session-a"] ?? []).toEqual([]);
  });

  test("leaving a session whose observed run is still busy still resumes its queue when that run finishes", async () => {
    const partial: ChatMessage = { id: "a", role: "model", at: 1, content: "partial", runSnapshot: { runId: "r", status: "running", updatedAt: 1 } };
    sessions = { "session-a": session("session-a", "work", [partial]),
      "session-b": session("session-b", "work", [{ id: "b", role: "model", at: 1, content: "other answer" }]) };
    const waiting = { id: "queued-next", rawContent: "next task", visibleContent: "next task", enqueuedAt: 3 };
    queues["session-a"] = [waiting];
    let done = false;
    const query = vi.fn(async (request: Parameters<NonNullable<AguiApi["getRunStatus"]>>[0]) => request.sessionId !== "session-a" ? []
      : [{ sessionId: "session-a", assistantTurnId: "a", runId: "r", seq: done ? 2 : 1, phase: done ? "finished" as const : "running" as const,
        ...(done ? { message: { ...partial, content: "final", runSnapshot: { runId: "r", status: "terminal" as const, terminalStatus: "success" as const, updatedAt: 2 } } } : {}) }]);
    await mount("work", () => { page.agui.getRunStatus = query as NonNullable<AguiApi["getRunStatus"]>; });
    await click("#select-b"); await flush();
    expect(runCalls).toEqual([]);
    done = true;
    await act(async () => historyChange?.()); await flush();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].sessionId).toBe("session-a");
    expect(queues["session-a"] ?? []).toEqual([]);
  });

  test("ordinary completed legacy replies do not query or schedule status polling", async () => {
    sessions = { "session-a": session("session-a", "work", [{ id: "old", role: "model", at: 1, content: "saved answer" }]) };
    const query = vi.fn(async () => []);
    await mount("work", () => { page.agui.getRunStatus = query; });
    expect(query).not.toHaveBeenCalled();
    expect(texts("#messages li")).toEqual(["saved answer"]);
  });

  test.each(["unavailable", "rejected"])("%s status keeps pending work untouched on reload and allows an explicit send to reach Main", async failure => {
    sessions = { "session-a": session("session-a", "work", [{ id: "a", role: "model", at: 1, content: "partial",
      runSnapshot: { runId: "r", status: "running", updatedAt: 1 } }]) };
    const waiting = { id: "queued-next", rawContent: "next task", visibleContent: "next task", enqueuedAt: 3 };
    queues["session-a"] = [waiting];
    const query = vi.fn(async () => {
      if (failure === "rejected") throw new Error("offline");
      return [{ assistantTurnId: "a", phase: "unavailable" as const }];
    });
    await mount("work", () => { page.agui.getRunStatus = query; });
    expect(page.chatStore.pendingClaim).not.toHaveBeenCalled();
    expect(runCalls).toEqual([]);
    expect(queues["session-a"]).toEqual([waiting]);
    await type("continue explicitly"); await click("#send"); await flush();
    expect(page.chatStore.pendingClaim).toHaveBeenCalledWith("session-a");
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].sessionId).toBe("session-a");
  });

  test("terminal backfill keeps a delivered insertion once and ignores an older subsequent history snapshot", async () => {
    const partial: ChatMessage = { id: "a", role: "model", at: 2, content: "partial", runSnapshot: { runId: "r", status: "running", updatedAt: 2 } };
    sessions = { "session-a": session("session-a", "work", [partial]) };
    let finished = false;
    const query = vi.fn(async () => [{ sessionId: "session-a", assistantTurnId: "a", runId: "r", seq: finished ? 2 : 1,
      phase: finished ? "finished" as const : "running" as const,
      ...(finished ? { message: { ...partial, content: "final", runActivity: { startedAt: 2, completedAt: 9, reasoningMs: 0 },
        agentRounds: [{ id: "round-1", status: "completed" as const, startedAt: 2, completedAt: 9 }],
        runSnapshot: { runId: "r", status: "terminal" as const, terminalStatus: "success" as const, updatedAt: 9 } } } : {}) }]);
    await mount("work", () => { page.agui.getRunStatus = query as NonNullable<AguiApi["getRunStatus"]>; });
    const insertion: ChatMessage = { id: "i", role: "user", at: 3, content: "also check",
      runInsertion: { version: 1, assistantTurnId: "a", runId: "r", sequence: 1, revision: 1, delivery: { round: 1, order: 1 } } };
    sessions["session-a"].messages.push(insertion);
    finished = true;
    await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await flush();
    expect(texts("#messages li")).toEqual(["finalalso check"]);
    await act(async () => historyChange?.({ runInsertionSessionId: "session-a" })); await flush();
    expect(texts("#messages li")).toEqual(["finalalso check"]);
    expect(runCalls).toEqual([]);
    expect(page.chatStore.upsert).not.toHaveBeenCalled();
    expect(approvals.resolvePermissionApproval).not.toHaveBeenCalled();
  });

  test("a late status for the previous session cannot render or consume its pending queue", async () => {
    sessions = { "session-a": session("session-a", "work", [{ id: "a", role: "model", at: 1, content: "old partial", runSnapshot: { runId: "r", status: "running", updatedAt: 1 } }]),
      "session-b": session("session-b", "work", [{ id: "b", role: "model", at: 1, content: "other answer" }]) };
    let complete!: (items: import("../../../../../shared/run-status").RunStatusItem[]) => void;
    const query = vi.fn(async (request: Parameters<NonNullable<AguiApi["getRunStatus"]>>[0]) => {
      if (request.sessionId === "session-a") return new Promise<import("../../../../../shared/run-status").RunStatusItem[]>(done => { complete = done; });
      return [{ assistantTurnId: "b", phase: "unavailable" as const }];
    });
    await mount("work", () => { page.agui.getRunStatus = query; });
    await click("#select-b"); await flush();
    await act(async () => complete([{ sessionId: "session-a", assistantTurnId: "a", runId: "r", seq: 9, phase: "finished",
      message: { id: "a", role: "model", at: 1, content: "late answer" } }])); await flush();
    expect(texts("#messages li")).toEqual(["other answer"]);
    expect(runCalls).toEqual([]);
    expect(page.chatStore.upsert).not.toHaveBeenCalled();
  });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("ChatPage package B: recovery, takeover and the pending queue", () => {
  test.each(["work", "code"] as const)("B1 %s: arbitrary natural text reaches Main without a renderer resume id despite a stored interruption", async mode => {
    sessions = { "session-a": session("session-a", mode, [{ id: "old-user", role: "user", content: "Refactor the parser", at: 1 }]), "session-b": session("session-b", mode) };
    queues["session-b"] = [{ id: "b-waiting", rawContent: "Other task", visibleContent: "Other task", enqueuedAt: 1 }];
    interrupted["session-a"] = { kind: "work_code", runId: "run-old", mode, reason: "timeout", updatedAt: 1, rounds: 3, todoCount: 0 };
    await mount(mode);
    expect(buttonByText(t("workspaceNotices.resumeTask"))).toBeUndefined();
    expect($(".ff-harness-recovery")).toBeNull();
    acks=[{success:true,runId:"run-1",resumedFromRunId:"run-old"}];
    await type("把刚才剩下的检查做完吧"); await click("#send"); await flush();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]).toMatchObject({ sessionId: "session-a" });
    expect(runCalls[0].resumeFromRunId).toBeUndefined();
    expect(runCalls[0].messages.at(-1)).toMatchObject({ role: "user", content: "把刚才剩下的检查做完吧" });
    // The page runs one recovery pass on open (nothing queued yet); the resume then claims exactly once.
    expect(await claims()).toEqual([["session-a", "empty"], ["session-a", `claimed ${runCalls[0].userTurnId}`]]);
    expect(sessions["session-b"].messages).toEqual([]);
    expect(queues["session-b"].map(item => item.id)).toEqual(["b-waiting"]);
    finishRun("run-1"); await flush();
    expect(runCalls).toHaveLength(1);
    expect(sessions["session-a"].messages.map(item => [item.role, item.runSnapshot?.terminalStatus])).toEqual([["user", undefined], ["user", undefined], ["model", "success"]]);
  });


  const recovery = (mode: "work" | "code", runId = "run-old"): InterruptedRunSummary =>
    ({kind: "work_code", mode, runId, reason: "timeout", rounds: 3, todoCount: 1, updatedAt: 1});

  test.each([["work","继续"],["code","继续此任务"],["work","Could you finish the other half?"],["code","换个新任务写摘要"]] as const)(
    "ordinary %s text %s does not infer or send a resume id", async (mode, text) => {
      sessions = {"session-a": session("session-a", mode)};
      interrupted["session-a"] = recovery(mode);
      await mount(mode);
      await type(text); await click("#send"); await flush();
      expect(runCalls).toHaveLength(1);
      expect(runCalls[0]).toMatchObject({sessionId:"session-a"});
      expect(runCalls[0].resumeFromRunId).toBeUndefined();
      expect(runCalls[0].messages.at(-1)).toMatchObject({role:"user",content:text});
      expect(page.chatStore.pendingEnqueue).toHaveBeenCalledWith("session-a",expect.not.objectContaining({resumeFromRunId:expect.any(String)}));
  });
  test("obsolete ordinary candidate metadata cannot select or suppress the user's actual request",async()=>{
    sessions={"session-a":session("session-a","work")};
    interrupted["session-a"]=recovery("work","obsolete");await mount("work");
    interrupted["session-a"]=recovery("work","new-candidate");
    await type("继续");await click("#send");await flush();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].resumeFromRunId).toBeUndefined();
    expect(page.chatStore.pendingEnqueue).toHaveBeenCalledTimes(1);
  });
  const desktopRecovery = (mode: ConversationMode = "work", runId = "run-old"): InterruptedRunSummary =>
    ({kind:"desktop",desktopMode:mode,runId,rounds:3,todoCount:1,updatedAt:1});

  test("a stale displayed desktop recovery cannot silently dispatch a different or fresh task", async () => {
    sessions = {"session-a": session("session-a", "work")};
    interrupted["session-a"] = desktopRecovery();
    await mount("work");
    interrupted["session-a"] = desktopRecovery("work", "replacement");
    await type("继续"); await click("#send"); await flush();
    expect(page.chatStore.pendingEnqueue).not.toHaveBeenCalled();
    expect(runCalls).toEqual([]);
  });
  test("no recovery in this mode means an ordinary continue without a saved run id", async () => {
    sessions = {"session-a": session("session-a", "code")};
    interrupted["session-a"]=recovery("work");
    await mount("code");
    expect(buttonByText(t("workspaceNotices.resumeTask"))).toBeUndefined();
    await type("继续"); await click("#send"); await flush();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0].resumeFromRunId).toBeUndefined();
  });
  test("ordinary text while the current Work run is busy retains ordinary queue semantics", async () => {
    sessions = {"session-a": session("session-a", "work")};
    await mount("work");
    await type("first"); await click("#send"); await flush();
    expect(runCalls).toHaveLength(1);
    await type("继续"); await click("#queue-draft"); await flush();
    expect(runCalls).toHaveLength(1);
    expect(queues["session-a"]).toEqual([expect.objectContaining({rawContent:"继续"})]);
    expect(queues["session-a"][0].resumeFromRunId).toBeUndefined();
    expect(page.agui.cancel).not.toHaveBeenCalled();
  });
  test("an asynchronous desktop recovery check cannot enqueue after the user switched sessions", async () => {
    sessions = {"session-a": session("session-a", "work"), "session-b": session("session-b", "work")};
    interrupted["session-a"]=desktopRecovery();
    await mount("work");
    let release!: (value: InterruptedRunSummary | null)=>void;
    const answer=new Promise<InterruptedRunSummary|null>(resolve=>{release=resolve;});
    vi.mocked(page.agui.getInterruptedRun!).mockImplementation(id=>id==="session-a"?answer:Promise.resolve(null));
    await type("继续"); await click("#send");
    await click("#select-b"); await flush();
    await act(async () => release(desktopRecovery())); await flush();
    expect(runCalls).toEqual([]);
    expect(page.chatStore.pendingEnqueue).not.toHaveBeenCalled();
  });
  test("a Main recovery busy rejection never offers a takeover or silently retries", async () => {
    sessions = {"session-a": session("session-a", "code")};
    interrupted["session-a"]=recovery("code");
    acks=[{success:false,error:"AGENT_RUN_RECOVERY_BUSY"}];
    await mount("code");
    await type("继续"); await click("#send"); await flush();
    expect(runCalls).toHaveLength(1);
    expect(buttonByText(t("workspaceNotices.takeoverAndRestart"))).toBeUndefined();
    expect(page.chatStore.pendingCompleteDispatch).toHaveBeenCalledWith("session-a",runCalls[0].userTurnId);
    expect(page.agui.cancel).not.toHaveBeenCalled();
  });
  test("a recovery request rejected as an active-session conflict cannot trigger takeover", async () => {
    sessions = {"session-a": session("session-a", "work")};
    interrupted["session-a"]=desktopRecovery();
    acks=[{success:false,error:"SESSION_RUN_ACTIVE:old-live"}];
    await mount("work");
    await type("继续"); await click("#send"); await flush();
    expect(runCalls).toHaveLength(1);
    expect(buttonByText(t("workspaceNotices.takeoverAndRestart"))).toBeUndefined();
    expect(page.agui.cancel).not.toHaveBeenCalled();
  });
  test("double submitting the same explicit desktop continue sends one exact intent", async () => {
    sessions={"session-a":session("session-a","work")};interrupted["session-a"]=desktopRecovery();
    await mount("work");
    await type("继续"); const button=$<HTMLButtonElement>("#send")!;
    await act(async()=>{button.click();button.click();});await flush();
    expect(runCalls).toHaveLength(1);
    expect(page.chatStore.pendingEnqueue).toHaveBeenCalledTimes(1);
  });
  test("reopening an unconfirmed recovery claim never turns the same user text into an ordinary run",async()=>{
    sessions={"session-a":session("session-a","work",[{id:"previous-resume",role:"user",content:"继续",at:1}])};
    dispatching["session-a"]="previous-resume"; dispatchResumeIds["session-a"]="run-old";
    interrupted["session-a"]=recovery("work");
    await mount("work");await flush();
    expect(runCalls).toEqual([]);
    expect(page.chatStore.pendingCompleteDispatch).toHaveBeenCalledWith("session-a","previous-resume");
    expect(sessions["session-a"].messages).toHaveLength(1);
  });
  test("same-session store refresh during enqueue does not retire this window's explicit desktop resume",async()=>{
    sessions={"session-a":session("session-a","work")};interrupted["session-a"]=desktopRecovery();
    await mount("work");
    const mock=vi.mocked(page.chatStore.pendingEnqueue);
    const original=mock.getMockImplementation()!;
    mock.mockImplementationOnce(async (...args)=>{
      const reply=await original(...args);
      historyChange?.();
      await new Promise<void>(resolve=>setTimeout(resolve,0));
      return reply;
    });
    await type("继续"); await click("#send"); await flush();
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]).toMatchObject({sessionId:"session-a",resumeFromRunId:"run-old"});
  });
  test("the original desktop recovery button still works and does not consume the current draft", async () => {
    sessions = {"session-a": session("session-a", "work")};
    interrupted["session-a"]={kind:"desktop",desktopMode:"work",runId:"run-old",rounds:3,todoCount:1,updatedAt:1};
    await mount("work");
    await type("my separate draft");
    await act(async()=>buttonByText(t("workspaceNotices.resumeTask"))!.click()); await flush();
    expect(runCalls[0]).toMatchObject({resumeFromRunId:"run-old"});
    expect($("#draft")?.textContent).toBe("my separate draft");
  });

  test("B1 chat: no resume entry is offered for a non-desktop interruption", async () => {
    sessions = { "session-a": session("session-a", "chat"), "session-b": session("session-b", "chat") };
    interrupted["session-a"] = { kind: "work_code", runId: "run-old", mode: "work", reason: "timeout", updatedAt: 1, rounds: 3, todoCount: 0 };
    await mount("chat");
    expect(buttonByText(t("workspaceNotices.resumeTask"))).toBeUndefined();
    expect(page.agui!.getInterruptedRun).toHaveBeenCalledWith("session-a");
    expect(runCalls).toEqual([]);
  });
  test.each([false, true])("B4: a takeover timeout pauses only the original session (old run finished before reply: %s)", async (endedBeforeReply) => {
    sessions = { "session-a": session("session-a", "code"), "session-b": session("session-b", "code") };
    let reply!: (value: Ack) => void;
    acks = [
      { success: false, error: "SESSION_RUN_ACTIVE:old-a" },
      new Promise<Ack>(resolve => { reply = resolve; }),
    ];
    await mount("code");
    const restart = t("workspaceNotices.takeoverAndRestart");
    const waiting = t("workspaceNotices.takeoverWaiting");
    const timeout = t("workspaceNotices.takeoverStuck");
    await type("first"); await click("#send"); await flush();
    const firstId = runCalls[0].userTurnId;
    await act(async () => { buttonByText(restart)!.click(); }); await flush();
    expect(buttonByText(waiting)?.disabled).toBe(true);
    if (endedBeforeReply) { await act(async () => finishRun("old-a")); await flush(); }
    await act(async () => { reply({ success: false, error: "Error invoking remote method: Error: SESSION_RUN_TAKEOVER_STUCK:old-a" }); });
    await flush();
    expect(buttonByText(waiting)).toBeUndefined();
    expect(buttonByText(restart)).toBeUndefined();
    if (!endedBeforeReply) {
      expect(host.textContent).toContain(timeout);
      const claimsBefore = await claims();
      await type("queued"); await click("#send"); await flush();
      await act(async () => { finishRun("not-old-a"); emit({ type: "RUN_ERROR", runId: "old-a", code: "E_HARNESS_FAILURE" }); }); await flush();
      expect(await claims()).toEqual(claimsBefore);
      expect(runCalls).toHaveLength(2);
      expect(queues["session-a"].map(item => item.visibleContent)).toEqual(["queued"]);
      await click("#select-b"); await flush();
      expect(host.textContent).not.toContain(timeout);
      await type("other session"); await click("#send"); await flush();
      expect(runCalls[2].sessionId).toBe("session-b");
      await act(async () => finishRun("run-3")); await flush();
      expect(runCalls).toHaveLength(3);
      await click("#select-a"); await flush();
      await act(async () => { finishRun("old-a"); finishRun("old-a"); }); await flush();
    }
    expect(runCalls.filter(call => call.sessionId === "session-a").map(call => [call.userTurnId, call.takeoverFromRunId]))
      .toEqual([[firstId, undefined], [firstId, "old-a"], [firstId, undefined]]);
    if (!endedBeforeReply) {
      await act(async () => finishRun("run-4")); await flush();
      expect(runCalls[4].sessionId).toBe("session-a");
      expect(sessions["session-a"].messages.filter(item => item.role === "user").map(item => item.content)).toEqual(["first", "queued"]);
    }
  });
  test("B4: if only a run error is delivered, a manual retry still goes through the old run's guard", async () => {
    sessions = { "session-a": session("session-a", "code") };
    acks = [
      { success: false, error: "SESSION_RUN_ACTIVE:old-a" },
      { success: false, error: "SESSION_RUN_TAKEOVER_STUCK:old-a" },
    ];
    await mount("code"); await type("first"); await click("#send"); await flush();
    await act(async () => { buttonByText(t("workspaceNotices.takeoverAndRestart"))!.click(); }); await flush();
    await act(async () => emit({ type: "RUN_ERROR", runId: "old-a", code: "E_HARNESS_FAILURE" })); await flush();
    expect(runCalls).toHaveLength(2);
    await act(async () => { buttonByText(t("workspaceNotices.takeoverRetry"))!.click(); }); await flush();
    expect(runCalls.map(call => [call.userTurnId, call.takeoverFromRunId]))
      .toEqual([[runCalls[0].userTurnId, undefined], [runCalls[0].userTurnId, "old-a"], [runCalls[0].userTurnId, "old-a"]]);
    expect(buttonByText(t("workspaceNotices.takeoverRetry"))).toBeUndefined();
    await act(async () => finishRun("run-3")); await flush();
  });
  test("B2: a send that meets an old run shows one restart card, queues further sends and takes over once", async () => {
    sessions = { "session-a": session("session-a", "code"), "session-b": session("session-b", "code") };
    acks = [{ success: false, error: "SESSION_RUN_ACTIVE:run-before-refresh" }];
    await mount("code");
    const restartCards = () => [...host.querySelectorAll("button")].filter(button => button.textContent === t("workspaceNotices.takeoverAndRestart"));
    await type("first question"); await click("#send"); await flush();
    const first = runCalls[0].userTurnId;
    expect(runCalls).toHaveLength(1);
    expect(restartCards()).toHaveLength(1);
    expect(dispatching["session-a"]).toEqual(first);
    // A second send while the conflict stands only queues; the first claim stays intact.
    const claimsBefore = await claims();
    await type("second question"); await click("#send"); await flush();
    expect(runCalls).toHaveLength(1);
    expect(restartCards()).toHaveLength(1);
    expect(await claims()).toEqual(claimsBefore);
    expect(texts("#queue li")).toEqual(["second questionx"]);
    await act(async () => { restartCards()[0].click(); }); await flush();
    expect(runCalls.map(call => [call.userTurnId, call.takeoverFromRunId])).toEqual([[first, undefined], [first, "run-before-refresh"]]);
    expect(restartCards()).toHaveLength(0);
    expect(dispatching["session-a"]).toBeUndefined();
    finishRun("run-2"); await flush();
    // The queued second message is consumed once, after the takeover run has settled.
    expect(runCalls).toHaveLength(3);
    expect((await claims()).slice(claimsBefore.length)).toEqual([["session-a", `claimed ${runCalls[2].userTurnId}`]]);
    expect(sessions["session-a"].messages.map(item => [item.role, item.content || item.runSnapshot?.terminalStatus])).toEqual([
      ["user", "first question"], ["model", "success"], ["user", "second question"], ["model", undefined],
    ]);
    expect(sessions["session-b"].messages).toEqual([]);
    expect(page.agui!.cancel).not.toHaveBeenCalled();
    // Recovery notices hide while a run is active, so the card is checked again once every run has settled.
    finishRun("run-3"); await flush();
    expect(restartCards()).toHaveLength(0);
  });

  test.each(["work", "code"] as const)("a committed insertion leaves the queue, then joins the live %s timeline once delivered", async mode => {
    sessions = { "session-a": session("session-a", mode), "session-b": session("session-b", mode) };
    await mount(mode);
    await type("start"); await click("#send"); await flush();
    await type("add this"); await click("#send"); await flush();
    expect(texts("#queue li")).toEqual(["add thisx"]);
    const [queued] = queues["session-a"];
    const owner = runCalls[0].assistantTurnId!;
    const runCount = runCalls.length;
    const round = (id: string, action: string) => emit({ type: "CUSTOM", name: "firefly.round", value: { roundId: id, action }, runId: "run-1" });
    const tool = (id: string, name: string) => emit({ type: "TOOL_CALL_START", toolCallId: id, toolCallName: name, runId: "run-1" });
    await act(async () => { round("round-0", "start"); tool("read", "read_file"); round("round-0", "end"); });
    await flush();
    queues["session-a"] = [];
    sessions["session-a"].messages.push({ id: queued.id, role: "user", content: queued.visibleContent, at: 3,
      runInsertion: { version: 1, runId: "run-1", assistantTurnId: owner, sequence: 1, revision: 1 } });
    await act(async () => { historyChange!({ runInsertionSessionId: "session-a" }); });
    await flush();
    expect(texts("#queue li")).toEqual([]);
    expect(texts("#messages [data-role='user']")).toEqual(["start", "add this"]);
    expect($(`#messages [data-id="${owner}"]`)).not.toBeNull();
    expect(runCalls).toHaveLength(runCount);
    await act(async () => { round("round-1", "start"); tool("write", "write_file"); });
    await flush();
    const committed = sessions["session-a"].messages.find(message => message.id === queued.id)!;
    committed.runInsertion!.delivery = { round: 1, order: 1 };
    await act(async () => {
      historyChange!({ runInsertionSessionId: "session-a" });
      historyChange!({ runInsertionSessionId: "session-a" });
    });
    await flush();
    expect(texts("#messages [data-role='user']")).toEqual(["start"]);
    expect(texts(`#messages [data-id="${owner}"] [data-timeline-step]`)).toEqual(["read_file", "add this", "write_file"]);
    expect(texts("#queue li")).toEqual([]);
    expect(runCalls).toHaveLength(runCount);
    await act(async () => { finishRun("run-1"); }); await flush();
  });

  test("B5: while a run is busy, two sends queue in order and removing one touches only that id", async () => {
    sessions = { "session-a": session("session-a", "work"), "session-b": session("session-b", "work") };
    queues["session-b"] = [{ id: "b-waiting", rawContent: "Neighbour task", visibleContent: "Neighbour task", enqueuedAt: 1 }];
    await mount("work");
    await type("start the review"); await click("#send"); await flush();
    expect(runCalls).toHaveLength(1);
    await type("then check the tests"); await click("#send"); await flush();
    expect(texts("#draft")).toEqual([""]);
    await type("and update the notes"); await click("#send"); await flush();
    const [second, third] = queues["session-a"].map(item => item.id);
    expect(queues["session-a"].map(item => item.rawContent)).toEqual(["then check the tests", "and update the notes"]);
    expect(texts("#queue li")).toEqual(["then check the testsx", "and update the notesx"]);
    await click(`[data-remove="${second}"]`); await flush();
    expect(page.chatStore!.pendingRemove).toHaveBeenCalledTimes(1);
    expect(page.chatStore!.pendingRemove).toHaveBeenCalledWith("session-a", second);
    expect(queues["session-a"].map(item => item.id)).toEqual([third]);
    expect(texts("#queue li")).toEqual(["and update the notesx"]);
    // Queued text never enters the formal history before it is claimed.
    expect(sessions["session-a"].messages.map(item => item.content).filter(Boolean)).toEqual(["start the review"]);
    expect(queues["session-b"].map(item => item.id)).toEqual(["b-waiting"]);
    finishRun("run-1"); await flush();
    expect(runCalls.map(call => call.userTurnId)).toEqual([runCalls[0].userTurnId, third]);
    expect(sessions["session-a"].messages.some(item => item.id === second)).toEqual(false);
    expect(runCalls.every(call => call.sessionId === "session-a")).toEqual(true);
  });

  test.each([
    ["a store refusal", "error"],
    ["a transport error", new Error("ipc channel closed")],
  ] as const)("B8: after %s the draft and attachment stay, nothing runs, and the retry keeps one stable entry", async (_label, failure) => {
    sessions = { "session-a": session("session-a", "work"), "session-b": session("session-b", "work") };
    await mount("work");
    nextFiles.push(new File(["notes"], "brief.txt", { type: "text/plain" })); await click("#attach"); await flush();
    await type("summarise the brief");
    enqueueReplies = [failure];
    await click("#send"); await flush();
    expect(texts("#draft")).toEqual(["summarise the brief"]);
    expect(texts("#attachments li")).toEqual(["brief.txt"]);
    expect(runCalls).toEqual([]);
    expect(queues["session-a"] ?? []).toEqual([]);
    expect(sessions["session-a"].messages).toEqual([]);
    await click("#send"); await flush();
    const attempts = (page.chatStore!.pendingEnqueue as unknown as { mock: { calls: Array<[string, { id: string }]> } }).mock.calls;
    expect(attempts.map(([sessionId, entry]) => [sessionId, entry.id])).toEqual([["session-a", attempts[0][1].id], ["session-a", attempts[0][1].id]]);
    expect(runCalls.map(call => call.userTurnId)).toEqual([attempts[0][1].id]);
    expect(sessions["session-a"].messages.filter(item => item.role === "user").map(item => item.id)).toEqual([attempts[0][1].id]);
    expect(texts("#draft")).toEqual([""]);
    expect(texts("#attachments li")).toEqual([]);
  });

  test("B9: typing and attaching while the enqueue is pending survives the earlier send", async () => {
    sessions = { "session-a": session("session-a", "code"), "session-b": session("session-b", "code") };
    await mount("code");
    nextFiles.push(new File(["a"], "first.txt", { type: "text/plain" })); await click("#attach"); await flush();
    await type("send the first one");
    let release!: () => void;
    enqueueReplies = [new Promise<void>(resolve => { release = resolve; })];
    await click("#send"); await flush();
    expect(texts("#draft")).toEqual(["send the first one"]);
    await type("a follow-up thought");
    nextFiles.push(new File(["b"], "second.txt", { type: "text/plain" })); await click("#attach"); await flush();
    await act(async () => { release(); }); await flush();
    expect(queues["session-a"] ?? []).toEqual([]);
    expect(runCalls).toHaveLength(1);
    expect(sessions["session-a"].messages[0]).toMatchObject({ role: "user", content: "send the first one" });
    expect(texts("#draft")).toEqual(["a follow-up thought"]);
    expect(texts("#attachments li")).toEqual(["second.txt"]);
  });
});

/** Main broadcasts an approval to every window; the page decides which conversation owns it. */
function requestApproval(id: string, runId?: string) {
  const request: PermissionApprovalRequest = { id, toolId: "file_editor", toolName: "Edit file", toolDescription: "Edit a workspace file",
    risk: "fs-write", args: { path: `${id}.md` }, ...(runId ? { runId } : {}) };
  for (const listener of [...approvalListeners]) listener(request);
}
/** The real permission panel ComposerSlot shows, identified by the target path each request carries. */
const card = () => $(".ff-interaction-panel") ? texts(".ff-interaction-panel dd[title]") : null;
const writes = () => (page.chatStore!.upsert as unknown as { mock: { calls: Array<[string, ChatMessage]> } }).mock.calls.map(([id]) => id);

describe("ChatPage package G: approval ownership", () => {
  test("reject-and-stop uses the dedicated IPC and never renders untrusted receipt text", async () => {
    sessions = { "session-a": session("session-a", "work"), "session-b": session("session-b", "work") };
    const stop = vi.fn(async () => ({ok:true as const, summary:"write-file" as const, path:"DO_NOT_RENDER"}));
    await mount("work", () => { approvals.rejectAndStopApproval = stop; });
    await type("save"); await click("#send"); await flush();
    await act(async () => {
      for (const listener of approvalListeners) listener({id:"a", runId:"run-1", toolCallId:"c", toolId:"write_file",
        toolName:"Write", toolDescription:"Write", risk:"fs-write", args:{path:"private.md"}, canRejectAndStop:true});
    });
    await act(async () => { buttonByText(t("interaction.rejectAndStop"))!.click(); }); await flush();
    expect(stop).toHaveBeenCalledExactlyOnceWith("a", "session-a", "run-1", "c");
    expect(approvals.resolvePermissionApproval).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(t("interaction.stoppedWrite"));
    expect(document.body.innerHTML).not.toContain("DO_NOT_RENDER");
    expect(card()).toBeNull();
    await click("#select-b"); await flush();
    expect(document.body.textContent).not.toContain(t("interaction.stoppedWrite"));
  });
  test("a late rejection receipt never unlocks a newer pending decision", async () => {
    sessions = { "session-a": session("session-a", "work") };
    let settle!: Parameters<SettingsApprovalApi["onPermissionApprovalSettled"]>[0];
    let finish!: (value: {ok:true; summary:"write-file"}) => void;
    const pending = new Promise<{ok:true; summary:"write-file"}>(resolve => { finish = resolve; });
    await mount("work", () => {
      approvals.onPermissionApprovalSettled = cb => { settle = cb; return () => {}; };
      approvals.rejectAndStopApproval = () => pending;
      approvals.resolvePermissionApproval = () => new Promise(() => {});
    });
    await type("save"); await click("#send"); await flush();
    await act(async () => {
      for (const listener of approvalListeners) listener({id:"a", runId:"run-1", toolCallId:"c", toolId:"write_file",
        toolName:"Write", toolDescription:"Write", risk:"fs-write", args:{}, canRejectAndStop:true});
    });
    await act(async () => { buttonByText(t("interaction.rejectAndStop"))!.click(); });
    await act(async () => { settle({id:"a", reason:"answered"}); requestApproval("b", "run-1"); });
    await act(async () => { buttonByText(t("interaction.deny"))!.click(); });
    expect(buttonByText(t("interaction.allow"))!.disabled).toBe(true);
    await act(async () => { finish({ok:true,summary:"write-file"}); });
    expect(buttonByText(t("interaction.allow"))!.disabled).toBe(true);
    expect(document.body.textContent).not.toContain(t("interaction.stoppedWrite"));
  });

  test("G1: a background run's approval belongs to its own session and never shows in the visible one", async () => {
    sessions = { "session-a": session("session-a", "code"), "session-b": session("session-b", "code") };
    await mount("code");
    await type("edit the notes"); await click("#send"); await flush();
    expect(runCalls.map(call => call.sessionId)).toEqual(["session-a"]);
    await click("#select-b"); await flush();
    const before = writes().length;
    await act(async () => { requestApproval("approve-1", "run-1"); }); await flush();
    expect(card()).toBeNull();
    expect(writes().slice(before).every(id => id === "session-a")).toEqual(true);
    expect(sessions["session-b"].messages).toEqual([]);
    await click("#select-a"); await flush();
    expect(card()).toEqual(["approve-1.md"]);
    expect(approvals.resolvePermissionApproval).not.toHaveBeenCalled();
    await act(async () => { buttonByText(t("interaction.allow"))!.click(); }); await flush();
    expect(approvals.resolvePermissionApproval).toHaveBeenCalledExactlyOnceWith("approve-1", true);
    expect(runCalls).toHaveLength(1);
  });

  test.each([
    ["G1", "an unknown run", "session-a", "run-gone"],
    ["G1", "an unknown run", "session-b", "run-gone"],
    ["G3", "no run", "session-a", undefined],
    ["G3", "no run", "session-b", undefined],
  ] as const)("%s: an approval naming %s lands nowhere while %s is visible", async (_task, _label, visible, runId) => {
    sessions = { "session-a": session("session-a", "work"), "session-b": session("session-b", "work") };
    await mount("work");
    await type("summarise the logs"); await click("#send"); await flush();
    if (visible === "session-b") { await click("#select-b"); await flush(); }
    const before = writes().length;
    await act(async () => { requestApproval("approve-stray", runId); }); await flush();
    expect(card()).toBeNull();
    await click(visible === "session-a" ? "#select-b" : "#select-a"); await flush();
    expect(card()).toBeNull();
    // No checkpoint is written for a card nobody owns, and nothing is answered or dispatched on its behalf.
    // A card without a run id is answered in the toast window instead (G3; covered by the toast tests).
    expect(writes().slice(before)).toEqual([]);
    expect(approvals.resolvePermissionApproval).not.toHaveBeenCalled();
    expect(runCalls.map(call => call.sessionId)).toEqual(["session-a"]);
    expect(sessions["session-b"].messages).toEqual([]);
  });
});

test("an explicit continue message reopens the interrupted desktop task in its own Chat session", async () => {
  sessions = { "session-a": session("session-a", "chat"), "session-b": session("session-b", "chat") };
  interrupted["session-a"] = { kind: "desktop", runId: "desktop-old", rounds: 2, todoCount: 0, updatedAt: 1, desktopMode: "chat" };
  await mount("chat");
  await type("\u7ee7\u7eed");
  await click("#send");
  await flush();
  expect(runCalls).toHaveLength(1);
  expect(runCalls[0]).toMatchObject({ sessionId: "session-a", resumeFromRunId: "desktop-old" });
});
