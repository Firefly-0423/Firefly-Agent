import { EventEmitter } from "node:events";
import fs from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IPC } from "../../shared/ipc-channels";

const fixtureState = vi.hoisted(() => ({ root:"", dataRoot:"", redirect:undefined as string|undefined, scope:{} as object, model:new AbortController(), modelListeners:new Set<()=>void>(), modal:vi.fn() }));
vi.mock("electron", () => ({ app:{getPath:()=>fixtureState.redirect??fixtureState.dataRoot, getAppPath:()=>fixtureState.root, isPackaged:false}, shell:{openPath:vi.fn()}, dialog:{showMessageBox:fixtureState.modal} }));
vi.mock("../base/storage/storage-context", async importOriginal => ({ ...await importOriginal<typeof import("../base/storage/storage-context")>(), installedStorageContext:()=>fixtureState.scope }));
vi.mock("../model/config/model-settings", async importOriginal => ({
  ...await importOriginal<typeof import("../model/config/model-settings")>(),
  listCachedSavedModelProfileIds:()=>["original-profile","changed-profile"],
  acquireSavedModelProfileLease:()=>({ signal:fixtureState.model.signal, release:()=>{} }),
  onModelConnectionChanged:(listener:()=>void)=>{fixtureState.modelListeners.add(listener); return ()=>fixtureState.modelListeners.delete(listener);},
}));
vi.mock("../features/chat/agui-bridge", () => ({findActiveConversationForRun:()=>undefined}));

beforeEach(()=>{
  vi.resetModules(); fixtureState.root=fs.mkdtempSync(join(tmpdir(),"inspect-backends-doc-"));
  fixtureState.dataRoot=fixtureState.root; fixtureState.redirect=undefined; fixtureState.scope={}; fixtureState.model=new AbortController(); fixtureState.modelListeners.clear(); fixtureState.modal.mockReset();
});
afterEach(()=>{
  vi.restoreAllMocks();
  const temp=fs.realpathSync(tmpdir());const target=fs.realpathSync(fixtureState.root);
  expect(relative(temp,target)).toMatch(/^inspect-backends-doc-[A-Za-z0-9]+$/);
  fs.rmSync(target,{recursive:true,force:true});
});

