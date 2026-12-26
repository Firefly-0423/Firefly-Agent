import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import type { WebContents } from "electron";
import { IPC } from "../../../shared/ipc-channels";

const edge=vi.hoisted(()=>({
  profile:"",base:"",folder:"",editor:"",window:undefined as any,contents:undefined as any,
  handles:new Map<string,(event:any,input?:any)=>any>(),
  dialog:vi.fn(),shell:vi.fn(),spawn:vi.fn(),registry:vi.fn(),pauseRealpath:undefined as undefined|((root:string)=>Promise<void>),
  pauseRegistry:undefined as undefined|(()=>Promise<void>),
  beforeRealpath:undefined as undefined|((root:string)=>void),
  afterRealpathError:undefined as undefined|((error:unknown)=>void),
}));
vi.mock("electron",()=>({
  app:{getPath:()=>edge.profile,getFileIcon:async()=>({isEmpty:()=>true})},
  ipcMain:{handle:(key:string,handler:(event:any,input?:any)=>any)=>edge.handles.set(key,handler)},
  BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===edge.contents?edge.window:null},
  dialog:{showOpenDialog:edge.dialog},shell:{openPath:edge.shell},
}));
vi.mock("node:fs/promises",async original=>{
  const std=await original<typeof import("node:fs/promises")>();
  return {...std,realpath:async(input:string)=>{
    edge.beforeRealpath?.(input);
    let actual:string;
    try{actual=await std.realpath(input);}catch(error){edge.afterRealpathError?.(error);throw error;}
    // Only suspend the real resolved path's continuation, not the filesystem read.
    await edge.pauseRealpath?.(actual);
    return actual;
  }};
});
vi.mock("node:child_process",async original=>{
  const std=await original<typeof import("node:child_process")>();
  return {...std,execFile:(command:string,args:string[],_options:unknown,callback:(error:Error|null,out:string,err:string)=>void)=>{
    // No actual registry programs or editor executables are invoked by this test.
    edge.registry(command,args);
    if(command!=="reg.exe")throw new Error("unexpected external command");
    const wait=edge.pauseRegistry;edge.pauseRegistry=undefined;
    void Promise.resolve(wait?.()).then(()=>callback(null,args[1].includes("App Paths")?
      ["HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe",
       "    (Default)    REG_SZ    "+edge.editor].join("\n"):"",""));
    return new EventEmitter();
  },spawn:(command:string,args:string[],options:unknown)=>{
    edge.spawn(command,args,options);
    if(command!==edge.editor)throw new Error("unexpected editor path");
    const handle=Object.assign(new EventEmitter(),{unref:vi.fn()});
    queueMicrotask(()=>handle.emit("exit",0));return handle;
  }};
});
beforeEach(async()=>{
  vi.resetModules();edge.handles.clear();edge.dialog.mockReset();edge.shell.mockReset().mockResolvedValue("");edge.spawn.mockReset();edge.registry.mockReset();edge.pauseRealpath=undefined;edge.pauseRegistry=undefined;edge.beforeRealpath=undefined;edge.afterRealpathError=undefined;
  edge.base=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-open-authority-"));
  edge.folder=path.join(edge.base,"selected-root");fs.mkdirSync(edge.folder);
  edge.editor=path.join(edge.base,"Code.exe");fs.writeFileSync(edge.editor,"not an executable; controlled launch boundary");
  const isolate=path.join(edge.base,"profile"),standard=path.join(edge.base,"unused-production");fs.mkdirSync(isolate);fs.mkdirSync(standard);
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+isolate],env:{},isPackaged:false,productionAppData:standard})).dataRoot;
});
afterEach(()=>{vi.restoreAllMocks();fs.rmSync(edge.base,{recursive:true,force:true});});
async function setup(isolated=true){
  const contents=Object.assign(new EventEmitter(),{id:97,mainFrame:{},isDestroyed:()=>false});
  const event={sender:contents,senderFrame:contents.mainFrame};edge.contents=contents;edge.window={webContents:contents,isDestroyed:()=>false};
  const store=await import("./chats-store");const {registerChatsIpc}=await import("./chats-ipc");const {registerOpenInAppIpc}=await import("./open-in-app");
  const {createWorkspaceBindingOwner}=await import("./workspace-binding-owner");const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const owner=isolated?createWorkspaceBindingOwner():undefined;
  registerChatsIpc(undefined,{workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  // Supply the actual same Main-owned window edge to the real consumer.
  registerOpenInAppIpc(undefined,{getChatContents:()=>contents as unknown as WebContents});
  const invoke=(channel:string,input?:any,from=event)=>edge.handles.get(channel)!(from,input);
  const create=()=>invoke(IPC.CHATS_CREATE,{mode:"work"}).id as string;
  const bind=async(id:string,root=edge.folder)=>{
    targets.setActive({sender:contents as unknown as WebContents,mode:"work",sessionId:id,rendererTargetId:"open-authority-fixture"});
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[root]});
    const chosen=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,isolated?{purpose:"bind-session",mode:"work",sessionId:id}:undefined);
    expect(chosen).toMatchObject({ok:true,path:fs.realpathSync(root)});
    const result=await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:chosen.path,selectionRef:chosen.selectionRef});
    expect(result).toMatchObject({ok:true});
    return store.getWorkspaceBinding(id)!;
  };
  return {store,owner,contents,event,invoke,create,bind,open:(id:string,appId="explorer",from=event)=>invoke(IPC.WORKSPACE_OPEN_IN,{sessionId:id,appId},from)};
}
function gate(){
  let release!:()=>void,arrive!:()=>void;const blocked=new Promise<void>(done=>{release=done;}),reached=new Promise<void>(done=>{arrive=done;});
  return {release,reached,pause:()=>{arrive();return blocked;}};
}
function pauseRoot(root:string){
  const g=gate();edge.pauseRealpath=async actual=>{if(actual===root){edge.pauseRealpath=undefined;await g.pause();}};return g;
}

