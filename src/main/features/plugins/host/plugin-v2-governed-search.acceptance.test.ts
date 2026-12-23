import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest";
import { createRpcEndpoint } from "../../../../shared/plugin-rpc";
import { PLUGIN_TO_HOST_METHODS as P } from "../../../../shared/plugin-protocol";
import type { ModelSettings } from "../../../model/config/model-settings";
import { createAgentRuntime, type AgentRuntimeDeps } from "../../../agent/runtime/agent-runtime";
import { createPluginV2HostController } from "./plugin-v2-services";
import { toolRegistry } from "../../../tooling/registry/tool-registry";
import { registerSearchTextTool } from "../../../agent/tools/search-code-tools";

const env = vi.hoisted(() => ({ root: "" }));
vi.mock("electron", () => ({ app: { getPath: () => env.root, isPackaged: false } }));
vi.mock("../../../platform/permission/permission", async actual => ({
  ...await actual<typeof import("../../../platform/permission/permission")>(), getCurrentLevel: () => "read-only",
}));
import { initializeStorageContext } from "../../../base/storage/storage-context";
import { resolveRuntimeProfile } from "../../../base/identity/runtime-profile";
const stateRoot=fs.mkdtempSync(path.join(os.tmpdir(),"ff-direct-profile-"));
beforeAll(() => {
  initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+stateRoot],env:{},isPackaged:false,productionAppData:stateRoot+"-unopened"}));
  registerSearchTextTool();
});
afterAll(()=>{if(path.dirname(stateRoot)===path.resolve(os.tmpdir()) && path.basename(stateRoot).startsWith("ff-direct-profile-"))fs.rmSync(stateRoot,{recursive:true,force:true});});
afterEach(() => { vi.unstubAllGlobals(); });
const firstMarker="calendar cobalt Tuesday", secondMarker="harbor Thursday";
type Scenario = "first"|"next"|"503"|"unsupported"|"ordinary-unsupported"|"denied";
async function capture(mode:"work"|"code", scenario:Scenario) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"ff-direct-calendar-")); env.root=root;
  const workspace=path.join(root,"calendar"), sessionId="calendar-session", pluginId="dev.fixture.calendar";
  fs.mkdirSync(workspace); fs.writeFileSync(path.join(workspace,"week.md"), firstMarker);
  fs.writeFileSync(path.join(workspace,"harbor.md"), secondMarker);
  const binding={workspaceRoot:workspace,displayName:"Calendar",boundAt:17};
  const session={id:sessionId,title:"Calendar",mode,messages:[],createdAt:1,updatedAt:1,workspaceBinding:binding};
  const profile={id:"calendar",provider:"OpenRouter",model:"offline-calendar",baseUrl:"https://direct-calendar.fixture.invalid/v1",
    apiKey:"test-only-calendar",explicitTransport:"openai" as const,contextWindowTokens:128000};
  const settings={...profile,modelProfiles:[profile],defaultModelProfileId:profile.id,chatRequestTimeoutSec:5} as ModelSettings;
  const openRun=vi.fn(async()=>{throw Error("desktop memory is not the plugin run owner");});
  const runtime=createAgentRuntime({loadModelSettings:()=>settings,loadGeneralSettings:()=>({}),loadUserProfile:()=>({}),
    toolRegistry,skillRegistry:{getEnabled:()=>[],getEnabledForMode:()=>[],getBody:()=>null},
    getStickerEmbeddingIndex:()=>undefined,getEmbeddingProvider:()=>undefined,socialContextScheduler:{schedule:vi.fn()},
    chatsStore:{getSessionKind:(id:string)=>id===sessionId?{mode}:null,getWorkspaceBinding:(id:string)=>id===sessionId?binding:undefined},
    socialAtomStore:{listActive:()=>[]},buildPluginPromptContext:async()=>"",publishPluginHostEvent:async()=>{},defaultMemory:{openRun}
  } as unknown as AgentRuntimeDeps);
  const controller=createPluginV2HostController({dataRoot:root,stateFile:path.join(root,"plugin.json"),scheduleStateFile:path.join(root,"schedule.json"),
    schedulerStore:{list:()=>[],get:()=>undefined,add:vi.fn(),update:vi.fn(),remove:vi.fn(),listHistory:()=>[]} as never,
    llmClient:{chatNonStream:vi.fn()},buildRunOptions:runtime.buildOptions,loadModelSettings:()=>settings,loadGeneralSettings:()=>({}),
    listSessions:()=>[session],getSession:id=>id===sessionId?session:undefined,getActiveChatTarget:()=>({sessionId,mode}),
    confirmFirstUse:async()=>true,createHostManager:()=>({start:vi.fn(),stop:vi.fn(),status:()=>"stopped",call:vi.fn(),onStatusChange:()=>()=>{}}) as never});
  controller.installPlugin({schemaVersion:1,id:pluginId,name:"Calendar fixture",version:"1.0.0",main:"index.js",permissions:["model.run","workspace.read"]});
  controller.stateStore.enable(pluginId,{grantedPermissions:scenario==="denied"?[]:["model.run","workspace.read"]});
  let toHost=(_f:unknown)=>{},toPlugin=(_f:unknown)=>{};
  const host=createRpcEndpoint({post:f=>toPlugin(f),onFrame:f=>{toHost=f;return()=>{};}});
  const peer=createRpcEndpoint({post:f=>toHost(f),onFrame:f=>{toPlugin=f;return()=>{};}});
  const unbind=controller.hostServices.configureRpc(pluginId,host);
  const frames:Array<{messages:Array<{role:string;content:unknown}>;tools?:unknown[];stream?:boolean}>=[];
  vi.stubGlobal("fetch",async (request:Request|string|URL,init?:RequestInit)=>{
    const r=request instanceof Request?request:new Request(request,init);
    expect(new URL(r.url).hostname).toBe("direct-calendar.fixture.invalid");
    const body=await r.json(); frames.push(body); const n=frames.length;
    if(n>4)throw Error("unexpected extra calendar model request");
    if(n===(scenario==="ordinary-unsupported"?1:2)){
      if(scenario==="503")return Response.json({error:{message:"fixture busy"}},{status:503});
      if(scenario==="unsupported"||scenario==="ordinary-unsupported")return Response.json({error:{message:"stream is not supported on this model"}},{status:400});
    }
    const query=n===1?"cobalt":n===2&&scenario==="next"?"harbor":undefined;
    const delta=query?{role:"assistant",tool_calls:[{index:0,id:"calendar-"+n,type:"function",function:{name:"search_text",arguments:JSON.stringify({query,response_format:"concise"})}}]}:{role:"assistant",content:"Calendar complete."};
    const end=query?"tool_calls":"stop";
    if(!body.stream)return Response.json({choices:[{index:0,message:delta,finish_reason:end}]});
    return new Response([{choices:[{index:0,delta,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:end}]}]
      .map(v=>"data: "+JSON.stringify(v)+"\n\n").join("")+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
  });
  try {
    const events:unknown[]=[]; let failure:unknown;
    try { for await(const e of peer.stream(P.modelRun,{mode,sessionId,objective:"Look up the calendar.",allowPartners:false}))events.push(e); }
    catch(e){failure=e;}
    expect(openRun).not.toHaveBeenCalled();
    return {frames,events,failure};
  } finally {
    unbind();host.close();peer.close();controller.dispose();
    if(path.dirname(root)!==path.resolve(os.tmpdir())||!path.basename(root).startsWith("ff-direct-calendar-"))throw Error("unexpected fixture root");
    fs.rmSync(root,{recursive:true,force:true});
  }
}
const texts=(q:{messages:Array<{role:string;content:unknown}>})=>JSON.stringify(q.messages.filter(m=>m.role==="tool"));
it.each(["work","code"] as const)("governed direct %s sends the lawful first host observation with its time",async mode=>{
  const r=await capture(mode,"first");expect(r.failure).toBeUndefined();expect(r.frames).toHaveLength(2);
  expect(r.events).toContainEqual(expect.objectContaining({type:"tool.completed",tool:"search_text",status:"succeeded"}));
  expect(texts(r.frames[1])).toContain(firstMarker);
  expect(texts(r.frames[1])).toMatch(/Observed during this search; not a live filesystem assertion\. \d{4}-\d{2}-\d{2}T/);
});
it("governed direct sends each newly searched result only on its continuation",async()=>{
  const r=await capture("code","next");expect(r.failure).toBeUndefined();expect(r.frames).toHaveLength(3);
  expect(texts(r.frames[1])).toContain(firstMarker);
  expect(texts(r.frames[2])).toContain(secondMarker);
  expect(texts(r.frames[2])).toContain("RETRIEVAL_RESULT_UNAVAILABLE");
  expect(JSON.stringify(r.frames[2].messages)).not.toContain(firstMarker);
});
it.each(["503","unsupported"] as const)("governed direct does not automatically call again after an observed %s",async scenario=>{
  const r=await capture("work",scenario);
  expect(texts(r.frames[1])).toContain(firstMarker);
  expect(r.events).toContainEqual(expect.objectContaining({type:"tool.completed",tool:"search_text",status:"succeeded"}));
  expect(r.frames).toHaveLength(2);
  expect(r.events).not.toContainEqual(expect.objectContaining({type:"run.result",result:expect.objectContaining({reply:"Calendar complete."})}));
});
it("governed direct preserves normal unsupported-stream fallback with no observation",async()=>{
  const r=await capture("work","ordinary-unsupported");expect(r.failure).toBeUndefined();expect(r.frames).toHaveLength(2);
  expect(r.frames.map(x=>x.stream===true)).toEqual([true,false]);
  expect(r.events).toContainEqual(expect.objectContaining({type:"run.result",result:expect.objectContaining({reply:"Calendar complete."})}));
});
it("governed direct keeps an ungranted plugin off the transport",async()=>{
  const r=await capture("work","denied");expect(r.failure).toMatchObject({code:"ERR_PERMISSION"});expect(r.frames).toHaveLength(0);
});
