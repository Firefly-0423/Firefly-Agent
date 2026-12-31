import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentSessionRegistry } from "../tasks/agent-session-registry";
import { getLiveChildControls } from "../tasks/live-child-controls";
import type { ChildSessionParent } from "./child-session-types";
import { TaskSessionStore } from "../tasks/task-session-store";
import { requireBackgroundMemoryIngress, type BackgroundMemoryHost } from "../memory-runtime/background-memory-ingress";
import { runChildSession } from "./child-session-runtime";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createTranscriptSink } from "../loop/transcript-sink";
import { AgentRunStore, type PersistedToolCall } from "../loop/run-store";
import { prepareAgentRunRecovery } from "../loop/run-recovery";
import type { ToolDefinition } from "../../tooling/registry/tool-registry";
import type { ChatMessage, ChatResponse, ToolCall } from "../../model/providers/types";
import type { AgentLoopInput } from "../loop/index";
import { runAgentLoop } from "../loop/agent-loop";

// Usage storage belongs to the installed desktop profile; this fixture owns only temporary stores.
vi.mock("../../base/storage/token-usage-store", () => ({ recordModelCall: () => undefined, recordToolCall: () => undefined, recordUsage: () => undefined, recordRequest: () => undefined }));

const roots: string[] = [];
const plannedWriteFailure = "synthetic planned snapshot failure PRIVATE_BODY_CANARY";
beforeEach(() => { vi.stubGlobal("fetch", () => { throw new Error("unexpected network request"); }); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(options: { observeRequest?: (id:string,wire:unknown)=>void; beforeModel?:()=>Promise<void>; live?: (root:string)=>NonNullable<ChildSessionParent["liveChild"]>; failPlannedWrite?: boolean; cancelAfterPlannedWrite?: boolean; reasoningDeltas?: number; failAfterReasoning?: boolean; checkPermission?: AgentLoopInput["checkPermission"]; local?: boolean; contextLimit?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-child-planned-"));
  roots.push(root);
  const tasks = new TaskSessionStore(root), runs = new AgentRunStore(root), transcripts = new ConversationTranscriptStore(root);
  const controller = new AbortController();
  const prompt = "Read three synthetic inputs";
  const session = new AgentSessionRegistry(tasks).acquire({ agentId: "fixture-agent", modelProfile: "coding", savedModelProfileId: "fixture-model",
    parentConversationId: "fixture-parent", parentRunId: "fixture-parent-run", mode: "code", resolvedWorkspaceRoot: root, description: "fixture", prompt });
  const calls: ToolCall[] = [0, 1, 2].map(index => ({ id: `read-${index}`, name: "synthetic_read", arguments: JSON.stringify({ index }) }));
  const plannedWrites: PersistedToolCall[][] = [];
  const committedWrites: Array<{ messages: ChatMessage[]; toolCalls: PersistedToolCall[] }> = [];
  const memoryWindows: Array<number | undefined> = [], loopWindows: Array<number | undefined> = [];
  const executionSnapshots: NonNullable<ReturnType<AgentRunStore["get"]>>[] = [];
  const runPath = path.join(root, "firefly-runs", "sessions", `${session.childRunId}.json`);
  const rename = fs.renameSync.bind(fs);
  let plannedWriteFailed = false, leaseReleased = false, memoryClosed = false;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    let snapshot: { messages: ChatMessage[]; toolCalls: PersistedToolCall[] } | undefined;
    if (String(to) === runPath) {
      snapshot = JSON.parse(fs.readFileSync(from, "utf8")) as { messages: ChatMessage[]; toolCalls: PersistedToolCall[] };
      if (snapshot.toolCalls.length > 0 && snapshot.toolCalls.every(call => call.status === "planned")
        && !snapshot.messages.some(message => message.role === "tool")) {
        plannedWrites.push(snapshot.toolCalls);
        if (options.failPlannedWrite && !plannedWriteFailed) {
          plannedWriteFailed = true;
          throw new Error(plannedWriteFailure);
        }
        rename(from, to);
        if (options.cancelAfterPlannedWrite) controller.abort();
        return;
      }
    }
    rename(from, to);
    if (snapshot?.toolCalls.some(call => call.status === "committed")) committedWrites.push(snapshot);
  });
  const tool: ToolDefinition = { id: "synthetic_read", name: "Synthetic read", description: "Local fixture", enabled: true,
    inputSchema: { type: "object", properties: { index: { type: "number" } } }, effectKind: "read", execute: async () => {
      executionSnapshots.push(runs.get(session.childRunId)!);
      return "synthetic read complete";
    } };
  const host: BackgroundMemoryHost = { async prepareBackgroundRun(input) {
    const profile = input.modelProfileId;
    const ingress = requireBackgroundMemoryIngress(input.ingress);
    await transcripts.append(ingress.sessionId, { id: input.userTurnId, turnId: input.userTurnId, revision: 1,
      kind: "user", payload: { text: input.instructionText } });
    const sink = createTranscriptSink({ store: transcripts, conversationId: ingress.sessionId, runId: input.runId, assistantTurnId: input.assistantTurnId });
    let round = 0;
    return { sessionId: ingress.sessionId, signal: ingress.signal, transcriptSink: sink, close: async () => undefined,
      openMemoryRun: async input => {
        memoryWindows.push(input.settings.contextWindowTokens);
        return { bindSink: candidate => candidate, close: async () => { memoryClosed = true; }, call: async request => {
        options.observeRequest?.(profile, request.request);
        await options.beforeModel?.();
        for (let n = 0; round === 0 && n < (options.reasoningDeltas ?? 0); n++) request.onDelta?.({ type: "reasoning_delta", delta: `thought-${n}` });
        if (options.failAfterReasoning) throw new Error("synthetic model failure");
        const toolCalls = profile!=="alternate" && round++ === 0 ? calls : [];
        const text = toolCalls.length ? "" : "Synthetic work complete";
        if (text) request.onDelta?.({ type: "text_delta", delta: text });
        return { text, toolCalls, finishReason: toolCalls.length ? "tool_calls" : "stop", raw: {},
          assistantMessage: { role: "assistant", content: text, ...(toolCalls.length ? { toolCalls } : {}) } } satisfies ChatResponse;
      } }; },
    };
  } };
  const execute = () => runChildSession({ session, store: tasks, runStore: runs, prompt, description: "fixture", systemPrompt: "Synthetic worker",
    runLoop: input => { loopWindows.push(input.config?.contextWindowTokens); return runAgentLoop(input); },
    tools: [tool], config: { totalTimeoutMs: 0, maxRounds: 3, contextWindowTokens: options.contextLimit }, lease: { nickname: "fixture", assetFileName: "fixture.png", release: () => { leaseReleased = true; } },
    parent: { parentConversationId: "fixture-parent", parentRunId: "fixture-parent-run", mode: "code", systemPrompt: "fixture",
      vendorConfig: { provider: "fixture", model: "fixture-model", baseUrl: options.local ? "http://127.0.0.1:11434/v1" : "https://synthetic.invalid/v1", apiKey: "synthetic-only", explicitTransport: "openai" },
      tools: [tool], resolvedWorkspaceRoot: root, signal: controller.signal, backgroundMemory: host, includeInteractiveTools: false,
      ...(options.live?{fileAccessLevel:"per-action" as const, liveChild:options.live(root)}:{}),
      ...(options.checkPermission ? { checkPermission: options.checkPermission } : {}) } });
  return { root, session, tasks, runs, transcripts, calls, plannedWrites, committedWrites, executionSnapshots, memoryWindows, loopWindows, execute,
    released: () => leaseReleased, closed: () => memoryClosed };
}

it.each([[undefined, 8192], [4096, 4096]])("uses the same effective local window for partner loop, memory and evidence (%s)", async (contextLimit, expected) => {
  const probe = vi.fn(async () => Response.json({ models: [
    { name: "parent-model", context_length: 32768 },
    { name: "fixture-model", context_length: 8192 },
  ] }));
  vi.stubGlobal("fetch", probe);
  const f = fixture({ local: true, contextLimit });
  expect((await f.execute()).status).toBe("completed");
  expect(probe).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledWith("http://127.0.0.1:11434/api/ps", expect.objectContaining({ method: "GET" }));
  expect(f.memoryWindows).toEqual([expected]);
  expect(f.loopWindows).toEqual([expected]);
  expect(f.runs.get(f.session.childRunId)?.request.contextWindowTokens).toBe(expected);
});

it("fails before opening memory or starting the partner loop when the local window is unknown", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ models: [] }));
  const f = fixture({ local: true });
  expect(await f.execute()).toMatchObject({ status: "failed", error: { message: expect.stringContaining("本地模型上下文容量未知") } });
  expect(f.memoryWindows).toEqual([]);
  expect(f.loopWindows).toEqual([]);
  expect(f.runs.get(f.session.childRunId)).toBeNull();
  expect(f.released()).toBe(true);
});

