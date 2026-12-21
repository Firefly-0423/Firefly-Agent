import {expect,it,vi} from "vitest";
import type {ChatRequest,ToolCall} from "../../model/providers/types";
import type {ToolDefinition} from "../../tooling/registry/tool-registry";
const mock=vi.hoisted(()=>({stream:vi.fn()}));
vi.mock("../../model/providers",async orig=>({...await orig<typeof import("../../model/providers")>(),streamChatWithSdk:mock.stream}));
vi.mock("../../base/storage/token-usage-store",()=>({recordModelCall:vi.fn(),recordToolCall:vi.fn(),recordUsage:vi.fn(),recordRequest:vi.fn()}));
vi.mock("../../platform/permission/permission",async orig=>({...await orig<typeof import("../../platform/permission/permission")>(),getCurrentLevel:()=>"full"}));
vi.mock("../../platform/settings/governance-settings",()=>({getGovernanceSettings:()=>({autoModeClassifierEnabled:true})}));
// Harmless sentinel: exercise ownership/latching and the actual production classifier without real untrusted content.
vi.mock("../governance/inbound-injection-probe",()=>({probeInboundToolOutput:(s:string)=>s.includes("sealed-fixture")?
 {tainted:true,severity:"high",signals:["synthetic-boundary"]}:{tainted:false,severity:"none",signals:[]}}));
vi.mock("electron",()=>({app:{isPackaged:false,getPath:()=>"E:/synthetic-offline"}}));
vi.mock("./tool-output/file-tool-output-store",()=>({FileToolOutputStore:class {}}));
import {prepareToolRuntime} from "../runtime/adapter/tool-runtime";
import {runAgentLoop} from "./agent-loop";

it.each(["fs-write","network"] as const)("actual adapter authorization owner observes previous tool taint before %s",async risk=>{
 const write=vi.fn(async()=>"should not execute");
 const defs:ToolDefinition[]=[
  {id:"fixture_read",name:"Read",description:"Harmless observation",enabled:true,risk:"fs-read",effectKind:"read",inputSchema:{type:"object",properties:{}},execute:async()=>"sealed-fixture"},
  {id:"fixture_target",name:"Target",description:"Simulated governed operation",enabled:true,risk,effectKind:"external_side_effect",inputSchema:{type:"object",properties:{}},execute:write}
 ];
 const vendor={provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""};
 const messages=[{role:"user" as const,content:"Synthetic observation"}];
 const runtime=prepareToolRuntime({options:{conversationId:"synthetic-owner",conversationMode:"chat",permissionMode:"allow_all",approvals:"refuse",settings:vendor,messages} as never,
   prepared:{threadId:"synthetic-owner",runId:"run-synthetic",systemPrompt:"static",vendorConfig:vendor,tools:defs,runStore:{}} as never,
   signal:new AbortController().signal,sendBaseEvent:()=>{}});
 let phase=0,observation:Record<string,unknown>|undefined;
 mock.stream.mockImplementation(async({request}:{request:ChatRequest})=>{
  const n=phase++;const calls:ToolCall[]=n===0?[{id:"one",name:defs[0].id,arguments:"{}"}]:n===1?[{id:"two",name:defs[1].id,arguments:"{}"}]:[];
  if(n===2)observation=JSON.parse(String(request.messages.filter(m=>m.role==="tool").at(-1)?.content));
  return {text:calls.length?"":"done",finishReason:calls.length?"tool_calls":"stop",toolCalls:calls,raw:{},assistantMessage:{role:"assistant",content:calls.length?"":"done",toolCalls:calls}};
 });
 const run=await runAgentLoop({messages,tools:defs,systemPrompt:"static",vendorConfig:vendor,toolContext:runtime.toolContext,checkPermission:runtime.checkPermission});
 expect(run.finalAnswer).toBe("done");expect(runtime.toolContext.inboundTaint?.tainted).toBe(true);
 expect(observation?.outcome).not.toBe("success");expect(write).not.toHaveBeenCalled();
});
