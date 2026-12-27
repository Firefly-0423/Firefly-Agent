import {beforeEach,expect,it,vi} from "vitest";
import type {ChatRequest,ToolCall,ChatResponse} from "../../model/providers/types";
import type {ToolDefinition} from "../../tooling/registry/tool-registry";
import {ToolRegistry,type ToolModeOverrides} from "../../tooling/registry/tool-registry";
import {resolveRunCapabilities} from "../runtime/run-capabilities";
import {recordCommittedToolModeRevocations} from "../../platform/settings/tool-mode-revocations";
import {ExecutionLedger} from "./execution-ledger";
import {runAgentLoop} from "./agent-loop";

vi.mock("../../platform/permission/permission",async original=>({...await original<typeof import("../../platform/permission/permission")>(),getCurrentLevel:()=>"per-action"}));
const mock=vi.hoisted(()=>({stream:vi.fn()}));
vi.mock("../../model/providers",()=>({getAdapterForConfig:()=>({id:"fixture"}),resolveTransport:()=>"openai",streamChatWithSdk:mock.stream}));
vi.mock("../../base/storage/token-usage-store",()=>({recordModelCall:vi.fn(),recordToolCall:vi.fn(),recordUsage:vi.fn(),recordRequest:vi.fn()}));
const tools=(execute:ToolDefinition["execute"])=>Array.from({length:16},(_,i):ToolDefinition=>({
  id:"plugin_docs__archive_"+i,name:"archive",description:"Archive a document",enabled:true,
  pluginMeta:{pluginId:"dev.firefly.docs",pluginName:"Docs",toolName:"archive_"+i},
  inputSchema:{type:"object",properties:{documentName:{type:"string"}},required:["documentName"]},
  validateArgs:x=>typeof x.documentName==="string"?{valid:true}:{valid:false,message:"documentName must be text"},
  effectKind:"external_side_effect",risk:"network",risks:["network"],execute
}));
function reply(name?:string,args?:unknown,id="c"):ChatResponse {const calls:ToolCall[]=name?[{id,name,arguments:JSON.stringify(args)}]:[];
  return {text:name?"":"finished",raw:{},toolCalls:calls,finishReason:name?"tool_calls":"stop",assistantMessage:{role:"assistant",content:name?"":"finished",toolCalls:calls}};}
function result(req:ChatRequest){const msg=req.messages.filter(m=>m.role==="tool").at(-1)!;
 const value=JSON.parse(String(msg.content));return typeof value.output==="string"?JSON.parse(value.output):value;}
