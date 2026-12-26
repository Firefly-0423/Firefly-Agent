import { EventEmitter } from "node:events";
import fs from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IPC } from "../../shared/ipc-channels";

const fixtureState = vi.hoisted(() => ({ root:"", dataRoot:"", redirect:undefined as string|undefined, scope:{} as object, model:new AbortController(), modelListeners:new Set<()=>void>(), modal:vi.fn(), terminalFactory:vi.fn() }));
vi.mock("electron", () => ({ app:{getPath:()=>fixtureState.redirect??fixtureState.dataRoot, getAppPath:()=>fixtureState.root, isPackaged:false}, shell:{openPath:vi.fn()}, dialog:{showMessageBox:fixtureState.modal} }));
vi.mock("../model/config/model-settings", async importOriginal => ({
  ...await importOriginal<typeof import("../model/config/model-settings")>(),
  listCachedSavedModelProfileIds:()=>["original-profile","changed-profile"],
  acquireSavedModelProfileLease:()=>({ signal:fixtureState.model.signal, release:()=>{} }),
  onModelConnectionChanged:(listener:()=>void)=>{fixtureState.modelListeners.add(listener); return ()=>fixtureState.modelListeners.delete(listener);},
}));
vi.mock("../features/chat/agui-bridge", () => ({findActiveConversationForRun:()=>undefined}));
// Only the native process transport is simulated; real composition, actual store,
// IPC routes, authority, confirmation adapter and exclusion remain in use.
vi.mock("../platform/user-terminal/terminal-native-launcher",()=>({createWindowsTerminalTransportFactory:()=>fixtureState.terminalFactory}));

beforeEach(()=>{
  vi.resetModules(); fixtureState.root=fs.mkdtempSync(join(tmpdir(),"inspect-manual-terminal-doc-"));
  fixtureState.dataRoot=fixtureState.root; fixtureState.redirect=undefined; fixtureState.scope={}; fixtureState.model=new AbortController(); fixtureState.modelListeners.clear(); fixtureState.modal.mockReset();fixtureState.terminalFactory.mockReset();
});
afterEach(()=>{
  vi.restoreAllMocks();
  const temp=fs.realpathSync(tmpdir());const target=fs.realpathSync(fixtureState.root);
  expect(relative(temp,target)).toMatch(/^inspect-manual-terminal-doc-[A-Za-z0-9]+$/);
  fs.rmSync(target,{recursive:true,force:true});
});

