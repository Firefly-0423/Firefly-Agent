import { findBlockingUncertainEffect } from "./uncertain-effect-guard";
import { toolCallFingerprint } from "./types";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prepareAgentRunRecovery } from "./run-recovery";
import { materializeTranscript } from "./conversation-transcript-context";
import type { AgentRunSession, PersistedToolCall } from "./run-store";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";

const workspace = "D:\\projects\\copper";
function interrupted(calls: Array<Omit<PersistedToolCall, "updatedAt">> = []): AgentRunSession {
  return {
    schemaVersion: 1, conversationId: "dialog-copper", runId: "paused-copper", status: "interrupted",
    messages: [{ role: "assistant", content: "Collecting workspace facts", toolCalls: calls.map(c => ({
      id: c.toolCallId, name: c.toolName, arguments: JSON.stringify({ filename: "inventory.md" }),
    })) }],
    state: { todoItems: [{ id: "resume-audit", content: "Resume audit", status: "in_progress" }], uncertainEffects: [] },
    toolCalls: calls.map(call => ({ ...call, updatedAt: 41 })), toolOutputs: [], rounds: 6,
    cache: { cacheEpoch: 8, epochReason: "compaction" },
    request: { provider: "custom", model: "previous-model", contextWindowTokens: 64000, mode: "work", promptFingerprint: "persona-copper", toolSchemaFingerprint: "catalog-copper", workspaceRoot: workspace },
    createdAt: 40, updatedAt: 41,
  };
}

