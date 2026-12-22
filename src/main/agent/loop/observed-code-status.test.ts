import { describe, expect, it } from "vitest";
import { canPublishCodePlanSuccess, startObservedMutation, settleObservedMutation, currentWriteWatermark, projectObservedCodeStatus, type Input, type Admitted, type CheckScope, type Attempt, type Receipt } from "./observed-code-status";

const scope:CheckScope={account:"A",actor:"user",session:"S",run:"R",rootKey:"root.1",binding:"epoch-1",grant:"grant-1"};
const attempt:Attempt={kind:"test",scope,call:"c",assistant:"m",attempt:3,recipe:"exact",expectedReceipt:"r",writeGeneration:1,state:"settled"};
const receipt:Receipt={...attempt, receipt:"r",storedSequence:8,realSinkReadback:true, paired:true, executed:true, deduplicated:false, checkpointed:true, exitCode:0, timedOut:false, cancelled:false, signalExit:false, spawnFailed:false};
function sample():Admitted{return {admission:"foreground_main_code",scope,current:{...scope},live:true,recovered:false,settled:true,writeGeneration:1,
  work:{tracked:true,pendingMutations:new Set<number>(), attempted:true, applied:true, partial:false, unknown:false, rejected:false},
  attempts:{test:attempt},receipts:{test:receipt}};}
