import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Observable } from "rxjs";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import type { WebContents } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import type { BuildOptionsDeps } from "../../agent/runtime/build-options";
import type { FireflyRunOptions } from "../../agent/runtime/firefly-agent";

const edge=vi.hoisted(()=>({base:"",profile:"",a:"",b:"",contents:undefined as any,window:undefined as any,
  handlers:new Map<string,(event:any,input?:any)=>any>(),pick:vi.fn(),subscriber:undefined as any,runOptions:undefined as any,level:"full" as "full"|"read-only"|"per-action",wire:false}));
vi.mock("electron",()=>({app:{isPackaged:false,getPath:()=>edge.profile},BrowserWindow:{getAllWindows:()=>[],fromWebContents:(w:unknown)=>w===edge.contents?edge.window:null},
  ipcMain:{handle:(id:string,handler:(event:any,input?:any)=>any)=>edge.handlers.set(id,handler)},dialog:{showOpenDialog:edge.pick},shell:{}}));
vi.mock("../../platform/permission/permission",async original=>({...await original<typeof import("../../platform/permission/permission")>(),getCurrentLevel:()=>edge.level,cancelPendingApprovalsForRun:vi.fn()}));
vi.mock("../../agent/tools/history-tools",()=>({indexConversationTurn:vi.fn()}));
vi.mock("../../agent/runtime/firefly-agent",async original=>({...await original<typeof import("../../agent/runtime/firefly-agent")>(),FireflyAgent:class{
  lastResult={reply:"Synthetic plan discussion reply",toolResults:[]};
  runWithEvents(options:any){edge.runOptions=options;return new Observable(subscriber=>{edge.subscriber=subscriber;subscriber.next({type:"RUN_STARTED",runId:options.runId});});}
}}));
beforeEach(async()=>{
  vi.resetModules();edge.handlers.clear();edge.pick.mockReset();edge.level="full";edge.wire=false;edge.subscriber=undefined;edge.runOptions=undefined;
  edge.base=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-plan-owner-"));
  edge.a=path.join(edge.base,"project-a");edge.b=path.join(edge.base,"project-b");
  fs.mkdirSync(edge.a);fs.mkdirSync(edge.b);
  const isolate=path.join(edge.base,"profile"),standard=path.join(edge.base,"unused-production");fs.mkdirSync(isolate);fs.mkdirSync(standard);
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+isolate],env:{},isPackaged:false,productionAppData:standard})).dataRoot;
  vi.stubGlobal("fetch",vi.fn(async()=>{throw Error("Offline plan workspace fixture");}));
});
afterEach(()=>{
  edge.subscriber?.unsubscribe();if(!edge.wire)expect(fetch).not.toHaveBeenCalled();vi.unstubAllGlobals();vi.restoreAllMocks();
  fs.rmSync(edge.base,{recursive:true,force:true});
});

