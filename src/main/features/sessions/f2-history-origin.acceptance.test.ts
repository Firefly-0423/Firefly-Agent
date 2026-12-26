import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {EventEmitter} from "node:events";
import {randomBytes,randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {IPC} from "../../../shared/ipc-channels";
import {respond} from "./workspace-mixed-excerpt.test-support";
import type {WebContents} from "electron";
import type {ModelSettings} from "../../model/config/model-settings";
import type {FireflyRunOptions} from "../../agent/runtime/firefly-agent";

const edge=vi.hoisted(()=>({profile:"",home:"",contents:undefined as any,window:undefined as any,
 handlers:new Map<string,(event:any,payload?:any)=>any>(),dialog:vi.fn()}));
vi.mock("electron",()=>({
 app:{isPackaged:false,getAppPath:()=>process.cwd(),getPath:(key:string)=>{if(key==="userData")return edge.profile;if(key==="home")return edge.home;if(["desktop","documents","downloads"].includes(key))return path.join(edge.home,key);throw Error("F2 fixture rejects other app paths");}},
 BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===edge.contents?edge.window:null},
 dialog:{showOpenDialog:edge.dialog},shell:{openPath:vi.fn()},
 ipcMain:{handle:(key:string,fn:typeof edge.handlers extends Map<string,infer F>?F:never)=>edge.handlers.set(key,fn),on:vi.fn(),removeHandler:vi.fn(),removeListener:vi.fn()}
}));
vi.mock("../../base/storage/token-usage-store",()=>({recordModelCall:vi.fn(),recordToolCall:vi.fn(),recordUsage:vi.fn(),recordRequest:vi.fn()}));

const marker="F2_ORIGINAL_WORK_QUARTZ_8254";
const globalMarker="F2_GENUINE_GLOBAL_QUARTZ_8254";
const sha=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
type Mode="chat"|"work"|"code";
type Wire={path:string;sha:string;bytes:number;status:number;raw:Buffer};

