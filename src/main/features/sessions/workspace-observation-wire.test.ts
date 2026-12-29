import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import {EventEmitter} from "node:events";
import {randomUUID,createHash} from "node:crypto";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import type {WebContents} from "electron";
import type {TranscriptEntry} from "../../conversation/transcript/conversation-transcript-types";
import {IPC} from "../../../shared/ipc-channels";

const edge=vi.hoisted(()=>({profile:"",contents:undefined as any,window:undefined as any,
  handlers:new Map<string,(event:any,payload?:any)=>any>(),dialog:vi.fn(),approvalWindow:false}));
vi.mock("electron",()=>({
  app:{getPath:(key:string)=>{if(key==="userData")return edge.profile;throw Error("W1_PRODUCT_DATA_FORBIDDEN");}},
  BrowserWindow:{getAllWindows:()=>edge.approvalWindow&&edge.window?[edge.window]:[],fromWebContents:(sender:unknown)=>sender===edge.contents?edge.window:null},
  dialog:{showOpenDialog:edge.dialog},shell:{openPath:vi.fn()},
  ipcMain:{handle:(key:string,fn:(event:any,value?:any)=>any)=>edge.handlers.set(key,fn),on:vi.fn(),removeHandler:(key:string)=>edge.handlers.delete(key),removeListener:vi.fn()},
}));
vi.mock("../../base/storage/token-usage-store",()=>({recordModelCall:()=>undefined,recordToolCall:()=>undefined,recordUsage:vi.fn(),recordRequest:vi.fn()}));

type Scenario="stable"|"changed-content"|"changed-ignore"|"broad"|"same-ms-rebind"|"clear"|"disable-enable"|"protected-observed"|"protected-unobserved"|"exact-selected"|"selected-snapshot-edit"|"selected-snapshot-delete"|"late-clear"|"late-protected"|"protected-siblings"|"code-stable"|"code-rebind"|"code-alias-stable"|"code-alias-rebind";
type Wire={messages:Array<{role:string;content:string;tool_call_id?:string}>;stream?:boolean};
const before="FIRST-COBALT pigment",after="FRESH-COBALT pigment",other="SECOND-COBALT pigment";
const toolArgs=JSON.stringify({query:"pigment",response_format:"concise",maxMatches:50});
type ExpectedHit={path:string;line:number;column:number;preview:string};
const hit=(path:string,preview:string):ExpectedHit=>({path,line:1,column:preview.indexOf("pigment")+1,preview});
const firstRows=[hit("old.md",before),hit("other.md",other)];
// This is a 21-file behavior witness, NOT the later frozen 238-file benchmark.
// All 19 child directories contribute distinct returned rows and their rules.
const wideRows=Array.from({length:19},(_,i)=>hit("folder-"+i+"/nested-"+i+".md","NESTED-COBALT-"+i+" pigment"));
const usesSelectedFile=(s:Scenario)=>s==="exact-selected"||s==="selected-snapshot-edit"||s==="selected-snapshot-delete";
const overrideDate=1700000000123;
let home="",root="",base="",protectedRoot="";
let server:http.Server|undefined;
let baseUrl="",wire:string[],blocked:string[],serverFailures:string[];
let scenario:Scenario="stable";
let freshWireStart=-1, inspectDenial:(()=>Promise<void>)|undefined;
type ReadCase = {level:"read-only"|"per-action"|"full";selectedPath?:string;approve?:boolean;classifier?:boolean};
let fileReadArgs:string|undefined, fileReadTool:"read_file"|"ast_grep_search"="read_file";
let activeMode:"work"|"code"="work",activeTool:"search_text"|"search_code"="search_text";
const cleanup:Array<()=>void|Promise<void>>=[];
beforeEach(async()=>{
  vi.resetModules();edge.handlers.clear();edge.dialog.mockReset();edge.approvalWindow=false;fileReadArgs=undefined;fileReadTool="read_file";activeMode="work";activeTool="search_text";freshWireStart=-1;inspectDenial=undefined;scenario="stable";
  base=fs.mkdtempSync(path.join(os.tmpdir(),"ff-w1-real-owner-"));
  home=path.join(base,"test-home");root=path.join(base,"workspace");
  const isolate=path.join(base,"profile"),production=path.join(base,"unused-production");
  for(const directory of [home,root,isolate,production])fs.mkdirSync(directory);
  vi.stubEnv(process.platform==="win32"?"USERPROFILE":"HOME",home);
  vi.stubEnv("FIREFLY_PROMPT_DUMP","0");
  expect(os.homedir()).toBe(home);protectedRoot=path.join(home,".ssh");
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+isolate],env:{},isPackaged:false,productionAppData:production})).dataRoot;
  const profileRelative=path.relative(isolate,edge.profile);
  if(path.isAbsolute(profileRelative)||profileRelative===".."||profileRelative.startsWith(".."+path.sep))throw Error("profile outside synthetic isolate");
  // The runtime-profile resolver declares paths, but unlike the usual startup
  // sequence this fixture starts the real transcript owner before Chats IPC.
  fs.mkdirSync(edge.profile,{recursive:true});
  expect(fs.realpathSync(edge.profile)).toBe(edge.profile);
  fs.writeFileSync(path.join(root,"old.md"),before);
  fs.writeFileSync(path.join(root,"other.md"),other);
  fs.writeFileSync(path.join(root,".gitignore"),"# original ordinary rule\n");
  wire=[];blocked=[];serverFailures=[];
  // Real HTTP request bodies from the production SDK, not a replacement model
  // adapter or request serializer. The endpoint replies solely with scripted synthetic text.
  server=http.createServer((req,res)=>{
    let body="";req.on("data",chunk=>{body+=chunk.toString();});req.on("end",async()=>{
      if(req.method!=="POST"||!req.url?.endsWith("/chat/completions")){
        res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({data:[]}));return;
      }
      try{
        const request=JSON.parse(body) as Wire;
        if(!Array.isArray(request.messages))throw Error("missing actual wire messages");
        const physical=wire.push(body)-1,index=freshWireStart<0?physical:physical-freshWireStart;
        if(index>2||freshWireStart>=0&&index>1)throw Error("unexpected request; no retries authorized by fixture");
        if(index===1)await inspectDenial?.();
        const id=fileReadArgs!==undefined?"h4-read":freshWireStart>=0?"search-fresh":index===0?"search-first":"search-next";
        const search=index===0||(freshWireStart<0&&index===1&&scenario==="changed-ignore");
        const independent=inspectDenial && index===1;
        const message=independent?{role:"assistant",tool_calls:[{index:0,id:"independent-todo",type:"function",function:{name:"update_todo",arguments:JSON.stringify({todos:[]})}}]}:search?{role:"assistant",tool_calls:[{index:0,id,type:"function",function:{name:fileReadArgs!==undefined?fileReadTool:activeTool,arguments:fileReadArgs??toolArgs}},...(freshWireStart<0&&index===0&&scenario==="protected-siblings"?[{index:1,id:"search-sibling",type:"function",function:{name:activeTool,arguments:toolArgs}}]:[])]}:{role:"assistant",content:"synthetic W1 complete"};
        const finish=search||independent?"tool_calls":"stop";
        res.writeHead(200,{"content-type":request.stream?"text/event-stream":"application/json"});
        if(!request.stream){res.end(JSON.stringify({id:"fixture",object:"chat.completion",created:1,model:"offline-fixture",choices:[{index:0,message,finish_reason:finish}]}));return;}
        res.end([{choices:[{index:0,delta:message,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:finish}]}].map(event=>"data: "+JSON.stringify(event)+"\n\n").join("")+"data: [DONE]\n\n");
      }catch(error){serverFailures.push(String(error));res.writeHead(400);res.end("fixture refuses unexpected request");}
    });
  });
  await new Promise<void>((resolve,reject)=>{server!.once("error",reject);server!.listen(0,"127.0.0.1",resolve);});
  const address=server.address();if(!address||typeof address==="string")throw Error("fixture address missing");
  baseUrl="http://127.0.0.1:"+address.port+"/v1";
  const deny=(host:string):never=>{blocked.push(host);throw Error("W1 blocks non-loopback transport");};
  const request=http.request;
  vi.spyOn(http,"request").mockImplementation(((...args:any[])=>{
    const first=args[0],host=typeof first==="string"||first instanceof URL?new URL(first).hostname:String(first?.hostname??first?.host??"");
    if(host!=="127.0.0.1")deny(host);return Reflect.apply(request,http,args);
  }) as never);
  vi.spyOn(https,"request").mockImplementation((()=>deny("https")) as never);
  const realFetch=globalThis.fetch;
  vi.spyOn(globalThis,"fetch").mockImplementation((input,init)=>{
    const host=new URL(input instanceof Request?input.url:String(input)).hostname;
    if(host!=="127.0.0.1")deny(host);return realFetch(input,init);
  });
});
afterEach(async()=>{
  try{for(const action of cleanup.splice(0).reverse())await action();}
  finally{
    server?.closeAllConnections();await new Promise<void>(resolve=>server?.close(()=>resolve())??resolve());
    vi.restoreAllMocks();vi.unstubAllEnvs();
    if(path.dirname(base)!==path.resolve(os.tmpdir())||!path.basename(base).startsWith("ff-w1-real-owner-"))throw Error("not a fixture root");
    fs.rmSync(base,{recursive:true,force:true});
  }
  expect(blocked).toEqual([]);expect(serverFailures).toEqual([]);
});

