import path from "node:path";
vi.mock("../../base/storage/token-usage-store",()=>({recordRequest:vi.fn(),recordUsage:vi.fn(),recordModelCall:vi.fn(),recordToolCall:vi.fn()}));
import fs from "node:fs";
import {historyOriginEvent} from '../../memory/history/history-origins';
import { expect, it, vi } from "vitest";
import { contextFixture } from "../../../../scripts/verify/memory-context/context-fixture";
import { createMainUserFactCoordinator } from "../../memory/policy/main-user-fact-coordinator";
import { createMainFactSelector } from "../../memory/recall/main-fact-selector";
import { createMainRecall } from "../../memory/recall/main-recall";
import { createMainHistory } from "../../memory/history/main-history";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createTranscriptSink, requireTranscriptSinkBinding } from "../loop/transcript-sink";
import type { ChatMessage, ChatRequest } from "../../model/providers/types";
import type { ChatMessage as StoredChatMessage } from "../../../shared/chat-types";
import type { MainMemoryRunLifecycle } from "./main-memory-runtime";
import { createDefaultRunCapture } from "./default-run-capture";
import { createTemporaryRunCapture } from "./temporary-run-capture";
import {createMainAttachmentProjectionAuthority,prepareMainAttachmentProjection} from "../../memory/context/main-attachment-projection";
import { bindRunAdjustmentPoller, createRunAdjustmentPoller } from "../runtime/pending-adjustment";
import { exactly } from "../../../shared/testing/error-code.test-support";

async function fixture(options: { sqlite?: boolean; attachmentBody?: string; facts?: boolean; userText?: string; historyTexts?: string[]; maxSTokens?: number; summary?: { protectedRecentTurns: number; leaseMs?: number }; beforeMutation?: NonNullable<Parameters<typeof import("./default-run-capture").createDefaultRunCapture>[0]>["beforeMutation"] } = {}) {
  const { createDefaultRunCapture } = await import("./default-run-capture");
  const f = await contextFixture();
  const dataRoot = path.join(f.root, "conversation");
  const store = new ConversationTranscriptStore(dataRoot);
  if (options.sqlite) fs.mkdirSync(dataRoot);
  const owner = options.sqlite ? store.startSqliteOwner({legacyDataRoot:dataRoot,assertPrimary:()=>true}) : undefined;
  const userText = options.userText ?? "synthetic question";
  if(options.maxSTokens!==undefined)f.options.budget.maxSTokens=options.maxSTokens;
  for(const [index,text] of (options.historyTexts??[]).entries())await store.append("session-a",{id:`history-${index}`,kind:"user",turnId:`history-${index}`,revision:1,at:500+index,payload:{text}});
  const attachmentAuthority=createMainAttachmentProjectionAuthority(),attachments=options.attachmentBody?[{kind:"document" as const,name:"synthetic.txt",filePath:"/synthetic/not-read.txt"}]:undefined;
  if(attachments){const grant=attachmentAuthority.issue({sessionId:"session-a",userTurnId:"u1",userRevision:1,userText,attachments,assertCurrent(){}});await prepareMainAttachmentProjection(grant,async()=>[{type:"text",text:options.attachmentBody!}]);}
  await store.append("session-a", { id: "u1", kind: "user", turnId: "u1", revision: 1, at: 1000, payload: { text: userText, ...(attachments?{attachments}:{}) } });
  const controller = new AbortController();
  let tracked = 0, settled = 0;
  const lifecycle: MainMemoryRunLifecycle = {
    signal: controller.signal,
    assertCurrent() { if (controller.signal.aborted) throw Error("MEMORY_CONTEXT_CANCELLED"); },
    track(operation) { tracked++; const result = operation(); void result.finally(() => { settled++; }).catch(() => {}); return result; },
  };
  const target = { store, conversationId: "session-a", runId: "run-a", assistantTurnId: "assistant-turn" };
  const factOptions = options.facts ? {
    currentUserSource: async ({ userTurnId }: { userTurnId: string; userRevision: number }) => {
      const identity = { ...f.identity, messageId: userTurnId };
      f.provider.write(identity, { text: userText, role: "user", trust: "direct-user-event", occurredAt: 1000 });
      return f.registry.capture(f.access, f.provider.adapter, identity);
    },
    coordinator: createMainUserFactCoordinator({ actorAuthority: f.actorAuthority, registry: f.registry, policy: f.policy }),
    selector: createMainFactSelector({ actorAuthority: f.actorAuthority, registry: f.registry, policy: f.policy, recall: createMainRecall({ actorAuthority: f.actorAuthority, transport: { ...f.transport, recallCommand: async (command: unknown) => f.repo.recallCommand(command) } }) }),
    limits: { maxFacts: 20 },
  } : undefined;
  const captureOptions = { ...target, attachmentProjection:attachmentAuthority.token, context: f.context, actorAuthority: f.actorAuthority, actorToken: f.actor, registry: f.registry, ...(factOptions ? { facts: factOptions } : {}), ...(options.beforeMutation ? { beforeMutation: options.beforeMutation } : {}), ...(options.summary ? { summary: options.summary } : {}) };
  const capture = createDefaultRunCapture(captureOptions);
  const original = createTranscriptSink(target), sink = capture.bindSink!(original, lifecycle);
  const request: ChatRequest = { model: "synthetic-model", stream: false, messages: [{ role: "system", content: "I prefer zsh" }, { role: "user", content: "forged request history" }] };
  async function response() {
    const sources = await capture.capture(request, controller.signal);
    const snapshot = await f.context.assemble(f.actor, { ...sources, sessionId: "session-a", signal: controller.signal });
    const permit = await f.context.validateForDispatch(f.actor, snapshot, controller.signal);
    await f.context.dispatch(f.actor, permit, () => ({ text: "synthetic reply" }), controller.signal);
    await capture.onResponse!({ snapshot, signal: controller.signal });
    return { sources, snapshot };
  }
  return { ...f, owner, store, capture, captureOptions, original, sink, target, request, response, controller, lifecycle, get tracked() { return tracked; }, get settled() { return settled; } };
}

