import {it,expect,vi} from "vitest";
import {RunExecutionCoordinator} from "../../tooling/execution/execution-coordinator";
import {armCodeProcessSource,codeProcessSubscription} from "./observed-verification-source";
import type {ToolContext} from "../../tooling/registry/tool-context";
it("only a live genuine main leaf for the original authorized args and exact workspace can report a bounded verification",async()=>{
 const coordinator=new RunExecutionCoordinator("ws"),run="run",scope={workspaceId:"ws",parentRunId:run,childRunId:run,groupId:run,agentId:"main",toolCallId:"c"};
 const input={verificationType:"test"},check=vi.fn(()=>true),events=vi.fn(),begin=vi.fn(()=>events);
 const base:ToolContext={userQuery:"",mode:"code",runId:run,conversationId:"session",resolvedWorkspaceRoot:process.cwd(),revalidateToolPermission:check,execution:{scope,coordinator}};
 const dispose=armCodeProcessSource(base,()=>true,begin);
 let late:(()=>void)|undefined;
 await coordinator.runLeaf(scope,"exclusive",undefined,async permit=>{
   const ctx={...base,toolCallId:"c",execution:{scope,permit,coordinator},authorizedToolCall:{args:input,toolId:"run_verification",approvalRequired:true}};
   const register=(over:Partial<ToolContext>={},kind="test",cmd="builtin:vitest")=>codeProcessSubscription({...ctx,...over},input,kind,process.cwd(),cmd,"builtin");
   expect(register({toolCallId:"other"})).toBeUndefined();expect(register({authorizedToolCall:{...ctx.authorizedToolCall,args:{...input}}})).toBeUndefined();
   expect(register({mode:"work"})).toBeUndefined();expect(register({}, "test","project-script")).toBeUndefined();
   const source=register()!;expect(source).toBeTypeOf("function");source({type:"started"},"a".repeat(64));expect(events).toHaveBeenCalledTimes(1);
   late=()=>source({type:"closed",exitCode:0,timedOut:false,cancelled:false,signalExit:false},"a".repeat(64));
 });
 late!();expect(events).toHaveBeenCalledTimes(1);dispose();
 // This callback can consume a force-ask receipt; the display observer must only use its identity.
 expect(check).not.toHaveBeenCalled();
});
