import { createInteractiveExecutionExclusion } from "../../base/lifecycle/interactive-execution-exclusion";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const collaborators = vi.hoisted(() => ({
  root: "", run: vi.fn(), trace: [] as string[],
  getById: vi.fn(), dispatchDesktop: vi.fn(),
  store: { create: vi.fn(), get: vi.fn(), readTaskModelBudget: vi.fn(), recordTaskModelBudget: vi.fn(), checkpoint: vi.fn(), recordTool: vi.fn(), recordTools: vi.fn(), recordCompaction: vi.fn(), markTerminal: vi.fn() },
  finalize: vi.fn(),
}));
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => collaborators.root } }));
vi.mock("../loop", async original => ({ ...await original<typeof import("../loop")>(), runAgentLoop: collaborators.run }));
vi.mock("../../model/providers/prepared-model-call", async original => ({
  ...await original<typeof import("../../model/providers/prepared-model-call")>(),
  dispatchPreparedModelCall: collaborators.dispatchDesktop,
}));
vi.mock("../loop/run-store", () => ({ getAgentRunStore: () => collaborators.store }));
vi.mock("../review/run-review-tracker", () => ({ getRunReviewTracker: () => ({ finalizeReview: collaborators.finalize }) }));
vi.mock("../../tooling/registry/tool-registry", async original => ({
  ...await original<typeof import("../../tooling/registry/tool-registry")>(),
  toolRegistry: { getEnabledTools: () => [], getById: collaborators.getById },
}));
vi.mock("../../base/prompts/prompt-loader", async original => ({ ...await original<typeof import("../../base/prompts/prompt-loader")>(), loadFirstPartyPromptFile: () => "Auditing policy" }));
import { runAgentLoopWithAdapter } from "./agent-loop-adapter";
import { DEFAULT_AGENT_LOOP_CONFIG, type AgentLoopInput } from "../loop/types";
import { createDesktopControlTool } from "./desktop-control-tool";
import { createDesktopControlOwner } from "./desktop-control-owner";
import { DesktopWindowSelectionChanged } from "../../platform/computer-use/desktop-action";
import { initializeStorageContext } from "../../base/storage/storage-context";
import { resolveRuntimeProfile } from "../../base/identity/runtime-profile";
import { getCurrentLevel, setCurrentLevel } from "../../platform/permission/permission";
import { getCustomEndpointProvider } from "../../../shared/custom-endpoint-state";

const result = () => ({ finalAnswer: "Audit ready", finalState: { todoItems: [], uncertainEffects: [] }, terminated: false, rounds: 2 });
const options = (runId: string) => ({
  runId, settings: { provider: "custom", model: "audit-model", apiKey: "", baseUrl: "https://fixture.invalid", contextWindowTokens: 96000 },
  messages: [{ role: "user", content: "Audit contracts" }], toolSystemContent: "", soulSystemBaseContent: "Workspace identity", executionMode: "work", conversationMode: "work",
});
beforeAll(() => {
  collaborators.root = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-order-"));
  initializeStorageContext(resolveRuntimeProfile({ argv: ["--firefly-profile=test", "--firefly-isolation-root=" + collaborators.root],
    env: {}, isPackaged: false, productionAppData: path.join(collaborators.root, "..", "synthetic-production-unopened") }));
});
afterAll(() => fs.rmSync(collaborators.root, { recursive: true, force: true }));
beforeEach(() => {
  vi.resetAllMocks(); collaborators.trace.length = 0;
  const started = new Map<string, { runId: string; conversationId: string }>();
  collaborators.store.create.mockImplementation(input => {
    started.set(input.runId, input);
    collaborators.trace.push("persist initial");
  });
  collaborators.store.get.mockImplementation(id => started.get(id));
  collaborators.store.readTaskModelBudget.mockReturnValue(undefined);
  collaborators.store.markTerminal.mockImplementation(() => { collaborators.trace.push("persist terminal"); return { createdAt: 83 }; });
  collaborators.finalize.mockImplementation(() => collaborators.trace.push("finalize review"));
  collaborators.run.mockImplementation(async () => { collaborators.trace.push("invoke harness"); return result(); });
});

