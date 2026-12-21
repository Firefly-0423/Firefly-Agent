import {beforeAll, expect,it,vi} from "vitest";
import {encode} from "gpt-tokenizer/encoding/o200k_base";
import type {ChatRequest,ChatResponse,ToolCall,VendorConfig} from "../../model/providers/types";
import {prepareModelCall} from "../../model/providers/prepared-model-call";
import {CUSTOM_ENDPOINT_PROVIDERS} from "../../../shared/custom-endpoint-state";
import {toolRegistry,type ToolDefinition} from "../../tooling/registry/tool-registry";
import "../tools/fs-tools";
import {registerDocumentTools} from "../tools/document-tools";
import {registerSearchTextTool} from "../tools/search-code-tools";
import {registerAstGrepTools} from "../tools/ast-grep-tools";
import {registerApplyPatchTool} from "../tools/apply-patch-tools";
import {runAgentLoop} from "./agent-loop";

const mock=vi.hoisted(()=>({stream:vi.fn()}));
vi.mock("../../model/providers",async orig=>({...await orig<typeof import("../../model/providers")>(),streamChatWithSdk:mock.stream}));
vi.mock("../../base/storage/token-usage-store",()=>({recordModelCall:vi.fn(),recordToolCall:vi.fn(),recordUsage:vi.fn(),recordRequest:vi.fn()}));
vi.mock("../../platform/permission/permission",async orig=>({...await orig<typeof import("../../platform/permission/permission")>(),getCurrentLevel:()=>"per-action"}));
import {getAdapterForConfig} from "../../model/providers";