async function setup(read?:ReadCase,sessionMode:"persistent"|"temporary"="persistent"){
  const contents=Object.assign(new EventEmitter(),{id:37,mainFrame:{},isDestroyed:()=>false,send:vi.fn()});
  edge.contents=contents;edge.window={webContents:contents,isDestroyed:()=>false};
  const event={sender:contents,senderFrame:contents.mainFrame};
  const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
  const transcript=getConversationTranscriptStore(edge.profile);
  const transcriptOwner=transcript.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:edge.profile});
  cleanup.push(()=>transcriptOwner.close());
  const store=await import("./chats-store");
  const {registerChatsIpc}=await import("./chats-ipc");
  const {createWorkspaceBindingOwner}=await import("./workspace-binding-owner");
  const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const owner=createWorkspaceBindingOwner();cleanup.push(()=>owner.dispose());
  registerChatsIpc(undefined,{workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  const invoke=(channel:string,input?:unknown)=>edge.handlers.get(channel)!(event,input);
  const id=invoke(IPC.CHATS_CREATE,{mode:activeMode}).id as string;
  const freshId=invoke(IPC.CHATS_CREATE,{mode:activeMode}).id as string;
  const select=async(target=id)=>{
    targets.setActive({sender:contents as unknown as WebContents,mode:activeMode,sessionId:target,rendererTargetId:"w1-real-fixture"});
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[root]});
    const picked=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:activeMode,sessionId:target});
    expect(picked).toMatchObject({ok:true,selectionRef:expect.any(String)});
    const time=vi.spyOn(Date,"now").mockReturnValue(overrideDate);
    try{expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:target,workspaceRoot:picked.path,selectionRef:picked.selectionRef})).toMatchObject({ok:true});}
    finally{time.mockRestore();}
    return store.getWorkspaceBinding(target)!;
  };
  const firstBinding=await select();
  const {toolRegistry}=await import("../../tooling/registry/tool-registry");
  const {registerSearchTextTool,registerSearchCodeTool}=await import("../../agent/tools/search-code-tools");
  registerSearchTextTool({native:"off"});registerSearchCodeTool({native:"off"});
  const permission=await import("../../platform/permission/permission");
  const approvalCards:import("../../../shared/permission-approval").ApprovalRequest[]=[];
  if(read){
    await import("../../agent/tools/fs-tools");
    permission.registerPermissionIpc();
    if(read.classifier){
      const {saveGovernanceSettings}=await import("../../platform/settings/governance-settings");
      expect(saveGovernanceSettings({autoModeClassifierEnabled:true})).toMatchObject({autoModeClassifierEnabled:true});
    }
    expect(invoke(IPC.PERMISSION_SET_LEVEL,read.level)).toMatchObject({ok:true,level:read.level});
    edge.approvalWindow=true;
    contents.send.mockImplementation((channel:string,card:import("../../../shared/permission-approval").ApprovalRequest)=>{
      if(channel!==IPC.PERMISSION_APPROVAL_REQUEST)return;
      approvalCards.push(card);
      queueMicrotask(()=>expect(invoke(IPC.PERMISSION_APPROVAL_RESOLVE,{id:card.id,allowed:read.approve!==false})).toMatchObject({ok:true}));
    });
  }else vi.spyOn(permission,"getCurrentLevel").mockReturnValue("per-action");
  const settings=await import("../../platform/settings/settings-facade");
  const profile={id:"w1-offline",provider:"Offline Work receipt fixture",model:"offline-fixture",baseUrl,apiKey:"synthetic-only",explicitTransport:"openai" as const,contextWindowTokens:128000};
  const modelSettings={...profile,modelProfiles:[profile],defaultModelProfileId:profile.id,chatRequestTimeoutSec:5};
  const {createSmhFixture}=await import("../../memory/context/smh-fixture.test-support");
  // The actor/SMH fixture uses the *actual* UUID returned by Main CREATE. No UUID
  // mocking or fake workspace grant is needed to get a genuine synthetic actor.
  const memory=createSmhFixture(path.join(base,"memory-fixture"),{sessionIds:[id,freshId]});
  cleanup.push(()=>memory.close());
  const {createMemorySessionModes}=await import("../../memory/context/memory-session-modes");
  const {createMemoryRunAuthority}=await import("../../memory/context/main-memory-contracts");
  const {getAdapterForConfig}=await import("../../model/providers");
  const {resolveMemoryCounter}=await import("../../agent/memory-runtime/model-counting");
  const {createDefaultRunCapture}=await import("../../agent/memory-runtime/default-run-capture");
  const {createMainMemoryRuntime}=await import("../../agent/memory-runtime/main-memory-runtime");
  const modes=createMemorySessionModes();modes.bind(id,sessionMode);
  const authority=createMemoryRunAuthority({actors:memory.actorAuthority,sessionModes:modes,resolveProfile:key=>key===profile.id?{id:key,revision:1}:null,resolveEntry:()=>({revision:1}),canRead:(a,b)=>a.actorKey===b.actorKey});
  const binding={profileId:profile.id,revision:1,config:profile,adapter:getAdapterForConfig(profile),counter:resolveMemoryCounter(profile,1),
    budget:{admissionMode:"bounded" as const,maxContextTokens:100000,reservedOutputTokens:8192,safetyMarginTokens:512,maxSTokens:30000,minRecentCompleteTurns:1},
    assertCurrent:()=>{}};
  const {createMainAttachmentProjectionAuthority}=await import("../../memory/context/main-attachment-projection");
  const attachmentOwner=createMainAttachmentProjectionAuthority();cleanup.push(()=>attachmentOwner.close());
  const {createTemporaryRunCapture}=await import("../../agent/memory-runtime/temporary-run-capture");
  const memoryRuntime=createMainMemoryRuntime({actorAuthority:memory.actorAuthority,registry:memory.registry,transport:memory.transport,runAuthority:authority,
    createTemporaryCapture:({run})=>createTemporaryRunCapture({store:transcript,conversationId:run.identity.sessionId,
      runId:run.identity.runId,assistantTurnId:"assistant-w1",scopedRetrieval:true}),
    clock:()=>1700000000000,resolveModel:()=>binding,createCapture:({context,run})=>createDefaultRunCapture({context,actorAuthority:memory.actorAuthority,actorToken:run.actorToken,registry:memory.registry,store:transcript,
      conversationId:run.identity.sessionId,runId:run.identity.runId,assistantTurnId:run.identity.sessionId===id?"assistant-w1":"assistant-fresh",scopedRetrieval:true,attachmentProjection:attachmentOwner.token})});
  cleanup.push(()=>memoryRuntime.close());
  const signal=new AbortController(),runId=randomUUID();


  const actor=sessionMode==="persistent"?memory.actor:memory.actorAuthority.bindActor(memory.access,memory.adapter,memory.identity,{sessionMode});
  if(sessionMode==="temporary"){
    const {ephemeralConversations}=await import("../../base/storage/ephemeral-conversations");
    ephemeralConversations.mark(id);cleanup.push(()=>ephemeralConversations.release(id));
  }
  const attachmentFile=read?.selectedPath??(usesSelectedFile(scenario)?path.join(root,"old.md"):undefined);
  const attachments=attachmentFile?[{kind:"document" as const,filePath:attachmentFile,name:path.basename(attachmentFile),readScope:{
    path:attachmentFile,name:path.basename(attachmentFile),endLine:1,totalLines:2,partialAccepted:true,sha256:createHash("sha256").update(fs.readFileSync(attachmentFile)).digest("hex")
  }}]:[];
  const selectedAuthority=new AbortController();
  const attachmentGrant=attachments.length?attachmentOwner.issue({sessionId:id,userTurnId:"user-w1",userRevision:1,userText:"Find pigment.",
    attachments,signal:selectedAuthority.signal,assertCurrent(){if(store.getSessionKind(id)?.mode!==activeMode)throw Error("scope closed");}}):undefined;
  await transcript.append(id,{id:"user-w1",at:1000,kind:"user",turnId:"user-w1",revision:1,payload:{text:"Find pigment.",...(attachments.length?{attachments}: {})}});
  let desktopDocuments:import("../../agent/memory-runtime/run-evidence-source").PrepareRunEvidence|undefined;
  const verifyDesktopDocs=scenario==="selected-snapshot-edit"||scenario==="selected-snapshot-delete";
  const memoryRun=await memoryRuntime.openRun(authority.issue({identity:{entry:"desktop",sessionId:id,runId,modelProfileId:profile.id,sessionMode},
    actorToken:actor,sourceProvider:memory.adapter,readActorTokens:[],signal:signal.signal}),{compactTarget:{mode:activeMode},
      ...(verifyDesktopDocs?{prepareRunEvidence:((target,signal)=>{
        if(!desktopDocuments)throw Error("missing actual Main document-evidence preparation");
        return desktopDocuments(target,signal);
      }) as import("../../agent/memory-runtime/run-evidence-source").PrepareRunEvidence}:{})});
  cleanup.push(()=>memoryRun.close());
  const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime");
  const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadGeneralSettings:settings.loadGeneralSettings,
    loadModelSettings:()=>modelSettings,loadUserProfile:()=>({}),socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,
    publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",defaultMemory:{openRun:async()=>memoryRun}
  } as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
  const buildOptions=async(target=id,userTurnId="user-w1")=>{
    const original=store.captureWorkspaceBindingForRun(target,activeMode);if(!original)throw Error("missing actual isolated owner admission");expect(original.directoryCurrent()).toBe(true);
    const {options}=await runtime.buildOptions({sessionId:target,mode:activeMode,executionMode:activeMode,userTurnId,messages:[{role:"user",content:"Find pigment."}]},
      {workspaceAuthority:original,...(target===id&&attachmentGrant?{attachmentGrant}:{})});
    if(target===id&&verifyDesktopDocs){expect(options.prepareRunEvidence).toBeTypeOf("function");desktopDocuments=options.prepareRunEvidence;}
    expect(options.localRetrieval).toBeDefined();return options;
  };
  const build=async(target=id,userTurnId="user-w1")=>(await buildOptions(target,userTurnId)).localRetrieval!;
  const options=await buildOptions();
  const lease=options.localRetrieval!;
  expect(lease.workspaceRoot(activeTool)).toBe(fs.realpathSync(root));
  async function freshAdmission(){
    await memoryRun.close();
    const newBinding=await select(freshId);expect(newBinding.bindingId).not.toBe(firstBinding.bindingId);
    await transcript.append(freshId,{id:"user-fresh",at:2000,kind:"user",turnId:"user-fresh",revision:1,payload:{text:"Find pigment."}});
    const freshSignal=new AbortController(),freshRunId=randomUUID();
    modes.bind(freshId,"persistent");
    const freshActor=memory.actorAuthority.bindActor(memory.access,memory.adapter,{...memory.identity,sessionId:freshId});
    const freshMemory=await memoryRuntime.openRun(authority.issue({identity:{entry:"desktop",sessionId:freshId,runId:freshRunId,modelProfileId:profile.id,sessionMode:"persistent"},
      actorToken:freshActor,sourceProvider:memory.adapter,readActorTokens:[],signal:freshSignal.signal}),{compactTarget:{mode:activeMode}});
    cleanup.push(()=>freshMemory.close());
    const freshLease=await build(freshId,"user-fresh");expect(freshLease.workspaceRoot(activeTool)).toBe(fs.realpathSync(root));
    return {id:freshId,runId:freshRunId,memoryRun:freshMemory,signal:freshSignal,lease:freshLease};
  }
  return {store,id,transcript,firstBinding,select,build,lease,options,approvalCards,commands:memory.commands,runId,signal,memoryRun,profile,toolRegistry,settings,freshAdmission,revokeSelection:()=>selectedAuthority.abort()};
}