it("tags approval requests of a child run with its agent and run so parallel children stay distinguishable", async () => {
  const checkPermission = vi.fn(async () => true);
  const f = fixture({ checkPermission });
  expect((await f.execute()).status).toBe("completed");
  expect(checkPermission).toHaveBeenCalled();
  for (const call of checkPermission.mock.calls) {
    expect(call[3]).toMatchObject({ agentId: f.session.agent.id, childRunId: f.session.childRunId });
  }
});

it("durably saves every child call in one planned snapshot before entering a real tool body", async () => {
  const f = fixture();
  expect((await f.execute()).status).toBe("completed");
  expect(f.plannedWrites.map(batch => batch.map(call => call.toolCallId))).toEqual([f.calls.map(call => call.id)]);
  expect(f.executionSnapshots).toHaveLength(3);
  expect(f.executionSnapshots[0].toolCalls.map(call => call.status)).toEqual(["started", "planned", "planned"]);
  expect(f.executionSnapshots[0].messages.find(message => message.role === "assistant")?.toolCalls).toEqual(f.calls);
  expect(f.committedWrites.length).toBeGreaterThan(0);
  for (const snapshot of f.committedWrites) {
    for (const call of snapshot.toolCalls.filter(call => call.status === "committed")) {
      expect(snapshot.messages.some(message => message.role === "tool" && message.toolCallId === call.toolCallId)).toBe(true);
    }
  }
  const saved = new AgentRunStore(f.root).get(f.session.childRunId)!;
  expect(saved.status).toBe("completed");
  expect(saved.toolCalls.map(call => call.status)).toEqual(["committed", "committed", "committed"]);
  expect(saved.messages.filter(message => message.role === "tool")).toHaveLength(3);
  expect(new TaskSessionStore(f.root).get(f.session.id)?.messages).toEqual(saved.messages);
  expect(f.released()).toBe(true);
  expect(f.closed()).toBe(true);
});

