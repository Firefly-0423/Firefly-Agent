import { describe, expect, it } from "vitest";
import { createVerificationResolver, type VerificationBindingV1, type CommittedVerificationV1, type VerificationReceiptOwnerV1 } from "./verification-receipt";
const expected:VerificationBindingV1={accountKey:"account",actorKey:"local actor",projectKey:"project",workspaceRootKey:"physical-root",sessionKey:"s",runId:"run",callId:"call",verificationType:"test",repairFingerprint:"sha256:revision"};
const ref={v:1 as const,receiptId:"one"};
const receipt:CommittedVerificationV1={v:1,receiptId:"one",binding:expected,toolId:"run_verification",runnerStepId:"step1",committed:true,paired:true,
    startRootKey:"physical-root",endRootKey:"physical-root",startFingerprint:"sha256:revision",endFingerprint:"sha256:revision",passed:true,exitCode:0,timedOut:false,skipped:false,cancelled:false};
const owner=(row:CommittedVerificationV1|null):VerificationReceiptOwnerV1=>({readCommitted:()=>row,isCurrent:()=>true});
const resolve=(row:CommittedVerificationV1|null)=>createVerificationResolver(owner(row)).resolveVerifiedRepair(ref, expected);

describe("durable verification correlation with a fixed read-only host owner",()=>{
  it("resolves only a committed and paired successful built-in step; exposes no raw output or write grant",async()=>{
    expect(await resolve(receipt)).toEqual({v:1,receiptId:"one",binding:expected,runnerStepId:"step1"});
    expect(await resolve(null)).toBeNull();
    const api=createVerificationResolver(owner(null));
    expect(await api.resolveVerifiedRepair({...ref,passed:true} as typeof ref,expected)).toBeNull();
    expect(await api.resolveVerifiedRepair(ref,expected)).toBeNull();
  });
  it("does not accept cancelled/timed-out/skipped/unpaired or partial outcomes, or another tool's text",async()=>{
    for(const delta of [{receiptId:"other"},{toolId:"other"},{runnerStepId:""},{committed:false},{paired:false},{timedOut:true},{cancelled:true},
      {skipped:true},{passed:false},{exitCode:null},{exitCode:1},{v:2},{exitCode:"0"},{timedOut:undefined}]){
      expect(await resolve({...receipt,...delta} as CommittedVerificationV1)).toBeNull();
    }
  });
  it("binds both physical roots and both repair observations, plus every field of the expected host binding",async()=>{
    for(const k of ["startRootKey","endRootKey","startFingerprint","endFingerprint"] as const)
      expect(await resolve({...receipt,[k]:"another"})).toBeNull();
    for(const k of Object.keys(expected) as (keyof VerificationBindingV1)[]){
      const altered={...expected,[k]:k==="verificationType"?"lint":"other"};
      expect(await createVerificationResolver(owner(receipt)).resolveVerifiedRepair(ref,altered)).toBeNull();
    }
  });
  it("rechecks after asynchronous lookup, rejects cancellation and never consults the wire for a missing receipt",async()=>{
    let current=true;
    const guarded=createVerificationResolver({isCurrent:()=>current,readCommitted:async()=>{current=false;return receipt;}});
    expect(await guarded.resolveVerifiedRepair(ref,expected)).toBeNull();
    const controller=new AbortController();
    const api=createVerificationResolver({isCurrent:()=>true,readCommitted:async()=>{controller.abort();return receipt;}});
    expect(await api.resolveVerifiedRepair(ref,expected,controller.signal)).toBeNull();
    expect(await createVerificationResolver({isCurrent:()=>true,readCommitted:()=>{throw Error("offline");}}).resolveVerifiedRepair(ref,expected)).toBeNull();
  });
});