it("actual manual terminal composition permits a confirmed ordinary local session without AI generation, excludes CUA, and runtime I/O uses logical cell only",async()=>{
  const {initializeStorageContext}=await import("../base/storage/storage-context");
  const {resolveRuntimeProfile}=await import("../base/identity/runtime-profile");
  const context=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+fixtureState.root],
    isPackaged:false,env:{},productionAppData:join(fixtureState.root,"..","unopened-inspector-production")}));
  fixtureState.dataRoot=context.dataRoot;
  const store=await import("../features/sessions/chats-store");
  const {createWorkspaceBindingOwner,directoryKey}=await import("../features/sessions/workspace-binding-owner");
  const owner=createWorkspaceBindingOwner();store.initialize(owner);
  const session=store.createSession({mode:"work"},owner);
  const chosen=join(fixtureState.root,"fixture-workspace");fs.mkdirSync(chosen);
  const root=fs.realpathSync(chosen),directory=directoryKey(root)!;
  expect(store.setWorkspaceBinding(session.id,{workspaceRoot:root,displayName:"fixture",boundAt:1},{root,key:directory})).not.toBeNull();
  const {readPermissionGeneration}=await import("../base/status/observed-permission-generation");
  expect(readPermissionGeneration()).toBeUndefined();
  const { activeChatTargetRegistry:targets }=await import("../platform/interaction/active-chat-target");
  const { createIpcScope }=await import("../base/ipc/ipc-scope");
  const { createInteractiveExecutionExclusion }=await import("../base/lifecycle/interactive-execution-exclusion");
  const { registerInspectorBackends }=await import("./inspector-backends");
  const {isDev}=await import("../base/identity/env");
  const entry=isDev?"http://localhost:5173/react/":pathToFileURL(join(fixtureState.root,"dist","renderer","react","index.html")).href;
  const sent:Array<{channel:string;event:import("../../shared/user-terminal-types").TerminalState}>=[];
  const sender=Object.assign(new EventEmitter(),{id:89,mainFrame:{url:entry+"?sessionId="+session.id},isDestroyed:()=>false,
    send:(channel:string,event:import("../../shared/user-terminal-types").TerminalState)=>sent.push({channel,event})});
  const pageKey="ordinary-user-main-document",caller={sender,senderFrame:sender.mainFrame};
  const window={webContents:sender,isDestroyed:()=>false};
  targets.setActive({sender:sender as never,sessionId:session.id,mode:"work",rendererTargetId:pageKey});
  const routes=new Map<string,(...args:any[])=>unknown>();
  const ipc=createIpcScope({handle:(channel,fn)=>routes.set(channel,fn),removeHandler:channel=>routes.delete(channel),on(){},removeListener(){}});
  const gate=createInteractiveExecutionExclusion();
  let allow!:(value:{response:number})=>void;
  fixtureState.modal.mockReturnValueOnce(new Promise(resolve=>{allow=resolve;}));
  let reaped!:(value:{settled:boolean;exitCode:number|null})=>void;
  const reap=new Promise<{settled:boolean;exitCode:number|null}>(resolve=>{reaped=resolve;});
  const transport={prepare:vi.fn(async()=>true),start:vi.fn(async()=>true),write:vi.fn(()=>true),resize:vi.fn(()=>true),stop:vi.fn(()=>reap)};
  fixtureState.terminalFactory.mockReturnValue(transport);
  const installed=registerInspectorBackends({ipc,getChatWindow:()=>window as never,isReady:()=>true,
    tryAcquireTerminalExclusion:()=>gate.tryAcquire("terminal"),sideIngress:{startSide:vi.fn()}});
  const invoke=(channel:string,payload:unknown,from:unknown=caller,key:string=pageKey)=>Promise.resolve().then(()=>routes.get(channel)!(from,key,payload));
  const open={sessionId:session.id,cols:80,rows:24};
  try {
    const cua=gate.tryAcquire("cua")!;
    expect(await invoke(IPC.USER_TERMINAL_OPEN,open)).toEqual({ok:false,code:"busy"});
    expect(fixtureState.modal).not.toHaveBeenCalled();expect(fixtureState.terminalFactory).not.toHaveBeenCalled();cua.release();
    const opening=invoke(IPC.USER_TERMINAL_OPEN,open);
    await vi.waitFor(()=>expect(fixtureState.modal).toHaveBeenCalledTimes(1));
    expect(fixtureState.modal).toHaveBeenCalledWith(window,expect.objectContaining({defaultId:0,cancelId:0}));
    expect(fixtureState.terminalFactory).not.toHaveBeenCalled();
    expect(gate.tryAcquire("cua")).toBeNull();
    allow({response:1});
    const result=await opening as import("../../shared/user-terminal-types").TerminalReply<import("../../shared/user-terminal-types").TerminalState>;
    expect(result.ok).toBe(true);if(!result.ok)throw Error("expected manual terminal");
    const terminalId=result.value.terminalId;
    expect(transport.prepare).toHaveBeenCalledTimes(1);expect(transport.start).toHaveBeenCalledTimes(1);
    expect(gate.tryAcquire("cua")).toBeNull();
    const port=fixtureState.terminalFactory.mock.calls[0][0] as import("../platform/user-terminal/terminal-owner").TerminalTransportOptions;
    expect(port.root).toBe(root);
    for(const bad of [ {sender:{id:90},senderFrame:sender.mainFrame},{sender,senderFrame:{url:entry}} ]) {
      expect(await invoke(IPC.USER_TERMINAL_READ,{terminalId,afterSeq:0},bad)).toEqual({ok:false,code:"unauthorized"});
    }
    expect(await invoke(IPC.USER_TERMINAL_READ,{terminalId,afterSeq:0},caller,"wrong-document")).toEqual({ok:false,code:"unauthorized"});
    expect(transport.stop).not.toHaveBeenCalled();

    // No production command is executed. The real workspace was selected, and
    // the mock native transport remains owned by the actual manual terminal.
    fs.renameSync(chosen,join(fixtureState.root,"original-workspace"));fs.mkdirSync(chosen);
    const physical=vi.spyOn(fs,"realpathSync"),stat=vi.spyOn(fs,"statSync");
    try {
      for(let i=0;i<3;i++) {
        port.onData(Buffer.from("fixture-output"));
        expect(await invoke(IPC.USER_TERMINAL_READ,{terminalId,afterSeq:i})).toMatchObject({ok:true,value:{chunks:[{seq:i+1,dataBase64:Buffer.from("fixture-output").toString("base64")} ]}});
        expect(await invoke(IPC.USER_TERMINAL_WRITE,{terminalId,dataBase64:"YQ=="})).toMatchObject({ok:true});
        expect(await invoke(IPC.USER_TERMINAL_RESIZE,{terminalId,cols:90,rows:30})).toMatchObject({ok:true});
      }
      expect(physical).not.toHaveBeenCalled();expect(stat).not.toHaveBeenCalled();
    } finally {physical.mockRestore();stat.mockRestore();}
    expect(transport.stop).not.toHaveBeenCalled();
    expect(store.clearWorkspaceBinding(session.id)).not.toBeNull();
    expect(transport.stop).toHaveBeenCalledTimes(1);
    expect(gate.tryAcquire("cua")).toBeNull();
    expect(await invoke(IPC.USER_TERMINAL_READ,{terminalId,afterSeq:0})).toEqual({ok:false,code:"closed"});
    const clearing=sent.find(x=>x.channel===IPC.USER_TERMINAL_CHANGED&&x.event.phase==="closing")!.event;
    expect(clearing.clearToken).toBeTruthy();
    reaped({settled:true,exitCode:0});
    await vi.waitFor(()=>expect(sent.some(x=>x.channel===IPC.USER_TERMINAL_CHANGED&&x.event.phase==="closed"&&x.event.settled)).toBe(true));
    expect(gate.tryAcquire("cua")).toBeNull();
    expect(await invoke(IPC.USER_TERMINAL_CLOSE,{terminalId,displayClearedToken:clearing.clearToken})).toMatchObject({ok:true});
    const released=gate.tryAcquire("cua");expect(released).not.toBeNull();released?.release();
  } finally {
    allow({response:0});reaped({settled:true,exitCode:0});
    sender.emit("destroyed");await installed.dispose();ipc.dispose();targets.dispose();
  }
});