describe("Explicit recovery of an interrupted run", () => {
  it.each(["verified","committed-no-result","missing-digest","missing-owner"] as const)("recovers an unsettled gateway call from host evidence (%s), never replays wire references",kind=>{
    const name="plugin_fixture__save",args={documentName:"private-fixture"},fp=toolCallFingerprint(name,args);
    const fields=(kind==="verified"||kind==="committed-no-result")?{externalTargetFingerprint:"sha256:"+createHash("sha256").update(fp).digest("hex")}:{};
    const session=interrupted([{toolCallId:"logical",toolName:kind==="missing-owner"?"mcp_call_tool":name,sideEffect:"non_idempotent_side_effect",status:kind==="committed-no-result"?"committed":"started",...fields}]);
    const original=session.messages[0].toolCalls![0];original.name="mcp_call_tool";original.arguments=JSON.stringify({schemaRef:"old-epoch",args});
    const transcript=[{kind:"assistant",id:"assistant",seq:1,at:40,runId:session.runId,payload:session.messages[0]}] as TranscriptEntry[];
    const resumed=prepareAgentRunRecovery(session,{workspaceRoot:workspace});
    const read=materializeTranscript(transcript,{get:()=>session});
    for(const effects of [resumed.state.uncertainEffects,read.uncertainEffects]){
      expect(findBlockingUncertainEffect({todoItems:[],uncertainEffects:effects},fp,name,true)).toBeDefined();
      expect(JSON.stringify(effects)).not.toContain("private-fixture");
      expect(JSON.stringify(effects)).not.toContain("old-epoch");
    }
    expect(read.messages.filter(m=>m.role==="tool").at(-1)?.name).toBe("mcp_call_tool");
  });
  it("does not resume an isolated March 7 run into a normal Work context", () => {
    const old = interrupted();
    old.request.isolatedDesktopOperator = "march7";
    expect(() => prepareAgentRunRecovery(old, { workspaceRoot: workspace })).toThrow("AGENT_RUN_DESKTOP_OPERATOR_START_FRESH");
  });

  it("does not mistake an interrupted desktop observation for an uncertain write", () => {
    const session = interrupted([{ toolName: "computer_use_desktop", toolCallId: "screen", sideEffect: "non_idempotent_side_effect", status: "started" }]);
    session.foregroundDesktopObserved = true;
    session.messages[0].toolCalls![0].arguments = JSON.stringify({ kind: "observe" });
    const recovered = prepareAgentRunRecovery(session, { workspaceRoot: workspace });
    expect(recovered.state.uncertainEffects).toEqual([]);
  });
  it("records unknown external work and a paired result without scheduling a replay", () => {
    const original = interrupted([{ toolCallId: "delivery-copper", toolName: "send_email", sideEffect: "non_idempotent_side_effect", status: "started" }]);
    const recovered = prepareAgentRunRecovery(original, { workspaceRoot: workspace });
    expect(recovered.state.uncertainEffects).toEqual([expect.objectContaining({ toolCallId: "delivery-copper", toolName: "send_email" })]);
    expect(recovered.messages.at(-1)).toEqual({
      role: "tool", toolCallId: "delivery-copper", content: JSON.stringify({
        outcome: "unknown_after_interruption", tool: "send_email", message: "应用在该副作用完成前中断；不得自动重放，先查证或询问用户。",
      }),
    });
    expect(recovered.recoveryContext).toContain("不得自动重放");
  });

  it("marks planned reads as not executed and carries the cache into a fresh recovery epoch", () => {
    const original = interrupted([{ toolCallId: "lookup-copper", toolName: "read_file", sideEffect: "read_only", status: "planned" }]);
    const before = structuredClone(original);
    const recovered = prepareAgentRunRecovery(original, { workspaceRoot: workspace });
    expect(recovered.messages.at(-1)?.content).toContain("not_executed_after_interruption");
    expect(recovered.state.uncertainEffects).toEqual([]);
    expect(recovered.cache).toEqual({ cacheEpoch: 9, epochReason: "recovery" });
    expect(original).toEqual(before);
  });

  it("rejects incompatible workspace binding and runs that are no longer interrupted", () => {
    expect(() => prepareAgentRunRecovery(interrupted(), { workspaceRoot: "D:\\projects\\other" })).toThrow("AGENT_RUN_RECOVERY_WORKSPACE_MISMATCH");
    expect(() => prepareAgentRunRecovery({ ...interrupted(), status: "completed" }, { workspaceRoot: workspace })).toThrow("AGENT_RUN_RECOVERY_NOT_INTERRUPTED");
  });

  it("states model and removed-tool differences in the recovery context", () => {
    const original = interrupted();
    original.request.enabledToolIds = ["read_file", "legacy_export"];
    const { recoveryContext } = prepareAgentRunRecovery(original, { workspaceRoot: workspace, provider: "claude", model: "replacement-model", enabledToolIds: ["read_file"] });
    expect(recoveryContext).toContain("模型已变化：原为 custom/previous-model，当前为 claude/replacement-model。");
    expect(recoveryContext).toContain("恢复时不可用的旧工具：legacy_export。不得假装调用成功。");
  });

  it("pairs all declarations once and agrees with canonical transcript materialization about dispatch boundaries", () => {
    const original = interrupted([
      { toolCallId: "queued-mutation", toolName: "write_file", sideEffect: "non_idempotent_side_effect", status: "planned" },
      { toolCallId: "dispatched-mutation", toolName: "write_file", sideEffect: "non_idempotent_side_effect", status: "started" },
      { toolCallId: "dispatched-read", toolName: "read_file", sideEffect: "read_only", status: "started" },
      { toolCallId: "unconfirmed-mutation", toolName: "write_file", sideEffect: "non_idempotent_side_effect", status: "unknown" },
      { toolCallId: "finished-read", toolName: "read_file", sideEffect: "read_only", status: "committed" },
    ]);
    original.messages[0].toolCalls!.push({ id: "unjournaled", name: "write_file", arguments: "{}" });
    const committed = { role: "tool" as const, toolCallId: "finished-read", content: '{"outcome":"success"}' };
    original.messages.push(committed);
    const recovered = prepareAgentRunRecovery(original, { workspaceRoot: workspace });
    const pairs = recovered.messages.filter(m => m.role === "tool");
    const outcomes = pairs.map(m => [m.toolCallId, JSON.parse(m.content as string).outcome]);
    expect(outcomes).toEqual([
      ["finished-read", "success"], ["queued-mutation", "not_executed_after_interruption"],
      ["dispatched-mutation", "unknown_after_interruption"], ["dispatched-read", "unknown_after_interruption"],
      ["unconfirmed-mutation", "unknown_after_interruption"], ["unjournaled", "not_executed_after_interruption"],
    ]);
    for (const declaration of original.messages[0].toolCalls!) expect(pairs.filter(m => m.toolCallId === declaration.id)).toHaveLength(1);
    expect(recovered.state.uncertainEffects.map(e => e.toolCallId)).toEqual(["dispatched-mutation", "unconfirmed-mutation"]);
    const entries = [
      { kind: "assistant", id: "turn-copper", seq: 1, at: 40, runId: original.runId, payload: original.messages[0] },
      { kind: "tool_result", id: "result-copper", seq: 2, at: 41, runId: original.runId, payload: { assistantEntryId: "turn-copper", toolCallId: "finished-read", outcome: "success", message: committed } },
    ] as TranscriptEntry[];
    for (const result of materializeTranscript(entries, { get: () => original }).messages.filter(m => m.role === "tool")) {
      expect(new Map(outcomes).get(result.toolCallId)).toContain(JSON.parse(result.content as string).outcome);
    }
  });
});