describe("Adapter orchestration boundaries", () => {
  it("persists startup before execution and terminal truth before review and return", async () => {
    const response = await runAgentLoopWithAdapter({ ...options("ordered-ochre"), modelRequestTimeoutMs: 42000 } as never, new AbortController().signal, vi.fn());
    expect((collaborators.run.mock.calls[0][0] as AgentLoopInput).config).toMatchObject({ modelRequestTimeoutMs: 42000 });
    collaborators.trace.push("returned");
    expect(response.reply).toBe("Audit ready");
    expect(collaborators.trace).toEqual(["persist initial", "invoke harness", "persist terminal", "finalize review", "returned"]);
  });

  it("binds the Main memory guard once and checkpoints exclusively through its guarded sink", async () => {
    const unguarded = { checkpoint: vi.fn(async () => {}) }, guarded = { checkpoint: vi.fn(async () => {}) };
    const memoryRun = { call: vi.fn(), close: vi.fn(async () => {}), bindSink: vi.fn(() => guarded) };
    await runAgentLoopWithAdapter({ ...options("guarded-ochre"), memoryRun, transcriptSink: unguarded } as never, new AbortController().signal, vi.fn());
    expect(memoryRun.bindSink).toHaveBeenCalledWith(unguarded);
    expect(collaborators.run).toHaveBeenCalledWith(expect.objectContaining({ memoryRun, transcriptSink: guarded }));
    expect(guarded.checkpoint).toHaveBeenCalledOnce();
    expect(unguarded.checkpoint).not.toHaveBeenCalled();
  });

  it("does not enter a normal Work model loop when addressed March 7 is unavailable", async () => {
    const result = await runAgentLoopWithAdapter({
      ...options("unavailable-march7"), desktopOperatorRequest: "观察合成灯板",
    } as never, new AbortController().signal, vi.fn());
    expect(result.reply).toContain("三月七没有操作桌面");
    expect(collaborators.run).not.toHaveBeenCalled();
    expect(collaborators.store.markTerminal).toHaveBeenCalledWith("unavailable-march7", "failed");
  });

  it.each([[0,24],[1,1],[23,23],[24,24],[25,24],[undefined,24]] as const)("桌控工具轮次配置 %s 时限制为 %s，保持后台串行", async (maxToolRounds, expected) => {
    const desktop = createDesktopControlTool(createDesktopControlOwner({
      tryAcquireExclusive: createInteractiveExecutionExclusion().tryAcquire.bind(undefined, "cua"),
      getSelectedMode: () => "foreground", getGrant: () => ({ mode: "readonly", grantedAt: 0, expiresAt: 0 }),
      grantSignal: () => new AbortController().signal, isGrantCurrent: () => false,
      pick: async () => null, executor: () => { throw Error("unexpected native work"); },
      getForegroundDisplay: () => null, beginForeground: () => null,
      screenExecutor: () => { throw Error("unexpected foreground work"); },
    }), () => true);
    collaborators.getById.mockReturnValue(desktop);
    const original = options("private-march7");
    const signal = new AbortController().signal;
    await runAgentLoopWithAdapter({
      ...original, maxToolRounds, conversationId: "isolated-work", desktopOperatorRequest: "核对独立测试文档",
      desktopControlTargetSignal: signal, isDesktopControlCurrent: () => true, tools: [desktop],
      settings: { ...original.settings, provider: getCustomEndpointProvider("local"), baseUrl: "http://127.0.0.1:28331/v1",
        explicitTransport: "openai", multimodal: false },
      collectTurnPluginContext: vi.fn(), pollRunAdjustments: vi.fn(),
    } as never, signal, vi.fn());
    expect(collaborators.run).toHaveBeenCalledOnce();
    const input = collaborators.run.mock.calls[0]?.[0] as AgentLoopInput;
    expect(input.messages).toEqual([{ role: "user", content: "核对独立测试文档" }]);
    expect(input.config).toMatchObject({ contextWindowTokens: 65_536, maxParallelToolCalls: 1, maxRounds: expected });
    expect(input.allowedBuiltinToolIds).toEqual(new Set());
    expect(input.collectTurnPluginContext).toBeUndefined();
    expect(input.pollRunAdjustments).toBeUndefined();
    expect(input.memoryRun).toBeDefined();
    expect(input.transcriptSink).toBeUndefined();
    expect(input.tools).toHaveLength(1);
    expect(input.tools![0].validateArgs?.({ kind: "click", snapshotId: "new", x: 10, y: 10 })).toMatchObject({ valid: false });
    expect((input.tools![0].inputSchema.properties!.kind as { enum: string[] }).enum)
      .toEqual(["observe", "select_window", "click", "type", "key", "scroll", "finish"]);
  });

  it.each([
    { fault: "consent", code: "E_DESKTOP_BACKGROUND_NOT_APPROVED", message: "没有获得本次后台控制授权", reads: 0 },
    { fault: "dialog-error", code: "E_DESKTOP_BACKGROUND_NOT_APPROVED", message: "没有获得本次后台控制授权", reads: 0 },
    { fault: "selection", code: "E_DESKTOP_WINDOW_SELECTION_CANCELLED", message: "没有选定窗口", reads: 0 },
    { fault: "changed", code: "E_DESKTOP_WINDOW_SELECTION_CHANGED", message: "选中的窗口已关闭或变化", reads: 0 },
    { fault: "window-list", code: "E_DESKTOP_WINDOW_LIST_UNAVAILABLE", message: "没能列出可选窗口", reads: 0 },
    { fault: "read", code: "E_DESKTOP_BACKGROUND_OBSERVATION_UNAVAILABLE", message: "没能读取已选窗口", reads: 1 },
  ])("stops March 7 after background $fault failure without reentering its model or hiding the reason", async ({
    fault, code, message, reads,
  }) => {
    const prior = getCurrentLevel();
    setCurrentLevel("per-action");
    onTestFinished(() => setCurrentLevel(prior));
    const targetSignal = new AbortController().signal;
    const grant = { mode: "background" as const, grantedAt: 1, expiresAt: 2 };
    const candidate = { hwnd: 12, pid: 89, processStart: "111", title: "private window title", app: "fixture.exe", windowClass: "TestDraft" };
    const observe = vi.fn(async () => { throw Error("private native reply"); });
    const act = vi.fn(async () => ({ state: "confirmed" as const }));
    const owner = createDesktopControlOwner({
      tryAcquireExclusive: createInteractiveExecutionExclusion().tryAcquire.bind(undefined, "cua"),
      getSelectedMode: () => "background", getGrant: () => grant, grantSignal: () => targetSignal,
      isGrantCurrent: value => value === grant,
      authorize: async () => {
        if (fault === "dialog-error") throw Error("private native approval failure");
        return fault === "consent" ? null : grant;
      },
      pick: async () => {
        if (fault === "consent" || fault === "dialog-error") throw Error("picker must not open without consent");
        if (fault === "window-list") throw Error("private list diagnostics");
        if (fault === "changed") throw new DesktopWindowSelectionChanged();
        return fault === "selection" ? null : candidate;
      },
      executor: () => ({ observe, act, close: async () => {} }),
      getForegroundDisplay: () => null, beginForeground: () => null,
      screenExecutor: () => { throw Error("unexpected foreground work"); },
    });
    const desktop = createDesktopControlTool(owner, () => true);
    collaborators.getById.mockReturnValue(desktop);
    collaborators.dispatchDesktop.mockResolvedValueOnce({
      text: "", toolCalls: [{ id: "start-desktop", name: desktop.id, arguments: '{"kind":"observe"}' }],
    });
    const runId = "march7-background-" + fault;
    const { AgentRunStore } = await vi.importActual<typeof import("../loop/run-store")>("../loop/run-store");
    const journal = new AgentRunStore(collaborators.root);
    collaborators.store.create.mockImplementation(journal.create.bind(journal));
    collaborators.store.get.mockImplementation(journal.get.bind(journal));
    collaborators.store.recordTool.mockImplementation(journal.recordTool.bind(journal));
    collaborators.store.recordTools.mockImplementation(journal.recordTools.bind(journal));
    collaborators.store.markTerminal.mockImplementation(journal.markTerminal.bind(journal));
    collaborators.store.readTaskModelBudget.mockImplementation(journal.readTaskModelBudget.bind(journal));
    collaborators.store.recordTaskModelBudget.mockImplementation(journal.recordTaskModelBudget.bind(journal));
    const originalLoop = await vi.importActual<typeof import("../loop")>("../loop");
    let invocations = 0;
    collaborators.run.mockImplementation(async (input: AgentLoopInput) => {
      const model = input.memoryRun!;
      const call = model.call.bind(model);
      return originalLoop.runAgentLoop({ ...input,
        memoryRun: { ...model, call: wire => { invocations++; return call(wire); } },
      });
    });
    const original = options(runId);
    const event = vi.fn();
    const reply = await runAgentLoopWithAdapter({
      ...original, conversationId: runId, conversationMode: "code", desktopOperatorRequest: "只观察合成的空白记事本",
      desktopControlTargetSignal: targetSignal, isDesktopControlCurrent: () => true, tools: [desktop],
      settings: { ...original.settings, provider: getCustomEndpointProvider("local"), baseUrl: "http://127.0.0.1:28331/v1",
        explicitTransport: "openai", multimodal: false },
    } as never, new AbortController().signal, event);
    expect(reply).toMatchObject({ reply: expect.stringContaining(message),
      terminal: { status: "runtime_error", reason: code, errorSource: "tool", externalEffectsMayContinue: false } });
    expect(invocations).toBe(1);
    expect(collaborators.dispatchDesktop).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledTimes(reads);
    expect(act).not.toHaveBeenCalled();
    expect(collaborators.store.markTerminal).toHaveBeenCalledWith(runId, "failed");
    const publicOutput = JSON.stringify({ reply, events: event.mock.calls });
    expect(publicOutput).toContain(message);
    expect(publicOutput).not.toMatch(/MEMORY_CONTEXT_REQUEST_CHANGED|private window title|private native reply|private list diagnostics|private native approval failure/);
  });

  it.each([
    ["observation-failed", "confirmed", "E_DESKTOP_BACKGROUND_ACTION_OBSERVATION_FAILED", "已确认桌面写入，但复看窗口失败"],
    ["delivered-observation-failed", "delivered", "E_DESKTOP_BACKGROUND_ACTION_UNKNOWN", "桌面动作效果未知"],
    ["unknown", "unknown", "E_DESKTOP_BACKGROUND_ACTION_UNKNOWN", "桌面动作效果未知"],
  ] as const)("reports explicit post-write receipt when March 7 action is %s", async (label, actionState, code, message) => {
    const prior = getCurrentLevel();
    setCurrentLevel("per-action");
    onTestFinished(() => setCurrentLevel(prior));
    const targetSignal = new AbortController().signal;
    const grant = { mode: "background" as const, grantedAt: 1, expiresAt: Date.now() + 60_000 };
    const candidate = { hwnd: 12, pid: 89, processStart: "111", title: "synthetic", app: "synthetic.exe", windowClass: "TestDraft" };
    const observe = vi.fn()
      .mockResolvedValueOnce({ snapshotId: "snap-1", nodes: [] })
      .mockRejectedValueOnce(new Error("private observe failure"));
    const act = vi.fn(async () => ({ state: actionState }));
    const owner = createDesktopControlOwner({
      tryAcquireExclusive: createInteractiveExecutionExclusion().tryAcquire.bind(undefined, "cua"),
      getGrant: () => grant,
      getSelectedMode: () => "background",
      authorize: async () => grant,
      grantSignal: () => targetSignal,
      isGrantCurrent: value => value === grant,
      pick: async () => candidate,
      executor: () => ({ observe, act, close: async () => {} }) as never,
      getForegroundDisplay: () => null,
      screenExecutor: () => { throw Error("unexpected foreground work"); },
      beginForeground: () => null,
    });
    const desktop = createDesktopControlTool(owner, () => true);
    collaborators.getById.mockReturnValue(desktop);
    collaborators.dispatchDesktop
      .mockResolvedValueOnce({ text: "", toolCalls: [{ id: "m7-obs", name: desktop.id, arguments: '{"kind":"observe"}' }] })
      .mockResolvedValueOnce({ text: "", toolCalls: [{ id: "m7-act", name: desktop.id, arguments: '{"kind":"click","snapshotId":"snap-1","elementRef":"btn-1"}' }] });
    const runId = "march7-post-write-" + label;
    const { AgentRunStore } = await vi.importActual<typeof import("../loop/run-store")>("../loop/run-store");
    const journal = new AgentRunStore(collaborators.root);
    collaborators.store.create.mockImplementation(journal.create.bind(journal));
    collaborators.store.get.mockImplementation(journal.get.bind(journal));
    collaborators.store.recordTool.mockImplementation(journal.recordTool.bind(journal));
    collaborators.store.recordTools.mockImplementation(journal.recordTools.bind(journal));
    collaborators.store.markTerminal.mockImplementation(journal.markTerminal.bind(journal));
    collaborators.store.readTaskModelBudget.mockImplementation(journal.readTaskModelBudget.bind(journal));
    collaborators.store.recordTaskModelBudget.mockImplementation(journal.recordTaskModelBudget.bind(journal));
    const originalLoop = await vi.importActual<typeof import("../loop")>("../loop");
    collaborators.run.mockImplementation(async (input: AgentLoopInput) => originalLoop.runAgentLoop(input));
    const original = options(runId);
    const reply = await runAgentLoopWithAdapter({
      ...original, conversationId: runId, conversationMode: "code", desktopOperatorRequest: "点击测试按钮",
      desktopControlTargetSignal: targetSignal, isDesktopControlCurrent: () => true, tools: [desktop],
      settings: { ...original.settings, provider: getCustomEndpointProvider("local"), baseUrl: "http://127.0.0.1:28331/v1",
        explicitTransport: "openai", multimodal: false },
    } as never, new AbortController().signal, vi.fn());
    expect(reply).toMatchObject({
      reply: expect.stringContaining(message),
      terminal: { status: "runtime_error", reason: code, errorSource: "tool", externalEffectsMayContinue: true },
    });
    expect(act).toHaveBeenCalledOnce();
    expect(collaborators.store.markTerminal).toHaveBeenCalledWith(runId, "failed");
  });

  it("preserves all checkpoint fields including a committed compaction epoch", async () => {
    const checkpoint = { messages: [], state: { todoItems: [], uncertainEffects: [] }, toolOutputs: [], rounds: 2, cache: { cacheEpoch: 5, epochReason: "compaction" },
      insertions: [], at: 83 };
    collaborators.run.mockImplementation(async (input: AgentLoopInput) => { input.onCheckpoint!(checkpoint as never); return result(); });
    await runAgentLoopWithAdapter(options("checkpoint-ochre") as never, new AbortController().signal, vi.fn());
    const { at: _at, ...persisted } = checkpoint;
    expect(collaborators.store.checkpoint).toHaveBeenCalledWith("checkpoint-ochre", persisted);
  });

  it("notifies after saving newly delivered insertions and once for repeated checkpoints", async () => {
    const runId = "insertion-ochre";
    const receipt = { messageId: "supplement", sourceRunId: runId, order: 1, round: 1, revision: 1 };
    const observed: unknown[] = [];
    collaborators.run.mockImplementation(async (input: AgentLoopInput) => {
      const checkpoint = { messages: [], state: { todoItems: [], uncertainEffects: [] }, toolOutputs: [],
        rounds: 1, cache: {}, at: 1 };
      input.onCheckpoint!({ ...checkpoint, insertions: [] } as never);
      input.onCheckpoint!({ ...checkpoint, insertions: [receipt] } as never);
      input.onCheckpoint!({ ...checkpoint, insertions: [receipt] } as never);
      return result();
    });
    await runAgentLoopWithAdapter({ ...options(runId), onRunInsertionsCheckpointed: () => {
      observed.push(collaborators.store.checkpoint.mock.lastCall?.[1].insertions);
    } } as never, new AbortController().signal, vi.fn());
    expect(observed).toEqual([[receipt]]);
  });

  it("writes every planned invocation through to the recoverable batch before terminal completion", async () => {
    const { AgentRunStore } = await vi.importActual<typeof import("../loop/run-store")>("../loop/run-store");
    const durable = new AgentRunStore(collaborators.root);
    collaborators.store.create.mockImplementation(input => durable.create(input));
    collaborators.store.get.mockImplementation(id => durable.get(id));
    collaborators.store.recordTools.mockImplementation((id, calls) => durable.recordTools(id, calls));
    collaborators.store.markTerminal.mockImplementation((id, status) => durable.markTerminal(id, status));
    collaborators.run.mockImplementation(async (input: AgentLoopInput) => {
      input.onToolsPlanned!([
        { toolCallId: "inspect-ochre", toolName: "read_file", toolSideEffect: "read_only", status: "planned" },
        { toolCallId: "save-ochre", toolName: "write_file", toolSideEffect: "idempotent_mutation", status: "planned" },
      ]);
      expect(durable.get(input.runId!)?.toolCalls).toEqual([
        expect.objectContaining({ toolCallId: "inspect-ochre", sideEffect: "read_only", status: "planned" }),
        expect.objectContaining({ toolCallId: "save-ochre", sideEffect: "idempotent_mutation", status: "planned" }),
      ]);
      return result();
    });
    await runAgentLoopWithAdapter(options("batch-ochre") as never, new AbortController().signal, vi.fn());
    expect(durable.get("batch-ochre")?.status).toBe("completed");
  });

  it.each([undefined, 2])("preserves default parallelism and explicit override %s", async configured => {
    let effective: number | undefined;
    collaborators.run.mockImplementation(async (input: AgentLoopInput) => { effective = { ...DEFAULT_AGENT_LOOP_CONFIG, ...input.config }.maxParallelToolCalls; return result(); });
    await runAgentLoopWithAdapter({ ...options("capacity-ochre"), maxParallelToolCalls: configured } as never, new AbortController().signal, vi.fn());
    expect(effective).toBe(configured ?? 4);
  });
});

