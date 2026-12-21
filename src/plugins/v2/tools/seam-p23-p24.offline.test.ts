import {mkdtempSync,mkdirSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {expect,it,vi} from "vitest";
import type {ChatMessage,ChatRequest,ChatResponse,VendorConfig} from "../../../main/model/providers/types";
import {CUSTOM_ENDPOINT_PROVIDERS} from "../../../shared/custom-endpoint-state";
import {getAdapterForConfig} from "../../../main/model/providers";
import {prepareModelCall} from "../../../main/model/providers/prepared-model-call";
import {composePromptLayers} from "../../../main/model/prompt/prompt-layers";
import {frameSkillText,skillTokens} from "../../../main/model/prompt/skill-budget";
import {createPluginStateStore} from "../state/plugin-state-store";
import {createPluginToolService} from "./tool-service";
import type {PluginToolExecuteHost} from "./types";
import type {PluginManifestV1} from "../../../shared/plugin-manifest";
import {ToolRegistry,toolRegistry,type ToolDefinition} from "../../../main/tooling/registry/tool-registry";
import {skillRegistry} from "../../../main/knowledge/skills/skill-registry";
import {scanSkills} from "../../../main/knowledge/skills/skill-scanner";
import {registerSkillTools} from "../../../main/knowledge/skills/skill-tools";
import {resolveRecommendedSkillIds} from "../../../main/knowledge/skills/skill-recommendations";
import {runAgentLoop} from "../../../main/agent/loop/agent-loop";
import {loadGeneralSettings,saveGeneralSettings} from "../../../main/platform/settings/settings-facade";
import {createGovernanceEngine} from "../../../main/agent/governance/governance-engine";
import {ExecutionLedger} from "../../../main/agent/loop/execution-ledger";
import type {AgentLoopToolLifecycleEvent} from "../../../main/agent/loop/types";
const fake=vi.hoisted(()=>({stream:vi.fn(),settingsPath:""}));
vi.mock("../../../main/base/storage/settings-store",async original=>({...await original<typeof import("../../../main/base/storage/settings-store")>(),getGeneralSettingsPath:()=>{if(!fake.settingsPath)throw Error("NO_SEAM_SETTINGS_FIXTURE");return fake.settingsPath;}}));
vi.mock("../../../main/model/providers",async o=>({...await o<typeof import("../../../main/model/providers")>(),streamChatWithSdk:fake.stream}));
vi.mock("../../../main/base/storage/token-usage-store",()=>({recordModelCall:vi.fn(),recordToolCall:vi.fn(),recordUsage:vi.fn(),recordRequest:vi.fn(),recordSkillUse:vi.fn()}));
vi.mock("../../../main/platform/permission/permission",async o=>({...await o<typeof import("../../../main/platform/permission/permission")>(),getCurrentLevel:()=>"per-action"}));
const cfgs:VendorConfig[]=[
 {provider:"OpenAI",baseUrl:"https://api.openai.com/v1",model:"gpt-6.2-astra",explicitTransport:"openai",apiKey:""},
 {provider:"OpenAI",baseUrl:"https://api.openai.com/v1",model:"gpt-6.2-astra",explicitTransport:"responses",apiKey:""},
 {provider:"Anthropic",baseUrl:"https://api.anthropic.com",model:"claude-opus-4-6",explicitTransport:"anthropic",apiKey:""},
 {provider:"Gemini（Google）",baseUrl:"https://generativelanguage.googleapis.com/v1beta",model:"gemini-3-pro-preview",explicitTransport:"google-genai",apiKey:""},
 {provider:CUSTOM_ENDPOINT_PROVIDERS.local,baseUrl:"http://127.0.0.1:11434",model:"synthetic-local",explicitTransport:"ollama-native",apiKey:""}
];
function answer(name?:string,args?:unknown,id="done"):ChatResponse {
 const toolCalls=name?[{name,id,arguments:JSON.stringify(args)}]:[];return {toolCalls,text:name?"":"complete",raw:{},finishReason:name?"tool_calls":"stop",assistantMessage:{role:"assistant",content:name?"":"complete",toolCalls}};
}
const leafStrings=(v:unknown):string[]=>typeof v==="string"?[v]:v&&typeof v==="object"?Object.values(v).flatMap(leafStrings):[];
const callSchema={type:"object",additionalProperties:false,properties:{label:{type:"string",minLength:2}},required:["label"]};
const label="benign-fixture",pluginId="dev.firefly.seam",seed="seam-seed",other="seam-reverse-only";
function fixture(unknown=false, readModes=()=>({})){
 const dir=mkdtempSync(path.join(tmpdir(),"firefly-frozen-seam-")),skroot=path.join(dir,"skills");mkdirSync(skroot);
 for(const slug of [seed,other]){const d=path.join(skroot,slug);mkdirSync(d);writeFileSync(path.join(d,"SKILL.md"),"---\nname: "+slug+"\ndescription: local fixture\n"+(slug===seed?"recommendedPlugins: ["+pluginId+", dev.other.uninstalled]\n":"")+"---\nLocal fixture.");}
 for(const sk of scanSkills(skroot,"user"))skillRegistry.register(sk);
 registerSkillTools();const invoke=toolRegistry.getById("invoke_skill")!;
 const manifest:PluginManifestV1={schemaVersion:1,id:pluginId,name:"Fixture",version:"1.0.0",sdk:"^1.2.0",main:"unused.cjs",recommendedSkills:[other,"not-installed"],tools:[{name:"record",title:"Record",risk:["network"],modes:["work"]}]};
 const stored=createPluginStateStore({stateFile:path.join(dir,"plugin-state.json")});
 // Only the explicit fixture setup installs/enables anything; no package, child process or network is launched.
 stored.install({manifest,origin:"local",sourceKind:"local-folder",installDir:dir,enabled:false,grantedPermissions:[]});
 expect(stored.isEnabled(pluginId)).toBe(false);stored.enable(pluginId);stored.grantPermission(pluginId,"record");
 const initial=stored.get(pluginId)!;expect(initial.enabled).toBe(true);expect(stored.isToolGranted(pluginId,"record")).toBe(true);
 const registry=new ToolRegistry(), svc=createPluginToolService({registry,canExecute:(id,n)=>stored.isToolGranted(id,n),readToolModeOverrides:readModes,resolveRecommendedSkills:(ids,ctx)=>resolveRecommendedSkillIds(skillRegistry,ids,ctx,{})});
 const host=vi.fn(async()=>unknown?{status:"unknown",reason:"offline fixture unsettled"}:{status:"succeeded",output:"SEAM_OWNER_OK"});
 const registered=svc.registerTool({manifest:initial.manifest,registration:{name:"record",description:"Offline fixture",parameters:callSchema},host:{call:host} as unknown as PluginToolExecuteHost});
 const id=registered.toolId, real=registry.getById(id)!;
 const fillers:ToolDefinition[]=Array.from({length:15},(_,i)=>({id:"seam_extra_"+i,mcpServerId:"dry",name:"dry",description:"fixture",enabled:true,effectKind:"read",risk:"safe",inputSchema:{type:"object",properties:{}},execute:async()=>{throw Error("unused fixture");}}));
 const tools=[invoke,real,...fillers];return {id,tools,stored,initial,host,dispose:()=>{for(const t of [seed,other])skillRegistry.unregister(t);}};
}
it.each(cfgs)("combined frozen loop: $explicitTransport near-limit forward discovery, reverse live suffix, real grant/ledger and revocation",async cfg=>{
 const f=fixture();const direct=cfg.explicitTransport==="ollama-native",rows:Array<{sys:string;tools:string;max:number;phase:string}>=[];
 const baseCatalog=" c".repeat(23800);const prefix="SEAM_STABLE_RULE\n"+frameSkillText("catalog",baseCatalog);
 const runId="seam-"+cfg.explicitTransport, ledger=new ExecutionLedger();const led=vi.spyOn(ledger,"execute");
 let savedReceiptHistory:ChatMessage[]=[];const events:AgentLoopToolLifecycleEvent[]=[];let phase="start",ref="",allow=false,failure:unknown;
 const answerCard=vi.fn((id:string)=>id==="invoke_skill" || (id===f.id && allow));
 const governance=createGovernanceEngine({getCurrentLevel:()=>"per-action",requestApprovalFn:async c=>answerCard(c.toolId),checkPermissionFn:async c=>({allowed:answerCard(c.toolId)})});
 const ctx={runId,conversationId:runId,userQuery:"offline",mode:"work" as const,fileAccessLevel:"per-action" as const,allowedSkillIds:new Set([seed,other])};
 const permit=vi.fn(async(id:string,args:Record<string,unknown>)=>governance.authorize({runId,fileAccessLevel:"per-action",tool:f.tools.find(t=>t.id===id)!,args,toolContext:ctx,approvals:"prompt"}));
 const target=(rid:string,args:unknown={label})=>direct?answer(f.id,args,rid):answer("mcp_call_tool",{schemaRef:ref,args},rid);
 const adapter=getAdapterForConfig(cfg);
 fake.stream.mockImplementation(async({request:req}:{request:ChatRequest})=>{
  try{
   const w=JSON.parse(prepareModelCall(adapter,req,cfg,{providerId:adapter.id,transport:adapter.transport,model:cfg.model,framingVersion:"seam-frozen"},{persistDiagnostics:false}).serializedBody);
   const system=w.instructions??w.system??w.systemInstruction??w.messages.filter((m:ChatMessage)=>m.role==="system"||m.role==="developer");
   const sys=JSON.stringify(system),wt=JSON.stringify(w.tools),all=leafStrings(w);const draft=all.filter(v=>v.startsWith("<runtime_context>")).join("\n");
   const toolMessages=req.messages.filter(m=>m.role==="tool");const last=toolMessages.at(-1);
   const obs=last?JSON.parse(String(last.content)):{},out=typeof obs.output==="string"?obs.output:"";
   const actualSkill=all.filter(v=>v.startsWith('{"') && v.includes("已加载 skill") && !v.includes("runtime_context"));
   const googleSkill=cfg.explicitTransport==="google-genai"?w.contents.flatMap((c:any)=>c.parts).map((p:any)=>p.functionResponse).filter((x:any)=>x?.name==="invoke_skill").map((x:any)=>JSON.stringify(x.response)):[];
   const charged=skillTokens(baseCatalog)+skillTokens(draft)+(cfg.explicitTransport==="google-genai"?googleSkill:actualSkill).reduce((n:number,v:string)=>n+skillTokens(v),0);
   rows.push({sys,tools:wt,max:charged,phase});
   expect(charged).toBeLessThanOrEqual(25000);expect(sys).toContain("SEAM_STABLE_RULE");expect(sys).toContain(baseCatalog);expect(sys).not.toContain(other);
   if(phase==="start"){expect(draft).not.toContain(other);expect(req.tools!.some(t=>t.name==="mcp_load_schema")).toBe(!direct);
    expect(req.tools!.some(t=>t.name===f.id)).toBe(direct);phase="skill";return answer("invoke_skill",{skill_id:seed},"s");}
   if(phase==="skill"){expect(obs.outcome).toBe("success");expect(out).toContain(direct?f.id:"mcp_load_schema: "+f.id);expect(out).not.toContain("dev.other.uninstalled");
    expect(all.some(s=>s.includes(f.id)&&s.includes("仅发现"))).toBe(true);expect(f.host).not.toHaveBeenCalled();expect(f.stored.get(pluginId)).toEqual(f.initial);
    if(!direct){phase="load";return answer("mcp_load_schema",{toolId:f.id},"schema");}phase="invalid";return target("bad",{label:3});}
   if(phase==="load"){const loaded=JSON.parse(out);expect(loaded.inputSchema).toEqual(callSchema);expect(loaded.toolId).toBe(f.id);ref=loaded.schemaRef;phase="invalid";return target("bad",{label:3});}
   if(phase==="invalid"){expect(obs.outcome).not.toBe("success");expect(f.host).not.toHaveBeenCalled();expect(permit.mock.calls.filter(x=>x[0]===f.id)).toHaveLength(0);phase="denied";return target("denied");}
   if(phase==="denied"){expect(obs.outcome).not.toBe("success");expect(draft).not.toContain(other);expect(f.host).not.toHaveBeenCalled();allow=true;phase="success";return target("logical");}
   if(phase==="success"){expect(obs.outcome).toBe("success");expect(draft).toContain(other);expect(wt).not.toContain(other);expect(draft).not.toContain("not-installed");
    expect(last?.name).toBe(direct?f.id:"mcp_call_tool");expect(f.host).toHaveBeenCalledTimes(1);phase="duplicate";return target("logical");}
   if(phase==="duplicate"){expect(obs.outcome).toBe("success");expect(draft).toContain(other);expect(f.host).toHaveBeenCalledTimes(1);
    const currentHints=()=>composePromptLayers({stablePrefix:"fixture"},savedReceiptHistory).messages.filter(m=>String(m.content).startsWith("<runtime_context>")).map(m=>m.content).join("");
    expect(currentHints()).toContain(other);f.stored.revokePermission(pluginId,"record");expect(currentHints()).not.toContain(other);phase="revoked";return target("logical");}
   expect(phase).toBe("revoked");expect(obs.outcome).not.toBe("success");expect(draft).not.toContain(other);expect(String(last?.content)).not.toContain("SEAM_OWNER_OK");phase="end";return answer();
  }catch(e){failure=e;throw e;}
 });
 try{
  const r=await runAgentLoop({runId,systemPrompt:prefix,promptLayers:{stablePrefix:prefix},messages:[{role:"user",content:"Offline exercise"}],tools:f.tools,vendorConfig:cfg,
   externalToolTier:"frontier",onToolLifecycle:e=>events.push(e),executionLedger:ledger,checkPermission:permit,
   onCheckpoint:c=>{if(c.messages.at(-1)?.role==="tool"&&c.messages.at(-1)?.toolCallId==="logical")savedReceiptHistory=[...c.messages];},
   toolContext:ctx,
   config:{maxRounds:14,contextWindowTokens:190000,compactionThreshold:.95}});
  if(failure)throw failure;expect(r.finalAnswer).toBe("complete");expect(phase).toBe("end");
  expect(new Set(rows.map(v=>v.tools)).size).toBe(1);expect(new Set(rows.map(v=>v.sys)).size).toBe(1);
  expect(rows.length).toBe(direct?7:8);expect(f.host).toHaveBeenCalledTimes(1);
  expect(answerCard.mock.calls.filter(([id])=>id===f.id).length).toBeGreaterThanOrEqual(2);
  expect(answerCard.mock.calls.some(([id])=>id==="mcp_call_tool"||id==="mcp_load_schema")).toBe(false);
  expect(led.mock.calls.map(x=>x[0])).toContainEqual(expect.objectContaining({capability:f.id,logicalInvocationId:runId+":logical",args:{label},ownerGeneration:expect.any(String)}));
  expect(events).toContainEqual(expect.objectContaining({toolName:f.id,toolCallId:"logical",status:"committed",externalTargetFingerprint:expect.stringMatching(/^sha256:/)}));
  expect(f.stored.list()).toHaveLength(1);expect(f.stored.isToolGranted(pluginId,"record")).toBe(false);
  console.info("SEAM_WIRE",cfg.explicitTransport,rows.length,Math.max(...rows.map(v=>v.max)));
 }finally{f.dispose();}
});

it("an unknown genuine plugin receipt never mints a Skill hint; same-arguments replay blocks before approval/RPC even under a new provider call ID",async()=>{
 const f=fixture(true),cfg=cfgs[0],runId="unknown-fixture",ledger=new ExecutionLedger();let n=0,ref="",failure:unknown;
 const permit=vi.fn(async(id:string)=>id===f.id),events:AgentLoopToolLifecycleEvent[]=[];
 fake.stream.mockImplementation(async({request}:{request:ChatRequest})=>{
  try{
   const step=n++;const adapter=getAdapterForConfig(cfg);const wire=prepareModelCall(adapter,request,cfg,{providerId:adapter.id,transport:adapter.transport,model:cfg.model,framingVersion:"seam-unknown"},{persistDiagnostics:false}).serializedBody;
   expect(wire).not.toContain(other);
   const record=request.messages.filter(m=>m.role==="tool").at(-1), obs=record?JSON.parse(String(record.content)):{};
   if(step===0)return answer("mcp_load_schema",{toolId:f.id},"schema");
   if(step===1)ref=JSON.parse(obs.output).schemaRef;
   if(step===2){expect(obs.outcome).toBe("unknown");expect(record?.name).toBe("mcp_call_tool");}
   if(step===1||step===2)return answer("mcp_call_tool",{schemaRef:ref,args:{label}},"attempt-"+step);
   expect(obs.outcome).toBe("not_executed");expect(obs.category).toBe("runtime_safety");return answer();
  }catch(e){failure=e;throw e;}
 });
 try{const result=await runAgentLoop({runId,systemPrompt:"fixture",messages:[{role:"user",content:"fixture"}],tools:f.tools,vendorConfig:cfg,
   externalToolTier:"frontier",executionLedger:ledger,checkPermission:permit,onToolLifecycle:e=>events.push(e),
   toolContext:{runId,conversationId:runId,mode:"work",userQuery:"fixture",fileAccessLevel:"per-action",allowedSkillIds:new Set([seed,other])}});
  if(failure)throw failure;expect(result.finalAnswer).toBe("complete");expect(permit.mock.calls).toEqual([[f.id,{label},undefined,{toolCallId:"attempt-1"}]]);expect(f.host).toHaveBeenCalledTimes(1);
  expect(result.finalState.uncertainEffects).toEqual([expect.objectContaining({id:runId+":attempt-1",toolName:f.id,fingerprint:expect.stringMatching(/^sha256:/)})]);
  expect(JSON.stringify(result.finalState.uncertainEffects)).not.toContain(label);
  expect(events).toContainEqual(expect.objectContaining({toolName:f.id,toolCallId:"attempt-1",status:"unknown",externalTargetFingerprint:result.finalState.uncertainEffects[0].fingerprint}));
  expect(f.stored.get(pluginId)).toEqual(f.initial);
 }finally{f.dispose();}
});

it.each(["after-commit","during-commit"] as const)("durable Work off/on never revives the old recommendation or ref (%s); a newly authorized epoch can recommend",async when=>{
 if(!fake.settingsPath)fake.settingsPath=path.join(mkdtempSync(path.join(tmpdir(),"seam-mode-store-")),"general.json");
 const f=fixture(false,()=>loadGeneralSettings().toolModeOverrides),cfg=cfgs[0];
 const setWork=(value:boolean)=>saveGeneralSettings({toolModeOverrides:{...loadGeneralSettings().toolModeOverrides,[f.id]:{work:value}}});
 const cycle=()=>{setWork(false);setWork(true);}; // Two real persisted settings events. No hint, reference or registry query in between.
 setWork(true);const permit=vi.fn(async(id:string)=>id===f.id);let old:ChatMessage[]=[];
 const show=(history:ChatMessage[])=>composePromptLayers({stablePrefix:"fixed"},history).messages.filter(m=>String(m.content).startsWith("<runtime_context>")).map(m=>m.content).join("");
 const adapter=getAdapterForConfig(cfg);let firstRef="";
 try{for(const fresh of [false,true]){
   const events:ChatMessage[][]=[];const toolsRows:string[]=[],systems:string[]=[];let ref="",step=0,issue:unknown,cycled=false;
   fake.stream.mockImplementation(async({request}:{request:ChatRequest})=>{try{
     const w=JSON.parse(prepareModelCall(adapter,request,cfg,{providerId:adapter.id,model:cfg.model,transport:adapter.transport,framingVersion:"seam-generation"},{persistDiagnostics:false}).serializedBody);
     toolsRows.push(JSON.stringify(w.tools));systems.push(JSON.stringify(w.messages.filter((m:ChatMessage)=>m.role==="system"||m.role==="developer")));
     const n=step++,pair=request.messages.filter(m=>m.role==="tool").at(-1),o=pair?JSON.parse(String(pair.content)):{};
     if(n===0)return answer("mcp_load_schema",{toolId:f.id},"load");
     if(n===1){ref=JSON.parse(o.output).schemaRef;if(fresh)expect(ref).not.toBe(firstRef);else firstRef=ref;return answer("mcp_call_tool",{schemaRef:ref,args:{label}},"success");}
     if(n===2){
       const history=events.at(-1)!;expect(o.outcome).toBe("success");
       if(fresh){expect(show(history)).toContain(other);expect(show(old)).not.toContain(other);return answer();}
       old=history;
       if(when==="after-commit"){expect(show(old)).toContain(other);cycle();cycled=true;}
       expect(cycled).toBe(true);expect(show(old)).not.toContain(other);
       return answer("mcp_call_tool",{schemaRef:ref,args:{label}},"same-epoch-retry");
     }
     expect(o.outcome).toBe("not_executed");expect(String(o.output)).toContain("schema_reference_invalid");return answer();
   }catch(e){issue=e;throw e;}});
   const runId="mode-"+when+(fresh?"-new":"-old");
   const result=await runAgentLoop({runId,systemPrompt:"SEAM_STABLE_RULE",messages:[{role:"user",content:"offline fixture"}],tools:f.tools,vendorConfig:cfg,
     externalToolTier:"frontier",checkPermission:permit,toolContext:{runId,conversationId:runId,mode:"work",userQuery:"fixture",fileAccessLevel:"per-action",allowedSkillIds:new Set([seed,other])},
     transcriptSink:{appendAssistant:async()=>"local-assistant",appendToolResult:async input=>{if(!fresh&&when==="during-commit"&&input.message.toolCallId==="success"){
       await Promise.resolve();cycle();cycled=true;
     }},closeInterruption:async()=>{}} as NonNullable<import("../../../main/agent/loop/types").AgentLoopInput["transcriptSink"]>,
     onCheckpoint:c=>{if(c.messages.at(-1)?.role==="tool"&&c.messages.at(-1)?.toolCallId==="success")events.push([...c.messages]);}});
   if(issue)throw issue;expect(result.finalAnswer).toBe("complete");expect(new Set(toolsRows).size).toBe(1);expect(new Set(systems).size).toBe(1);
   expect(f.host).toHaveBeenCalledTimes(fresh?2:1);
 }}finally{f.dispose();}
});