describe("actual OPEN_IN host authority, controlled external launch edges",()=>{
  it("an authorized explorer launch works; foreign window/main-frame requests cannot launch the same path",async()=>{
    const h=await setup(),id=h.create();const b=await h.bind(id);
    expect(await h.open(id)).toMatchObject({ok:true});expect(edge.shell).toHaveBeenCalledExactlyOnceWith(b.workspaceRoot);
    const wrongFrame={sender:h.contents,senderFrame:{}};
    const wrongWindow=Object.assign(new EventEmitter(),{id:98,mainFrame:{},isDestroyed:()=>false});
    let foreignRootProbes=0;edge.pauseRealpath=async()=>{foreignRootProbes++;};
    const syncProbe=vi.spyOn(fs,"realpathSync");
    const staleFrame=await h.open(id,"explorer",wrongFrame);
    const staleWindow=await h.open(id,"explorer",{sender:wrongWindow,senderFrame:wrongWindow.mainFrame});
    expect(await h.invoke(IPC.WORKSPACE_OPEN_IN_LIST_APPS,{sessionId:id},wrongFrame)).toMatchObject({ok:false});
    expect(edge.registry).not.toHaveBeenCalled();
    const foreignSyncProbes=syncProbe.mock.calls.length;syncProbe.mockRestore();
    expect(h.store.getWorkspaceBinding(id)).toEqual(b);
    expect({wrongFrame:staleFrame.ok,wrongWindow:staleWindow.ok,shellCalls:edge.shell.mock.calls.length,foreignRootProbes,foreignSyncProbes}).toEqual({wrongFrame:false,wrongWindow:false,shellCalls:1,foreignRootProbes:0,foreignSyncProbes:0});
  });
  it("installed-app menu is not a launch grant; actual independent sibling scope still works",async()=>{
    const h=await setup(),first=h.create(),second=h.create();const old=await h.bind(first);const sibling=await h.bind(second);
    expect(old.bindingId).not.toBe(sibling.bindingId);expect(old.workspaceRoot).toBe(sibling.workspaceRoot);
    const menu=await h.invoke(IPC.WORKSPACE_OPEN_IN_LIST_APPS,{sessionId:first});
    expect(menu).toMatchObject({ok:true,apps:expect.arrayContaining([expect.objectContaining({id:"explorer"}),expect.objectContaining({id:"vscode"})])});
    expect(edge.shell).not.toHaveBeenCalled();expect(edge.spawn).not.toHaveBeenCalled();
    h.store.clearWorkspaceBinding(first);
    expect(await h.open(first,"vscode")).toMatchObject({ok:false});expect(edge.spawn).not.toHaveBeenCalled();
    expect(await h.open(second,"vscode")).toMatchObject({ok:true});expect(edge.spawn).toHaveBeenCalledExactlyOnceWith(edge.editor,[sibling.workspaceRoot],{detached:true,stdio:"ignore",windowsHide:false});
    expect(h.store.getWorkspaceBinding(second)).toEqual(sibling);
  });
  it("ordinary legacy actual registration retains its existing explorer path",async()=>{
    const h=await setup(false),id=h.create(),b=await h.bind(id);
    expect(await h.open(id)).toMatchObject({ok:true});expect(edge.shell).toHaveBeenCalledExactlyOnceWith(b.workspaceRoot);
  });
  it.each(["clear","same-root-new-id"] as const)("a pending realpath lookup cannot launch under a %s",async how=>{
    const h=await setup(),id=h.create();const clock=vi.spyOn(Date,"now").mockReturnValue(1900000000000);
    try{
      const old=await h.bind(id),oldScope=h.owner!.scope(id)!;expect(await h.open(id)).toMatchObject({ok:true});edge.shell.mockClear();
      const g=pauseRoot(old.workspaceRoot);
      try{
        const inFlight=h.open(id);await g.reached;
        if(how==="clear")h.store.clearWorkspaceBinding(id);
        else {const fresh=await h.bind(id);expect(fresh.boundAt).toBe(old.boundAt);expect(fresh.bindingId).not.toBe(old.bindingId);}
        expect(oldScope.current()).toBe(false);g.release();const result=await inFlight;const staleCalls=edge.shell.mock.calls.length;
        if(how==="clear"){expect(await h.open(id)).toMatchObject({ok:false});await h.bind(id);}
        expect(await h.open(id)).toMatchObject({ok:true});
        expect({oldLaunch:result.ok,staleCalls}).toEqual({oldLaunch:false,staleCalls:0});
      }finally{g.release();}
    }finally{clock.mockRestore();}
  });
  it("same-address physical substitution during real lookup retires only the captured old grant and never revives it",async()=>{
    const h=await setup(),id=h.create(),old=await h.bind(id);const scope=h.owner!.scope(id)!;
    const g=pauseRoot(old.workspaceRoot);const original=fs.statSync(edge.folder,{bigint:true}),moved=path.join(edge.base,"original-root"),replacement=path.join(edge.base,"new-object");
    try{
      const pending=h.open(id);await g.reached;fs.renameSync(edge.folder,moved);fs.mkdirSync(edge.folder);
      const exchanged=fs.statSync(edge.folder,{bigint:true});expect([exchanged.dev,exchanged.ino]).not.toEqual([original.dev,original.ino]);
      const sibling=h.create(),newBinding=await h.bind(sibling);expect(newBinding.bindingId).not.toBe(old.bindingId);
      const changes:string[]=[];const stop=h.store.onWorkspaceBindingChanged(changed=>changes.push(changed));
      g.release();const oldResult=await pending,oldCalls=edge.shell.mock.calls.length,retired=!scope.current();stop();
      expect(await h.open(sibling)).toMatchObject({ok:true});fs.renameSync(edge.folder,replacement);fs.renameSync(moved,edge.folder);
      const restored=await h.open(id);await h.bind(id);expect(await h.open(id)).toMatchObject({ok:true});
      expect({oldLaunch:oldResult.ok,oldCalls,retired,restored:restored.ok,changes}).toEqual({oldLaunch:false,oldCalls:0,retired:true,restored:false,changes:[id]});
    }finally{g.release();}
  });
  it.each(["details","legacy-args"] as const)("main-frame navigation during a real lookup (%s event) invalidates the old launch without revoking an independent valid root",async shape=>{
    const h=await setup(),id=h.create(),binding=await h.bind(id),g=pauseRoot(binding.workspaceRoot);
    try{
      const pending=h.open(id);await g.reached;
      if(shape==="details")h.contents.emit("did-start-navigation",{url:"app://chat/reloaded",isMainFrame:true,isSameDocument:false});
      else h.contents.emit("did-start-navigation",{},"app://chat/reloaded",false,true,1,1);
      g.release();const result=await pending,oldCalls=edge.shell.mock.calls.length;
      expect(h.store.getWorkspaceBinding(id)).toEqual(binding);
      expect(await h.open(id)).toMatchObject({ok:true});
      expect({oldLaunch:result.ok,oldCalls}).toEqual({oldLaunch:false,oldCalls:0});
    }finally{g.release();}
  });
  it("an observed different canonical target permanently retires the captured cell even after its original mapping is restored",async()=>{
    const h=await setup(),id=h.create(),binding=await h.bind(id),scope=h.owner!.scope(id)!;
    const original=fs.statSync(edge.folder,{bigint:true}),moved=path.join(edge.base,"original-mapping"),different=path.join(edge.base,"different-target");
    fs.mkdirSync(different);
    edge.beforeRealpath=input=>{
      if(input!==binding.workspaceRoot)return;
      edge.beforeRealpath=undefined;fs.renameSync(edge.folder,moved);fs.symlinkSync(different,edge.folder,"junction");
    };
    let observed:string|undefined;
    edge.pauseRealpath=async actual=>{
      edge.pauseRealpath=undefined;observed=actual;
      fs.unlinkSync(edge.folder);fs.renameSync(moved,edge.folder);
    };
    try{
      const result=await h.open(id);
      expect(observed).toBe(fs.realpathSync(different));
      expect(fs.statSync(edge.folder,{bigint:true}).ino).toBe(original.ino);
      expect(result.ok).toBe(false);expect(edge.shell).not.toHaveBeenCalled();expect(scope.current()).toBe(false);
      expect(await h.open(id)).toMatchObject({ok:false});await h.bind(id);expect(await h.open(id)).toMatchObject({ok:true});
    }finally{
      edge.beforeRealpath=undefined;edge.pauseRealpath=undefined;
      // Restore only these verified temporary fixture names if a controlled assertion failed.
      if(fs.existsSync(moved)){if(fs.lstatSync(edge.folder).isSymbolicLink())fs.unlinkSync(edge.folder);fs.renameSync(moved,edge.folder);}
    }
  });
  it.each(["missing-root","parent-not-directory"] as const)("real rejected async realpath (%s) permanently retires only the observed cell even after restoration before catch",async how=>{
    const h=await setup(),id=h.create(),sibling=h.create();
    const parent=path.join(edge.base,"root-parent"),root=path.join(parent,"project");
    fs.mkdirSync(root,{recursive:true});
    const prior=await h.bind(id,root),other=await h.bind(sibling,root),oldScope=h.owner!.scope(id)!;
    expect(prior.bindingId).not.toBe(other.bindingId);
    const rootIdentity=fs.statSync(root,{bigint:true});
    const displaced=path.join(edge.base,"displaced"),target=how==="missing-root"?root:parent;
    const notices:string[]=[];const off=h.store.onWorkspaceBindingChanged(changed=>notices.push(changed));
    let errorCode:string|undefined,restored=false;
    edge.beforeRealpath=input=>{
      if(input!==prior.workspaceRoot)return;
      edge.beforeRealpath=undefined;fs.renameSync(target,displaced);
      if(how==="parent-not-directory")fs.writeFileSync(parent,"synthetic non-directory parent");
    };
    edge.afterRealpathError=error=>{
      edge.afterRealpathError=undefined;errorCode=(error as NodeJS.ErrnoException).code;
      if(how==="parent-not-directory")fs.unlinkSync(parent);
      fs.renameSync(displaced,target);restored=true;
    };
    try{
      const first=await h.open(id);
      console.info("[fixture actual realpath rejection]",how,errorCode,"restored before handler:",restored);
      expect(["ENOENT","ENOTDIR"]).toContain(errorCode);expect(restored).toBe(true);
      expect(fs.statSync(root,{bigint:true}).ino).toBe(rootIdentity.ino);
      expect(first.ok).toBe(false);expect(edge.shell).not.toHaveBeenCalled();
      const retired=!oldScope.current(),observed=[...notices];
      const replay=await h.open(id);
      expect(h.store.getWorkspaceBinding(sibling)).toEqual(other);
      expect(await h.open(sibling)).toMatchObject({ok:true});
      await h.bind(id,root);expect(await h.open(id)).toMatchObject({ok:true});
      expect({retired,observed,replay:replay.ok}).toEqual({retired:true,observed:[id],replay:false});
    }finally{
      off();edge.beforeRealpath=undefined;edge.afterRealpathError=undefined;
      if(fs.existsSync(displaced)){if(fs.existsSync(target)&&fs.statSync(target).isFile())fs.unlinkSync(target);fs.renameSync(displaced,target);}
    }
  });
  it("a controlled unknown lookup error refuses the action without pretending to prove a physical replacement",async()=>{
    const h=await setup(),id=h.create(),binding=await h.bind(id);const old=h.owner!.scope(id)!;
    edge.beforeRealpath=()=>{edge.beforeRealpath=undefined;throw Object.assign(Error("controlled lookup failure"),{code:"EIO"});};
    expect(await h.open(id)).toMatchObject({ok:false});expect(edge.shell).not.toHaveBeenCalled();
    expect(old.current()).toBe(true);expect(h.store.getWorkspaceBinding(id)).toEqual(binding);
    expect(await h.open(id)).toMatchObject({ok:true});
  });
  it("legacy actual missing root lookup retains its original path behavior after restoration",async()=>{
    const h=await setup(false),id=h.create(),binding=await h.bind(id);const moved=path.join(edge.base,"legacy-moved");
    edge.beforeRealpath=input=>{if(input===binding.workspaceRoot){edge.beforeRealpath=undefined;fs.renameSync(edge.folder,moved);}};
    edge.afterRealpathError=()=>{edge.afterRealpathError=undefined;fs.renameSync(moved,edge.folder);};
    expect(await h.open(id)).toMatchObject({ok:false,code:"WORKSPACE_MISSING"});expect(edge.shell).not.toHaveBeenCalled();
    expect(h.store.getWorkspaceBinding(id)).toEqual(binding);expect(await h.open(id)).toMatchObject({ok:true});
  });
  it.each(["render-process-gone","destroyed"] as const)("sticky %s invalidates the pending request and removes its listeners",async signal=>{
    const h=await setup(),id=h.create(),binding=await h.bind(id),g=pauseRoot(binding.workspaceRoot);
    const listeners=()=>["did-start-navigation","render-process-gone","destroyed"].map(name=>h.contents.listenerCount(name));
    const baseline=listeners();
    try{
      const pending=h.open(id);await g.reached;
      expect(listeners().every((count,i)=>count===baseline[i]+1)).toBe(true);
      h.contents.emit(signal,{});g.release();
      expect(await pending).toMatchObject({ok:false});expect(edge.shell).not.toHaveBeenCalled();
      expect(listeners().every((count,i)=>count<=baseline[i])).toBe(true);
      // Simulated lifetime notification only; no real window/process destroyed.
      expect(h.store.getWorkspaceBinding(id)).toEqual(binding);
    }finally{g.release();}
  });
  it("an actual app-detector await cannot start an editor after its originating grant is revoked",async()=>{
    const h=await setup(),id=h.create(),b=await h.bind(id);
    const g=gate();edge.pauseRegistry=g.pause;
    try{
      const pending=h.open(id,"vscode");await g.reached;
      expect(edge.registry).toHaveBeenCalled();expect(edge.spawn).not.toHaveBeenCalled();
      h.store.clearWorkspaceBinding(id);g.release();const result=await pending,staleCalls=edge.spawn.mock.calls.length;
      expect(await h.open(id,"vscode")).toMatchObject({ok:false});
      await h.bind(id);expect(await h.open(id,"vscode")).toMatchObject({ok:true});
      expect(edge.spawn.mock.calls.at(-1)).toEqual([edge.editor,[b.workspaceRoot],{detached:true,stdio:"ignore",windowsHide:false}]);
      expect({oldLaunch:result.ok,staleCalls}).toEqual({oldLaunch:false,staleCalls:0});
    }finally{g.release();}
  });
});