it.each(["paired","unpaired"] as const)("fresh run blocks %s uncertain gateway at real dispatch until explicit card consent", async kind=>{
 const {materializeTranscript}=await import("../loop/conversation-transcript-context");
 const {dispatchToolCall}=await import("../loop/tool-dispatcher");
 const {toolCallFingerprint}=await import("../loop/types");
 const {digestInvocation}=await import("../loop/external-recovery-identity");
 const source="old", conversationId="receipt-scope", name="plugin_synthetic__record", raw={label:"private-fixture"};
 const gate={id:"one",name:"mcp_call_tool",arguments:JSON.stringify({schemaRef:"old-token",args:raw})};
 const entries:unknown[]=[{kind:"assistant",id:"decl",runId:source,seq:1,at:1,payload:{role:"assistant",toolCalls:[gate]}}];
 if(kind==="paired") entries.push({kind:"tool_result",runId:source,id:"result",seq:2,at:2,payload:{assistantEntryId:"decl",toolCallId:gate.id,outcome:"unknown",
  message:{role:"tool",name:gate.name,toolCallId:gate.id,content:'{"authorized":true}'}}});
 const receipt={toolCallId:gate.id,toolName:name,sideEffect:"non_idempotent_side_effect",status:kind==="paired"?"unknown":"started",
   externalTargetFingerprint:digestInvocation(toolCallFingerprint(name,raw))};
 const built=materializeTranscript(entries as never,{get:()=>({runId:source,conversationId,toolCalls:[receipt]}) as never},{conversationId});
 const handler=vi.fn(async()=>"synthetic result"), human=vi.fn();
 const def={id:name,enabled:true,name,description:"offline",effectKind:"external_side_effect" as const,inputSchema:{type:"object" as const,properties:{}},execute:handler};
 collaborators.run.mockImplementation(async (inv:AgentLoopInput)=>{
   const state=structuredClone(inv.initialState??{todoItems:[],uncertainEffects:[]});const ctx={tools:[def],state,requestUserClarification:human,toolContext:{userQuery:"repeat it now",runId:"fresh",conversationId}};
   const attempted={id:"next",name,arguments:JSON.stringify(raw)};
   expect((await dispatchToolCall(attempted,ctx)).outcome).toBe("not_executed");expect(handler).not.toHaveBeenCalled();
   expect(JSON.stringify(state.uncertainEffects)).not.toMatch(/private-fixture|old-token/);
   const confirm={name:"confirm_uncertain_effect",id:"card",arguments:JSON.stringify({effectId:"old:one"})};
   human.mockResolvedValueOnce({answers:[{field:"decision",selectedValues:["do_not_repeat"]}]});await dispatchToolCall(confirm,ctx);
   expect((await dispatchToolCall(attempted,ctx)).outcome).toBe("not_executed");expect(handler).not.toHaveBeenCalled();
   human.mockResolvedValueOnce({answers:[{field:"decision",selectedValues:["allow_repeat"]}]});const yes=await dispatchToolCall(confirm,ctx);
   expect(yes.confirmedEffectId).toBe("old:one");expect(human).toHaveBeenCalledTimes(2);
   expect((await dispatchToolCall(attempted,ctx)).outcome).toBe("success");expect(handler).toHaveBeenCalledOnce();return result();
 });
 const {buildAgentRunOptions}=await import("./build-options");
 const messages=[{role:"user" as const,content:"next synthetic request"}];
 const assembled=await buildAgentRunOptions({sessionId:conversationId,userTurnId:"next-turn",messages,mode:"chat",executionMode:"chat",useTranscriptContext:true}, {
   loadModelSettings:()=>({provider:"custom",model:"audit-model",baseUrl:"https://fixture.invalid",apiKey:"",contextWindowTokens:96000}),
   loadGeneralSettings:()=>({}),loadUserProfile:()=>({}),buildEnvironmentContext:()=>"",buildToneInjection:()=>"",
   buildAlwaysOnContext:async()=>"",buildRelationshipContext:async()=>"",buildToolSystemPrompt:()=>"",buildSoulSystemBasePrompt:()=>"Synthetic host",
   toolRegistry:{getEnabled:()=>[],getEnabledToolsForMode:()=>[]},normalizeChatMessages:raw=>raw as never,chatRequestTimeoutMs:900,
   buildModelContext:async key=>{expect(key).toBe(conversationId);return {...built,messages:[...built.messages,...messages]};}
 });
 await runAgentLoopWithAdapter({...assembled.options,runId:"fresh",conversationMode:"chat"},new AbortController().signal,vi.fn());
 expect(collaborators.store.create.mock.calls.at(-1)?.[0].state.uncertainEffects[0].id).toBe("old:one");
});

