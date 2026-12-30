import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import type { TranscriptEntry, TranscriptSnapshot } from "../../conversation/transcript/conversation-transcript-types";
import { userRevisionKey } from "../../conversation/transcript/conversation-transcript-types";
import type { MemoryBatchWorkerCommand, MemoryBatchWorkerResult } from "../../memory/core/memory-batch-worker-contract";
import { initializeSchema } from "../../memory/database/schema";
import { initializeBatchWorkerJournal } from "../../memory/core/memory-batch-schema";
import { MemoryBatchRepository } from "../../memory/policy/memory-batch-repository";
import { createMainBatchIntake } from "./main-batch-intake";

const queue = { scopeKey:"scope",actorKey:"actor",sessionId:"session",projectKey:null };
const protectedDbs: DatabaseSync[] = [];
afterEach(()=>{ for (const db of protectedDbs.splice(0)) db.close(); });
function fixture() {
 const db=new DatabaseSync(":memory:");protectedDbs.push(db);
 initializeSchema(db,"fixture");initializeBatchWorkerJournal(db);
 const repo=new MemoryBatchRepository(db,Buffer.alloc(32,6)), calls:string[]=[];
 let entries:TranscriptEntry[]=[];let incarnation="inc-1", leased=false, fail=false;
 const ineligible = new Set<string>();
 const intake=createMainBatchIntake({
  store:{async withDurableBatchReadLease(id,operation){
   expect(id).toBe(queue.sessionId);
   expect(leased).toBe(false);leased=true;
   try{
    const snapshot: TranscriptSnapshot={schemaVersion:1,throughSeq:entries.length,entries,
      seenEntryIds:entries.map(e=>e.id),seenUserRevisions:entries.flatMap(e=>e.kind==="user"?[userRevisionKey(e.turnId!,e.revision!)]:[])};
    return await operation(snapshot,incarnation);
   }finally{leased=false}
  }},
  port:{async memoryBatchCommand<C extends MemoryBatchWorkerCommand>(c:C):Promise<MemoryBatchWorkerResult<C>>{
   calls.push(c.operation);
   if(fail) throw Error("ERR_TEST_WORKER");
   if(c.operation!=="getConsent") expect(leased).toBe(true);
   let value;
   switch(c.operation){
    case "getConsent": value=repo.getConsent(c.owner);break;
    case "begin": repo.begin(c.queue,{epoch:c.epoch,incarnation:c.incarnation,afterSeq:c.afterSeq});value=null;break;
    case "reconcile":value=repo.reconcile(c.queue,c.epoch,c.snapshot);break;
    case "recoverable":value=repo.recoverable(c.queue);break;
    default:throw Error("unexpected command");
   }
   return value as MemoryBatchWorkerResult<C>;
  }},
  isEligible:()=>true,
  eligibleTurnIds:()=>new Set(entries.flatMap(e=>e.kind==="user" && !ineligible.has(e.turnId!) ? [e.turnId!] : [])),
 });
 let n=0;
 function user(text="synthetic user text"){
  const id="turn-"+ ++n,runId="run-"+n;
  entries.push({kind:"user",id:"entry-"+id,seq:entries.length+1,at:n,turnId:id,revision:1,payload:{text}});
  return{id,runId};
 }
 function successful(t:ReturnType<typeof user>){
  const assistantEntryId=t.runId+":assistant:s-response",assistantTurnId="answer-"+t.id;
  entries.push({kind:"assistant",id:assistantEntryId,runId:t.runId,turnId:assistantTurnId,seq:entries.length+1,at:n,
    roundId:"s-response",sSettlement:{version:1,userTurnId:t.id,userRevision:1},payload:{role:"assistant",content:"ok"}});
  entries.push({kind:"assistant_settlement",id:"settled-"+t.id,runId:t.runId,turnId:assistantTurnId,seq:entries.length+1,at:n,
    payload:{binding:{runId:t.runId,assistantTurnId,assistantEntryId,userTurnId:t.id,userRevision:1},result:"success",safeReason:"completed"}});
 }
 return {intake,repo,calls,user,successful,ineligible,fail(){fail=true},replace(){entries=[];incarnation="inc-2"}};
}