it("executes no child tool when the complete planned snapshot cannot be atomically saved", async () => {
  const f = fixture({ failPlannedWrite: true });
  const result = await f.execute();
  expect(result.status).toBe("failed");
  expect(result.error?.code).toBe("TASK_RUNTIME_ERROR");
  expect(result.error?.message).toContain("E_TOOL_EXECUTION_FAILED");
  expect(JSON.stringify(result)).not.toContain(plannedWriteFailure);
  expect(new TaskSessionStore(f.root).get(f.session.id)?.error).toEqual(result.error);
  expect(f.plannedWrites.map(batch => batch.map(call => call.toolCallId))).toEqual([f.calls.map(call => call.id)]);
  expect(f.executionSnapshots).toHaveLength(0);
  expect(new AgentRunStore(f.root).get(f.session.childRunId)?.toolCalls).toEqual([]);
  const entries = (await f.transcripts.read(f.session.id)).entries;
  const results = entries.filter(entry => entry.kind === "tool_result");
  expect(results).toHaveLength(3);
  expect(results.every(entry => entry.kind === "tool_result" && entry.payload.outcome === "not_executed")).toBe(true);
  expect(f.released()).toBe(true);
  expect(f.closed()).toBe(true);
});

it("closes all durably planned child calls without execution when cancelled at the batch boundary", async () => {
  const f = fixture({ cancelAfterPlannedWrite: true });
  expect((await f.execute()).status).toBe("cancelled");
  expect(f.plannedWrites.map(batch => batch.map(call => call.toolCallId))).toEqual([f.calls.map(call => call.id)]);
  expect(f.executionSnapshots).toHaveLength(0);
  const saved = new AgentRunStore(f.root).get(f.session.childRunId)!;
  expect(saved.status).toBe("cancelled");
  expect(saved.toolCalls.map(call => call.status)).toEqual(["not_executed", "not_executed", "not_executed"]);
  const recovered = prepareAgentRunRecovery({ ...saved, status: "interrupted" }, { workspaceRoot: f.root });
  expect(recovered.state.uncertainEffects).toEqual([]);
  for (const call of f.calls) expect(recovered.messages.filter(message => message.toolCallId === call.id)).toHaveLength(1);
  const results = (await f.transcripts.read(f.session.id)).entries.filter(entry => entry.kind === "tool_result");
  expect(results).toHaveLength(3);
  expect(results.every(entry => entry.kind === "tool_result" && entry.payload.outcome === "not_executed")).toBe(true);
  expect(f.released()).toBe(true);
  expect(f.closed()).toBe(true);
});

const traceWrites = (tasks: TaskSessionStore) => {
  const writes: number[] = [];
  const original = tasks.checkpoint.bind(tasks);
  vi.spyOn(tasks, "checkpoint").mockImplementation((id, patch) => { if (patch.trace) writes.push(patch.trace.length); return original(id, patch); });
  return writes;
};

