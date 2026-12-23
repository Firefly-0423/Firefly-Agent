import {afterEach,expect,it,vi} from "vitest";
import {createHash} from "node:crypto";
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import path from "node:path";
import {createTranscriptSink} from "./transcript-sink";
import {ConversationTranscriptStore} from "../../conversation/transcript/conversation-transcript-store";
import {RunExecutionCoordinator} from "../../tooling/execution/execution-coordinator";
import {dispatchToolCall} from "./tool-dispatcher";
import type {AgentLoopInput} from "./types";
import {runVerificationTool} from "../tools/builtin-tools/run-verification-tool";
import {activateObservedCodeRuntime,codeDeclares,confirmCodeResult,freezeCodeFacts,openDesktopCodeReport,stageCodeResult} from "./observed-code-runtime";
import * as permission from "../../platform/permission/permission";
afterEach(()=>vi.restoreAllMocks());
it("a real builtin TS process and a real first-write SQLite commit are both required to publish its exit (offline fixture authority)",async()=>{
 const root=mkdtempSync(path.join(process.cwd(),".ff-code-observation-test-")),store=new ConversationTranscriptStore(root),target={conversationId:"test-session",runId:"test-run",assistantTurnId:"test-assistant"};
 const db=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:root}),sink=createTranscriptSink({store,...target});
 const coordinator=new RunExecutionCoordinator(root),scope={workspaceId:coordinator.workspaceId,parentRunId:target.runId,childRunId:target.runId,agentId:"main",groupId:"test-group",toolCallId:"base"};
 let visible=true;
 const report=openDesktopCodeReport(sink,store,target,{account:"synthetic",actor:"fixture-user",session:target.conversationId,run:target.runId,rootKey:"root",binding:"bind",grant:"fixture-grant"},
 {live:()=>visible,visible:()=>visible});
 try{
   writeFileSync(path.join(root,"proof.ts"),"export const count:number=2;");writeFileSync(path.join(root,"tsconfig.json"),JSON.stringify({compilerOptions:{skipLibCheck:true,types:[]},files:["proof.ts"]}));
   vi.spyOn(permission,"getCurrentLevel").mockReturnValue("full");
   const context={userQuery:"check this synthetic project",conversationId:target.conversationId,runId:target.runId,caller:"firefly" as const,mode:"code" as const,
     fileAccessLevel:"full" as const,resolvedWorkspaceRoot:root,execution:{coordinator,scope},revalidateToolPermission:()=>visible};
   const input={runId:target.runId,conversationMode:"code",transcriptSink:sink,toolContext:context} as AgentLoopInput;
   const run=activateObservedCodeRuntime(input,new AbortController().signal,()=>true)!;
   try{
     // runAgentLoop binds ordinary memory a second time and spreads the invocation while preserving its genuine registered sink.
     const copy={...input};
     for(const [i,expected] of [[1,"exited_zero"],[2,"failed"],[3,"stale_or_unconfirmed"]] as const){
       if(i===2)writeFileSync(path.join(root,"proof.ts"),'export const count:number="wrong";');
       if(i===3){
         const id="mixed-write",ownerScope={...scope,toolCallId:id};input.onToolLifecycle?.({toolCallId:id,toolName:"write_file",toolSideEffect:"idempotent_mutation",status:"started"});
         await coordinator.runLeaf(ownerScope,"exclusive",undefined,async permit=>{
           const file=path.join(root,"proof.ts"),digest=()=>createHash("sha256").update(readFileSync(file)).digest("hex");
           const before=digest();writeFileSync(file,"export const count:number=3;");const after=digest();
           const row={agentId:"main",childRunId:target.runId,toolCallId:id,eventIds:["fixture-observation"]};
           coordinator.recordWriteEvidence(permit,{...row,path:"proof.ts",canonicalPath:path.join(root,"proof.ts"),state:"applied",before:{sha256:before},after:{sha256:after}});
           coordinator.recordWriteEvidence(permit,{...row,path:"unsettled.ts",canonicalPath:path.join(root,"unsettled.ts"),state:"unknown"});
         });
         input.onToolLifecycle?.({toolCallId:id,toolName:"write_file",toolSideEffect:"idempotent_mutation",status:"committed"});
       }
       const call={id:"call-"+i,name:"run_verification",arguments:JSON.stringify({verificationType:"typecheck",cwd:root})};
       const declaration={role:"assistant" as const,content:"",toolCalls:[call]};
       const assistant=await sink.appendAssistant({message:declaration,roundId:"round-"+i});
       codeDeclares(copy,assistant,[call]);
       const result=await dispatchToolCall(call,{state:{todoItems:[],uncertainEffects:[]},tools:[runVerificationTool],toolContext:context,
         checkPermission:async()=>({allowed:true,governedAutoAllow:true,governedVerifiedCwd:root})});
       const mark=stageCodeResult(copy,assistant,call);
       expect(mark,JSON.stringify(result).slice(0,800)).toBeDefined();
       freezeCodeFacts(copy);if(i!==3)expect(report.display().verification).not.toEqual({typecheck:expected});
       const message={role:"tool" as const,name:call.name,toolCallId:call.id,content:"fixture response without host fields"};
       await sink.appendToolResult({assistantEntryId:assistant,message,outcome:"success",codeCommand:mark,roundId:"round-"+i});confirmCodeResult(copy,call,mark);
       freezeCodeFacts(copy);expect(report.display().verification).toEqual({typecheck:expected});
       expect((await store.read(target.conversationId)).entries.at(-1)?.payload).toMatchObject({message,codeCommand:{kind:"typecheck",executed:true,exitCode:i===2?2:0}});
     }
     run.end();expect(report.display()).toEqual({work:"partial",verification:{typecheck:"stale_or_unconfirmed"}});visible=false;expect(report.display().verification).toBe("unavailable");
   }finally{run.end()}
 }finally{report.close();await coordinator.closeGroup(scope.groupId);db.close();rmSync(root,{recursive:true,force:true})}
},20000);