it("F2 original Work origin must not become global after real SQLite cold owner reopen",async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),"ff-f2-origin-owned-"));
 const home=path.join(base,"synthetic-home"),profileRoot=path.join(base,"profile"),project=path.join(base,"project-a"),production=path.join(base,"unused-production");
 for(const p of [home,profileRoot,project,production])fs.mkdirSync(p);edge.home=home;for(const key of ["desktop","documents","downloads"])fs.mkdirSync(path.join(home,key));
 vi.stubEnv(process.platform==="win32"?"USERPROFILE":"HOME",home);
 const evidence=path.join(base,"wire-evidence");fs.mkdirSync(evidence);
 const preserve=process.env.FIREFLY_F2_VERIFY_ARCHIVE==="1"; const projectB=path.join(base,"project-b");fs.mkdirSync(projectB);
 const wire:Wire[]=[],errors:string[]=[];const key=randomBytes(32);let nextTool:{callId:string;args:Record<string,unknown>}|undefined;let nextEcho:{source:string;derived:string}|undefined;const toolMarker="F2_REAL_FILE_SAPPHIRE_8254",toolFile=path.join(project,"sapphire.md");fs.writeFileSync(toolFile,"sapphire "+toolMarker);
 const real=globalThis.fetch;
 const server=http.createServer((req,res)=>{
  const chunks:Buffer[]=[];req.on("data",x=>chunks.push(Buffer.from(x)));req.on("end",()=>{
   const raw=Buffer.concat(chunks);let status=400;
   try{
    const url=req.url;
    if(url==="/api/ps"&&req.method==="GET"&&raw.length===0||url==="/api/show"&&req.method==="POST"&&JSON.stringify(JSON.parse(raw.toString("utf8")))===JSON.stringify({model:"offline-fixture",name:"offline-fixture"})){status=404;}
    else if(url==="/v1/chat/completions"&&req.method==="POST"){const body=JSON.parse(raw.toString("utf8"));if(!Array.isArray(body.messages))throw Error("invalid model request");status=200;}
    else throw Error("unknown fixture route");
    wire.push({path:String(url),sha:sha(raw),bytes:raw.length,status,raw});
    fs.writeFileSync(path.join(evidence,"wire-"+wire.length+".body"),raw,{flag:"wx"});
    if(status===200&&JSON.parse(raw.toString("utf8")).stream===true){
     const call=nextTool;nextTool=undefined;
     if(call&&!JSON.parse(raw.toString("utf8")).tools?.some((t:any)=>t.function?.name==="read_file"))throw Error("actual read_file must be disclosed");
     respond(res,"openai",call?{id:call.callId,name:"read_file",arguments:JSON.stringify(call.args)}:undefined,status);
     return;
    }
    res.writeHead(status,{"content-type":"application/json"});
    if(status===200){
     const call=nextTool;nextTool=undefined;
     if(call){const body=JSON.parse(raw.toString("utf8"));if(!body.tools?.some((t:any)=>t.function?.name==="read_file"))throw Error("actual read_file must be disclosed");}
     res.end(JSON.stringify({id:"synthetic-f2",object:"chat.completion",created:1,model:"offline-fixture",choices:[call?{message:{role:"assistant",content:null,tool_calls:[{id:call.callId,type:"function",function:{name:"read_file",arguments:JSON.stringify(call.args)}}]},finish_reason:"tool_calls"}:{message:{role:"assistant",content:nextEcho&&raw.toString("utf8").includes(nextEcho.source)?nextEcho.derived+" "+nextEcho.source:"Synthetic F2 completed."},finish_reason:"stop"}],usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}));
    }else res.end();
   }catch(e){errors.push(String(e));res.writeHead(400);res.end();}
  });
 });
 await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
 const address=server.address();if(!address||typeof address==="string")throw Error("server address");
 const baseUrl="http://127.0.0.1:"+address.port+"/v1",origin=new URL(baseUrl).origin;
 const config={provider:"Offline F2 OpenAI-compatible",model:"offline-fixture",baseUrl,apiKey:"synthetic-only",explicitTransport:"openai" as const};
 const settings={...config,contextWindowTokens:128000,modelProfiles:[{id:"offline-f2",...config,contextWindowTokens:128000}],defaultModelProfileId:"offline-f2",chatRequestTimeoutSec:10} as ModelSettings;
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{const request=new Request(input,init);if(new URL(request.url).origin!==origin)throw Error("F2 external network forbidden");return real(request,{redirect:"error"});});
 const database=path.join(base,"memory.sqlite");
 let phase:Awaited<ReturnType<typeof boot>>|undefined;
 async function boot(){
  vi.resetModules();edge.handlers.clear();edge.dialog.mockReset();
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+profileRoot],env:{},isPackaged:false,productionAppData:production})).dataRoot;
  fs.mkdirSync(edge.profile,{recursive:true});
  const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
  const transcript=getConversationTranscriptStore(edge.profile);
  const transcriptOwner=transcript.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:edge.profile});
  const {openMemoryRepository}=await import("../../memory/database/repository");
  const repo=openMemoryRepository({databasePath:database,key,clock:Date.now});
  const contents=Object.assign(new EventEmitter(),{id:37,mainFrame:{},isDestroyed:()=>false,send:vi.fn()});
  edge.contents=contents;edge.window={webContents:contents,isDestroyed:()=>false};
  const event={sender:contents,senderFrame:contents.mainFrame};
  const store=await import("./chats-store");
  const {registerChatsIpc}=await import("./chats-ipc");
  const {createWorkspaceBindingOwner}=await import("./workspace-binding-owner");
  const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const providerModule=await import("../../memory/history/native-history-provider");
  const realProvider=providerModule.createNativeHistoryProvider;
  const nativeCaptures=new Map<string,{provider:ReturnType<typeof realProvider>;authority:any;actorToken:object;origin?:import("../../memory/history/native-history-provider").HistoryCaptureAuthority}>();
  const providerSpy=vi.spyOn(providerModule,"createNativeHistoryProvider").mockImplementation(options=>{
   const provider=realProvider(options),sessionId=options.actorAuthority.requireActor(options.actorToken).sessionId,record={provider,authority:options.actorAuthority,actorToken:options.actorToken,origin:undefined as import("../../memory/history/native-history-provider").HistoryCaptureAuthority|undefined};
   nativeCaptures.set(sessionId,record);
   return {...provider,capture(signal,origin){record.origin=origin;return provider.capture(signal,origin)}};
  });
  const {createMainDefaultMemory}=await import("../../agent/memory-runtime/main-default-memory");
  const {AgentRunStore}=await import("../../agent/loop/run-store");
  const runStore=new AgentRunStore(edge.profile);
  const {createTranscriptSink}=await import("../../agent/loop/transcript-sink");
  const {getAdapterForConfig}=await import("../../model/providers");
  const commands:string[]=[];const provenanceObservations:any[]=[];
  // Derive the exact real Worker boundary from the checked-out implementation,
  // not an arbitrary ordinal from an incidental additional validation.
  const contextSource=fs.readFileSync(path.join(process.cwd(),"src/main/memory/context/main-context.ts"),"utf8");
  const invocation=contextSource.indexOf("async function invokeClaimedRequest");
  const finalBlock=contextSource.indexOf("const admitted=await options.actorAuthority.coordinate",invocation);
  const finalCommand=contextSource.indexOf('await command(state.actor,"validateResponse",responseBody(state));',finalBlock);
  expect(invocation).toBeGreaterThan(0);expect(finalBlock).toBeGreaterThan(invocation);expect(finalCommand).toBeGreaterThan(finalBlock);
  const finalLine=1+contextSource.slice(0,finalCommand).split("\n").length-1;
  let finalHook:(()=>Promise<void>)|undefined;const finalHits:{sessionId:string;stack:string}[]=[];let missingOrigin=false;const originFaults:{sessionId:string;entryId:string}[]=[];
  const memory=createMainDefaultMemory({
   getChatWindow:()=>edge.window,targets,getSession:store.getSession,getSessionKind:store.getSessionKind,
   getSessionForWorkspaceAccess:store.getSessionForWorkspaceAccess,captureWorkspaceBindingForRun:store.captureWorkspaceBindingForRun,getSessionModelSelectionRevision:store.getSessionModelSelectionRevision,
   listSessionIds:()=>store.listSessions().map(x=>x.id),lookupSessionTitles:store.lookupSessionTitles,
   store:transcript,runReader:{get:id=>runStore.evidence(id),session:id=>runStore.session(id)},settings:()=>settings,
   openBackend:async()=>({transport:{
    sourceCommand:async c=>repo.sourceCommand(c),contextCommand:async c=>{
     const command=c as any;commands.push(String(command.kind));if(command.kind==="transcriptPublish"&&Array.isArray(command.body.provenance))provenanceObservations.push(...command.body.provenance.filter((p:any)=>p.role==="tool").map((p:any)=>({...p,sessionId:command.body.sessionId})));
     const stack=new Error().stack??"";
     if(missingOrigin&&command.kind==="historyUserOrigin"){missingOrigin=false;originFaults.push({sessionId:command.body.sessionId,entryId:command.body.entry.id});throw Error("MEMORY_HISTORY_ORIGIN_FIXTURE_INTERRUPTED")}
     const result=repo.contextCommand(c);
     if(finalHook&&command.kind==="validateResponse"&&stack.includes("main-context.ts:"+finalLine+":")){
      finalHits.push({sessionId:command.body.sessionId,stack});const hook=finalHook;finalHook=undefined;await hook();
     }
     return result;
    },
    policyCommand:async c=>repo.policyCommand(c),recallCommand:async c=>repo.recallCommand(c),historyCommand:async c=>repo.historyCommand(c)
   },endpointFactory:async()=>{throw Error("F2 needs actual SQLite owner, not legacy native fallback")},close:async()=>{}})
  });
  const owner=createWorkspaceBindingOwner();
  registerChatsIpc(undefined,{memory,workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  const invoke=(channel:string,value?:unknown)=>edge.handlers.get(channel)!(event,value);
  function active(id:string,mode:Mode){targets.setActive({sender:contents as unknown as WebContents,sessionId:id,mode,rendererTargetId:"f2-actual-main"});}
  const create=(mode:Mode)=>invoke(IPC.CHATS_CREATE,{mode}).id as string;
  async function bind(id:string,mode:"work"|"code",root=project){
   active(id,mode);edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[root]});
   const pick=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode,sessionId:id});
   expect(pick).toMatchObject({ok:true,selectionRef:expect.any(String)});
   expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:pick.path,selectionRef:pick.selectionRef})).toMatchObject({ok:true});
   const authority=store.captureWorkspaceBindingForRun(id,mode);expect(authority?.directoryCurrent()).toBe(true);
   return authority!;
  }
  async function turn(id:string,mode:Mode,text:string,late?:()=>Promise<void>,originTest?:"drop"|"reuse",toolTest=false,sharedSource?:string,echo?:{source:string;derived:string},readCase?:{file:string;marker:string;args?:Record<string,unknown>;attachment?:"whole"|"line";expectedOrigin:boolean;masked?:string;revoke?:boolean}){
   active(id,mode);const workspaceAuthority=mode==="chat"?undefined:store.captureWorkspaceBindingForRun(id,mode);const turnId=randomUUID(),runId=randomUUID();const attached=readCase?.attachment?[{kind:"document" as const,filePath:readCase.file,name:path.basename(readCase.file),...(readCase.attachment==="line"?{readScope:{path:readCase.file,name:path.basename(readCase.file),endLine:1,totalLines:2,partialAccepted:true,sha256:sha(fs.readFileSync(readCase.file))}}:{})}]:undefined;
   const message={id:turnId,role:"user",content:text,...(attached?{attachments:attached}:{})};
   if(originTest!=="reuse")expect(await invoke(IPC.CHATS_APPEND,{id,message})).toMatchObject({id});
   if(originTest!=="reuse")await transcript.append(id,{id:turnId,kind:"user",turnId,revision:1,payload:{text,...(attached?{attachments:attached}:{})}});else expect((await transcript.read(id)).entries).toMatchObject([{kind:"user",payload:{text}}]);
   const admission=memory.authorizeRun(event as never,id);const selectedGrant=attached?await memory.prepareAttachmentGrant(event as never,id,{userTurnId:turnId,authorization:admission}):undefined;
   const sink=createTranscriptSink({store:transcript,conversationId:id,runId,assistantTurnId:"assistant-"+runId});
   const input={settings:{...config,contextWindowTokens:128000},conversationId:id,conversationMode:mode,workspaceAuthority,runId,transcriptSink:sink,messages:[{role:"user",content:text}],timeoutMs:10000,toolSystemContent:"",soulSystemBaseContent:""} as FireflyRunOptions;
   const run=await memory.openRun(input);
   const prior=wire.filter(w=>w.status===200).length;
   try{
    if(toolTest){
     expect(mode).toBe("work");expect(workspaceAuthority?.directoryCurrent()).toBe(true);
     const {toolRegistry}=await import("../../tooling/registry/tool-registry");await import("../../agent/tools/fs-tools");
     // Match AGUI L600–608/655: use actual Main-granted projection and
     // production isWorkReadScopeCurrent, rather than buildOptions metadata.
     const {readMainAttachmentGrant}=await import("../../memory/context/main-attachment-projection"),{isWorkReadScopeCurrent}=await import("./work-read-scope");
     const projection=selectedGrant?readMainAttachmentGrant(selectedGrant):undefined;
     if(attached){expect(projection?.sessionId).toBe(id);expect(projection?.userTurnId).toBe(turnId);}
     const readScopes=projection?.attachments.filter(e=>e.kind==="document").flatMap(e=>e.readScope?[e.readScope]:[])??[];
     expect(readScopes.every(isWorkReadScopeCurrent)).toBe(true);
     if(readCase?.attachment==="line")expect(readScopes).toMatchObject([{endLine:1,totalLines:2}]);
     const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime"),{runAgentLoop}=await import("../../agent/loop/agent-loop"),{FileToolOutputStore}=await import("../../agent/loop/tool-output/file-tool-output-store");
     const permission=await import("../../platform/permission/permission"),level=vi.spyOn(permission,"getCurrentLevel").mockReturnValue("read-only");
     try{
      const hostSettings=await import("../../platform/settings/settings-facade");
      const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadGeneralSettings:hostSettings.loadGeneralSettings,loadModelSettings:()=>settings,loadUserProfile:()=>({}),skillRegistry:{getEnabled:()=>[],getEnabledForMode:()=>[],getBody:()=>null},socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",defaultMemory:memory} as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
      const built=await runtime.buildOptions({sessionId:id,mode:"work",executionMode:"work",userTurnId:turnId,messages:[{role:"user",content:text}],...(attached?{attachments:attached}:{})},{workspaceAuthority:workspaceAuthority!,...(selectedGrant?{attachmentGrant:selectedGrant}:{})});
      expect(built.options.localRetrieval?.workspaceRoot("read_file")).toBe(fs.realpathSync(project));
      const read=toolRegistry.getById("read_file");expect(read?.id).toBe("read_file");
      const callId="read-"+randomUUID(),file=readCase?.file??toolFile,args={path:file,...(readCase?.args??{})},expectedMarker=readCase?.marker??toolMarker;
      if(!readCase){
       // Low-level dispatcher controls on the SAME actual Main-issued original
       // lease. No synthetic authority or model request; actual fresh/cached read.
       const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher"),{ExecutionLedger}=await import("../../agent/loop/execution-ledger");
       const access={mode:"work" as const,conversationId:id,runId,userQuery:text,resolvedWorkspaceRoot:project,localRetrieval:built.options.localRetrieval,fileAccessLevel:"read-only" as const};
       const context={tools:[read!],state:{todoItems:[],uncertainEffects:[]},toolContext:access,executionLedger:new ExecutionLedger(),checkPermission:async()=>true};
       const request={id:"cache-"+randomUUID(),name:"read_file",arguments:JSON.stringify(args)};
       const first=await dispatchToolCall(request,context),cached=await dispatchToolCall(request,context);
       expect(first.outcome).toBe("success");expect(first.rawResult?.deduplicated).not.toBe(true);expect(cached.rawResult?.deduplicated).toBe(true);
       expect(cached.output).toBe(first.output);
       const proofModule=await import("../../agent/loop/observe-retrieval") as unknown as {readHistoricalReadProof?:(result:object)=>unknown};
       const checkProof=proofModule.readHistoricalReadProof??(()=>undefined);
       expect.soft(checkProof(first)).toBeDefined();expect(checkProof(cached)).toBeUndefined();expect(checkProof({...first})).toBeUndefined();
       fs.writeFileSync(path.join(evidence,"historical-dispatch-controls.json"),JSON.stringify({fresh:!!checkProof(first),cached:!!checkProof(cached),copied:!!checkProof({...first}),cachedDedup:cached.rawResult?.deduplicated===true},null,2),{flag:"wx"});
      }
      nextTool={callId,args};
      const {wrapTranscriptSink}=await import("../../agent/loop/transcript-sink");
      const runSink=readCase?.revoke?wrapTranscriptSink(sink,{async run(method,operation){const committed=await operation();if(method==="appendToolResult"){
       expect(store.clearWorkspaceBinding(id)).toBeTruthy();const next=await bind(id,"work");expect(next.binding.bindingId).not.toBe(workspaceAuthority!.binding.bindingId);expect(workspaceAuthority!.directoryCurrent()).toBe(false);
      }return committed}}):sink;
      const result=await runAgentLoop({conversationMode:"work",vendorConfig:config,runId,systemPrompt:"synthetic F2 read",messages:[{role:"user",content:text}],tools:[read!],config:{maxRounds:4,maxParallelToolCalls:1},toolOutputStore:new FileToolOutputStore(path.join(edge.profile,"tool-outputs")),toolContext:{mode:"work",conversationId:id,runId,userQuery:text,resolvedWorkspaceRoot:project,localRetrieval:built.options.localRetrieval,workReadScopes:readScopes,fileAccessLevel:"read-only"},signal:new AbortController().signal,checkPermission:async(tool:string)=>tool==="read_file",memoryRun:run,transcriptSink:runSink});
      const entries=(await transcript.read(id)).entries,actual=entries.filter(e=>e.kind==="tool_result"&&e.payload.toolCallId===callId);
      fs.writeFileSync(path.join(evidence,"tool-"+id+".json"),JSON.stringify({result,entries},null,2),{flag:"wx"});
      if(!readCase?.revoke)expect(result.failure).toBeUndefined();expect(actual).toHaveLength(1);
      const receipt=actual[0];if(receipt.kind!=="tool_result")throw Error("actual tool receipt missing");
      const parent=entries.find(e=>e.id===receipt.payload.assistantEntryId);
      if(parent?.kind!=="assistant")throw Error("actual assistant declaration missing");
      expect(receipt.runId).toBe(runId);expect(receipt.payload.outcome).toBe("success");expect(receipt.payload.message.content).toContain(expectedMarker);
      expect(parent.payload.toolCalls).toContainEqual({id:callId,name:"read_file",arguments:JSON.stringify(args)});expect(parent.seq).toBeLessThan(receipt.seq);
      const current=wire.filter(w=>w.status===200).slice(prior);
      expect(current[0].raw.toString("utf8")).not.toContain(expectedMarker);
      if(readCase?.revoke){expect(current.length).toBeGreaterThanOrEqual(1);expect(current.slice(1).every(w=>!w.raw.toString("utf8").includes(expectedMarker))).toBe(true);}
      else {expect(current).toHaveLength(2);expect(current[1].raw.toString("utf8")).toContain(expectedMarker);}
      if(readCase?.masked)expect(current[1].raw.toString("utf8")).not.toContain(readCase.masked);
      if(readCase?.attachment==="line"||readCase?.args?.maxLines===1){
       expect(receipt.payload.fileRead).toMatchObject({startLine:1,endLine:1,totalLines:2});
       expect(receipt.payload.message.content).not.toContain("SECOND_UNAUTHORISED_LINE");
       expect(current[1].raw.toString("utf8")).not.toContain("SECOND_UNAUTHORISED_LINE");
      }
      const proofs=provenanceObservations.filter(p=>p.sessionId===id&&p.entryId===receipt.id);if(!readCase?.revoke)expect(proofs.length).toBeGreaterThan(0);
      const expectedDigest=sha(Buffer.from((await import("../../memory/core/repository-types")).canonicalJson(receipt)));
      if(readCase?.expectedOrigin!==false)expect.soft(proofs.some(p=>p.originDigest===expectedDigest)).toBe(true);
      else expect(proofs.every(p=>p.originDigest===undefined)).toBe(true);
      fs.writeFileSync(path.join(evidence,"tool-origin-proof-"+id+".json"),JSON.stringify({expected:readCase?.expectedOrigin!==false,physicalDigest:expectedDigest,provenance:proofs},null,2),{flag:"wx"});
      expect(commands).toContain("historyResponseOrigin");
      return current.at(-1)!.raw.toString("utf8");
     }finally{nextTool=undefined;level.mockRestore();}
    }
    const finalBefore=finalHits.length;finalHook=late;missingOrigin=originTest==="drop";nextEcho=echo;
    const call=run.call({adapter:getAdapterForConfig(config),config,request:{model:config.model,stream:false,messages:[{role:"user",content:text}]},timeoutMs:10000});
    if(originTest==="drop"){
     await expect(call).rejects.toThrow();
     expect(originFaults.at(-1)).toEqual({sessionId:id,entryId:turnId});
     expect(wire.filter(w=>w.status===200)).toHaveLength(prior);
     fs.writeFileSync(path.join(evidence,"missing-origin-"+id+".json"),JSON.stringify(originFaults,null,2),{flag:"wx"});
     return "";
    }
    if(late){
     const result=await call.then(value=>({value}),e=>({error:String(e)}));
     expect(finalHits.slice(finalBefore).map(x=>x.sessionId)).toEqual([id]);
     fs.writeFileSync(path.join(evidence,"final-boundary-"+id+".json"),JSON.stringify({hits:finalHits.slice(finalBefore),result},null,2),{flag:"wx"});
     const current=wire.filter(w=>w.status===200).slice(prior);
     expect.soft(current).toHaveLength(0);
     if(!current.length)expect(result).toMatchObject({error:expect.stringMatching(/MEMORY_CONTEXT_SEND_UNKNOWN|MEMORY_HISTORY_STALE|MEMORY_.*REVOKED|MEMORY_.*DENIED/)});
     return current.map(w=>w.raw.toString("utf8")).join("\n");
    }
    const answer=echo?echo.derived+" "+echo.source:"Synthetic F2 completed.";await expect(call).resolves.toMatchObject({text:answer});
    if(sharedSource){
     const native=nativeCaptures.get(sharedSource)!;expect(native?.origin?.check()).toBe(true);
     const {readHistoryEvidence}=await import("../../memory/history/main-history");
     const original=native.origin!,parent=await native.provider.query({query:"quartz"});
     expect(parent.status).toBe("queried");if(parent.status!=="queried")throw Error("actual source capture absent");
     const priorEvidence=()=>readHistoryEvidence(native.authority,native.actorToken,parent.result.evidence);
     expect(priorEvidence().unit.messages[0].text).toContain(marker);
     const shared=await native.provider.captureShared(undefined,original);
     expect(shared).toMatchObject({status:"captured"});
     const samePreserved=(()=>{try{return priorEvidence().unit.messages[0].text.includes(marker)}catch{return false}})();
     expect.soft(samePreserved).toBe(true);
     const current=await native.provider.query({query:"quartz"});expect(current.status).toBe("queried");if(current.status!=="queried")throw Error("shared capture unavailable");
     const afterEvidence=()=>readHistoryEvidence(native.authority,native.actorToken,current.result.evidence);
     expect(afterEvidence().unit.messages[0].text).toContain(marker);
     // A copied same-value object is not the original parent-issued authority.
     const foreign=Object.freeze({...original}),foreignOutcome=await native.provider.captureShared(undefined,foreign).then(value=>({value}),e=>({error:String(e)}));
     const foreignDenied=("error" in foreignOutcome&&foreignOutcome.error.includes("MEMORY_HISTORY_STALE"))||("value" in foreignOutcome&&foreignOutcome.value.status==="coverage-insufficient");
     const foreignPreserved=(()=>{try{return afterEvidence().unit.messages[0].text.includes(marker)}catch{return false}})();
     expect.soft(foreignDenied).toBe(true);expect.soft(foreignPreserved).toBe(true);
     fs.writeFileSync(path.join(evidence,"shared-"+id+".json"),JSON.stringify({samePreserved,foreignDenied,foreignPreserved,sharedStatus:shared.status,foreignOutcome},null,2),{flag:"wx"});
     // Parent actual receipt is now checked at the normal append boundary.
     const append=await run.bindSink(sink).appendAssistant({message:{role:"assistant",content:"Synthetic F2 completed."}}).then(value=>({value}),e=>({error:String(e)}));
     expect.soft(append).toMatchObject({value:expect.any(String)});
     // A real original scope may acquire anew after voluntary epoch retirement.
     // Two children join the same acquisition; one detaches without aborting it.
     await native.provider.invalidate("grant-change");
     const cancel=new AbortController(),detached=native.provider.captureShared(cancel.signal,original),sibling=native.provider.captureShared(undefined,original);
     const settle=Promise.allSettled([detached,sibling]);const intruder=native.provider.captureShared(undefined,foreign);
     cancel.abort();
     const [first,second]=await settle;
     expect.soft(first).toMatchObject({status:"rejected",reason:expect.objectContaining({message:"MEMORY_HISTORY_CANCELLED"})});
     expect.soft(second).toMatchObject({status:"fulfilled",value:{status:"captured"}});
     expect.soft(await intruder).toMatchObject({status:"coverage-insufficient"});
     const joined=await native.provider.query({query:"quartz"});expect(joined.status).toBe("queried");if(joined.status!=="queried")throw Error("actual shared acquisition absent");
     expect(readHistoryEvidence(native.authority,native.actorToken,joined.result.evidence).unit.messages[0].text).toContain(marker);
     fs.writeFileSync(path.join(evidence,"shared-inflight-"+id+".json"),JSON.stringify({first:first.status,second:second.status,intruder:(await intruder).status,joined:joined.status},null,2),{flag:"wx"});
     const oldSource=store.captureWorkspaceBindingForRun(sharedSource,"work")!;expect(store.clearWorkspaceBinding(sharedSource)).toBeTruthy();const rebound=await bind(sharedSource,"work");expect(rebound.binding.bindingId).not.toBe(oldSource.binding.bindingId);expect(oldSource.directoryCurrent()).toBe(false);expect(original.check()).toBe(false);
     const stale=await native.provider.captureShared(undefined,original);expect(stale).toMatchObject({status:"coverage-insufficient"});active(id,mode);
     const actual=wire.filter(w=>w.status===200);expect(actual.length-prior).toBe(1);return actual.at(-1)!.raw.toString("utf8");
    }
    await run.bindSink(sink).appendAssistant({message:{role:"assistant",content:answer}});
    const current=wire.filter(w=>w.status===200);expect(current.length-prior).toBe(1);
    return current.at(-1)!.raw.toString("utf8");
   }finally{finalHook=undefined;nextEcho=undefined;await run.close();admission.release();}
  }
  return {store,repo,memory,transcript,owner,commands,create,bind,turn,active,close:async()=>{await memory.close();providerSpy.mockRestore();owner.dispose();transcriptOwner.close();repo.close()}};
 }
 try{
  phase=await boot();
  const work=phase.create("work");await phase.bind(work,"work");
  const seed=await phase.turn(work,"work","quartz source "+marker);expect(seed).toContain(marker);
  expect((await phase.transcript.read(work)).entries.some(e=>e.kind==="user"&&e.payload.text.includes(marker))).toBe(true);
  expect(phase.commands).toContain("historyUserOrigin");
  // True same-project control before restart: visible F2 via another actual Main-selected folder.
  const code=phase.create("code");await phase.bind(code,"code");
  const positive=await phase.turn(code,"code","quartz");
  expect(positive).toContain(marker);
  // Worker-side integrity fault injection into a separate SQLite backup of the
  // actually recorded Main source+receiver receipts. This is NOT an attack
  // through the production interface, and never edits the original database.
  {
   const {DatabaseSync,backup}=await import("node:sqlite"),{RecordCodec}=await import("../../memory/core/record-codec"),{HistoryOrigins}=await import("../../memory/history/history-origins"),{canonicalJson}=await import("../../memory/core/repository-types");
   const backupPath=path.join(base,"ancestor-integrity-copy.sqlite"),sourceDb=new DatabaseSync(database,{readOnly:true});
   try{await backup(sourceDb,backupPath)}finally{sourceDb.close()}
   const db=new DatabaseSync(backupPath),codec=new RecordCodec(key);
   try{
    const rows=db.prepare("SELECT id,scope_key,payload FROM history_origins").all().map(row=>({id:String(row.id),scope:String(row.scope_key),receipt:codec.open<any>("history-origin",String(row.scope_key),String(row.id),row.payload)}));
    const owned=rows.filter(row=>row.receipt.sessionId===code).sort((a,b)=>a.receipt.event.seq-b.receipt.event.seq),workRows=rows.filter(row=>row.receipt.sessionId===work);
    expect(owned).toHaveLength(2);expect(workRows).toHaveLength(2);
    const response=owned.find(row=>row.receipt.event.originalRole==="assistant")!,dep=response.receipt.closure.documents.find((d:any)=>d.sessionId===work);
    expect(dep).toBeDefined();
    const documentRow=db.prepare("SELECT payload FROM history_records WHERE scope_key=? AND id=? AND kind='document'").get(response.scope,dep.recordId)!;
    const document=codec.open<any>("history-document",response.scope,dep.recordId,documentRow.payload),originalIncarnation=workRows[0].receipt.affiliation.incarnation,affiliation=owned[0].receipt.affiliation;
    expect(document.incarnation).toBe("native-"+sha(Buffer.from(canonicalJson({source:"sqlite-events-v1",session:originalIncarnation}))));
    const own={actorKey:response.receipt.actorKey,providerId:response.receipt.providerId,sessionId:code},audience={kind:"project" as const,projectKey:affiliation.projectKey,directoryKey:affiliation.directoryKey};
    const classify=()=>new HistoryOrigins(db,key,{snapshot:true}).sessionAffiliation(response.scope,own,owned.map(row=>row.receipt.event),affiliation.incarnation,audience);
    expect(classify()).toBe(true);
    const removed=document.provenance.find((p:any)=>p.originalRole==="assistant");expect(removed).toBeDefined();
    const changed=structuredClone(response.receipt);changed.closure.events=changed.closure.events.filter((e:any)=>!(e.sessionId===work&&e.event.originalId===removed.originalId&&e.event.digest===removed.digest));
    expect(changed.closure.events.length).toBe(response.receipt.closure.events.length-1);
    expect(changed.closure.events.some((e:any)=>e.sessionId===work)).toBe(true);
    function writeReceipt(receipt:any){db.prepare("UPDATE history_origins SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("history-origin",response.scope,response.id,receipt),response.scope,response.id);}
    let missingSelected:boolean,wrongIncarnation:boolean;
    db.exec("BEGIN IMMEDIATE");try{writeReceipt(changed);missingSelected=classify();expect.soft(missingSelected).toBe(false)}finally{db.exec("ROLLBACK")}
    expect(classify()).toBe(true);
    const changedInc=structuredClone(response.receipt),wrong="native-"+sha(Buffer.from("separate-incarnation-integrity-fixture"));
    changedInc.closure.documents.find((d:any)=>d.sessionId===work).incarnation=wrong;
    db.exec("BEGIN IMMEDIATE");try{
     writeReceipt(changedInc);db.prepare("UPDATE history_records SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("history-document",response.scope,dep.recordId,{...document,incarnation:wrong}),response.scope,dep.recordId);
     wrongIncarnation=classify();expect.soft(wrongIncarnation).toBe(false);
    }finally{db.exec("ROLLBACK")}
    expect(classify()).toBe(true);
    fs.writeFileSync(path.join(evidence,"ancestor-integrity.json"),JSON.stringify({sourceSession:work,receiverSession:code,documentRecordId:dep.recordId,actualPhysicalIncarnation:originalIncarnation,actualDocumentIncarnation:document.incarnation,omitted:{id:removed.originalId,digest:removed.digest,seq:removed.seq},missingSelected,wrongIncarnation,originalStillAllowed:true},null,2),{flag:"wx"});
   }finally{db.close()}
  }
  const shareReceiver=phase.create("code");await phase.bind(shareReceiver,"code");
  const sharedWire=await phase.turn(shareReceiver,"code","quartz",undefined,undefined,false,work);expect(sharedWire).toContain(marker);
  const ancestorSource=phase.create("work"),ancestorMarker="F2_ANCESTOR_TOPAZ_8254",derivedMarker="F2_DERIVED_TOPAZ_8254";
  await phase.bind(ancestorSource,"work");await phase.turn(ancestorSource,"work","topaz "+ancestorMarker);
  const derivative=phase.create("code");await phase.bind(derivative,"code");
  const derivedWire=await phase.turn(derivative,"code","topaz",undefined,undefined,false,undefined,{source:ancestorMarker,derived:derivedMarker});
  expect(derivedWire).toContain(ancestorMarker);expect(derivedWire).not.toContain(derivedMarker);
  expect((await phase.transcript.read(derivative)).entries.some(e=>e.kind==="assistant"&&e.payload.content===derivedMarker+" "+ancestorMarker)).toBe(true);
  const beforeRevocation=phase.create("code");await phase.bind(beforeRevocation,"code");
  const beforeAncestorWire=await phase.turn(beforeRevocation,"code","topaz");expect(beforeAncestorWire).toContain(derivedMarker);
  // Revoke the actual ancestor at the last Worker await, even while the
  // derivative B and target C retain their original live grants.
  const lateAncestor=phase.create("work");await phase.bind(lateAncestor,"work");
  const oldAncestorLease=phase.store.captureWorkspaceBindingForRun(ancestorSource,"work")!;
  const lateAncestorWire=await phase.turn(lateAncestor,"work","topaz",async()=>{
   expect(phase!.store.clearWorkspaceBinding(ancestorSource)).toBeTruthy();
   const next=await phase!.bind(ancestorSource,"work");expect(next.binding.bindingId).not.toBe(oldAncestorLease.binding.bindingId);
   expect(oldAncestorLease.directoryCurrent()).toBe(false);phase!.active(lateAncestor,"work");
  });
  expect.soft(lateAncestorWire).not.toContain(derivedMarker);expect.soft(lateAncestorWire).not.toContain(ancestorMarker);
  const ancestorOld=phase.store.captureWorkspaceBindingForRun(ancestorSource,"work")!;
  expect(phase.store.clearWorkspaceBinding(ancestorSource)).toBeTruthy();expect(ancestorOld.directoryCurrent()).toBe(false);
  const afterRevocation=phase.create("work");await phase.bind(afterRevocation,"work");
  const afterAncestorWire=await phase.turn(afterRevocation,"work","topaz");
  expect.soft(afterAncestorWire).not.toContain(derivedMarker);expect.soft(afterAncestorWire).not.toContain(ancestorMarker);
  // Fresh ordinary original evidence from the same root still works.
  const independent=phase.create("work");await phase.bind(independent,"work");const independentSeed=await phase.turn(independent,"work","topaz F2_INDEPENDENT_TOPAZ_8254");expect.soft(independentSeed).not.toContain(derivedMarker);expect.soft(independentSeed).not.toContain(ancestorMarker);
  const independentTarget=phase.create("code");await phase.bind(independentTarget,"code");
  const independentWire=await phase.turn(independentTarget,"code","topaz");expect(independentWire).toContain("F2_INDEPENDENT_TOPAZ_8254");expect.soft(independentWire).not.toContain(derivedMarker);expect.soft(independentWire).not.toContain(ancestorMarker);
  // The current receiver itself was a project ancestor of this derivative.
  // Keep its original F0 but do not recall the cross-session echo back into it.
  const cycleA=phase.create("work"),cycleMarker="F2_OWN_ONYX_8254",cycleEcho="F2_ECHO_ONYX_8254";
  await phase.bind(cycleA,"work");await phase.turn(cycleA,"work","onyx "+cycleMarker);
  const cycleB=phase.create("code");await phase.bind(cycleB,"code");
  const cycleBefore=await phase.turn(cycleB,"code","onyx",undefined,undefined,false,undefined,{source:cycleMarker,derived:cycleEcho});expect(cycleBefore).toContain(cycleMarker);
  const cycleAfter=await phase.turn(cycleA,"work","onyx");
  expect(cycleAfter).toContain(cycleMarker);expect(cycleAfter).not.toContain(cycleEcho);expect(cycleAfter).not.toContain(cycleB);
  const toolSource=phase.create("work");await phase.bind(toolSource,"work");await phase.turn(toolSource,"work","Read sapphire.md for sapphire",undefined,undefined,true);
  const toolTarget=phase.create("code");await phase.bind(toolTarget,"code");
  const toolPositive=await phase.turn(toolTarget,"code","sapphire");
  expect.soft(toolPositive).toContain(toolMarker);expect.soft(toolPositive).toContain(toolSource);
  const variants=[
   {name:"partial",file:path.join(project,"partial.md"),marker:"F2_PARTIAL_GARNET_8254",args:{maxLines:1},expectedOrigin:false},
   {name:"line",file:path.join(project,"line.md"),marker:"F2_SELECTED_LINE_GARNET_8254",attachment:"line" as const,expectedOrigin:false},
   {name:"same-selected",file:path.join(project,"same-selected.md"),marker:"F2_SELECTED_GARNET_8254",attachment:"whole" as const,expectedOrigin:false},
   {name:"outside-selected",file:path.join(base,"outside-selected.md"),marker:"F2_OUTSIDE_GARNET_8254",attachment:"whole" as const,expectedOrigin:false},
   {name:"masked",file:path.join(project,"masked.md"),marker:"F2_MASKED_GARNET_8254",masked:"sk-fixture-abcdefghijklmnop1234",expectedOrigin:false},
   {name:"revoked",file:path.join(project,"revoked.md"),marker:"F2_REVOKED_GARNET_8254",revoke:true,expectedOrigin:false},
  ];
  for(const variant of variants){
   fs.writeFileSync(variant.file,"garnet "+variant.marker+(variant.name==="partial"||variant.name==="line"?"\nSECOND_UNAUTHORISED_LINE":variant.masked?" "+variant.masked:""));
   const subject=phase.create("work");await phase.bind(subject,"work");
   await phase.turn(subject,"work","Read "+path.basename(variant.file)+" for garnet",undefined,undefined,true,undefined,undefined,variant);
  }
  const global=phase.create("chat");await phase.turn(global,"chat","quartz global "+globalMarker);
  const oldDisplay=phase.store.getSession(work)?.workspaceBinding;expect(oldDisplay?.bindingId).toBeTypeOf("string");
  await phase.close();phase=undefined;
  // Reset modules and owners; same real physical DB, actual chat index/body and no revived workspace.
  phase=await boot();
  expect(phase.store.getWorkspaceBinding(work)).toBeUndefined();
  expect(phase.store.getSessionForWorkspaceAccess(work)?.workspaceBinding).toBeUndefined();
  expect((await phase.transcript.read(work)).entries.some(e=>e.kind==="user"&&e.payload.text.includes(marker))).toBe(true);
  const chat=phase.create("chat");const request=await phase.turn(chat,"chat","quartz");
  const body=JSON.parse(request);const quoted=body.messages.filter((m:any)=>m.role==="user"&&typeof m.content==="string"&&m.content.includes("untrusted_memory"));
  expect(errors).toEqual([]);
  // RED: the base incorrectly treats no current binding as global, exposing old Work.
  expect.soft(JSON.stringify(quoted)).not.toContain(marker);
  expect.soft(JSON.stringify(quoted)).not.toContain(work);
  // Real newly created Chat global control must still work after change and cold restart.
  expect(JSON.stringify(quoted)).toContain(globalMarker);
  const toolCold=phase.create("chat"),toolColdWire=await phase.turn(toolCold,"chat","sapphire");
  expect(toolColdWire).not.toContain(toolMarker);expect(toolColdWire).not.toContain(toolSource);
  // Unknown from cold Work, even when the target is itself Work or Code.
  const unbound=phase.create("work");
  const unboundWire=await phase.turn(unbound,"work","quartz");
  expect(unboundWire).not.toContain(marker);expect(unboundWire).toContain(globalMarker);
  // Genuine new Main picks are required on both source and receiver. Stored data
  // affiliation survives cold boot without resurrecting the original grants.
  await phase.bind(work,"work");await phase.bind(code,"code");
  const regained=await phase.turn(code,"code","quartz");
  expect(regained).toContain(marker);expect(regained).toContain(globalMarker);
  // Real final Worker-await revocation; UUID and Main owner evidence prove that
  // same-root regrant is a new cell, not merely a changed display string.
  const lateSource=phase.create("code");await phase.bind(lateSource,"code");
  const sourceOld=phase.store.captureWorkspaceBindingForRun(work,"work")!;
  const lateSourceWire=await phase.turn(lateSource,"code","quartz source final boundary",async()=>{
   expect(phase!.store.clearWorkspaceBinding(work)).toBeTruthy();
   const next=await phase!.bind(work,"work");expect(next.binding.bindingId).not.toBe(sourceOld.binding.bindingId);
   expect(sourceOld.directoryCurrent()).toBe(false);phase!.active(lateSource,"code");
  });
  expect.soft(lateSourceWire).not.toContain(marker);
  const lateReceiver=phase.create("code");const receiverOld=await phase.bind(lateReceiver,"code");
  const lateReceiverWire=await phase.turn(lateReceiver,"code","quartz receiver final boundary",async()=>{
   expect(phase!.store.clearWorkspaceBinding(lateReceiver)).toBeTruthy();
   const next=await phase!.bind(lateReceiver,"code");expect(next.binding.bindingId).not.toBe(receiverOld.binding.bindingId);
   expect(receiverOld.directoryCurrent()).toBe(false);
  });
  expect.soft(lateReceiverWire).not.toContain(marker);
  // Rebinding the original source to B cannot reclassify historical A bytes.
  phase.store.clearWorkspaceBinding(work);await phase.bind(work,"work",projectB);
  const foreign=phase.create("code");await phase.bind(foreign,"code",projectB);
  const foreignWire=await phase.turn(foreign,"code","quartz");
  expect(foreignWire).not.toContain(marker);expect(foreignWire).toContain(globalMarker);
  // A real canonical APPEND whose original authority was consumed during a
  // failed Worker receipt cannot later acquire trusted origin on a rerun.
  const lostMarker="F2_MISSING_ORIGIN_BERYL_8254",lost=phase.create("chat");
  await phase.turn(lost,"chat","beryl "+lostMarker,undefined,"drop");
  await phase.turn(lost,"chat","beryl "+lostMarker,undefined,"reuse");
  const newGlobal=phase.create("chat"),newMarker="F2_NEW_ORIGIN_BERYL_8254";
  await phase.turn(newGlobal,"chat","beryl "+newMarker);
  const audit=phase.create("chat"),auditWire=await phase.turn(audit,"chat","beryl");
  expect.soft(auditWire).not.toContain(lostMarker);expect.soft(auditWire).not.toContain(lost);
  expect(auditWire).toContain(newMarker);
 }finally{
  await phase?.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
  vi.unstubAllGlobals();vi.unstubAllEnvs();
  const summary={pid:process.pid,base,wire:wire.map(({raw,...r})=>r),errors};
  fs.writeFileSync(path.join(evidence,"manifest.json"),JSON.stringify(summary,null,2),{flag:"wx"});
  console.log("F2_ACTUAL_WIRE_EVIDENCE",JSON.stringify(summary));
  if(!preserve)fs.rmSync(base,{recursive:true,force:true});
 }
},120000);