it.each(["jsonl", "sqlite"])("captures canonical S, commits both tool results, and refreshes the next response snapshot (%s)", async backend => {
  const f = await fixture({sqlite:backend === "sqlite"});
  try {
  requireTranscriptSinkBinding(f.sink, f.target, f.store);
  const first = await f.response();
  const message: ChatMessage = { role: "assistant", content: "checking", toolCalls: [{ id: "t1", name: "lookup", arguments: "{}" }, { id: "t2", name: "lookup", arguments: "{}" }] };
  const assistantEntryId = await f.sink.appendAssistant({ message, roundId: "r1" });
  await Promise.all(["t1", "t2"].map(toolCallId => f.sink.appendToolResult({ assistantEntryId, message: { role: "tool", toolCallId, name: "lookup", content: `result ${toolCallId}` }, outcome: "success", roundId: "r1" })));
  const second = await f.response();
  expect(second.snapshot.snapshotId).not.toBe(first.snapshot.snapshotId);
  await f.sink.appendAssistant({ message: { role: "assistant", content: "done" }, roundId: "r2" });
  const entries = (await f.store.read("session-a")).entries;
  expect(entries.map(entry => entry.kind)).toEqual(["user", "assistant", "tool_result", "tool_result", "assistant"]);
  expect(entries.map(entry => entry.seq)).toEqual([1, 2, 3, 4, 5]);
  const snapshots = (f.commands as Array<{ kind: string; body: unknown }>).filter(command => command.kind === "snapshot");
  expect(JSON.stringify(snapshots)).not.toContain("forged request history");
  expect(await f.policy.recall(f.actor)).toEqual([]);
  expect(f.tracked).toBe(4); expect(f.settled).toBe(4);
  if (f.owner) expect(fs.existsSync(path.join(f.root, "conversation", "transcripts"))).toBe(false);
  } finally { f.owner?.close(); }
});
it('persists the actual current user and guarded response origins for native history',async()=>{
 const f=await fixture({facts:true});await f.response();await f.sink.appendAssistant({message:{role:'assistant',content:'safe response'},roundId:'r1'});
 for(const entry of (await f.store.read('session-a')).entries){
  expect(f.repo.historyCommand({kind:'originStatus',scopeKey:'scope-a',body:{actorKey:'actor-a',providerId:'synthetic',sessionId:'session-a',event:historyOriginEvent(entry)}})).toEqual({valid:true});
 }
});

it("denies a canonical write before a successful model response", async () => {
  const f = await fixture();
  await expect(f.sink.appendAssistant({ message: { role: "assistant", content: "unsent" } })).rejects.toThrow(exactly("MEMORY_CONTEXT_RESPONSE_UNSENT"));
  expect((await f.store.read("session-a")).throughSeq).toBe(1);
});

it("rejects forged or mismatched sink bindings", async () => {
  const f = await fixture();
  expect(() => f.capture.bindSink!({ ...f.original }, f.lifecycle)).toThrow(exactly("MEMORY_CONTEXT_STREAM_SINK_DENIED"));
  expect(() => f.capture.bindSink!(createTranscriptSink({ ...f.target, runId: "other-run" }), f.lifecycle)).toThrow(exactly("MEMORY_CONTEXT_STREAM_SINK_DENIED"));
  expect(() => f.capture.bindSink!(createTranscriptSink({ ...f.target, store: new ConversationTranscriptStore(path.join(f.root, "other")) }), f.lifecycle)).toThrow(exactly("MEMORY_CONTEXT_STREAM_SINK_DENIED"));
});

it.each(["edit", "insert"])("rejects %s before response observers can reserve or write", async kind => {
  const f = await fixture(); await f.response();
  await f.store.append("session-a", kind === "edit"
    ? { id: "edit", at: 1001, kind: "turn_rewind", turnId: "u1", revision: 2, payload: { anchorUserTurnId: "u1", disposition: "replace_user", reason: "edit", replacementUser: { text: "changed" } } }
    : { id: "u2", at: 1001, kind: "user", turnId: "u2", revision: 1, payload: { text: "new" } });
  const reserves = f.commands.filter((command: any) => command.kind === "transcriptReserveBatch").length;
  await expect(f.sink.appendAssistant({ message: { role: "assistant", content: "stale" } })).rejects.toThrow(exactly("MEMORY_CONTEXT_TRANSCRIPT_STALE"));
  expect(f.commands.filter((command: any) => command.kind === "transcriptReserveBatch")).toHaveLength(reserves);
  expect((await f.store.read("session-a")).entries.some(entry => entry.kind === "assistant")).toBe(false);
});