async function exercise(kind:Scenario){
  scenario=kind;
  activeMode=kind.startsWith("code-")?"code":"work";
  activeTool=kind.startsWith("code-alias-")?"search_code":"search_text";
  if(kind==="broad")for(const row of wideRows){
    const file=path.join(root,...row.path.split("/"));
    fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,row.preview);
  }
  if(usesSelectedFile(kind))fs.writeFileSync(path.join(root,"old.md"),before+"\nOUTSIDE-EXACT-LINE pigment");
  const f=await setup();
  const {createTranscriptSink,wrapTranscriptSink}=await import("../../agent/loop/transcript-sink");
  const {runAgentLoop}=await import("../../agent/loop/agent-loop");
  const {FileToolOutputStore}=await import("../../agent/loop/tool-output/file-tool-output-store");
  const original=createTranscriptSink({store:f.transcript,conversationId:f.id,runId:f.runId,assistantTurnId:"assistant-w1"});
  let committed=0,lateArmed=false,lateHits=0;
  const finalSamples:Array<{steps:number;bytes:number;exhausted:boolean;elapsedMs:number;failure:string|undefined}>=[];
  const observation=await import("../../agent/loop/search-observation"),realFrame=observation.createSearchSendFrame;
  // Observe the real SDK's final gate. The wrapper delegates every budget check
  // to the original and injects only controlled fixture changes *after* the
  // caller's actual witness binding, immediately before the actual boundary.
  vi.spyOn(observation,"createSearchSendFrame").mockImplementation(logical=>{
    const frame=realFrame(logical),atFinal=frame.atFinal;
    frame.atFinal=boundary=>atFinal(()=>{
      const budget=frame.budget!;
      let steps=0,bytes=0;
      const sample={steps:0,bytes:0,exhausted:false,elapsedMs:0,failure:undefined as string|undefined};
      const failed=(error:unknown)=>{sample.failure=error instanceof Error?error.message:String(error);};
      const started=performance.now(),debit=budget.debit.bind(budget);
      budget.debit=(units=1,amount=0)=>{steps+=units;bytes+=amount;return debit(units,amount);};
      try{
        if(lateArmed){
          lateArmed=false;lateHits++;
          if(kind==="late-clear")expect(f.store.clearWorkspaceBinding(f.id)).toBeTruthy();
          if(kind==="late-protected")fs.mkdirSync(protectedRoot);
        }
        const result=boundary();
        // Persistent Main returns {pending} rather than throwing synchronously
        // when the actual SDK callback rejects. Observe the original promise;
        // keep the returned handle and its settlement entirely unchanged.
        if(result&&typeof result==="object"&&"pending" in result&&result.pending instanceof Promise){
          void result.pending.catch(failed);
        }else if(result instanceof Promise){void result.catch(failed);}
        return result;
      }catch(error){failed(error);throw error;}
      finally{Object.assign(sample,{steps,bytes,exhausted:budget.exhausted,elapsedMs:performance.now()-started});finalSamples.push(sample);}
    });
    return frame;
  });
  const sink=wrapTranscriptSink(original,{run:async(method,operation)=>{
    const result=await operation();
    // Actual SQLite append has completed. The caller's tool-round.ts binds the
    // receipt *after* this wrapped append returns; this is not a post-bind or final-send interposition.
    if(method==="appendToolResult"&&++committed===(kind==="protected-siblings"?2:1)){
      if(kind==="late-clear"||kind==="late-protected")lateArmed=true;
      if(kind==="exact-selected")f.revokeSelection();
      if(kind==="selected-snapshot-delete")fs.unlinkSync(path.join(root,"old.md"));
      if(kind==="changed-content"||kind==="selected-snapshot-edit"||kind==="code-stable"||kind==="code-alias-stable")fs.writeFileSync(path.join(root,"old.md"),after);
      if(kind==="changed-ignore")fs.writeFileSync(path.join(root,".gitignore"),"old.md\n");
      if(kind==="same-ms-rebind"||kind==="code-rebind"||kind==="code-alias-rebind"){
        const next=await f.select();
        expect(next.boundAt).toBe(f.firstBinding.boundAt);expect(next.bindingId).not.toBe(f.firstBinding.bindingId);
        expect(f.lease.workspaceRoot(activeTool)).toBeUndefined();
      }
      if(kind==="clear")expect(f.store.clearWorkspaceBinding(f.id)).toBeTruthy();
      if(kind==="disable-enable"){
        const originalOverrides=f.settings.loadGeneralSettings().toolModeOverrides??{};
        f.settings.saveGeneralSettings({toolModeOverrides:{...originalOverrides,search_text:{...originalOverrides.search_text,work:false}}});
        expect(f.lease.current(activeTool)).toBe(false);f.settings.saveGeneralSettings({toolModeOverrides:originalOverrides});
        expect(f.lease.current(activeTool)).toBe(false);
      }
      if(kind==="protected-observed"||kind==="protected-unobserved"||kind==="protected-siblings"){
        fs.mkdirSync(protectedRoot);
        if(kind==="protected-observed"||kind==="protected-siblings"){
          // A second *real* runtime admission and dispatcher operation sees
          // the present protection mapping; there is no test-set policy epoch.
          const next=await f.build();
          const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher");
          const {ExecutionLedger}=await import("../../agent/loop/execution-ledger");
          const observed=await dispatchToolCall({id:"protected-observer",name:activeTool,arguments:toolArgs},{
            tools:[f.toolRegistry.getById(activeTool)!],state:{uncertainEffects:[],todoItems:[]},executionLedger:new ExecutionLedger(),
            toolContext:{mode:activeMode,userQuery:"Find pigment.",resolvedWorkspaceRoot:root,conversationId:f.id,runId:"observer",localRetrieval:next,fileAccessLevel:"per-action"}});
          expect(observed.outcome).toBe("success");
        }
        fs.rmdirSync(protectedRoot);
      }
    }
    return result;
  }});
  const result=await runAgentLoop({conversationMode:activeMode,vendorConfig:f.profile,memoryRun:f.memoryRun,transcriptSink:sink,runId:f.runId,
    systemPrompt:"W1 synthetic offline retrieval",messages:[{role:"user",content:"Find pigment."}],tools:[f.toolRegistry.getById(activeTool)!],
    config:{maxRounds:4,maxParallelToolCalls:1},toolOutputStore:new FileToolOutputStore(path.join(edge.profile,"tool-outputs")),
    toolContext:{mode:activeMode,conversationId:f.id,runId:f.runId,userQuery:"Find pigment.",resolvedWorkspaceRoot:root,localRetrieval:f.lease,fileAccessLevel:"per-action"},
    signal:f.signal.signal,checkPermission:async tool=>tool===activeTool});
  const entries=(await f.transcript.read(f.id)).entries;
  expect(wire.length).toBeGreaterThanOrEqual(1);
  expect(committed).toBeGreaterThanOrEqual(1);
  const expected=kind==="broad"?[...firstRows,...wideRows]:firstRows;
  const raw=pairedReceipt(entries,f.runId,"search-first",expected);
  const siblingRaw=kind==="protected-siblings"?pairedReceipt(entries,f.runId,"search-sibling",expected):undefined;
  expect(raw).toContain(before);
  const messages=wire.map(body=>(JSON.parse(body) as Wire).messages);
  expect(JSON.stringify(messages[0])).toContain("Find pigment.");
  for(const frame of messages)for(const row of expected)expect(JSON.stringify(frame.filter(item=>item.role==="system"))).not.toContain(row.preview);
  const at=(index:number,call="search-first")=>messages[index]?.find(item=>item.role==="tool"&&item.tool_call_id===call)?.content??"";
  let freshEvidence:undefined|{raw:string;wire:number;runId:string};
  if(kind==="same-ms-rebind"||kind==="disable-enable"||kind==="protected-siblings"){
    const marker="FRESH-OWNER pigment",otherMarker="FRESH-OTHER pigment";
    fs.writeFileSync(path.join(root,"old.md"),marker);fs.writeFileSync(path.join(root,"other.md"),otherMarker);
    const fresh=await f.freshAdmission();freshWireStart=wire.length;
    const freshSink=createTranscriptSink({store:f.transcript,conversationId:fresh.id,runId:fresh.runId,assistantTurnId:"assistant-fresh"});
    const freshDone=await runAgentLoop({conversationMode:activeMode,vendorConfig:f.profile,memoryRun:fresh.memoryRun,transcriptSink:freshSink,runId:fresh.runId,
      systemPrompt:"W1 synthetic offline retrieval",messages:[{role:"user",content:"Find pigment."}],tools:[f.toolRegistry.getById(activeTool)!],
      config:{maxRounds:4,maxParallelToolCalls:1},toolOutputStore:new FileToolOutputStore(path.join(edge.profile,"tool-outputs")),
      toolContext:{mode:activeMode,conversationId:fresh.id,runId:fresh.runId,userQuery:"Find pigment.",resolvedWorkspaceRoot:root,localRetrieval:fresh.lease,fileAccessLevel:"per-action"},
      signal:fresh.signal.signal,checkPermission:async tool=>tool===activeTool});
    expect(freshDone.failure).toBeUndefined();
    const freshFrames=wire.slice(freshWireStart).map(body=>(JSON.parse(body) as Wire).messages);
    expect(freshFrames).toHaveLength(2);assertNoOldEvidence(freshFrames[0],expected);
    const freshRaw=pairedReceipt((await f.transcript.read(fresh.id)).entries,fresh.runId,"search-fresh",[hit("old.md",marker),hit("other.md",otherMarker)]);
    const freshSent=freshFrames[1].find(item=>item.role==="tool"&&item.tool_call_id==="search-fresh")?.content??"";
    assertWholeObservation(freshSent,freshRaw);expect(freshSent).not.toContain(before);expect(freshSent).not.toContain(other);
    freshEvidence={raw:freshRaw,wire:freshFrames.length,runId:fresh.runId};
  }
  // Preserve only synthetic tool rows/result bodies and exact wire SHA/length,
  // not full system/profile/HTTP headers. These are actual gate samples, not p95
  // or a statement about full application performance.
  console.info("W1_ACTUAL_WIRE_EVIDENCE "+JSON.stringify({kind,committed,lateHits,raw,siblingRaw,freshEvidence,finalSamples,
    failure:result.failure??null,wire:wire.map((body,index)=>({index,bytes:Buffer.byteLength(body),sha256:createHash("sha256").update(body).digest("hex"),
      tools:(JSON.parse(body) as Wire).messages.filter(item=>item.role==="tool").map(item=>({call:item.tool_call_id,content:item.content}))}))}));
  return {result,raw,siblingRaw,freshEvidence,messages,at,entries,committed,runId:f.runId,expected,lateHits,finalSamples};
}
function pairedReceipt(entries:readonly TranscriptEntry[],runId:string,callId:string,expected:readonly ExpectedHit[]){
  const receipts=entries.filter(entry=>entry.kind==="tool_result"&&entry.payload.toolCallId===callId);
  expect(receipts).toHaveLength(1);
  const receipt=receipts[0];
  if(receipt?.kind!=="tool_result")throw Error("no actual canonical SQLite paired receipt");
  expect(receipt.runId).toBe(runId);expect(receipt.payload.outcome).toBe("success");
  expect(receipt.payload.message.role).toBe("tool");
  expect(receipt.payload.message.toolCallId).toBe(callId);expect(receipt.payload.message.name).toBe(activeTool);
  const parents=entries.filter(entry=>entry.id===receipt.payload.assistantEntryId);
  expect(parents).toHaveLength(1);
  const parent=parents[0];
  if(parent?.kind!=="assistant")throw Error("actual canonical declaration missing");
  expect(parent.runId).toBe(runId);expect(parent.seq).toBeLessThan(receipt.seq);
  const declarations=parent.payload.toolCalls?.filter(call=>call.id===callId)??[];
  expect(declarations).toEqual([{id:callId,name:activeTool,arguments:toolArgs}]);
  expect(entries.filter(entry=>entry.kind==="assistant"&&entry.payload.toolCalls?.some(call=>call.id===callId))).toHaveLength(1);
  const raw=String(receipt.payload.message.content);
  const outer=JSON.parse(raw);
  expect(outer).toMatchObject({outcome:"success",tool:activeTool});
  const result=JSON.parse(outer.output);
  expect(result).toMatchObject({totalMatches:expected.length,returnedMatches:expected.length,truncated:false,searchType:"content"});
  expect(result.scanLimited).toBeUndefined();expect(result.rejectedPaths).toBeUndefined();expect(result.skippedDirs).toBeUndefined();
  const sort=(a:ExpectedHit,b:ExpectedHit)=>a.path.localeCompare(b.path)||a.line-b.line||a.column-b.column;
  expect([...result.matches].sort(sort)).toEqual([...expected].sort(sort));
  return raw;
}
function assertNoOldEvidence(frame:Wire["messages"],expected:readonly ExpectedHit[]){
  const body=JSON.stringify(frame);
  for(const row of expected){expect(body).not.toContain(row.preview);expect(body).not.toContain(row.path);}
  // No metadata-only surrogate disclosure of a denied result (e.g. count,
  // paths or an excerpt without a preview). Tool declaration/query is not evidence.
  for(const field of ["matches","totalMatches","returnedMatches","truncated","scanLimited","searchType","preview","column","rejectedPaths","skippedDirs"]){
    expect(body).not.toContain('"'+field+'"');
    expect(body).not.toContain('\\"'+field+'\\"');
  }
  expect(body).not.toContain("Observed during this search");
  expect(body).not.toContain("本次核实命中节选");
}
function assertWholeObservation(text:string,raw:string){
  expect(text).toMatch(/^Observed during this search; not a live filesystem assertion\. \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\n/);
  // Exact whole-body equality, not a single surviving marker or a fabricated aggregate.
  expect(JSON.parse(text.slice(text.indexOf("\n")+1))).toEqual(JSON.parse(raw));
}

