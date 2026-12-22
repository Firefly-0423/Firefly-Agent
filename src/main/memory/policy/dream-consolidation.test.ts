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