it("explicit resume closes a paired old direct plugin call with an unknown host lifecycle even when checkpoint has no pending effect", async () => {
  const {dispatchToolCall} = await import("../loop/tool-dispatcher");
  const source = "paused", conversationId = "legacy-fixture", name = "legacy_plugin__send", raw = {body:"private-fixture"};
  const call = {id:"old-call",name,arguments:JSON.stringify(raw)};
  const stored = {schemaVersion:1,conversationId,runId:source,status:"interrupted",rounds:1,
    messages:[{role:"assistant",content:null,toolCalls:[call]},{role:"tool",name,toolCallId:call.id,content:'{"outcome":"success"}'}],
    state:{todoItems:[],uncertainEffects:[]},cache:{cacheEpoch:1,epochReason:"startup"},request:{provider:"custom",model:"audit-model"},
    toolCalls:[{toolName:name,toolCallId:call.id,sideEffect:"non_idempotent_side_effect",status:"unknown",updatedAt:1}]};
  const old = structuredClone(stored);
  collaborators.store.get.mockReturnValue(stored);
  const handler = vi.fn(async()=>"offline"), def = {id:name,enabled:true,name,description:"fixture",effectKind:"external_side_effect" as const,inputSchema:{type:"object" as const,properties:{}},execute:handler};
  collaborators.run.mockImplementation(async (inv:AgentLoopInput) => {
    const state = inv.initialState!;
    const attempted = await dispatchToolCall({...call,id:"retry"},{tools:[def],state});
    expect(attempted.outcome).toBe("not_executed");expect(handler).not.toHaveBeenCalled();
    expect(state.uncertainEffects[0].fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
    return result();
  });
  await runAgentLoopWithAdapter({...options("new-resume"),conversationId,resumeFromRunId:source} as never,new AbortController().signal,vi.fn());
  expect(collaborators.run).toHaveBeenCalledOnce();
  expect(collaborators.store.create.mock.calls.at(-1)?.[0].state.uncertainEffects).toEqual([expect.objectContaining({id:"paused:old-call"})]);
  expect(stored).toEqual(old);
});