async function setup(){
  const contents=Object.assign(new EventEmitter(),{id:809,mainFrame:{},isDestroyed:()=>false,send:vi.fn()});
  edge.contents=contents;edge.window={webContents:contents,isDestroyed:()=>false};
  const event={sender:contents,senderFrame:contents.mainFrame};
  const store=await import("../sessions/chats-store"),{registerChatsIpc}=await import("../sessions/chats-ipc");
  const {createWorkspaceBindingOwner}=await import("../sessions/workspace-binding-owner");
  const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const owner=createWorkspaceBindingOwner();
  registerChatsIpc(undefined,{workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  const invoke=(channel:string,input?:unknown)=>edge.handlers.get(channel)!(event,input);
  const id=invoke(IPC.CHATS_CREATE,{mode:"code"}).id as string;
  const bind=async(root:string)=>{
    targets.setActive({sender:contents as unknown as WebContents,mode:"code",sessionId:id,rendererTargetId:"plan-page"});
    edge.pick.mockResolvedValueOnce({canceled:false,filePaths:[root]});
    const choice=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"code"});
    expect(choice).toMatchObject({ok:true,selectionRef:expect.any(String)});
    const result=await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:choice.path,selectionRef:choice.selectionRef});
    expect(result).toMatchObject({ok:true});return store.getWorkspaceBinding(id)!;
  };
  const {buildAgentRunOptions}=await import("../../agent/runtime/build-options");
  const {prepareAgentLoopRun,admitQueuedPlanAtDispatch}=await import("../../agent/runtime/adapter/run-preparation");
  const {prepareToolRuntime}=await import("../../agent/runtime/adapter/tool-runtime");
  const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher");
  const plan=await import("../../agent/tools/plan-mode");
  const {workspaceBindingEpochReader}=await import("../../agent/runtime/run-local-retrieval");
  const dependencies={
    getWorkspaceBinding:store.getWorkspaceBinding,getCurrentSessionMode:(id:string)=>store.getSessionKind(id)?.mode,
    getWorkspaceBindingEpoch:workspaceBindingEpochReader(store),captureWorkspaceBindingForRun:store.captureWorkspaceBindingForRun,
    loadModelSettings:()=>({provider:"OpenAI",model:"offline-fixture",baseUrl:"https://unused-fixture.invalid/v1",explicitTransport:"openai",apiKey:"synthetic-only",contextWindowTokens:128000}),
    chatRequestTimeoutMs:2000,normalizeChatMessages:(messages:unknown[])=>messages,
    toolRegistry:{getEnabled:()=>[],getEnabledToolsForMode:()=>[]},loadGeneralSettings:()=>({}),loadUserProfile:()=>({}),buildToolSystemPrompt:()=>"",buildSoulSystemBasePrompt:()=>"",buildModePrompt:()=>"",
    buildEnvironmentContext:()=>"",buildRelationshipContext:async()=>"",buildAlwaysOnContext:async()=>"",buildToneInjection:()=>"",
    } as unknown as BuildOptionsDeps;
  let serial=0;
  const build=async():Promise<FireflyRunOptions>=>{
    const result=await buildAgentRunOptions({mode:"code",executionMode:"work",sessionId:id,messages:[{role:"user",content:"Synthetic plan"}]},dependencies);
    return {...result.options,conversationMode:"code",runId:"fixture-plan-"+(++serial)};
  };
  const open=async(queued=false)=>{
    const config=await build(),signal=new AbortController().signal;
    const prepared=await prepareAgentLoopRun(config,signal,{deferApprovedPlanUntilLease:queued});
    const runtime=prepareToolRuntime({options:config,prepared,signal,sendBaseEvent:()=>{}});
    const dispatch=(name:string,args:unknown={})=>dispatchToolCall({name,id:name+"-"+(++serial),arguments:JSON.stringify(args)},
      {tools:prepared.tools,state:{todoItems:[],uncertainEffects:[]},toolContext:runtime.toolContext,checkPermission:runtime.checkPermission});
    const close=async()=>{runtime.quiesceExecution();await runtime.closeDesktop();prepared.runStore.markTerminal(prepared.runId,"completed");};
    return {config,signal,prepared,runtime,dispatch,close};
  };
  return {id,owner,store,bind,build,open,plan,prepareAgentLoopRun,admitQueuedPlanAtDispatch,invoke,contents};
}
const payload="# Synthetic proposed work\n- [ ] PLAN_SECRET_FROM_A";
async function draft(f:Awaited<ReturnType<typeof setup>>){
  const run=await f.open();try{
    expect((await run.dispatch("enter_plan_mode")).outcome).toBe("success");
    expect((await run.dispatch("write_plan",{content:payload})).outcome).toBe("success");
    const filename=f.plan.getPlanPath(f.id);expect(fs.readFileSync(filename,"utf8")).toBe(payload);
    return filename;
  }finally{await run.close();}
}
function approve(f:Awaited<ReturnType<typeof setup>>,filename:string){
  expect(f.plan.moveToReview(f.id)).toBe(true);
  const review=f.plan.getPlanReview(f.id),text=fs.readFileSync(filename,"utf8");
  const preview=f.plan.recordPlanPreview(f.id,review,text);
  expect(f.plan.approvePlan(f.id,preview,text)).toBe(true);
}
describe("actual ordinary Code plan dispatcher and both runtime preparation paths",()=>{
  it("a normal legal enter/write plan uses its selected root and an explicit new plan can use a new root",async()=>{
    const f=await setup();await f.bind(edge.a);const a=await draft(f);
    expect(path.relative(edge.a,path.resolve(a)).startsWith("..")).toBe(false);
    f.plan.exitPlanMode(f.id);await f.bind(edge.b);const b=await draft(f);
    expect(path.relative(edge.b,path.resolve(b)).startsWith("..")).toBe(false);
    expect(a).not.toBe(b);expect(fs.readFileSync(a,"utf8")).toBe(payload);
  });
  it.each(["different-root","same-root-same-ms"] as const)("an actual ordinary plan cannot write the old path after %s same-session grant",async kind=>{
    const f=await setup();vi.spyOn(Date,"now").mockReturnValue(1900000000000);const original=await f.bind(edge.a);const a=await draft(f),before=fs.readFileSync(a,"utf8");
    const selected=kind==="same-root-same-ms"?edge.a:edge.b;const fresh=await f.bind(selected);expect(fresh.boundAt).toBe(original.boundAt);expect(fresh.bindingId).not.toBe(original.bindingId);
    let written=false;
    try{const run=await f.open();try{written=(await run.dispatch("write_plan",{content:"UNAUTHORIZED_OLD_PLAN_REWRITE"})).outcome==="success";}finally{await run.close();}}catch{/* A revoked plan may deny run preparation itself. */}
    const stale={written,unchanged:fs.readFileSync(a,"utf8")===before};
    f.plan.exitPlanMode(f.id);const b=await draft(f);
    expect(path.relative(selected,path.resolve(b)).startsWith("..")).toBe(false);
    expect(stale).toEqual({written:false,unchanged:true});
  });
  it.each(["different-root","same-root-same-ms"] as const)("an approved old plan cannot enter the ordinary fresh run context after %s rebinding",async kind=>{
    const f=await setup();vi.spyOn(Date,"now").mockReturnValue(1900000000000);const original=await f.bind(edge.a);const a=await draft(f);approve(f,a);
    const next=await f.bind(kind==="same-root-same-ms"?edge.a:edge.b);expect(next.boundAt).toBe(original.boundAt);expect(next.bindingId).not.toBe(original.bindingId);
    let leaked=false,unrestricted=false;
    try{const run=await f.open();try{leaked=JSON.stringify(run.prepared.runMessages).includes("PLAN_SECRET_FROM_A");unrestricted=run.prepared.planState==="NORMAL";}finally{await run.close();}}catch{/* Explicit abort is acceptable. */}
    expect({leaked,unrestricted}).toEqual({leaked:false,unrestricted:false});
  });
  it.each(["different-root","same-root-same-ms"] as const)("actual queued plan dispatch rejects %s retirement",async kind=>{
    const f=await setup();vi.spyOn(Date,"now").mockReturnValue(1900000000000);const original=await f.bind(edge.a);const a=await draft(f);approve(f,a);
    const queued=await f.open(true);
    expect(queued.prepared.queuedApprovedPlan).toBeDefined();
    expect(JSON.stringify(queued.prepared.runMessages)).not.toContain("PLAN_SECRET_FROM_A");
    try{
      const fresh=await f.bind(kind==="same-root-same-ms"?edge.a:edge.b);expect(fresh.boundAt).toBe(original.boundAt);expect(fresh.bindingId).not.toBe(original.bindingId);
      const late=await f.admitQueuedPlanAtDispatch(queued.config,queued.prepared,queued.signal).then(value=>({value}),error=>({error}));
      expect("error" in late).toBe(true);
      const stored=queued.prepared.runStore.get(queued.prepared.runId);
      expect(JSON.stringify(stored?.messages)).not.toContain("PLAN_SECRET_FROM_A");
    }finally{await queued.close();}
  });
  it("a plan-write exception under read-only does not grant arbitrary .gitignore modification",async()=>{
    const f=await setup();await f.bind(edge.a);edge.level="read-only";
    const ignored=path.join(edge.a,".gitignore"),before="# User-authored ignore\nprivate.txt\n";fs.writeFileSync(ignored,before);
    const run=await f.open();try{
      expect((await run.dispatch("enter_plan_mode")).outcome).toBe("success");
      await run.dispatch("write_plan",{content:payload});
      expect(fs.readFileSync(ignored,"utf8")).toBe(before);
    }finally{await run.close();}
  });
});

