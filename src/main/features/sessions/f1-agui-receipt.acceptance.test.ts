import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {EventEmitter} from "node:events";
import {randomBytes,randomUUID,createHash} from "node:crypto";
import {expect,it,vi} from "vitest";
import {IPC} from "../../../shared/ipc-channels";

import type {WebContents} from "electron";
import type {ModelSettings} from "../../model/config/model-settings";


const edge=vi.hoisted(()=>({profile:"",home:"",contents:undefined as any,window:undefined as any,
 handlers:new Map<string,(event:any,payload?:any)=>any>(),dialog:vi.fn()}));
vi.mock("electron",()=>({
 app:{isPackaged:false,getAppPath:()=>process.cwd(),getPath:(key:string)=>{if(key==="userData")return edge.profile;if(key==="home")return edge.home;if(["desktop","documents","downloads"].includes(key))return path.join(edge.home,key);throw Error("F1 fixture rejects other app paths");}},
 BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===edge.contents?edge.window:null},
 dialog:{showOpenDialog:edge.dialog},shell:{openPath:vi.fn()},
 ipcMain:{handle:(key:string,fn:typeof edge.handlers extends Map<string,infer F>?F:never)=>edge.handlers.set(key,fn),on:vi.fn(),removeHandler:vi.fn(),removeListener:vi.fn()}
}));
// Real token usage store is confined to the synthetic profile; no missing mocks.