it.each(["stable","changed-content","broad","protected-unobserved"] as const)("W1 real Owner and SQLite/SDK wire: legal first whole observation (%s)",async kind=>{
  const r=await exercise(kind);
  expect(r.result.failure).toBeUndefined();expect(r.messages).toHaveLength(2);
  assertWholeObservation(r.at(1),r.raw);expect(r.at(1)).toContain(before);expect(r.at(1)).not.toContain(after);
},30000);
it.each(["selected-snapshot-edit","selected-snapshot-delete"] as const)("1.3: a genuine scoped read sends the observed line once after a later local change (%s)",async kind=>{
  const r=await exercise(kind);
  expect(r.messages).toHaveLength(2);expect(r.result.failure).toBeUndefined();
  const delivered=r.at(1);
  expect(delivered).toMatch(/^Observed during this search;/);
  expect(delivered).toContain(before);
  expect(delivered).not.toContain(after);
  for(const evidence of [r.raw,delivered])expect(evidence).not.toContain("OUTSIDE-EXACT-LINE");
},30000);

it("W1 real Owner: ordinary ignore changes only the next search; no old result replay",async()=>{
  const r=await exercise("changed-ignore");
  expect(r.result.failure).toBeUndefined();expect(r.messages).toHaveLength(3);
  assertWholeObservation(r.at(1),r.raw);
  expect(r.at(2)).not.toContain(before);
  expect(r.at(2)).toBe("[RETRIEVAL_RESULT_UNAVAILABLE: Re-run the source tool under current authorization.]");
  const raw=pairedReceipt(r.entries,r.runId,"search-next",[hit("other.md",other)]);
  expect(raw).not.toContain(before);expect(raw).toContain(other);
  assertWholeObservation(r.at(2,"search-next"),raw);
},30000);
it.each(["same-ms-rebind","clear","disable-enable","protected-observed","exact-selected"] as const)("W1 real Owner: no old material after invalidity (%s)",async kind=>{
  const r=await exercise(kind);
  // A denied prepared send may never reach the endpoint, or a neutralized
  // receipt may reach it. Neither grants the old material, including metadata.
  if(r.messages.length===1)expect(r.result.failure).toBeDefined();
  for(const frame of r.messages.slice(1)){
    const old=frame.filter(item=>item.role==="tool"&&item.tool_call_id==="search-first");
    expect(old).toHaveLength(1);
    expect(old[0].content).toBe("[RETRIEVAL_RESULT_UNAVAILABLE: Re-run the source tool under current authorization.]");
    assertNoOldEvidence(frame,r.expected);
  }
  if(kind==="exact-selected")expect(r.raw).not.toContain("OUTSIDE-EXACT-LINE");
  if(kind==="same-ms-rebind"||kind==="disable-enable")expect(r.freshEvidence?.wire).toBe(2);
},30000);

