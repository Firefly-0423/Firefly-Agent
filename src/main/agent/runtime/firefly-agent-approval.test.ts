import { createInteractiveExecutionExclusion } from "../../base/lifecycle/interactive-execution-exclusion";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastValueFrom, toArray } from "rxjs";
import { EventType } from "@ag-ui/core";
import type { ApprovalRequest } from "../../../shared/permission-approval";
import { IPC } from "../../../shared/ipc-channels";

const host = vi.hoisted(() => ({ root: "", send: vi.fn(), handle: vi.fn(), llm: vi.fn() }));
vi.mock("electron", () => ({ app: { getPath: () => host.root, on: vi.fn(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: host.send } }] },
  ipcMain: { handle: host.handle } }));
vi.mock("../loop/agent-loop-llm", async importActual => {
  const actual = await importActual<typeof import("../loop/agent-loop-llm")>();
  return {
    callLLM: (...args: Parameters<typeof actual.callLLM>) => args[0].model === "p21-private-background-fixture"
      ? actual.callLLM(...args) : host.llm(...args),
    summarizeHistory: vi.fn(),
  };
});
vi.mock("../../model/providers", async original => {
  const actual = await original<typeof import("../../model/providers")>();
  return { ...actual, getAdapterForConfig: (config: VendorConfig) => config.model === "p21-private-background-fixture"
    ? actual.getAdapterForConfig(config) : { id: "g2-model" } };
});
vi.mock("../../base/storage/token-usage-store", () => ({ recordMessage: vi.fn(), recordPluginCall: vi.fn(),
  recordModelCall: vi.fn(), recordToolCall: vi.fn(), recordUsage: vi.fn(), recordRequest: vi.fn() }));

