import {expect,it} from "vitest";
import {randomUUID} from "node:crypto";
import {recallFixture} from "../../../../scripts/verify/memory-recall/recall-fixture";
it("coalesces corroborated typed pending duplicates without activating either, preserves different values for review and does not re-add forgotten truth",async()=>{
 const f=recallFixture();try{
  async function propose(value:string){const text="以后请叫我"+value,source=await f.source(text),raw=JSON.stringify({facts:[{subject:"user",attribute:"form-of-address",value,polarity:"positive",status:"asserted",quote:text,reason:"用户直接陈述"}]});
   return f.policy.extractNatural(f.actor,source.ref as import("../../../shared/memory-contracts").BoundSourceRef,{profile:{id:"fixture",revision:1},assertCurrent(){},prepare(){return {ok:true,send:async()=>({ok:true,text:raw})}}});}
  await propose("小周");await propose("小周");await propose("小吴");const list=() =>f.policy.candidates(f.actor,{limit:50});expect((await list()).items).toHaveLength(3);
  await f.command("dreamPage",{limit:16});expect((await list()).items).toHaveLength(2);expect((await f.policy.recall(f.actor))).toHaveLength(0);
  const winner=(await list()).items.find(x=>x.value==="小周")!;const proof=await f.source("我确认保存这条记忆");
  const saved=await f.policy.act(f.actor,await f.policy.event(f.actor,{kind:"confirm",nonce:randomUUID(),candidateId:winner.candidateId,revision:winner.revision,sourceRef:proof.ref}));
  await f.policy.act(f.actor,await f.policy.event(f.actor,{kind:"forget",nonce:randomUUID(),factId:saved.factId!,revision:saved.factRevision!}));f.reopen();
  await f.command("dreamPage",{limit:16});expect(await f.policy.recall(f.actor)).toHaveLength(0);
 }finally{f.close()}
});
it("a real later explicit language confirmation resolves only an older scoped tentative inference",async()=>{
 const f=recallFixture();
 try{
  const capture=async(text:string,at:number)=>{const id={...f.identity,messageId:randomUUID()};
   f.provider.write(id,{text,role:"user",trust:"direct-user-event",occurredAt:at});
   return f.registry.capture(f.access,f.provider.adapter,id);
  };
  const initial=await capture("Maybe I prefer English.",f.now()-3000);
  const uncertain=await f.policy.integrate(f.actor,initial),target=uncertain.items[0]?.candidateId;
  expect(target).toBeTruthy();
  const later=await capture("I prefer Chinese.",f.now()-1000);
  const raw=JSON.stringify({facts:[{subject:"user",attribute:"language",value:"zh",polarity:"positive",status:"asserted",quote:"I prefer Chinese.",reason:"Direct verified synthetic statement"}]});
  await f.policy.extractNatural(f.actor,later,{profile:{id:"fixture",revision:1},assertCurrent(){},prepare(){return {ok:true,send:async()=>({ok:true,text:raw})}}});
  const list=()=>f.policy.candidates(f.actor,{limit:50});
  const infer=(await list()).items.find(x=>x.candidateId===target);
  expect(infer).toMatchObject({typed:{attribute:"language",value:"en"},reviewState:"reference-only"});
  const winner=(await list()).items.find(x=>x.typed?.value==="zh")!;
  const definiteProof=await capture("I explicitly confirm my preference.",f.now());
  await f.policy.act(f.actor,await f.policy.event(f.actor,{kind:"confirm",nonce:randomUUID(),candidateId:winner.candidateId,revision:winner.revision,sourceRef:definiteProof}));
  const fresh=await capture("Maybe I prefer English.",f.now());
  const newer=(await f.policy.integrate(f.actor,fresh)).items[0]?.candidateId;
  await f.command("dreamPage",{limit:16});f.reopen();
  expect((await list()).items.some(x=>x.candidateId===target)).toBe(false);
  expect((await list()).items.some(x=>x.candidateId===newer)).toBe(true);
  expect((await f.policy.recall(f.actor)).map(x=>x.typed?.value)).toEqual(["zh"]);
 }finally{f.close()}
});