import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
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
  progressRead:undefined as undefined|((absolute:string)=>Promise<void>),scratchDuringOpen:undefined as undefined|((absolute:string,open:()=>Promise<any>)=>Promise<any>),scratchBeforeAsyncRename:undefined as undefined|(()=>Promise<void>),scratchPhysicalOpens:[] as string[],scratchAfterWrite:undefined as undefined|((absolute:string)=>Promise<void>),scratchRenames:[] as Array<{from:string;to:string}>,
  scratchWrites:[] as Array<{absolute:string;method:string}>,scratchCleanups:[] as string[],permission:"full" as "full"|"read-only"|"per-action",
}));
vi.mock("electron",()=>({
  app:{getPath:()=>edge.profile},BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===edge.contents?edge.window:null},
  dialog:{showOpenDialog:edge.dialog},
  ipcMain:{handle:(key:string,handler:(event:any,input?:any)=>any)=>edge.handlers.set(key,handler),on:(key:string,handler:(event:any,input?:any)=>any)=>edge.listeners.set(key,handler),removeListener:vi.fn(),removeHandler:(key:string)=>edge.handlers.delete(key)},
}));
vi.mock("fs/promises",async original=>{
  const std=await original<typeof import("fs/promises")>();
  return {...std,
    readFile:async (...args:Parameters<typeof std.readFile>)=>{
      const result=await std.readFile(...args),absolute=String(args[0]);
      if(absolute.endsWith("progress.md"))await edge.progressRead?.(absolute);
      return result;
    },
    writeFile:async (...args:Parameters<typeof std.writeFile>)=>{
      const result=await std.writeFile(...args),absolute=String(args[0]);
      if(absolute.includes("progress.md.firefly-tmp-")){edge.scratchWrites.push({absolute,method:"writeFile"});await edge.scratchAfterWrite?.(absolute);}
      return result;
    },
    open:async(...args:Parameters<typeof std.open>)=>{
      const absolute=String(args[0]);
      const handle=absolute.includes("progress.md.firefly-tmp-")&&edge.scratchDuringOpen?await edge.scratchDuringOpen(absolute,()=>std.open(...args)):await std.open(...args);
      if(absolute.includes("progress.md.firefly-tmp-")){
        try{edge.scratchPhysicalOpens.push(fs.realpathSync(absolute));}catch{/* An admitted open may have returned after address restoration. */}
        const write=handle.writeFile.bind(handle);
        handle.writeFile=async(...writeArgs:Parameters<typeof handle.writeFile>)=>{
          const result=await write(...writeArgs);
          edge.scratchWrites.push({absolute,method:"handle.writeFile"});
          await edge.scratchAfterWrite?.(absolute);return result;
        };
      }
      return handle;
    },
    rename:async(from:Parameters<typeof std.rename>[0],to:Parameters<typeof std.rename>[1])=>{
      if(String(from).includes("progress.md.firefly-tmp-")){edge.scratchRenames.push({from:String(from),to:String(to)});await edge.scratchBeforeAsyncRename?.();}
      return std.rename(from,to);
    },
  };
});
vi.mock("fs",async original=>{
  const std=await original<typeof import("fs")>();
  return {...std,renameSync:(from:fs.PathLike,to:fs.PathLike)=>{
    if(String(from).includes("progress.md.firefly-tmp-"))edge.scratchRenames.push({from:String(from),to:String(to)});
    return std.renameSync(from,to);
  },unlinkSync:(location:fs.PathLike)=>{
    if(String(location).includes("progress.md.firefly-tmp-"))edge.scratchCleanups.push(String(location));
    return std.unlinkSync(location);
  }};
});
vi.mock("../../platform/permission/permission",async original=>({
  ...(await original<typeof import("../../platform/permission/permission")>()),
  getCurrentLevel:()=>edge.permission,cancelPendingApprovalsForRun:vi.fn(),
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
  vi.resetModules();edge.handlers.clear();edge.listeners.clear();edge.dialog.mockReset();edge.subscriber=undefined;edge.runOptions=undefined;edge.hooks.length=0;edge.scratchAfterWrite=undefined;edge.scratchDuringOpen=undefined;edge.progressRead=undefined;edge.scratchBeforeAsyncRename=undefined;edge.scratchPhysicalOpens.length=0;edge.scratchRenames.length=0;edge.scratchWrites.length=0;edge.scratchCleanups.length=0;edge.permission="full";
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
async function setup(mode:"work"|"code"="work",localReview=false,withEditMemory=false){
  if(localReview){
    const inside=path.join(edge.base,"profile","selected-vault");
    fs.renameSync(edge.root,inside);edge.root=inside;
  }
  const contents=Object.assign(new EventEmitter(),{id:111,mainFrame:{},isDestroyed:()=>false,send:vi.fn()});edge.contents=contents;
  const event={sender:contents,senderFrame:contents.mainFrame};edge.window={webContents:contents,isDestroyed:()=>false};
  const store=await import("../sessions/chats-store");const {registerChatsIpc}=await import("../sessions/chats-ipc");
  const {createWorkspaceBindingOwner}=await import("../sessions/workspace-binding-owner");const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const owner=createWorkspaceBindingOwner();
  registerChatsIpc(undefined,{workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  const invoke=(channel:string,input?:any)=>edge.handlers.get(channel)!(event,input);
  const id=invoke(IPC.CHATS_CREATE,{mode}).id as string;
  const bind=async()=>{
    targets.setActive({sender:contents as unknown as WebContents,mode,sessionId:id,rendererTargetId:"learn-fixture"});
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.root]});
    const selected=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode,sessionId:id});
    expect(selected).toMatchObject({ok:true,selectionRef:expect.any(String)});
    expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:selected.path,selectionRef:selected.selectionRef})).toMatchObject({ok:true});
    return store.getWorkspaceBinding(id)!;
  };
  await bind();
  const profile={id:"learn-fixture",provider:"OpenRouter",model:"offline-fixture",baseUrl,apiKey:"synthetic-only",explicitTransport:"openai" as const,contextWindowTokens:128000};
  const settings={...profile,modelProfiles:[profile],defaultModelProfileId:profile.id,chatRequestTimeoutSec:5} as import("../../model/config/model-settings").ModelSettings;
  const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime");const {toolRegistry}=await import("../../tooling/registry/tool-registry");
  const controls:{beforePluginContext?:()=>Promise<void>}={};
  const editOutcomes:Array<{status:string;reason?:string}>=[];
  const panelSender=Object.assign(new EventEmitter(),{id:112,mainFrame:{},isDestroyed:()=>false});
  const panelEvent={sender:panelSender,senderFrame:panelSender.mainFrame};
  const panelWindow={webContents:panelSender as unknown as WebContents,isDestroyed:()=>false};
  const memory=withEditMemory?await (async()=>{
    const {createMainDefaultMemory}=await import("../../agent/memory-runtime/main-default-memory");
    const {openMemoryRepository}=await import("../../memory/database/repository");
    const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
    const {randomBytes}=await import("node:crypto");
    const repo=openMemoryRepository({databasePath:path.join(edge.base,"edit-memory.sqlite"),key:randomBytes(32),clock:Date.now});
    return createMainDefaultMemory({getChatWindow:()=>edge.window,getSettingsWindow:()=>panelWindow,targets,
      getSession:store.getSession,getSessionKind:store.getSessionKind,captureWorkspaceBindingForRun:store.captureWorkspaceBindingForRun,
      getSessionForWorkspaceAccess:store.getSessionForWorkspaceAccess,listSessionIds:()=>store.listSessions().map(row=>row.id),
      store:getConversationTranscriptStore(edge.profile),settings:()=>settings,openBackend:async()=>({
        transport:{sourceCommand:async c=>repo.sourceCommand(c),contextCommand:async c=>repo.contextCommand(c),policyCommand:async command=>{const result=repo.policyCommand(command);
            if((command as {body?:{kind?:string}}).body?.kind==="explicitDirective")editOutcomes.push(result as {status:string;reason?:string});
            return result;},
          recallCommand:async c=>repo.recallCommand(c),historyCommand:async c=>repo.historyCommand(c)},
        endpointFactory:async()=>{throw Error("HISTORY_NOT_PART_OF_EDIT_FIXTURE")},close:async()=>{repo.close()},
      })});
  })():undefined;
  const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadModelSettings:()=>settings,loadGeneralSettings:()=>({}),loadUserProfile:()=>({}),
    socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},
    getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>{await controls.beforePluginContext?.();return "";},
    defaultMemory:{openRun:()=>{throw Error("no foreground model in fixture");}}} as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
  const {registerAgUiIpc,hasActiveConversationRun}=await import("./agui-bridge");
  const build=vi.fn(runtime.buildOptions);registerAgUiIpc(build,async()=>{},()=>edge.window,undefined,undefined,undefined,memory);
  const {getAdapterForConfig}=await import("../../model/providers");const adapter=getAdapterForConfig(profile);
  const buildRequest=vi.spyOn(adapter,"buildRequest");const parseResponse=vi.spyOn(adapter,"parseResponse");
  const {ObsidianWorkspaceService}=await import("../../knowledge/workspace/obsidian/obsidian-workspace-service");
  const actualRead=ObsidianWorkspaceService.prototype.readFile,actualEdit=ObsidianWorkspaceService.prototype.edit;
  const read=vi.spyOn(ObsidianWorkspaceService.prototype,"readFile"),edit=vi.spyOn(ObsidianWorkspaceService.prototype,"edit");
  const bytes=()=>fs.readFileSync(path.join(edge.root,"learn/progress.md"),"utf8");
  const begin=(patch:any={})=>invoke(IPC.AGUI_RUN,{sessionId:id,executionMode:mode,messages:[{role:"user",content:"Synthetic study topic"}],...patch});
  const start=async()=>{
    const ack=await begin();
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
  return {id,store,owner,bind,begin,start,memory,event,panelEvent,editOutcomes,finish,hookStarted,waitHook,waitWrite,fresh,bytes,read,edit,actualRead,actualEdit,buildRequest,parseResponse,controls,invoke,contents,targets};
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
        expect(edge.scratchWrites.at(-1)).toEqual({absolute:scratch,method:"handle.writeFile"});
        expect(edge.scratchRenames).toEqual([]);expect(f.bytes()).toBe(before);
        const fresh=await f.bind();expect(fresh.bindingId).not.toBe(old.bindingId);expect(fresh.boundAt).toBe(old.boundAt);expect(oldScope.current()).toBe(false);
        g.release();
        const editResult=f.edit.mock.results.at(-1);expect(editResult?.type).toBe("return");
        await Promise.resolve(editResult?.value).catch(()=>undefined);await tick();
        const stale={renames:edge.scratchRenames.length,unchanged:f.bytes()===before,scratchExists:fs.existsSync(scratch!),unrelated:fs.readFileSync(unrelated,"utf8")};
        expect(edge.scratchCleanups).toEqual([scratch]);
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

describe("isolated Learn additional actual boundary controls",()=>{
  it("revocation during actual runtime preparation prevents subsequent vault eligibility probes and Learn I/O",async()=>{
    const f=await setup(),g=gate();f.controls.beforePluginContext=g.pause;
    try{
      const pending=f.begin().catch(error=>({success:false,error}));await g.arrived;
      f.store.clearWorkspaceBinding(f.id);
      f.read.mockClear();f.buildRequest.mockClear();
      const probe=vi.spyOn(fs,"existsSync");
      try{
        f.controls.beforePluginContext=undefined;g.release();const ack=await pending;
        if(ack.success){f.finish();await f.waitHook();}
        const vaultProbes=probe.mock.calls.filter(([input])=>typeof input==="string"&&(input===path.join(edge.root,".obsidian")||input===path.join(edge.root,"learn/progress.md")));
        expect(vaultProbes).toEqual([]);expect(f.read).not.toHaveBeenCalled();expect(f.buildRequest).not.toHaveBeenCalled();expect(requests).toHaveLength(0);
      }finally{probe.mockRestore();}
      await f.fresh();
    }finally{g.release();f.controls.beforePluginContext=undefined;}
  });
  it("a current workspace does not override a tightened write permission while the synthetic response is in flight",async()=>{
    const f=await setup();await f.start();const g=gate(),before=f.bytes();holdResponse=g;
    try{
      f.finish();await g.arrived;const reads=f.read.mock.calls.length;edge.permission="read-only";
      g.release();await vi.waitFor(()=>expect(f.parseResponse).toHaveBeenCalledOnce());await tick();
      expect(requests).toHaveLength(1);expect(f.read.mock.calls).toHaveLength(reads);expect(f.edit).not.toHaveBeenCalled();expect(f.bytes()).toBe(before);
      expect(f.store.getWorkspaceBinding(f.id)).toBeDefined();
      edge.permission="full";await f.fresh();
    }finally{g.release();edge.permission="full";}
  });
  it("an unrelated replacement at the original scratch pathname is never deleted or renamed after the old handle is invalidated",async()=>{
    const f=await setup();await f.start();const before=f.bytes(),g=gate();
    let scratch:string|undefined;
    edge.scratchAfterWrite=async absolute=>{edge.scratchAfterWrite=undefined;scratch=absolute;await g.pause();};
    try{
      f.finish();await g.arrived;
      const moved=path.join(edge.root,"learn","moved-owned-scratch");fs.renameSync(scratch!,moved);
      fs.writeFileSync(scratch!,"unrelated replacement at same name");
      const former=fs.statSync(moved,{bigint:true}),replacement=fs.statSync(scratch!,{bigint:true});
      expect(former.ino).not.toBe(replacement.ino);
      f.store.clearWorkspaceBinding(f.id);g.release();
      await Promise.resolve(f.edit.mock.results.at(-1)?.value).catch(()=>undefined);await tick();
      expect(f.bytes()).toBe(before);expect(edge.scratchRenames).toEqual([]);expect(edge.scratchCleanups).toEqual([]);
      expect(fs.readFileSync(scratch!,"utf8")).toBe("unrelated replacement at same name");
      expect(fs.readFileSync(moved,"utf8")).toContain("synthetic-topic-1");
      await f.fresh();expect(fs.readFileSync(scratch!,"utf8")).toBe("unrelated replacement at same name");
    }finally{g.release();edge.scratchAfterWrite=undefined;}
  });
});
describe("original admission and note parent are never re-signed",()=>{
  it("actual AGUI admission cannot use a new same-root same-millisecond binding after the real transcript await",async()=>{
    const f=await setup(),clock=vi.spyOn(Date,"now").mockReturnValue(1900000000000),g=gate();
    const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
    const transcript=getConversationTranscriptStore(edge.profile),readLease=transcript.withReadLease.bind(transcript);
    const lease=vi.spyOn(transcript,"withReadLease").mockImplementationOnce(async (...args:any[])=>{
      const result=await Reflect.apply(readLease,transcript,args);await g.pause();return result;
    });
    try{
      const old=await f.bind(),scope=f.owner.scope(f.id)!;
      const pending=f.begin().then(ack=>({ack}),error=>({error}));
      await g.arrived;
      const fresh=await f.bind();expect(fresh.boundAt).toBe(old.boundAt);expect(fresh.bindingId).not.toBe(old.bindingId);expect(scope.current()).toBe(false);
      const probe=vi.spyOn(fs,"existsSync");f.read.mockClear();
      g.release();const result=await pending;
      const didStart=Boolean(edge.subscriber);
      if(didStart){f.finish();await f.waitHook();}
      const vaultProbes=probe.mock.calls.filter(([input])=>typeof input==="string"&&(input===path.join(edge.root,".obsidian")||input===path.join(edge.root,"learn/progress.md"))).map(([input])=>input);
      const stale={didStart,vaultProbes:vaultProbes.length,reads:f.read.mock.calls.length,requests:requests.length,newRoot:edge.runOptions?.resolvedWorkspaceRoot};
      probe.mockRestore();lease.mockRestore();
      await f.fresh();
      expect(stale).toEqual({didStart:false,vaultProbes:0,reads:0,requests:0,newRoot:undefined});
      expect("error" in result || ("ack" in result&&!result.ack.success)).toBe(true);
    }finally{g.release();lease.mockRestore();clock.mockRestore();}
  });
  it("a real junction substituted after the authorized note hash read cannot create or commit scratch outside the root",async()=>{
    const f=await setup();await f.start();
    const parent=path.join(edge.root,"learn"),moved=path.join(edge.base,"original-note-parent"),outside=path.join(edge.base,"outside-note-parent");
    fs.mkdirSync(outside);const before=f.bytes(),external=path.join(outside,"progress.md");fs.writeFileSync(external,before);fs.writeFileSync(path.join(outside,"sentinel"),"outside untouched");
    const oldParent=fs.statSync(parent,{bigint:true}),oldScope=f.owner.scope(f.id)!;
    let swapped=false;
    // The original method is already spied; intercept only the actual requireHash read
    // after entering edit and delegate every operation to the real filesystem.
    const g=gate();
    f.edit.mockImplementationOnce(async function(this:unknown,...args:any[]){
      edge.progressRead=async absolute=>{
        edge.progressRead=undefined;expect(absolute).toBe(path.join(parent,"progress.md"));
        fs.renameSync(parent,moved);fs.symlinkSync(outside,parent,"junction");swapped=true;
        expect(fs.realpathSync(parent)).toBe(fs.realpathSync(outside));
        expect(fs.statSync(parent,{bigint:true}).ino).not.toBe(oldParent.ino);
        await g.pause();
      };
      // use the actual prototype implementation saved by setup before spying
      return Reflect.apply(f.actualEdit,this,args);
    });
    try{
      f.finish();await g.arrived;expect(oldScope.current()).toBe(true);expect(requests).toHaveLength(1);
      g.release();await Promise.resolve(f.edit.mock.results.at(-1)?.value).catch(()=>undefined);await tick();
      const stale={outsideScratch:edge.scratchPhysicalOpens.filter(x=>path.dirname(x)===outside).length,renames:edge.scratchRenames.length,unchanged:fs.readFileSync(external,"utf8")===before,sentinel:fs.readFileSync(path.join(outside,"sentinel"),"utf8")};
      fs.unlinkSync(parent);fs.renameSync(moved,parent);swapped=false;
      expect(f.bytes()).toBe(before);await f.fresh();
      expect(stale).toEqual({outsideScratch:0,renames:0,unchanged:true,sentinel:"outside untouched"});
    }finally{g.release();edge.progressRead=undefined;if(swapped){fs.unlinkSync(parent);fs.renameSync(moved,parent);}}
  });
});

describe("the original Main scope is required for editing, review and actual scratch payload",()=>{
  function taskInput(binding:any,user:string,answer:string,replacement:string){
    return {userTurnId:user,assistantTurnId:replacement,transcriptRewind:{disposition:"replace_user",anchorUserTurnId:user},
      workCodeTurnEdit:{previousAssistantTurnId:answer,workspaceRoot:binding.workspaceRoot,boundAt:binding.boundAt,text:"Revised synthetic question"}};
  }
  async function completedTurn(f:Awaited<ReturnType<typeof setup>>,user:string,answer:string,text="Original synthetic question"){
    const message={id:user,role:"user" as const,content:text,at:Date.now()};
    if(f.memory)await f.memory.appendUser(f.event as never,f.id,message,()=>f.store.upsertMessage(f.id,message));
    else f.store.upsertMessage(f.id,message);
    f.store.upsertMessage(f.id,{id:answer,role:"model",content:"",at:Date.now(),answersUserMessageId:user});
    const ack=await f.begin({userTurnId:user,assistantTurnId:answer,messages:[{role:"user",content:text}]});
    expect(ack.success).toBe(true);await settleTurn(f);
    expect(f.store.getRunStatus(f.id,answer)).toMatchObject({phase:"finished",runId:ack.runId});
    return ack;
  }
  async function settleTurn(f:Awaited<ReturnType<typeof setup>>,status:"success"|"runtime_error"="success"){
    const reply="Synthetic answer with canonical evidence.";
    // Foreground network is controlled; the actual supplied Main transcript sink writes the real event.
    await edge.runOptions.transcriptSink.appendAssistant({message:{role:"assistant",content:reply}});
    edge.subscriber.next({type:"TEXT_MESSAGE_START",messageId:"synthetic-message",role:"assistant"});
    edge.subscriber.next({type:"TEXT_MESSAGE_CONTENT",delta:reply});
    edge.subscriber.next({type:"TEXT_MESSAGE_END"});
    edge.subscriber.next({type:"RUN_FINISHED",runId:edge.runOptions.runId,result:{status,externalEffectsMayContinue:false}});
    edge.subscriber.complete();await f.waitHook();
  }
  it.each(["work","code"] as const)("a completed ordinary %s run on the same actual binding can still edit its last turn",async mode=>{
    const f=await setup(mode);edge.permission="read-only";const binding=f.store.getWorkspaceBinding(f.id)!;
    await completedTurn(f,"first-user","first-answer");
    const ack=await f.begin(taskInput(binding,"first-user","first-answer","edited-answer"));
    expect(ack.success).toBe(true);await settleTurn(f);
    expect(f.store.getSession(f.id)?.messages.at(-2)?.content).toBe("Revised synthetic question");
  });
  it.each((["work","code"] as const).flatMap(mode=>[false,true].map(conflict=>({mode,conflict}))))("applies the authenticated canonical $mode turn edit to memory on the existing AGUI route (old conflicting fact=$conflict)",async({mode,conflict})=>{
    const f=await setup(mode,false,true);edge.permission="read-only";
    try{
      const binding=f.store.getWorkspaceBinding(f.id)!;
      await completedTurn(f,"before-question","before-answer",conflict?"Remember: I prefer Chinese":"An ordinary synthetic note");
      expect((await f.memory!.settingsHost.getState(f.panelEvent as never)).facts).toMatchObject(conflict?[
        {assertion:"用户回复语言：zh",sourceRef:{binding:{messageId:"before-question",contentRevision:1}}}]:[]);
      const input=taskInput(binding,"before-question","before-answer","edited-answer");
      input.workCodeTurnEdit.text="Remember: I prefer English";
      const ack=await f.begin(input);expect(ack.success).toBe(true);await settleTurn(f);
      const panel=await f.memory!.settingsHost.getState(f.panelEvent as never);
      if(conflict){
        // Rev1 is no longer usable. Its under-review fact cannot be silently replaced either.
        expect(panel.facts).toHaveLength(0);expect(f.editOutcomes).toMatchObject([{status:"recorded"},{status:"needs-confirmation",reason:"fact-under-review"}]);
      }else{
        expect(panel.facts).toMatchObject([{assertion:"用户回复语言：en",sourceRef:{binding:{sessionId:f.id,messageId:"before-question",contentRevision:2}}}]);
        expect(f.editOutcomes).toMatchObject([{status:"recorded"}]);
      }
      expect(panel.candidates).toHaveLength(0);
    }finally{await f.memory!.close()}
  },30_000);
  it.each(["replace","revoke","recreate"] as const)("an actual completed turn cannot be edited after %s of its original grant, but a fresh completed turn can",async(kind)=>{
    const f=await setup("code"),clock=vi.spyOn(Date,"now").mockReturnValue(1900000000000);
    try{
      const binding=await f.bind(),scope=f.owner.scope(f.id)!;
      await completedTurn(f,"first-user","first-answer");
      const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
      const transcript=getConversationTranscriptStore(edge.profile),before=(await transcript.read(f.id)).entries;
      if(kind==="revoke")f.store.clearWorkspaceBinding(f.id);
      if(kind==="recreate"){f.owner.forget(f.id);f.owner.created(f.id,"code",false);}
      const fresh=await f.bind();expect(fresh.boundAt).toBe(binding.boundAt);expect(fresh.bindingId).not.toBe(binding.bindingId);expect(scope.current()).toBe(false);
      edge.subscriber=undefined;edge.runOptions=undefined;
      const old=await f.begin(taskInput(binding,"first-user","first-answer","edited-answer")).then(ack=>({ack}),error=>({error}));
      const invoked=Boolean(edge.subscriber);
      if(invoked)await settleTurn(f);
      const stale={invoked,unchanged:JSON.stringify((await transcript.read(f.id)).entries)===JSON.stringify(before),user:f.store.getSession(f.id)?.messages.at(-2)?.content};
      await completedTurn(f,"fresh-user","fresh-answer");
      const edited=await f.begin(taskInput(fresh,"fresh-user","fresh-answer","fresh-edited"));
      expect(edited.success).toBe(true);await settleTurn(f);
      expect(stale).toEqual({invoked:false,unchanged:true,user:"Original synthetic question"});
      expect("error" in old||("ack" in old&&!old.ack.success)).toBe(true);
    }finally{clock.mockRestore();}
  });

  it("a committed canonical answer whose actual Main run failed cannot gain edit proof by changing displayed terminal status",async()=>{
    const f=await setup("code");
    const binding=f.store.getWorkspaceBinding(f.id)!;
    f.store.upsertMessage(f.id,{id:"failed-user",role:"user",content:"Original synthetic question",at:Date.now()});
    f.store.upsertMessage(f.id,{id:"failed-answer",role:"model",content:"",at:Date.now(),answersUserMessageId:"failed-user"});
    const ack=await f.begin({userTurnId:"failed-user",assistantTurnId:"failed-answer"});expect(ack.success).toBe(true);
    await settleTurn(f,"runtime_error");
    const filename=path.join(f.store.getRootDir(),"sessions",f.id+".json"),body=JSON.parse(fs.readFileSync(filename,"utf8"));
    expect(body.messages.at(-1).runSnapshot.terminalStatus).toBe("runtime_error");
    body.messages.at(-1).runSnapshot.terminalStatus="success";
    body.messages.at(-1).content="Synthetic answer with canonical evidence.";
    fs.writeFileSync(filename,JSON.stringify(body));
    expect(f.store.getRunStatus(f.id,"failed-answer")).toMatchObject({phase:"finished",message:{runSnapshot:{terminalStatus:"success"}}});
    const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
    const transcript=getConversationTranscriptStore(edge.profile),before=(await transcript.read(f.id)).entries;
    edge.subscriber=undefined;
    await expect(f.begin(taskInput(binding,"failed-user","failed-answer","forged-edit"))).rejects.toThrow("WORK_CODE_TURN_EDIT_NO_PROOF");
    expect(edge.subscriber).toBeUndefined();expect((await transcript.read(f.id)).entries).toEqual(before);
  });
  it("a late successful terminal after same-ms regrant cannot publish edit proof into the new cell",async()=>{
    const f=await setup("code"),clock=vi.spyOn(Date,"now").mockReturnValue(1900000000000);
    try{
      const old=await f.bind();
      f.store.upsertMessage(f.id,{id:"late-user",role:"user",content:"Original synthetic question",at:Date.now()});
      f.store.upsertMessage(f.id,{id:"late-answer",role:"model",content:"",at:Date.now(),answersUserMessageId:"late-user"});
      const ack=await f.begin({userTurnId:"late-user",assistantTurnId:"late-answer"});expect(ack.success).toBe(true);
      const fresh=await f.bind();expect(fresh.boundAt).toBe(old.boundAt);expect(fresh.bindingId).not.toBe(old.bindingId);
      await settleTurn(f);
      expect(f.store.getRunStatus(f.id,"late-answer")).toMatchObject({phase:"finished",message:{runSnapshot:{terminalStatus:"success"}}});
      const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
      const transcript=getConversationTranscriptStore(edge.profile),before=(await transcript.read(f.id)).entries;edge.subscriber=undefined;
      await expect(f.begin(taskInput(fresh,"late-user","late-answer","late-edit"))).rejects.toThrow("WORK_CODE_TURN_EDIT_NO_PROOF");
      expect(edge.subscriber).toBeUndefined();expect((await transcript.read(f.id)).entries).toEqual(before);
    }finally{clock.mockRestore();}
  });
  it("a local review opened by the actual AGUI parent cannot consume its preview after same-ms regrant",async()=>{
    const f=await setup("code",true),clock=vi.spyOn(Date,"now").mockReturnValue(1900000000000);
    const git=(...args:string[])=>execFileSync("git",["-c","core.autocrlf=false","-c","user.name=Fixture","-c","user.email=fixture@example.invalid",...args],{cwd:edge.root,windowsHide:true,encoding:"utf8",env:{...Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.toUpperCase().startsWith("GIT_"))),GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:process.platform==="win32"?"NUL":"/dev/null"}});
    git("init","--initial-branch=main","--template=");
    fs.writeFileSync(path.join(edge.root,"fixture.txt"),"before\n");git("add","--","fixture.txt");git("commit","--no-gpg-sign","-m","Synthetic base");
    fs.writeFileSync(path.join(edge.root,"fixture.txt"),"after\n<<<<<<< conflict\n");git("add","--","fixture.txt");
    const {createGitService}=await import("../../platform/git/git-service");
    const gitService=createGitService({getSession:f.store.getSessionForWorkspaceAccess,resolveExecutable:async()=>({command:"git",source:"system",version:"fixture"})});
    const {sessionRunOwners}=await import("./session-run-owners");
    const {createLocalCodeReviewConfirmation}=await import("../sessions/code-review-confirmation");
    const {registerCodeReviewConfirmationIpc}=await import("../sessions/code-review-confirmation-ipc");
    const {createIpcScope}=await import("../../base/ipc/ipc-scope");
    // Same current production composition currently used in default-dependencies.
    const controller=createLocalCodeReviewConfirmation({git:gitService,currentRun:id=>sessionRunOwners.get(id)?.localCodeReview,binding:id=>{const session=f.store.getSession(id);return session?.mode==="code"?session.workspaceBinding:undefined;}});
    const ipc=createIpcScope();const registration=registerCodeReviewConfirmationIpc({ipc,controller,getChatContents:()=>f.contents,getActiveTarget:()=>f.targets.getActive(),captureTargetSignal:()=>f.targets.captureActiveSignal()});
    const preview=()=>f.invoke(IPC.CODE_REVIEW_PREVIEW,{sessionId:f.id,view:"staged",paths:["fixture.txt"]});
    try{
      const original=await f.bind();await f.start();const parent=sessionRunOwners.get(f.id)?.localCodeReview;expect(parent).toBeDefined();
      const first=await preview();expect(first.status).toBe("preview");
      const newer=await f.bind();expect(newer.boundAt).toBe(original.boundAt);expect(newer.bindingId).not.toBe(original.bindingId);expect(sessionRunOwners.get(f.id)?.localCodeReview).toBe(parent);
      const diff=vi.spyOn(gitService,"localReviewDiff");const before=git("diff","--cached");
      const result=await f.invoke(IPC.CODE_REVIEW_CONFIRM,{sessionId:f.id,previewId:first.previewId});
      const stale={status:result.status,reads:diff.mock.calls.length,unchanged:git("diff","--cached")===before};
      f.finish();await f.waitHook();await f.start();
      const next=await preview();expect(next.status).toBe("preview");
      expect((await f.invoke(IPC.CODE_REVIEW_CONFIRM,{sessionId:f.id,previewId:next.previewId})).status).toBe("reviewed");
      f.finish();await f.waitHook();expect(stale).toEqual({status:"stale",reads:0,unchanged:true});expect(requests).toEqual([]);
    }finally{registration.dispose();ipc.dispose();await gitService.dispose();clock.mockRestore();}
  });
  it("an actual empty scratch opened outside during a parent ABA never receives payload",async()=>{
    const f=await setup();await f.start();
    const parent=path.join(edge.root,"learn"),moved=path.join(edge.base,"old-parent"),outside=path.join(edge.base,"outside-parent");
    fs.mkdirSync(outside);const before=f.bytes();fs.writeFileSync(path.join(outside,"sentinel"),"untouched");
    let externalScratch:string|undefined,handleId:bigint|undefined;
    edge.scratchDuringOpen=async(absolute,open)=>{
      edge.scratchDuringOpen=undefined;
      fs.renameSync(parent,moved);fs.symlinkSync(outside,parent,"junction");
      try{const actual=await open();externalScratch=fs.realpathSync(absolute);handleId=(await actual.stat({bigint:true})).ino;expect(path.dirname(externalScratch!)).toBe(outside);expect(fs.statSync(externalScratch!,{bigint:true}).size).toBe(0n);return actual;}
      finally{fs.unlinkSync(parent);fs.renameSync(moved,parent);}
    };
    try{
      f.finish();await vi.waitFor(()=>expect(externalScratch).toBeDefined());
      await Promise.resolve(f.edit.mock.results.at(-1)?.value).catch(()=>undefined);await tick();
      expect(fs.statSync(externalScratch!,{bigint:true}).ino).toBe(handleId);
      const stale={bytes:fs.statSync(externalScratch!).size,writes:edge.scratchWrites.length,renames:edge.scratchRenames.length,unchanged:f.bytes()===before,sentinel:fs.readFileSync(path.join(outside,"sentinel"),"utf8")};
      await f.fresh();expect(stale).toEqual({bytes:0,writes:0,renames:0,unchanged:true,sentinel:"untouched"});
    }finally{edge.scratchDuringOpen=undefined;}
  });
});