it("preserves both validation and commit guards supplied by the caller", async () => {
  const f = await fixture(); await f.response();
  let checked = 0, committed = 0;
  await f.sink.appendAssistant({ message: { role: "assistant", content: "guarded" }, guard: { throughSeq: 1, validate: async () => { checked++; }, commit: write => { committed++; return write(); } } });
  expect(checked).toBe(1); expect(committed).toBe(1);
  await expect(f.sink.appendAssistant({ message: { role: "assistant", content: "duplicate response" } })).rejects.toThrow(exactly("MEMORY_CONTEXT_RESPONSE_PROGRESS_DENIED"));
});

it("allows deterministic cancellation closure but rejects late successful response writes", async () => {
  const f = await fixture(); await f.response();
  const assistantEntryId = await f.sink.appendAssistant({ message: { role: "assistant", content: "checking", toolCalls: [{ id: "t1", name: "lookup", arguments: "{}" }] } });
  f.controller.abort();
  await expect(f.sink.appendToolResult({ assistantEntryId, message: { role: "tool", toolCallId: "t1", content: "late success" }, outcome: "success" })).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
  await expect(f.sink.appendAssistant({ message: { role: "assistant", content: "late response" } })).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
  await f.sink.closeInterruption({ reason: "user_cancel", runSession: { conversationId: "session-a", runId: "run-a", toolCalls: [{ toolCallId: "t1", toolName: "lookup", status: "started" }] } as any });
  await f.sink.checkpoint();
  const entries = (await f.store.read("session-a")).entries;
  expect(entries.filter(entry => entry.kind === "tool_result").map(entry => entry.payload.outcome)).toEqual(["unknown"]);
  expect(JSON.stringify(entries)).not.toContain("late success");
  expect(entries.at(-1)?.kind).toBe("interruption");
  expect(f.tracked).toBe(f.settled);
});

it("admits M only from the matching trusted current-user body and revision", async () => {
  const f = await fixture({ facts: true, userText: "I prefer bash" });
  const { sources } = await f.response();
  expect(sources.currentUserSourceRef?.binding.messageId).toBe("u1");
  expect(sources.factRefs).toHaveLength(1);
  expect((await f.policy.recall(f.actor)).map(fact => fact.assertion)).toEqual(["I prefer bash"]);
});

