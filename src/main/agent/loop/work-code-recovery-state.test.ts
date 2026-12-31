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
