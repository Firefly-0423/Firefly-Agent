import { describe, expect, it } from "vitest";
import { prepareWorkCodeRecoveryState } from "./run-recovery";
import type { WorkCodeRecoveryCheckpoint, WorkCodeRecoveryEvidence } from "./work-code-recovery-types";
import { digestInvocation } from "./external-recovery-identity";

const key = digestInvocation("host fixture operation");
const prior = digestInvocation("inherited proven effect");
const record = { toolCallId:"exec-a", toolName:"write_file", sideEffect:"idempotent_mutation" as const, status:"committed" as const, updatedAt:5, completedEffectKey:key };
const result = { conversationId:"task", runId:"old", assistantEntryId:"entry", toolCallId:"exec-a", toolName:"write_file", outcome:"success" as const, effectKey:key };
const checkpoint = (extra: Partial<WorkCodeRecoveryCheckpoint> = {}): WorkCodeRecoveryCheckpoint => ({
  runId:"old", conversationId:"task", status:"interrupted", rounds:3, cache:{cacheEpoch:5,epochReason:"run_start"},
  toolCalls:[record], recoveryReason:"model_interrupted",
  state:{todoItems:[{id:"remaining",content:"Verify",status:"pending"}],uncertainEffects:[]}, ...extra,
});
const evidence = (extra: Partial<WorkCodeRecoveryEvidence> = {}): WorkCodeRecoveryEvidence => ({toolResults:[result],uncertainEffects:[],...extra});

