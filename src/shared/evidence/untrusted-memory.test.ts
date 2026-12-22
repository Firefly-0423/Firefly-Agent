import { describe, expect, it } from "vitest";
import { createEvidenceProjector, type EvidenceAudienceV1, type EvidenceRefV1, type EvidenceReadOwnerV1 } from "./untrusted-memory";

const account = {accountKey:"acct",actorKey:"actor"};
const project = {...account,kind:"project" as const,projectKey:"project",sessionKey:null};
const base:EvidenceRefV1 = {v:1,source:"project-lesson",sourceId:"private-record-id",revision:"r1",sourceGeneration:3,grantEpoch:7,scope:project};
const audience:EvidenceAudienceV1={...account,projectKey:"project",sessionKey:"conversation"};

function fixture(){
  let generation=3,grant=7, revision="r1", value="read A&B < C > D", enabled=true;
  let here:EvidenceAudienceV1|null={...audience};
  let afterRead:(()=>void)|undefined;
  let reads=0;
  const owner:EvidenceReadOwnerV1={
    audience:()=>here,
    readCurrent:async(ref)=>{reads++; afterRead?.();return {ref:structuredClone(ref),text:value};},
    isCurrent:r=>enabled&&r.grantEpoch===grant&&r.sourceGeneration===generation&&r.revision===revision,
  };
  return {api:createEvidenceProjector(owner), owner, set:{grant:(g:number)=>{grant=g},generation:(g:number)=>{generation=g},
    revision:(s:string)=>{revision=s},here:(h:EvidenceAudienceV1|null)=>{here=h},text:(s:string)=>{value=s},
    enabled:(v:boolean)=>{enabled=v},afterRead:(f:()=>void)=>{afterRead=f}}, reads:()=>reads};
}
describe("host-owned non-instruction evidence",()=>{
  it("emits only escaped display data from the live reader; its serialized handle carries no capability or identity",async()=>{
    const f=fixture(), p=await f.api.projectUntrustedMemory(base);
    expect(p.atSend()).toEqual({role:"user",content:'<untrusted_memory source="project-lesson">read A&amp;B &lt; C &gt; D</untrusted_memory>'});
    expect(JSON.stringify(p)).toBe("{}");
    expect((await f.api.projectUntrustedMemory({...base,text:"caller text"} as EvidenceRefV1)).atSend()).toBeNull();
  });
  it("requires mutually exclusive valid account, session and project scopes",async()=>{
    for(const [kind,sessionKey,projectKey] of [["account",null,null],["session","conversation",null],["project",null,"project"]] as const){
      const f=fixture();const r={...base,source:"fact" as const,scope:{...account,kind,sessionKey,projectKey}} as EvidenceRefV1;
      expect((await f.api.projectUntrustedMemory(r)).atSend()?.role).toBe("user");
      for(const bad of [{...r,scope:{...r.scope,sessionKey:"conversation",projectKey:"project"}},{...r,scope:{...r.scope,actorKey:""}},{...r,grantEpoch:-1},{...r,sourceGeneration:1.2},{...r,v:2}]){
        expect((await f.api.projectUntrustedMemory(bad as EvidenceRefV1)).atSend()).toBeNull();
      }
    }
    const f=fixture();expect((await f.api.projectUntrustedMemory({...base,scope:{...account,kind:"account",sessionKey:null,projectKey:null}})).atSend()).toBeNull();
  });
  it("checks the active audience before reading and again on sending for the entire originating session",async()=>{
    for(const change of [{actorKey:"other"},{accountKey:"other"},{projectKey:"other"}]){
      const f=fixture();f.set.here({...audience,...change});
      expect((await f.api.projectUntrustedMemory(base)).atSend()).toBeNull();expect(f.reads()).toBe(0);
    }
    const f=fixture(), p=await f.api.projectUntrustedMemory(base);
    f.set.here({...audience,sessionKey:"other"});expect(p.atSend()).toBeNull();f.set.here(audience);expect(p.atSend()).toBeNull();
  });
  it("retires on revoke, unobserved off/on, source revision or generation change, and post-read cancellation",async()=>{
    for(const mutate of [(f:ReturnType<typeof fixture>)=>f.set.grant(9),(f:ReturnType<typeof fixture>)=>f.set.revision("r2"),
      (f:ReturnType<typeof fixture>)=>f.set.generation(4),(f:ReturnType<typeof fixture>)=>f.set.enabled(false)]){
      const f=fixture(),p=await f.api.projectUntrustedMemory(base);expect(p.atSend()).not.toBeNull();mutate(f);expect(p.atSend()).toBeNull();
    }
    const f=fixture(), c=new AbortController();f.set.afterRead(()=>c.abort());expect((await f.api.projectUntrustedMemory(base,c.signal)).atSend()).toBeNull();
    const g=fixture(),d=new AbortController(), delayed=await g.api.projectUntrustedMemory(base,d.signal);d.abort();expect(delayed.atSend()).toBeNull();
  });
  it("rejects results for another record and XML-invalid text; owner failures do not reveal anything",async()=>{
    const f=fixture();
    for(const change of [{source:"workspace"},{sourceId:"elsewhere"},{revision:"old"},{grantEpoch:8},{scope:{...project,projectKey:"other"}}]){
      const api=createEvidenceProjector({...f.owner,readCurrent:()=>({ref:{...base,...change} as EvidenceRefV1,text:"private"})});
      expect((await api.projectUntrustedMemory(base)).atSend()).toBeNull();
    }
    f.set.text("bad\u0001");expect((await f.api.projectUntrustedMemory(base)).atSend()).toBeNull();
    const api=createEvidenceProjector({...f.owner,readCurrent:()=>{throw new Error("offline");}});
    expect((await api.projectUntrustedMemory(base)).atSend()).toBeNull();
  });
});