beforeEach(()=>{mock.stream.mockReset()});
it("a real successful history compaction invalidates a prior reference and admits fresh scoped tools",async()=>{
 const execute=vi.fn(async()=>"not run"),initial=tools(execute),newTool={...initial[0],id:"plugin_docs__newly_eligible"};
 let phase=0,epoch=1,ref="",checked=false;
 const vendor={provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""};
 const refresh=vi.fn(()=>[...initial,newTool]);const sessionKey="compaction-catalog";
 mock.stream.mockImplementation(async({request}:{request:ChatRequest})=>{
   const n=phase++;
   if(n===0)return reply("mcp_load_schema",{toolId:initial[0].id},"load");
   if(n===1)ref=result(request).schemaRef;
   if(epoch===1 && n<16){
     const out=reply("mcp_search_tools",{query:"never-matches"},"read-"+n);
     out.assistantMessage!.content="已核对静态夹具。".repeat(350);return out;
   }
   if(!checked){expect(epoch).toBeGreaterThan(1);expect(JSON.stringify(request.tools)).toContain(newTool.id);
     checked=true;return reply("mcp_call_tool",{schemaRef:ref,args:{documentName:"one"}},"blocked");}
   expect(result(request).error.code).toBe("schema_reference_invalid");return reply();
 });
 const r=await runAgentLoop({tools:initial,systemPrompt:"stable",messages:[...Array.from({length:18},(_,i)=>({role:i%2?"assistant" as const:"user" as const,content:"archived fixture notes ".repeat(42)})),{role:"user",content:"offline"}],vendorConfig:vendor,
  disclosureSessionKey:sessionKey,refreshScopedExternalTools:refresh,checkPermission:async()=>true,
  config:{maxRounds:20,contextWindowTokens:24000,reservedOutputTokens:20,safetyMarginTokens:0,compactionThreshold:.32,compactionRetainRatio:.08},
  summarizeForProfile:async()=>"## 原始任务与意图\n- 离线测试\n## 下一步\n- 复核结果",
  onCompactionLifecycle:e=>{if(e.status==="committed")epoch=e.cache!.cacheEpoch;}});
 expect(r.finalAnswer).toBe("finished");expect(refresh).toHaveBeenCalled();expect(checked).toBe(true);expect(execute).not.toHaveBeenCalled();
 const later={...newTool,id:"plugin_docs__later"};
 for(const recovery of [false,true]){
  let advertised="";
  mock.stream.mockImplementation(async({request}:{request:ChatRequest})=>{advertised=JSON.stringify(request.tools);return reply();});
  const next=await runAgentLoop({tools:[...initial,newTool,later],systemPrompt:"stable",messages:[{role:"user",content:"next"}],vendorConfig:vendor,
    disclosureSessionKey:sessionKey,...(recovery?{initialCache:{cacheEpoch:epoch+1,epochReason:"recovery" as const}}:{})});
  expect(next.finalAnswer).toBe("finished");expect(advertised).toContain(newTool.id);expect(advertised.includes(later.id)).toBe(recovery);
 }
});
it.each([[false,false],[true,false],[false,true],[true,true]] as const)("a mode override can shrink a frozen catalog, never restore an earlier receipt (progressive=%s; reenabled=%s)",async (progressive,reenabled)=>{
 const execute=vi.fn(async()=>"fixture output"),defs=tools(execute).slice(0,progressive?16:15);
 const id=defs[0].id,registry=new ToolRegistry();defs.forEach(d=>registry.register(d));
 let overrides:ToolModeOverrides={},ref="",phase=0,count=0,lastOutput="";
 const live=()=>resolveRunCapabilities({mode:"work",toolRegistry:registry,skillRegistry:{getEnabledForMode:()=>[]},activeSearchBackend:"off",toolModeOverrides:overrides}).tools;
 const permission=vi.fn(async()=>{
   if(++count===2){
     const before=overrides;overrides={[id]:{work:false}};recordCommittedToolModeRevocations(before,overrides);
     if(reenabled){const disabled=overrides;overrides={[id]:{work:true}};recordCommittedToolModeRevocations(disabled,overrides);}
   }
   return true;
 });
 mock.stream.mockImplementation(async({request}:{request:ChatRequest})=>{
   const n=phase++;
   if(progressive&&n===0)return reply("mcp_load_schema",{toolId:id},"load");
   if(progressive&&n===1)ref=result(request).schemaRef;
   const call=()=>progressive?reply("mcp_call_tool",{schemaRef:ref,args:{documentName:"x"}},"same"):reply(id,{documentName:"x"},"same");
   if(n<(progressive?3:2))return call();
   lastOutput=String(request.messages.filter(m=>m.role==="tool").at(-1)?.content);return reply();
 });
 const r=await runAgentLoop({tools:defs,systemPrompt:"stable",messages:[{role:"user",content:"Test"}],
   vendorConfig:{provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""},checkPermission:permission,executionLedger:new ExecutionLedger(),
   currentScopedExternalTools:live,toolContext:{mode:"work",userQuery:"",fileAccessLevel:"per-action",runId:"mode-revoke"}});
 expect(r.finalAnswer).toBe("finished");expect(execute).toHaveBeenCalledTimes(1);expect(lastOutput).not.toContain("fixture output");expect(lastOutput).toContain("not_executed");
});
it("rejects a reused logical call at the actual dispatcher when the registration owner changed",async()=>{
 const first=vi.fn(async()=>"old owner receipt"),second=vi.fn(async()=>"new owner receipt"),ledger=new ExecutionLedger();
 const seen:string[]=[],answers:string[]=[];
 for(const handler of [first,second]){
   const [target]=tools(handler);let round=0;
   mock.stream.mockImplementation(async({request}:{request:ChatRequest})=>{
     if(!round++)return reply(target.id,{documentName:"fixture"},"same");
     seen.push(String(request.messages.filter(m=>m.role==="tool").at(-1)?.content));return reply();
   });
   const response=await runAgentLoop({tools:[target],systemPrompt:"stable",messages:[{role:"user",content:"check"}],
      vendorConfig:{provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""},executionLedger:ledger,
      toolContext:{userQuery:"",fileAccessLevel:"per-action",runId:"same-run"},checkPermission:async()=>true});answers.push(response.finalAnswer);
 }
 expect(first).toHaveBeenCalledTimes(1);expect(second).not.toHaveBeenCalled();
 expect(seen).toHaveLength(1);expect(seen[0]).toContain("old owner receipt");expect(answers).toEqual(["finished",expect.stringMatching(/E_TOOL_EXECUTION_FAILED$/)]);expect(answers[1]).not.toContain("old owner receipt");
});
it("never treats a frontier turn-budget override as proof that a weak remote model supports disclosure",async()=>{
 let offered:string[]=[];
 mock.stream.mockImplementation(async({request}:{request:ChatRequest})=>{offered=request.tools!.map(x=>x.name);return reply();});
 const defs=tools(vi.fn());await runAgentLoop({systemPrompt:"static",messages:[{role:"user",content:"check"}],tools:defs,externalToolTier:"frontier",
   vendorConfig:{provider:"custom",model:"synthetic-small",baseUrl:"https://offline.invalid",apiKey:""}});
 expect(offered).toContain(defs[0].id);expect(offered).not.toContain("mcp_load_schema");
});
it.each(["wrong-args","revoked-during-approval","no-governor","unadvertised"] as const)("does not execute on %s",async scenario=>{
 const executed=vi.fn(async()=>"saved"), defs=tools(executed), target=defs[0];
 let alive=true; target.isExternalCurrent=()=>alive;
 const permission=vi.fn(async()=>{ if(scenario==="revoked-during-approval")alive=false; return true; });
 let wireRound=0,reference="";
 mock.stream.mockImplementation(async({request:req}:{request:ChatRequest})=>{
  if(wireRound++===0)return reply("mcp_load_schema",{toolId:target.id},"load");
  if(wireRound===2){ reference=result(req).schemaRef;
    return scenario==="unadvertised"?reply(target.id,{documentName:"blue"},"target"):
      reply("mcp_call_tool",{schemaRef:reference,args:scenario==="wrong-args"?{documentName:83}:{documentName:"blue"}},"target");}
  if(scenario==="wrong-args"){
    const error=result(req).error;expect(error.cause).toBeTruthy();
    expect(error.example.name).toBe("mcp_call_tool");expect(error.example.arguments.schemaRef).toBe(reference);
    expect(target.validateArgs!(error.example.arguments.args)).toMatchObject({valid:true});
  }
  return reply();
 });
 const done=await runAgentLoop({systemPrompt:"stable",messages:[{role:"user",content:"Archive blue"}],
  vendorConfig:{provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""},tools:defs,
  checkPermission:scenario==="no-governor"?undefined:permission,toolContext:{userQuery:"archive",runId:"guard",fileAccessLevel:"per-action"}});
 expect(done.finalAnswer).toBe("finished");expect(executed).not.toHaveBeenCalled();expect(permission).toHaveBeenCalledTimes(scenario==="revoked-during-approval"?1:0);
});
it("does not disclose a cached success or re-execute after late revoke of the same logical ID",async()=>{
 const executed=vi.fn(async()=>"already applied once"),defs=tools(executed),id=defs[0].id,ledger=new ExecutionLedger();
 let current=true,count=0,phase=0,ref="";defs[0].isExternalCurrent=()=>current;
 const approval=vi.fn(async()=>{if(++count===2)current=false;return true;});
 let lastObservation:Record<string,unknown>|undefined;
 mock.stream.mockImplementation(async({request:req}:{request:ChatRequest})=>{
  const n=phase++;if(n===0)return reply("mcp_load_schema",{toolId:id},"load");
  if(n===1)ref=result(req).schemaRef;
  if(n<3)return reply("mcp_call_tool",{schemaRef:ref,args:{documentName:"sample"}},"logical-once");
  const last=req.messages.filter(m=>m.role==="tool").at(-1)!;lastObservation=JSON.parse(String(last.content));return reply();
 });
 const run=await runAgentLoop({systemPrompt:"stable",tools:defs,executionLedger:ledger,checkPermission:approval,
   messages:[{role:"user",content:"archive"}],vendorConfig:{provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""},
   toolContext:{userQuery:"archive",runId:"fixture-revoke",fileAccessLevel:"per-action"}});
 expect(run.finalAnswer).toBe("finished");expect(executed).toHaveBeenCalledTimes(1);
 expect(lastObservation?.outcome).not.toBe("success");expect(JSON.stringify(lastObservation)).not.toContain("already applied once");
});
it.each([true,false])("search/load keep prefix frozen; real target alone is presented for approval=%s",async allow=>{
 const executed=vi.fn(async()=>"saved"),defs=tools(executed),permission=vi.fn(async()=>allow),planned:unknown[]=[];
 const executionLedger=new ExecutionLedger(),ledger=vi.spyOn(executionLedger,"execute");
 let warmed=false;
 const delegationRouting={available:()=>warmed,observeTools:()=>{warmed=true;},userScopeChanged:()=>{},capabilities:[]};
 const wires:string[]=[];let round=0;const id=defs[0].id;
 mock.stream.mockImplementation(async({request:req}:{request:ChatRequest})=>{
    wires.push(JSON.stringify([req.messages.filter(m=>m.role==="system").map(m=>m.content),req.tools]));
    const n=round++;if(n===0){expect(req.tools?.some(t=>t.name==="mcp_search_tools")).toBe(true);
      expect(req.tools?.some(t=>t.name===id)).toBe(false);return reply("mcp_search_tools",{query:"archive_0"},"search");}
    if(n===1){expect(result(req).tools[0].toolId).toBe(id);return reply("mcp_load_schema",{toolId:id},"load");}
    if(n===2){const loaded=result(req);expect(loaded.inputSchema).toEqual(defs[0].inputSchema);
      return reply("mcp_call_tool",{schemaRef:loaded.schemaRef,args:{documentName:"blue"}},"act");}
    expect(req.messages.filter(m=>m.role==="tool").at(-1)?.name).toBe("mcp_call_tool");return reply();
 });
 const done=await runAgentLoop({systemPrompt:"Frozen persona",messages:[{role:"user",content:"Archive blue"}],
   vendorConfig:{provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""},tools:defs,
   executionLedger,delegationRouting,agentExecutor:vi.fn(),checkPermission:permission,onToolsPlanned:xs=>planned.push(...xs),toolContext:{userQuery:"archive",runId:"fixture",fileAccessLevel:"per-action"}});
 expect(done.finalAnswer).toBe("finished");expect(new Set(wires).size).toBe(1);
 expect(permission.mock.calls.map(x=>(x as unknown[])[0])).toEqual([id]);expect(executed).toHaveBeenCalledTimes(allow?1:0);
 expect(ledger).toHaveBeenCalledTimes(allow?1:0);
 if(allow)expect(ledger.mock.calls[0][0]).toMatchObject({capability:id,logicalInvocationId:"fixture:act",args:{documentName:"blue"}});
 expect(planned).toContainEqual(expect.objectContaining({toolCallId:"act",toolName:id,toolSideEffect:"non_idempotent_side_effect"}));
});