import { FireflyAgent, type FireflyRunOptions } from "./firefly-agent";
import { toolRegistry, type ToolDefinition } from "../../tooling/registry/tool-registry";
import { cancelPendingApprovalsForRun, registerPermissionIpc, setCurrentLevel } from "../../platform/permission/permission";
import { prepareAgentLoopRun } from "./adapter/run-preparation";
import { prepareToolRuntime } from "./adapter/tool-runtime";
import { getTaskSessionStore } from "../tasks/task-session-store";
import { openTaskModelBudget } from "./task-model-budget-owner";
import { runInTaskModelBudget } from "../../model/context/task-model-budget";
import { SPECIALIST_AGENTS } from "../../../shared/specialist-agents";
import { answerApproval, getPendingApproval } from "../../platform/permission/permission";
import { createApprovalReview } from "../../platform/toast/approval-review";
import { getConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { getAgentRunStore } from "../loop/run-store";
import { createTranscriptSink } from "../loop/transcript-sink";
import { createDesktopControlOwner } from "./desktop-control-owner";
import { createDesktopControlTool } from "./desktop-control-tool";
import { composePromptLayers, type PromptLayers } from "../../model/prompt/prompt-layers";
import { isTrustedInternalTranscriptMessage } from "../../model/prompt/internal-transcript";
import { liveDesktopObservation } from "../../model/prompt/desktop-observation";
import { ResponsesAdapter } from "../../model/providers/responses-adapter";
import type { ChatMessage, ChatResponse, ToolSpec, VendorConfig } from "../../model/providers/types";
import type { AgentLoopConfig } from "../loop/types";

const execute = vi.fn(async () => "g2 saved");
const tool: ToolDefinition = { id: "g2_save", name: "G2 save", description: "Synthetic approval probe", enabled: true,
  risk: "fs-write", effectKind: "read", inputSchema: { type: "object", properties: {} }, execute };
const call = { id: "g2-call", name: tool.id, arguments: "{}" };
const cards = () => host.send.mock.calls.filter(([channel]) => channel === IPC.PERMISSION_APPROVAL_REQUEST)
  .map(([, card]) => card as ApprovalRequest);
function options(mode: "chat" | "work" | "code", runId: string): FireflyRunOptions {
  return { runId, conversationId: `g2-${mode}`, conversationMode: mode, executionMode: mode === "chat" ? "chat" : "work",
    tools: [tool], settings: { provider: "custom", baseUrl: "https://fixture.invalid/v1", model: "fixture", apiKey: "", contextWindowTokens: 96_000 },
    messages: [{ role: "user", content: "Save synthetic note" }], toolSystemContent: "", soulSystemBaseContent: "Synthetic",
    timeoutMs: 0, maxToolRounds: 3 };
}
function expectedCard(runId: string, origin = {}) {
  return { id: expect.stringMatching(/^approve-/), toolId: tool.id, toolName: tool.name,
    toolDescription: tool.description, args: {}, risk: "fs-write", runId, toolCallId: call.id, ...origin };
}
beforeEach(() => {
  host.root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-g2-"));
  host.send.mockReset(); host.handle.mockReset(); host.llm.mockReset(); execute.mockClear();
  registerPermissionIpc();
  setCurrentLevel("per-action");
  toolRegistry.register(tool);
  host.llm.mockResolvedValueOnce({ text: "", toolCalls: [call], finishReason: "tool_calls", raw: {},
    assistantMessage: { role: "assistant", content: "", toolCalls: [call] } })
    .mockResolvedValue({ text: "Saved", toolCalls: [], finishReason: "stop", raw: {},
      assistantMessage: { role: "assistant", content: "Saved" } });
});
afterEach(() => {
  for (const card of cards()) if (card.runId) cancelPendingApprovalsForRun(card.runId);
  toolRegistry.unregister(tool.id);
  fs.rmSync(host.root, { recursive: true, force: true });
});

const desktopCases = [
  ["chat", true, "complete"], ["chat", false, "complete"],
  ["work", true, "complete"], ["work", false, "complete"],
  ["code", true, "complete"], ["code", false, "complete"],
  ["code", true, "cancel"],
] as const;

it.each(desktopCases)("%s with trusted desktop=%s (%s) serializes only the authorized, live observation", async (mode, trusted, ending) => {
  const runId = "desktop-vision-" + mode + "-" + trusted + "-" + ending;
  const config = options(mode, runId);
  const grant = { mode: "foreground" as const, grantedAt: 1, expiresAt: 2 };
  const control = new AbortController();
  const userCancel = new AbortController();
  const close = vi.fn().mockResolvedValue(undefined);
  const snapshotId = "fixture-snapshot";
  const pngDataUrl = "data:image/png;base64,VklTSU9OX0ZJWFRVUkU=";
  const observe = vi.fn().mockResolvedValue({ snapshotId, nodes: [],
    image: { png: Buffer.from("VISION_FIXTURE"), width: 80, height: 40 } });
  const pick = vi.fn().mockResolvedValue({ hwnd: 33, pid: 321, processStart: "99", title: "Demo", app: "draft.exe", windowClass: "Fixture" });
  const owner = createDesktopControlOwner({
      tryAcquireExclusive: createInteractiveExecutionExclusion().tryAcquire.bind(undefined, "cua"), getGrant: () => grant, grantSignal: () => control.signal,
    isGrantCurrent: value => value === grant, pick, executor: () => ({ observe, act: vi.fn(), close }),
    getForegroundDisplay: () => ({ left: 0, top: 0, width: 80, height: 40 }),
    screenExecutor: () => ({ observe, act: vi.fn(), close }),
    beginForeground: () => ({ acting: vi.fn(), release: vi.fn() }) });
  const desktop = createDesktopControlTool(owner, () => true);
  toolRegistry.register(desktop);
  const calls = [{ id: "observe-call", name: desktop.id, arguments: '{"kind":"observe"}' }];
  const adapter = new ResponsesAdapter("offline-desktop", {
    id: "offline-desktop", displayName: "Offline Responses", transport: "openai", baseUrl: "https://fixture.invalid/v1",
    authStyle: "bearer", defaultModel: "fixture", supportsTools: true, supportsThinking: false,
    thinkingField: null, cacheStrategy: "none", testStrategy: "text",
  });
  type WireBlock = { type: string; text?: string; image_url?: string };
  const wire: Array<{
    body: string;
    blocks: WireBlock[];
    proof: ReturnType<typeof liveDesktopObservation>;
    effort: boolean[];
    observationCalls: number;
  }> = [];
  // The two replies are fixtures. Compose, validate and serialize the actual Main
  // messages during the run (while any transient proof is still live).
  host.llm.mockReset().mockImplementation(async (vendor: VendorConfig, layers: PromptLayers, messages: ChatMessage[],
    tools: ToolSpec[], _config: AgentLoopConfig, signal?: AbortSignal): Promise<ChatResponse> => {
    const projected = composePromptLayers(layers, messages);
    const proof = liveDesktopObservation(projected.messages);
    const body = adapter.buildStreamRequest({
      model: vendor.model, messages: projected.messages, promptLayers: projected.metadata, tools,
    }, vendor).body;
    const input: Array<{ content?: WireBlock[] }> = JSON.parse(body).input;
    wire.push({ body, blocks: input.flatMap(item => Array.isArray(item.content) ? item.content : []), proof,
      effort: messages.filter(message => message.internal?.kind === "effort_policy").map(isTrustedInternalTranscriptMessage),
      observationCalls: observe.mock.calls.length });
    if (wire.length === 1) return { text: "", toolCalls: calls, finishReason: "tool_calls", raw: {},
      assistantMessage: { role: "assistant", content: "", toolCalls: calls } };
    if (ending === "cancel") {
      userCancel.abort();
      signal?.throwIfAborted(); // Match an offline transport honoring the real run signal.
    }
    return { text: "Observed", toolCalls: [], finishReason: "stop", raw: {},
      assistantMessage: { role: "assistant", content: "Observed" } };
  });
  try {
    const agent = new FireflyAgent({ threadId: config.conversationId! });
    const events = await lastValueFrom(agent.runWithEvents({
      ...config, signal: userCancel.signal, tools: [desktop],
      ...(trusted ? { isDesktopControlCurrent: () => true } : {}),
    }).pipe(toArray()));
    expect(events.filter(event => event.type === EventType.RUN_FINISHED)).toEqual([
      expect.objectContaining({ runId, result: expect.objectContaining({ status: ending === "cancel" ? "cancelled" : "success" }) }),
    ]);
    expect(pick).not.toHaveBeenCalled();
    expect(cards()).toHaveLength(0);
    expect(wire).toHaveLength(2);
    const [first, second] = wire;
    const expectNoDesktop = (frame: typeof first) => {
      expect(frame.proof).toBeUndefined();
      expect(frame.observationCalls).toBe(0);
      expect(frame.blocks.some(part => part.type === "input_image")).toBe(false);
      expect(frame.body).not.toContain(pngDataUrl);
      expect(frame.body).not.toContain(snapshotId);
      expect(frame.body).not.toContain("这是桌面工具回传的整屏观察");
    };
    expectNoDesktop(first);
    expect(first.effort).toEqual(mode === "chat" ? [] : [true]);
    expect(first.blocks.some(part => part.type === "input_text" && part.text?.startsWith("[EFFORT_POLICY]\n")))
      .toBe(mode !== "chat");
    if (!trusted) {
      expectNoDesktop(second);
      expect(observe).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      return;
    }
    expect(second.observationCalls).toBe(1);
    expect(observe).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(second.proof).toMatchObject({ runId, sessionId: config.conversationId });
    expect(second.blocks.filter(part => part.type === "input_image"))
      .toEqual([{ type: "input_image", image_url: pngDataUrl }]);
    expect(second.blocks).toContainEqual({ type: "input_text", text: expect.stringContaining("本轮聊天里已经收到的用户任务（不是从截图读到的）：\"Save synthetic note\"") });
    expect(control.signal.aborted).toBe(false);
    expect(() => second.proof!.assertCurrent()).toThrow("MEMORY_CONTEXT_OBSERVATION_STALE");
  } finally {
    control.abort();
    toolRegistry.unregister(desktop.id);
    await owner.stop();
  }
});

it.each(["complete", "target-changed"] as const)("keeps March 7's Code desktop task and model turns isolated (%s)", async variant => {
  const runId = "private-desktop-code-" + variant;
  const config = options("code", runId);
  const objective = "在空白测试文档输入 M7_FIXTURE_TEXT，核对后结束";
  const grant = { mode: "background" as const, grantedAt: 1, expiresAt: 2 };
  const foreground = { mode: "foreground" as const, surface: "display" as const, grantedAt: 1, expiresAt: 2 };
  const control = new AbortController();
  const epoch = new AbortController();
  const close = vi.fn().mockResolvedValue(undefined);
  let index = 0;
  const observe = vi.fn(async () => {
    const round = index++;
    return { snapshotId: "synthetic-frame-" + round,
      nodes: [{ role: "Edit", name: "synthetic editor", elementRef: "editor-" + round }] };
  });
  const act = vi.fn().mockResolvedValue({ state: "confirmed" });
  const choose = vi.fn(async () => ({ hwnd: 5, pid: 12, processStart: "1", title: "PRIVATE_WINDOW_TITLE",
    app: "fixture.exe", windowClass: "Fixture" }));
  const authorize = vi.fn(async (mode: string) => mode === "background" ? grant : null);
  const screenExecutor = vi.fn(() => { throw Error("foreground must not run for March 7"); });
  const owner = createDesktopControlOwner({
      tryAcquireExclusive: createInteractiveExecutionExclusion().tryAcquire.bind(undefined, "cua"),
    getGrant: () => foreground, authorize, grantSignal: () => control.signal, isGrantCurrent: value => value === grant || value === foreground,
    pick: choose, executor: () => ({ observe, act, close }),
    getForegroundDisplay: () => null, screenExecutor, beginForeground: () => null,
  });
  const desktop = createDesktopControlTool(owner, () => true);
  const wires: Array<{ request: Request; text: string }> = [];
  const sender = vi.fn(async (source: Request, init?: RequestInit) => {
    const request = new Request(source, init);
    wires.push({ request, text: await request.clone().text() });
    const round = wires.length;
    // When the visible target changes and immediately returns, its dynamic
    // callback may look current again, but the in-flight epoch is dead.
    if (variant === "target-changed" && round === 2) epoch.abort();
    const args = round <= 3 ? { kind: "observe" } : round === 4
      ? { kind: "type", snapshotId: "synthetic-frame-2", elementRef: "editor-2", text: "M7_FIXTURE_TEXT" }
      : round === 5 ? { kind: "finish" } : undefined;
    const delta = args
      ? { role: "assistant", tool_calls: [{ index: 0, id: "m7-tool-" + round, type: "function",
        function: { name: desktop.id, arguments: JSON.stringify(args) } }] }
      : { role: "assistant", content: "M7_FIXTURE_COMPLETE" };
    const response = { id: "m7-chunk-" + round, object: "chat.completion.chunk", created: 1,
      model: "p21-private-background-fixture", choices: [{ index: 0, delta, finish_reason: args ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 64, completion_tokens: 10, total_tokens: 74 } };
    return new Response("data: " + JSON.stringify(response) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  vi.stubGlobal("fetch", sender);
  toolRegistry.register(desktop);
  try {
    const run = new FireflyAgent({ threadId: config.conversationId! }).runWithEvents({
      ...config, maxToolRounds: 7, isDesktopControlCurrent: () => true, tools: [desktop, tool],
      desktopOperatorRequest: objective, desktopControlTargetSignal: epoch.signal,
      messages: [{ role: "user", content: "PRIVATE_PARENT_HISTORY_CANARY" },
        { role: "assistant", content: "Parent history is not Desktop Operator input." }, ...config.messages],
      settings: { ...config.settings, provider: "自定义端点（本地）", baseUrl: "http://127.0.0.1:49151/v1", apiKey: "",
        model: "p21-private-background-fixture", explicitTransport: "openai", multimodal: false } as FireflyRunOptions["settings"],
    });
    const events = await lastValueFrom(run.pipe(toArray()));
    const expectedRounds = variant === "target-changed" ? 2 : 6;
    expect(sender).toHaveBeenCalledTimes(expectedRounds);
    expect(host.llm).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(cards()).toHaveLength(0);
    expect(events.filter(event => event.type === EventType.RUN_FINISHED)).toEqual([
      expect.objectContaining({ runId, result: expect.objectContaining({
        status: variant === "target-changed" ? "cancelled" : "success",
      }) }),
    ]);
    expect(authorize).toHaveBeenCalledExactlyOnceWith("background", expect.objectContaining({ lane: "march7" }));
    expect(choose).toHaveBeenCalledOnce();
    expect(screenExecutor).not.toHaveBeenCalled();
    const recorded = JSON.stringify(getAgentRunStore(host.root).get(runId));
    expect(recorded).not.toContain("PRIVATE_PARENT_HISTORY_CANARY");
    type WireMessage = { content?: Array<{ type: string; image_url: { url: string } }> | string };
    const pics = (body: { messages: WireMessage[] }) => body.messages.flatMap(message =>
      Array.isArray(message.content) ? message.content.filter(block => block.type === "image_url").map(block => block.image_url.url) : []);
    for (const [round, { request, text }] of wires.entries()) {
      const body = JSON.parse(text);
      expect(request.url).toBe("http://127.0.0.1:49151/v1/chat/completions");
      expect(request.redirect).toBe("error");
      expect(["authorization", "cookie", "x-api-key"].some(name => request.headers.has(name))).toBe(false);
      expect(text).toContain(objective);
      expect(text).not.toContain("PRIVATE_PARENT_HISTORY_CANARY");
      expect(text).not.toContain("Save synthetic note");
      expect(body.tools.map((row: { function: { name: string } }) => row.function.name)).toEqual([desktop.id]);
      expect(Buffer.byteLength(text, "utf8") + 256 + body.max_tokens).toBeLessThanOrEqual(65_536);
      expect(pics(body)).toEqual([]);
      expect(text).not.toContain("PRIVATE_WINDOW_TITLE");
      if (round === 1) expect(text).toContain("editor-0");
    }
    expect(recorded).not.toContain("PRIVATE_WINDOW_TITLE");
    if (variant === "target-changed") {
      expect(wires[1]!.request.signal.aborted).toBe(true);
      expect(observe).toHaveBeenCalledOnce();
      expect(act).not.toHaveBeenCalled();
      expect(JSON.stringify(events)).not.toContain("M7_FIXTURE_COMPLETE");
      return;
    }
    expect(observe).toHaveBeenCalledTimes(4);
    expect(act).toHaveBeenCalledExactlyOnceWith(grant, expect.anything(),
      expect.objectContaining({ snapshotId: "synthetic-frame-2" }), { kind: "type", elementRef: "editor-2", text: "M7_FIXTURE_TEXT" });
    expect(JSON.stringify(events)).toContain("M7_FIXTURE_COMPLETE");
  } finally {
    control.abort();
    toolRegistry.unregister(desktop.id);
    await owner.stop();
    vi.unstubAllGlobals();
  }
});

describe("approval requests carry the run id (ChatPage G2)", () => {
  it("claims the pending desktop write once, stops before dispatch and pairs later calls", async () => {
    const write = { ...tool, id: "write_file", effectKind: "mutation" as const };
    const calls = [{ ...call, name: write.id, arguments: JSON.stringify({path:"SECRET", content:"SECRET"}) },
      { ...call, id: "later" }];
    host.llm.mockReset().mockResolvedValueOnce({ text: "", toolCalls: calls, finishReason: "tool_calls", raw: {},
      assistantMessage: { role: "assistant", content: "", toolCalls: calls } });
    toolRegistry.register(write);
    const config = options("work", "desktop");
    const transcript = getConversationTranscriptStore(host.root);
    config.transcriptSink = createTranscriptSink({ store: transcript, conversationId: "g2-work", runId: "desktop" });
    const controller = new AbortController();
    const pending = lastValueFrom(new FireflyAgent({threadId:"g2-work"}).runWithEvents({
      ...config, signal: controller.signal, tools: [write, tool],
      isDesktopApprovalCurrent: (senderId?: number) => senderId === undefined || senderId === 17,
    }).pipe(toArray())).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(cards()[0]?.canRejectAndStop).toBe(true));
      const resolve = host.handle.mock.calls.find(([channel]) => channel === IPC.PERMISSION_APPROVAL_RESOLVE)![1];
      const frame = {};
      const evt = { sender: { id: 17, mainFrame: frame }, senderFrame: frame };
      const answer = { id: cards()[0].id, intent: "reject-and-stop", sessionId:"g2-work", runId:"desktop", toolCallId:call.id };
      expect(resolve(evt, {...answer, sessionId:"other"})).toEqual({ok:false});
      expect(resolve({...evt,senderFrame:{}},answer)).toEqual({ok:false});
      expect(resolve(evt, answer)).toEqual({ok:true, summary:"write-file"});
      expect(resolve(evt, answer)).toEqual({ok:false});
      expect(answerApproval(answer.id, true)).toBe(false);
      await pending;
      expect(execute).not.toHaveBeenCalled();
      expect(host.llm).toHaveBeenCalledTimes(1);
      expect(cards()).toHaveLength(1);
      const journal = getAgentRunStore(host.root).get("desktop");
      expect(journal?.status).toBe("cancelled");
      expect(journal?.toolCalls.map(item => item.status)).toEqual(["not_executed", "not_executed"]);
      const {entries} = await transcript.read("g2-work");
      expect(entries.filter(entry => entry.kind === "tool_result").map(entry => entry.payload.toolCallId))
        .toEqual([call.id, "later"]);
    } finally {
      controller.abort();
      toolRegistry.unregister(write.id);
      await pending;
    }
  });

  it.each(["work", "code", "chat"] as const)("%s tool run sends exactly its run id to approval before executing", async mode => {
    const runId = `g2-run-${mode}`;
    const controller = new AbortController();
    const pending = lastValueFrom(new FireflyAgent({ threadId: `g2-${mode}` }).runWithEvents({ ...options(mode, runId), signal: controller.signal }).pipe(toArray()));
    void pending.catch(() => {});
    try {
      // 先看到挂起的审批卡，再经真实的权限宿主放行。
      await vi.waitFor(() => expect(cards()).toEqual([expectedCard(runId)]));
      expect(execute).not.toHaveBeenCalled();
      const resolve = host.handle.mock.calls.find(([channel]) => channel === IPC.PERMISSION_APPROVAL_RESOLVE)![1];
      expect(resolve({}, { id: cards()[0].id, allowed: true })).toEqual({ ok: true });
      const events = await pending;
      expect(execute).toHaveBeenCalledTimes(1);
      expect(events.filter(event => event.type === EventType.RUN_STARTED).map(event => event.runId)).toEqual([runId]);
      expect(events.filter(event => event.type === EventType.RUN_FINISHED).map(event => event.runId)).toEqual([runId]);
      expect(cards()).toEqual([expectedCard(runId)]);
    } finally {
      controller.abort();
      await pending.catch(() => {});
    }
  });

  it("child approval uses the parent run id and child origin and is cancelled with the parent run", async () => {
    const parentRunId = "g2-parent";
    // The production Coder route accepts registered file tools, not a supplied child label on Main.
    const writer = { ...tool, id: "write_file" }, previous = toolRegistry.getById(writer.id);
    const profile = { id: "g2-model", provider: "custom", baseUrl: "https://fixture.invalid/v1", model: "fixture", apiKey: "", contextWindowTokens: 96_000 };
    const models = await import("../../model/config/model-settings");
    const routing = vi.spyOn(models, "loadModelSettings").mockReturnValue({ ...models.loadModelSettings(),
      modelProfiles: [profile], defaultModelProfileId: profile.id, agentModelProfiles: { coding: profile.id } });
    const controller = new AbortController();
    let pending: ReturnType<NonNullable<ReturnType<typeof prepareToolRuntime>["agentExecutor"]>> | undefined;
    try {
      toolRegistry.register(writer);
      host.llm.mockReset().mockResolvedValueOnce({ text: "", toolCalls: [{ ...call, name: writer.id }], finishReason: "tool_calls", raw: {},
        assistantMessage: { role: "assistant", content: "", toolCalls: [{ ...call, name: writer.id }] } })
        .mockResolvedValue({ text: "Saved", toolCalls: [], finishReason: "stop", raw: {}, assistantMessage: { role: "assistant", content: "Saved" } });
      const config = { ...options("code", parentRunId), tools: [writer], resolvedWorkspaceRoot: host.root };
      const signal = controller.signal;
      const prepared = await prepareAgentLoopRun(config, signal);
      const runtime = prepareToolRuntime({ options: config, signal, prepared, sendBaseEvent: vi.fn() });
      const store = getTaskSessionStore(host.root);
      const role = SPECIALIST_AGENTS.find(agent => agent.id === "implementation")!;
      expect(runtime.agentExecutor).toBeTypeOf("function");
      const budget = openTaskModelBudget(prepared.runStore, parentRunId, config.conversationId!, profile.contextWindowTokens);
      pending = runInTaskModelBudget(budget, () => runtime.agentExecutor!({ agentId: "coder", prompt: "Save synthetic note",
        intent: { capability: "coder", objective: "Save synthetic note", done_when: "Saved", toolCallId: "parent-delegate" } }));
      await vi.waitFor(() => {
        const [session] = store.listForParent(config.conversationId!);
        expect(session.agent.id).toBe(role.id);
        expect(cards()).toEqual([expectedCard(parentRunId, {
          toolId: writer.id, agentId: role.id, agentName: role.nickname, childRunId: session.childRunId,
        })]);
      });
      expect(execute).not.toHaveBeenCalled();
      cancelPendingApprovalsForRun(parentRunId);
      expect(host.send.mock.calls.filter(([channel]) => channel === IPC.PERMISSION_APPROVAL_SETTLED).map(([, payload]) => payload))
        .toEqual([{ id: cards()[0].id, runId: parentRunId, reason: "cancelled" }]);
      controller.abort();
      const result = await pending;
      expect(result.status).toBe("cancelled");
      expect(execute).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      for (const card of cards()) if (card.runId) cancelPendingApprovalsForRun(card.runId);
      try { await pending; } finally {
        routing.mockRestore();
        toolRegistry.unregister(writer.id);
        if (previous) toolRegistry.register(previous);
      }
    }
  });
});

describe("usage attribution for plugin runs", () => {
  it("counts a run with usagePluginId as that plugin's call, not a user message, while keeping the session id", async () => {
    const usage = await import("../../base/storage/token-usage-store");
    vi.mocked(usage.recordMessage).mockClear();
    vi.mocked(usage.recordPluginCall).mockClear();
    await lastValueFrom(new FireflyAgent({ threadId: "usage-plugin" })
      .runWithEvents({ ...options("work", "usage-run"), tools: [], usagePluginId: "dev.example.helper" }).pipe(toArray())).catch(() => []);
    expect(vi.mocked(usage.recordPluginCall).mock.calls).toEqual([["dev.example.helper"]]);
    expect(usage.recordMessage).not.toHaveBeenCalled();
  });
});

describe("runs that refuse approvals (plugin model.run)", () => {
  it("refuses an action that needs approval without sending a card and still finishes the run", async () => {
    const runId = "g2-refuse";
    const events = await lastValueFrom(new FireflyAgent({ threadId: "g2-refuse" })
      .runWithEvents({ ...options("work", runId), approvals: "refuse" }).pipe(toArray()));
    expect(cards()).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(events.filter(event => event.type === EventType.RUN_FINISHED).map(event => event.runId)).toEqual([runId]);
  });
});

describe("approval answered from the toast review", () => {
  it("lets the original run finish and records its tool result and answer once", async () => {
    const runId = "review-run";
    const config: FireflyRunOptions = { ...options("work", runId), conversationId: "review-session" };
    const store = getConversationTranscriptStore(host.root);
    config.transcriptSink = createTranscriptSink({ store, conversationId: "review-session", runId });
    // The renderer that started the run is gone; only Main's run registry still knows its session.
    const review = createApprovalReview({ getPendingApproval, answerApproval,
      findActiveSessionForRun: id => id === runId ? "review-session" : undefined });
    const pending = lastValueFrom(new FireflyAgent({ threadId: "review-session" }).runWithEvents(config).pipe(toArray()));
    await vi.waitFor(() => expect(cards()).toEqual([expectedCard(runId)]));
    const id = cards()[0].id;
    expect(review.inspect(id)).toMatchObject({ state: "pending", session: { id: "review-session" } });
    expect(review.answer(id, true)).toEqual({ ok: true });
    expect(review.answer(id, true)).toEqual({ ok: false });
    const events = await pending;
    expect(events.filter(event => event.type === EventType.RUN_FINISHED).map(event => event.runId)).toEqual([runId]);
    expect(execute).toHaveBeenCalledTimes(1);
    const { entries } = await store.read("review-session");
    // One assistant turn that called the tool, one tool result, one final answer: nothing replayed or duplicated.
    expect(entries.map(entry => entry.kind)).toEqual(["assistant", "tool_result", "assistant"]);
    expect(entries.filter(entry => entry.kind === "tool_result").map(entry => entry.payload.toolCallId)).toEqual([call.id]);
    expect(entries.at(-1)).toMatchObject({ kind: "assistant", payload: { role: "assistant", content: "Saved" } });
    expect(entries.every(entry => entry.runId === runId)).toEqual(true);
  });
});
