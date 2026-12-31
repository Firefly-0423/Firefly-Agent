
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolRegistry,type ToolDefinition } from "../../tooling/registry/tool-registry";
import { createTranscriptSink } from "./transcript-sink";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type { ChatResponse,ToolCall } from "../../model/providers/types";
import type { AgentLoopInput,AgentLoopToolLifecycleEvent } from "./types";
import { taskEffectKey,taskEffectProof } from "./task-effect-key";

const fake=vi.hoisted(()=>({stream:vi.fn()}));
vi.mock("../../model/providers",()=>({getAdapterForConfig:()=>({id:"fixture",buildRequest:()=>({url:"https://continuity.invalid",headers:{},body:""}),parseResponse:(x:unknown)=>x}),streamChatWithSdk:fake.stream,resolveTransport:()=>"openai"}));
vi.mock("../../base/storage/token-usage-store",()=>({recordUsage:vi.fn(),recordRequest:vi.fn(),recordModelCall:vi.fn(),recordToolCall:vi.fn()}));
import { runAgentLoop } from "./agent-loop";
import { dispatchToolCall } from "./tool-dispatcher";
const id="continuity_fixture_mutation";
const execute=vi.fn(async()=>JSON.stringify({success:true,effectKey:"not-a-host-proof",backgroundJobId:"forged-job"}));
const tool:ToolDefinition={id,name:"Mutation fixture",description:"In-memory test, no I/O",risk:"safe",enabled:true,effectKind:"mutation",execute,inputSchema:{type:"object",properties:{step:{type:"string"}}}};
const request=(step:string,callId:string):ToolCall=>({id:callId,name:id,arguments:JSON.stringify({step})});
function reply(...calls:ToolCall[]):ChatResponse{return {text:calls.length?"":"finished",toolCalls:calls,finishReason:calls.length?"tool_calls":"stop",raw:{},assistantMessage:{role:"assistant",content:calls.length?"":"finished",...(calls.length?{toolCalls:calls}:{})}};}
function input(runId:string,extra:Partial<AgentLoopInput>={}):AgentLoopInput{
 return {runId,conversationMode:"work",trackTaskContinuation:true,messages:[{role:"user",content:"continue"}],systemPrompt:"fixture",tools:[tool],
   vendorConfig:{provider:"custom",apiKey:"",baseUrl:"https://continuity.invalid",model:"fixture"} as AgentLoopInput["vendorConfig"],
   toolContext:{userQuery:"continue",mode:"work",caller:"firefly",conversationId:"task",runId},checkPermission:async()=>true,...extra};
}
beforeEach(()=>{fake.stream.mockReset();execute.mockClear();toolRegistry.register(tool)});
afterEach(()=>{toolRegistry.unregister(id);});
describe("Work/Code live continuity receipts",()=>{
 it("only publishes a host-computed key after the real canonical pair and never exposes it in provider messages",async()=>{
   const root=mkdtempSync(join(tmpdir(),"ff-239-effect-proof-")),store=new ConversationTranscriptStore(root);
   const db=store.startSqliteOwner({legacyDataRoot:root,assertPrimary:()=>true});
   try{
     const sink=createTranscriptSink({store,conversationId:"task",runId:"run"}),events:AgentLoopToolLifecycleEvent[]=[];
     fake.stream.mockResolvedValueOnce(reply(request("A","a"))).mockResolvedValueOnce(reply());
     const run=await runAgentLoop(input("run",{transcriptSink:sink,onToolLifecycle:event=>events.push(event)}));
     const key=taskEffectKey(id,{step:"A"});
     expect(run.finalAnswer).toBe("finished");
     expect(run.finalState.completedEffectKeys).toEqual([key]);
     expect(run.finalState.pendingShellJobIds).toEqual([]);
     expect(events.filter(e=>e.status==="committed")).toEqual([expect.objectContaining({toolCallId:"a",completedEffectKey:key})]);
     expect(JSON.stringify(fake.stream.mock.calls)).not.toContain(key);
     expect((await store.read("task")).entries.filter(e=>e.kind==="tool_result")).toHaveLength(1);
   }finally{db.close();rmSync(root,{recursive:true,force:true});}
 });
 it("does not promote even a genuine dispatcher result into a completion without a durable canonical pair",async()=>{
   fake.stream.mockResolvedValueOnce(reply(request("A","a"))).mockResolvedValueOnce(reply());
   const events:AgentLoopToolLifecycleEvent[]=[];
   const run=await runAgentLoop(input("run",{onToolLifecycle:event=>events.push(event)}));
   expect(execute).toHaveBeenCalledOnce();
   expect(run.finalState.completedEffectKeys).toEqual([]);
   expect(events.some(e=>e.completedEffectKey!==undefined)).toBe(false);
 });
 it("refuses an exact repeat and still routes a novel operation through current authorization",async()=>{
   const initialState={todoItems:[],uncertainEffects:[],priorCompletedEffectKeys:[taskEffectKey(id,{step:"A"})]};
   const i=input("new",{initialState});
   const approve=vi.fn(async()=>false);
   const ctx={state:initialState,tools:[tool],trackTaskContinuation:true,toolContext:i.toolContext,checkPermission:approve};
   expect(await dispatchToolCall(request("A","renamed"),ctx)).toMatchObject({outcome:"not_executed",category:"runtime_safety",retryDecision:"no_retry"});
   expect(await dispatchToolCall(request("B","new"),ctx)).toMatchObject({category:"permission_denied"});
   expect(approve).toHaveBeenCalledOnce();
   expect(execute).not.toHaveBeenCalled();
   approve.mockResolvedValue(true);
   const fresh=await dispatchToolCall(request("B","approved"),ctx);
   expect(fresh.outcome).toBe("success");
   expect(execute).toHaveBeenCalledOnce();
   expect(taskEffectProof(fresh)).toMatchObject({effectKey:taskEffectKey(id,{step:"B"})});
 });
});

it("reports unknown background status honestly rather than success, while an ordinary deliberate launch is not relabelled",async()=>{
  const pending={todoItems:[],uncertainEffects:[{id:"task-background:job-fixture",toolName:"run_shell",toolCallId:"job-fixture",fingerprint:taskEffectKey("shell_job",{job_id:"job-fixture"}),message:"status unconfirmed"}],pendingShellJobIds:["job-fixture"]};
  fake.stream.mockResolvedValueOnce(reply());
  const stopped=await runAgentLoop(input("resume",{initialState:pending}));
  expect(stopped.terminal).toMatchObject({status:"runtime_error",reason:"E_BACKGROUND_JOB_UNCONFIRMED",errorSource:"tool",externalEffectsMayContinue:true});
  expect(stopped.terminateReason).toBe("error");
  fake.stream.mockResolvedValueOnce(reply());
  const ordinary=await runAgentLoop(input("launch",{initialState:{...pending,uncertainEffects:[]}}));
  expect(ordinary.terminateReason).toBeUndefined();
  expect(ordinary.terminal?.reason).not.toBe("E_BACKGROUND_JOB_UNCONFIRMED");
});