it("actual composed private side receives metadata-only retirement on same-document parent model change without admitting stale or new calls", async () => {
  const {initializeStorageContext}=await import("../base/storage/storage-context");
  const {resolveRuntimeProfile}=await import("../base/identity/runtime-profile");
  const context=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+fixtureState.root],
    isPackaged:false,env:{},productionAppData:join(fixtureState.root,"..","unopened-inspector-production")}));
  fixtureState.dataRoot=context.dataRoot; fixtureState.scope=context;
  const store=await import("../features/sessions/chats-store");store.initialize();
  const {getConversationTranscriptStore}=await import("../conversation/transcript/conversation-transcript-store");
  const transcript=getConversationTranscriptStore(context.dataRoot);
  const { activeChatTargetRegistry:targets }=await import("../platform/interaction/active-chat-target");
  const { createIpcScope }=await import("../base/ipc/ipc-scope");
  const { createInteractiveExecutionExclusion }=await import("../base/lifecycle/interactive-execution-exclusion");
  const { registerInspectorBackends }=await import("./inspector-backends");
  const primary=store.createSession({mode:"chat",modelProfileId:"original-profile",initialMessages:[{id:"main",role:"user",content:"PRIVATE_PARENT",at:1}]});
  const createSide=vi.spyOn(store,"createSession");
  const sent:Array<{channel:string;event:unknown}>=[];
  const sender=Object.assign(new EventEmitter(),{id:88,mainFrame:{},isDestroyed:()=>false,send:(channel:string,event:unknown)=>sent.push({channel,event})});
  const pageKey="original-main-document",caller={sender,senderFrame:sender.mainFrame};
  const window={webContents:sender,isDestroyed:()=>false};
  targets.setActive({sender:sender as never,sessionId:primary.id,mode:"chat",rendererTargetId:pageKey});
  const routes=new Map<string,(...args:any[])=>unknown>();
  const ipc=createIpcScope({handle:(channel,fn)=>routes.set(channel,fn),removeHandler:channel=>routes.delete(channel),on(){},removeListener(){}});
  const gate=createInteractiveExecutionExclusion(), sideIngress={startSide:vi.fn()};
  let ready=true;
  const installed=registerInspectorBackends({ipc,getChatWindow:()=>window as never,isReady:()=>ready,
    tryAcquireTerminalExclusion:()=>gate.tryAcquire("terminal"),sideIngress});
  const invoke=(channel:string,payload:unknown)=>Promise.resolve().then(()=>routes.get(channel)!(caller,pageKey,payload));
  try {
    const opened=await invoke(IPC.SIDE_CHAT_OPEN,primary.id) as import("../../shared/side-chat").SideSnapshot;
    expect(opened).toMatchObject({phase:"idle",messages:[],nextIntentId:expect.any(String)});
    expect(store.listSessions().map(s=>s.id)).toEqual([primary.id]);
    const key={sideId:opened.sideId,generation:opened.generation};
    const internal=createSide.mock.results.at(-1)?.value;
    expect(internal?.temporary).toBe(true);
    const privateId=internal!.id;
    await transcript.append(privateId,{id:"side-volatile-history",kind:"user",turnId:"side-volatile-user",revision:1,payload:{text:"VOLATILE_SIDE"}});
    expect((await transcript.read(privateId)).entries).toHaveLength(1);
    fixtureState.redirect=join(fixtureState.root,"unopened-other-data-root");
    // The real parent observer changes profile while its Main frame, target and document stay the same.
    store.setSessionModelProfile(primary.id,"changed-profile");
    await vi.waitFor(()=>expect(sent).toContainEqual({channel:IPC.SIDE_CHAT_EVENT,event:{...key,seq:1,type:"revoked"}}));
    expect(JSON.stringify(sent)).not.toContain("PRIVATE_PARENT");
    expect(targets.getActive()?.sessionId).toBe(primary.id);
    await expect(invoke(IPC.SIDE_CHAT_STATUS,key)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
    await vi.waitFor(async()=>expect((await transcript.read(privateId)).entries).toEqual([]));
    expect(store.getSession(privateId)).toBeNull();
    expect(store.getSession(primary.id)?.messages).toEqual(primary.messages);
    expect(fs.existsSync(fixtureState.redirect)).toBe(false);
    fixtureState.redirect=undefined;
    // A fresh explicit open is possible after actual retirement, but not if host readiness is gone.
    await vi.waitFor(()=>expect(invoke(IPC.SIDE_CHAT_OPEN,primary.id)).resolves.toMatchObject({generation:2,messages:[]}));
    const second=await invoke(IPC.SIDE_CHAT_OPEN,primary.id) as import("../../shared/side-chat").SideSnapshot;
    ready=false;
    await expect(invoke(IPC.SIDE_CHAT_STATUS,{sideId:second.sideId,generation:second.generation})).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
    await vi.waitFor(()=>expect(sent).toContainEqual({channel:IPC.SIDE_CHAT_EVENT,event:{sideId:second.sideId,generation:second.generation,seq:1,type:"revoked"}}));
    await expect(invoke(IPC.SIDE_CHAT_OPEN,primary.id)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(sideIngress.startSide).not.toHaveBeenCalled();expect(fixtureState.modal).not.toHaveBeenCalled();
  } finally {fixtureState.redirect=undefined;await installed.dispose();ipc.dispose();targets.dispose();}
});

it("uses only the exact Main loaded Chat entry for ordinary terminal, not lookalike origin/path",async()=>{
  const {createTerminalChatPageMatcher}=await import("./inspector-backends");
  expect(typeof createTerminalChatPageMatcher).toBe("function");
  const appPath=fixtureState.root;
  const file=pathToFileURL(join(appPath,"dist","renderer","react","index.html")).href;
  const packaged=createTerminalChatPageMatcher({appPath,isPackaged:true,isDev:false});
  expect(packaged(file)).toBe(true);
  expect(packaged(file+"?sessionId=fixture#terminal")).toBe(true);
  expect(packaged(file+".bak")).toBe(false);
  expect(packaged(pathToFileURL(join(appPath,"dist","renderer","settings","index.html")).href)).toBe(false);
  expect(packaged("http://localhost:5173/react/")).toBe(false);
  expect(createTerminalChatPageMatcher({appPath,isPackaged:true,isDev:true})("http://localhost:5173/react/")).toBe(false);
  const dev=createTerminalChatPageMatcher({appPath,isPackaged:false,isDev:true});
  expect(dev("http://localhost:5173/react/")).toBe(true);
  expect(dev("http://localhost:5173/react/?sessionId=fixture#terminal")).toBe(true);
  for(const url of ["http://localhost:5174/react/","https://localhost:5173/react/","http://localhost:5173/react/evil","http://localhost:5173/react","http://127.0.0.1:5173/react/","http://evil@localhost:5173/react/","http://localhost:5173/react/../react/","http://localhost:5173/react/%2e/","",null,file]) expect(dev(url)).toBe(false);
  expect(createTerminalChatPageMatcher({appPath,isPackaged:false,isDev:false})(file)).toBe(true);
});