describe("Main-owned Work/Code recovery projection", () => {
  it("retains only checked task state and a new cache epoch, never historical transport or approval state", () => {
    const old = checkpoint({ resumedFromRunId:"ancestor", state:{ todoItems:[{id:"remain",content:"Verify",status:"pending"}],uncertainEffects:[],
      priorCompletedEffectKeys:[prior], completedEffectKeys:[digestInvocation("untied")],
      ...({ oldProviderResponse:"sensitive", staleApproval:"ignored" } as object) } });
    const recovered = prepareWorkCodeRecoveryState(old,evidence());
    expect(recovered.cache).toEqual({cacheEpoch:6,epochReason:"recovery"});
    expect(recovered.state).toEqual({todoItems:[{id:"remain",content:"Verify",status:"pending"}],uncertainEffects:[],priorCompletedEffectKeys:[prior,key],completedEffectKeys:[],pendingShellJobIds:[]});
    expect(recovered).not.toHaveProperty("messages");
    expect(JSON.stringify(recovered)).not.toContain("sensitive");
    expect(old.state.completedEffectKeys).toHaveLength(1);
  });
  it.each([
    { ...result, runId:"other" }, { ...result, conversationId:"other" },
    { ...result, toolName:"read_file" }, { ...result, effectKey:digestInvocation("wrong") },
    { ...result, effectKey:undefined }, { ...result, outcome:"unknown" as const },
  ])("rejects an unmatched or unproven completion and retains possible effects (%j)", (receipt) => {
    const recovered = prepareWorkCodeRecoveryState(checkpoint(),evidence({toolResults:[receipt]}));
    expect(recovered.state.priorCompletedEffectKeys).toEqual([]);
    expect(recovered.state.uncertainEffects).toContainEqual(expect.objectContaining({id:"old:exec-a",toolName:"write_file",argumentsUnavailable:true}));
  });
  it("does not silently recover a stopped task or infer another task's prior keys", () => {
    expect(()=>prepareWorkCodeRecoveryState(checkpoint({status:"cancelled"}),evidence())).toThrow();
    const resumed=prepareWorkCodeRecoveryState(checkpoint({state:{todoItems:[],uncertainEffects:[],priorCompletedEffectKeys:[prior]}}),evidence());
    expect(resumed.state.priorCompletedEffectKeys).toEqual([key]);
  });
  it("extracts a real background launch identity and never mistakes the launch for a completed job", () => {
    const launch={...record,toolName:"run_shell",sideEffect:"non_idempotent_side_effect" as const,backgroundJobId:"job-one"};
    const recovered=prepareWorkCodeRecoveryState(checkpoint({toolCalls:[launch]}),evidence({toolResults:[{...result,toolName:"run_shell",backgroundJobId:"job-one"}]}));
    expect(recovered.state.pendingShellJobIds).toEqual(["job-one"]);
    expect(recovered.state.uncertainEffects).toContainEqual(expect.objectContaining({toolName:"run_shell",id:"task-background:job-one"}));
    const unproven=prepareWorkCodeRecoveryState(checkpoint({toolCalls:[launch]}),evidence({toolResults:[{...result,toolName:"run_shell",backgroundJobId:"forged"}]}));
    expect(unproven.state.pendingShellJobIds).toEqual([]);
  });
  it("does not mark a proven read or an unexecuted action as an uncertain mutation", () => {
    const read={...record,toolCallId:"read",toolName:"read_file",sideEffect:"read_only" as const};
    const denial={...record,toolCallId:"denial",status:"not_executed" as const};
    const recovered=prepareWorkCodeRecoveryState(checkpoint({toolCalls:[read,denial]}),evidence({toolResults:[]}));
    expect(recovered.state.uncertainEffects).toEqual([]);
    expect(recovered.state.priorCompletedEffectKeys).toEqual([]);
  });
  it("retains two successful committed internal todo pairs without inventing an external effect identity",()=>{
    const todoRecords=["todo-initial","todo-partial"].map(toolCallId=>({toolCallId,toolName:"update_todo",sideEffect:"non_idempotent_side_effect" as const,status:"committed" as const,updatedAt:5}));
    const todoProofs=todoRecords.map(row=>({conversationId:"task",runId:"old",assistantEntryId:"assistant-"+row.toolCallId,toolCallId:row.toolCallId,toolName:row.toolName,outcome:"success" as const}));
    const recovered=prepareWorkCodeRecoveryState(checkpoint({toolCalls:[...todoRecords,record],state:{todoItems:[{id:"a",content:"First",status:"completed"},{id:"b",content:"Second",status:"pending"}],uncertainEffects:[]}}),evidence({toolResults:[...todoProofs,result]}));
    expect(recovered.state.todoItems.map(({id,status})=>({id,status}))).toEqual([{id:"a",status:"completed"},{id:"b",status:"pending"}]);
    expect(recovered.state.uncertainEffects).toEqual([]);
    expect(recovered.state.priorCompletedEffectKeys).toEqual([key]);
  });
  it("never adds a completion key from a todo receipt even if legacy metadata includes a matched digest",()=>{
    const todo={...record,toolCallId:"todo",toolName:"update_todo",completedEffectKey:prior};
    const proof={...result,toolCallId:"todo",toolName:"update_todo",effectKey:prior};
    const recovered=prepareWorkCodeRecoveryState(checkpoint({toolCalls:[todo]}),evidence({toolResults:[proof]}));
    expect(recovered.state.priorCompletedEffectKeys).toEqual([]);
    expect(recovered.state.uncertainEffects).toEqual([]);
  });
  it.each(["missing","duplicate","wrong-run","wrong-conversation","wrong-tool","missing-assistant","unknown","failure","started"] as const)("does not infer a completed internal todo from %s evidence",kind=>{
    const todo={toolCallId:"todo-partial",toolName:"update_todo",sideEffect:"non_idempotent_side_effect" as const,status:kind==="started"?"started" as const:"committed" as const,updatedAt:5};
    const receipt:WorkCodeRecoveryEvidence["toolResults"][number]={conversationId:"task",runId:"old",assistantEntryId:"assistant",toolCallId:todo.toolCallId,toolName:todo.toolName,outcome:"success"};
    const proofs=kind==="missing"?[]:kind==="duplicate"?[receipt,receipt]:[{...receipt,
      ...(kind==="wrong-run"?{runId:"different"}:{}),...(kind==="wrong-conversation"?{conversationId:"different"}:{}),...(kind==="wrong-tool"?{toolName:"write_file"}:{}),...(kind==="missing-assistant"?{assistantEntryId:""}:{}),
      ...(kind==="unknown"?{outcome:"unknown" as const}:{}),...(kind==="failure"?{outcome:"failure" as const}:{})}];
    const recovered=prepareWorkCodeRecoveryState(checkpoint({toolCalls:[todo]}),evidence({toolResults:proofs}));
    expect(recovered.state.uncertainEffects).toContainEqual(expect.objectContaining({id:"old:todo-partial",toolName:"update_todo"}));
    expect(recovered.state.priorCompletedEffectKeys).toEqual([]);
  });
  it("does not bless an external write lacking host identity or remove pre-existing uncertainty",()=>{
    const old={id:"ancestor:unconfirmed-todo",toolCallId:"unconfirmed-todo",toolName:"update_todo",fingerprint:digestInvocation("old"),message:"unconfirmed"};
    const todo={toolCallId:"todo-partial",toolName:"update_todo",sideEffect:"non_idempotent_side_effect" as const,status:"committed" as const,updatedAt:5};
    const proof={conversationId:"task",runId:"old",assistantEntryId:"assistant",toolCallId:todo.toolCallId,toolName:todo.toolName,outcome:"success" as const};
    const recovered=prepareWorkCodeRecoveryState(checkpoint({toolCalls:[todo,{...record,completedEffectKey:undefined}],state:{todoItems:[],uncertainEffects:[old]}}),evidence({toolResults:[proof,{...result,effectKey:undefined}]}));
    expect(recovered.state.uncertainEffects.map(e=>e.id).sort()).toEqual(["ancestor:unconfirmed-todo","old:exec-a"]);
    expect(recovered.state.priorCompletedEffectKeys).toEqual([]);
  });
  it("blocks a paired direct legacy plugin result whose actual host lifecycle is still unknown",async()=>{
    const {dispatchToolCall}=await import("./tool-dispatcher");
    const name="legacy_plugin__send",args={body:"private-fixture"};
    const row={toolCallId:"old-call",toolName:name,sideEffect:"non_idempotent_side_effect" as const,status:"unknown" as const,updatedAt:5};
    const old=checkpoint({toolCalls:[row],state:{todoItems:[],uncertainEffects:[]}});
    const proof={conversationId:"task",runId:"old",assistantEntryId:"real-paired-fixture",toolCallId:row.toolCallId,toolName:name,outcome:"success" as const};
    const unchanged=structuredClone(old);
    const recovered=prepareWorkCodeRecoveryState(old,evidence({toolResults:[proof]}));
    expect(recovered.state.uncertainEffects).toContainEqual(expect.objectContaining({id:"old:old-call",toolName:name,argumentsUnavailable:true,fingerprint:expect.stringMatching(/^sha256:[a-f0-9]{64}$/)}));
    expect(recovered.state.priorCompletedEffectKeys).toEqual([]);
    let calls=0;
    const def={id:name,name,description:"offline fixture",enabled:true,effectKind:"external_side_effect" as const,inputSchema:{type:"object" as const,properties:{}},execute:async()=>{calls++;return "offline";}};
    const attempted=await dispatchToolCall({id:"retry",name,arguments:JSON.stringify(args)},{tools:[def],state:recovered.state});
    expect(attempted.outcome).toBe("not_executed");expect(calls).toBe(0);
    expect(old).toEqual(unchanged);expect(JSON.stringify(recovered)).not.toContain(args.body);
  });
  it("drops legacy repeat authorization and old diagnostic/output text", () => {
    const old={id:"old:unknown",toolCallId:"unknown",toolName:"run_shell",fingerprint:"old private args",
      message:"raw old output",repeatAuthorization:{source:"user" as const,grantedAt:1}};
    const recovered=prepareWorkCodeRecoveryState(checkpoint({toolCalls:[],state:{todoItems:[],uncertainEffects:[old]}}),evidence({toolResults:[]}));
    expect(recovered.state.uncertainEffects[0]).toMatchObject({id:old.id,fingerprint:digestInvocation(old.fingerprint)});
    expect(recovered.state.uncertainEffects[0]).not.toHaveProperty("repeatAuthorization");
    expect(JSON.stringify(recovered)).not.toContain("raw old output");
    expect(JSON.stringify(recovered)).not.toContain("old private args");
  });
});
