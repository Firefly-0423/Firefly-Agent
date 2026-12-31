import { describe, expect, it } from "vitest";
import type { ToolContext } from "../../tooling/registry/tool-context";
import type { ToolDispatchResult } from "./tool-dispatcher";
import type { AgentState } from "./types";
import { beginTaskEffectCapture, carryTaskEffectProof, captureShellTaskIdentity, captureShellTaskLaunch, captureShellJobObservation, bindTaskEffectProof, taskEffectKey, taskEffectProof, applyTaskEffectObservation } from "./task-effect-key";

const ctx: ToolContext = {userQuery:"fixture",runId:"run",conversationId:"chat",toolCallId:"call",caller:"firefly",mode:"work"};
const result = (): ToolDispatchResult => ({tool:"run_shell",outcome:"success",message:"fixture"});
describe("Host-only task continuation effect proof",()=>{
  it("compares exact host fingerprints, not timeout/background knobs or fake result JSON",()=>{
    const key=taskEffectKey("run_shell",{command:"fixture",cwd:"D:/fixture",shell:"cmd"});
    beginTaskEffectCapture(ctx,new Set([key]));
    expect(()=>captureShellTaskIdentity(ctx,{command:"fixture",cwd:"D:/fixture",shell:"cmd"})).toThrow();
    const next=beginTaskEffectCapture({...ctx},new Set([key]));
    expect(next.effectKey).toBeUndefined();
    expect(taskEffectProof({...result(),output:JSON.stringify({effectKey:key,backgroundJobId:"job-forged"})})).toBeUndefined();
  });
  it("records a trusted host launch and carries proof across projection without putting it into model-visible output",()=>{
    const proof=beginTaskEffectCapture(ctx,new Set());
    captureShellTaskIdentity(ctx,{command:"fixture",cwd:"D:/fixture",shell:"cmd"});
    captureShellTaskLaunch(ctx,"job-owned");
    const actual=result();
    bindTaskEffectProof(actual,proof);
    const projected={...actual};
    carryTaskEffectProof(actual,projected);
    expect(taskEffectProof(projected)).toMatchObject({runId:"run",callId:"call",backgroundJobId:"job-owned",effectKey:expect.stringMatching(/^sha256:/)});
    expect(JSON.stringify(projected)).not.toContain("job-owned");
  });
  it("retains only matching pending launches and accepts actual settlement, never a different claimed job",()=>{
    const state:AgentState={todoItems:[],uncertainEffects:[],pendingShellJobIds:["job-owned"]};
    const read=beginTaskEffectCapture(ctx,new Set());
    captureShellJobObservation(ctx,"job-unrelated","settled");
    applyTaskEffectObservation(state,read);
    expect(state.pendingShellJobIds).toEqual(["job-owned"]);
    captureShellJobObservation(ctx,"job-owned","missing");
    applyTaskEffectObservation(state,read);
    expect(state.uncertainEffects).toContainEqual(expect.objectContaining({id:"task-background:job-owned",toolName:"run_shell"}));
    captureShellJobObservation(ctx,"job-owned","running");
    applyTaskEffectObservation(state,read);
    expect(state.pendingShellJobIds).toEqual(["job-owned"]);
    expect(state.uncertainEffects).toHaveLength(1); // No actual host owner: running cannot clear it.
    captureShellJobObservation(ctx,"job-owned","settled");
    applyTaskEffectObservation(state,read);
    expect(state.pendingShellJobIds).toEqual(["job-owned"]);
    expect(state.uncertainEffects).toHaveLength(1);
  });
});