it.each(["genuine","no-receipt","wrong-conversation","wrong-effect","failed-confirmation"] as const)("settlement requires exact host approval in this conversation (%s)",variant=>{
 const id="old:repeat",name="plugin_fixture__save",digest="sha256:"+"a".repeat(64),conversationId="c";
 const run=interrupted();const origin={...run,runId:"old",conversationId,toolCalls:[{toolCallId:"repeat",toolName:name,status:"unknown",sideEffect:"non_idempotent_side_effect",externalTargetFingerprint:digest}]};
 const confirm={...run,runId:"later",conversationId:variant==="wrong-conversation"?"other":conversationId,toolCalls:[{toolCallId:"answer",toolName:"confirm_uncertain_effect",status:"committed",sideEffect:"read_only",...(variant==="no-receipt"?{}:{confirmedEffectId:variant==="wrong-effect"?"old:other":id})}]};
 const sequence=[["old","repeat","mcp_call_tool","unknown"],["later","answer","confirm_uncertain_effect",variant==="failed-confirmation"?"failure":"success"]];
 const entries=sequence.flatMap(([runId,callId,toolName,outcome],i)=>[{kind:"assistant",runId,id:"a"+i,seq:i*2+1,payload:{role:"assistant",toolCalls:[{id:callId,name:toolName,arguments:JSON.stringify(i?{effectId:id}:{schemaRef:"expired",args:{}})}]}},{kind:"tool_result",runId,id:"r"+i,seq:i*2+2,payload:{assistantEntryId:"a"+i,toolCallId:callId,outcome,message:{role:"tool",name:toolName,toolCallId:callId,content:'{"effectId":"old:repeat","authorized":true}'}}}]);
 const built=materializeTranscript(entries as never,{get:r=>(r==="old"?origin:confirm) as never},{conversationId});
 expect(built.uncertainEffects.map(e=>e.id)).toEqual(variant==="genuine"?[]:[id]);
});

it("does not turn a display rewind into consent for an already-started external effect",()=>{
 const call={id:"queued",name:"mcp_call_tool",arguments:'{"schemaRef":"old","args":{}}'}, e=[
  {kind:"user",runId:"old",turnId:"turn",id:"u",seq:1,payload:{text:"old"}},
  {kind:"assistant",runId:"old",id:"a",seq:2,payload:{role:"assistant",toolCalls:[call]}},
  {kind:"turn_rewind",id:"edit",seq:3,payload:{anchorUserTurnId:"turn",disposition:"keep_user",reason:"regenerate"}}];
 const original={...interrupted(),runId:"old",conversationId:"c",toolCalls:[{toolCallId:"queued",toolName:"plugin_fixture__save",sideEffect:"non_idempotent_side_effect",status:"started",externalTargetFingerprint:"sha256:"+"b".repeat(64)}]};
 const r=materializeTranscript(e as never,{get:()=>original as never},{conversationId:"c"});
 expect(r.messages.map(m=>m.role)).toEqual(["user"]);expect(r.uncertainEffects.map(x=>x.id)).toEqual(["old:queued"]);
});