function state(s:Admitted){return projectObservedCodeStatus(s)!;}
describe("ordinary Code host status is not a completion certificate",()=>{
  it("reports current observed edit and only the command actually run; no invented test count or success verdict",()=>{
    expect(state(sample())).toEqual({work:"changed",verification:{test:"exited_zero"}});
  });
  it("preserves pure analysis without inventing a required second command",()=>{
    expect(state({...sample(),work:{tracked:true,pendingMutations:new Set<number>(),attempted:false,applied:false,partial:false,unknown:false,rejected:false},attempts:{},receipts:{}})).toEqual({work:"analysis",verification:{}});
  });
  it("does not call a verification-only round pure analysis",()=>{
    expect(state({...sample(),work:{tracked:true,pendingMutations:new Set<number>(),attempted:false,applied:false,partial:false,unknown:false,rejected:false}}).work).toBe("no_confirmed_change");
  });
  it.each(["chat","work","scheduler","worker","pilot","plugin","channel","strict_auto","desktop_operator"] as const)("makes no status for positively excluded %s", origin=>{
    expect(projectObservedCodeStatus({admission:"excluded",origin})).toBeUndefined();
  });
  it("missing admission proof is unavailable, not a positive exclusion",()=>{
    for(const bad of [{admission:"unknown"},{admission:"excluded"},{admission:"excluded",origin:"foreground_main_code"}])
      expect(projectObservedCodeStatus(bad as Input)).toEqual({work:"unknown",verification:"unavailable"});
  });
  it.each([
    [false,false,false,false,"no_confirmed_change"], [true,false,false,false,"changed"], [true,false,false,true,"partial"],
    [false,true,false,false,"partial"], [true,false,true,false,"partial"], [false,false,true,false,"unknown"],
  ] as const)("summarizes applied=%s partial=%s unresolved=%s rejected=%s", (applied,partial,unknown,rejected,expected)=>{
    const s=sample();s.work={tracked:true,pendingMutations:new Set<number>(),attempted:true,applied,partial,unknown,rejected};expect(state(s).work).toBe(expected);
    if(unknown)expect(state(s).verification).toEqual({test:"stale_or_unconfirmed"});
  });
  it("does not describe an unobserved opaque operation as analysis",()=>{
    const s=sample();s.work={tracked:false,pendingMutations:new Set<number>(),attempted:false,applied:false,partial:false,unknown:false,rejected:false};expect(state(s).work).toBe("unknown");
  });
  it.each(["account","actor","session","run","rootKey","binding","grant"] as const)("never projects another %s as current",key=>{
    const s=sample();s.current={...scope,[key]:"other"};
    expect(state(s)).toEqual({work:"unknown",verification:"unavailable"});
  });
  it.each([{live:false},{settled:false},{recovered:true},{current:null}])("does not resurrect a verified label after ownership or settlement loss (%j)",over=>{
    expect(state({...sample(),...over})).toEqual({work:"unknown",verification:"unavailable"});
  });
  it.each(["kind","recipe","call","assistant","attempt","writeGeneration"] as const)("binds durable receipt to actual attempt: %s",key=>{
    const s=sample();s.receipts={test:{...receipt,[key]:typeof receipt[key]==="number"?9:"wrong"}};
    expect(state(s).verification).toEqual({test:"stale_or_unconfirmed"});
  });
  it.each(["pending","missing","denied"] as const)("ignores prior durable success after new %s attempt",mark=>{
    const s=sample();s.attempts={test:{...attempt,state:mark,attempt:4}};expect(state(s).verification).toEqual({test:"stale_or_unconfirmed"});
  });
  it("rejects stale command after a later observed write",()=>{
    expect(state({...sample(),writeGeneration:2}).verification).toEqual({test:"stale_or_unconfirmed"});
  });
  it("a stale receipt without a matching attempt is never shown as no verification or as green",()=>{
    expect(state({...sample(),attempts:{}}).verification).toEqual({test:"stale_or_unconfirmed"});
  });
  it.each([
    [{exitCode:1},"failed"], [{exitCode:null,signalExit:true},"failed"],[{exitCode:0,timedOut:true},"timed_out"],
    [{exitCode:0,cancelled:true},"cancelled"],[{exitCode:null,spawnFailed:true,executed:false},"failed_to_start"],
    [{realSinkReadback:false},"stale_or_unconfirmed"], [{receipt:"old-first-write"},"stale_or_unconfirmed"], [{storedSequence:0},"stale_or_unconfirmed"], [{deduplicated:true},"stale_or_unconfirmed"],[{paired:false},"stale_or_unconfirmed"],
    [{checkpointed:false},"stale_or_unconfirmed"],[{executed:false},"stale_or_unconfirmed"],
    [{exitCode:null},"stale_or_unconfirmed"],[{exitCode:-1},"stale_or_unconfirmed"],
  ] as const)("respects real process observation %j", (over,expected)=>{
    expect(state({...sample(),receipts:{test:{...receipt,...over}}}).verification).toEqual({test:expected});
  });
  it("rejects a valid old receipt with a new binding UUID at the exact same physical directory",()=>{
    const s=sample();s.scope={...scope,binding:"rebound"};s.current=s.scope;
    expect(state(s).verification).toEqual({test:"stale_or_unconfirmed"});
  });
  it("does not count one call twice across two verification kinds",()=>{
    const s=sample();s.attempts.typecheck={...attempt,kind:"typecheck"};
    s.receipts.typecheck={...receipt,kind:"typecheck"};
    expect(state(s).verification).toEqual({test:"stale_or_unconfirmed",typecheck:"stale_or_unconfirmed"});
  });
  it("releases an EXECUTING plan without declaring unknown or partial work completed",()=>{
    for(const work of ["unknown","partial","no_confirmed_change"] as const)
      expect(canPublishCodePlanSuccess({work,verification:{test:"exited_zero"}})).toBe(false);
    expect(canPublishCodePlanSuccess({work:"changed",verification:{}})).toBe(false);
    expect(canPublishCodePlanSuccess({work:"analysis",verification:{}})).toBe(false);
    // @ts-expect-error: no caller-supplied proof switch, even if a JS caller passes one.
    expect(canPublishCodePlanSuccess({work:"partial",verification:{}}, true)).toBe(false);
    // @ts-expect-error: success cannot be elevated using a stray runtime argument.
    expect(canPublishCodePlanSuccess({work:"changed",verification:{}}, true)).toBe(false);
  });
  it.each([false,true])("pending mutation invalidates an earlier exit 0 even when generation was not advanced (prior change=%s)",applied=>{
    const s=sample();s.work={...s.work,applied,pendingMutations:new Set([1])};
    expect(state(s)).toEqual({work:applied?"partial":"unknown",verification:{test:"stale_or_unconfirmed"}});
  });
  it("a later mutation starts by retiring the previous exit 0, before settlement",()=>{
    const s=sample(), p=startObservedMutation(s);
    expect(p.writeGeneration).toBe(s.writeGeneration+1);
    expect(state({...s,...p})).toEqual({work:"partial",verification:{test:"stale_or_unconfirmed"}});
  });
  it("a host-settled no-op is not an edit, and only a later check may describe its own exit",()=>{
    const s=sample();s.work={...s.work,applied:false,attempted:false};
    const p=startObservedMutation(s),done=settleObservedMutation(p,p.writeGeneration,"no_op");
    expect(state({...s,...done})).toEqual({work:"no_confirmed_change",verification:{test:"stale_or_unconfirmed"}});
    const atStart=currentWriteWatermark(done);expect(atStart).toBe(done.writeGeneration);
    expect(state({...s,...done,attempts:{test:{...attempt,writeGeneration:atStart}},receipts:{test:{...receipt,writeGeneration:atStart}}}))
      .toEqual({work:"no_confirmed_change",verification:{test:"exited_zero"}});
  });
  it("starting a check during mutation cannot be repaired by replacing its start watermark at child exit",()=>{
    const s=sample(),p=startObservedMutation(s),atStart=currentWriteWatermark(p);
    expect(atStart).toBeNull();
    const done=settleObservedMutation(p,p.writeGeneration,"applied");
    expect(state({...s,...done,attempts:{test:{...attempt,writeGeneration:atStart}},receipts:{test:{...receipt,writeGeneration:done.writeGeneration}}}).verification)
      .toEqual({test:"stale_or_unconfirmed"});
  });
  it("one settlement cannot settle a different outstanding mutation; late duplicates fail closed",()=>{
    const s=sample(),first=startObservedMutation(s),second=startObservedMutation(first);
    const once=settleObservedMutation(second,first.writeGeneration,"applied");
    expect(currentWriteWatermark(once)).toBeNull();
    expect(state({...s,...once}).work).toBe("partial");
    const dup=settleObservedMutation(once,first.writeGeneration,"no_op");
    expect(dup.work.pendingMutations.has(second.writeGeneration)).toBe(true);
    expect(currentWriteWatermark(settleObservedMutation(dup,second.writeGeneration,"no_op"))).toBeNull();
  });
  it("a single durable store sequence cannot count for two distinct commands even with different receipt and call IDs",()=>{
    const s=sample();s.attempts.typecheck={...attempt,kind:"typecheck",call:"c2",expectedReceipt:"r2"};
    s.receipts.typecheck={...receipt,kind:"typecheck",call:"c2",receipt:"r2"};
    expect(state(s).verification).toEqual({test:"stale_or_unconfirmed",typecheck:"stale_or_unconfirmed"});
    s.receipts.typecheck.storedSequence=9;
    expect(state(s).verification).toEqual({test:"exited_zero",typecheck:"exited_zero"});
  });
  it("does not parse output as proof and does not serialize any internal identifier",()=>{
    const s=sample();s.receipts={test:{...receipt,output:'tests passed',exitCode:null} as Receipt};
    expect(state(s).verification).toEqual({test:"stale_or_unconfirmed"});
    expect(JSON.stringify(state(sample()))).toBe('{"work":"changed","verification":{"test":"exited_zero"}}');
  });
});