it("a changed stable prompt opens a new catalog epoch but the same prompt does not admit newly eligible tools",async()=>{
 const execute=vi.fn(async()=>"never called"),initial=tools(execute),newTool={...initial[0],id:"plugin_docs__h2_new"};
 const vendor={provider:"openai",model:"gpt-6.2-astra",baseUrl:"https://offline.invalid",apiKey:""};
 const sessionKey="h2-prompt-version-catalog";
 let seen:string[]=[];
 mock.stream.mockImplementation(async({request}:{request:ChatRequest})=>{seen.push(JSON.stringify(request.tools));return reply();});
 const caches:Array<import("./types").AgentLoopCacheState>=[];
 for(const [prefix,defs] of [["old",initial],["old",[...initial,newTool]],["new",[...initial,newTool]]] as const){
   const r=await runAgentLoop({tools:[...defs],systemPrompt:prefix,messages:[{role:"user",content:"next"}],vendorConfig:vendor,
     disclosureSessionKey:sessionKey,onCheckpoint:c=>{if(c.cache)caches.push(c.cache);}});
   expect(r.finalAnswer).toBe("finished");
 }
 expect(seen).toHaveLength(3);
 expect(seen[0]).not.toContain(newTool.id);
 expect(seen[1]).not.toContain(newTool.id);
 expect(seen[2]).toContain(newTool.id);
 expect(caches.at(-1)).toEqual({cacheEpoch:2,epochReason:"prompt_version_changed"});
 expect(execute).not.toHaveBeenCalled();
});