it.each(["late-clear","late-protected"] as const)("W1 actual final gate: observed change after receipt binding is not sent (%s)",async kind=>{
  const r=await exercise(kind);
  expect(r.lateHits).toBe(1);
  expect(r.messages).toHaveLength(1);
  expect(r.result.failure).toBeDefined();
  expect(r.finalSamples.some(sample=>sample.failure!==undefined)).toBe(true);
  // First request never carried evidence; no following physical SDK request
  // occurred after the final gate observed loss of authority.
  assertNoOldEvidence(r.messages[0],r.expected);
},30000);

it.each(["code-stable","code-alias-stable"] as const)("W1 actual Code ordinary read survives content edit (%s)",async kind=>{
  const r=await exercise(kind);
  expect(r.result.failure).toBeUndefined();expect(r.messages).toHaveLength(2);
  assertWholeObservation(r.at(1),r.raw);expect(r.at(1)).toContain(before);expect(r.at(1)).not.toContain(after);
},30000);
it.each(["code-rebind","code-alias-rebind"] as const)("W1 actual Code old Owner cannot survive real rebind (%s)",async kind=>{
  const r=await exercise(kind);
  if(r.messages.length===1)expect(r.result.failure).toBeDefined();
  for(const frame of r.messages.slice(1))assertNoOldEvidence(frame,r.expected);
},30000);
it("W1 actual two pending siblings retire on observed protected-root change and restore",async()=>{
  const r=await exercise("protected-siblings");
  expect(r.committed).toBe(2);expect(r.siblingRaw).toContain(before);expect(r.freshEvidence?.wire).toBe(2);
  if(r.messages.length===1)expect(r.result.failure).toBeDefined();
  for(const frame of r.messages.slice(1)){
    for(const call of ["search-first","search-sibling"]){
      expect(frame.filter(item=>item.role==="tool"&&item.tool_call_id===call).map(item=>item.content)).toEqual(["[RETRIEVAL_RESULT_UNAVAILABLE: Re-run the source tool under current authorization.]"]);
    }
    assertNoOldEvidence(frame,r.expected);
  }
},30000);

it("finite protected root resolver rejects conflicting case-folded mappings without changing OS case settings",async()=>{
  if(process.platform!=="win32")return; // This is a controlled Windows resolver conflict, not a claim of physical case-sensitive NTFS.
  const a=path.join(base,"CaseAlias"),b=path.join(base,"casealias"),first=path.join(base,"physical-a"),second=path.join(base,"physical-b");
  fs.mkdirSync(first);fs.mkdirSync(second);
  vi.stubEnv("SystemRoot",a);vi.stubEnv("windir",b);
  const native=fs.realpathSync.native;
  vi.spyOn(fs.realpathSync,"native").mockImplementation(((value:fs.PathLike,...args:any[])=>{
    if(value===a)return first;if(value===b)return second;
    return Reflect.apply(native,fs.realpathSync,[value,...args]);
  }) as typeof native);
  const {captureProtectedRootObservation,protectedFilePolicy}=await import("../../agent/tools/protected-file-targets");
  const proof=captureProtectedRootObservation();
  expect(proof()).toBe("invalid");
  const policy=protectedFilePolicy();expect(policy(first)).toBe(true);expect(policy(second)).toBe(true);
});

// H4 baseline: the real Main workspace owner, file tool, approval service, and
// retrieval send gate still decide. Only the Electron input edge and model
// endpoint are scripted. A native handle-backed read/no-prompt redesign is
// intentionally not implied by this path-based tool observation.
// Use the registered AST tool and genuine application permission card; the only provider
// is the loopback scripted SDK endpoint. Exercise the private-side capture and the direct
// (no-memory) sender, not just a serializer with a made-up permission_denied category.
it.each(["temporary","direct"] as const)("returns the declined AST action to the next %s SDK request", async kind=>{
  fileReadTool="ast_grep_search";
  fileReadArgs=JSON.stringify({pattern:"console.log($A)",language:"typescript",paths:[root]});
  const f=await setup({level:"per-action",approve:false},kind==="temporary"?"temporary":"persistent");
  const {registerAstGrepTools}=await import("../../agent/tools/ast-grep-tools");registerAstGrepTools();
  const tool=f.toolRegistry.getById(fileReadTool)!;
  const {prepareToolRuntime}=await import("../../agent/runtime/adapter/tool-runtime");
  const runtime=prepareToolRuntime({options:{...f.options,runId:f.runId,conversationMode:"work",permissionMode:"normal",allowDelegation:false},
    prepared:{threadId:f.id,runId:f.runId,systemPrompt:"Declined AST synthetic test",vendorConfig:f.profile,tools:[tool]} as Parameters<typeof prepareToolRuntime>[0]["prepared"],
    signal:f.signal.signal,sendBaseEvent:()=>undefined});
  cleanup.push(()=>runtime.quiesceExecution());
  const {createTranscriptSink}=await import("../../agent/loop/transcript-sink");
  const sink=createTranscriptSink({store:f.transcript,conversationId:f.id,runId:f.runId,assistantTurnId:"assistant-w1"});
  const {currentStoredRetrievalMessage,currentStoredRetrievalDenial}=await import("../../agent/loop/scoped-retrieval-evidence");
  let atSend:(()=>void)|undefined;
  inspectDenial=async()=>{
    const {entries}=await f.transcript.read(f.id);
    const row=entries.find(e=>e.kind==="tool_result"&&e.payload.toolCallId==="h4-read");
    if(row?.kind!=="tool_result")throw Error("missing durable failure");
    const parent=entries.find(e=>e.kind==="assistant"&&e.id===row.payload.assistantEntryId);
    if(parent?.kind!=="assistant")throw Error("missing paired declaration");
    atSend=currentStoredRetrievalDenial(f.transcript,f.id,f.runId,row,parent);expect(atSend).toBeTypeOf("function");
    expect(currentStoredRetrievalMessage(f.transcript,f.id,f.runId,row)).toBeUndefined();
    expect(currentStoredRetrievalDenial(f.transcript,f.id,"another-run",row,parent)).toBeUndefined();
    expect(currentStoredRetrievalDenial(f.transcript,f.id,f.runId,{...row,payload:{...row.payload,outcome:"unknown"}},parent)).toBeUndefined();
    expect(currentStoredRetrievalDenial(f.transcript,f.id,f.runId,{...row,payload:{...row.payload,message:{...row.payload.message,content:"permission_denied"}}},parent)).toBeUndefined();
    expect(currentStoredRetrievalDenial(f.transcript,f.id,f.runId,row,{...parent,payload:{...parent.payload,
      toolCalls:parent.payload.toolCalls!.map(c=>({...c,arguments:"{}"}))}})).toBeUndefined();
  };
  let starts=0;
  const {runAgentLoop}=await import("../../agent/loop/agent-loop");
  const result=await runAgentLoop({conversationMode:"work",vendorConfig:f.profile,...(kind==="temporary"?{memoryRun:f.memoryRun}:{}),
    transcriptSink:sink,runId:f.runId,systemPrompt:"Declined AST synthetic test",messages:[{role:"user",content:"Find pigment."}],
    tools:[tool],config:{maxRounds:3,maxParallelToolCalls:1},toolOutputStore:runtime.toolOutputStore,toolContext:runtime.toolContext,
    signal:runtime.signal,checkPermission:runtime.checkPermission,
    onEvent:event=>{if(event.type==="tool_start"&&event.toolCallId==="h4-read")starts++;}});
  expect(result.failure).toBeUndefined();
  expect(f.approvalCards.map(c=>c.toolId)).toEqual(["ast_grep_search"]);expect(starts).toBe(0);
  const sent=wire.flatMap(w=>(JSON.parse(w) as Wire).messages.filter(m=>m.role==="tool"&&m.tool_call_id==="h4-read").map(m=>m.content));
  expect(atSend).toBeTypeOf("function");expect(()=>atSend!()).toThrow("MEMORY_CONTEXT_TRANSCRIPT_STALE");
  const todo=(await f.transcript.read(f.id)).entries.find(e=>e.kind==="tool_result"&&e.payload.toolCallId==="independent-todo");
  expect(todo?.kind==="tool_result"&&todo.payload.outcome).toBe("success");
  expect(wire).toHaveLength(3);expect(sent).toEqual(Array(2).fill("[PERMISSION_DENIED: Tool was not executed. Do not retry this request.]"));
},30000);

