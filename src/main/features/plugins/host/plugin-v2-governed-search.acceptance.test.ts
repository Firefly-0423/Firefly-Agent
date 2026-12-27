import fs from "node:fs";
import { createHash } from "node:crypto";
import "../../../agent/tools/fs-tools";
import os from "node:os";
import path from "node:path";
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest";
import { createRpcEndpoint } from "../../../../shared/plugin-rpc";
import { PLUGIN_TO_HOST_METHODS as P } from "../../../../shared/plugin-protocol";
import type { ModelSettings } from "../../../model/config/model-settings";
import { createAgentRuntime, type AgentRuntimeDeps } from "../../../agent/runtime/agent-runtime";
import { createPluginV2HostController } from "./plugin-v2-services";
import { toolRegistry } from "../../../tooling/registry/tool-registry";
import * as observation from "../../../agent/loop/search-observation";
import { registerSearchTextTool } from "../../../agent/tools/search-code-tools";
import {createWorkspaceBindingOwner} from "../../sessions/workspace-binding-owner";
import {selectFixtureWorkspace,captureFixtureWorkspace} from "../../sessions/retrieval-fixture-grants.test-support";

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
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const firstMarker="calendar cobalt Tuesday", secondMarker="harbor Thursday";
type Scenario = "first"|"next"|"503"|"unsupported"|"ordinary-unsupported"|"ordinary-503"|"guarded-read-503"|"late-grant"|"late-workspace"|"broad"|"denied";
async function capture(mode:"work"|"code", scenario:Scenario) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"ff-direct-calendar-")); env.root=root;
  const workspace=path.join(root,"calendar"), sessionId="calendar-session", pluginId="dev.fixture.calendar";
  fs.mkdirSync(workspace); fs.writeFileSync(path.join(workspace,"week.md"), firstMarker);
  fs.writeFileSync(path.join(workspace,"harbor.md"), secondMarker);
  if(scenario==="broad"){
    for(let i=0;i<19;i++)fs.mkdirSync(path.join(workspace,"shelf-"+i));
    fs.writeFileSync(path.join(workspace,"zz-week.md"),"cobalt unselected reference row");
  }
  const owner=createWorkspaceBindingOwner();owner.created(sessionId,mode,false);
  let binding=selectFixtureWorkspace(owner,sessionId,fs.realpathSync.native(workspace),17,"Calendar");
  const listeners=new Set<(id:string)=>void>();
  const changed=(fn:(id:string)=>void)=>{listeners.add(fn);return()=>{listeners.delete(fn);};};
  const session={id:sessionId,title:"Calendar",mode,messages:[],createdAt:1,updatedAt:1,workspaceBinding:binding};
  const profile={id:"calendar",provider:"OpenRouter",model:"offline-calendar",baseUrl:"https://direct-calendar.fixture.invalid/v1",
    apiKey:"test-only-calendar",explicitTransport:"openai" as const,contextWindowTokens:128000};
  const settings={...profile,modelProfiles:[profile],defaultModelProfileId:profile.id,chatRequestTimeoutSec:5} as ModelSettings;
  const openRun=vi.fn(async()=>{throw Error("desktop memory is not the plugin run owner");});
  const runtime=createAgentRuntime({loadModelSettings:()=>settings,loadGeneralSettings:()=>({}),loadUserProfile:()=>({}),
    toolRegistry,skillRegistry:{getEnabled:()=>[],getEnabledForMode:()=>[],getBody:()=>null},
    getStickerEmbeddingIndex:()=>undefined,getEmbeddingProvider:()=>undefined,socialContextScheduler:{schedule:vi.fn()},
    chatsStore:{getSessionKind:(id:string)=>id===sessionId?{mode}:null,getWorkspaceBinding:(id:string)=>owner.peek(id),
      captureWorkspaceBindingForRun:(id:string,requestedMode:string)=>captureFixtureWorkspace(owner,id,requestedMode),onWorkspaceBindingChanged:changed},
    socialAtomStore:{listActive:()=>[]},buildPluginPromptContext:async()=>"",publishPluginHostEvent:async()=>{},defaultMemory:{openRun}
  } as unknown as AgentRuntimeDeps);
  const controller=createPluginV2HostController({dataRoot:root,stateFile:path.join(root,"plugin.json"),scheduleStateFile:path.join(root,"schedule.json"),
    schedulerStore:{list:()=>[],get:()=>undefined,add:vi.fn(),update:vi.fn(),remove:vi.fn(),listHistory:()=>[]} as never,
    llmClient:{chatNonStream:vi.fn()},buildRunOptions:runtime.buildOptions,loadModelSettings:()=>settings,loadGeneralSettings:()=>({}),
    listSessions:()=>[session],getSession:id=>id===sessionId?{...session,workspaceBinding:captureFixtureWorkspace(owner,sessionId,mode)?.binding}:undefined,getActiveChatTarget:()=>({sessionId,mode}),onWorkspaceBindingChanged:changed,
    confirmFirstUse:async()=>true,createHostManager:()=>({start:vi.fn(),stop:vi.fn(),status:()=>"stopped",call:vi.fn(),onStatusChange:()=>()=>{}}) as never});
  controller.installPlugin({schemaVersion:1,id:pluginId,name:"Calendar fixture",version:"1.0.0",main:"index.js",permissions:["model.run","workspace.read"]});
  controller.stateStore.enable(pluginId,{grantedPermissions:scenario==="denied"?[]:["model.run","workspace.read"]});
  let toHost=(_f:unknown)=>{},toPlugin=(_f:unknown)=>{};
  const host=createRpcEndpoint({post:f=>toPlugin(f),onFrame:f=>{toHost=f;return()=>{};}});
  const peer=createRpcEndpoint({post:f=>toHost(f),onFrame:f=>{toPlugin=f;return()=>{};}});
  const unbind=controller.hostServices.configureRpc(pluginId,host);
  const attempts:Array<{status:number;stream:boolean;sha:string;first:boolean;second:boolean;timestamp:boolean}>=[];
  let changedAtFinal=false;
  if(scenario==="late-grant" || scenario==="late-workspace"){
    const create=observation.createSearchSendFrame;
    vi.spyOn(observation,"createSearchSendFrame").mockImplementation(logical=>{
      const frame=create(logical),enter=frame.atFinal;
      frame.atFinal=send=>enter(()=>{
        if(!changedAtFinal){
          changedAtFinal=true;
          if(scenario==="late-grant")controller.stateStore.enable(pluginId,{grantedPermissions:["workspace.read"]});
          else{
            const other=path.join(root,"other-calendar");fs.mkdirSync(other);
            binding=selectFixtureWorkspace(owner,sessionId,fs.realpathSync.native(other),18,"Other calendar");
            for(const listener of listeners)listener(sessionId);
          }
        }
        return send();
      });
      return frame;
    });
  }
  const frames:Array<{messages:Array<{role:string;content:unknown}>;tools?:unknown[];stream?:boolean}>=[];
  vi.stubGlobal("fetch",async (request:Request|string|URL,init?:RequestInit)=>{
    const r=request instanceof Request?request:new Request(request,init);
    expect(new URL(r.url).hostname).toBe("direct-calendar.fixture.invalid");
    const raw=await r.text();const body=JSON.parse(raw); frames.push(body); const n=frames.length;
    const entry={status:200,stream:body.stream===true,sha:createHash("sha256").update(raw).digest("hex"),first:raw.includes(firstMarker),second:raw.includes(secondMarker),timestamp:raw.includes("Observed during this search;")};
    attempts.push(entry);
    if(n>4)throw Error("unexpected extra calendar model request");
    if(n===((scenario==="ordinary-unsupported"||scenario==="ordinary-503")?1:2)){
      if(scenario==="503"||scenario==="ordinary-503"||scenario==="guarded-read-503"){entry.status=503;return Response.json({error:{message:"fixture busy"}},{status:503});}
      if(scenario==="unsupported"||scenario==="ordinary-unsupported"){entry.status=400;return Response.json({error:{message:"stream is not supported on this model"}},{status:400});}
    }
    const query=n===1?"cobalt":n===2&&scenario==="next"?"harbor":undefined;
    const delta=query?{role:"assistant",tool_calls:[{index:0,id:"calendar-"+n,type:"function",function:scenario==="guarded-read-503"?{name:"read_file",arguments:JSON.stringify({path:path.join(workspace,"week.md")})}:{name:"search_text",arguments:JSON.stringify({query,response_format:"concise"})}}]}:{role:"assistant",content:"Calendar complete."};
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
    console.info("[direct-fixture]",JSON.stringify({mode,scenario,attempts,changedAtFinal}));
    return {frames,events,failure,changedAtFinal,attempts};
  } finally {
    unbind();host.close();peer.close();controller.dispose();owner.dispose();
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
it("governed direct preserves the bare SDK no-retry policy for an ordinary 503",async()=>{
  const r=await capture("work","ordinary-503");expect(r.attempts.map(x=>x.status)).toEqual([503]);
  expect(r.events).not.toContainEqual(expect.objectContaining({type:"run.result",result:expect.objectContaining({reply:"Calendar complete."})}));
});
it("governed direct preserves retry of guarded read_file without a search observation",async()=>{
  const r=await capture("work","guarded-read-503");expect(r.failure).toBeUndefined();
  expect(r.attempts.map(x=>x.status)).toEqual([200,503,200]);expect(texts(r.frames[2])).toContain(firstMarker);
  expect(r.attempts[1].sha).toEqual(r.attempts[2].sha);
  expect(r.events).toContainEqual(expect.objectContaining({type:"run.result",result:expect.objectContaining({reply:"Calendar complete."})}));
});
it.each(["late-grant","late-workspace"] as const)("governed direct stops an actual %s change before the second fetch",async scenario=>{
  const r=await capture("code",scenario);
  expect(r.changedAtFinal).toBe(true);expect(r.frames).toHaveLength(1);expect(r.failure).toMatchObject({code:scenario==="late-grant"?"ERR_PERMISSION":"ERR_UNAVAILABLE"});
  expect(JSON.stringify(r.frames)).not.toContain(firstMarker);
});
it("governed direct sends a validated broad hit rather than the complete result",async()=>{
  const r=await capture("code","broad");expect(r.failure).toBeUndefined();expect(r.frames).toHaveLength(2);
  const entry=r.frames[1].messages.find(m=>m.role==="tool");const [stamp,row,...extra]=String(entry?.content).split("\n");
  expect(stamp).toMatch(/^Observed during this search; not a live filesystem assertion\. \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \| 本次核实命中节选，不说明其他位置$/);
  expect(extra).toEqual([]);expect(JSON.parse(row)).toEqual({path:"week.md",line:1,preview:firstMarker});
  expect(JSON.stringify(r.frames[1].messages)).not.toContain("unselected reference row");
});
it("governed direct keeps an ungranted plugin off the transport",async()=>{
  const r=await capture("work","denied");expect(r.failure).toMatchObject({code:"ERR_PERMISSION"});expect(r.frames).toHaveLength(0);
});