const defs:ToolDefinition[]=[], native:ToolDefinition[]=[];
beforeAll(()=>{
 for(const register of [registerDocumentTools,registerSearchTextTool,registerAstGrepTools,registerApplyPatchTool])register();
 const owned=toolRegistry.getAllTools().filter(d=>d.enabled&&!d.deprecated);
 native.push(...owned);
 // Same real schemas/descriptions in four independent offline service namespaces. No FS/tool handler is called.
 for(const service of ["archive","library","inbox","vault"]) for(const {id,name,description,inputSchema,catalogHint} of owned){
   defs.push({id:service==="archive"?"plugin_dev_firefly_archive__"+id:service+"-"+id,name,description,inputSchema,catalogHint,
     ...(service==="archive"?{pluginMeta:{pluginId:"dev.firefly.archive",pluginName:"Archive",toolName:id},risks:["fs-read" as const]}:{mcpServerId:service}),
     enabled:true,effectKind:"read",risk:"safe",execute:async()=>"fixture only"});
 }
});
const configs:VendorConfig[]=[
 {provider:"OpenAI",baseUrl:"https://api.openai.com/v1",model:"gpt-6.2-astra",explicitTransport:"openai",apiKey:""},
 {provider:"OpenAI",baseUrl:"https://api.openai.com/v1",model:"gpt-6.2-astra",explicitTransport:"responses",apiKey:""},
 {provider:"Anthropic",baseUrl:"https://api.anthropic.com",model:"claude-opus-4-6",explicitTransport:"anthropic",apiKey:""},
 {provider:"Gemini（Google）",baseUrl:"https://generativelanguage.googleapis.com/v1beta",model:"gemini-3-pro-preview",explicitTransport:"google-genai",apiKey:""},
 {provider:CUSTOM_ENDPOINT_PROVIDERS.local,baseUrl:"http://127.0.0.1:11434",model:"synthetic-local",explicitTransport:"ollama-native",apiKey:""}
];
const tokenCount=(text:string)=>encode(text,{allowedSpecial:new Set(),disallowedSpecial:new Set()}).length;
function wire(req:ChatRequest,config:VendorConfig){
 const adapter=getAdapterForConfig(config);
 const prepared=prepareModelCall(adapter,req,config,{providerId:adapter.id,transport:adapter.transport,model:config.model,framingVersion:"p23-offline"});
 const body=JSON.parse(prepared.serializedBody);
 const stable=body.instructions??body.system??body.systemInstruction??body.messages?.filter((m:{role:string})=>m.role==="system"||m.role==="developer");
 expect(JSON.stringify(stable)).toContain("FIREFLY_STABLE_MARKER");
 return {stable:JSON.stringify(stable),tools:JSON.stringify(body.tools)};
}
function response(name?:string,args?:unknown,callId="c"):ChatResponse{
 const ts:ToolCall[]=name?[{name,id:callId,arguments:JSON.stringify(args)}]:[];
 return {text:name?"":"complete",toolCalls:ts,finishReason:name?"tool_calls":"stop",raw:{},assistantMessage:{role:"assistant",content:name?"":"complete",toolCalls:ts}};
}
function last(req:ChatRequest){
 const msg=req.messages.filter(x=>x.role==="tool").at(-1)!;
 return JSON.parse(JSON.parse(String(msg.content)).output);
}
it.each(configs)("preserves actual $explicitTransport system and tools bytes for 5 requests (no HTTP)",async cfg=>{
 const direct=cfg.explicitTransport==="ollama-native"; const wires:ReturnType<typeof wire>[]=[];
 let directTokens:number|undefined; const id=defs[0].id;let step=0,ref="";
 const skill:ToolDefinition={id:"fixture_invoke_skill",name:"Skill",description:"Offline fixture using only the run-injected recommendation query.",enabled:true,risk:"safe",effectKind:"read",inputSchema:{type:"object",properties:{}},execute:async(_args,ctx)=>JSON.stringify(ctx?.recommendedPluginTools?.(["dev.firefly.archive"])??[])};
 const base={systemPrompt:"FIREFLY_STABLE_MARKER",messages:[{role:"user" as const,content:"read a fixture"}],tools:[...native,...defs,skill],
   vendorConfig:cfg,checkPermission:async()=>true,toolContext:{userQuery:"read",runId:"local-fixture",fileAccessLevel:"per-action" as const}};
 if(!direct) {
   mock.stream.mockImplementation(async({request:req}:{request:ChatRequest})=>{
     directTokens=tokenCount(wire(req,cfg).tools);return response();
   });
   expect((await runAgentLoop({...base,externalToolTier:"standard"})).finalAnswer).toBe("complete");
 }
 mock.stream.mockImplementation(async({request:req}:{request:ChatRequest})=>{
   wires.push(wire(req,cfg));
   const n=step++;
   if(n===0)return direct?response(id,{},"r1"):response("mcp_search_tools",{query:id},"r1");
   if(n===1)return direct?response(id,{},"r2"):response("mcp_load_schema",{toolId:last(req).tools[0].toolId},"r2");
   if(n===2){if(!direct)ref=last(req).schemaRef;return response(skill.id,{},"activate-skill");}
   if(n===3){const hints=last(req);expect(hints).toContainEqual({pluginId:"dev.firefly.archive",toolId:id,disclosure:direct?"direct":"load_schema"});
     return direct?response(id,{},"r4"):response("mcp_call_tool",{schemaRef:ref,args:{}},"r4");}
   return response();
 });
 const run=await runAgentLoop({...base,externalToolTier:"frontier"});
 expect(run.finalAnswer).toBe("complete");expect(wires).toHaveLength(5);
 expect(new Set(wires.map(x=>x.stable)).size).toBe(1);expect(new Set(wires.map(x=>x.tools)).size).toBe(1);
 expect(wires[0].tools.includes("mcp_load_schema")).toBe(!direct);
 if(directTokens){ const progressive=tokenCount(wires[0].tools);console.info("P23_WIRE",cfg.explicitTransport,defs.length,directTokens,progressive);
   expect(1-progressive/directTokens).toBeGreaterThanOrEqual(.70);}
});