it("does not seed an opted-out session or fall back to single learning when the journal is unavailable",async()=>{
 const f=fixture();expect((await f.intake.prepare(queue)).kind).toBe("single");expect(f.calls).toEqual(["getConsent"]);
 f.fail();
 await expect(f.intake.prepare(queue)).rejects.toThrow("ERR_TEST_WORKER");
});

it("starts at the authorized snapshot and creates one batch on the fourth new successful round",async()=>{
 const f=fixture();f.successful(f.user());f.repo.setConsent(queue,0,true);
 for(let i=0;i<4;i++){
  const t=f.user(), route=await f.intake.prepare(queue);
  expect(route.kind).toBe("batch");if(route.kind!=="batch")throw Error("batch required");
  f.successful(t);
  await route.settle({runId:t.runId,userTurnId:t.id,userRevision:1});
  const done=f.repo.recoverable(queue);
  expect(done).toHaveLength(i===3?1:0);
  await route.settle({runId:t.runId,userTurnId:t.id,userRevision:1});
  expect(f.repo.recoverable(queue)).toEqual(done);
 }
});

it("does not enqueue when a prior epoch or transcript instance lost authority",async()=>{
 const f=fixture();f.repo.setConsent(queue,0,true);
 const t=f.user(), route=await f.intake.prepare(queue);
 if(route.kind!=="batch")throw Error("batch required");
 f.repo.setConsent(queue,1,false);f.repo.setConsent(queue,2,true);f.successful(t);
 await route.settle({runId:t.runId,userTurnId:t.id,userRevision:1});
 expect(f.repo.recoverable(queue)).toEqual([]);
 const t2=f.user(),next=await f.intake.prepare(queue);
 if(next.kind!=="batch")throw Error("batch required");
 f.replace();
 await next.settle({runId:t2.runId,userTurnId:t2.id,userRevision:1});
 expect(f.repo.recoverable(queue)).toEqual([]);
});

it("rejects false success and skips ineligible user sources",async()=>{
 const f=fixture();f.repo.setConsent(queue,0,true);
 const t=f.user(), route=await f.intake.prepare(queue);
 if(route.kind!=="batch")throw Error("batch required");
 const before=f.calls.filter(c=>c==="reconcile").length;
 await route.settle({runId:t.runId,userTurnId:t.id,userRevision:1});
 expect(f.calls.filter(c=>c==="reconcile")).toHaveLength(before);
 for(let i=0;i<4;i++){
  const t=f.user(),next=await f.intake.prepare(queue);
  if(next.kind!=="batch")throw Error("batch required");
  f.successful(t);if(i===0)f.ineligible.add(t.id);
  await next.settle({runId:t.runId,userTurnId:t.id,userRevision:1});
 }
 expect(f.repo.recoverable(queue)).toEqual([]);
});

it("reconciliation cannot count canonical management text through an otherwise eligible display ID",async()=>{
 const f=fixture();f.repo.setConsent(queue,0,true);
 const texts=["Remember that I like tea","Correct my preferred language to English","Remember my medical diagnosis is a synthetic fixture",
   "Good morning","Thanks for the help","How does this work?","See you later"];
 for(const [i,text] of texts.entries()){
  const t=f.user(text),route=await f.intake.prepare(queue);
  if(route.kind!=="batch")throw Error("batch required");
  f.successful(t);
  // Real management does not send a settle event; the next prepare would replay
  // it if full-snapshot reconciliation trusted eligible ids alone.
  if(i>=3)await route.settle({runId:t.runId,userTurnId:t.id,userRevision:1});
  expect(f.repo.recoverable(queue)).toHaveLength(i===6?1:0);
 }
 await f.intake.withCurrentQueue(queue,1,async batches=>{
  expect(batches).toHaveLength(1);
  expect(batches[0].turns.map(t=>t.userTurnId)).toEqual(["turn-4","turn-5","turn-6","turn-7"]);
 });
});