it("fans out the canonical mutation ticket before writing and rejects a failed native invalidation", async () => {
  const observed: Array<{ kind: string; entryId?: string; ticket?: object; throughSeq: number }> = [];
  let f!: Awaited<ReturnType<typeof fixture>>;
  f = await fixture({ beforeMutation: async (kind, entry, ticket) => {
    const entries = fs.readFileSync(path.join(f.root, "conversation", "transcripts", "session-a", "transcript.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    observed.push({ kind, entryId: entry?.id, ticket, throughSeq: entries.at(-1).seq });
    throw Error("MEMORY_HISTORY_NATIVE_INVALIDATION_FAILED");
  } });
  await f.response();
  await expect(f.sink.appendAssistant({ message: { role: "assistant", content: "must not persist" }, roundId: "r1" })).rejects.toThrow(exactly("MEMORY_HISTORY_NATIVE_INVALIDATION_FAILED"));
  expect(observed).toEqual([{ kind: "append", entryId: "run-a:assistant:r1", ticket: expect.any(Object), throughSeq: 1 }]);
  expect((await f.store.read("session-a")).throughSeq).toBe(1);
});

it.each([false, true])("accepts only other-session H partitions (include current: %s)", async includeCurrent => {
  const f = await fixture();
  const history = createMainHistory({ actorAuthority: f.actorAuthority, registry: f.registry,
    transport: { ...f.transport, historyCommand: async command => f.repo.historyCommand(command) } });
  const identity = { ...f.identity, sessionId: "session-b", messageId: "historical-user" };
  f.provider.write(identity, { text: "cat historical note", role: "user", trust: "direct-user-event", occurredAt: 1000 });
  const source = await f.registry.capture(f.access, f.provider.adapter, identity);
  const sibling = f.actorAuthority.bindActor(f.access, f.provider.adapter, identity);
  await history.captureSource(sibling, source, { documentId: "historical-note", incarnation: "historical-incarnation", revision: 1 });
  const scope = history.grantSessions(f.actor, [sibling], { includeCurrent });
  const result = await history.query(f.actor, { query: "cat", scope }); expect(result.hits).toHaveLength(1);
  await f.capture.close!();
  const capture = createDefaultRunCapture({ ...f.captureOptions, history: { query: async () => [result.evidence] } });
  try {
    const operation = capture.capture(f.request, f.controller.signal);
    if (includeCurrent) await expect(operation).rejects.toThrow(exactly("MEMORY_CONTEXT_HISTORY_CURRENT_SESSION_DENIED"));
    else expect((await operation).historyTokens).toEqual([result.evidence]);
  } finally { await capture.close!(); }
});

it("invalidates the synchronous capture fence before a mutation observer first awaits", async () => {
  const f = await fixture(), sources = await f.capture.capture(f.request, f.controller.signal);
  expect(sources.assertCurrent()).toBeUndefined();
  expect(sources.currentTranscript?.user).toEqual({ turnId: "u1", revision: 1 });
  expect(sources.transcriptTokens).toHaveLength(1);
  let arrive!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { arrive = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const generation = f.context.transcriptGeneration.bind(f.context);
  const spy = vi.spyOn(f.context, "transcriptGeneration").mockImplementation(async token => { arrive(); await held; return generation(token); });
  const mutation = f.store.append("session-a", { id: "early-edit", at: 2000, kind: "turn_rewind", turnId: "u1", revision: 2,
    payload: { anchorUserTurnId: "u1", disposition: "replace_user", reason: "edit", replacementUser: { text: "changed" } } });
  await arrived;
  try { expect(() => sources.assertCurrent()).toThrow(exactly("MEMORY_CONTEXT_TRANSCRIPT_STALE")); }
  finally { release(); await mutation; spy.mockRestore(); }
});

function adjustment(f: Awaited<ReturnType<typeof fixture>>) {
  const queue = [{ id: "adjust-user", rawContent: "another trusted question", visibleContent: "another trusted question", enqueuedAt: 1001, adjustRunId: "run-a" }];
  const history: StoredChatMessage[] = [];
  let commits = 0;
  const poller = createRunAdjustmentPoller("session-a", "run-a", {
    getPendingMessages: () => [...queue],
    commitPendingAdjust: () => {
      commits++; queue.splice(0);
      history.push({ id: "adjust-user", role: "user", content: "another trusted question", at: 1002, runInsertion: { version: 1, runId: "run-a", revision: 1, sequence: history.length + 1 } });
      return { ok: true, userMessage: { id: "adjust-user" }, remainingQueue: [] };
    },
    listRunInsertions: (_session: string, runId: string) => history.filter(message => message.runInsertion?.runId === runId),
  });
  const release = bindRunAdjustmentPoller(poller, { sessionId: "session-a", runId: "run-a" }, (permit, commit) => f.capture.commitRunAdjustment(permit, commit));
  return { poller, queue, history, release, get commits() { return commits; } };
}

it.each(["before-first-round", "between-rounds"])("transfers a genuine Main poller adjustment %s to the next canonical capture", async boundary => {
  const f = await fixture(), a = adjustment(f);
  if (boundary === "between-rounds") { await f.response(); await f.sink.appendAssistant({ message: { role: "assistant", content: "first answer" }, roundId: "r1" }); }
  try {
    await expect(a.poller()).resolves.toEqual({ delivered: [{ id: "adjust-user", rawContent: "another trusted question", revision: 1 }] });
    expect(a.queue).toHaveLength(0);
    const { sources } = await f.response();
    expect(sources.currentTranscript?.user).toEqual({ turnId: "adjust-user", revision: 1 });
    await f.sink.appendAssistant({ message: { role: "assistant", content: "adjusted answer" }, roundId: "r2" });
    expect((await f.store.read("session-a")).entries.filter(entry => entry.kind === "user" && entry.turnId === "adjust-user")).toHaveLength(1);
  } finally { a.release(); }
});

it("blocks a poller adjustment as non-retryable without committing history while canonical tool results are pending", async () => {
  const f = await fixture(), a = adjustment(f); await f.response();
  await f.sink.appendAssistant({ message: { role: "assistant", content: "checking", toolCalls: [{ id: "t1", name: "lookup", arguments: "{}" }] }, roundId: "r1" });
  try {
    await expect(a.poller()).resolves.toEqual({ delivered: [], blocked: { messageId: "adjust-user", reason: "MEMORY_CONTEXT_TOOL_PAIR_INVALID", retryable: false } });
    expect(a.queue).toHaveLength(1);
    expect(a.commits).toBe(0);
    expect(a.history).toEqual([]);
    expect((await f.store.read("session-a")).entries.filter(entry => entry.kind === "user")).toHaveLength(1);
  } finally { a.release(); }
});

it("returns the Main history query's evidence and coverage notice together", async () => {
  const f = await fixture(); await f.capture.close!();
  const notice = 'History coverage: {"status":"partial","covered":0,"selected":1}';
  const capture = createDefaultRunCapture({ ...f.captureOptions, history: { query: async () => ({ tokens: [], notice }) } });
  try {
    const sources = await capture.capture(f.request, f.controller.signal);
    expect(sources.historyTokens).toEqual([]); expect(sources.contextNotice).toBe(notice);
  } finally { await capture.close!(); }
});

it("blocks a poller adjustment cancelled before its canonical user write after the history commit, writing no transcript entry and delivering nothing", async () => {
  let arrive!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { arrive = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ beforeMutation: async (_kind, entry) => {
    if (entry?.kind === "user" && entry.turnId === "adjust-user") { arrive(); await held; }
  } }), a = adjustment(f);
  const pending = a.poller()!;
  await arrived; f.controller.abort(); release();
  try {
    // History is committed before the transcript write; cancellation after that stops the transcript write and the delivery.
    expect(await pending).toEqual({ delivered: [], blocked: { messageId: "adjust-user", reason: "MEMORY_CONTEXT_CANCELLED", retryable: false } });
    expect((await f.store.read("session-a")).entries.filter(entry => entry.kind === "user")).toHaveLength(1);
    expect(a.commits).toBe(1); expect(a.history.map(message => message.id)).toEqual(["adjust-user"]); expect(a.queue).toHaveLength(0);
  } finally { a.release(); }
});


it.each([true,false])("propagates only an adopted default-capture summary to the real running tool catalog (adopted=%s)",async adopted=>{
 const {runAgentLoop}=await import("../loop/agent-loop");
 const f=await fixture({historyTexts:[adopted?"old discard ".repeat(500):"short history","retained historical user"],
   maxSTokens:adopted?1500:10000,summary:{protectedRecentTurns:1}});
 const execute=vi.fn(async()=>"authorized fixture read");
 const defs:import("../../tooling/registry/tool-registry").ToolDefinition[]=Array.from({length:16},(_,i)=>({
   id:"plugin_fixture__read_"+i,name:"Read",description:"Read fixture",enabled:true,effectKind:"read",inputSchema:{type:"object",properties:{}},execute,
   pluginMeta:{pluginId:"dev.fixture",pluginName:"Fixture",toolName:"read_"+i}}));
 const extra={...defs[0],id:"plugin_fixture__new"},refresh=vi.fn(()=>[...defs,extra]);
 const wires:string[]=[];let round=0,ref="",terminalResult="",duringCommit="",undeclared="";
 const done=await runAgentLoop({tools:defs,systemPrompt:"static",messages:[{role:"user",content:"fixture"}],
   checkPermission:async()=>true,refreshScopedExternalTools:refresh,
   vendorConfig:{provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""},
   memoryRun:{close:async()=>{},bindSink:s=>s,getAcceptedCompactionGeneration:f.capture.getAcceptedCompactionGeneration,
     call:async({request})=>{
       wires.push(JSON.stringify(request.tools));let name="",args:unknown;
       const previous=()=>JSON.parse(String(request.messages.filter(m=>m.role==="tool").at(-1)?.content));
       if(round===0){name="mcp_load_schema";args={toolId:defs[0].id};}
       if(round===1){ref=JSON.parse(previous().output).schemaRef;expect(ref).toBeTruthy();
         const selected=await f.response();expect(Boolean(selected.sources.summaryIds?.length)).toBe(adopted);
         name="mcp_call_tool";args={schemaRef:ref,args:{}};}
       if(round===2){duringCommit=String(request.messages.find(m=>m.role==="tool"&&m.toolCallId==="round-1")?.content);
         undeclared=String(request.messages.find(m=>m.role==="tool"&&m.toolCallId==="unoffered")?.content);expect(wires[2].includes(extra.id)).toBe(adopted);name="mcp_call_tool";args={schemaRef:ref,args:{}};}
       if(round===3)terminalResult=String(request.messages.filter(m=>m.role==="tool").at(-1)?.content);
       const calls=name?[{id:"round-"+round,name,arguments:JSON.stringify(args)}]:[];
       if(round===1)calls.push({id:"unoffered",name:extra.id,arguments:"{}"});round++;
       return {text:name?"":"finished",raw:{},toolCalls:calls,finishReason:name?"tool_calls":"stop",assistantMessage:{role:"assistant",content:name?"":"finished",toolCalls:calls}};
     }}});
 expect(done.finalAnswer).toBe("finished");expect(JSON.parse(undeclared)).toMatchObject({category:"not_found"});
 if(adopted){expect(duringCommit).toContain("schema_reference_invalid");expect(terminalResult).toContain("schema_reference_invalid");}
 else expect(JSON.parse(terminalResult)).toMatchObject({category:"permission_denied",tool:defs[0].id}); // unchanged ref resolves; the actual read-only session still governs the target
 expect(execute).not.toHaveBeenCalled();
 expect(refresh).toHaveBeenCalledTimes(adopted?1:0);expect(wires).toHaveLength(4);
 expect(new Set(wires).size).toBe(adopted?2:1);
});
it("uses an automatic historical summary across two tool rounds without reopening its lease",async()=>{
 const f=await fixture({historyTexts:["old discard ".repeat(500),"retained historical user"],maxSTokens:1500,summary:{protectedRecentTurns:1}});
 const first=await f.response();expect(first.sources.summaryIds).toHaveLength(1);expect(f.capture.getAcceptedCompactionGeneration?.()).toBe(1);
 expect(first.snapshot.request.body.messages.map((m:any)=>m.text)).toEqual(["retained historical user","synthetic question"]);
 for(const [index,callIds] of [["1",["t1","t2"]],["2",["t3"]]] as const){
  const assistantEntryId=await f.sink.appendAssistant({message:{role:"assistant",content:`round ${index}`,toolCalls:callIds.map(id=>({id,name:"lookup",arguments:"{}"}))},roundId:`r${index}`});
  for(const toolCallId of callIds)await f.sink.appendToolResult({assistantEntryId,message:{role:"tool",name:"lookup",toolCallId,content:`result ${toolCallId}`},outcome:"success",roundId:`r${index}`});
  const next=await f.response();expect(next.sources.summaryIds).toEqual(first.sources.summaryIds);expect(f.capture.getAcceptedCompactionGeneration?.()).toBe(1);expect(next.snapshot.excluded).toEqual([]);
  expect(JSON.stringify(next.snapshot.request)).toContain("retained historical user");expect(JSON.stringify(next.snapshot.request)).toContain(`result ${callIds.at(-1)}`);
 }
 expect(f.commands.filter((c:any)=>c.kind==="summaryLease")).toHaveLength(1);expect(f.commands.filter((c:any)=>c.kind==="summaryCommit")).toHaveLength(1);
 expect((await f.store.read("session-a")).entries[0].payload.text).toBe("old discard ".repeat(500));
});
it("does not retry an automatic no-benefit selection on every tool round",async()=>{
 const f=await fixture({historyTexts:["history one","history two"],maxSTokens:10000,summary:{protectedRecentTurns:1}}),first=await f.response();
 expect(first.sources.summaryIds??[]).toEqual([]);expect(f.capture.getAcceptedCompactionGeneration?.()).toBe(0);
 const assistantEntryId=await f.sink.appendAssistant({message:{role:"assistant",content:"checking",toolCalls:[{id:"t1",name:"lookup",arguments:"{}"}]},roundId:"r1"});
 await f.sink.appendToolResult({assistantEntryId,message:{role:"tool",toolCallId:"t1",content:"done"},outcome:"success",roundId:"r1"});
 const next=await f.response();expect(next.sources.summaryIds??[]).toEqual([]);expect(JSON.stringify(next.snapshot.request)).toContain("history one");
 expect(f.commands.filter((c:any)=>c.kind==="summaryLease")).toHaveLength(1);expect(f.commands.filter((c:any)=>c.kind==="summaryCommit")).toHaveLength(0);
});
it("retains an existing summary when a trusted adjustment introduces a new user turn with no further benefit",async()=>{
 const f=await fixture({historyTexts:["old discard ".repeat(500),"retained historical user"],maxSTokens:1500,summary:{protectedRecentTurns:1}}),first=await f.response();
 expect(first.sources.summaryIds).toHaveLength(1);expect(f.capture.getAcceptedCompactionGeneration?.()).toBe(1);await f.sink.appendAssistant({message:{role:"assistant",content:"first answer"},roundId:"r1"});
 const a=adjustment(f);try{
  await a.poller();const next=await f.response();expect(next.sources.summaryIds).toEqual(first.sources.summaryIds);expect(f.capture.getAcceptedCompactionGeneration?.()).toBe(1);
  expect(next.sources.currentTranscript?.user).toEqual({turnId:"adjust-user",revision:1});
  expect(JSON.stringify(next.snapshot.request)).toContain("retained historical user");expect(JSON.stringify(next.snapshot.request)).toContain("another trusted question");
  expect(f.commands.filter((c:any)=>c.kind==="summaryLease")).toHaveLength(2);expect(f.commands.filter((c:any)=>c.kind==="summaryCommit")).toHaveLength(1);
 }finally{a.release()}
});
it("invalidated summaries are discarded and never reused after suppression changes",async()=>{
 const f=await fixture({historyTexts:["old discard ".repeat(500),"retained historical user"],userText:"I prefer English",maxSTokens:1500,summary:{protectedRecentTurns:1}}),active=await f.active(),first=await f.response();
 expect(first.sources.summaryIds).toHaveLength(1);expect(f.capture.getAcceptedCompactionGeneration?.()).toBe(1);await f.forget(active.factId!);
 const next=await f.response();expect(next.sources.summaryIds??[]).toEqual([]);
 expect((f.commands.filter((c:any)=>c.kind==="snapshot").at(-1) as any).body.requiredSummaries).toEqual([]);
 expect(f.commands.filter((c:any)=>c.kind==="summaryLease")).toHaveLength(1);
});
it("summary configuration cannot include the active user turn or create an invalid lease",async()=>{
 const f=await fixture();await f.capture.close!();
 for(const summary of [{protectedRecentTurns:0},{protectedRecentTurns:1,leaseMs:0},{protectedRecentTurns:1.5}])expect(()=>createDefaultRunCapture({...f.captureOptions,summary})).toThrow(exactly("MEMORY_CONTEXT_INPUT_INVALID"));
});

it("optional summarization does not block a fresh allowed capture after older sources are suppressed",async()=>{
 const f=await fixture({historyTexts:["old discard ".repeat(500),"retained historical user"],userText:"I prefer English",maxSTokens:1500,summary:{protectedRecentTurns:1}}),active=await f.active();
 await f.forget(active.factId!);
 const next=await f.response();expect(next.sources.summaryIds??[]).toEqual([]);
 expect(next.snapshot.request.body.messages).toEqual([{role:"user",text:"I prefer English"}]);
 expect(f.commands.filter((c:any)=>c.kind==="summaryCommit")).toHaveLength(0);
 await f.sink.appendAssistant({message:{role:"assistant",content:"new allowed answer"},roundId:"r1"});
 const continued=await f.response();expect(continued.sources.summaryIds??[]).toEqual([]);
 expect(f.commands.filter((c:any)=>c.kind==="summaryLease")).toHaveLength(1);
 expect(JSON.stringify(continued.snapshot.request)).toContain("new allowed answer");
});

it.each(["MEMORY_ACTOR_DENIED","MEMORY_RUN_READ_DENIED","UNKNOWN_SUMMARY_FAILURE"])("does not downgrade %s to an optional summary miss",async code=>{
 const f=await fixture({historyTexts:["old discard ".repeat(500),"retained historical user"],maxSTokens:1500,summary:{protectedRecentTurns:1}}),command=f.transport.contextCommand;
 f.transport.contextCommand=async input=>{if(input.kind==="summaryLease")throw Error(code);return command(input)};
 await expect(f.response()).rejects.toThrow(exactly(code));
 expect(f.commands.filter((c:any)=>c.kind==="snapshot"||c.kind==="claim"||c.kind==="summaryCommit")).toHaveLength(0);
});
it("cancellation during automatic summary counting still rejects the complete capture",async()=>{
 const f=await fixture({historyTexts:["old discard ".repeat(500),"retained historical user"],maxSTokens:1500,summary:{protectedRecentTurns:1}});
 f.setCountHook(async()=>{f.controller.abort()});
 await expect(f.response()).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
 expect(f.commands.filter((c:any)=>c.kind==="snapshot"||c.kind==="claim"||c.kind==="summaryCommit")).toHaveLength(0);
});

it("counts authorized attachment body in S while only original human text supplies M",async()=>{
 const f=await fixture({facts:true,userText:"I prefer PowerShell",attachmentBody:"I prefer attachment-only-zsh"});
 const result=await f.response();expect(JSON.stringify(result.snapshot.request)).toContain("attachment-only-zsh");
 const facts=await f.policy.recall(f.actor);expect(JSON.stringify(facts)).toContain("PowerShell");expect(JSON.stringify(facts)).not.toContain("attachment-only-zsh");
});

it("trims oldest historical turns under S budget pressure while retaining the latest user turn", async () => {
  const f = await fixture({
    historyTexts: ["oldest turn ".repeat(40), "middle turn ".repeat(20)],
    userText: "latest user question",
    maxSTokens: 120,
  });
  const first = await f.response();
  expect(first.snapshot.request.body.messages.map((m: any) => m.text)).toEqual(["latest user question"]);
  const entries = (await f.store.read("session-a")).entries;
  expect(entries).toHaveLength(3);
  expect(entries[0].payload.text).toBe("oldest turn ".repeat(40));
});

it.each([
  { minRecentCompleteTurns: 1, expectedError: "MEMORY_CONTEXT_RECENT_OVER_BUDGET" },
  { minRecentCompleteTurns: 0, expectedError: "MEMORY_CONTEXT_RECENT_INCOMPLETE" },
])("never silently drops the latest user turn when it exceeds S budget (minRecentCompleteTurns=$minRecentCompleteTurns)", async ({ minRecentCompleteTurns, expectedError }) => {
  const f = await fixture({
    historyTexts: ["earlier short turn"],
    userText: "oversized latest user turn ".repeat(40),
    maxSTokens: 120,
  });
  f.options.budget.minRecentCompleteTurns = minRecentCompleteTurns;
  await expect(f.response()).rejects.toThrow(exactly(expectedError));
  expect(f.commands.filter((c: any) => c.kind === "snapshot" || c.kind === "claim")).toHaveLength(0);
});

it("drops historical summary before the latest user turn when combined S exceeds budget", async () => {
  const f = await fixture({
    historyTexts: ["old discard ".repeat(500), "retained historical ".repeat(20)],
    userText: "latest user turn ".repeat(40),
    maxSTokens: 1000,
    summary: { protectedRecentTurns: 1 },
  });
  const result = await f.response();
  expect(result.sources.summaryIds).toHaveLength(1);
  expect(result.snapshot.request.body.messages.map((m: any) => m.text)).toEqual(["latest user turn ".repeat(40)]);
  expect(f.commands.filter((c: any) => c.kind === "summaryCommit")).toHaveLength(1);
  expect((f.commands.filter((c: any) => c.kind === "snapshot").at(-1) as any).body.requiredSummaries).toEqual([]);
});

it("summary protectedRecentTurns keeps multiple recent turns intact outside the historical summary", async () => {
  const f = await fixture({
    historyTexts: ["old discard ".repeat(500), "retained historical user", "protected recent turn"],
    userText: "latest active user turn",
    maxSTokens: 1500,
    summary: { protectedRecentTurns: 2 },
  });
  const result = await f.response();
  expect(result.sources.summaryIds).toHaveLength(1);
  expect(result.snapshot.request.body.messages.map((m: any) => m.text)).toEqual([
    "retained historical user",
    "protected recent turn",
    "latest active user turn",
  ]);
  expect(f.commands.filter((c: any) => c.kind === "summaryCommit")).toHaveLength(1);
});

it("rejects a temporary actor before observing the store or writing to memory", async () => {
  const f = await fixture();
  await f.capture.close!();
  const temporaryActor = f.actorAuthority.bindActor(f.access, f.provider.adapter, f.identity, { sessionMode: "temporary" });
  const observeSpy = vi.spyOn(f.store, "observeMutations");
  const writesBefore = f.writes;
  const commandsBefore = f.commands.length;
  expect(() => createDefaultRunCapture({ ...f.captureOptions, actorToken: temporaryActor })).toThrow(exactly("MEMORY_CONTEXT_TEMPORARY_UNSUPPORTED"));
  expect(observeSpy).not.toHaveBeenCalled();
  expect(f.writes).toBe(writesBefore);
  expect(f.commands).toHaveLength(commandsBefore);
  observeSpy.mockRestore();
});

it("keeps a temporary session isolated from a persistent run capture", async () => {
  const f = await fixture({ facts: true, userText: "persistent session question" });
  const temporaryStore = new ConversationTranscriptStore(path.join(f.root, "temporary-conversation"));
  const temporarySentinel = "temporary-only-secret-preference-rust";
  await temporaryStore.append("tmp-session", {
    id: "tmp-u1",
    kind: "user",
    turnId: "tmp-u1",
    revision: 1,
    at: 1000,
    payload: { text: `I prefer ${temporarySentinel}` },
  });
  const temporaryCapture = createTemporaryRunCapture({
    store: temporaryStore,
    conversationId: "tmp-session",
    runId: "tmp-run",
    assistantTurnId: "tmp-assistant",
  });
  try {
    const tempCaptured = await temporaryCapture.captureTemporary(f.request, f.controller.signal);
    expect(tempCaptured.units.map(u => u.messages.map(m => m.text))).toEqual([[`I prefer ${temporarySentinel}`]]);
    const persistentResult = await f.response();
    expect(JSON.stringify(persistentResult.snapshot.request)).toContain("persistent session question");
    expect(JSON.stringify(persistentResult.snapshot.request)).not.toContain(temporarySentinel);
    expect(JSON.stringify(await f.policy.recall(f.actor))).not.toContain(temporarySentinel);
    expect(JSON.stringify((await f.store.read("session-a")).entries)).not.toContain(temporarySentinel);
  } finally {
    await temporaryCapture.close!();
  }
});

it("keeps a genuine Main command mark in the guarded outer SQLite row, never in the next model request",async()=>{
 const f=await fixture({sqlite:true});
 try {
   const {openCodeReceiptChannel}=await import("../loop/transcript-sink");
   const {createHash,randomUUID}=await import("node:crypto");
   const port=openCodeReceiptChannel(f.original,f.store,f.target);await f.response();
   const args='{"verificationType":"test"}',call="real-test";
   const assistant=await f.sink.appendAssistant({message:{role:"assistant",content:"",toolCalls:[{id:call,name:"run_verification",arguments:args}]},roundId:"r1"});
   const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
   const mark={v:1 as const,id:randomUUID(),kind:"test" as const,attempt:1,scope:hash("scope"),recipe:hash("recipe"),declaration:hash(args),
     assistantSeq:port.assistantSeq(f.sink,assistant)!,writeGeneration:0,executed:true,exitCode:0,signalExit:false,timedOut:false,cancelled:false,spawnFailed:false};
   expect(port.stage(f.sink,assistant,call,mark)).toBe(true);
   await f.sink.appendToolResult({assistantEntryId:assistant,roundId:"r1",outcome:"success",message:{role:"tool",toolCallId:call,name:"run_verification",content:"clean output"},codeCommand:mark});
   expect(port.take(f.sink,mark)?.current()).toBe(true);
   const row=(await f.store.read("session-a")).entries.at(-1)!;expect(row.payload).toMatchObject({codeCommand:mark});
   await f.response();for(const c of f.commands.filter((e:{kind:string})=>e.kind==="snapshot"))expect(JSON.stringify(c.body)).not.toContain(mark.id);
   const again=await f.sink.appendAssistant({message:{role:"assistant",content:"",toolCalls:[{id:"again",name:"run_verification",arguments:args}]},roundId:"r2"});
   const second={...mark,id:randomUUID(),attempt:2,assistantSeq:port.assistantSeq(f.sink,again)!};
   expect(port.stage(f.sink,again,"again",second)).toBe(true);
   const append=f.store.append.bind(f.store),tamper=vi.spyOn(f.store,"append").mockImplementationOnce((id,draft,guard)=>{
     if(draft.kind!=="tool_result")throw Error("unexpected fixture dispatch");
     return append(id,{...draft,payload:{...draft.payload,codeCommand:{...second,exitCode:2}}},guard);
   });
   await expect(f.sink.appendToolResult({assistantEntryId:again,roundId:"r2",outcome:"success",message:{role:"tool",toolCallId:"again",name:"run_verification",content:"original"},codeCommand:second})).rejects.toThrow("MEMORY_CONTEXT_RESPONSE_PROGRESS_STALE");
   tamper.mockRestore();
   expect((await f.store.read("session-a")).entries.some(row=>row.kind==="tool_result" && row.payload.toolCallId==="again")).toBe(false);
   expect(port.take(f.sink,second)).toBeUndefined();
   port.close();
 } finally {f.owner?.close()}
});