it("saves only public reasoning boundaries for a long child thought in a few task writes", async () => {
  const f = fixture({ reasoningDeltas: 100 });
  const writes = traceWrites(f.tasks);
  expect((await f.execute()).status).toBe("completed");
  const trace = new TaskSessionStore(f.root).get(f.session.id)!.trace;
  const deltas = trace.filter(record => record.kind === "reasoning" && record.phase === "delta");
  expect(deltas).toEqual([]);
  expect(JSON.stringify(trace)).not.toContain("thought-");
  const reasoning = trace.filter(record => record.kind === "reasoning").map(record => record.phase);
  expect(reasoning[0]).toBe("start"); expect(reasoning[reasoning.length - 1]).toBe("end");
  // Structural records only; no private reasoning delta writes.
  expect(writes.length).toBeLessThan(15);
});

it("keeps public reasoning completion state when the model call fails", async () => {
  const f = fixture({ reasoningDeltas: 5, failAfterReasoning: true });
  expect((await f.execute()).status).toBe("failed");
  const trace = new TaskSessionStore(f.root).get(f.session.id)!.trace;
  expect(trace.filter(record => record.kind === "reasoning" && record.phase === "delta")).toHaveLength(0);
  expect(JSON.stringify(trace)).not.toContain("thought-");
  expect(trace.some(record => record.kind === "reasoning" && record.phase === "end")).toBe(true);
});

it("rotates the model of the same running child only at the next model request, without copying previous observations",async()=>{
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const wires:{id:string,wire:unknown}[]=[];
  const f=fixture({observeRequest:(id,wire)=>wires.push({id,wire}),beforeModel:async()=>{entered.resolve();await resume.promise;},
    live:root=>({workspace:{binding:{bindingId:"A",workspaceRoot:root,boundAt:1,displayName:"A"},directoryCurrent:()=>true,observedDirectoryKey:()=>true},
      knowsModel:id=>id==="alternate",resolveModel:id=>({vendorConfig:{provider:"fixture",model:id,baseUrl:"https://synthetic.invalid/v1",apiKey:"synthetic-only",explicitTransport:"openai"},contextWindowTokens:8192}),
      check:async()=>true,revalidate:()=>true})});
  const key={taskId:f.session.id,childRunId:f.session.childRunId};
  const scope={parentSessionId:f.session.parentConversationId,bindingId:"A",workspaceRoot:f.root,parentFileAccessLevel:"per-action" as const};
  const controls=getLiveChildControls(f.tasks), run=f.execute();
  try { await entered.promise; expect(controls.configure(scope,key,{modelProfileId:"alternate"}).controls).toMatchObject({modelProfileId:"fixture-model",pending:{modelProfileId:"alternate"}}); }
  finally{resume.resolve();}
  expect(await run).toMatchObject({status:"completed",taskId:key.taskId});
  expect(wires.map(w=>w.id)).toEqual(["fixture-model","alternate"]);
  expect(JSON.stringify(wires[1]?.wire)).not.toMatch(/synthetic read complete|read-0|thought-/);
  expect(controls.status(scope,key)).toMatchObject({childRunId:key.childRunId,controls:{modelProfileId:"alternate"},progress:{rounds:2,tools:3}});
  expect(f.executionSnapshots).toHaveLength(3);
});

it("opens the specific active child during a held model request; a narrower child level reaches the next tool, without private content", async()=>{
  const hold=Promise.withResolvers<void>(), entered=Promise.withResolvers<void>();
  const check=vi.fn(async (level:string)=>level!=="read-only");
  const f=fixture({
    beforeModel:async()=>{entered.resolve();await hold.promise;},
    live:root=>({workspace:{binding:{bindingId:"selected",workspaceRoot:root,boundAt:0,displayName:"selected"},directoryCurrent:()=>true,observedDirectoryKey:()=>true},knowsModel:id=>id==="fixture-model",check,revalidate:()=>true}),
    checkPermission:async()=>true,
  });
  const task={taskId:f.session.id,childRunId:f.session.childRunId};
  const scope={parentSessionId:f.session.parentConversationId,workspaceRoot:f.root,bindingId:"selected",parentFileAccessLevel:"per-action" as const};
  const controls=getLiveChildControls(f.tasks), running=f.execute();
  try{
    await entered.promise;
    const live=controls.status(scope,task);
    expect(live).toMatchObject({status:"running",agentId:f.session.agent.id,controls:{modelProfileId:"fixture-model",workspaceBound:true},progress:{rounds:1}});
    expect(JSON.stringify(live)).not.toContain("Read three synthetic inputs");
    expect(()=>controls.status({...scope,bindingId:"replaced"},task)).toThrow();
    controls.configure(scope,task,{fileAccessLevel:"read-only"});
  }finally{hold.resolve();}
  const result=await running;
  expect(check).toHaveBeenCalled();expect(check.mock.calls.every(([level])=>level==="read-only")).toBe(true);
  expect(f.executionSnapshots).toHaveLength(0);
  expect(controls.status(scope,task).status).toBe(result.status);
});