describe("registered AGUI plan review uses the original plan grant",()=>{
  async function openReview(f:Awaited<ReturnType<typeof setup>>){
    const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime");
    const {toolRegistry}=await import("../../tooling/registry/tool-registry");
    const profile={id:"plan-fixture",provider:"OpenAI",model:"offline-fixture",baseUrl:"https://unused-fixture.invalid/v1",apiKey:"synthetic-only",explicitTransport:"openai",contextWindowTokens:128000};
    const settings={...profile,modelProfiles:[profile],defaultModelProfileId:profile.id,chatRequestTimeoutSec:5};
    const runtime=createAgentRuntime({chatsStore:f.store,toolRegistry,loadModelSettings:()=>settings,loadGeneralSettings:()=>({}),loadUserProfile:()=>({}),
      socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},
      getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",
      defaultMemory:{openRun:()=>{throw Error("No foreground provider in fixture");}}} as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
    const {registerAgUiIpc,hasActiveConversationRun}=await import("./agui-bridge");
    const {registerChoiceIpc,cancelPendingChoicesForRun}=await import("../../platform/interaction/user-choice");
    registerChoiceIpc();registerAgUiIpc(runtime.buildOptions,async()=>{},()=>edge.window);
    const ack=await f.invoke(IPC.AGUI_RUN,{sessionId:f.id,executionMode:"work",messages:[{role:"user",content:"Review synthetic plan"}]});
    expect(ack.success).toBe(true);f.contents.send.mockClear();
    edge.subscriber.next({type:"RUN_FINISHED",runId:ack.runId,result:{status:"success",externalEffectsMayContinue:false}});edge.subscriber.complete();
    const events=()=>f.contents.send.mock.calls.filter(([channel])=>channel===IPC.AGUI_EVENT).map(([,packet])=>packet);
    return {ack,events,close:async()=>{cancelPendingChoicesForRun(ack.runId);await vi.waitFor(()=>expect(hasActiveConversationRun()).toBe(false));}};
  }
  it.each(["different-root","same-root-same-ms"] as const)("actual plan review rejects confirmation after %s rebind",async kind=>{
    const f=await setup();vi.spyOn(Date,"now").mockReturnValue(1900000000000);const original=await f.bind(edge.a);const a=await draft(f);
    const review=await openReview(f);
    try{
      await vi.waitFor(()=>expect(review.events().some(x=>x.name==="firefly.choice")).toBe(true));
      expect(review.events().find(x=>x.name==="firefly.plan.review")?.value.planContent).toBe(payload);
      const card=review.events().find(x=>x.name==="firefly.choice").value;
      const interactionId=card.interactionId??card.id;expect(interactionId).toBeTypeOf("string");
      const fresh=await f.bind(kind==="same-root-same-ms"?edge.a:edge.b);expect(fresh.boundAt).toBe(original.boundAt);expect(fresh.bindingId).not.toBe(original.bindingId);
      const actualRead=vi.spyOn(fs.promises,"readFile");
      await f.invoke(IPC.CHOICE_RESOLVE,{id:interactionId,answer:{requestId:interactionId,answers:[{field:"plan_decision",selectedValues:["approve"]}]}});
      await review.close();await new Promise(resolve=>setTimeout(resolve,30));
      const reads=actualRead.mock.calls.filter(([file])=>typeof file==="string"&&path.resolve(file)===path.resolve(a)).length;
      expect({reads,approved:review.events().some(x=>x.name==="firefly.plan.approved"),executing:f.plan.getPlanState(f.id)==="EXECUTING"}).toEqual({reads:0,approved:false,executing:false});
    }finally{await review.close();}
  });
  it("actual preview awaiting the old path does not publish its bytes after same-root retirement",async()=>{
    const f=await setup();const original=await f.bind(edge.a);const a=await draft(f);
    const g=pause(),actualRead=fs.promises.readFile.bind(fs.promises);
    let intercepted=0;
    const read=vi.spyOn(fs.promises,"readFile").mockImplementation((async(...args:any[])=>{
      const value=await (actualRead as any)(...args);
      if(typeof args[0]==="string"&&path.resolve(args[0])===path.resolve(a)&&intercepted++===0)await g.wait();
      return value;
    }) as typeof fs.promises.readFile);
    const review=await openReview(f);
    try{
      await g.arrived;const fresh=await f.bind(edge.a);expect(fresh.bindingId).not.toBe(original.bindingId);
      g.release();await new Promise(resolve=>setTimeout(resolve,50));
      const events=review.events();
      expect({reads:intercepted,published:events.some(x=>x.name==="firefly.plan.review"&&x.value.planContent===payload),choice:events.some(x=>x.name==="firefly.choice")}).toEqual({reads:1,published:false,choice:false});
    }finally{g.release();read.mockRestore();await review.close();}
  });
});