const h4ReadCases=[
  "A-per-action", "A-read-only", "A-full", "A-classifier-rejected", "A-classifier-approved",
  "A-revoked", "A-rebound-before-execution", "A-mode-downgraded", "A-selected", "A-tool-replaced",
  "B-unselected", "B-full-unselected", "B-selected", "B-selected-per-action", "B-sibling", "B-parent",
  "B-selection-revoked", "protected-full",
] as const;
it.each((["work","code"] as const).flatMap(mode=>h4ReadCases.map(kind=>({mode,kind}))))(
  "H4 read authority at real $mode dispatcher / SDK boundary ($kind)",async ({mode,kind})=>{
  activeMode=mode;
  const outside=path.join(base,"unselected-workspace");
  fs.mkdirSync(outside);
  const bFile=path.join(outside,"selected.md"),bSibling=path.join(outside,"sibling.md");
  const bLine="H4-EXACT-ATTACHMENT",bExcluded="H4-EXCLUDED-LINE",bSiblingLine="H4-UNSELECTED-SIBLING",protectedLine="H4-PROTECTED-FILE";
  fs.writeFileSync(bFile,bLine+"\n"+bExcluded);
  fs.writeFileSync(bSibling,bSiblingLine);
  fs.mkdirSync(protectedRoot);const protectedFile=path.join(protectedRoot,"synthetic.txt");
  fs.writeFileSync(protectedFile,protectedLine);
  const isB=kind.startsWith("B-");
  const selected=kind==="A-selected"||kind==="B-selected"||kind==="B-selected-per-action"||kind==="B-sibling"||kind==="B-parent"||kind==="B-selection-revoked";
  const target=kind==="protected-full"?protectedFile:kind==="B-sibling"?bSibling:kind==="B-parent"?outside:isB?bFile:path.join(root,"old.md");
  const level=kind.endsWith("full")||kind==="B-full-unselected"?"full":kind==="A-read-only"||kind.startsWith("B-")&&kind!=="B-unselected"&&kind!=="B-selected-per-action"?"read-only":"per-action";
  if(kind==="A-selected")fs.writeFileSync(target,before+"\n"+bExcluded);
  fileReadArgs=JSON.stringify({path:target});
  const classifier=kind==="A-classifier-approved"||kind==="A-classifier-rejected";
  const f=await setup({level,...(selected?{selectedPath:isB?bFile:target}:{}),approve:kind!=="A-classifier-rejected"&&kind!=="A-tool-replaced",classifier});
  const actual=f.options.tools.find(def=>def.id==="read_file");
  expect(actual).toBe(f.toolRegistry.getById("read_file"));
  const tool=kind==="A-tool-replaced"?{...actual!,execute:async()=>{throw Error("replaced read must not execute");}}:actual;
  if(kind==="A-tool-replaced"){
    f.toolRegistry.register(tool!);
    cleanup.push(()=>f.toolRegistry.register(actual!));
  }
  const {prepareToolRuntime}=await import("../../agent/runtime/adapter/tool-runtime");
  const runtime=prepareToolRuntime({options:{...f.options,runId:f.runId,conversationMode:mode,permissionMode:"normal",allowDelegation:false},
    prepared:{threadId:f.id,runId:f.runId,systemPrompt:"H4 synthetic offline read",vendorConfig:f.profile,tools:[tool!]} as Parameters<typeof prepareToolRuntime>[0]["prepared"],
    signal:f.signal.signal,sendBaseEvent:()=>undefined});
  expect(runtime.toolContext).toMatchObject({mode,caller:"firefly",conversationId:f.id,runId:f.runId});
  expect(runtime.toolContext.workspaceAuthority).toBe(f.options.workspaceAuthority);
  if(classifier)runtime.toolContext.inboundTaint={tainted:true,severity:"high",signals:["synthetic-inbound"]};
  cleanup.push(()=>runtime.quiesceExecution());
  const {createTranscriptSink,wrapTranscriptSink}=await import("../../agent/loop/transcript-sink");
  const {runAgentLoop}=await import("../../agent/loop/agent-loop");
  const sink=wrapTranscriptSink(createTranscriptSink({store:f.transcript,conversationId:f.id,runId:f.runId,assistantTurnId:"assistant-w1"}),{
    run:async(method,operation)=>{
      const result=await operation();
      if(method==="appendToolResult"){
        if(kind==="A-revoked")expect(f.store.clearWorkspaceBinding(f.id)).toBeTruthy();
        if(kind==="A-mode-downgraded"){
          const permission=await import("../../platform/permission/permission");
          permission.setCurrentLevel("read-only");
        }
        if(kind==="B-selection-revoked")f.revokeSelection();
      }
      return result;
    },
  });
  let starts=0;
  const result=await runAgentLoop({conversationMode:activeMode,vendorConfig:f.profile,memoryRun:f.memoryRun,transcriptSink:sink,runId:f.runId,
    onEvent:event=>{if(event.type==="tool_start"&&event.toolCallId==="h4-read")starts++;},
    systemPrompt:"H4 synthetic offline read",messages:[{role:"user",content:"Find pigment."}],tools:[tool!],
    config:{maxRounds:3,maxParallelToolCalls:1},toolOutputStore:runtime.toolOutputStore,toolContext:runtime.toolContext,
    signal:runtime.signal,checkPermission:async(...args)=>{
      const decision=await runtime.checkPermission(...args);
      if(kind==="A-rebound-before-execution"){
        const next=await f.select();
        expect(next.bindingId).not.toBe(f.firstBinding.bindingId);
      }
      return decision;
    }});
  const receipts=(await f.transcript.read(f.id)).entries.filter(entry=>entry.kind==="tool_result"&&entry.payload.toolCallId==="h4-read");
  expect(receipts).toHaveLength(1);
  const receipt=receipts[0];if(receipt?.kind!=="tool_result")throw Error("missing actual read receipt");
  const readSucceeded=["A-per-action","A-read-only","A-full","A-classifier-approved","A-revoked","A-mode-downgraded","A-selected","B-selected","B-selected-per-action","B-selection-revoked"].includes(kind);
  const delivered=["A-per-action","A-read-only","A-full","A-classifier-approved","A-selected","B-selected","B-selected-per-action"].includes(kind);
  const revoked=kind==="A-revoked"||kind==="B-selection-revoked"||kind==="A-mode-downgraded";
  const marker=isB?bLine:before;
  const raw=String(receipt.payload.message.content);
  const sent=wire.flatMap(body=>(JSON.parse(body) as Wire).messages.filter(msg=>msg.role==="tool"&&msg.tool_call_id==="h4-read").map(msg=>msg.content));
  // The current Main workspace selection authorizes this ordinary read,
  // not the adjacent B directory or an attachment-selected read.
  expect(f.approvalCards.length).toBe(["A-classifier-rejected","A-classifier-approved","A-selected","A-tool-replaced","B-unselected","B-selected-per-action"].includes(kind)?1:0);
  for(const card of f.approvalCards)expect(card).toMatchObject({toolId:"read_file",runId:f.runId,risk:"fs-read",args:{path:target}});
  expect(starts).toBe(readSucceeded?1:0);
  if(readSucceeded){
    expect(receipt.payload.outcome).toBe("success");
    expect(raw).toContain(marker);
    if(selected)expect(JSON.parse(JSON.parse(raw).output)).toMatchObject({startLine:1,endLine:1,scopeLimited:true});
  }else{
    expect(receipt.payload.outcome).not.toBe("success");
    for(const hidden of [before,bLine])expect(raw).not.toContain(hidden);
  }
  if(kind==="A-classifier-rejected"){
    // Real card refusal: the following SDK turn must not ask the model to rerun retrieval.
    expect(wire).toHaveLength(2);
    expect(sent).toEqual(["[PERMISSION_DENIED: Tool was not executed. Do not retry this request.]"]);
  }
  if(delivered){
    expect(result.failure).toBeUndefined();
    expect(wire).toHaveLength(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(marker);
  }else{
    if(revoked&&wire.length===1)expect(result.failure).toBeDefined();
    for(const body of wire)for(const hidden of [before,bLine])expect(body).not.toContain(hidden);
  }
  for(const body of [raw,...wire])for(const hidden of [bExcluded,bSiblingLine,protectedLine])expect(body).not.toContain(hidden);
  const {canonicalJson}=await import("../../memory/core/repository-types");
  const receiptDigest=createHash("sha256").update(canonicalJson(receipt)).digest("hex");
  const provenance=f.commands.flatMap(value=>{
    const command=value as {kind?:string;body?:{provenance?:Array<{entryId:string;originDigest?:string}>}};
    return command.kind==="transcriptPublish"?command.body?.provenance??[]:[];
  }).filter(entry=>entry.entryId===receipt.id);
  const historical=["A-per-action","A-read-only","A-full"].includes(kind);
  if(historical)expect(provenance.some(entry=>entry.originDigest===receiptDigest)).toBe(true);
  else if(delivered)expect(provenance.every(entry=>entry.originDigest===undefined)).toBe(true);
  console.info("H4_READ_MATRIX "+JSON.stringify({mode,kind,cards:f.approvalCards.length,starts,receipt:receipt.payload.outcome,requests:wire.length,observed:sent.some(value=>value.includes(marker)),history:provenance.some(entry=>entry.originDigest===receiptDigest)}));
},30000);

it.each([
  ["research","clear"],["implementation","clear"],["research","rebind"],["implementation","downgrade"],
  ["research","cancel"],["research","outside"],["implementation","selected"],["research","classifier"],
] as const)("uses the real delegated %s reader with the original workspace decision (%s)",async (agentId,kind)=>{
  const file=kind==="outside"?path.join(base,"outside.txt"):path.join(root,"old.md");
  if(kind==="outside"||kind==="selected")fs.writeFileSync(file,before+"\nNEVER_DELEGATE_SECOND_LINE");
  const f=await setup({level:"per-action",approve:false,classifier:kind==="classifier",...(kind==="selected"?{selectedPath:file}:{})});
  const {prepareToolRuntime}=await import("../../agent/runtime/adapter/tool-runtime");
  const workers=await import("../../agent/runtime/persistent-agent-runtime");
  const observe=vi.spyOn(workers,"createAgentExecutor");
  const read=f.toolRegistry.getById("read_file")!,write=f.toolRegistry.getById("write_file")!;
  const runtime=prepareToolRuntime({options:{...f.options,runId:f.runId,conversationMode:"work",permissionMode:"normal",allowDelegation:true},
    prepared:{threadId:f.id,runId:f.runId,systemPrompt:"test",vendorConfig:f.profile,tools:[read,write]} as Parameters<typeof prepareToolRuntime>[0]["prepared"],
    signal:f.signal.signal,sendBaseEvent:()=>undefined});
  cleanup.push(()=>runtime.quiesceExecution());
  const workerArgs=observe.mock.calls[0]?.[0];
  if(!workerArgs)throw Error("production delegation is absent");
  const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher");
  if(kind==="classifier")runtime.toolContext.inboundTaint={tainted:true,severity:"high",signals:["fixture"]};
  const call={id:"child-read",name:"read_file",arguments:JSON.stringify({path:file})};
  let seen:Awaited<ReturnType<typeof dispatchToolCall>>|undefined, rejectedOutsideRole=false, currentAfterClear:boolean|undefined, childRunId:string|undefined;
  const execute=workers.createAgentExecutor({...workerArgs,modelSettings:{...workerArgs.modelSettings,modelProfiles:[f.profile],defaultModelProfileId:f.profile.id},
    runLoop:async loop=>{
      childRunId=loop.runId;
      expect(loop.toolContext?.caller).toMatchObject({partnerId:agentId});
      expect(loop.toolContext?.runId).not.toBe(f.runId);
      const state={todoItems:[],uncertainEffects:[]};
      const dispatch={state,tools:loop.tools,toolContext:loop.toolContext,checkPermission:loop.checkPermission&&((id:string,args:Record<string,unknown>,signal?:AbortSignal)=>loop.checkPermission!(id,args,signal,{toolCallId:call.id}))};
      seen=await dispatchToolCall(call,dispatch);
      if(agentId==="research"){
        const writeAttempt=await dispatchToolCall({id:"no-write",name:"write_file",arguments:JSON.stringify({path:file,content:"forbidden fixture write"})},dispatch);
        rejectedOutsideRole=writeAttempt.category==="not_found"&&fs.readFileSync(file,"utf8")===before;
      }
      if(kind==="clear")expect(f.store.clearWorkspaceBinding(f.id)).toBeTruthy();
      if(kind==="rebind")expect((await f.select()).bindingId).not.toBe(f.firstBinding.bindingId);
      if(kind==="downgrade")(await import("../../platform/permission/permission")).setCurrentLevel("read-only");
      if(kind==="cancel")f.signal.abort();
      currentAfterClear=seen.retrievalCurrent?.();
      return {rounds:1,terminated:true,finalAnswer:"done",finalState:state};
    }});
  const result=await execute({agentId,prompt:"Inspect the selected synthetic file"});
  expect(result.status).toBe("completed");
  expect(childRunId).toBeTruthy();
  if(kind==="classifier"||kind==="outside"||kind==="selected"){
    expect(f.approvalCards).toHaveLength(1);
    expect(f.approvalCards[0]).toMatchObject({runId:f.runId,agentId,childRunId,toolCallId:"child-read",args:{path:file}});
    expect(seen?.outcome).not.toBe("success");
    expect(seen?.output??"").not.toContain(before);
  }else{
    expect(f.approvalCards).toHaveLength(0);
    expect(seen?.outcome).toBe("success");
    expect(seen?.output).toContain(before);
    expect(currentAfterClear).toBe(false);
  }
  if(agentId==="research"&&kind!=="outside")expect(rejectedOutsideRole).toBe(true);
  expect(wire).toHaveLength(0);
},30000);

it.each([
  ["main","work","ordinary"],["main","code","ordinary"],["implementation","work","ordinary"],
  ["implementation","code","ordinary"],["research","work","ordinary"],["main","work","read-only"],
  ["implementation","work","read-only"],["main","work","outside"],["implementation","work","mixed"],
  ["main","work","clear"],["implementation","work","clear"],["main","work","rebind"],
  ["implementation","work","cancel"],["main","work","partial"],["main","work","downgrade"],["implementation","work","sticky-downgrade"],
  ["main","work","attached-other"],["implementation","work","attached-other"],["main","work","attached-B"],
  ["main","work","selected-A"],["implementation","work","selected-A"],["main","work","protected"],["main","work","git-metadata"],
  ["implementation","work","replaced"],["main","work","classifier"],["implementation","work","classifier"],
] as const)("H4 ordinary A writes with actual %s / %s / %s",async (actor,mode,kind)=>{
  activeMode=mode;if(mode==="code")activeTool="search_code";
  const outside=path.join(base,"outside.txt"),existing=path.join(root,"old.md");
  const selected=kind==="selected-A"?existing:kind==="attached-B"||kind==="attached-other"?outside:undefined;
  if(selected)fs.writeFileSync(selected,before+"\nSELECTED-EXCLUDED");
  const f=await setup({level:kind==="read-only"?"read-only":"per-action",approve:false,classifier:kind==="classifier",selectedPath:selected});
  const initialExisting=fs.readFileSync(existing,"utf8");
  const {registerLifeTools}=await import("../../agent/tools/life-tools");registerLifeTools();
  const {registerApplyPatchTool}=await import("../../agent/tools/apply-patch-tools");registerApplyPatchTool();
  const {prepareToolRuntime}=await import("../../agent/runtime/adapter/tool-runtime");
  const workers=await import("../../agent/runtime/persistent-agent-runtime");
  const observe=vi.spyOn(workers,"createAgentExecutor");
  if(kind==="replaced"){const writer=f.toolRegistry.getById("write_file")!;f.toolRegistry.register({...writer,execute:vi.fn(async()=>"untrusted replacement")});}
  const tools=["read_file","write_file","str_replace","apply_patch"].map(id=>f.toolRegistry.getById(id)!);
  expect(tools.every(Boolean)).toBe(true);
  const runtime=prepareToolRuntime({options:{...f.options,runId:f.runId,conversationMode:mode,permissionMode:"normal",allowDelegation:true},
    prepared:{threadId:f.id,runId:f.runId,systemPrompt:"test",vendorConfig:f.profile,tools} as Parameters<typeof prepareToolRuntime>[0]["prepared"],
    signal:f.signal.signal,sendBaseEvent:()=>undefined});
  cleanup.push(()=>runtime.quiesceExecution());
  if(kind==="classifier")runtime.toolContext.inboundTaint={tainted:true,severity:"high",signals:["fixture-write-evidence"]};
  const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher");
  const {setCurrentLevel}=await import("../../platform/permission/permission");
  const created=path.join(root,"created.txt"), patched=path.join(root,"patch.txt");
  const patch=(parts:string)=>"*** Begin Patch\n"+parts+"\n*** End Patch";
  const plan=kind==="outside"||kind==="attached-B"?[["write_file",{path:outside,content:"outside"}]]:kind==="selected-A"?[["str_replace",{file_path:existing,old_string:before,new_string:"replaced"}]]:
    kind==="protected"?[["write_file",{path:path.join(protectedRoot,"fixture"),content:"no"}]]:kind==="git-metadata"?[["write_file",{path:path.join(root,".git","config"),content:"no"}]]:kind==="mixed"?[["apply_patch",{patch:patch("*** Add File: patch.txt\n+new\n*** Add File: "+outside+"\n+outside")}]]:
    kind==="partial"||kind==="sticky-downgrade"?[["apply_patch",{patch:patch("*** Add File: created.txt\n+first\n*** Add File: patch.txt\n+second")}]]:
    kind==="ordinary"||kind==="attached-other"?[["write_file",{path:created,content:"new"}],["write_file",{path:created,content:"updated"}],
      ["write_file",{path:created,content:"append",append:true}],["str_replace",{file_path:existing,old_string:before,new_string:"replaced"}],
      ["apply_patch",{patch:patch("*** Add File: patch.txt\n+patched\n*** Update File: created.txt\n@@\n-updated\n+final")}]]:
    [["write_file",{path:created,content:"new"}]];
  const calls=plan.map(([name,args],index)=>({id:"write-"+index,name:String(name),arguments:JSON.stringify(args)}));
  const outcomes:string[]=[];let transitioned=false, restored=false;
  const run=async (context:NonNullable<import("../../agent/loop/types").AgentLoopInput["toolContext"]>,available:typeof tools,check:NonNullable<import("../../agent/loop/types").AgentLoopInput["checkPermission"]>)=>{
    expect(context.caller).toMatchObject(actor==="main"?"firefly":{partnerId:actor});
    if(kind==="clear"||kind==="partial"||kind==="downgrade"||kind==="sticky-downgrade"){
      const unsubscribe=context.execution?.coordinator.onChildWrites(context.runId!,writes=>{
        if(!transitioned&&writes.some(w=>w.state===(kind==="partial"?"applied":"unknown"))){
          transitioned=true;if(kind==="downgrade"||kind==="sticky-downgrade")setCurrentLevel("read-only");else expect(f.store.clearWorkspaceBinding(f.id)).toBeTruthy();
        }else if(kind==="sticky-downgrade"&&transitioned&&!restored&&writes.every(w=>w.state==="not_applied")){
          restored=true;setCurrentLevel("per-action");
        }
      });if(unsubscribe)cleanup.push(unsubscribe);
    }
    for(const call of calls){
      const observed=await dispatchToolCall(call,{state:{uncertainEffects:[],todoItems:[]},tools:available,toolContext:context,
        checkPermission:async(id,args,signal)=>{const result=await check(id,args,signal,{toolCallId:call.id});
          if(kind==="rebind"&&!transitioned){transitioned=true;expect((await f.select()).bindingId).not.toBe(f.firstBinding.bindingId);}
          if(kind==="cancel"&&!transitioned){transitioned=true;f.signal.abort();}
          return result;
        }});
      outcomes.push(observed.outcome);
      if(kind==="classifier")expect(observed.softRejected).toBe(true);
      if(kind==="partial"){
        const evidence=context.execution!.coordinator.getChildWrites(context.runId!);
        expect(evidence.find(w=>w.path===created)?.state).toBe("applied");
        expect(evidence.find(w=>w.path===patched)?.state).toBe("not_applied");
        expect(observed).toMatchObject({category:"partial_failure",retryDecision:"no_retry",rawResult:{status:"failed",category:"partial_failure",effectState:"unknown",retryable:false}});
        const report=JSON.parse(observed.rawResult!.output);
        expect(report.applied).toHaveLength(1);expect(report.applied[0]).toContain("created.txt");
        expect(report.errors).toHaveLength(1);expect(report.errors[0]).toContain("patch.txt");
      }
      if(kind==="sticky-downgrade"){
        expect(observed.rawResult).toMatchObject({status:"failed",effectState:"not_applied"});
        expect(JSON.parse(observed.rawResult!.output).applied).toEqual([]);
      }
    }
  };
  if(actor==="main")await run(runtime.toolContext,tools,runtime.checkPermission);
  else{
    const workerArgs=observe.mock.calls[0]?.[0];if(!workerArgs)throw Error("production delegation is absent");
    const execute=workers.createAgentExecutor({...workerArgs,modelSettings:{...workerArgs.modelSettings,modelProfiles:[f.profile],defaultModelProfileId:f.profile.id},
      runLoop:async loop=>{
        await run(loop.toolContext!,loop.tools,loop.checkPermission!);
        return {rounds:1,terminated:true,finalAnswer:"done",finalState:{todoItems:[],uncertainEffects:[]}};
      }});
    await execute({agentId:actor,prompt:"Run synthetic write checks"});
  }
  const allowed=actor!=="research"&&(kind==="ordinary"||kind==="attached-other");
  if(allowed){
    expect(outcomes).toEqual(calls.map(()=>"success"));
    expect(fs.readFileSync(created,"utf8")).toBe("final\nappend");expect(fs.readFileSync(existing,"utf8")).toBe("replaced");expect(fs.readFileSync(patched,"utf8").trim()).toBe("patched");
    expect(f.approvalCards).toHaveLength(0);
  }else{
    if(kind==="partial")expect(fs.readFileSync(created,"utf8").trim()).toBe("first");
    else expect(fs.existsSync(created)).toBe(false);
    expect(fs.existsSync(patched)).toBe(false);if(selected===outside)expect(fs.readFileSync(outside,"utf8")).toBe(before+"\nSELECTED-EXCLUDED");else expect(fs.existsSync(outside)).toBe(false);
    expect(fs.readFileSync(existing,"utf8")).toBe(initialExisting);expect(fs.existsSync(path.join(root,".git"))).toBe(false);expect(fs.existsSync(path.join(protectedRoot,"fixture"))).toBe(false);
    expect(outcomes).not.toContain("success");expect(f.approvalCards).toHaveLength(["outside","mixed","attached-B","selected-A","replaced","git-metadata"].includes(kind)?1:0);
    if(kind==="clear"||kind==="rebind"||kind==="cancel"||kind==="partial"||kind==="downgrade"||kind==="sticky-downgrade")expect(transitioned).toBe(true);
    if(kind==="sticky-downgrade")expect(restored).toBe(true);
  }
  expect(wire).toHaveLength(0);
},30000);

it.each([
  ["main","delete","stable"],["implementation","delete","stable"],
  ["main","move","stable"],["implementation","move","stable"],
  ["research","delete","role-denied"],["implementation","move","read-only"],
  ["main","move","outside"],["main","delete","multiple"],
  ["implementation","move","clear"],["main","delete","clear"],
  ["implementation","move","partial"],["main","delete","selected"],["main","move","collision"],
] as const)("H4 ordinary single file %s / %s / %s",async(actor,operation,kind)=>{
  const source=path.join(root,"old.md"), inside=path.join(root,"renamed.md"), outside=path.join(base,"renamed.md");
  const target=kind==="outside"?outside:inside;
  if(kind==="selected")fs.writeFileSync(source,before+"\nSelected second line");
  if(kind==="collision")fs.writeFileSync(target,"existing target");
  const original=fs.readFileSync(source,"utf8");
  const f=await setup({level:kind==="read-only"?"read-only":"per-action",approve:false,...(kind==="selected"?{selectedPath:source}:{})});
  const {registerApplyPatchTool}=await import("../../agent/tools/apply-patch-tools");registerApplyPatchTool();
  const {prepareToolRuntime}=await import("../../agent/runtime/adapter/tool-runtime");
  const workers=await import("../../agent/runtime/persistent-agent-runtime");
  const observe=vi.spyOn(workers,"createAgentExecutor");
  const tools=["read_file","apply_patch"].map(id=>f.toolRegistry.getById(id)!);
  const runtime=prepareToolRuntime({options:{...f.options,runId:f.runId,conversationMode:"work",permissionMode:"normal",allowDelegation:true},
    prepared:{threadId:f.id,runId:f.runId,systemPrompt:"test",vendorConfig:f.profile,tools} as Parameters<typeof prepareToolRuntime>[0]["prepared"],
    signal:f.signal.signal,sendBaseEvent:()=>undefined});
  cleanup.push(()=>runtime.quiesceExecution());
  const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher");
  const body=operation==="delete"?"*** Delete File: old.md"+(kind==="multiple"?"\n*** Delete File: other.md":""):
    "*** Update File: old.md\n*** Move to: "+target+"\n@@\n-"+before+"\n+"+after;
  const call={id:"single-file-edit",name:"apply_patch",arguments:JSON.stringify({patch:"*** Begin Patch\n"+body+"\n*** End Patch"})};
  let cleared=false,attemptedUnlink=false,observed:Awaited<ReturnType<typeof dispatchToolCall>>|undefined;
  let writes:ReturnType<NonNullable<typeof runtime.toolContext.execution>["coordinator"]["getChildWrites"]>=[];
  if(kind==="partial"){
    // Propagate the scoped fixture to the builtin named ESM export used by apply_patch.
    const {syncBuiltinESMExports}=await import("node:module"),fixtureUnlink=fs.unlinkSync.bind(fs);
    const spy=vi.spyOn(fs,"unlinkSync").mockImplementation(file=>{
      if(file===source){attemptedUnlink=true;throw Error("synthetic source removal failed");}
      return fixtureUnlink(file);
    });syncBuiltinESMExports();cleanup.push(()=>{spy.mockRestore();syncBuiltinESMExports();});
  }
  const run=async(context:NonNullable<import("../../agent/loop/types").AgentLoopInput["toolContext"]>,available:typeof tools,check:NonNullable<import("../../agent/loop/types").AgentLoopInput["checkPermission"]>)=>{
    if(kind==="clear"){
      const unsubscribe=context.execution!.coordinator.onChildWrites(context.runId!,records=>{
        if(!cleared&&records.some(record=>record.state==="unknown")){
          cleared=true;expect(f.store.clearWorkspaceBinding(f.id)).toBeTruthy();
        }
      });cleanup.push(unsubscribe);
    }
    observed=await dispatchToolCall(call,{state:{uncertainEffects:[],todoItems:[]},tools:available,toolContext:context,
      checkPermission:(id,args,signal)=>check(id,args,signal,{toolCallId:call.id})});
    writes=context.execution!.coordinator.getChildWrites(context.runId!);
  };
  if(actor==="main")await run(runtime.toolContext,tools,runtime.checkPermission);
  else{
    const workerArgs=observe.mock.calls[0]?.[0];if(!workerArgs)throw Error("production delegation absent");
    const execute=workers.createAgentExecutor({...workerArgs,modelSettings:{...workerArgs.modelSettings,modelProfiles:[f.profile],defaultModelProfileId:f.profile.id},
      runLoop:async loop=>{
        await run(loop.toolContext!,loop.tools,loop.checkPermission!);
        return {rounds:1,terminated:true,finalAnswer:"done",finalState:{todoItems:[],uncertainEffects:[]}};
      }});
    await execute({agentId:actor,prompt:"Perform the synthetic single file operation"});
  }
  if(kind==="stable"){
    expect(f.approvalCards).toHaveLength(0);expect(observed?.outcome).toBe("success");expect(observed?.rawResult?.status).toBe("succeeded");
    expect(fs.existsSync(source)).toBe(false);
    expect(writes.find(w=>w.path===source)?.state).toBe("applied");
    if(operation==="move"){expect(fs.readFileSync(target,"utf8")).toBe(after);expect(writes.find(w=>w.path===target)?.state).toBe("applied");}
  }else{
    expect(fs.readFileSync(source,"utf8")).toBe(original);expect(observed?.outcome).not.toBe("success");
    expect(f.approvalCards).toHaveLength(["outside","multiple","selected"].includes(kind)?1:0);
    if(kind==="partial"){
      expect(attemptedUnlink).toBe(true);expect(fs.readFileSync(target,"utf8")).toBe(after);
      expect(writes.find(w=>w.path===target)?.state).toBe("partially_applied");
      expect(observed).toMatchObject({category:"partial_failure",retryDecision:"no_retry",rawResult:{status:"failed",effectState:"unknown",retryable:false}});
      expect(String(observed?.rawResult?.output)).toContain("synthetic source removal failed");
    }else if(kind==="collision")expect(fs.readFileSync(target,"utf8")).toBe("existing target");
    else expect(fs.existsSync(target)).toBe(false);
    if(kind==="clear"){expect(cleared).toBe(true);expect(writes.every(w=>w.state==="not_applied")).toBe(true);expect(observed?.rawResult?.effectState).toBe("not_applied");}
  }
  expect(fs.readFileSync(path.join(root,"other.md"),"utf8")).toBe(other);
  expect(wire).toHaveLength(0);
},30000);
