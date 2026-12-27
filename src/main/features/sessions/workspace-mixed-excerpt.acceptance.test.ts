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
import {laneConfig,guardedFetch,respond,extractRows,digest,neutral,type Lane} from "./workspace-mixed-excerpt.test-support";

const edge=vi.hoisted(()=>({profile:"",contents:undefined as any,window:undefined as any,
  handlers:new Map<string,(event:any,payload?:any)=>any>(),dialog:vi.fn()}));
vi.mock("electron",()=>({
  app:{getPath:(key:string)=>{if(key==="userData")return edge.profile;throw Error("W1_PRODUCT_DATA_FORBIDDEN");}},
  BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===edge.contents?edge.window:null},
  dialog:{showOpenDialog:edge.dialog},shell:{openPath:vi.fn()},
  ipcMain:{handle:(key:string,fn:(event:any,value?:any)=>any)=>edge.handlers.set(key,fn),on:vi.fn(),removeHandler:(key:string)=>edge.handlers.delete(key),removeListener:vi.fn()},
}));
vi.mock("../../base/storage/token-usage-store",()=>({recordModelCall:()=>undefined,recordToolCall:()=>undefined,recordUsage:vi.fn(),recordRequest:vi.fn()}));

type Scenario="mixed-inside"|"mixed-unscoped"|"mixed-two"|"mixed-selected"|"mixed-nohit"|"stable"|"changed-content"|"changed-ignore"|"broad"|"same-ms-rebind"|"clear"|"disable-enable"|"protected-observed"|"protected-unobserved"|"exact-selected"|"late-clear"|"late-protected"|"protected-siblings"|"code-stable"|"code-rebind"|"code-alias-stable"|"code-alias-rebind";
type Wire={messages:Array<{role:string;content:string;tool_call_id?:string}>;stream?:boolean};
const before="FIRST-COBALT pigment",after="FRESH-COBALT pigment",other="SECOND-COBALT pigment";
let toolArgs=JSON.stringify({query:"pigment",response_format:"concise",maxMatches:50});
type ExpectedHit={path:string;line:number;column:number;preview:string};
const hit=(path:string,preview:string):ExpectedHit=>({path,line:1,column:preview.indexOf("pigment")+1,preview});
const firstRows=[hit("old.md",before),hit("other.md",other)];
// This is a 21-file behavior witness, NOT the later frozen 238-file benchmark.
// All 19 child directories contribute distinct returned rows and their rules.
const wideRows=Array.from({length:19},(_,i)=>hit("folder-"+i+"/nested-"+i+".md","NESTED-COBALT-"+i+" pigment"));
const overrideDate=1700000000123;
let home="",root="",base="",protectedRoot="";
let server:http.Server|undefined;
let baseUrl="",wire:string[],blocked:string[],serverFailures:string[];
let scenario:Scenario="stable";
let lane:Lane="openai",adapterCase:"next"|"rebind"|"503"|"400"="next";
let edgeRecords:Array<{url:string;method:string;sha:string;bytes:number;relayed:boolean}>=[];
let metadataRecords:Array<{url:string;method:string;sha:string;bytes:number;status:number}>=[];
let freshWireStart=-1;let replayOnly=false;
let activeMode:"work"|"code"="work",activeTool:"search_text"|"search_code"="search_text";
const cleanup:Array<()=>void|Promise<void>>=[];
beforeEach(async()=>{
  vi.resetModules();edge.handlers.clear();edge.dialog.mockReset();activeMode="work";activeTool="search_text";freshWireStart=-1;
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
  wire=[];blocked=[];serverFailures=[];edgeRecords=[];metadataRecords=[];replayOnly=false;toolArgs=JSON.stringify({query:"pigment",response_format:"concise",maxMatches:50});
  // Real HTTP request bodies from the production SDK, not a replacement model
  // adapter or request serializer. The endpoint replies solely with scripted synthetic text.
  server=http.createServer((req,res)=>{
    const chunks:Buffer[]=[];req.on("data",chunk=>{chunks.push(Buffer.from(chunk));});req.on("end",()=>{
      const bytes=Buffer.concat(chunks),body=bytes.toString("utf8");
      try{
        if(!req.url)throw Error("fixture route absent");
        // The real loopback capability probe is distinct from model inference.
        if(req.url==="/api/ps"&&lane!=="google-genai"){
          if(req.method!=="GET"||bytes.length!==0||metadataRecords.some(record=>record.url==="/api/ps"))throw Error("unexpected synthetic ps probe");
          metadataRecords.push({url:req.url,method:req.method,sha:digest(bytes),bytes:bytes.length,status:404});res.writeHead(404);res.end();return;
        }
        if(req.url==="/api/show"&&lane!=="google-genai"){
          if(req.method!=="POST")throw Error("unexpected show probe method");
          const payload=JSON.parse(body);
          if(JSON.stringify(payload)!==JSON.stringify({model:"offline-fixture",name:"offline-fixture"}))throw Error("unexpected synthetic metadata probe body");
          if(metadataRecords.some(record=>record.url==="/api/show"))throw Error("unexpected repeat metadata probe");
          metadataRecords.push({url:req.url,method:req.method,sha:digest(bytes),bytes:bytes.length,status:404});
          res.writeHead(404);res.end();return;
        }
        if(req.method!=="POST")throw Error("fixture rejects non-POST model request");
        const expected=lane==="google-genai"?"/google-fixture":lane==="responses"?"/v1/responses":lane==="anthropic"?"/v1/messages":"/v1/chat/completions";
        if(new URL(req.url,"http://127.0.0.1").pathname!==expected)throw Error("fixture route changed");
        JSON.parse(body);const index=wire.push(body)-1;
        const max=replayOnly?0:adapterCase==="next"?2:1;if(index>max)throw Error("unexpected repeat physical request");
        const call=replayOnly?undefined:index===0?{id:"search-first",name:activeTool,arguments:toolArgs}:index===1&&adapterCase==="next"?{id:"search-next",name:activeTool,arguments:toolArgs}:undefined;
        const status=index===1&&adapterCase==="503"?503:index===1&&adapterCase==="400"?400:200;
        respond(res,lane,call,status);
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
  vi.spyOn(globalThis,"fetch").mockImplementation((input,init)=>guardedFetch(realFetch,lane,baseUrl,record=>edgeRecords.push(record))(input,init));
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

async function setup(){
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
  vi.spyOn(permission,"getCurrentLevel").mockReturnValue("per-action");
  const settings=await import("../../platform/settings/settings-facade");
  const profile={id:"w1-offline",...laneConfig(lane,baseUrl)};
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
  const modes=createMemorySessionModes();modes.bind(id,"persistent");
  const authority=createMemoryRunAuthority({actors:memory.actorAuthority,sessionModes:modes,resolveProfile:key=>key===profile.id?{id:key,revision:1}:null,resolveEntry:()=>({revision:1}),canRead:(a,b)=>a.actorKey===b.actorKey});
  const binding={profileId:profile.id,revision:1,config:profile,adapter:getAdapterForConfig(profile),counter:resolveMemoryCounter(profile,1),
    budget:{admissionMode:"bounded" as const,maxContextTokens:100000,reservedOutputTokens:lane==="anthropic"?32768:8192,safetyMarginTokens:512,maxSTokens:30000,minRecentCompleteTurns:1},
    assertCurrent:()=>{}};
  const {createMainAttachmentProjectionAuthority}=await import("../../memory/context/main-attachment-projection");
  const attachmentOwner=createMainAttachmentProjectionAuthority();cleanup.push(()=>attachmentOwner.close());
  const memoryRuntime=createMainMemoryRuntime({actorAuthority:memory.actorAuthority,registry:memory.registry,transport:memory.transport,runAuthority:authority,
    clock:()=>1700000000000,resolveModel:()=>binding,createCapture:({context,run})=>createDefaultRunCapture({context,actorAuthority:memory.actorAuthority,actorToken:run.actorToken,registry:memory.registry,store:transcript,
      conversationId:run.identity.sessionId,runId:run.identity.runId,assistantTurnId:run.identity.sessionId===id?"assistant-w1":"assistant-fresh",scopedRetrieval:true,attachmentProjection:attachmentOwner.token})});
  cleanup.push(()=>memoryRuntime.close());
  const signal=new AbortController(),runId=randomUUID();


  const exact=(filePath:string,name:string,endLine=1)=>{
    const data=fs.readFileSync(filePath);return {kind:"document" as const,filePath,name,readScope:{path:filePath,name,endLine,totalLines:2,partialAccepted:endLine===1,sha256:createHash("sha256").update(data).digest("hex")}};
  };
  const external=scenario==="mixed-inside"?path.join(root,"inside.md"):path.join(base,"outside.md");
  const second=path.join(base,"second-selected.md");
  const attachments:import("../../../shared/chat-types").PendingChatAttachment[]=[];
  if(scenario.startsWith("mixed-")){
    fs.writeFileSync(external,scenario==="mixed-unscoped"?"EXTERNAL-COBALT pigment":(scenario==="mixed-nohit"?"EXTERNAL-NO-MATCH":"EXTERNAL-COBALT pigment")+"\nOUTSIDE-EXACT-LINE pigment");
    const name=path.basename(external);
    attachments.push(scenario==="mixed-unscoped"?{kind:"document",filePath:external,name}:exact(external,name));
    if(scenario==="mixed-two"){fs.writeFileSync(second,"SECOND-EXTERNAL pigment\nSECOND-OUTSIDE-LINE pigment");attachments.push(exact(second,"second-selected.md"));}
  }
  const issueAttachment=(docs=attachments)=>attachmentOwner.issue({sessionId:id,userTurnId:"user-w1",userRevision:1,userText:"Find pigment.",attachments:docs,assertCurrent(){if(store.getSessionKind(id)?.mode!==activeMode)throw Error("scope closed");}});
  const attachmentGrant=attachments.length?issueAttachment():undefined;
  await transcript.append(id,{id:"user-w1",at:1000,kind:"user",turnId:"user-w1",revision:1,payload:{text:"Find pigment.",...(attachments.length?{attachments}: {})}});
  const memoryRun=await memoryRuntime.openRun(authority.issue({identity:{entry:"desktop",sessionId:id,runId,modelProfileId:profile.id,sessionMode:"persistent"},
    actorToken:memory.actor,sourceProvider:memory.adapter,readActorTokens:[],signal:signal.signal}),{compactTarget:{mode:activeMode}});
  cleanup.push(()=>memoryRun.close());
  const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime");
  const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadGeneralSettings:settings.loadGeneralSettings,
    loadModelSettings:()=>modelSettings,loadUserProfile:()=>({}),skillRegistry:{getEnabled:()=>[],getEnabledForMode:()=>[],getBody:()=>null},
    socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,
    publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",defaultMemory:{openRun:async()=>memoryRun}
  } as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
  const build=async(target=id,userTurnId="user-w1",grant=attachmentGrant)=>{
    const original=store.captureWorkspaceBindingForRun(target,activeMode);if(!original)throw Error("missing actual isolated owner admission");expect(original.directoryCurrent()).toBe(true);
    const {options}=await runtime.buildOptions({sessionId:target,mode:activeMode,executionMode:activeMode,userTurnId,messages:[{role:"user",content:"Find pigment."}]},
      {workspaceAuthority:original,...(target===id&&grant?{attachmentGrant:grant}:{})});
    expect(options.localRetrieval).toBeDefined();return options.localRetrieval!;
  };
  const lease=await build();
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
  return {store,id,transcript,firstBinding,select,build,lease,runId,signal,memoryRun,profile,toolRegistry,settings,freshAdmission,attachmentOwner,attachmentGrant,attachments,issueAttachment,external,second};
}


function exactReceipt(entries:readonly TranscriptEntry[],runId:string,callId:string,expected:readonly ExpectedHit[]){
  const receipts=entries.filter(entry=>entry.kind==="tool_result"&&entry.payload.toolCallId===callId);expect(receipts).toHaveLength(1);
  const receipt=receipts[0];if(receipt.kind!=="tool_result")throw Error("no paired actual receipt");
  expect(receipt.runId).toBe(runId);expect(receipt.payload.outcome).toBe("success");expect(receipt.payload.message.role).toBe("tool");expect(receipt.payload.message.toolCallId).toBe(callId);expect(receipt.payload.message.name).toBe(activeTool);
  const parents=entries.filter(entry=>entry.id===receipt.payload.assistantEntryId);expect(parents).toHaveLength(1);
  const parent=parents[0];if(parent.kind!=="assistant")throw Error("not actual assistant parent");expect(parent.runId).toBe(runId);expect(parent.seq).toBeLessThan(receipt.seq);
  const declarations=parent.payload.toolCalls?.filter(c=>c.id===callId)??[];expect(declarations).toHaveLength(1);expect(declarations[0].name).toBe(activeTool);expect(declarations[0].arguments).toBe(toolArgs);expect(JSON.parse(declarations[0].arguments)).toEqual(JSON.parse(toolArgs));
  expect(entries.filter(e=>e.kind==="assistant"&&e.payload.toolCalls?.some(c=>c.id===callId))).toHaveLength(1);
  const raw=String(receipt.payload.message.content),outer=JSON.parse(raw),data=JSON.parse(outer.output);expect(outer).toMatchObject({outcome:"success",tool:activeTool});
  expect(data).toMatchObject({totalMatches:expected.length,returnedMatches:expected.length,truncated:false,searchType:"content"});for(const field of ["scanLimited","rejectedPaths","skippedDirs"])expect(data[field]).toBeUndefined();
  const sort=(a:ExpectedHit,b:ExpectedHit)=>a.path.localeCompare(b.path)||a.line-b.line||a.column-b.column;expect([...data.matches].sort(sort)).toEqual([...expected].sort(sort));return raw;
}
function whole(text:string,raw:string){expect(text).toMatch(/^Observed during this search; not a live filesystem assertion\. \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\n/);expect(JSON.parse(text.slice(text.indexOf("\n")+1))).toEqual(JSON.parse(raw));}
function noOld(body:string,expected:readonly ExpectedHit[]){for(const row of expected){expect(body).not.toContain(row.preview);expect(body).not.toContain(row.path);}for(const field of ["matches","totalMatches","returnedMatches","truncated","scanLimited","searchType","preview","column","rejectedPaths","skippedDirs"]){expect(body).not.toContain('"'+field+'"');expect(body).not.toContain('\"'+field+'\"');}expect(body).not.toContain("Observed during this search");}


type Case="external"|"inside"|"unscoped"|"ordinary-edit"|"chosen-edit"|"root-clear"|"tool-disable-enable"|"reissue"|"replace-other";
type Message=import("../../model/providers/types").ChatMessage;
const prefix="Observed during this search; not a live filesystem assertion. ";
function exactExcerpt(text:string,row:ExpectedHit){
  const nl=text.indexOf("\n");expect(nl).toBeGreaterThan(0);
  expect(text.startsWith(prefix)).toBe(true);expect(text.slice(0,nl)).toContain("本次核实命中节选，不说明其他位置");
  expect(JSON.parse(text.slice(nl+1))).toEqual({path:row.path,line:row.line,preview:row.preview});
  expect(text).not.toContain("totalMatches");expect(text).not.toContain("returnedMatches");expect(text).not.toContain("truncated");
}
function noForbiddenLine(body:string){expect(body).not.toContain("OUTSIDE-EXACT-LINE");expect(body).not.toContain("SECOND-OUTSIDE-LINE");}
function assertLocalTransport(){
  const isMeta=(url:string)=>["/api/ps","/api/show"].includes(new URL(url).pathname);
  const model=edgeRecords.filter(record=>!isMeta(record.url));expect(model).toHaveLength(wire.length);
  for(const [index,record] of model.entries())expect(record).toMatchObject({method:"POST",sha:digest(wire[index]),bytes:Buffer.byteLength(wire[index]),relayed:false});
  const metadata=edgeRecords.filter(record=>isMeta(record.url));expect(metadata).toHaveLength(metadataRecords.length);
  for(const [index,record] of metadata.entries())expect(record).toMatchObject({method:metadataRecords[index].method,sha:metadataRecords[index].sha,bytes:metadataRecords[index].bytes,relayed:false});
}
function saveEvidence(tag:string,record:unknown){
  const dir=process.env.FIREFLY_TEST_REPORT_ROOT;if(!dir)throw Error("isolated report root required");
  fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,"mixed-"+tag+".json"),JSON.stringify(record),{flag:"wx"});
}
type RetainedStage="section"|"invoke"|"start"|"release";
async function exercise(kind:Case,stage?:RetainedStage){
  lane="openai";adapterCase="rebind";scenario=kind==="inside"?"mixed-inside":kind==="unscoped"?"mixed-unscoped":kind==="reissue"||kind==="replace-other"?"mixed-two":"mixed-selected";
  const f=await setup(),{createTranscriptSink,wrapTranscriptSink}=await import("../../agent/loop/transcript-sink"),{runAgentLoop}=await import("../../agent/loop/agent-loop"),{FileToolOutputStore}=await import("../../agent/loop/tool-output/file-tool-output-store");
  const {readMainAttachmentGrant}=await import("../../memory/context/main-attachment-projection");
  const projected:Array<string|undefined>=[];
  let commits=0,reissued:typeof f.attachmentGrant,restored:typeof f.attachmentGrant;
  // Mutate only the real synthetic Main grant; the original gate still decides.
  const stageWitness:{hits:number;error?:string;reissued?:typeof f.attachmentGrant;budget?:import("../../tooling/registry/tool-context").SearchDisclosureBudget;denials:string[]}={hits:0,denials:[]};
  let activeBudget:typeof stageWitness.budget;
  const trigger=(at:RetainedStage)=>{
    if(stage!==at||commits!==1||wire.length!==1||stageWitness.hits)return;
    if(!projected.some(value=>value?.startsWith(prefix)&&value.includes("EXTERNAL-COBALT pigment")))return;
    if(at!=="section"&&!activeBudget)return; // must be inside the genuine retained final window
    stageWitness.hits++;
    if(activeBudget)stageWitness.budget=activeBudget;
    try{
      f.attachmentOwner.revokeTurn(f.id,"user-w1");
      stageWitness.reissued=f.issueAttachment(); // identical values, distinct owner record; old grant stays retired.
    }catch(error){stageWitness.error=String(error);}
  };
  const note=(error:unknown)=>{if(stageWitness.hits)stageWitness.denials.push(error instanceof Error?error.message:String(error));};
  // Observe production's original projection return before transport. No source/policy/budget changes.
  const searchModule=await import("../../agent/loop/search-observation"),original=searchModule.createSearchSendFrame;
  vi.spyOn(searchModule,"createSearchSendFrame").mockImplementation(logical=>{
    const frame=original(logical),project=frame.project;
    frame.project=(...args)=>{const body=project(...args);projected.push(body);return body;};
    if(stage){
      const atFinal=frame.atFinal,release=frame.release;
      frame.atFinal=<T>(boundary:()=>T):T=>{
        trigger("section");
        try{return atFinal(()=>{
          const previous=activeBudget;
          if(commits===1&&wire.length===1){
            activeBudget=frame.budget;
            if(stage==="section"&&stageWitness.hits)stageWitness.budget=activeBudget;
          }
          try{return boundary();}finally{activeBudget=previous;}
        });}catch(error){note(error);throw error;}
      };
      frame.release=(messages)=>{
        const action=release(messages);
        if(!action)return action;
        return ()=>{trigger("release");try{return action();}catch(error){note(error);throw error;}};
      };
    }
    return frame;
  });
  const selected=f.attachments.map(d=>d.filePath);
  expect(f.lease.listDocuments(activeTool).map(d=>d.filePath)).toEqual(selected);
  if(stage){
    const provider=await import("../../model/providers/prepared-model-call"),dispatch=provider.dispatchPreparedModelCall;
    vi.spyOn(provider,"dispatchPreparedModelCall").mockImplementation(input=>{
      const {guardSend,onModelExecution}=input;
      return dispatch({...input,
        ...(guardSend?{guardSend:(send:()=>Promise<Response>,attempt:number)=>guardSend(()=>{
          if(attempt===0)trigger("invoke");return send();
        },attempt)}:{}),
        onModelExecution:(phase,terminal)=>{
          const result=onModelExecution?.(phase,terminal);
          if(phase==="start")trigger("start");return result;
        }
      }).catch(error=>{note(error);throw error;});
    });
  }
  const sink=wrapTranscriptSink(createTranscriptSink({store:f.transcript,conversationId:f.id,runId:f.runId,assistantTurnId:"assistant-w1"}),{run:async(method,operation)=>{
    const out=await operation();if(method!=="appendToolResult"||++commits!==1)return out;
    if(kind==="ordinary-edit")fs.writeFileSync(path.join(root,"old.md"),after);
    if(kind==="chosen-edit")fs.writeFileSync(f.external,"FRESH-EXTERNAL pigment\nOUTSIDE-EXACT-LINE pigment");
    if(kind==="root-clear")f.store.clearWorkspaceBinding(f.id);
    if(kind==="tool-disable-enable"){const previous=f.settings.loadGeneralSettings().toolModeOverrides??{};f.settings.saveGeneralSettings({toolModeOverrides:{...previous,search_text:{...previous.search_text,work:false}}});f.settings.saveGeneralSettings({toolModeOverrides:previous});}
    if(kind==="reissue"||kind==="replace-other"){
      f.attachmentOwner.revokeTurn(f.id,"user-w1");
      if(kind==="replace-other"){
        const changed=structuredClone(f.attachments);changed[1].readScope!.endLine=2;changed[1].readScope!.partialAccepted=false;
        reissued=f.issueAttachment(changed);f.attachmentOwner.revokeTurn(f.id,"user-w1");
        restored=f.issueAttachment(); // restore identical original values; old owner record must remain retired.
      }else restored=f.issueAttachment();
    }
    return out;
  }});
  const input={conversationMode:"work" as const,vendorConfig:f.profile,runId:f.runId,systemPrompt:"W1 synthetic mixed excerpt",messages:[{role:"user" as const,content:"Find pigment."}],tools:[f.toolRegistry.getById(activeTool)!],config:{maxRounds:4,maxParallelToolCalls:1},toolOutputStore:new FileToolOutputStore(path.join(edge.profile,"tool-outputs")),toolContext:{mode:"work" as const,conversationId:f.id,runId:f.runId,userQuery:"Find pigment.",resolvedWorkspaceRoot:root,localRetrieval:f.lease,fileAccessLevel:"per-action" as const},signal:f.signal.signal,checkPermission:async(tool:string)=>tool===activeTool};
  const result=await runAgentLoop({...input,memoryRun:f.memoryRun,transcriptSink:sink});
  const entries=(await f.transcript.read(f.id)).entries;
  const tag=stage?"retained-"+stage:kind;
  saveEvidence(tag,{kind,commits,entries:entries.filter(e=>e.kind==="assistant"||e.kind==="tool_result"),wire,edgeRecords,metadataRecords,projected,failure:result.failure??null,
    ...(stage?{stageWitness:{stage,hits:stageWitness.hits,error:stageWitness.error??null,reissued:!!stageWitness.reissued,budgetObserved:!!stageWitness.budget,budgetExhausted:stageWitness.budget?.exhausted??null,denials:stageWitness.denials},blocked,serverFailures}:{})});
  const chosen=hit(path.basename(f.external),"EXTERNAL-COBALT pigment");
  const expected=[...firstRows,chosen,...((kind==="reissue"||kind==="replace-other")?[hit("second-selected.md","SECOND-EXTERNAL pigment")]:[])];
  expect(commits).toBe(1);const raw=exactReceipt(entries,f.runId,"search-first",expected);noForbiddenLine(raw);
  for(const body of wire)noForbiddenLine(body);assertLocalTransport();
  const deny=kind==="root-clear"||kind==="tool-disable-enable"||kind==="reissue"||kind==="replace-other";
  if(stage){
    expect(stageWitness.hits).toBe(1);expect(stageWitness.error).toBeUndefined();
    expect(stageWitness.reissued).toBeDefined();expect(stageWitness.budget).toBeDefined();
    expect(stageWitness.budget?.exhausted).toBe(false);
    expect(()=>readMainAttachmentGrant(f.attachmentGrant!)).toThrow("MEMORY_ATTACHMENT_DENIED");
    expect(readMainAttachmentGrant(stageWitness.reissued!).attachments).toEqual(f.attachments);
    const projectedText=projected.find((p):p is string=>typeof p==="string"&&p.startsWith(prefix));
    expect(projectedText).toBeDefined();exactExcerpt(projectedText!,chosen);
    expect(result.failure).toBeDefined();expect(wire).toHaveLength(1);
    expect(stageWitness.denials.length).toBeGreaterThan(0);
    expect(stageWitness.denials.every(reason=>/^(MEMORY_CONTEXT_(TRANSCRIPT_STALE|SOURCE_UNAVAILABLE|REQUEST_CHANGED)|RETRIEVAL_EVIDENCE_REVOKED|MEMORY_ATTACHMENT_DENIED)$/.test(reason))).toBe(true);
    expect(()=>f.lease.listDocuments(activeTool)).toThrow("MEMORY_ATTACHMENT_DENIED"); // old lease cannot revive after same-value reissue
  }else if(deny){
    expect(wire.length).toBeGreaterThanOrEqual(1);expect(wire.length).toBeLessThanOrEqual(2);
    if(wire.length===1)expect(result.failure).toBeDefined();else{
      expect(extractRows(lane,wire[1]).filter(row=>row.id==="search-first").map(row=>row.text)).toEqual([neutral]);noOld(wire[1],expected);
    }
  }else if(kind==="unscoped"){
    // Existing strict whole-file attachment control: preserve original class even if unchanged 20ms gate denies delivery.
    const wholeProjection=projected.find((p):p is string=>typeof p==="string"&&p.startsWith(prefix));
    expect(wholeProjection).toBeDefined();whole(wholeProjection!,raw);
    if(wire.length===2)whole(extractRows(lane,wire[1]).find(row=>row.id==="search-first")!.text,raw);
    else {expect(wire).toHaveLength(1);expect(result.failure).toBeDefined();}
  }else{
    // Assert the actual pre-transport class first; old whole or unavailable is RED even if old send timed out.
    const projectedText=projected.find((p):p is string=>typeof p==="string"&&p.startsWith(prefix));
    expect(projectedText).toBeDefined();exactExcerpt(projectedText!,chosen);
    expect(result.failure).toBeUndefined();expect(wire).toHaveLength(2);
    exactExcerpt(extractRows(lane,wire[1]).find(row=>row.id==="search-first")!.text,chosen);
    if(kind==="chosen-edit")expect(wire[1]).not.toContain("FRESH-EXTERNAL");
    for(const body of wire.slice(1)){for(const row of firstRows)expect(body).not.toContain(row.preview);expect(body).not.toContain("totalMatches");}
  }
  if(restored){
    expect(()=>readMainAttachmentGrant(f.attachmentGrant!)).toThrow("MEMORY_ATTACHMENT_DENIED");
    if(reissued)expect(()=>readMainAttachmentGrant(reissued!)).toThrow("MEMORY_ATTACHMENT_DENIED");
    expect(readMainAttachmentGrant(restored).attachments).toEqual(f.attachments);
    await f.memoryRun.close();
    // The previous raw segment was saved before assertions. Never clear unexpected errors.
    expect(blocked).toEqual([]);expect(serverFailures).toEqual([]);
    wire=[];edgeRecords=[];metadataRecords=[];projected.length=0;
    const lease=await f.build(f.id,"user-w1",restored);expect(lease.listDocuments(activeTool).map(d=>d.filePath)).toEqual(selected);
    // Fresh original Main lease, same selected grant identity with new host record, actual direct SDK call.
    const runId=randomUUID();let captured:Message|undefined;
    const freshSink=createTranscriptSink({store:f.transcript,conversationId:f.id,runId,assistantTurnId:"assistant-fresh-"+runId});
    const fresh=await runAgentLoop({...input,runId,transcriptSink:freshSink,toolContext:{...input.toolContext,runId,localRetrieval:lease},signal:new AbortController().signal,onCheckpoint(cp){
      const m=cp.messages.find(m=>m.role==="tool"&&m.toolCallId==="search-first");if(m&&!captured)captured=structuredClone(m);
    }});
    const freshEntries=(await f.transcript.read(f.id)).entries.filter(entry=>entry.runId===runId);
    saveEvidence(kind+"-fresh",{kind,runId,captured,freshEntries,wire,edgeRecords,metadataRecords,projected,blocked,serverFailures,failure:fresh.failure??null});
    const freshRaw=exactReceipt(freshEntries,runId,"search-first",expected);expect(captured?.content).toBe(freshRaw);
    expect(captured?.name).toBe(activeTool);const data=JSON.parse(JSON.parse(String(captured?.content)).output);
    expect(data.matches).toEqual(expect.arrayContaining([expect.objectContaining(chosen)]));expect(data.totalMatches).toBe(expected.length);
    for(const body of wire)noForbiddenLine(body);assertLocalTransport();
    const text=projected.find((p):p is string=>typeof p==="string"&&p.startsWith(prefix));
    expect(text).toBeDefined();exactExcerpt(text!,chosen);
    expect(fresh.failure).toBeUndefined();expect(wire).toHaveLength(2);exactExcerpt(extractRows(lane,wire[1]).find(row=>row.id==="search-first")!.text,chosen);
  }
}
it.each(["external","inside","unscoped","ordinary-edit","chosen-edit","root-clear","tool-disable-enable","reissue","replace-other"] as const)("actual mixed selection contract (%s)",async kind=>exercise(kind),30000);
it.each(["section","invoke","start","release"] as const)("actual retained strict Main boundary (%s)",async stage=>exercise("external",stage),30000);
