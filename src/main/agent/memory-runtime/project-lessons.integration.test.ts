import {countLocalTokens} from "../../model/prompt/local-token-count";
import fs from "node:fs";import os from "node:os";import path from "node:path";
import {expect,it,vi} from "vitest";
const projectionPause=vi.hoisted(()=>({afterRead:undefined as (()=>Promise<void>)|undefined}));
vi.mock("../../../shared/evidence/untrusted-memory",async original=>{
 const shared=await original<typeof import("../../../shared/evidence/untrusted-memory")>();
 return {...shared,createEvidenceProjector(owner:Parameters<typeof shared.createEvidenceProjector>[0]){
  return shared.createEvidenceProjector({...owner,readCurrent(ref,signal){
   const result=owner.readCurrent(ref,signal),pause=projectionPause.afterRead;
   if(!pause)return result;
   return Promise.resolve(result).then(async found=>{if(found)await pause();return found;});
  }});
 }};
});
vi.mock("electron",()=>({app:{isPackaged:false,getAppPath:()=>process.cwd(),getPath:()=>os.tmpdir()}}));
vi.mock("../../platform/permission/permission",()=>({getCurrentLevel:()=>"full"}));
import {recallFixture} from "../../../../scripts/verify/memory-recall/recall-fixture";
import {createProjectLessons,type LessonSession} from "./project-lessons";
import {projectKeyForWorkspaceRoot} from "../../memory/policy/project-scope";
import {ConversationTranscriptStore} from "../../conversation/transcript/conversation-transcript-store";
import {readTranscriptSinkBinding,createTranscriptSink,type TranscriptSink} from "../loop/transcript-sink";
import {createToolInvocationContext,type ToolContext} from "../../tooling/registry/tool-context";
import {afterDurableRepairPair,registerProjectRepairHost} from "../tools/project-repair-observer";
import {runVerificationTool} from "../tools/builtin-tools/run-verification-tool";
import {toolRegistry} from "../../tooling/registry/tool-registry";
import "../tools/fs-tools";
import type {ProjectJournal,ProjectEpochRequest,ProjectEpochSnapshot} from "../../memory/recall/project-journal";
it.runIf(process.platform==="win32")("real Windows source edit + tsc exit 2→0 + exact committed transcript write fixed project file; evidence revokes synchronously",async()=>{
 const f=recallFixture(),root=fs.mkdtempSync(path.join(os.tmpdir(),"p32-lesson-real-")),sessions=new Map<string,LessonSession>();
 const run="run-proof",sid="producer",newSid="consumer",project=projectKeyForWorkspaceRoot(root),account=f.repo?"scope-a":"",actor="actor-a",profileId="local",dest="local-model";
 const start=(id:string)=>sessions.set(id,{sessionId:id,root,project,actor,account,profileId,destination:dest,bindingId:"initial-"+id});start(sid);start(newSid);
 const transcriptRoot=path.join(f.root,"transcripts");fs.mkdirSync(transcriptRoot);
 const store=new ConversationTranscriptStore(transcriptRoot),transcriptOwner=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:transcriptRoot});let sink=createTranscriptSink({store,conversationId:sid,runId:run,assistantTurnId:"assistant-1"});
 const port={epoch:(project:string,epochRequest:ProjectEpochRequest)=>f.command("projectEpoch",{project,epochRequest}) as Promise<ProjectEpochSnapshot|null>,read:(project:string)=>f.command("projectRead",{project}) as Promise<ProjectJournal>,cas:(project:string,previous:number,journal:ProjectJournal)=>f.command("projectCas",{project,previous,journal},crypto.randomUUID()) as Promise<ProjectJournal>};
 let lessons=createProjectLessons({...port,cas:(...args)=>port.cas(...args),session:id=>sessions.get(id)??null,hint:()=>{},ownsSink:(sink,id,r)=>{try{const v=readTranscriptSinkBinding(sink as TranscriptSink,store);return v.conversationId===id&&v.runId===r}catch{return false}}});
 const unregister=registerProjectRepairHost(ctx=>lessons.resolveHost(ctx)),file=path.join(root,"lesson.ts"),output=path.join(root,".firefly","learned-rules.md");
 let base:ToolContext={mode:"work",conversationId:sid,runId:run,resolvedWorkspaceRoot:root,userQuery:"offline test",fileAccessLevel:"full"};
 const selectRun=(id:string)=>{
  base={...base,runId:id};sink=createTranscriptSink({store,conversationId:sid,runId:id,assistantTurnId:"assistant-"+id});
 };
 const grants=()=>lessons.getGrant(sid,()=>{}),set=async(op:"write"|"read",enabled:boolean)=>lessons.setGrant(sid,op,enabled,(await grants()).revision,()=>{});
 const call=async(id:string,name:"run_verification"|"write_file",args:Record<string,unknown>)=>{
  const ctx=createToolInvocationContext(base,{toolCallId:id,authorizedToolCall:{toolId:name,args,approvalRequired:false}});
  const a=await sink.appendAssistant({roundId:id,message:{role:"assistant",content:"",toolCalls:[{id,name,arguments:JSON.stringify(args)}]}});
  const result=await (name==="run_verification"?runVerificationTool:toolRegistry.getById(name)!).execute(args,ctx);
  const durable=await sink.appendToolResult({assistantEntryId:a,roundId:id,outcome:"success",message:{role:"tool",name,toolCallId:id,content:result}});
  await afterDurableRepairPair(base,id,name,true,sink,durable);return JSON.parse(result);
 };
 try{
  fs.writeFileSync(path.join(root,"package.json"),'{"name":"p32-fixture","private":true}');fs.writeFileSync(path.join(root,"tsconfig.json"),'{"compilerOptions":{"skipLibCheck":true,"noEmit":true},"include":["lesson.ts","other.ts"]}');fs.writeFileSync(file,'const count: number = "bad";\n');
  fs.mkdirSync(path.join(root,"node_modules"));fs.cpSync(path.dirname(require.resolve("typescript/package.json")),path.join(root,"node_modules","typescript"),{recursive:true});
  expect(await grants()).toMatchObject({write:false,read:false});await set("write",true);await set("read",true);
  const verify={cwd:root,verificationType:"typecheck"};
  const other=path.join(root,"other.ts");fs.writeFileSync(other,"export const other = 1;\n");
  selectRun("ordinary-multiple-write");
  expect((await call("multi-failure","run_verification",verify)).passed).toBe(false);
  expect((await call("multi-classified","write_file",{path:file,content:"const count: number = 1;\n"})).success).toBe(true);
  expect((await call("multi-unclassified","write_file",{path:other,content:"export const other = 2;\n"})).success).toBe(true);
  expect((await call("multi-pass","run_verification",verify)).passed).toBe(true);
  expect(lessons.hasQueued()).toBe(false);

  fs.writeFileSync(file,'const count: number = "bad";\n');
  selectRun("paired-before-idle-crash");
  expect((await call("crash-failure","run_verification",verify)).passed).toBe(false);
  expect((await call("crash-fix","write_file",{path:file,content:"const count: number = 1;\n"})).success).toBe(true);
  expect((await call("crash-pass","run_verification",verify)).passed).toBe(true);
  expect(lessons.hasQueued()).toBe(true);expect((await port.read(project)).entries).toHaveLength(0);
  lessons.close();f.reopen();
  lessons=createProjectLessons({...port,cas:(...args)=>port.cas(...args),session:id=>sessions.get(id)??null,hint:()=>{},ownsSink:(sink,id,r)=>{
   try{const v=readTranscriptSinkBinding(sink as TranscriptSink,store);return v.conversationId===id&&v.runId===r}catch{return false}
  }});
  await grants();
  expect(lessons.hasQueued()).toBe(false);expect((await port.read(project)).entries).toHaveLength(0);
  expect(fs.existsSync(output)).toBe(false);

  const background=new AbortController().signal;
  for(const reason of ["revoked","rebound"]){
   fs.writeFileSync(file,'const count: number = "bad";\n');selectRun("pending-"+reason);
   expect((await call(reason+"-bad","run_verification",verify)).passed).toBe(false);
   expect((await call(reason+"-repair","write_file",{path:file,content:"const count: number = 1;\n"})).success).toBe(true);
   expect((await call(reason+"-good","run_verification",verify)).passed).toBe(true);
   await lessons.drainOne(background);
   const beforeAwaitingFilesystem=await port.read(project);expect(beforeAwaitingFilesystem.pendingDigest).toBeTruthy();
   expect(beforeAwaitingFilesystem.entries).toHaveLength(1);
   if(reason==="revoked"){await set("write",false);await set("write",true)}
   else{
    const previous=sessions.get(sid)!;
    const other=path.join(root,"other-workspace");fs.mkdirSync(other);
    sessions.set(sid,{...previous,root:other,project:projectKeyForWorkspaceRoot(other),bindingId:"other"});
    sessions.set(sid,{...previous,bindingId:"returned-with-new-binding"});
   }
   await lessons.getGrant(newSid,()=>{});
   await lessons.drainOne(background);
   await grants();
   await lessons.drainOne(background);
   expect(fs.existsSync(output)).toBe(false);
   expect((await port.read(project)).pendingWriter).toMatchObject({sessionId:sid,bindingId:"initial-"+sid});
  }

  fs.writeFileSync(file,'const count: number = "bad";\n');
  selectRun(run);
  const bad=await call("failed","run_verification",verify);expect(bad.passed).toBe(false);expect(bad.exitCode).toBeGreaterThan(0);
  expect((await call("changed","write_file",{path:file,content:"const count: number = 1;\n"})).success).toBe(true);
  let releaseCommit!:()=>void,markParked!:()=>void;
  const parked=new Promise<void>(resolve=>{releaseCommit=resolve;});
  const parkedReached=new Promise<void>(resolve=>{markParked=resolve;});
  const original=port.cas;
  let blocked=false;port.cas=async(...args)=>{if(args[2].entries.length&&!blocked){blocked=true;markParked();await parked}return original(...args)};
  const signal=new AbortController().signal;
  const pendingBeforeForeground=(await port.read(project)).entries;
  const passed=call("passed","run_verification",verify);
  let admission:Promise<boolean>|undefined;
  try{
    expect(await Promise.race([passed,new Promise<"front-blocked">(resolve=>setTimeout(()=>resolve("front-blocked"),2500))]))
      .toMatchObject({passed:true,exitCode:0});
    expect((await port.read(project)).entries).toEqual(pendingBeforeForeground);expect(lessons.hasQueued()).toBe(true);
    admission=lessons.drainOne(signal);await parkedReached;
    // Actual subsequent runner and transcript tail still complete while the optional SQLite CAS is held.
    expect(await call("independent","run_verification",verify)).toMatchObject({passed:true,exitCode:0});
    expect((await port.read(project)).entries).toEqual(pendingBeforeForeground);
  }finally{releaseCommit();await passed;await admission;port.cas=original;}
  expect(fs.existsSync(output)).toBe(false);const before=await port.read(project);expect(before.entries).toHaveLength(1);expect(before.entries[0]).toMatchObject({failureCallId:"failed",repairCallId:"changed",row:{binding:{runId:run,callId:"passed",verificationType:"typecheck"},exitCode:0}});expect(JSON.stringify(before)).not.toContain("count:");expect(before.entries[0].lessonKind).toBe("typed-literal");
  const verificationRow=(await store.read(sid)).entries.find(e=>e.kind==="tool_result"&&e.runId===run&&e.payload.toolCallId==="passed");
  expect(verificationRow).toBeDefined();expect(before.entries[0].verifiedAt).toBe(verificationRow!.at);
  // Simulate losing the durable acknowledgment after the native file write returned.
  f.setFault("projectCas");await expect(lessons.drainOne(signal)).rejects.toThrow("MEMORY_RECALL_INJECTED_FAULT");
  expect(fs.readFileSync(output,"utf8")).toContain("typecheck");
  expect((await port.read(project)).pendingDigest).not.toBeNull();
  const unknown=fs.statSync(output,{bigint:true});
  lessons.close();f.reopen();f.setFault("");
  lessons=createProjectLessons({...port,session:id=>sessions.get(id)??null,hint:()=>{},ownsSink:()=>false});
  expect((await grants()).needsReview).toBe(true);
  expect(lessons.hasQueued()).toBe(true);await lessons.drainOne(signal);
  expect((await port.read(project)).fileRevision).toBe(0);
  expect(fs.statSync(output,{bigint:true}).mtimeNs).toBe(unknown.mtimeNs);
  // In our synthetic workspace the operator removes the ambiguous test file. The next
  // actual write records its native witness, but this launch is closed before confirmation.
  fs.unlinkSync(output);
  await grants();await lessons.drainOne(signal);
  expect((await port.read(project)).pendingStamp).toMatch(/^[a-f0-9]{64}$/);
  const recorded=fs.statSync(output,{bigint:true});
  lessons.close();f.reopen();
  lessons=createProjectLessons({...port,session:id=>sessions.get(id)??null,hint:()=>{},ownsSink:()=>false});
  await grants();await lessons.drainOne(signal);
  const committed=await port.read(project);
  expect(committed.entries).toHaveLength(1);expect(committed.entries[0].verifiedAt).toBe(verificationRow!.at);expect(committed.pendingDigest).toBeNull();expect(committed.fileRevision).toBe(1);
  expect(fs.statSync(output,{bigint:true}).mtimeNs).toBe(recorded.mtimeNs);
  const target={accountKey:account,actorKey:actor,sessionId:newSid,projectKey:project,runId:"next-run",modelProfileId:profileId,grantEpoch:1,
    evidenceEpoch:{kind:"new" as const,originRunId:"next-run"},assertCurrent(){}};
  const resume={...target,runId:"resumed-run",evidenceEpoch:{kind:"resume" as const,originRunId:"next-run"}};
  expect(await lessons.prepare({...target,evidenceEpoch:undefined},signal)).toEqual([]);
  expect(await lessons.prepare({...resume,runId:"premature-resume"},signal)).toEqual([]);
  expect(await lessons.prepare({...target,sessionId:sid,runId:run,evidenceEpoch:{kind:"new",originRunId:run}},signal)).toEqual([]);
  const sameSession={...target,sessionId:sid,runId:"same-session-new",evidenceEpoch:{kind:"new" as const,originRunId:"same-session-new"}};
  expect((await lessons.prepare(sameSession,signal))[0]?.atSend()?.content).toContain("typecheck");
  const [p]=await lessons.prepare(target,signal);expect(p.atSend()?.role).toBe("user");expect(p.atSend()?.content).toContain("typecheck");expect(countLocalTokens(p.atSend()!.content)).toBeLessThanOrEqual(2000);expect(await lessons.prepare({...target,accountKey:"other"},signal)).toEqual([]);
  lessons.close();f.reopen();
  lessons=createProjectLessons({...port,session:id=>sessions.get(id)??null,hint:()=>{},ownsSink:()=>false});
  const [restored]=await lessons.prepare(resume,signal);expect(restored.atSend()?.content).toContain("typecheck");
  expect(await lessons.prepare({...resume,evidenceEpoch:{kind:"resume",originRunId:"unrecorded-run"}},signal)).toEqual([]);
  // A current live transport lease has its own process-local sequence. The persisted project
  // consent and exact old evidence epoch (not that number) determine legitimate recovery.
  let leaseActive=true;
  const laterLease={...resume,runId:"renewed-resume",grantEpoch:2,assertCurrent(){if(!leaseActive)throw Error("expired current lease")}};
  const [stillOriginal]=await lessons.prepare(laterLease,signal);expect(stillOriginal.atSend()?.content).toContain("typecheck");
  leaseActive=false;expect(stillOriginal.atSend()).toBeNull();

  const scope=sessions.get(newSid)!;
  sessions.set(newSid,{...scope,root:path.join(root,"normal-other-folder"),bindingId:"other-binding"});
  expect(restored.atSend()).toBeNull();
  sessions.set(newSid,{...scope,bindingId:"fresh-binding-same-root"});
  expect(restored.atSend()).toBeNull();
  expect(await lessons.prepare({...resume,runId:"attempt-after-rebinding"},signal)).toEqual([]);
  expect((await lessons.prepare({...target,runId:"fresh-binding-fresh-run",evidenceEpoch:{kind:"new",originRunId:"fresh-binding-fresh-run"}},signal))[0]?.atSend()?.role).toBe("user");
  expect(await lessons.prepare({...resume,runId:"other-session",sessionId:sid},signal)).toEqual([]);
  for(const entry of sessions.values())entry.destination="same-profile-different-account-generation";
  expect(restored.atSend()).toBeNull();
  expect(await grants()).toMatchObject({write:true,read:false});
  expect(await lessons.prepare({...target,runId:"account-b",evidenceEpoch:{kind:"new",originRunId:"account-b"}},signal)).toEqual([]);
  for(const entry of sessions.values())entry.destination="original-account-after-return-with-new-generation";
  expect(await grants()).toMatchObject({write:true,read:false});
  await set("read",true);
  expect((await lessons.prepare({...target,runId:"explicitly-renewed",evidenceEpoch:{kind:"new",originRunId:"explicitly-renewed"}},signal))[0]?.atSend()?.role).toBe("user");
  // Two real read consents are withdrawn between the evidence read and its final live check.
  // Nothing is disclosed, and unrelated runs must not inherit the same empty handle.
  const lost:import("../../../shared/evidence/untrusted-memory").PreparedEvidenceV1[]=[];let actualRevocations=0;
  for(const runId of ["consent-ended-during-read-first","consent-ended-during-read-second"]){
   const next={...target,runId,evidenceEpoch:{kind:"new" as const,originRunId:runId}};
   projectionPause.afterRead=async()=>{await set("read",false);actualRevocations++};
   try{
    const [prepared]=await lessons.prepare(next,signal);
    expect(prepared?.atSend()).toBeNull();lost.push(prepared);
   }finally{projectionPause.afterRead=undefined}
   expect(await grants()).toMatchObject({write:true,read:false});
   await set("read",true);
  }
  expect(actualRevocations).toBe(2);
  expect(lost[0]).not.toBe(lost[1]);
  expect(lost.every(p=>p.atSend()===null)).toBe(true);
  const nextAfterConsent={...target,runId:"new-consent-later-run",evidenceEpoch:{kind:"new" as const,originRunId:"new-consent-later-run"}};
  const [newConsent]=await lessons.prepare(nextAfterConsent,signal);
  expect(newConsent?.atSend()).toMatchObject({role:"user",content:expect.stringContaining("typecheck")});
  await set("read",false);expect(newConsent.atSend()).toBeNull();
  await set("read",true);expect(newConsent.atSend()).toBeNull();
  // The operator touches the same exact bytes; a fresh authorized session must not adopt them.
  const manualSame=fs.readFileSync(output);fs.utimesSync(output,new Date(),new Date(Date.now()+30000));
  expect(await lessons.prepare({...target,runId:"post-touch",evidenceEpoch:{kind:"new",originRunId:"post-touch"}},signal)).toEqual([]);
  expect((await grants()).needsReview).toBe(true);
  expect(fs.readFileSync(output).equals(manualSame)).toBe(true);
  fs.writeFileSync(output,"Manual notes; not Firefly input.\n");expect(p.atSend()).toBe(null);expect(restored.atSend()).toBe(null);
  await set("read",false);await set("read",true);expect(p.atSend()).toBe(null);expect(await lessons.prepare({...target,runId:"later",evidenceEpoch:{kind:"new",originRunId:"later"}},signal)).toEqual([]);
  expect(fs.readFileSync(output,"utf8")).toBe("Manual notes; not Firefly input.\n");expect(fs.existsSync(path.join(root,".gitignore"))).toBe(false);
 }finally{unregister();lessons.close();transcriptOwner.close();f.close();fs.rmSync(root,{recursive:true,force:true})}
},30000);