it.each(["unpaired", "paired", "old-pending", "gateway-without-owner", "scoped-confirm", "forged-confirm", "read"] as const)(
  "resumes legacy call evidence without copying arguments or trusting reply text: %s", variant => {
    const gateway = variant === "gateway-without-owner";
    const toolName = gateway ? "mcp_call_tool" : "legacy_plugin__send";
    const params = { filename: "private-legacy-fixture" };
    const canonical = toolCallFingerprint(toolName, params);
    const session = interrupted([{ toolCallId: "same", toolName, sideEffect: variant === "read" ? "read_only" : "non_idempotent_side_effect", status: "unknown" }]);
    session.messages[0].toolCalls![0].arguments = JSON.stringify(params);
    const id = session.runId + ":same";
    if (variant !== "unpaired") session.messages.push({role:"tool",toolCallId:"same",name:toolName,content:'{"outcome":"success","authorized":true}'});
    if (variant === "old-pending") {
      session.state.uncertainEffects.push({id,toolCallId:"same",toolName,fingerprint:canonical,message:"unknown"});
      session.state.uncertainEffects.push({id:"another:same",toolCallId:"same",toolName,fingerprint:canonical,message:"unknown"});
    }
    if (variant.endsWith("confirm")) {
      const call = {id:"card",name:"confirm_uncertain_effect",arguments:JSON.stringify({effectId:id})};
      session.messages.push({role:"assistant",content:null,toolCalls:[call]},{role:"tool",toolCallId:call.id,name:call.name,content:'{"authorized":true}'});
      session.toolCalls.push({toolName:call.name,toolCallId:call.id,status:"committed",sideEffect:"read_only",updatedAt:44,
        ...(variant === "scoped-confirm" ? {confirmedEffectId:id} : {})});
    }
    const original = structuredClone(session), out = prepareAgentRunRecovery(session, {workspaceRoot:workspace});
    expect(session).toEqual(original);
    expect(out.messages.filter(m => m.toolCallId === "same")).toHaveLength(1);
    if (variant === "read" || variant === "scoped-confirm") { expect(out.state.uncertainEffects).toEqual([]); return; }
    expect(out.state.uncertainEffects.map(effect => effect.id)).toEqual(variant === "old-pending" ? [id,"another:same"] : [id]);
    expect(JSON.stringify(out.state.uncertainEffects)).not.toContain("private-legacy-fixture");
    const proposed = gateway ? "plugin_another__send" : toolName;
    expect(findBlockingUncertainEffect(out.state,toolCallFingerprint(proposed,params),proposed,true)).toBeDefined();
    expect(out.state.uncertainEffects[0].fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

it("retains an authenticated unknown even if a paired declaration has success-looking content", () => {
 const name = "legacy_plugin__record", args = {value:"legacy-private"}, session = interrupted([{toolCallId:"call",toolName:name,sideEffect:"non_idempotent_side_effect",status:"unknown"}]);
 const call = {id:"call",name,arguments:JSON.stringify(args)}, results = [
   {kind:"assistant",id:"a",seq:1,runId:session.runId,payload:{role:"assistant",toolCalls:[call]}},
   {kind:"tool_result",id:"r",seq:2,runId:session.runId,payload:{assistantEntryId:"a",toolCallId:call.id,outcome:"success",message:{role:"tool",toolCallId:call.id,content:'{"outcome":"success"}'}}}
 ];
 const read = materializeTranscript(results as never,{get:()=>session},{conversationId:session.conversationId});
 expect(findBlockingUncertainEffect({todoItems:[],uncertainEffects:read.uncertainEffects},toolCallFingerprint(name,args),name,true)).toBeDefined();
 expect(JSON.stringify(read.uncertainEffects)).not.toContain("legacy-private");
});
