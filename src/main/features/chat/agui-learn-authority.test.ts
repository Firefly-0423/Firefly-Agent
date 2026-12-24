import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import type { WebContents } from "electron";
import { Observable } from "rxjs";
import { IPC } from "../../../shared/ipc-channels";

const edge=vi.hoisted(()=>({
  base:"",profile:"",root:"",window:undefined as any,contents:undefined as any,
  handlers:new Map<string,(event:any,payload?:any)=>any>(),listeners:new Map<string,(event:any,payload?:any)=>any>(),
  dialog:vi.fn(),subscriber:undefined as any,runOptions:undefined as any,hooks:[] as Promise<void>[],
  scratchAfterWrite:undefined as undefined|((absolute:string)=>Promise<void>),scratchRenames:[] as Array<{from:string;to:string}>,
}));
vi.mock("electron",()=>({
  app:{getPath:()=>edge.profile},BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===edge.contents?edge.window:null},
  dialog:{showOpenDialog:edge.dialog},
  ipcMain:{handle:(key:string,handler:(event:any,input?:any)=>any)=>edge.handlers.set(key,handler),on:(key:string,handler:(event:any,input?:any)=>any)=>edge.listeners.set(key,handler),removeListener:vi.fn()},
}));
vi.mock("fs/promises",async original=>{
  const std=await original<typeof import("fs/promises")>();
  return {...std,
    writeFile:async (...args:Parameters<typeof std.writeFile>)=>{
      const result=await std.writeFile(...args),absolute=String(args[0]);
      if(absolute.includes("progress.md.firefly-tmp-"))await edge.scratchAfterWrite?.(absolute);
      return result;
    },
    rename:async(from:Parameters<typeof std.rename>[0],to:Parameters<typeof std.rename>[1])=>{
      if(String(from).includes("progress.md.firefly-tmp-"))edge.scratchRenames.push({from:String(from),to:String(to)});
      return std.rename(from,to);
    },
  };
});
vi.mock("../../platform/permission/permission",async original=>({
  ...(await original<typeof import("../../platform/permission/permission")>()),
  getCurrentLevel:()=>"full",cancelPendingApprovalsForRun:vi.fn(),
}));
vi.mock("../../agent/tools/history-tools",()=>({indexConversationTurn:vi.fn()}));
vi.mock("../../agent/runtime/firefly-agent",async original=>({
  ...(await original<typeof import("../../agent/runtime/firefly-agent")>()),
  FireflyAgent:class{
    lastResult={reply:"Synthetic teaching reply. ".repeat(8),toolResults:[]};
    runWithEvents(options:any){
      edge.runOptions=options;
      return new Observable(subscriber=>{edge.subscriber=subscriber;subscriber.next({type:"RUN_STARTED",runId:options.runId});});
    }
  },
}));
vi.mock("../../knowledge/workspace/progress/learn-post-turn",async original=>{
  const std=await original<typeof import("../../knowledge/workspace/progress/learn-post-turn")>();
  return {...std,runLearnPostTurnHook:(deps:Parameters<typeof std.runLearnPostTurnHook>[0])=>{
    const promise=std.runLearnPostTurnHook(deps);edge.hooks.push(promise);return promise;
  }};
});
function gate(){let release!:()=>void,reached!:()=>void;const waiting=new Promise<void>(done=>{release=done;}),arrived=new Promise<void>(done=>{reached=done;});return {release,arrived,pause:()=>{reached();return waiting;}};}
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
let server:http.Server|undefined;
let baseUrl:string,requests:string[],holdResponse:ReturnType<typeof gate>|undefined;
let blockedExternal:string[];
beforeEach(async()=>{
  vi.resetModules();edge.handlers.clear();edge.listeners.clear();edge.dialog.mockReset();edge.subscriber=undefined;edge.runOptions=undefined;edge.hooks.length=0;edge.scratchAfterWrite=undefined;edge.scratchRenames.length=0;
  edge.base=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-learn-authority-"));edge.root=path.join(edge.base,"selected-vault");
  fs.mkdirSync(path.join(edge.root,"learn"),{recursive:true});
  const {defaultProgressContent}=await import("../../knowledge/workspace/progress/learn-progress-types");
  fs.writeFileSync(path.join(edge.root,"learn/progress.md"),defaultProgressContent());
  const isolate=path.join(edge.base,"profile"),standard=path.join(edge.base,"unused-production");fs.mkdirSync(isolate);fs.mkdirSync(standard);
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");const {initializeStorageContext}=await import("../../base/storage/storage-context");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+isolate],env:{},isPackaged:false,productionAppData:standard})).dataRoot;
  requests=[];holdResponse=undefined;
  // Local deterministic test endpoint, no external model/API, only synthetic fixture text.
  server=http.createServer((req,res)=>{
    let body="";req.on("data",chunk=>{body+=chunk.toString();});req.on("end",()=>{
      // Runtime may probe model metadata on this same synthetic endpoint; only the real
      // Learn extraction carrying this fixture assistant reply is counted.
      if(req.method!=="POST"||!body.includes("Synthetic teaching reply")){res.writeHead(200,{"content-type":"application/json"});res.end("{}");return;}
      requests.push(body);const n=requests.length,g=holdResponse;holdResponse=undefined;
      void Promise.resolve(g?.pause()).then(()=>{
        res.writeHead(200,{"content-type":"application/json"});
        res.end(JSON.stringify({id:"fixture",object:"chat.completion",created:1,model:"offline-fixture",choices:[{index:0,message:{role:"assistant",content:JSON.stringify({hasMeaningfulChange:true,topic:"synthetic-topic-"+n,masteryDelta:10,status:"learning"})},finish_reason:"stop"}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}));
      });
    });
  });
  await new Promise<void>((resolve,reject)=>{server!.once("error",reject);server!.listen(0,"127.0.0.1",resolve);});
  const address=server.address();if(!address||typeof address==="string")throw Error("fixture address unavailable");
  baseUrl=`http://127.0.0.1:${address.port}/v1`;
  blockedExternal=[];
  const deny=(host:string)=>{blockedExternal.push(host);throw Error("fixture blocks all non-loopback model transport");};
  const rawRequest=http.request;
  vi.spyOn(http,"request").mockImplementation(((...args:any[])=>{
    const value=args[0],host=typeof value==="string"||value instanceof URL?new URL(value).hostname:String(value?.hostname??value?.host??"");
    if(host!=="127.0.0.1")deny(host);return Reflect.apply(rawRequest,http,args);
  }) as never);
  vi.spyOn(https,"request").mockImplementation((()=>deny("https")) as never);
  const rawFetch=globalThis.fetch;
  vi.spyOn(globalThis,"fetch").mockImplementation((input,init)=>{const url=new URL(input instanceof Request?input.url:String(input));if(url.hostname!=="127.0.0.1")deny(url.hostname);return rawFetch(input,init);});
});
afterEach(async()=>{
  edge.subscriber?.unsubscribe();holdResponse?.release();
  await Promise.allSettled(edge.hooks);await tick();server?.closeAllConnections();await new Promise<void>(resolve=>server?.close(()=>resolve())??resolve());
  vi.restoreAllMocks();fs.rmSync(edge.base,{recursive:true,force:true});expect(blockedExternal).toEqual([]);
});
async function setup(){
  const contents=Object.assign(new EventEmitter(),{id:111,mainFrame:{},isDestroyed:()=>false,send:vi.fn()});edge.contents=contents;
  const event={sender:contents,senderFrame:contents.mainFrame};edge.window={webContents:contents,isDestroyed:()=>false};
  const store=await import("../sessions/chats-store");const {registerChatsIpc}=await import("../sessions/chats-ipc");
  const {createWorkspaceBindingOwner}=await import("../sessions/workspace-binding-owner");const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const owner=createWorkspaceBindingOwner();
  registerChatsIpc(undefined,{workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  const invoke=(channel:string,input?:any)=>edge.handlers.get(channel)!(event,input);
  const id=invoke(IPC.CHATS_CREATE,{mode:"work"}).id as string;
  const bind=async()=>{
    targets.setActive({sender:contents as unknown as WebContents,mode:"work",sessionId:id,rendererTargetId:"learn-fixture"});
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.root]});
    const selected=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"work",sessionId:id});
    expect(selected).toMatchObject({ok:true,selectionRef:expect.any(String)});
    expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:selected.path,selectionRef:selected.selectionRef})).toMatchObject({ok:true});
    return store.getWorkspaceBinding(id)!;
  };
  await bind();
  const profile={id:"learn-fixture",provider:"OpenRouter",model:"offline-fixture",baseUrl,apiKey:"synthetic-only",explicitTransport:"openai" as const,contextWindowTokens:128000};
  const settings={...profile,modelProfiles:[profile],defaultModelProfileId:profile.id,chatRequestTimeoutSec:5} as import("../../model/config/model-settings").ModelSettings;
  const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime");const {toolRegistry}=await import("../../tooling/registry/tool-registry");
  const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadModelSettings:()=>settings,loadGeneralSettings:()=>({}),loadUserProfile:()=>({}),
    skillRegistry:{getEnabled:()=>[],getEnabledForMode:()=>[],getBody:()=>null},socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},
    getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",
    defaultMemory:{openRun:()=>{throw Error("no foreground model in fixture");}}} as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
  const {registerAgUiIpc,hasActiveConversationRun}=await import("./agui-bridge");
  const build=vi.fn(runtime.buildOptions);registerAgUiIpc(build,async()=>{},()=>edge.window);
  const {getAdapterForConfig}=await import("../../model/providers");const adapter=getAdapterForConfig(profile);
  const buildRequest=vi.spyOn(adapter,"buildRequest");const parseResponse=vi.spyOn(adapter,"parseResponse");
  const {ObsidianWorkspaceService}=await import("../../knowledge/workspace/obsidian/obsidian-workspace-service");
  const actualRead=ObsidianWorkspaceService.prototype.readFile;
  const read=vi.spyOn(ObsidianWorkspaceService.prototype,"readFile"),edit=vi.spyOn(ObsidianWorkspaceService.prototype,"edit");
  const bytes=()=>fs.readFileSync(path.join(edge.root,"learn/progress.md"),"utf8");
  const start=async()=>{
    const ack=await invoke(IPC.AGUI_RUN,{sessionId:id,executionMode:"work",messages:[{role:"user",content:"Synthetic study topic"}]});
    expect(ack.success).toBe(true);expect(edge.subscriber).toBeDefined();expect(edge.runOptions.resolvedWorkspaceRoot).toBe(fs.realpathSync(edge.root));
    buildRequest.mockClear();parseResponse.mockClear();read.mockClear();edit.mockClear();
  };
  const finish=()=>{edge.subscriber.next({type:"RUN_FINISHED",runId:edge.runOptions.runId});edge.subscriber.complete();};
  const hookStarted=async()=>{await vi.waitFor(()=>expect(edge.hooks.length).toBeGreaterThan(0));};
  const waitHook=async()=>{await vi.waitFor(()=>expect(hasActiveConversationRun()).toBe(false));await tick();await edge.hooks.at(-1);await tick();};
  const waitWrite=async(topic:string)=>vi.waitFor(()=>expect(bytes()).toContain(topic));
  const fresh=async()=>{
    await vi.waitFor(()=>expect(hasActiveConversationRun()).toBe(false));await bind();await start();
    const expected="synthetic-topic-"+(requests.length+1);finish();await waitWrite(expected);
    expect(buildRequest).toHaveBeenCalledTimes(1);expect(edit).toHaveBeenCalledTimes(1);
  };
  return {id,store,owner,bind,start,finish,hookStarted,waitHook,waitWrite,fresh,bytes,read,edit,actualRead,buildRequest,parseResponse};
}
describe("actual AGUI Learn post-turn hook uses the original workspace authority",()=>{
  it("an authorized synthetic Work turn actually reads, sends to local fixture and updates its own existing progress",async()=>{
    const f=await setup();await f.start();f.finish();await f.waitWrite("synthetic-topic-1");
    expect(f.buildRequest).toHaveBeenCalledOnce();expect(f.read.mock.calls.length).toBeGreaterThanOrEqual(3);expect(f.edit).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);expect(requests[0]).toContain("Synthetic study topic");
  });
  it("revoking the original grant before AGUI terminal must not read progress, initiate a request or write",async()=>{
    const f=await setup();await f.start();const before=f.bytes();f.store.clearWorkspaceBinding(f.id);
    f.finish();await f.waitHook();
    if(f.buildRequest.mock.calls.length)await f.waitWrite("synthetic-topic-1");
    const stale={reads:f.read.mock.calls.length,requests:requests.length,writes:f.edit.mock.calls.length,unchanged:f.bytes()===before};
    await f.fresh();
    expect(stale).toEqual({reads:0,requests:0,writes:0,unchanged:true});
  });
  it("revocation while the actual learning eligibility read is suspended cannot initiate an extraction or progress write",async()=>{
    const f=await setup();await f.start();const before=f.bytes(),g=gate(),actual=f.actualRead;
    // Spy delegates to the actual read and suspends only its returned result.
    f.read.mockImplementationOnce(async function(this:unknown,...args:any[]){const result=await Reflect.apply(actual,this,args);await g.pause();return result;});
    try{
      f.finish();await g.arrived;f.store.clearWorkspaceBinding(f.id);g.release();await f.waitHook();
      if(f.buildRequest.mock.calls.length)await f.waitWrite("synthetic-topic-1");
      const stale={requests:requests.length,writes:f.edit.mock.calls.length,unchanged:f.bytes()===before};
      await f.fresh();expect(stale).toEqual({requests:0,writes:0,unchanged:true});
    }finally{g.release();}
  });
  it("a real in-flight extraction response must not read or write progress under a new same-root same-millisecond grant",async()=>{
    const f=await setup();const time=vi.spyOn(Date,"now").mockReturnValue(1900000000000);
    try{
      const prior=await f.bind();await f.start();const before=f.bytes(),g=gate();holdResponse=g;
      try{
        f.finish();await g.arrived;expect(requests).toHaveLength(1);
        const fresh=await f.bind();expect(fresh.boundAt).toBe(prior.boundAt);expect(fresh.bindingId).not.toBe(prior.bindingId);
        const baselineReads=f.read.mock.calls.length;g.release();await vi.waitFor(()=>expect(f.parseResponse).toHaveBeenCalledOnce());await tick();
        if(f.read.mock.calls.length>baselineReads)await f.waitWrite("synthetic-topic-1");
        const stale={alreadySent:requests.length,lateReads:f.read.mock.calls.length-baselineReads,writes:f.edit.mock.calls.length,unchanged:f.bytes()===before};
        await f.fresh();expect(stale).toEqual({alreadySent:1,lateReads:0,writes:0,unchanged:true});
      }finally{g.release();}
    }finally{time.mockRestore();}
  });
  it("revocation after actual scratch write but before atomic rename cannot overwrite progress under a new same-root grant",async()=>{
    const f=await setup(),clock=vi.spyOn(Date,"now").mockReturnValue(1900000000000);
    const unrelated=path.join(edge.root,"learn","unrelated-synthetic-scratch");fs.writeFileSync(unrelated,"do not delete");
    try{
      const old=await f.bind(),oldScope=f.owner.scope(f.id)!;await f.start();const before=f.bytes(),g=gate();
      let scratch:string|undefined;
      edge.scratchAfterWrite=async absolute=>{edge.scratchAfterWrite=undefined;scratch=absolute;await g.pause();};
      try{
        f.finish();await g.arrived;
        expect(scratch).toBeTypeOf("string");expect(path.dirname(scratch!)).toBe(path.join(edge.root,"learn"));
        expect(fs.readFileSync(scratch!,"utf8")).toContain("synthetic-topic-1");
        expect(edge.scratchRenames).toEqual([]);expect(f.bytes()).toBe(before);
        const fresh=await f.bind();expect(fresh.bindingId).not.toBe(old.bindingId);expect(fresh.boundAt).toBe(old.boundAt);expect(oldScope.current()).toBe(false);
        g.release();
        const editResult=f.edit.mock.results.at(-1);expect(editResult?.type).toBe("return");
        await Promise.resolve(editResult?.value).catch(()=>undefined);await tick();
        const stale={renames:edge.scratchRenames.length,unchanged:f.bytes()===before,scratchExists:fs.existsSync(scratch!),unrelated:fs.readFileSync(unrelated,"utf8")};
        await f.fresh();expect(fs.readFileSync(unrelated,"utf8")).toBe("do not delete");
        expect(stale).toEqual({renames:0,unchanged:true,scratchExists:false,unrelated:"do not delete"});
      }finally{g.release();edge.scratchAfterWrite=undefined;}
    }finally{clock.mockRestore();}
  });
  it("revocation after the actual final progress read but before edit denies the stale delayed write",async()=>{
    const f=await setup();await f.start();const before=f.bytes(),g=gate(),actual=f.actualRead;let count=0;
    f.read.mockImplementation(async function(this:unknown,...args:any[]){const result=await Reflect.apply(actual,this,args);if(++count===3)await g.pause();return result;});
    try{
      f.finish();await g.arrived;expect(requests).toHaveLength(1);f.store.clearWorkspaceBinding(f.id);g.release();await tick();
      if(f.edit.mock.calls.length)await f.waitWrite("synthetic-topic-1");
      const stale={writes:f.edit.mock.calls.length,unchanged:f.bytes()===before};
      f.read.mockImplementation(actual);await f.fresh();expect(stale).toEqual({writes:0,unchanged:true});
    }finally{g.release();}
  });
});
