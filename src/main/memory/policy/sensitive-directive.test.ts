import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {afterEach,expect,it,vi} from "vitest";
// As with the existing SQLite policy suites, slow Windows I/O must not turn
// a real source-lifecycle assertion into an unrelated default timeout.
vi.setConfig({testTimeout:30_000,hookTimeout:30_000});
import {createSmhFixture} from "../context/smh-fixture.test-support";
import {RecordCodec} from "../core/record-codec";
import {createMainFactSelector} from "../recall/main-fact-selector";
import {sensitiveConfirmationStatement,SENSITIVE_SETTINGS_SESSION} from "./sensitive-directive";
const owned:ReturnType<typeof createSmhFixture>[]=[];
afterEach(()=>{for(const f of owned.splice(0)){f.close();fs.rmSync(f.root,{recursive:true,force:true});}});
function fixture(){
 const f=createSmhFixture(fs.mkdtempSync(path.join(os.tmpdir(),"sensitive-directive-")),{sessionIds:["session-a",SENSITIVE_SETTINGS_SESSION]});owned.push(f);
 const settings=f.actorAuthority.bindActor(f.access,f.adapter,{...f.identity,sessionId:SENSITIVE_SETTINGS_SESSION});
 const say=async(text:string)=>f.policy.applyExplicitCommand(f.actor,(await f.source(text)).ref);
 const review=async()=>{const [card]=(await f.policy.candidates(settings,{limit:10})).items;return card};
 const approve=async(card:Awaited<ReturnType<typeof review>>,text?:string)=>{
  const s=await f.source(text??sensitiveConfirmationStatement(card.candidateId,card.revision,card.contentHash!),{sessionId:SENSITIVE_SETTINGS_SESSION});
  return f.policy.act(settings,await f.policy.event(settings,{kind:"confirm",nonce:randomUUID(),candidateId:card.candidateId,revision:card.revision,contentHash:card.contentHash,sourceRef:s.ref}));
 };
 const records=()=>{const db=new DatabaseSync(f.databasePath,{readOnly:true});try{return db.prepare("SELECT id,payload FROM policy_records WHERE scope_key=?").all("scope-a").map(row=>new RecordCodec(f.key).open<unknown>("policy-record","scope-a",String(row.id),row.payload));}finally{db.close()}};
 return {...f,settings,say,review,approve,records};
}
it("stages only reference metadata and requires an independent exact Settings confirmation; never auto-recalls the saved item",async()=>{
 const f=fixture(),s=await f.source("请记住：我不能吃花生");
 expect(await f.policy.applyExplicitCommand(f.actor,s.ref)).toMatchObject({status:"needs-confirmation",reason:"sensitive-explicit-confirmation"});
 expect(f.repo.current("scope-a")).toEqual([]);
 expect(f.repo.readRows("evidence","scope-a")).toEqual([]);
 expect(JSON.stringify(f.records())).not.toContain("花生");
 expect((await f.policy.candidates(f.actor,{limit:10})).items).toEqual([]);
 const c=await f.review();expect(c).toMatchObject({reviewState:"ready",assertion:"饮食禁忌：花生",sourceRef:s.ref,reason:"sensitive-explicit-confirmation"});
 await expect(f.approve(c,"嗯嗯")).rejects.toThrow();
 const ordinary=await f.source(sensitiveConfirmationStatement(c.candidateId,c.revision,c.contentHash!));
 await expect(f.policy.event(f.actor,{kind:"confirm",nonce:randomUUID(),candidateId:c.candidateId,revision:c.revision,contentHash:c.contentHash,sourceRef:ordinary.ref})).rejects.toThrow();
 expect(await f.approve(c)).toMatchObject({status:"active"});
 expect(await f.policy.recall(f.actor)).toEqual([]);
 expect(await f.policy.manage(f.actor)).toEqual([]);
 expect(await f.policy.manage(f.settings)).toMatchObject([{assertion:"饮食禁忌：花生",sensitiveCategory:"dietary-restriction",sourceRef:s.ref}]);
 const selector=createMainFactSelector(f);
 expect(await selector.selectFactRefs(f.actor,(await f.source("我的饮食喜好？")).ref,{maxFacts:10})).toEqual([]);
 expect(await f.say("忘记我不能吃花生")).toMatchObject({status:"forgotten"});
 expect(await f.policy.manage(f.settings)).toEqual([]);
 expect(await f.policy.applyExplicitCommand(f.actor,s.ref)).toMatchObject({status:"not-stored"});
 await expect(f.approve(c)).rejects.toThrow();
});
it("stale, rejected and nonself or unsupported sensitive requests cannot activate",async()=>{
 const f=fixture();
 for(const text of ["请记住我有糖尿病","请记住我妈妈不能吃花生","请记住我的密码是CREDENTIAL_TEST","请记住我的电话12345678"]){
  await f.say(text);expect(await f.policy.manage(f.settings)).toEqual([]);
 }
 expect((await f.policy.candidates(f.settings,{limit:10})).items).toEqual([]);
 const s=await f.source("请记住我的沟通需求是字幕");
 await f.policy.applyExplicitCommand(f.actor,s.ref);
 const c=await f.review();expect(c.assertion).toBe("必要沟通需求：字幕");
 await f.policy.act(f.settings,await f.policy.event(f.settings,{kind:"reject",nonce:randomUUID(),candidateId:c.candidateId,revision:c.revision}));
 await expect(f.approve(c)).rejects.toThrow();
 expect(await f.policy.applyExplicitCommand(f.actor,s.ref)).toMatchObject({status:"not-stored"});
 const s2=await f.source("请记住我的沟通需求是文字说明");await f.policy.applyExplicitCommand(f.actor,s2.ref);
 const next=await f.review();await f.registry.prepareChange(f.access,f.adapter,s2.ref);
 expect((await f.policy.candidates(f.settings,{limit:10})).items).toEqual([]);
 await expect(f.approve(next)).rejects.toThrow();
 expect(f.repo.current("scope-a")).toEqual([]);
});
it("a sensitive correction has its own pending review and leaves the old fact unchanged until the exact replacement is approved",async()=>{
 const f=fixture();await f.say("请记住我的饮食禁忌是花生");await f.approve(await f.review());
 expect(await f.say("纠正我的饮食禁忌：花生改为鸡蛋")).toMatchObject({status:"needs-confirmation",reason:"sensitive-explicit-confirmation"});
 const [before]=await f.policy.manage(f.settings),c=await f.review();
 expect(before.assertion).toBe("饮食禁忌：花生");expect(c.assertion).toContain("鸡蛋");
 expect(JSON.stringify(f.records().filter((r:any)=>r.state==="candidate"))).not.toContain("鸡蛋");
 await f.approve(c);
 expect(await f.policy.manage(f.settings)).toMatchObject([{factId:before.factId,revision:before.revision+1,assertion:"饮食禁忌：鸡蛋"}]);
 expect(await f.policy.recall(f.actor)).toEqual([]);
});
it("does not admit a forged model confirmation or a revoked Settings grant, and requires re-confirmation after forgetting",async()=>{
 const f=fixture(),s=await f.source("Remember that I cannot eat milk");
 await f.policy.applyExplicitCommand(f.actor,s.ref);
 const c=await f.review();expect(c.assertion).toBe("饮食禁忌：牛奶");
 const text=sensitiveConfirmationStatement(c.candidateId,c.revision,c.contentHash!);
 const fake=await f.source(text,{sessionId:SENSITIVE_SETTINGS_SESSION,trust:"model",role:"assistant"});
 await expect(f.policy.event(f.settings,{kind:"confirm",nonce:randomUUID(),candidateId:c.candidateId,revision:c.revision,contentHash:c.contentHash,sourceRef:fake.ref})).rejects.toThrow();
 const s2=await f.source(text,{sessionId:SENSITIVE_SETTINGS_SESSION});
 const event=await f.policy.event(f.settings,{kind:"confirm",nonce:randomUUID(),candidateId:c.candidateId,revision:c.revision,contentHash:c.contentHash,sourceRef:s2.ref});
 await expect(f.policy.act(f.settings,event,()=>{throw Error("MEMORY_SETTINGS_FORBIDDEN")})).rejects.toThrow("MEMORY_SETTINGS_FORBIDDEN");
 expect(f.repo.current("scope-a")).toEqual([]);
 await f.approve(c);const [one]=await f.policy.manage(f.settings);
 await expect(f.policy.validateCorrection(f.settings,one.factId,one.revision,"I prefer tea")).rejects.toThrow();
 expect(await f.say("忘记我的饮食禁忌是牛奶")).toMatchObject({status:"forgotten"});
 expect(await f.say("记住我不能吃牛奶")).toMatchObject({status:"needs-confirmation",reason:"explicitly-remember-again"});
 expect((await f.policy.candidates(f.settings,{limit:10})).items).toEqual([]);
 expect(await f.say("重新记住我不能吃牛奶")).toMatchObject({status:"needs-confirmation",reason:"sensitive-explicit-confirmation"});
 expect(f.repo.current("scope-a")).toEqual([]);
 await f.approve(await f.review());const [two]=await f.policy.manage(f.settings);expect(two.factId).not.toBe(one.factId);
 expect(await f.policy.recall(f.actor)).toEqual([]);
});
it("an earlier replacement card cannot revive the old fact after it is forgotten",async()=>{
 const f=fixture();await f.say("记住我不能吃花生");await f.approve(await f.review());
 await f.say("纠正我的饮食禁忌：花生改为鸡蛋");const pending=await f.review();
 expect(await f.say("忘记我不能吃花生")).toMatchObject({status:"forgotten"});
 await expect(f.approve(pending)).rejects.toThrow();
 expect(await f.policy.manage(f.settings)).toEqual([]);
 expect((await f.policy.candidates(f.settings,{limit:10})).items).toEqual([]);
});