const sha=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
type Mode="chat"|"work"|"code";
type Wire={path:string;sha:string;bytes:number;status:number;label?:string;raw:Buffer};
it("real AGUI ordinary receipts: formal natural intake and isolated four-turn preview survive restart",async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),"ff-f1-agui-real-"));
 const home=path.join(base,"synthetic-home"),profileRoot=path.join(base,"profile"),project=path.join(base,"project-a"),projectB=path.join(base,"project-b"),production=path.join(base,"unused-production");
 for(const p of [home,profileRoot,project,projectB,production])fs.mkdirSync(p);const fixturePath=path.join(project,"receipt-fixture.txt");fs.writeFileSync(fixturePath,"Synthetic project fixture");edge.home=home;for(const k of ["desktop","documents","downloads"])fs.mkdirSync(path.join(home,k));
 vi.stubEnv(process.platform==="win32"?"USERPROFILE":"HOME",home);
 const wires:Wire[]=[],errors:string[]=[],key=randomBytes(32);
 let expected:{query:string;answer:string;remaining:number;fail:boolean}|undefined;
 const real=globalThis.fetch;
 const server=http.createServer((req,res)=>{
  const chunks:Buffer[]=[];req.on("data",x=>chunks.push(Buffer.from(x)));req.on("end",()=>{
   const raw=Buffer.concat(chunks),url=String(req.url),wire:Wire={path:url,sha:sha(raw),bytes:raw.length,status:400,raw};wires.push(wire);
   try{
    if(url==="/api/ps"&&req.method==="GET"&&raw.length===0||url==="/api/show"&&req.method==="POST"&&JSON.stringify(JSON.parse(raw.toString("utf8")))===JSON.stringify({model:"offline-fixture",name:"offline-fixture"})){wire.status=404;res.writeHead(404);res.end();return;}
    if(url!=="/v1/chat/completions"||req.method!=="POST")throw Error("unexpected fixture request");
    const body=JSON.parse(raw.toString("utf8"));
    if(body.messages?.some((m:any)=>m.role==="system"&&m.content.includes("Protocol: user-fact-v2."))){
      if(!raw.toString("utf8").includes("My editor is Vim"))throw Error("incorrect natural source");
      wire.status=200;wire.label="natural";res.writeHead(200,{"content-type":"application/json"});
      res.end(JSON.stringify({choices:[{message:{role:"assistant",content:JSON.stringify({facts:[{subject:"user",attribute:"editor",value:"Vim",polarity:"positive",status:"asserted",quote:"My editor is Vim",reason:"direct user statement"}]})},finish_reason:"stop"}],usage:{prompt_tokens:50,completion_tokens:10}}));
      return;
    }
    if(!expected)throw Error("unexpected foreground fixture request");
    const query=expected.query;
    if(!body.messages?.some((m:any)=>m.role==="user"&&m.content===query))throw Error("missing exact current user");
    wire.label=query;if(expected.fail){wire.status=400;res.writeHead(400,{"content-type":"application/json"});res.end(JSON.stringify({error:{message:"synthetic rejection"}}));return;}wire.status=200;
    const planned=expected.remaining>0?{id:"read-"+expected.remaining--,type:"function",function:{name:"read_file",arguments:JSON.stringify({path:fixturePath,startLine:1,maxLines:2,response_format:"detailed"})}}:undefined;
    const answer=expected.answer,chunk=(delta:object,finish_reason:string|null)=>JSON.stringify({id:"f1-agui-"+wires.length,object:"chat.completion.chunk",created:1,model:"offline-fixture",choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}:{})});
    if(body.stream){res.writeHead(200,{"content-type":"text/event-stream"});res.end("data: "+chunk(planned?{role:"assistant",tool_calls:[{...planned,index:0}]}:{role:"assistant",content:answer},null)+"\n\ndata: "+chunk({},planned?"tool_calls":"stop")+"\n\ndata: [DONE]\n\n");}
    else{res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({id:"f1-agui",object:"chat.completion",created:1,model:"offline-fixture",choices:[{message:planned?{role:"assistant",tool_calls:[planned]}:{role:"assistant",content:answer},finish_reason:planned?"tool_calls":"stop"}],usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}));}
   }catch(e){errors.push(String(e));res.writeHead(400);res.end();}
  });
 });
 await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
 const addr=server.address();if(!addr||typeof addr==="string")throw Error("server address");
 const baseUrl="http://127.0.0.1:"+addr.port+"/v1",origin=new URL(baseUrl).origin;
 const config={provider:"Offline F1 OpenAI-compatible",model:"offline-fixture",baseUrl,apiKey:"synthetic-only",explicitTransport:"openai" as const};
 const settings={...config,contextWindowTokens:128000,modelProfiles:[{id:"offline-f1",...config,contextWindowTokens:128000}],defaultModelProfileId:"offline-f1",chatRequestTimeoutSec:15} as ModelSettings;
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{const request=new Request(input,init);if(new URL(request.url).origin!==origin)throw Error("F1 external network forbidden");return real(request,{redirect:"error"});});
 const database=path.join(base,"memory.sqlite");
 let phase:Awaited<ReturnType<typeof boot>>|undefined;
 async function boot(){
  vi.resetModules();edge.handlers.clear();edge.dialog.mockReset();
  const {initializeStorageContext}=await import("../../base/storage/storage-context"),{resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+profileRoot],env:{},isPackaged:false,productionAppData:production})).dataRoot;
  fs.mkdirSync(edge.profile,{recursive:true});
  const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");const transcript=getConversationTranscriptStore(edge.profile);
  const transcriptOwner=transcript.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:edge.profile});
  const {openMemoryRepository}=await import("../../memory/database/repository"),repo=openMemoryRepository({databasePath:database,key,clock:Date.now,enableBatchJournal:true});
  const events:any[]=[],contents=Object.assign(new EventEmitter(),{id:37,mainFrame:{},isDestroyed:()=>false,send:vi.fn((channel:string,payload:unknown)=>{if(channel===IPC.AGUI_EVENT)events.push(payload)})});
  edge.contents=contents;edge.window={webContents:contents,isDestroyed:()=>false};
  const event={sender:contents,senderFrame:contents.mainFrame};
  const store=await import("./chats-store"),{registerChatsIpc}=await import("./chats-ipc"),{createWorkspaceBindingOwner}=await import("./workspace-binding-owner");
  const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const {createMainDefaultMemory}=await import("../../agent/memory-runtime/main-default-memory"),{getAgentRunStore}=await import("../../agent/loop/run-store");
  const runStore=getAgentRunStore(edge.profile);
  const reconciled:import("../../memory/core/memory-batch-worker-contract").BatchJournalReconcileResult[]=[];
  const memory=createMainDefaultMemory({
   getChatWindow:()=>edge.window,targets,getSession:store.getSession,getSessionKind:store.getSessionKind,getSessionForWorkspaceAccess:store.getSessionForWorkspaceAccess,captureWorkspaceBindingForRun:store.captureWorkspaceBindingForRun,getSessionModelSelectionRevision:store.getSessionModelSelectionRevision,listSessionIds:()=>store.listSessions().map(x=>x.id),lookupSessionTitles:store.lookupSessionTitles,
   store:transcript,runReader:{get:id=>runStore.evidence(id),session:id=>runStore.session(id)},settings:()=>settings,
   openBackend:async()=>({transport:{sourceCommand:async c=>repo.sourceCommand(c),contextCommand:async c=>repo.contextCommand(c),policyCommand:async c=>repo.policyCommand(c),recallCommand:async c=>repo.recallCommand(c),historyCommand:async c=>repo.historyCommand(c)},
    batchSimulation:true as const,batchJournal:{memoryBatchCommand:async command=>{const result=repo.memoryBatchCommand(command);if(command.operation==="reconcile")reconciled.push(result as import("../../memory/core/memory-batch-worker-contract").BatchJournalReconcileResult);return result as never;}},
    endpointFactory:async()=>{throw Error("requires actual SQLite owner, not native legacy fallback")},close:async()=>{}})
  });
  const owner=createWorkspaceBindingOwner();
  registerChatsIpc(undefined,{memory,workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  const {setReactChatWindow}=await import("../../platform/windows/window-state");setReactChatWindow(edge.window);
  const {registerChatUiIpc}=await import("./chat-ui-ipc");registerChatUiIpc({windowManager:null,live2dWindowLifecycle:{getDiagnostics:()=>({})},onActiveTargetChanged:()=>memory.refresh()});
  const invoke=(channel:string,value?:unknown)=>edge.handlers.get(channel)!(event,value);
  const active=async(id:string,mode:Mode)=>{expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:id,mode,rendererTargetId:"f1-agui-main"})).toBe(true);};
  const create=(mode:Mode)=>invoke(IPC.CHATS_CREATE,{mode}).id as string;
  async function bind(id:string,mode:"work"|"code",dir=project){
   await active(id,mode);edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[dir]});
   const pick=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode,sessionId:id});
   expect(pick).toMatchObject({ok:true,selectionRef:expect.any(String)});
   expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:pick.path,selectionRef:pick.selectionRef})).toMatchObject({ok:true});
   const authority=store.captureWorkspaceBindingForRun(id,mode);expect(authority?.directoryCurrent()).toBe(true);return authority!;
  }
  const {toolRegistry}=await import("../../tooling/registry/tool-registry");await import("../../agent/tools/fs-tools");
  const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime"),hostSettings=await import("../../platform/settings/settings-facade");
  const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadGeneralSettings:hostSettings.loadGeneralSettings,loadModelSettings:()=>settings,loadUserProfile:()=>({}),socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",defaultMemory:memory} as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
  const agui=await import("../chat/agui-bridge");
   agui.registerAgUiIpc(runtime.buildOptions,()=>{},()=>edge.window,undefined,undefined,undefined,memory);
  async function turn(id:string,mode:Mode,query:string,answer:string,toolRounds=0,negative?:"failed"|"cancelled",localForget=false,edit=false){
   await active(id,mode);
   const before=wires.filter(w=>w.status===200&&w.label!=="natural").length,at=Date.now(),assistant=randomUUID();
   const previous=store.getSession(id)!.messages,lastUser=previous.map(m=>m.role).lastIndexOf("user");
   const user=edit?previous[lastUser].id:randomUUID();
   const message={id:user,role:"user",content:query,at:edit?previous[lastUser].at:at},reply={id:assistant,role:"model",content:"",answersUserMessageId:user,at:at+1};
   if(edit)expect(await invoke(IPC.CHATS_REPLACE_TAIL,{id,startIndex:lastUser,messages:[message,reply]})).toMatchObject({id});
   else{
     expect(await invoke(IPC.CHATS_APPEND,{id,message})).toMatchObject({id});
     expect(await invoke(IPC.CHATS_APPEND,{id,message:reply})).toMatchObject({id});
   }
   expect(expected).toBeUndefined();expected={query,answer,remaining:toolRounds,fail:negative==="failed"};
   try{
    const ack=await invoke(IPC.AGUI_RUN,{sessionId:id,messages:[{role:"user",content:query}],userTurnId:user,assistantTurnId:assistant,...(edit?{transcriptRewind:{disposition:"replace_user",anchorUserTurnId:user}}:{})});
    expect(ack).toMatchObject({success:true,runId:expect.any(String)});
    if(negative==="cancelled")await invoke(IPC.AGUI_CANCEL,ack.runId);
    let terminal:any;const deadline=Date.now()+25000;
    while(Date.now()<deadline){terminal=events.find(e=>e.runId===ack.runId&&["RUN_FINISHED","RUN_ERROR"].includes(e.type));if(terminal&&!agui.hasActiveConversationRun())break;await new Promise(resolve=>setTimeout(resolve,25));}
    expect(agui.hasActiveConversationRun()).toBe(false);
    const entries=(await transcript.read(id)).entries;
    if(negative){
      if(negative==="cancelled")expect(terminal).toMatchObject({type:"RUN_FINISHED",result:{status:"cancelled"}});
      else expect(terminal?.type==="RUN_ERROR"||terminal?.result?.status==="runtime_error").toBe(true);
      expect(store.getSession(id)?.runPresentations?.[assistant]?.ordinaryTurnSettlement).toBeUndefined();
      return "";
    }
    expect(terminal).toMatchObject({type:"RUN_FINISHED",result:{status:"success"}});
    if(localForget){
      const record=store.getSession(id)?.runPresentations?.[assistant];
      expect(record).toMatchObject({phase:"finished"});
      expect(record?.ordinaryTurnSettlement).toBeUndefined();
      expect(entries.filter(e=>e.kind==="assistant"&&e.runId===ack.runId)).toHaveLength(1);
      expect(runStore.evidence(ack.runId)).toBeNull();
      expect(wires.filter(w=>w.status===200&&w.label!=="natural")).toHaveLength(before);
      return "";
    }
    const committed=entries.filter(e=>e.kind==="assistant"&&e.runId===ack.runId&&e.turnId===assistant).at(-1);
    expect(committed).toMatchObject({kind:"assistant",payload:{content:answer}});
    // Normal renderer projection persists the actual transcript result through
    // its ordinary upsert; never supplies source/origin evidence.
    const stored=store.getSession(id);const row=stored?.messages.find(m=>m.id===assistant);expect(row).toBeDefined();
    if(edit){
      expect(entries.findLast(e=>e.kind==="turn_rewind")).toMatchObject({turnId:user,revision:2,payload:{disposition:"replace_user",replacementUser:{text:query}}});
      // Chat's legacy rewind does not mint a new ordinary completion proof.
      expect(stored?.runPresentations?.[assistant]?.ordinaryTurnSettlement).toBeUndefined();
      expect(stored?.runPresentations?.[previous[lastUser+1].id]).toBeUndefined();
    }else expect(stored?.runPresentations?.[assistant]).toMatchObject({phase:"finished",ordinaryTurnSettlement:{runId:ack.runId,assistantTurnId:assistant,assistantEntryId:committed!.id,userTurnId:user,revision:1}});
    if(row?.content!==answer)expect(await invoke(IPC.CHATS_UPSERT,{id,message:{...row,content:answer}})).toMatchObject({id});
    const newWires=wires.filter(w=>w.status===200&&w.label!=="natural").slice(before);expect(newWires).toHaveLength(1+toolRounds);
    if(toolRounds){
      const ledger=runStore.evidence(ack.runId);
      expect(ledger).toMatchObject({status:"completed",runId:ack.runId,conversationId:id});
      const results=entries.filter(e=>e.kind==="tool_result"&&e.runId===ack.runId);
      expect(results).toHaveLength(toolRounds);
      expect(results.every(e=>e.kind==="tool_result"&&e.payload.outcome==="success")).toBe(true);
      const {projectBatchTurnSnapshot}=await import("../../conversation/transcript/conversation-transcript-settlement");
      const view=await transcript.withDurableBatchReadLease(id,async(snapshot,incarnation)=>
        projectBatchTurnSnapshot(snapshot,incarnation,()=>({...stored!.runPresentations![assistant].ordinaryTurnSettlement!,toolCalls:ledger!.toolCalls})));
      expect(view.turns).toMatchObject([{userTurnId:user,assistantEntryId:committed!.id,settlementSeq:committed!.seq}]);
    }
    const raw=newWires[0].raw.toString("utf8");
    return raw;
   }finally{expected=undefined;}
  }
  return {store,transcript,repo,runStore,memory,reconciled,create,active,bind,turn,invoke,close:async()=>{expect(agui.hasActiveConversationRun()).toBe(false);await memory.close();owner.dispose();setReactChatWindow(null);transcriptOwner.close();repo.close();}};
 }
 const owner={scopeKey:"desktop-local-profile-v1",actorKey:"desktop-local-user-v1"};
 try {
  phase=await boot();
  // A real pre-admission refusal must not become an empty assistant or a replayed
  // user input in the model's next request. F0 keeps the original failed display.
  const unboundWork=phase.create("work"),deniedUser=randomUUID(),deniedAssistant=randomUUID(),sticker="[sticker:firefly-peek]",failedAt=Date.now();
  await phase.active(unboundWork,"work");
  expect(await phase.invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:unboundWork,entry:{id:deniedUser,rawContent:sticker,visibleContent:"",userSticker:"firefly-peek"}})).toMatchObject({ok:true});
  expect(await phase.invoke(IPC.CHATS_PENDING_CLAIM,unboundWork)).toMatchObject({ok:true,claimed:true,userMessage:{id:deniedUser,content:sticker}});
  const deniedReply={id:deniedAssistant,role:"model",content:"",answersUserMessageId:deniedUser,at:failedAt+1,runSnapshot:{status:"running",updatedAt:failedAt+1}};
  expect(await phase.invoke(IPC.CHATS_APPEND,{id:unboundWork,message:deniedReply})).toMatchObject({id:unboundWork});
  await expect(phase.invoke(IPC.AGUI_RUN,{sessionId:unboundWork,messages:[{role:"user",content:sticker}],userTurnId:deniedUser,assistantTurnId:deniedAssistant})).rejects.toThrow(/^WORKSPACE_SELECTION_REQUIRED$/);
  expect(wires).toEqual([]);
  expect(await phase.invoke(IPC.CHATS_UPSERT,{id:unboundWork,message:{...deniedReply,processMessages:[{id:"notice",content:"workspace required"}],runActivity:{startedAt:failedAt+1,completedAt:failedAt+2,reasoningMs:0},runSnapshot:{status:"terminal",terminalStatus:"runtime_error",updatedAt:failedAt+2}}})).toMatchObject({id:unboundWork});
  expect(await phase.invoke(IPC.CHATS_PENDING_COMPLETE_DISPATCH,{sessionId:unboundWork,messageId:deniedUser})).toMatchObject({ok:true,cleared:true});
  await phase.bind(unboundWork,"work");
  const resumedWire=JSON.parse(await phase.turn(unboundWork,"work","[sticker:firefly-happy]","Synthetic sticker reply"));
  expect(resumedWire.messages.filter((m:any)=>m.role==="user"&&m.content==="[sticker:firefly-happy]")).toHaveLength(1);
  expect(JSON.stringify(resumedWire.messages)).not.toContain(sticker);
  expect(resumedWire.messages.filter((m:any)=>m.role==="assistant")).toEqual([]);
  const acceptedEntries=(await phase.transcript.read(unboundWork)).entries;
  expect(acceptedEntries.some(e=>e.turnId===deniedUser||e.turnId===deniedAssistant||e.id==="backfill:v1:"+deniedUser||e.id==="backfill:v1:"+deniedAssistant)).toBe(false);
  expect(phase.store.getSession(unboundWork)!.messages.slice(0,2).map(m=>m.id)).toEqual([deniedUser,deniedAssistant]);
  const formal=phase.create("chat");
  await phase.turn(formal,"chat","My editor is Vim","A synthetic ordinary response.");
  const jobs=()=>phase!.repo.policyCommand({kind:"naturalJob",scopeKey:owner.scopeKey,body:{actorKey:owner.actorKey,operation:"list"}}) as {jobs:import("../../../shared/memory-automation-contracts").NaturalJobView[]};
  await expect.poll(()=>jobs().jobs.find(job=>job.sourceRef.binding.sessionId===formal)?.capture?.proof).toMatchObject({assistantEntryId:expect.any(String),settlementSeq:expect.any(Number)});
  await expect.poll(()=>wires.filter(w=>w.label==="natural").length).toBe(1);
  const one=phase.create("chat");
  const queue={...owner,sessionId:one,projectKey:null};
  phase.repo.memoryBatchCommand({operation:"setConsent",owner,expectedEpoch:0,enabled:true});
  const negatives=phase.create("chat");
  const negativesQueue={...owner,sessionId:negatives,projectKey:null};
  await phase.turn(negatives,"chat","Synthetic rejected request","Never accepted",0,"failed");
  await phase.turn(negatives,"chat","Synthetic cancelled request","Never accepted",0,"cancelled");
  expect(phase.repo.memoryBatchCommand({operation:"recoverable",queue:negativesQueue})).toEqual([]);
  // Explicit management may have a perfectly valid foreground terminal, but
  // cannot be replayed as the learner's input by a later prepare or recovery.
  const {classifyExplicitMemoryCommand}=await import("../../memory/policy/explicit-command");
  for(const text of ["Remember that I like tea","Correct my preferred language to English","Remember my medical diagnosis is a synthetic fixture"]){
    expect(classifyExplicitMemoryCommand(text)).toBeTruthy();
    await phase.turn(one,"chat",text,"Synthetic management reply");
  }
  await phase.turn(one,"chat","Forget that I like tea","no model",0,undefined,true);
  for(let i=0;i<4;i++){
    await phase.turn(one,"chat","Synthetic preview turn "+i,"Synthetic preview answer "+i);
    if(i<3)expect(phase.repo.memoryBatchCommand({operation:"recoverable",queue})).toEqual([]);
  }
  await expect.poll(()=>phase!.repo.memoryBatchCommand({operation:"recoverable",queue})).toHaveLength(1);
  const completed=phase.repo.memoryBatchCommand({operation:"recoverable",queue});
  const ordinaryIds=phase.store.getSession(one)!.messages.filter(m=>m.role==="user"&&m.content.startsWith("Synthetic preview turn ")).map(m=>m.id);
  const actual=phase.reconciled.flatMap(r=>r.batches).filter(batch=>completed.includes(batch.id)).at(-1);
  expect(actual?.turns.map(t=>t.userTurnId)).toEqual(ordinaryIds);expect(ordinaryIds).toHaveLength(4);
  await phase.close();phase=await boot();
  expect(phase.repo.memoryBatchCommand({operation:"recoverable",queue})).toEqual(completed);
  const {projectBatchTurnSnapshot}=await import("../../conversation/transcript/conversation-transcript-settlement");
  const view=await phase.transcript.withDurableBatchReadLease(one,async(snapshot,incarnation)=>
    projectBatchTurnSnapshot(snapshot,incarnation,(runId,assistant)=>{
      const row=phase!.store.getSession(one)?.runPresentations?.[assistant];
      return row?.phase==="finished"&&row.runId===runId?row.ordinaryTurnSettlement:undefined;
    }));
  expect(view.turns).toHaveLength(7);
  await phase.turn(one,"chat","Synthetic revised preview turn","Synthetic revised answer",0,undefined,false,true);
  expect(phase.repo.memoryBatchCommand({operation:"recoverable",queue})).toEqual([]);
  for(const mode of ["work","code"] as const){
    const id=phase.create(mode);await phase.bind(id,mode);
    await phase.turn(id,mode,"Read the synthetic workspace fixture twice","Synthetic tool-backed answer",2);
  }
  expect(wires.filter(w=>w.label==="natural")).toHaveLength(1);
  expect(errors).toEqual([]);
 }finally{
  await phase?.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));vi.unstubAllGlobals();vi.unstubAllEnvs();
  fs.rmSync(base,{recursive:true,force:true});
 }
},240000);