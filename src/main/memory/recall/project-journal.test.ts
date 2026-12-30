import {expect,it} from "vitest";
import {recallFixture} from "../../../../scripts/verify/memory-recall/recall-fixture";
import type {JournalEntry,ProjectJournal} from "./project-journal";
import {projectKeyForWorkspaceRoot} from "../policy/project-scope";
it("CAS journal starts default-off, stays actor/project isolated, rejects stale revision and survives restart",async()=>{
 const f=recallFixture(),project=projectKeyForWorkspaceRoot("D:\\fixture");try{
 const read=(actorKey="actor-a")=>f.command("projectRead",{project,actorKey});const a=await read();expect(a).toMatchObject({revision:0,write:false,readProfile:null});
 const next={...a,revision:1,write:true,epoch:1,rootKey:"root-demo"};await f.command("projectCas",{project,previous:0,journal:next},"project1");f.reopen();
 expect(await read()).toEqual(next);expect((await read("actor-b")).write).toBe(false);
 await expect(f.command("projectCas",{project,previous:0,journal:next},"project2")).rejects.toThrow("MEMORY_PROJECT_STALE");
 await expect(f.command("projectCas",{project,previous:1,journal:{...next,revision:2,raw:"stdout"}},"project3")).rejects.toThrow();expect(await read()).toEqual(next);
 }finally{f.close()}
});
it("a durable receipt's known or unknown verification date cannot be changed by later SQLite CAS",async()=>{
 const f=recallFixture(),project=projectKeyForWorkspaceRoot("D:\\fixture");try{
  const read=()=>f.command("projectRead",{project}) as Promise<ProjectJournal>;
  const start=await read();
  const item=(id:string,verifiedAt?:number):JournalEntry=>({
   file:id+".ts",failureCallId:id+"-fail",repairCallId:id+"-repair",lessonKind:"typed-literal",
   ...(verifiedAt===undefined?{}:{verifiedAt}),
   row:{v:1,receiptId:id,binding:{accountKey:"scope-a",actorKey:"actor-a",projectKey:project,workspaceRootKey:"root-demo",
    sessionKey:"s",runId:"run-"+id,callId:"pass",verificationType:"typecheck",repairFingerprint:"synthetic-fingerprint"},
    toolId:"run_verification",runnerStepId:"step-"+id,committed:true,paired:true,startRootKey:"root-demo",endRootKey:"root-demo",
    startFingerprint:"synthetic-fingerprint",endFingerprint:"synthetic-fingerprint",passed:true,exitCode:0,timedOut:false,skipped:false,cancelled:false},
  });
  const original={...start,revision:1,epoch:1,rootKey:"root-demo",entries:[item("legacy"),item("dated",1000)]};
  await f.command("projectCas",{project,previous:0,journal:original},"date-1");f.reopen();
  expect(await read()).toEqual(original);
  for(const [index,entries] of [[0,[item("legacy",2000),item("dated",1000)]],[1,[item("legacy"),item("dated",2000)]],[2,[item("legacy"),item("dated")]]] as const){
   await expect(f.command("projectCas",{project,previous:1,journal:{...original,revision:2,entries}},"date-update-"+index)).rejects.toThrow("MEMORY_PROJECT_STALE");
  }
  expect(await read()).toEqual(original);
 }finally{f.close()}
});

it("factual receipt pointers are non-guidance and cannot be edited or appended without an existing project grant",async()=>{
 const f=recallFixture(),project=projectKeyForWorkspaceRoot("D:\\fixture");try{
  const read=()=>f.command("projectRead",{project}) as Promise<ProjectJournal>;
  const save=(a:ProjectJournal,changes:Partial<ProjectJournal>)=>f.command("projectCas",{project,previous:a.revision,journal:{...a,...changes,revision:a.revision+1}},crypto.randomUUID());
  const start=await read(),fact={sessionId:"fixture",runId:"run",callId:"tool",stepId:"run_verification_test",verificationType:"test" as const,verifiedAt:100};
  await expect(save(start,{epoch:1,rootKey:"root",firstPassFacts:[fact]})).rejects.toThrow();
  const open=await save(start,{epoch:1,rootKey:"root",write:true}) as ProjectJournal;
  await expect(save(open,{firstPassFacts:[{...fact,stepId:"arbitrary output"}]})).rejects.toThrow();
  await expect(save(open,{firstPassFacts:[{...fact,stdout:"synthetic"} as typeof fact]})).rejects.toThrow();
  const accepted=await save(open,{firstPassFacts:[fact]}) as ProjectJournal;
  await expect(save(accepted,{firstPassFacts:[{...fact,verifiedAt:200}]})).rejects.toThrow();
  await expect(save(accepted,{firstPassFacts:[fact,fact]})).rejects.toThrow();
  await expect(save(accepted,{rootKey:"other",epoch:2,firstPassFacts:[fact]})).rejects.toThrow();
  const revoked=await save(accepted,{epoch:2,write:false}) as ProjectJournal;
  await expect(save(revoked,{firstPassFacts:[fact,{...fact,runId:"another"}]})).rejects.toThrow();
  expect((await read()).firstPassFacts).toEqual([fact]);
 }finally{f.close()}
});
