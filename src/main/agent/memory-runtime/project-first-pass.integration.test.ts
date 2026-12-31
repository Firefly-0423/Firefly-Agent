import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {expect,it,vi} from "vitest";
vi.mock("electron",()=>({app:{isPackaged:false,getAppPath:()=>process.cwd(),getPath:()=>os.tmpdir()}}));
vi.mock("../../platform/permission/permission",()=>({getCurrentLevel:()=>"full"}));
import {recallFixture} from "../../../../scripts/verify/memory-recall/recall-fixture";
import {createProjectLessons,type LessonSession} from "./project-lessons";
import {projectKeyForWorkspaceRoot} from "../../memory/policy/project-scope";
import {ConversationTranscriptStore} from "../../conversation/transcript/conversation-transcript-store";
import {createTranscriptSink,readTranscriptSinkBinding,type TranscriptSink} from "../loop/transcript-sink";
import {createToolInvocationContext,type ToolContext} from "../../tooling/registry/tool-context";
import {afterDurableRepairPair,registerProjectRepairHost} from "../tools/project-repair-observer";
import {runVerificationTool} from "../tools/builtin-tools/run-verification-tool";
import type {ProjectEpochRequest,ProjectEpochSnapshot,ProjectJournal} from "../../memory/recall/project-journal";

it.runIf(process.platform==="win32")("only a first actual, committed Work/Code pass is a local fact; no new rule or model input",async()=>{
 const f=recallFixture(),root=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-first-pass-"));
 const project=projectKeyForWorkspaceRoot(root),sid="fixture",signal=new AbortController().signal;
 const session:LessonSession={sessionId:sid,root,project,actor:"actor-a",account:"scope-a",profileId:"test-profile",destination:"test-model",bindingId:"fixture-binding"};
 const store=new ConversationTranscriptStore(f.root),owner=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:f.root});
 const read=()=>f.command("projectRead",{project}) as Promise<ProjectJournal>;
 const lessons=createProjectLessons({session:id=>id===sid?session:null,read,
  cas:(_p,previous,journal,check)=>{check?.();return f.command("projectCas",{project,previous,journal},randomUUID()) as Promise<ProjectJournal>},
  epoch:(_p,epochRequest:ProjectEpochRequest)=>f.command("projectEpoch",{project,epochRequest}) as Promise<ProjectEpochSnapshot|null>,hint:()=>{},
  ownsSink:(sink,id,run)=>{try{const b=readTranscriptSinkBinding(sink as TranscriptSink,store);return b.conversationId===id&&b.runId===run}catch{return false}}});
 const unregister=registerProjectRepairHost(c=>lessons.resolveHost(c));
 const grant=async(op:"write"|"read",on:boolean)=>lessons.setGrant(sid,op,on,(await lessons.getGrant(sid,()=>{})).revision,()=>{});
 const drain=async()=>{for(let n=0;lessons.hasQueued();n++){if(n>10)throw Error("unexpected idle queue");await lessons.drainOne(signal)}};
 const verify=async(mode:"work"|"code"|"chat",runId:string,id:string,receipt:boolean=true,options:{signal?:AbortSignal;secondVerification?:boolean}={})=>{
  const sink=createTranscriptSink({store,conversationId:sid,runId,assistantTurnId:"answer"});
  const base:ToolContext={mode,signal:options.signal,runId,conversationId:sid,resolvedWorkspaceRoot:root,userQuery:"synthetic",fileAccessLevel:"full"};
  const input={cwd:root,verificationType:"typecheck"},tool="run_verification";
  const ctx=createToolInvocationContext(base,{toolCallId:id,authorizedToolCall:{toolId:tool,args:input,approvalRequired:false}});
  const a=await sink.appendAssistant({roundId:id,message:{role:"assistant",content:"",toolCalls:[{id,name:tool,arguments:"{}"},...(options.secondVerification?[{id:"parallel",name:tool,arguments:"{}"}]:[])]}});
  const output=await runVerificationTool.execute(input,ctx);
  const r=await sink.appendToolResult({assistantEntryId:a,roundId:id,outcome:"success",message:{role:"tool",name:tool,toolCallId:id,content:output}});
  afterDurableRepairPair(base,id,tool,true,sink,receipt?r:undefined);
  return JSON.parse(output).passed;
 };
 try{
  fs.writeFileSync(path.join(root,"package.json"),'{"name":"synthetic","private":true}');
  fs.writeFileSync(path.join(root,"tsconfig.json"),'{"compilerOptions":{"skipLibCheck":true,"noEmit":true},"include":["ok.ts"]}');
  fs.writeFileSync(path.join(root,"ok.ts"),"const ok: number=1;");
  fs.mkdirSync(path.join(root,"node_modules"));fs.cpSync(path.dirname(require.resolve("typescript/package.json")),path.join(root,"node_modules","typescript"),{recursive:true});
  await lessons.getGrant(sid,()=>{});
  expect(await verify("work","without-grant","denied")).toBe(true);await drain();
  await grant("write",true);
  expect(await verify("work","work-run","first")).toBe(true);await drain();
  expect(await verify("code","code-run","first")).toBe(true);await drain();
  // Fresh ToolContext and sink simulate capture loss: SQLite still knows which was first.
  expect(await verify("work","work-run","later")).toBe(true);await drain();
  expect(await verify("work","work-run","first")).toBe(true);await drain();
  expect(await verify("code","missing-durable","ignored",false)).toBe(true);await drain();
  expect(await verify("code","revoked","not-admitted")).toBe(true);await grant("write",false);await drain();
  await grant("write",true);
  await verify("chat","outside-scope","first");await drain();
  const controller=new AbortController();
  expect(await verify("code","cancelled","first",true,{signal:controller.signal})).toBe(true);controller.abort();await drain();
  expect(await verify("work","ambiguous-order","first",true,{secondVerification:true})).toBe(true);await drain();
  fs.writeFileSync(path.join(root,"ok.ts"),'const ok: number="bad";');
  expect(await verify("code","failed-run","bad")).toBe(false);await drain();
  fs.writeFileSync(path.join(root,"ok.ts"),"const ok: number=1;");
  expect(await verify("code","failed-run","later-success")).toBe(true);await drain();
  f.reopen();
  const journal=await read();
  expect(journal.firstPassFacts).toEqual(["work-run","code-run"].map(runId=>({
   sessionId:sid,runId,callId:"first",verificationType:"typecheck",stepId:"run_verification_typecheck",verifiedAt:expect.any(Number)
  })));
  expect(journal).toMatchObject({entries:[],fileDigest:null,pendingDigest:null,fileRevision:0});
  expect(fs.existsSync(path.join(root,".firefly","learned-rules.md"))).toBe(false);
  await grant("read",true);
  expect(await lessons.prepare({accountKey:session.account,actorKey:session.actor,sessionId:sid,projectKey:project,runId:"consumer",modelProfileId:session.profileId,grantEpoch:1,
   evidenceEpoch:{kind:"new",originRunId:"consumer"},assertCurrent(){}},signal)).toEqual([]);
 }finally{unregister();lessons.close();owner.close();f.close();fs.rmSync(root,{force:true,recursive:true})}
},60000);