it.each(["edit","delete"] as const)("replaces a stale pending source after ordinary %s and accepts only the new review card",async(change)=>{
 const f=fixture(),s=await f.source("请记住：我不能吃花生");
 await f.policy.applyExplicitCommand(f.actor,s.ref);const old=await f.review();
 await f.registry.prepareChange(f.access,f.adapter,s.ref);
 let fresh:Awaited<ReturnType<typeof f.source>>["ref"];
 if(change==="edit"){
  f.write(s.id,{text:"请记住我不能吃花生。",role:"user",trust:"direct-user-event"});
  fresh=await f.registry.reconcile(f.access,f.adapter,s.id);
 }else{
  const {createMainSourceProvider}=await import("../core/main-source-provider");
  const deleted=createMainSourceProvider({providerId:"synthetic",authorize:()=>true,withLease:async(_id,run)=>run(async()=>({...s.id,generation:s.ref.binding.generation,contentRevision:s.ref.binding.contentRevision+1,state:"deleted",text:"",role:"user",trust:"direct-user-event"}))});
  await expect(f.registry.reconcile(f.access,deleted,s.id)).rejects.toThrow("MEMORY_SOURCE_DELETED");
  fresh=(await f.source("请记住我不能吃花生")).ref;
 }
 expect((await f.policy.candidates(f.settings,{limit:10})).items).toEqual([]);
 expect(await f.policy.applyExplicitCommand(f.actor,fresh)).toMatchObject({status:"needs-confirmation",reason:"sensitive-explicit-confirmation"});
 const next=await f.review();expect(next).toMatchObject({assertion:"饮食禁忌：花生",sourceRef:fresh});expect(next.candidateId).not.toBe(old.candidateId);
 expect(f.records().find((r:any)=>r.id===old.candidateId)).toMatchObject({state:"invalidated",revision:2});
 expect(JSON.stringify(f.records())).not.toContain("花生");
 await expect(f.approve(old)).rejects.toThrow();
 await f.approve(next);expect(await f.policy.manage(f.settings)).toMatchObject([{assertion:"饮食禁忌：花生",sourceRef:fresh}]);
});
it.each(["edit","delete"] as const)("rechecks the old active source after ordinary %s, never confirms a hidden old target or claims it is current",async(change)=>{
 const f=fixture(),s=await f.source("请记住我不能吃花生");
 await f.policy.applyExplicitCommand(f.actor,s.ref);await f.approve(await f.review());
 await f.say("纠正我的饮食禁忌：花生改为鸡蛋");const card=await f.review();
 const confirm=await f.source(sensitiveConfirmationStatement(card.candidateId,card.revision,card.contentHash!),{sessionId:SENSITIVE_SETTINGS_SESSION});
 const event=await f.policy.event(f.settings,{kind:"confirm",nonce:randomUUID(),candidateId:card.candidateId,revision:card.revision,contentHash:card.contentHash,sourceRef:confirm.ref});
 await f.registry.prepareChange(f.access,f.adapter,s.ref);
 if(change==="edit"){
  f.write(s.id,{text:"请解释一个普通问题",role:"user",trust:"direct-user-event"});await f.registry.reconcile(f.access,f.adapter,s.id);
 }else{
  const {createMainSourceProvider}=await import("../core/main-source-provider");
  const deleted=createMainSourceProvider({providerId:"synthetic",authorize:()=>true,withLease:async(_id,run)=>run(async()=>({...s.id,generation:s.ref.binding.generation,contentRevision:s.ref.binding.contentRevision+1,state:"deleted",text:"",role:"user",trust:"direct-user-event"}))});
  await expect(f.registry.reconcile(f.access,deleted,s.id)).rejects.toThrow("MEMORY_SOURCE_DELETED");
 }
 expect(await f.policy.manage(f.settings)).toEqual([]);
 expect((await f.policy.candidates(f.settings,{limit:10})).items).toEqual([]);
 await expect(f.policy.act(f.settings,event)).rejects.toThrow("MEMORY_CONFIRMATION_STALE");
 expect(await f.say("纠正我的饮食禁忌：花生改为鸡蛋")).toMatchObject({status:"needs-clarification",reason:"sensitive-source-stale"});
 expect(await f.say("请记住我不能吃花生")).toMatchObject({status:"needs-clarification",reason:"sensitive-source-stale"});
 expect(await f.say("忘记我不能吃花生")).toMatchObject({status:"forgotten"});
 expect(await f.say("重新记住我不能吃鸡蛋")).toMatchObject({status:"needs-confirmation",reason:"sensitive-explicit-confirmation"});
 expect(f.repo.current("scope-a")).toEqual([]);
 await f.approve(await f.review());expect(await f.policy.manage(f.settings)).toMatchObject([{assertion:"饮食禁忌：鸡蛋",revision:1}]);
});

it.each(["preview","confirm"] as const)("re-reads the actual old source provider before replacement %s if its version changed",async(step)=>{
 const f=fixture(),s=await f.source("请记住我不能吃花生");await f.policy.applyExplicitCommand(f.actor,s.ref);await f.approve(await f.review());
 await f.say("纠正我的饮食禁忌：花生改为鸡蛋");const old=await f.review();
 // An ordinary source edit made outside the in-process observer must still be
 // noticed on the independent Settings read, before it can affect memory.
 f.write(s.id,{text:"请解释一个普通问题",role:"user",trust:"direct-user-event"});
 if(step==="preview")expect((await f.policy.candidates(f.settings,{limit:10})).items).toEqual([]);
 else await expect(f.approve(old)).rejects.toThrow();
 expect(f.repo.current("scope-a")[0].revision).toBe(1);
 expect(await f.policy.manage(f.settings)).toEqual([]);
});