function pause(){let release!:()=>void,reached!:()=>void;return (()=>{const arrived=new Promise<void>(resolve=>{reached=resolve;});const held=new Promise<void>(resolve=>{release=resolve;});return {arrived,release,wait:()=>{reached();return held;}};})();}
function installSyntheticWire(respond?:()=>Promise<void>){
  edge.wire=true;const requests:string[]=[];
  vi.mocked(fetch).mockImplementation(async(input,init)=>{
    const request=new Request(input,init);
    expect(new URL(request.url).hostname).toBe("unused-fixture.invalid");
    const body=await request.json();requests.push(JSON.stringify(body));await respond?.();
    const message={role:"assistant",content:"Synthetic offline adapter reply"};
    const usage={prompt_tokens:80,completion_tokens:8,total_tokens:88};
    if(!body.stream)return Response.json({choices:[{index:0,message,finish_reason:"stop"}],usage});
    return new Response([{choices:[{index:0,delta:message,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:"stop"}]},{choices:[],usage}]
      .map(event=>"data: "+JSON.stringify(event)+"\n\n").join("")+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
  });
  return requests;
}
describe("ordinary adapter terminal and queued synthetic provider wire",()=>{
  it.each([false,true])("actual adapter terminal after regrant never rereads old files; captured after=%s",async captured=>{
    const f=await setup();const original=await f.bind(edge.a);
    const config=await f.build(),runId=config.runId!,note=path.join(edge.a,"review.txt");
    fs.writeFileSync(note,"Synthetic baseline\n");
    const {getRunReviewTracker}=await import("../../agent/review/run-review-tracker");
    const tracker=getRunReviewTracker(edge.profile);
    const snapshot=(bytes:Buffer)=>({exists:true,kind:"file" as const,canonicalPath:note,size:bytes.length,bytes,identity:{deviceId:"00000000000000000000000000000007",fileId:"00000000000000000000000000000042"}});
    tracker.captureBefore(runId,note,"review.txt",captured?snapshot(fs.readFileSync(note)):undefined,{userQuery:"Synthetic terminal review",conversationId:f.id,runId,mode:"code",resolvedWorkspaceRoot:edge.a,fileAccessLevel:"full"});
    const observed="Synthetic observed change\n";
    if(captured)tracker.recordHandleAfter(runId,note,snapshot(Buffer.from(observed)));
    fs.writeFileSync(note,"Unrelated live current-only content\n");
    const g=pause(),wire=installSyntheticWire(()=>g.wait());
    const {runAgentLoopWithAdapter}=await import("../../agent/runtime/agent-loop-adapter");
    const run=runAgentLoopWithAdapter(config,new AbortController().signal,()=>{});
    try{
      expect(await Promise.race([g.arrived.then(()=>true),run.then(()=>false)])).toBe(true);
      const fresh=await f.bind(edge.a);expect(fresh.bindingId).not.toBe(original.bindingId);
      const read=vi.spyOn(fs,"readFileSync"),liveRead=vi.spyOn(tracker as any,"readFileSafe"),meta=vi.spyOn(tracker as any,"computeFileMeta");
      g.release();
      try{
        const outcome=await run;expect(outcome.terminal?.status).toBe("success");
        const reads=read.mock.calls.filter(([file])=>typeof file==="string"&&path.resolve(file)===path.resolve(note)).length;
        const review=tracker.loadReview(runId);
        expect(reads).toBe(0);expect(liveRead).not.toHaveBeenCalled();expect(meta).not.toHaveBeenCalled();
        if(captured){expect(review?.files).toHaveLength(1);expect(JSON.stringify(review)).toContain(observed.trim());}
        else expect(review).toBeNull();
        expect(JSON.stringify(review)).not.toContain("Unrelated live current-only");
        expect(wire).toHaveLength(1);
      }finally{read.mockRestore();liveRead.mockRestore();meta.mockRestore();}
    }finally{g.release();await run.catch(()=>undefined);}
  });
  it.each([false,true])("actual queued adapter only sends approved plan under original cell; regrant=%s",async regrant=>{
    const f=await setup(),clock=vi.spyOn(Date,"now").mockReturnValue(1900000000000),original=await f.bind(edge.a);
    const file=await draft(f);approve(f,file);
    const config=await f.build();clock.mockRestore();
    const wire=installSyntheticWire(),g=pause();
    const {repositoryTaskWriteLeases}=await import("../../platform/git/task-write-leases");
    const acquire=repositoryTaskWriteLeases.acquire.bind(repositoryTaskWriteLeases);
    const watch=vi.spyOn(repositoryTaskWriteLeases,"acquire").mockImplementationOnce(async(...args)=>{const lease=await acquire(...args);await g.wait();return lease;});
    const {runAgentLoopWithAdapter}=await import("../../agent/runtime/agent-loop-adapter");
    const run=runAgentLoopWithAdapter(config,new AbortController().signal,()=>{});
    try{
      expect(await Promise.race([g.arrived.then(()=>true),run.then(()=>false)])).toBe(true);
      if(regrant){const newClock=vi.spyOn(Date,"now").mockReturnValue(1900000000000);try{const fresh=await f.bind(edge.a);expect(fresh.boundAt).toBe(original.boundAt);expect(fresh.bindingId).not.toBe(original.bindingId);}finally{newClock.mockRestore();}}
      g.release();const result=await run;
      if(regrant){expect(wire).toEqual([]);expect(result.terminal?.status).not.toBe("success");}
      else{expect(result.terminal?.status).toBe("success");expect(wire).toHaveLength(1);expect(wire[0]).toContain("PLAN_SECRET_FROM_A");}
    }finally{g.release();await run.catch(()=>undefined);watch.mockRestore();}
  });
});

it("actual adapter cannot send an old approved plan after same-cell replacement during final context assembly",async()=>{
  const f=await setup();const original=await f.bind(edge.a),file=await draft(f);approve(f,file);
  const approved=f.plan.getApprovedPlan(f.id);expect(approved).toBeDefined();
  const config=await f.build(),g=pause(),wire=installSyntheticWire();
  const {runAgentLoopWithAdapter}=await import("../../agent/runtime/agent-loop-adapter");
  const pending=runAgentLoopWithAdapter({...config,collectTurnPluginContext:async()=>{await g.wait();return "";}},new AbortController().signal,()=>{});
  try{
    expect(await Promise.race([g.arrived.then(()=>true),pending.then(()=>false)])).toBe(true);
    const updated="# Synthetic replacement\n- [ ] PLAN_NEW";
    fs.writeFileSync(file,updated);
    expect(f.plan.reopenChangedPlan(f.id,approved,updated)).toBe(true);
    approve(f,file);
    expect(f.plan.getApprovedPlan(f.id)).not.toBe(approved);
    expect(f.store.getWorkspaceBinding(f.id)?.bindingId).toBe(original.bindingId);
    g.release();const result=await pending;
    expect(wire).toEqual([]);expect(result.terminal?.status).not.toBe("success");
    expect(f.plan.getPlanState(f.id)).toBe("EXECUTING");
  }finally{g.release();await pending.catch(()=>undefined);}
});

describe("ordinary Work without a selected project",()=>{
  it.each(["[sticker:firefly-peek]","hello"])("returns a stable selection error without calling the runtime for %s",async content=>{
    const f=await setup();
    const id=f.invoke(IPC.CHATS_CREATE,{mode:"work"}).id;
    const build=vi.fn(async()=>{throw Error("runtime must not start");});
    const {registerAgUiIpc}=await import("./agui-bridge");
    registerAgUiIpc(build,async()=>{},()=>edge.window);
    await expect(f.invoke(IPC.AGUI_RUN,{sessionId:id,messages:[{role:"user",content}]})).rejects.toThrow(/^WORKSPACE_SELECTION_REQUIRED$/);
    expect(build).not.toHaveBeenCalled();
  });
  it("preserves the recovery error and does not report a selection for a non-current bound directory",async()=>{
    const f=await setup();
    const build=vi.fn(async()=>{throw Error("runtime must not start");});
    const {registerAgUiIpc}=await import("./agui-bridge");
    registerAgUiIpc(build,async()=>{},()=>edge.window);
    const body={sessionId:f.id,messages:[{role:"user",content:"hello"}]};
    const observed=vi.fn();
    expect(f.store.captureWorkspaceBindingForAccess(f.id,()=>false,observed)).toBeNull();
    expect(observed).not.toHaveBeenCalled();
    await expect(f.invoke(IPC.AGUI_RUN,{...body,resumeFromRunId:"synthetic-resume"})).rejects.toThrow(/^AGENT_RUN_RECOVERY_WORKSPACE_MISMATCH$/);
    await f.bind(edge.a);
    fs.renameSync(edge.a,path.join(edge.base,"moved-project"));
    await expect(f.invoke(IPC.AGUI_RUN,body)).rejects.toThrow(/^WORKSPACE_AUTHORITY_REVOKED$/);
    expect(build).not.toHaveBeenCalled();
  });
});

describe("Main records the actual fresh Work admission refusal",()=>{
  it("retains only the authenticated never-admitted pair after the renderer settles failure and selects a folder",async()=>{
    const f=await setup();
    const id=f.invoke(IPC.CHATS_CREATE,{mode:"work"}).id as string;
    const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
    targets.setActive({sender:f.contents as unknown as WebContents,mode:"work",sessionId:id,rendererTargetId:"work-page"});
    const build=vi.fn(async()=>{throw Error("runtime must not start");});
    const {registerAgUiIpc}=await import("./agui-bridge");
    registerAgUiIpc(build,async()=>{},()=>edge.window);
    const user="rejected-sticker",assistant="rejected-placeholder",content="[sticker:firefly-peek]",at=Date.now();
    expect(await f.invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:id,entry:{id:user,rawContent:content,visibleContent:"",userSticker:"firefly-peek"}})).toMatchObject({ok:true});
    expect(await f.invoke(IPC.CHATS_PENDING_CLAIM,id)).toMatchObject({ok:true,claimed:true,userMessage:{id:user,content}});
    const reply={id:assistant,role:"model",content:"",answersUserMessageId:user,at:at+1};
    expect(await f.invoke(IPC.CHATS_APPEND,{id,message:reply})).toMatchObject({id});
    expect(await f.invoke(IPC.CHATS_UPSERT,{id,message:{...reply,runSnapshot:{status:"running",updatedAt:at+1}}})).toMatchObject({id});
    await expect(f.invoke(IPC.AGUI_RUN,{sessionId:id,messages:[{role:"user",content}],userTurnId:user,assistantTurnId:assistant})).rejects.toThrow(/^WORKSPACE_SELECTION_REQUIRED$/);
    expect(build).not.toHaveBeenCalled();
    expect(await f.invoke(IPC.CHATS_UPSERT,{id,message:{...reply,processMessages:[{id:"notice",content:"workspace required"}],
      runActivity:{startedAt:at+1,reasoningMs:0,completedAt:at+2},runSnapshot:{status:"terminal",terminalStatus:"runtime_error",updatedAt:at+2}}})).toMatchObject({id});
    expect(await f.invoke(IPC.CHATS_PENDING_COMPLETE_DISPATCH,{sessionId:id,messageId:user})).toMatchObject({ok:true,cleared:true});
    expect(f.store.unadmittedWorkspacePairs(f.store.getSession(id)!)).toEqual([[user,assistant]]);
    edge.pick.mockResolvedValueOnce({canceled:false,filePaths:[edge.a]});
    const choice=await f.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"work"});
    expect(choice).toMatchObject({ok:true});
    expect(await f.invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:choice.path,selectionRef:choice.selectionRef})).toMatchObject({ok:true});
    const bound=f.store.getSession(id)!;
    expect(bound.messages.map(message=>message.id)).toEqual([user,assistant]);
    expect(f.store.unadmittedWorkspacePairs(bound)).toEqual([[user,assistant]]);
  });
});
