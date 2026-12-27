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
 app:{isPackaged:false,getAppPath:()=>process.cwd(),getPath:(key:string)=>{if(key==="userData")return edge.profile;if(key==="home")return edge.home;if(["desktop","documents","downloads"].includes(key))return path.join(edge.home,key);throw Error("F2 fixture rejects other app paths");}},
 BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===edge.contents?edge.window:null},
 dialog:{showOpenDialog:edge.dialog},shell:{openPath:vi.fn()},
 ipcMain:{handle:(key:string,fn:typeof edge.handlers extends Map<string,infer F>?F:never)=>edge.handlers.set(key,fn),on:vi.fn(),removeHandler:vi.fn(),removeListener:vi.fn()}
}));
// Real token usage store is confined to the synthetic profile; no missing mocks.


const sha=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
type Mode="chat"|"work"|"code";
type Wire={path:string;sha:string;bytes:number;status:number;label?:string;raw:Buffer};
it("real AGUI foreground origin: cold ordinary Chat positive and legacy/project/temporary negatives",async()=>{
 const base=fs.mkdtempSync(path.join(os.tmpdir(),"ff-f2-agui-real-"));
 const home=path.join(base,"synthetic-home"),profileRoot=path.join(base,"profile"),project=path.join(base,"project-a"),projectB=path.join(base,"project-b"),production=path.join(base,"unused-production");
 for(const p of [home,profileRoot,project,projectB,production])fs.mkdirSync(p);edge.home=home;for(const k of ["desktop","documents","downloads"])fs.mkdirSync(path.join(home,k));
 vi.stubEnv(process.platform==="win32"?"USERPROFILE":"HOME",home);
 const evidence=path.join(base,"wire-evidence");fs.mkdirSync(evidence);
 const wires:Wire[]=[],errors:string[]=[],key=randomBytes(32),proofs:any[]=[];const topic="quartz"+randomBytes(4).toString("hex");
 let expected:{query:string;answer:string}|undefined;
 const real=globalThis.fetch;
 const server=http.createServer((req,res)=>{
  const chunks:Buffer[]=[];req.on("data",x=>chunks.push(Buffer.from(x)));req.on("end",()=>{
   const raw=Buffer.concat(chunks),url=String(req.url),wire:Wire={path:url,sha:sha(raw),bytes:raw.length,status:400,raw};wires.push(wire);
   fs.writeFileSync(path.join(evidence,"wire-"+wires.length+".body"),raw,{flag:"wx"});
   try{
    if(url==="/api/ps"&&req.method==="GET"&&raw.length===0||url==="/api/show"&&req.method==="POST"&&JSON.stringify(JSON.parse(raw.toString("utf8")))===JSON.stringify({model:"offline-fixture",name:"offline-fixture"})){wire.status=404;res.writeHead(404);res.end();return;}
    if(url!=="/v1/chat/completions"||req.method!=="POST"||!expected)throw Error("unexpected/non-foreground fixture request");
    const body=JSON.parse(raw.toString("utf8"));const query=expected.query;
    if(!body.messages?.some((m:any)=>m.role==="user"&&m.content===query))throw Error("missing exact current user");
    wire.label=query;wire.status=200;
    const answer=expected.answer,chunk=(delta:object,finish_reason:string|null)=>JSON.stringify({id:"f2-agui-"+wires.length,object:"chat.completion.chunk",created:1,model:"offline-fixture",choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}:{})});
    if(body.stream){res.writeHead(200,{"content-type":"text/event-stream"});res.end("data: "+chunk({role:"assistant",content:answer},null)+"\n\ndata: "+chunk({},"stop")+"\n\ndata: [DONE]\n\n");}
    else{res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({id:"f2-agui",object:"chat.completion",created:1,model:"offline-fixture",choices:[{message:{role:"assistant",content:answer},finish_reason:"stop"}],usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}));}
   }catch(e){errors.push(String(e));res.writeHead(400);res.end();}
  });
 });
 await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve)});
 const addr=server.address();if(!addr||typeof addr==="string")throw Error("server address");
 const baseUrl="http://127.0.0.1:"+addr.port+"/v1",origin=new URL(baseUrl).origin;
 const config={provider:"Offline F2 OpenAI-compatible",model:"offline-fixture",baseUrl,apiKey:"synthetic-only",explicitTransport:"openai" as const};
 const settings={...config,contextWindowTokens:128000,modelProfiles:[{id:"offline-f2",...config,contextWindowTokens:128000}],defaultModelProfileId:"offline-f2",chatRequestTimeoutSec:15} as ModelSettings;
 vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{const request=new Request(input,init);if(new URL(request.url).origin!==origin)throw Error("F2 external network forbidden");return real(request,{redirect:"error"});});
 const database=path.join(base,"memory.sqlite");
 let phase:Awaited<ReturnType<typeof boot>>|undefined;
 async function boot(){
  vi.resetModules();edge.handlers.clear();edge.dialog.mockReset();
  const {initializeStorageContext}=await import("../../base/storage/storage-context"),{resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+profileRoot],env:{},isPackaged:false,productionAppData:production})).dataRoot;
  fs.mkdirSync(edge.profile,{recursive:true});
  const {getConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");const transcript=getConversationTranscriptStore(edge.profile);
  const transcriptOwner=transcript.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:edge.profile});
  const {openMemoryRepository}=await import("../../memory/database/repository"),repo=openMemoryRepository({databasePath:database,key,clock:Date.now});
  const events:any[]=[],contents=Object.assign(new EventEmitter(),{id:37,mainFrame:{},isDestroyed:()=>false,send:vi.fn((channel:string,payload:unknown)=>{if(channel===IPC.AGUI_EVENT)events.push(payload)})});
  edge.contents=contents;edge.window={webContents:contents,isDestroyed:()=>false};
  const event={sender:contents,senderFrame:contents.mainFrame};
  const store=await import("./chats-store"),{registerChatsIpc}=await import("./chats-ipc"),{createWorkspaceBindingOwner}=await import("./workspace-binding-owner");
  const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const {createMainDefaultMemory}=await import("../../agent/memory-runtime/main-default-memory"),{getAgentRunStore}=await import("../../agent/loop/run-store");
  const runStore=getAgentRunStore(edge.profile);
  const memory=createMainDefaultMemory({
   getChatWindow:()=>edge.window,targets,getSession:store.getSession,getSessionKind:store.getSessionKind,getSessionForWorkspaceAccess:store.getSessionForWorkspaceAccess,captureWorkspaceBindingForRun:store.captureWorkspaceBindingForRun,getSessionModelSelectionRevision:store.getSessionModelSelectionRevision,listSessionIds:()=>store.listSessions().map(x=>x.id),lookupSessionTitles:store.lookupSessionTitles,
   store:transcript,runReader:{get:id=>runStore.evidence(id),session:id=>runStore.session(id)},settings:()=>settings,
   openBackend:async()=>({transport:{sourceCommand:async c=>repo.sourceCommand(c),contextCommand:async c=>repo.contextCommand(c),policyCommand:async c=>repo.policyCommand(c),recallCommand:async c=>repo.recallCommand(c),historyCommand:async c=>repo.historyCommand(c)},
    endpointFactory:async()=>{throw Error("requires actual SQLite owner, not native legacy fallback")},close:async()=>{}})
  });
  const owner=createWorkspaceBindingOwner();
  registerChatsIpc(undefined,{memory,workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  const {setReactChatWindow}=await import("../../platform/windows/window-state");setReactChatWindow(edge.window);
  const {registerChatUiIpc}=await import("./chat-ui-ipc");registerChatUiIpc({windowManager:null,live2dWindowLifecycle:{getDiagnostics:()=>({})},onActiveTargetChanged:()=>memory.refresh()});
  const invoke=(channel:string,value?:unknown)=>edge.handlers.get(channel)!(event,value);
  const active=async(id:string,mode:Mode)=>{expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:id,mode,rendererTargetId:"f2-agui-main"})).toBe(true);};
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
  const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadGeneralSettings:hostSettings.loadGeneralSettings,loadModelSettings:()=>settings,loadUserProfile:()=>({}),skillRegistry:{getEnabled:()=>[],getEnabledForMode:()=>[],getBody:()=>null},socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",defaultMemory:memory} as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
  const agui=await import("../chat/agui-bridge");
  // Explicit F2-only scope: retain all real foreground authority, transcript,
  // and attachment issuance APIs. Optional unrelated post-turn F1 learning
  // is not wired in this fixture; no model request for it is claimed/tested.
  const {onTurnSucceeded:_unrelatedPostTurn,...foreground}=memory;
  agui.registerAgUiIpc(runtime.buildOptions,()=>{},()=>edge.window,undefined,undefined,undefined,foreground);
  async function turn(id:string,mode:Mode,query:string,answer:string,legacyRefusal?:"allow"|"require"){
   await active(id,mode);
   const before=wires.filter(w=>w.status===200).length,at=Date.now(),user=randomUUID(),assistant=randomUUID();
   expect(await invoke(IPC.CHATS_APPEND,{id,message:{id:user,role:"user",content:query,at}})).toMatchObject({id});
   expect(await invoke(IPC.CHATS_APPEND,{id,message:{id:assistant,role:"model",content:"",answersUserMessageId:user,at:at+1}})).toMatchObject({id});
   expect(expected).toBeUndefined();expected={query,answer};
   try{
    const ack=await invoke(IPC.AGUI_RUN,{sessionId:id,messages:[{role:"user",content:query}],userTurnId:user,assistantTurnId:assistant});
    expect(ack).toMatchObject({success:true,runId:expect.any(String)});
    let terminal:any;const deadline=Date.now()+25000;
    while(Date.now()<deadline){terminal=events.find(e=>e.runId===ack.runId&&["RUN_FINISHED","RUN_ERROR"].includes(e.type));if(terminal&&!agui.hasActiveConversationRun())break;await new Promise(resolve=>setTimeout(resolve,25));}
    expect(agui.hasActiveConversationRun()).toBe(false);
    const entries=(await transcript.read(id)).entries;
    if(legacyRefusal&&terminal?.type==="RUN_ERROR"){
     expect(terminal).toMatchObject({type:"RUN_ERROR",code:"MEMORY_CONTEXT_RECENT_INCOMPLETE",errorSource:"context"});
     expect(wires.filter(w=>w.status===200)).toHaveLength(before);
     expect(entries.some(e=>e.kind==="backfill_boundary")).toBe(true);
     proofs.push({id,mode,query,runId:ack.runId,entries,terminal,modelWireCount:0});return "";
    }
    expect(legacyRefusal).not.toBe("require");
    expect(terminal).toMatchObject({type:"RUN_FINISHED",result:{status:"success"}});
    const committed=entries.find(e=>e.kind==="assistant"&&e.runId===ack.runId&&e.turnId===assistant);
    expect(committed).toMatchObject({kind:"assistant",payload:{content:answer}});
    // Normal renderer projection persists the actual transcript result through
    // its ordinary upsert; never supplies source/origin evidence.
    const stored=store.getSession(id);const row=stored?.messages.find(m=>m.id===assistant);expect(row).toBeDefined();
    if(row?.content!==answer)expect(await invoke(IPC.CHATS_UPSERT,{id,message:{...row,content:answer}})).toMatchObject({id});
    const newWires=wires.filter(w=>w.status===200).slice(before);expect(newWires).toHaveLength(1);
    const raw=newWires[0].raw.toString("utf8");
    proofs.push({id,mode,query,answer,runId:ack.runId,entries,wire:newWires[0].sha});
    return raw;
   }finally{expected=undefined;}
  }
  return {store,transcript,create,active,bind,turn,invoke,close:async()=>{expect(agui.hasActiveConversationRun()).toBe(false);await memory.close();owner.dispose();setReactChatWindow(null);transcriptOwner.close();repo.close();}};
 }
 const sentinel=(kind:string)=>"F2_"+kind+"_"+randomUUID();
 const global=sentinel("GLOBAL"),second=sentinel("SECOND"),legacyMarker=sentinel("LEGACY"),legacySuffix=sentinel("LEGACY_SUFFIX"),unknownMarker=sentinel("UNKNOWN"),partialMarker=sentinel("INTERRUPTED"),partialSuffix=sentinel("PARTIAL_SUFFIX"),workMarker=sentinel("WORK"),tempMarker=sentinel("TEMP"),oldBoundaryMarker=sentinel("OLD_BOUNDARY"),forged=sentinel("FORGED_UI"),orphanMarker=sentinel("ORPHAN"),metadataMarker=sentinel("METADATA_ONLY");
 function history(raw:string){return JSON.parse(raw).messages.filter((m:any)=>m.role==="user"&&typeof m.content==="string"&&m.content.startsWith('<untrusted_memory source="history">')).map((m:any)=>m.content).join("\n");}
 function positive(raw:string,id:string,mark:string){
  const messages=JSON.parse(raw).messages.filter((m:any)=>m.role==="user"&&typeof m.content==="string"&&m.content.startsWith('<untrusted_memory source="history">'));
  const rows=messages.flatMap((m:any)=>JSON.parse(m.content.slice(m.content.indexOf("\n")+1,m.content.lastIndexOf("</untrusted_memory>")).trim().replaceAll("&quot;",'"').replaceAll("&apos;","'").replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&")));
  expect.soft(rows.some((r:any)=>r.sourceSession===id&&r.classification==="raw-history"&&r.messages?.some((m:any)=>m.originalRole==="assistant"&&m.text.includes(mark))&&r.provenance?.some((p:any)=>p.active&&p.sessionId===id&&p.originalRole==="assistant"))).toBe(true);
 }
 try{
  phase=await boot();
  const source=phase.create("chat");
  await phase.turn(source,"chat",topic+" first ordinary",topic+" "+global);
  expect.soft((await phase.transcript.read(source)).entries.some(e=>e.kind==="backfill_boundary")).toBe(false);
  await phase.turn(source,"chat",topic+" second ordinary",topic+" "+second);
  expect.soft((await phase.transcript.read(source)).entries.some(e=>e.kind==="backfill_boundary")).toBe(false);
  const noOrigin=phase.create("chat");
  // A physical metadata-only prefix is not a canonical user continuation.
  // This old session is reopened without a fresh host CREATE claim.
  const metadataOnly=phase.create("chat");
  await phase.transcript.append(metadataOnly,{id:"interrupted-"+randomUUID(),kind:"interruption",payload:{reason:"user_cancel"}});
  expect((await phase.transcript.read(metadataOnly)).entries.map(e=>e.kind)).toEqual(["interruption"]);
  // Existing note-only physical marker from an earlier empty dispatch remains
  // permanently untrusted. This is a negative fixture, never an origin grant.
  const oldBoundary=phase.create("chat");
  await phase.transcript.append(oldBoundary,{id:"backfill:v1:"+oldBoundary,kind:"backfill_boundary",payload:{note:"UI 会话历史确定性回填边界"}});
  // Renderer projection of a valid old answer can change; the physical answer
  // and typed origin must be used, never the forged display content.
  const oldDisplay=phase.store.getSession(source)?.messages.at(-1);expect(oldDisplay?.role).toBe("model");await phase.active(source,"chat");
  expect(await phase.invoke(IPC.CHATS_UPSERT,{id:source,message:{...oldDisplay,content:topic+" "+forged}})).toMatchObject({id:source});
  expect(phase.store.getSession(source)?.messages.at(-1)?.content).toBe(topic+" "+forged);
  expect((await phase.transcript.read(source)).entries.some(e=>e.kind==="assistant"&&e.payload.content===topic+" "+second)).toBe(true);
  const legacy=phase.create("chat");await phase.active(legacy,"chat");
  // Genuine previous display data without canonical source proof. No direct
  // origin rows or trusted application side channels are fabricated.
  const legacyUser=randomUUID(),legacyAnswer=randomUUID(),legacyAt=Date.now();
  expect(await phase.invoke(IPC.CHATS_APPEND,{id:legacy,message:{id:legacyUser,role:"user",content:topic+" legacy old user",at:legacyAt}})).toMatchObject({id:legacy});
  expect(await phase.invoke(IPC.CHATS_APPEND,{id:legacy,message:{id:legacyAnswer,role:"model",content:topic+" "+legacyMarker,answersUserMessageId:legacyUser,at:legacyAt+1}})).toMatchObject({id:legacy});
  const orphan=phase.create("chat");await phase.active(orphan,"chat");
  expect(await phase.invoke(IPC.CHATS_APPEND,{id:orphan,message:{id:randomUUID(),role:"model",content:topic+" "+orphanMarker,at:Date.now()}})).toMatchObject({id:orphan});
  const partial=phase.create("chat");const oldTurn=randomUUID(),oldAnswer=randomUUID();
  // Simulate a genuine interrupted historical backfill (two complete rows but
  // no closing marker). This is physical negative fixture only; no origin.
  await phase.transcript.append(partial,{id:"backfill:v1:"+oldTurn,kind:"user",turnId:oldTurn,revision:1,payload:{text:topic+" partial old user"}});
  await phase.transcript.append(partial,{id:"backfill:v1:"+oldAnswer,kind:"assistant",payload:{role:"assistant",content:topic+" "+partialMarker}});
  const projectSource=phase.create("work");await phase.bind(projectSource,"work");await phase.turn(projectSource,"work",topic+" project source",topic+" "+workMarker);
  const same=phase.create("code");await phase.bind(same,"code");const sameWire=await phase.turn(same,"code",topic+" same project","same answer");positive(sameWire,projectSource,workMarker);
  const beforeRetired=wires.length, beforeList=phase.invoke(IPC.CHATS_LIST);
  expect(()=>phase!.invoke(IPC.CHATS_CREATE,{mode:"chat",temporary:true})).toThrow("TEMPORARY_CHAT_RETIRED");
  expect(wires).toHaveLength(beforeRetired);expect(phase.invoke(IPC.CHATS_LIST)).toEqual(beforeList);
  // Main-only ephemeral creation still exists for internal isolated flows. Keep the F2 negative.
  const temporary=phase.store.createSession({mode:"chat",temporary:true,modelProfileId:"offline-f2"}).id;
  await phase.turn(temporary,"chat",topic+" temporary",topic+" "+tempMarker);
  await phase.close();phase=undefined;
  phase=await boot();
  expect(phase.store.getSession(source)?.messages.some(m=>m.content.includes(global))).toBe(true);
  const final=phase.create("chat");const cold=await phase.turn(final,"chat",topic+" cold recall","cold answer");positive(cold,source,global);positive(cold,source,second);
  for(const marker of [legacyMarker,legacySuffix,unknownMarker,partialMarker,partialSuffix,workMarker,tempMarker,oldBoundaryMarker,forged,orphanMarker,metadataMarker])expect.soft(cold).not.toContain(marker);
  for(const id of [legacy,partial,projectSource,temporary,oldBoundary,orphan,metadataOnly])expect.soft(history(cold)).not.toContain(id);
  // Old empty and mixed sources remain unknown even with normal new user APPEND.
  await phase.turn(noOrigin,"chat",topic+" old empty",topic+" "+unknownMarker);
  expect((await phase.transcript.read(noOrigin)).entries.filter(e=>e.kind==="backfill_boundary")).toHaveLength(1);
  await phase.turn(legacy,"chat",topic+" legacy suffix",topic+" "+legacySuffix,"allow");
  const mixed=(await phase.transcript.read(legacy)).entries;expect(mixed.filter(e=>e.kind==="backfill_boundary")).toHaveLength(1);expect(mixed.some(e=>e.id.startsWith("backfill:v1:")&&e.kind==="assistant")).toBe(true);
  await phase.turn(legacy,"chat",topic+" legacy next","legacy next","allow");expect((await phase.transcript.read(legacy)).entries.filter(e=>e.kind==="backfill_boundary")).toHaveLength(1);
  await phase.turn(partial,"chat",topic+" partial suffix",topic+" "+partialSuffix,"allow");expect((await phase.transcript.read(partial)).entries.filter(e=>e.kind==="backfill_boundary")).toHaveLength(1);
  await phase.turn(oldBoundary,"chat",topic+" old marker suffix",topic+" "+oldBoundaryMarker);expect((await phase.transcript.read(oldBoundary)).entries.filter(e=>e.kind==="backfill_boundary")).toHaveLength(1);
  await phase.turn(metadataOnly,"chat",topic+" metadata-only suffix",topic+" "+metadataMarker,"allow");
  expect.soft((await phase.transcript.read(metadataOnly)).entries.filter(e=>e.kind==="backfill_boundary")).toHaveLength(1);
  await phase.turn(orphan,"chat",topic+" orphan suffix","must not send","require");
  const next=phase.create("chat");const again=await phase.turn(next,"chat",topic+" deny unknown legacy","deny answer");
  positive(again,source,global);for(const marker of [legacyMarker,legacySuffix,unknownMarker,partialMarker,partialSuffix,workMarker,tempMarker,oldBoundaryMarker,forged,orphanMarker,metadataMarker])expect.soft(again).not.toContain(marker);
  for(const id of [noOrigin,legacy,partial,temporary,projectSource,oldBoundary,orphan,metadataOnly])expect.soft(history(again)).not.toContain(id);
  // Re-selecting project A and then B cannot change the original typed attribution.
  expect(phase.store.getWorkspaceBinding(projectSource)).toBeUndefined();await phase.bind(projectSource,"work");
  phase.store.clearWorkspaceBinding(projectSource);await phase.bind(projectSource,"work",projectB);
  const foreign=phase.create("code");await phase.bind(foreign,"code",projectB);const other=await phase.turn(foreign,"code",topic+" other project","foreign answer");positive(other,source,global);expect.soft(other).not.toContain(workMarker);expect.soft(history(other)).not.toContain(projectSource);
  expect(errors).toEqual([]);
 }finally{
  await phase?.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));vi.unstubAllGlobals();vi.unstubAllEnvs();
  fs.writeFileSync(path.join(evidence,"manifest.json"),JSON.stringify({pid:process.pid,base,wires:wires.map(({raw,...r})=>r),errors,proofs},null,2),{flag:"wx"});
  console.log("F2_AGUI_ENTRY_EVIDENCE",JSON.stringify({pid:process.pid,base,wires:wires.length,errors}));
  if(process.env.FIREFLY_F2_VERIFY_ARCHIVE!=="1")fs.rmSync(base,{recursive:true,force:true});
 }
},240000);
