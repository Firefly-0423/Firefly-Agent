import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";

const edge = vi.hoisted(() => ({
  base: "", profile: "", folder: "", owner: undefined as unknown, ownerWindow: undefined as unknown,
  handles: new Map<string,(event:unknown,payload?:unknown)=>any>(),
  dialog: vi.fn(), confirmSave: vi.fn(), shellOpen: vi.fn(), storeReads: [] as string[], faultIndex: "", faultCount: 0,
}));
// Only instrument the named "fs" imports the production store actually uses. Every normal call delegates to Node.
vi.mock("fs", async()=>{
  const std=await vi.importActual<typeof import("node:fs")>("node:fs");
  return {...std, readFileSync:(...args:Parameters<typeof std.readFileSync>)=>{
    if(typeof args[0]==="string")edge.storeReads.push(path.resolve(args[0]));
    return std.readFileSync(...args);
  },renameSync:(from:fs.PathLike,to:fs.PathLike)=>{
    if(edge.faultIndex&&typeof to==="string"&&path.resolve(to)===edge.faultIndex){edge.faultCount++;throw new Error("fixture projection write failed");}
    return std.renameSync(from,to);
  }};
});
vi.mock("electron", () => ({
  app: {getPath:()=>edge.profile},
  ipcMain: {handle:(key:string, fn:(event:unknown,payload?:unknown)=>any)=>edge.handles.set(key,fn)},
  BrowserWindow: {getAllWindows:()=>[],fromWebContents:(w:unknown)=>w===edge.owner?edge.ownerWindow:null},
  dialog: {showOpenDialog:edge.dialog,showMessageBox:edge.confirmSave}, shell:{openPath:edge.shellOpen},
}));
beforeEach(async () => {
  vi.resetModules(); edge.storeReads.length=0;edge.faultIndex="";edge.faultCount=0;edge.handles.clear(); edge.dialog.mockReset(); edge.confirmSave.mockReset(); edge.shellOpen.mockReset();
  edge.base=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-binding-"));
  edge.folder=path.join(edge.base,"chosen-project"); fs.mkdirSync(edge.folder);
  const isolate=path.join(edge.base,"profile"), standard=path.join(edge.base,"production-fixture");
  fs.mkdirSync(isolate); fs.mkdirSync(standard);
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+isolate],env:{},isPackaged:false,productionAppData:standard})).dataRoot;
});
afterEach(()=>{vi.restoreAllMocks();fs.rmSync(edge.base,{recursive:true,force:true});});

async function setup(memory?: Pick<import("../../agent/memory-runtime/main-desktop-memory").MainDesktopMemory,"appendUser"|"mutate"|"ownsSession">) {
  // Electron window, IPC transport and dialog are controlled boundaries, not an OS picker attestation.
  const win=Object.assign(new EventEmitter(),{id:71,isDestroyed:()=>false,mainFrame:{}});
  const event={sender:win,senderFrame:win.mainFrame}; edge.owner=win; edge.ownerWindow={webContents:win,isDestroyed:()=>false};
  const store=await import("./chats-store");
  const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const {registerChatsIpc}=await import("./chats-ipc");
  const {createWorkspaceBindingOwner}=await import("./workspace-binding-owner");
  // Opt-in store composition; the shipped desktop retains its existing durable contract.
  const options={workspaceBindingOwner:createWorkspaceBindingOwner(),isPrimaryModelBusy:()=>false,getChatContents:()=>win as unknown as WebContents,...(memory?{memory}:{})};
  registerChatsIpc(undefined,options);
  const invoke=(channel:string, input?:unknown)=>edge.handles.get(channel)!(event,input);
  const create=(mode:"work"|"code"="work")=>invoke(IPC.CHATS_CREATE,{mode}).id as string;
  const active=(sessionId:string,mode:"work"|"code"="work")=>targets.setActive({sender:win as unknown as WebContents,mode,sessionId,rendererTargetId:"fixture-page-71"});
  const pick=async(id:string,mode:"work"|"code"="work")=>{
    active(id,mode);
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const picked=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode});
    expect(edge.dialog).toHaveBeenCalledWith(edge.ownerWindow,expect.objectContaining({properties:["openDirectory"]}));
    expect(picked).toMatchObject({ok:true,path:fs.realpathSync(edge.folder)});
    return picked as {ok:boolean;path:string;selectionRef?:string};
  };
  const set=(id:string,picked:Awaited<ReturnType<typeof pick>>)=>invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:picked.path,selectionRef:picked.selectionRef});
  const bind=async(id:string,mode:"work"|"code"="work")=>{const picked=await pick(id,mode);expect(await set(id,picked)).toMatchObject({ok:true});return picked;};
  return {store,invoke,create,active,pick,set,bind,event,owner:options.workspaceBindingOwner};
}
describe("host workspace binding owner: real session IPC and store",()=>{
  it("normal Work and Code selections bind the chosen directory; a cancelled dialog leaves the current root and revision alone",async()=>{
    const h=await setup();const w=h.create(),c=h.create("code");
    await h.bind(w); await h.bind(c,"code"); const before=h.store.getWorkspaceBinding(c);
    expect(before?.workspaceRoot).toBe(fs.realpathSync(edge.folder));
    edge.dialog.mockResolvedValueOnce({canceled:true,filePaths:[]});
    expect(await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:c,mode:"code"})).toMatchObject({ok:false,canceled:true});
    expect(h.store.getWorkspaceBinding(c)).toEqual(before);
    expect(h.store.getWorkspaceBinding(w)?.bindingId).not.toEqual(before?.bindingId);
  });
  it("welcome-page selection can precede creation of the actual Work session and is then committed through the host",async()=>{
    const h=await setup();edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const pending=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"new-task",mode:"work"});
    expect(pending).toMatchObject({ok:true,path:fs.realpathSync(edge.folder)});
    const session=await h.invoke(IPC.CHATS_CREATE,{mode:"work",workspaceSelectionRef:pending.selectionRef});
    h.active(session.id);expect(await h.set(session.id,pending)).toMatchObject({ok:true});
    expect(h.store.getWorkspaceBinding(session.id)?.workspaceRoot).toBe(pending.path);
  });
  it("ordinary selection errors before a new folder is admitted leave the previous host binding intact",async()=>{
    const h=await setup();const id=h.create();await h.bind(id);const before=h.store.getWorkspaceBinding(id);
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[path.join(edge.base,"removed-before-dialog-returned")]});
    expect(await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"work"})).toMatchObject({ok:false});
    expect(h.store.getWorkspaceBinding(id)).toEqual(before);
  });
  it("the registered host returns a distinct nonpath choice reference for each ordinary explicit choice",async()=>{
    const h=await setup();const id=h.create();const a=await h.pick(id),b=await h.pick(id);
    for(const item of [a,b]){expect(item.selectionRef).toEqual(expect.any(String));expect(item.selectionRef).not.toBe("");expect(item.selectionRef).not.toBe(item.path);}
    expect(b.selectionRef).not.toBe(a.selectionRef);
  });
  it("same-directory explicit rebind retires the previous host generation; another session bound to that directory remains available",async()=>{
    const h=await setup();const first=h.create(),second=h.create();await h.bind(first);await h.bind(second);
    const epoch=(await import("../../agent/runtime/run-local-retrieval")).workspaceBindingEpochReader(h.store)!;
    const previous=epoch(first),sibling=epoch(second);await h.bind(first);
    expect(epoch(first)).not.toBe(previous);expect(epoch(second)).toBe(sibling);
    expect(h.store.clearWorkspaceBinding(first)).toBeTruthy();expect(h.store.getWorkspaceBinding(first)).toBeUndefined();
    h.active(second);edge.shellOpen.mockResolvedValue("");expect(await h.invoke(IPC.CHATS_OPEN_WORKSPACE,edge.folder)).toMatchObject({ok:true});
    expect(edge.shellOpen).toHaveBeenCalledWith(fs.realpathSync(edge.folder));
  });
  it("looking up an already granted root reads no long chat body (the read observer sees ordinary history reads)",async()=>{
    const h=await setup();const id=h.create();await h.bind(id);
    h.store.appendMessage(id,{id:"long-note",role:"user",content:"x".repeat(98304),at:11});
    const filename=path.resolve(h.store.getRootDir(),"sessions",id+".json");expect(fs.statSync(filename).size).toBeGreaterThan(98304);
    edge.storeReads.length=0;
    const bodyReads=()=>edge.storeReads.filter(f=>f===filename).length;
    expect(h.store.getSession(id)?.messages.at(-1)?.id).toBe("long-note");expect(bodyReads()).toBeGreaterThan(0);
    edge.storeReads.length=0;expect(h.store.getWorkspaceBinding(id)?.workspaceRoot).toBe(fs.realpathSync(edge.folder));expect(bodyReads()).toBe(0);
  });
  it("removing the legacy binding display from an otherwise valid history does not revoke an explicitly selected folder",async()=>{
    const h=await setup();const id=h.create();await h.bind(id);const before=h.store.getWorkspaceBinding(id)!;
    const f=path.join(h.store.getRootDir(),"sessions",id+".json");const chat=JSON.parse(fs.readFileSync(f,"utf8"));
    delete chat.workspaceBinding;fs.writeFileSync(f,JSON.stringify(chat));
    expect(h.store.getWorkspaceBinding(id)).toEqual(before);
  });
  it("an explicit permission change that hits a catalog write error cannot leave the pre-change live epoch valid",async()=>{
    const h=await setup();const id=h.create();await h.bind(id);
    const epoch=(await import("../../agent/runtime/run-local-retrieval")).workspaceBindingEpochReader(h.store)!;const before=epoch(id);
    edge.faultIndex=path.resolve(h.store.getRootDir(),"index.json");
    try{h.store.clearWorkspaceBinding(id);}catch(e){expect(String(e)).toContain("fixture projection write failed");}
    expect(edge.faultCount).toBe(1);expect(epoch(id)).not.toBe(before);
  });
  it("deleting the actual session retires the real binding listener generation independently of a later fresh session",async()=>{
    const h=await setup();const id=h.create();await h.bind(id);
    const epoch=(await import("../../agent/runtime/run-local-retrieval")).workspaceBindingEpochReader(h.store)!;const before=epoch(id);
    expect(h.store.deleteSession(id)).toBe(true);expect(h.store.getWorkspaceBinding(id)).toBeUndefined();
    const next=h.create();expect(next).not.toBe(id);await h.bind(next);expect(h.store.getWorkspaceBinding(next)?.workspaceRoot).toBe(fs.realpathSync(edge.folder));
    expect(epoch(id)).not.toBe(before);
  });
});

type ScopeFixture = Awaited<ReturnType<typeof setup>>;
async function reader(h:ScopeFixture,sessionId:string) {
  const {workspaceBindingEpochReader,createRunLocalRetrieval}=await import("../../agent/runtime/run-local-retrieval");
  const epoch=workspaceBindingEpochReader(h.store)!,capture=epoch(sessionId);
  const {toolRegistry}=await import("../../tooling/registry/tool-registry");
  const {registerSearchTextTool}=await import("../../agent/tools/search-code-tools");
  if(!toolRegistry.getById("search_text"))registerSearchTextTool({native:"off"});
  return createRunLocalRetrieval({mode:"work",session:sessionId,workspaceAuthority:h.store.captureWorkspaceBindingForRun(sessionId,"work")??undefined,
    currentMode:()=>h.store.getSessionKind(sessionId)?.mode,
    workspaceCurrent:()=>epoch(sessionId)===capture,available:id=>Boolean(toolRegistry.getById(id))});
}

describe("selection and session-owner boundaries before wiring",()=>{
  it("resubmitting the existing permitted root without a new choice does not rotate or revoke an existing grant",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);const previous=h.store.getWorkspaceBinding(id)!;
    const owner=await reader(h,id);expect(owner.workspaceRoot("search_text")).toBe(previous.workspaceRoot);
    const result=await h.invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:previous.workspaceRoot});
    expect(result.ok).toBe(false);expect(h.store.getWorkspaceBinding(id)).toEqual(previous);
    expect(owner.workspaceRoot("search_text")).toBe(previous.workspaceRoot);
  });
  it("a second user confirmation to the same root works, whereas a consumed choice cannot perform another transition",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);const old=await reader(h,id);const choice=await h.pick(id);
    expect(choice.selectionRef).toEqual(expect.any(String));expect(await h.set(id,choice)).toMatchObject({ok:true});
    const current=h.store.getWorkspaceBinding(id)!;expect(old.workspaceRoot("search_text")).toBeUndefined();
    expect(await h.set(id,choice)).toMatchObject({ok:false});expect(h.store.getWorkspaceBinding(id)).toEqual(current);
    await h.bind(id);expect(h.store.getWorkspaceBinding(id)?.bindingId).not.toBe(current.bindingId);
  });
  it.each(["other-window","other-frame","another-session","different-mode","navigated"] as const)(
    "an outstanding ordinary choice stays confined to its actual desktop origin: %s",async(kind)=>{
      const h=await setup(),id=h.create(),other=h.create();
      await h.bind(other);await h.bind(id);
      const first=h.store.getWorkspaceBinding(id)!,second=h.store.getWorkspaceBinding(other)!;
      const choice=await h.pick(id);
      // Only real, newly issued capabilities enter this check; don't exercise a legacy endpoint without one.
      expect(choice.selectionRef).toEqual(expect.any(String));
      let destination=id,argEvent=h.event;
      if(kind==="other-window"){const w=Object.assign(new EventEmitter(),{id:72,isDestroyed:()=>false,mainFrame:{}});argEvent={sender:w,senderFrame:w.mainFrame};}
      if(kind==="other-frame")argEvent={sender:h.event.sender,senderFrame:{}};
      if(kind==="another-session"){destination=other;h.active(other);}
      if(kind==="different-mode")h.active(id,"code");
      if(kind==="navigated")h.event.sender.emit("did-start-navigation",{}, "about:blank",false,true);
      const r=await edge.handles.get(IPC.CHATS_SET_WORKSPACE)!(argEvent,{sessionId:destination,workspaceRoot:choice.path,selectionRef:choice.selectionRef});
      expect(r).toMatchObject({ok:false});expect(h.store.getWorkspaceBinding(id)).toEqual(first);expect(h.store.getWorkspaceBinding(other)).toEqual(second);
    });
  it("a confirmed directory cannot be replaced with a different display path; the previous binding is untouched",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);const before=h.store.getWorkspaceBinding(id)!;
    const choice=await h.pick(id);expect(choice.selectionRef).toEqual(expect.any(String));
    const other=path.join(edge.base,"another-display");fs.mkdirSync(other);
    const r=await h.invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:other,displayName:"other",selectionRef:choice.selectionRef});
    expect(r.ok).toBe(false);expect(h.store.getWorkspaceBinding(id)).toEqual(before);
    await h.bind(id);expect(h.store.getWorkspaceBinding(id)?.workspaceRoot).toBe(before.workspaceRoot);
  });
  it("an actual allowed dialog returning after switching the foreground session cannot issue a late choice",async()=>{
    const h=await setup(),id=h.create(),next=h.create();await h.bind(id);
    const original=h.store.getWorkspaceBinding(id),other=h.store.getWorkspaceBinding(next);h.active(id);
    let finish!:(x:{canceled:boolean;filePaths:string[]})=>void;
    const reply=new Promise<{canceled:boolean;filePaths:string[]}>(resolve=>{finish=resolve;});edge.dialog.mockReturnValueOnce(reply);
    const pending=h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"work"});
    expect(edge.dialog).toHaveBeenLastCalledWith(edge.ownerWindow,expect.objectContaining({properties:["openDirectory"]}));
    h.active(next);finish({canceled:false,filePaths:[edge.folder]});const done=await pending;
    expect(done.ok).toBe(false);expect(done.selectionRef).toBeUndefined();
    expect(h.store.getWorkspaceBinding(id)).toEqual(original);expect(h.store.getWorkspaceBinding(next)).toEqual(other);
  });
  it("welcome intent is reserved for the fresh same-owner session created with that selection (not another contemporaneous session)",async()=>{
    const h=await setup();edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const pick=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"new-task",mode:"work"});
    expect(pick.selectionRef).toEqual(expect.any(String));
    const intended=await h.invoke(IPC.CHATS_CREATE,{mode:"work",workspaceSelectionRef:pick.selectionRef});
    const unrelated=h.create();h.active(unrelated);
    expect(await h.set(unrelated,pick)).toMatchObject({ok:false});expect(h.store.getWorkspaceBinding(unrelated)).toBeUndefined();
    // A rejected transfer never creates a grant. A fresh ordinary choice by the intended session remains usable.
    await h.bind(intended.id);expect(h.store.getWorkspaceBinding(intended.id)?.workspaceRoot).toBe(fs.realpathSync(edge.folder));
  });
  it("a chosen new project can pass through its intended welcome screen before the new session exists",async()=>{
    const h=await setup(),old=h.create();await h.bind(old);
    const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const chosen=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"new-task",mode:"work"});
    expect(chosen.selectionRef).toEqual(expect.any(String));targets.clearActive(h.event.sender as unknown as WebContents);
    const next=await h.invoke(IPC.CHATS_CREATE,{mode:"work",workspaceSelectionRef:chosen.selectionRef});
    h.active(next.id);expect(await h.set(next.id,chosen)).toMatchObject({ok:true});
    expect(h.store.getWorkspaceBinding(next.id)?.workspaceRoot).toBe(chosen.path);
  });
  it("a deliberately created same-owner sibling inherits only the live source binding, not a display path",async()=>{
    const h=await setup();const source=h.create();await h.bind(source);const b=h.store.getWorkspaceBinding(source)!;
    const fresh=await h.invoke(IPC.CHATS_CREATE,{mode:"work",inheritWorkspaceFrom:{sessionId:source,bindingId:b.bindingId}});
    expect(h.store.getWorkspaceBinding(fresh.id)?.workspaceRoot).toBe(b.workspaceRoot);
    expect(h.store.getWorkspaceBinding(fresh.id)?.bindingId).not.toBe(b.bindingId);
  });
  it("closed source authority cannot seed the next task; a new explicit selection still works",async()=>{
    const h=await setup();const source=h.create();await h.bind(source);const b=h.store.getWorkspaceBinding(source)!;
    h.store.clearWorkspaceBinding(source);const next=await h.invoke(IPC.CHATS_CREATE,{mode:"work",inheritWorkspaceFrom:{sessionId:source,bindingId:b.bindingId}});
    // Creating an unbound task is permitted, but never infer current ownership from the stale hint.
    if(next.id){expect(h.store.getWorkspaceBinding(next.id)).toBeUndefined();await h.bind(next.id);expect(h.store.getWorkspaceBinding(next.id)?.workspaceRoot).toBe(b.workspaceRoot);}
    else expect(next.ok).toBe(false);
  });
  it("restoring an ordinary legacy conversation backup after a successful clear cannot bring back its retired authority",async()=>{
    const h=await setup();const id=h.create();await h.bind(id);
    const file=path.join(h.store.getRootDir(),"sessions",id+".json");const originalBody=fs.readFileSync(file);
    const old=await reader(h,id);expect(old.workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));
    h.store.clearWorkspaceBinding(id);expect(old.workspaceRoot("search_text")).toBeUndefined();fs.writeFileSync(file,originalBody);
    expect(h.store.getWorkspaceBinding(id)).toBeUndefined();expect(old.workspaceRoot("search_text")).toBeUndefined();
    await h.bind(id);const next=await reader(h,id);expect(next.workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));
    expect(old.workspaceRoot("search_text")).toBeUndefined();
  });
  it.each(["clear-projection-error","delete"] as const)("search consumer loses the old root at %s, new legitimate selection works",async(operation)=>{
    const h=await setup();const id=h.create();await h.bind(id);const old=await reader(h,id);
    expect(old.workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));
    if(operation==="clear-projection-error"){
      edge.faultIndex=path.resolve(h.store.getRootDir(),"index.json");
      try{h.store.clearWorkspaceBinding(id);}catch(e){expect(String(e)).toContain("fixture projection write failed");}
      expect(edge.faultCount).toBe(1);edge.faultIndex="";
    }else expect(h.store.deleteSession(id)).toBe(true);
    expect(old.workspaceRoot("search_text")).toBeUndefined();
    const fresh=operation==="delete"?h.create():id;await h.bind(fresh);
    expect((await reader(h,fresh)).workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));expect(old.workspaceRoot("search_text")).toBeUndefined();
  });
});

describe("binding-owner lifecycle in the isolated host composition",()=>{
  it("only a session created under the actual UI owner is enrolled; creating background history is not a workspace capability",async()=>{
    const h=await setup();const background=h.store.createSession({mode:"work"}),interactive=h.create();
    expect(h.owner.scope(interactive)?.mode).toBe("work");
    expect(h.owner.scope(background.id)).toBeUndefined();
  });
  it("same logical id under a new incarnation never validates an earlier owner's captured binding",async()=>{
    const h=await setup();const id=h.create();await h.bind(id);const previous=h.owner.scope(id)!;
    expect(previous.binding?.workspaceRoot).toBe(fs.realpathSync(edge.folder));expect(previous.current()).toBe(true);
    h.owner.created(id,"work",false);expect(previous.current()).toBe(false);expect(h.owner.peek(id)).toBeUndefined();
    await h.bind(id);expect(previous.current()).toBe(false);expect(h.owner.peek(id)?.bindingId).not.toBe(previous.binding?.bindingId);
  });
  it("re-registering a scoped store without its actual owner cannot silently switch its IPC to legacy mode",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);const grant=h.owner.scope(id)!;
    const {registerChatsIpc}=await import("./chats-ipc");expect(()=>registerChatsIpc()).toThrow("WORKSPACE_OWNER_ALREADY_SELECTED");
    expect(grant.current()).toBe(true);
  });
  it("a constructed process owner cannot be silently installed into another fresh store instance",async()=>{
    const h=await setup();const id=h.create();await h.bind(id);const original=h.owner.scope(id)!;
    vi.resetModules();
    const next=await import("./chats-store");
    expect(()=>next.initialize(h.owner)).toThrow("WORKSPACE_OWNER_ALREADY_SELECTED");
    expect(original.current()).toBe(true); // a rejected installation cannot revoke a valid sibling owner
    h.owner.dispose();expect(original.current()).toBe(false);
  });
});

 describe("B2 actual consumer handoffs (isolated owner)",()=>{
  it("returns the committed host binding ID for the renderer's next-task intent",async()=>{
    const h=await setup(),id=h.create();const chosen=await h.pick(id);const result=await h.set(id,chosen);
    expect(result.ok).toBe(true);const actual=h.store.getWorkspaceBinding(id)!;
    expect(actual.bindingId).toEqual(expect.any(String));expect(result.binding).toEqual(actual);
  });
  it("does not inherit a grant when the directory at the originally selected path was physically replaced",async()=>{
    const h=await setup(),source=h.create();await h.bind(source);const binding=h.store.getWorkspaceBinding(source)!;
    const before=fs.statSync(edge.folder,{bigint:true});fs.renameSync(edge.folder,path.join(edge.base,"moved-project"));fs.mkdirSync(edge.folder);
    const now=fs.statSync(edge.folder,{bigint:true});expect(now.ino!==before.ino||now.dev!==before.dev).toBe(true);
    const created=await h.invoke(IPC.CHATS_CREATE,{mode:"work",inheritWorkspaceFrom:{sessionId:source,bindingId:binding.bindingId}});
    if(created.id) expect(h.store.getWorkspaceBinding(created.id)).toBeUndefined();else expect(created.ok).toBe(false);
  });
  it("opens a genuinely live sibling grant only for the admitted desktop window, not a foreign frame",async()=>{
    const h=await setup(),a=h.create(),b=h.create();await h.bind(a);await h.bind(b);h.store.clearWorkspaceBinding(a);h.active(b);
    edge.shellOpen.mockResolvedValue("");expect(await h.invoke(IPC.CHATS_OPEN_WORKSPACE,edge.folder)).toMatchObject({ok:true});expect(edge.shellOpen).toHaveBeenCalledTimes(1);
    const other=Object.assign(new EventEmitter(),{id:999,isDestroyed:()=>false,mainFrame:{}});
    const result=await edge.handles.get(IPC.CHATS_OPEN_WORKSPACE)!({sender:other,senderFrame:other.mainFrame},edge.folder);
    expect(result.ok).toBe(false);expect(edge.shellOpen).toHaveBeenCalledTimes(1);
  });
  it("Git uses current owner projection rather than a restored old chat binding",async()=>{
    const h=await setup(),id=h.create("code");await h.bind(id,"code");const file=path.join(h.store.getRootDir(),"sessions",id+".json");const old=fs.readFileSync(file);
    const {execFileSync}=await import("node:child_process");const template=path.join(edge.base,"empty-templates");fs.mkdirSync(template);
    execFileSync("git",["init","--initial-branch=main",`--template=${template}`],{cwd:edge.folder,windowsHide:true,env:{...process.env,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"NUL"}});
    const {createGitService}=await import("../../platform/git/git-service");
    const svc=createGitService({getSession:h.store.getSessionForWorkspaceAccess,resolveExecutable:async()=>({command:"git",source:"system",version:"isolated-fixture"})});
    try{expect((await svc.getStatusForSession(id)).state).toBe("ready");h.store.clearWorkspaceBinding(id);fs.writeFileSync(file,old);
      expect((await svc.getStatusForSession(id)).state).toBe("no_workspace");await h.bind(id,"code");expect((await svc.getStatusForSession(id)).state).toBe("ready");}
    finally{await svc.dispose();}
  });
});

describe("B2 admitted window and physical root controls",()=>{
  it("a foreign subframe of the real chat window cannot open an approved directory",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);h.active(id);edge.shellOpen.mockResolvedValue("");
    expect(await h.invoke(IPC.CHATS_OPEN_WORKSPACE,edge.folder)).toMatchObject({ok:true});
    const result=await edge.handles.get(IPC.CHATS_OPEN_WORKSPACE)!({sender:h.event.sender,senderFrame:{}},edge.folder);
    expect(result.ok).toBe(false);expect(edge.shellOpen).toHaveBeenCalledTimes(1);
  });
  it("open rejects a replaced selected directory until a new genuine selection has admitted its identity",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);h.active(id);edge.shellOpen.mockResolvedValue("");
    expect(await h.invoke(IPC.CHATS_OPEN_WORKSPACE,edge.folder)).toMatchObject({ok:true});
    const oldScope=h.owner.scope(id)!;const old=fs.statSync(edge.folder,{bigint:true});fs.renameSync(edge.folder,path.join(edge.base,"moved-open-project"));fs.mkdirSync(edge.folder);
    const now=fs.statSync(edge.folder,{bigint:true});expect(now.ino!==old.ino||now.dev!==old.dev).toBe(true);
    expect(await h.invoke(IPC.CHATS_OPEN_WORKSPACE,edge.folder)).toMatchObject({ok:false});expect(edge.shellOpen).toHaveBeenCalledTimes(1);
    expect(oldScope.current()).toBe(false);expect(h.store.getWorkspaceBinding(id)).toBeUndefined();
    fs.renameSync(edge.folder,path.join(edge.base,"replacement-project"));fs.renameSync(path.join(edge.base,"moved-open-project"),edge.folder);
    expect(fs.statSync(edge.folder,{bigint:true}).ino).toBe(old.ino);
    expect(await h.invoke(IPC.CHATS_OPEN_WORKSPACE,edge.folder)).toMatchObject({ok:false});expect(oldScope.current()).toBe(false);
    await h.bind(id);expect(await h.invoke(IPC.CHATS_OPEN_WORKSPACE,edge.folder)).toMatchObject({ok:true});expect(edge.shellOpen).toHaveBeenCalledTimes(2);
  });
});

// B2 consumer-specific first access. Every scope is produced by the actual registered
// PICK/SET handlers. Neither OPEN nor inheritance is used to force retirement first.
function exchangeBoundDirectory() {
  const original=fs.statSync(edge.folder,{bigint:true});
  const moved=path.join(edge.base,"original-root"),replacement=path.join(edge.base,"replacement-root");
  fs.renameSync(edge.folder,moved);fs.mkdirSync(edge.folder);
  const current=fs.statSync(edge.folder,{bigint:true});expect([current.dev,current.ino]).not.toEqual([original.dev,original.ino]);
  return ()=>{fs.renameSync(edge.folder,replacement);fs.renameSync(moved,edge.folder);expect(fs.statSync(edge.folder,{bigint:true}).ino).toBe(original.ino);};
}
function consumerSettings() {
  const profile={id:"b2",provider:"OpenRouter",model:"offline-b2",baseUrl:"https://b2.fixture.invalid/v1",apiKey:"synthetic-only",explicitTransport:"openai" as const,contextWindowTokens:128000};
  return {...profile,modelProfiles:[profile],defaultModelProfileId:profile.id,chatRequestTimeoutSec:5} as import("../../model/config/model-settings").ModelSettings;
}
describe("B2 actual first consumer authority after physical exchange",()=>{
  it("real Git status admits the selected object, refuses a replaced directory before reopening anything, and needs a fresh choice",async()=>{
    const h=await setup(),id=h.create("code");await h.bind(id,"code");
    const {execFileSync}=await import("node:child_process");const template=path.join(edge.base,"git-empty");fs.mkdirSync(template);
    const init=()=>execFileSync("git",["init","--initial-branch=main",`--template=${template}`],{cwd:edge.folder,windowsHide:true,env:{...process.env,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"NUL"}});
    init();const {createGitService}=await import("../../platform/git/git-service");
    const svc=createGitService({getSession:h.store.getSessionForWorkspaceAccess,resolveExecutable:async()=>({command:"git",source:"system",version:"isolated-fixture"})});
    try {
      expect((await svc.getStatusForSession(id)).state).toBe("ready");const old=h.owner.scope(id)!;const restore=exchangeBoundDirectory();init();
      const replaced=(await svc.getStatusForSession(id)).state;restore();const returned=(await svc.getStatusForSession(id)).state;
      const retired=!old.current();await h.bind(id,"code");expect((await svc.getStatusForSession(id)).state).toBe("ready");
      expect({replaced,returned,retired}).toEqual({replaced:"no_workspace",returned:"no_workspace",retired:true});
    }finally{await svc.dispose();}
  });
  it("real runtime preparation cannot recapture a replaced root; an observed old run never revives",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);fs.writeFileSync(path.join(edge.folder,"book.md"),"cobalt original fixture");
    const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime");const {toolRegistry}=await import("../../tooling/registry/tool-registry");
    const {registerSearchTextTool}=await import("../../agent/tools/search-code-tools");if(!toolRegistry.getById("search_text"))registerSearchTextTool({native:"off"});
    const settings=consumerSettings();const runtime=createAgentRuntime({chatsStore:h.store,toolRegistry,loadModelSettings:()=>settings,loadGeneralSettings:()=>({}),loadUserProfile:()=>({}),
      socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},
      getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",
      defaultMemory:{openRun:()=>{throw Error("no model run in B2 fixture");}}} as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
    const open=async()=>{const built=await runtime.buildOptions({sessionId:id,mode:"work",executionMode:"work",userTurnId:"b2-user",messages:[{role:"user",content:"Find cobalt"}]});expect(built.options.localRetrieval).toBeDefined();return built.options.localRetrieval!;};
    const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher");const {ExecutionLedger}=await import("../../agent/loop/execution-ledger");
    const query=async(lease:Awaited<ReturnType<typeof open>>)=>dispatchToolCall({id:"b2-search",name:"search_text",arguments:JSON.stringify({query:"cobalt",response_format:"concise"})},{
      tools:[toolRegistry.getById("search_text")!],state:{uncertainEffects:[],todoItems:[]},executionLedger:new ExecutionLedger(),toolContext:{mode:"work",userQuery:"Find cobalt",conversationId:id,runId:"b2-run",resolvedWorkspaceRoot:edge.folder,localRetrieval:lease}});
    const previous=await open();const before=await query(previous);expect(before.outcome).toBe("success");expect(before.output).toContain("book.md");
    const oldScope=h.owner.scope(id)!;const restore=exchangeBoundDirectory();fs.writeFileSync(path.join(edge.folder,"replacement.md"),"cobalt replacement fixture");
    const observedOld=previous.workspaceRoot("search_text");const newlyPrepared=await open();const replacementRead=await query(newlyPrepared);
    restore();const restoredOld=previous.workspaceRoot("search_text"),retired=!oldScope.current();
    await h.bind(id);const next=await query(await open());expect(next.outcome).toBe("success");expect(next.output).toContain("book.md");
    expect(observedOld).toBeUndefined();expect({success:replacementRead.outcome==="success",exposed:replacementRead.output?.includes("replacement.md")??false,restoredOld,retired}).toEqual({success:false,exposed:false,restoredOld:undefined,retired:true});
  });
  it("the actual configured plugin workspace RPC observes the current grant, not the old path after replacement",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);const root=path.join(edge.base,"plugin-state");fs.mkdirSync(root);const pluginId="dev.fixture.b2authority";
    const {createPluginV2HostController}=await import("../plugins/host/plugin-v2-services");const {createRpcEndpoint}=await import("../../../shared/plugin-rpc");const {PLUGIN_TO_HOST_METHODS:P}=await import("../../../shared/plugin-protocol");
    const controller=createPluginV2HostController({dataRoot:root,stateFile:path.join(root,"plugins.json"),scheduleStateFile:path.join(root,"schedules.json"),
      schedulerStore:{list:()=>[],get:()=>undefined,add:vi.fn(),update:vi.fn(),remove:vi.fn(),listHistory:()=>[]} as never,llmClient:{chatNonStream:vi.fn()},
      buildRunOptions:async()=>{throw Error("no plugin model request");},loadModelSettings:consumerSettings,loadGeneralSettings:()=>({}),
      listSessions:h.store.listSessions,getSession:h.store.getSession,getSessionForWorkspaceAccess:h.store.getSessionForWorkspaceAccess,getActiveChatTarget:()=>({sessionId:id,mode:"work"}),onWorkspaceBindingChanged:h.store.onWorkspaceBindingChanged,
      confirmFirstUse:async()=>true,createHostManager:()=>({start:vi.fn(),stop:vi.fn(),status:()=>"stopped",call:vi.fn(),onStatusChange:()=>()=>{}}) as never});
    controller.installPlugin({schemaVersion:1,id:pluginId,name:"B2 fixture",version:"1.0.0",main:"index.js",permissions:["workspace.read"]});controller.stateStore.enable(pluginId,{grantedPermissions:["workspace.read"]});
    let hostReceive=(_v:unknown)=>{},peerReceive=(_v:unknown)=>{};const host=createRpcEndpoint({post:v=>peerReceive(v),onFrame:f=>{hostReceive=f;return()=>{};}});const peer=createRpcEndpoint({post:v=>hostReceive(v),onFrame:f=>{peerReceive=f;return()=>{};}});const unbind=controller.hostServices.configureRpc(pluginId,host);
    const info=async()=>peer.call(P.workspaceInfo,{sessionId:id}) as Promise<{root:string|null}|null>;
    try{expect((await info())?.root).toBe(fs.realpathSync(edge.folder));const old=h.owner.scope(id)!;const restore=exchangeBoundDirectory();
      const replaced=await info();restore();const returned=await info(),retired=!old.current();await h.bind(id);expect((await info())?.root).toBe(fs.realpathSync(edge.folder));
      expect({replaced:replaced?.root??null,returned:returned?.root??null,retired}).toEqual({replaced:null,returned:null,retired:true});}
    finally{unbind();host.close();peer.close();controller.dispose();}
  });
  it("actual project-lesson grant cannot mint a current scope from a replacement directory at the old address",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);const settings=consumerSettings();h.store.setSessionModelProfile(id,"b2");
    const {createMainDefaultMemory}=await import("../../agent/memory-runtime/main-default-memory");const {ConversationTranscriptStore}=await import("../../conversation/transcript/conversation-transcript-store");
    const {openMemoryRepository}=await import("../../memory/database/repository");const {randomBytes}=await import("node:crypto");const {activeChatTargetRegistry}=await import("../../platform/interaction/active-chat-target");
    const repo=openMemoryRepository({databasePath:path.join(edge.base,"memory.sqlite"),key:randomBytes(32),clock:Date.now});
    const memory=createMainDefaultMemory({getChatWindow:()=>({webContents:h.event.sender,isDestroyed:()=>false}) as never,targets:activeChatTargetRegistry,getSession:h.store.getSession,getSessionForWorkspaceAccess:h.store.getSessionForWorkspaceAccess,getSessionKind:h.store.getSessionKind,
      getSessionModelSelectionRevision:()=>0,listSessionIds:()=>h.store.listSessions().map(x=>x.id),store:new ConversationTranscriptStore(edge.profile),settings:()=>settings,
      openBackend:async()=>({transport:{sourceCommand:async(c:unknown)=>repo.sourceCommand(c),contextCommand:async(c:unknown)=>repo.contextCommand(c),policyCommand:async(c:unknown)=>repo.policyCommand(c),recallCommand:async(c:unknown)=>repo.recallCommand(c),historyCommand:async(c:unknown)=>repo.historyCommand(c)} as never,
        close:async()=>{},endpointFactory:async()=>{throw Error("no native transcript requested for project-grant fixture");}})});
    const read=()=>memory.projectLessonGrant(h.event as never,id);
    // A legitimate call must actually succeed; unrelated errors never become a green denial.
    const observe=async()=>{try{return (await read()).target.bindingId;}catch(e){if(String(e).includes("MEMORY_PROJECT_STALE"))return null;throw e;}};
    try{const granted=await read();expect(granted.target.bindingId).toBe(h.store.getWorkspaceBinding(id)?.bindingId);const old=h.owner.scope(id)!;const restore=exchangeBoundDirectory();
      const replaced=await observe();restore();const returned=await observe(),retired=!old.current();await h.bind(id);expect((await read()).target.bindingId).toBe(h.store.getWorkspaceBinding(id)?.bindingId);
      expect({replaced,returned,retired}).toEqual({replaced:null,returned:null,retired:true});}
    finally{await memory.close();repo.close();}
  });
});

describe("B2 physical retirement propagates to actual workspace epochs",()=>{
  it("a first observed old-root retirement rotates the actual reader epoch without invalidating another genuine grant to the new directory",async()=>{
    const h=await setup(),oldId=h.create();await h.bind(oldId);const oldScope=h.owner.scope(oldId)!;const oldReader=await reader(h,oldId);
    const {workspaceBindingEpochReader}=await import("../../agent/runtime/run-local-retrieval");const epoch=workspaceBindingEpochReader(h.store)!;
    const oldEpoch=epoch(oldId);const changes:string[]=[];const stop=h.store.onWorkspaceBindingChanged(id=>changes.push(id));
    try{
      expect(oldReader.workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));const restore=exchangeBoundDirectory();
      const sibling=h.create();await h.bind(sibling);const siblingEpoch=epoch(sibling);const siblingReader=await reader(h,sibling);changes.length=0;
      // Real per-consumer reader observes the changed physical identity before any OPEN/CREATE inheritance.
      expect(oldReader.workspaceRoot("search_text")).toBeUndefined();
      const changed=epoch(oldId)!==oldEpoch,retired=!oldScope.current(),events=[...changes];
      expect(siblingReader.workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));expect(epoch(sibling)).toBe(siblingEpoch);
      restore();const restored=oldReader.workspaceRoot("search_text");await h.bind(oldId);expect((await reader(h,oldId)).workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));
      expect({changed,retired,events,restored}).toEqual({changed:true,retired:true,events:[oldId],restored:undefined});
    }finally{stop();}
  });
});

it("observed retirement in the existing OPEN path invalidates the real workspace epoch even when the old reader's binding check already denies",async()=>{
  const h=await setup(),id=h.create();await h.bind(id);h.active(id);const oldReader=await reader(h,id);
  const {workspaceBindingEpochReader}=await import("../../agent/runtime/run-local-retrieval");const epoch=workspaceBindingEpochReader(h.store)!;const original=epoch(id);const events:string[]=[];
  const unsub=h.store.onWorkspaceBindingChanged(k=>events.push(k));
  try{expect(oldReader.workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));const restore=exchangeBoundDirectory();
    expect(await h.invoke(IPC.CHATS_OPEN_WORKSPACE,edge.folder)).toMatchObject({ok:false});expect(h.store.getWorkspaceBinding(id)).toBeUndefined();
    const retired=epoch(id)!==original,observed=[...events];restore();expect(oldReader.workspaceRoot("search_text")).toBeUndefined();
    await h.bind(id);expect((await reader(h,id)).workspaceRoot("search_text")).toBe(fs.realpathSync(edge.folder));
    expect({retired,observed}).toEqual({retired:true,observed:[id]});
  }finally{unsub();}
});

it("a Work owner is not converted to Code authority by changing a history mode field",async()=>{
  const h=await setup(),id=h.create("work");await h.bind(id);const before=h.owner.scope(id)!;
  const file=path.join(h.store.getRootDir(),"sessions",id+".json"),raw=JSON.parse(fs.readFileSync(file,"utf8"));raw.mode="code";fs.writeFileSync(file,JSON.stringify(raw));
  const access=h.store.getSessionForWorkspaceAccess(id);
  // A raw display mode cannot authorize Code Git, nor revoke the real Work grant.
  expect(access?.mode==="code" && !!access.workspaceBinding).toBe(false);expect(before.current()).toBe(true);
  raw.mode="work";fs.writeFileSync(file,JSON.stringify(raw));expect(h.store.getSessionForWorkspaceAccess(id)?.workspaceBinding?.bindingId).toBe(before.binding?.bindingId);
});

describe("B2 actual workspace file IPC authority",()=>{
  async function filesFixture(){
    const h=await setup();
    const {registerWorkspaceFilesIpc}=await import("./workspace-files-ipc");
    registerWorkspaceFilesIpc(undefined,{getChatContents:()=>h.event.sender as unknown as WebContents});
    const id=h.create();await h.bind(id);
    const file=path.join(edge.folder,"manual.md");fs.writeFileSync(file,"original manual fixture");
    const read=()=>h.invoke(IPC.WORKSPACE_FILES_READ,{sessionId:id,relPath:"manual.md"});
    const list=()=>h.invoke(IPC.WORKSPACE_FILES_LIST,{sessionId:id,relPath:""});
    return {h,id,file,read,list};
  }
  it("real list/read reject first observed physical root replacement, stale raw projection, and foreign main frame; fresh genuine selection restores",async()=>{
    const {h,id,read,list}=await filesFixture();
    expect(await read()).toMatchObject({ok:true,content:"original manual fixture"});
    expect(await list()).toMatchObject({ok:true,entries:[expect.objectContaining({name:"manual.md"})]});
    const old=h.owner.scope(id)!;const restore=exchangeBoundDirectory();
    fs.writeFileSync(path.join(edge.folder,"manual.md"),"replacement manual fixture");
    expect(await read()).toMatchObject({ok:false,code:"NO_WORKSPACE"});
    expect(await list()).toMatchObject({ok:false,code:"NO_WORKSPACE"});expect(old.current()).toBe(false);
    restore();
    expect(await read()).toMatchObject({ok:false,code:"NO_WORKSPACE"});
    const foreign={sender:h.event.sender,senderFrame:{}};
    expect(await edge.handles.get(IPC.WORKSPACE_FILES_READ)!(foreign,{sessionId:id,relPath:"manual.md"})).toMatchObject({ok:false,code:"FORBIDDEN"});
    await h.bind(id);expect(await read()).toMatchObject({ok:true,content:"original manual fixture"});
    // History path data must not expand a genuine root.
    const fake=path.join(edge.base,"forged");fs.mkdirSync(fake);fs.writeFileSync(path.join(fake,"manual.md"),"not selected");
    const body=path.join(h.store.getRootDir(),"sessions",id+".json"),raw=JSON.parse(fs.readFileSync(body,"utf8"));raw.workspaceBinding.workspaceRoot=fake;fs.writeFileSync(body,JSON.stringify(raw));
    expect(await read()).toMatchObject({ok:true,content:"original manual fixture"});
  });
  it.each(["read","list"] as const)("an already started %s cannot return an old grant after host revocation",async(op)=>{
    const {h,id,read,list}=await filesFixture();const call=op==="read"?read:list;
    expect(await call()).toMatchObject({ok:true});
    // Actual async list/read yields at fs.promises.realpath; revoke synchronously before its continuation.
    const old=h.owner.scope(id)!;const pending=call();expect(pending).toBeInstanceOf(Promise);
    expect(h.store.clearWorkspaceBinding(id)).toBeTruthy();expect(old.current()).toBe(false);
    const stale=await pending;expect(await call()).toMatchObject({ok:false,code:"NO_WORKSPACE"});
    await h.bind(id);expect(await call()).toMatchObject({ok:true});
    expect({ok:stale.ok,content:stale.content??null,entries:stale.entries??null}).toEqual({ok:false,content:null,entries:null});
  });
  it.each(["read","list"] as const)("the final %s disclosure gate denies a real native result whose grant was revoked during I/O",async(op)=>{
    const {h,id,read,list}=await filesFixture();const call=op==="read"?read:list;
    expect(await call()).toMatchObject({ok:true});
    let release!:()=>void;const held=new Promise<void>(done=>{release=done;});
    let reached!:()=>void;const ioComplete=new Promise<void>(done=>{reached=done;});
    const method=op==="read"?"readFile":"readdir";
    const original=fs.promises[method];
    const wrapped=async (...args:unknown[])=>{
      const result=await Reflect.apply(original,fs.promises,args);
      reached();await held;return result;
    };
    // Delegate to real native I/O. Suspend only its continuation before returning the bytes/entries.
    const spy=vi.spyOn(fs.promises,method).mockImplementation(wrapped as never);
    try{
      const pending=call();await ioComplete;expect(h.store.clearWorkspaceBinding(id)).toBeTruthy();release();
      const stale=await pending;
      expect({ok:stale.ok,content:stale.content??null,entries:stale.entries??null}).toEqual({ok:false,content:null,entries:null});
    }finally{release();spy.mockRestore();}
    await h.bind(id);expect(await call()).toMatchObject({ok:true});
  });
  it("main-frame navigation retires an already started preview without changing an independently live grant",async()=>{
    const {h,id,read}=await filesFixture();expect(await read()).toMatchObject({ok:true});
    const pending=read();h.event.sender.emit("did-start-navigation",{isMainFrame:true});
    expect(await pending).toEqual({ok:false,code:"FORBIDDEN"});
    expect(h.owner.scope(id)?.current()).toBe(true);
    expect(await read()).toMatchObject({ok:true});
  });
  it("a native save approval cannot cross into a different genuine same-root same-millisecond binding",async()=>{
    const {h,id,file,read}=await filesFixture();
    const fixed=vi.spyOn(Date,"now").mockReturnValue(1890000000000);
    try{
      await h.bind(id);const old=h.store.getWorkspaceBinding(id)!;
      const snapshot=await read();expect(snapshot).toMatchObject({ok:true,editVersion:expect.stringMatching(/^[a-f0-9]{64}$/)});
      let reply!:(answer:{response:number})=>void;
      edge.confirmSave.mockImplementationOnce(()=>new Promise(resolve=>{reply=resolve;}));
      const save=(content:string,editVersion:string)=>h.invoke(IPC.WORKSPACE_FILES_SAVE,{sessionId:id,relPath:"manual.md",content,editVersion});
      const pending=save("stale manual write",snapshot.editVersion);expect(edge.confirmSave).toHaveBeenCalledTimes(1);expect(reply).toBeTypeOf("function");
      await h.bind(id);const fresh=h.store.getWorkspaceBinding(id)!;expect(fresh.bindingId).not.toBe(old.bindingId);expect(fresh.boundAt).toBe(old.boundAt);
      reply({response:1});const stale=await pending;const bytes=fs.readFileSync(file,"utf8");
      // Ordinary save under the new generation still needs and receives its own native confirmation.
      const next=await read();edge.confirmSave.mockResolvedValueOnce({response:1});expect(await save("fresh manual write",next.editVersion)).toMatchObject({ok:true});
      expect(fs.readFileSync(file,"utf8")).toBe("fresh manual write");expect(edge.confirmSave).toHaveBeenCalledTimes(2);
      expect({stale,bytes}).toEqual({stale:{ok:false,code:"WORKSPACE_CHANGED"},bytes:"original manual fixture"});
    }finally{fixed.mockRestore();}
  });
});
// B2 client handoff: production preload and renderer state helpers over the actual
// isolated Main IPC registrations; controlled transport is not a GUI or OS picker claim.
describe("B2 real preload and renderer workspace intent handoff",()=>{
  async function clientFixture(){
    const h=await setup();
    const {createChatStoreApi}=await import("../../../preload/agui");
    const invoke=vi.fn(async(channel:string,...args:unknown[])=>h.invoke(channel,args[0]));
    const bridge=createChatStoreApi({invoke,send:vi.fn(),on:vi.fn(),removeListener:vi.fn()},"fixture-page-71");
    return {h,bridge,invoke};
  }
  it("actual preload PICK sends the intended active session/mode and returns a host-issued reference",async()=>{
    const {h,bridge,invoke}=await clientFixture();const id=h.create("code");h.active(id,"code");
    const intent={purpose:"bind-session",sessionId:id,mode:"code"} as const;
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    // Exercise the intended client contract even while the current preload has no parameter.
    const picked=await (bridge.pickWorkspaceFolder as (request:typeof intent)=>Promise<any>)(intent);
    const sent=invoke.mock.calls[0];const dialogCalls=edge.dialog.mock.calls.length;
    if(!picked.ok){
      edge.dialog.mockReset();const control=await h.pick(id,"code");expect(control.selectionRef).toEqual(expect.any(String));
    }
    expect({sent,dialogCalls,picked}).toMatchObject({sent:[IPC.CHATS_PICK_WORKSPACE_FOLDER,intent],dialogCalls:1,picked:{ok:true,path:fs.realpathSync(edge.folder),selectionRef:expect.any(String)}});
  });
  it("actual preload SET forwards the original opaque reference and returns the committed host bindingId",async()=>{
    const {h,bridge,invoke}=await clientFixture();const id=h.create(),picked=await h.pick(id);
    expect(picked.selectionRef).toEqual(expect.any(String));
    const set=bridge.setWorkspace as (id:string,root:string,selectionRef?:string)=>Promise<any>;
    const result=await set(id,picked.path,picked.selectionRef);
    const sent=invoke.mock.calls[0];const committed=h.store.getWorkspaceBinding(id);
    if(!result.ok)expect(await h.set(id,picked)).toMatchObject({ok:true,binding:{bindingId:expect.any(String)}});
    expect({sent,result,actual:committed?.bindingId}).toMatchObject({
      sent:[IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:picked.path,selectionRef:picked.selectionRef}],
      result:{ok:true,binding:{bindingId:expect.any(String)}},actual:expect.any(String),
    });
    expect(result.binding.bindingId).toBe(committed?.bindingId);
    expect(await set(id,picked.path,picked.selectionRef)).toMatchObject({ok:false});
  });
  it("renderer pending workspace helper passes the reserved welcome reference into the real new-session SET",async()=>{
    const {h,bridge}=await clientFixture();
    const {bindPendingWorkspace}=await import("../../../renderer/react/features/chat/pages/pending-workspace");
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const picked=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"new-task",mode:"work"});
    expect(picked).toMatchObject({ok:true,selectionRef:expect.any(String)});
    const created=await bridge.create({mode:"work",workspaceSelectionRef:picked.selectionRef} as Parameters<typeof bridge.create>[0]);
    h.active(created.id);
    // Isolate the renderer helper from the already demonstrated preload parameter loss.
    // The adapter forwards whatever the real helper gave it to the actual host.
    const set=vi.fn(async(id:string,root:string,selectionRef?:string)=>h.invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:root,selectionRef}));
    const bound=vi.fn(),clear=vi.fn();await bindPendingWorkspace(created.id,picked,{store:()=>({setWorkspace:set}),bound,clear});
    const committed=h.store.getWorkspaceBinding(created.id);
    if(!committed)expect(await h.set(created.id,picked)).toMatchObject({ok:true});
    expect({calls:set.mock.calls,actual:committed?.bindingId,bound:bound.mock.calls,clear:clear.mock.calls.length}).toMatchObject({
      calls:[[created.id,picked.path,picked.selectionRef]],actual:expect.any(String),bound:[[picked.displayName]],clear:1,
    });
  });
  it("renderer inheritance state preserves a genuine source reference rather than a display-only path",async()=>{
    const {h,bridge}=await clientFixture();const {inheritedTaskWorkspace}=await import("../../../renderer/react/features/chat/pages/new-task-state");
    const source=h.create();await h.bind(source);const binding=h.store.getWorkspaceBinding(source)!;
    const sourceProjection={...binding,sessionId:source};
    const pending=inheritedTaskWorkspace(undefined,sourceProjection,undefined) as {path:string;inheritWorkspaceFrom?:{sessionId:string;bindingId:string}};
    const fresh=await bridge.create({mode:"work",inheritWorkspaceFrom:pending.inheritWorkspaceFrom} as Parameters<typeof bridge.create>[0]);
    const actual=h.store.getWorkspaceBinding(fresh.id);
    if(!actual){const control=await h.invoke(IPC.CHATS_CREATE,{mode:"work",inheritWorkspaceFrom:{sessionId:source,bindingId:binding.bindingId}});expect(h.store.getWorkspaceBinding(control.id)?.bindingId).not.toBe(binding.bindingId);}
    expect({pending,actual}).toMatchObject({pending:{path:binding.workspaceRoot,inheritWorkspaceFrom:{sessionId:source,bindingId:binding.bindingId}},actual:{workspaceRoot:binding.workspaceRoot,bindingId:expect.any(String)}});
    expect(actual?.bindingId).not.toBe(binding.bindingId);
  });
  it("the real preload and pending helper together carry one genuine welcome selection through create and commit",async()=>{
    const {h,bridge}=await clientFixture();const {bindPendingWorkspace}=await import("../../../renderer/react/features/chat/pages/pending-workspace");
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const choice=await bridge.pickWorkspaceFolder({purpose:"new-task",mode:"work"});
    expect(choice).toMatchObject({ok:true,selectionRef:expect.any(String),path:fs.realpathSync(edge.folder)});
    const created=await bridge.create({mode:"work",workspaceSelectionRef:choice.selectionRef});
    h.active(created.id);
    const bound=vi.fn(),clear=vi.fn();
    await bindPendingWorkspace(created.id,{path:choice.path!,selectionRef:choice.selectionRef,displayName:choice.displayName},{store:()=>bridge,bound,clear});
    const committed=h.store.getWorkspaceBinding(created.id);
    expect(committed).toMatchObject({bindingId:expect.any(String),workspaceRoot:choice.path});
    expect(bound).toHaveBeenCalledWith(choice.displayName);expect(clear).toHaveBeenCalledOnce();
    const replay=await bridge.setWorkspace(created.id,choice.path!,choice.selectionRef);
    expect(replay.ok).toBe(false);expect(h.store.getWorkspaceBinding(created.id)).toEqual(committed);
  });
  it("client path alone, wrong reference and a cancelled native picker do not grant or revoke a valid existing scope",async()=>{
    const {h,bridge}=await clientFixture();const id=h.create();await h.bind(id);const old=h.store.getWorkspaceBinding(id)!;
    const other=h.create();h.active(other);expect(await bridge.setWorkspace(other,old.workspaceRoot)).toMatchObject({ok:false});
    expect(h.store.getWorkspaceBinding(other)).toBeUndefined();h.active(id);
    const picked=await h.pick(id);
    expect(await (bridge.setWorkspace as (id:string,root:string,ref:string)=>Promise<any>)(id,picked.path,"wrong-ticket")).toMatchObject({ok:false});
    edge.dialog.mockResolvedValueOnce({canceled:true,filePaths:[]});
    expect(await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"work"})).toMatchObject({ok:false,canceled:true});
    expect(await h.set(id,picked)).toMatchObject({ok:false});expect(h.store.getWorkspaceBinding(id)).toEqual(old);
  });
});

// B3 R2-B first behavioral RED only. Existing terminal dispose, not proposed freeze API.
describe("R2-B existing terminal dispose actual sink behavior",()=>{
  it("records every terminal mutation and picker outcome before one aggregate assertion",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);h.active(id);
    const file=path.join(h.store.getRootDir(),"sessions",id+".json");
    const initial=fs.readFileSync(file);
    const initialIndex=fs.readFileSync(path.join(h.store.getRootDir(),"index.json"));
    const scope=h.owner.scope(id)!;
    let events=0;const off=h.store.onWorkspaceBindingChanged(()=>{events++;});
    const exists=()=>fs.existsSync(file);
    const sameBody=()=>exists()&&fs.readFileSync(file).equals(initial);
    const sameIndex=()=>fs.readFileSync(path.join(h.store.getRootDir(),"index.json")).equals(initialIndex);
    const count=()=>h.store.listSessions().length;
    const observe=async(work:()=>unknown)=>{
      try {const value=await work();return {value,threw:false,closedError:false};}
      catch(error){return {value:undefined,threw:true,closedError:/WORKSPACE_OWNER_(FROZEN|CLOSED)/.test(String(error))};}
    };
    const denied=(x:Awaited<ReturnType<typeof observe>>)=>{
      const v=x.value;return x.threw?x.closedError:v===false||v===null||v===undefined||(typeof v==="object"&&v!==null&&"ok" in v&&v.ok===false);
    };
    const choice=(v:unknown)=>typeof v==="object"&&v!==null&&"ok" in v&&v.ok===true;
    const hasRef=(v:unknown)=>typeof v==="object"&&v!==null&&"selectionRef" in v&&typeof v.selectionRef==="string";
    const normal={actualBinding:scope.binding?.workspaceRoot===fs.realpathSync(edge.folder),scopeCurrent:scope.current(),fileExists:exists(),sessionCount:count(),dialogCalls:edge.dialog.mock.calls.length};
    let release!:(v:{canceled:boolean;filePaths:string[]})=>void;
    const pendingReply=new Promise<{canceled:boolean;filePaths:string[]}>(resolve=>{release=resolve;});
    edge.dialog.mockReturnValueOnce(pendingReply);
    const pending=h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"new-task",mode:"work"});
    const callsAtPending=edge.dialog.mock.calls.length;
    let released=false;
    try{
      h.owner.dispose();
      const terminal={oldScopeCurrent:scope.current(),directoryCurrent:scope.directoryCurrent(),observedDirectoryCurrent:scope.observedDirectoryKey(scope.directory!.key),visibleBinding:h.store.getWorkspaceBinding(id)!==undefined};
      const lateBeforeEvents=events,lateBeforeCalls=edge.dialog.mock.calls.length;
      release({canceled:false,filePaths:[edge.folder]});released=true;
      const late=await observe(()=>pending);
      const latePicker={accepted:choice(late.value),selectionRef:hasRef(late.value),rejected:denied(late),dialogCalls:edge.dialog.mock.calls.length-lateBeforeCalls,notifications:events-lateBeforeEvents,fileExists:exists(),bodySame:sameBody(),indexSame:sameIndex()};
      const postBeforeEvents=events,postBeforeCalls=edge.dialog.mock.calls.length;
      edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
      const post=await observe(()=>h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"new-task",mode:"work"}));
      const postPicker={accepted:choice(post.value),selectionRef:hasRef(post.value),rejected:denied(post),dialogCalls:edge.dialog.mock.calls.length-postBeforeCalls,notifications:events-postBeforeEvents,fileExists:exists(),bodySame:sameBody(),indexSame:sameIndex()};
      const deleteBeforeEvents=events,deleteBeforeCount=count();
      const removed=await observe(()=>h.store.deleteSession(id));
      const deletion={accepted:removed.value===true,rejected:denied(removed),fileExists:exists(),bodySame:sameBody(),indexSame:sameIndex(),notifications:events-deleteBeforeEvents,sessionDelta:count()-deleteBeforeCount};
      const createBeforeEvents=events,createBeforeCount=count();
      const createBeforeIndex=fs.readFileSync(path.join(h.store.getRootDir(),"index.json"));
      const created=await observe(()=>h.invoke(IPC.CHATS_CREATE,{mode:"work"}));
      const createdId=typeof created.value==="object"&&created.value!==null&&"id" in created.value&&typeof created.value.id==="string"?created.value.id:undefined;
      const creation={accepted:!!createdId,rejected:denied(created),newBodyExists:!!createdId&&fs.existsSync(path.join(h.store.getRootDir(),"sessions",createdId+".json")),indexSame:fs.readFileSync(path.join(h.store.getRootDir(),"index.json")).equals(createBeforeIndex),notifications:events-createBeforeEvents,sessionDelta:count()-createBeforeCount};
      const evidence={normal,callsAtPending,terminal,latePicker,postPicker,deletion,creation};
      console.log("B3_R2B_DISPOSE_EVIDENCE "+JSON.stringify(evidence));
      expect(evidence).toMatchObject({
        normal:{actualBinding:true,scopeCurrent:true,fileExists:true,sessionCount:1,dialogCalls:1},callsAtPending:2,
        terminal:{oldScopeCurrent:false,directoryCurrent:false,observedDirectoryCurrent:false,visibleBinding:false},
        latePicker:{accepted:false,selectionRef:false,rejected:true,dialogCalls:0,notifications:0,fileExists:true,bodySame:true,indexSame:true},
        postPicker:{accepted:false,selectionRef:false,rejected:true,dialogCalls:0,notifications:0,fileExists:true,bodySame:true,indexSame:true},
        deletion:{accepted:false,rejected:true,fileExists:true,bodySame:true,indexSame:true,notifications:0,sessionDelta:0},
        creation:{accepted:false,rejected:true,newBodyExists:false,indexSame:true,notifications:0,sessionDelta:0},
      });
    }finally{
      if(!released)release({canceled:true,filePaths:[]});
      await Promise.resolve(pending).catch(()=>{});off();
    }
  });
});


// R2-B terminal-only contract; normal restart reselects, no cold snapshot or seal.
describe("R2-B terminal remaining actual reentrant sinks",()=>{
  it.each(["set","clear","delete"] as const)("terminal observer prevents later %s projection write",async(operation)=>{
    const h=await setup(),id=h.create(),other=h.create();await h.bind(id);await h.bind(other);
    const old=h.owner.scope(id)!,sibling=h.owner.scope(other)!;
    const choice=operation==="set"?await h.pick(id):undefined;
    const file=path.join(h.store.getRootDir(),"sessions",id+".json"),index=path.join(h.store.getRootDir(),"index.json");
    const body=fs.readFileSync(file),catalog=fs.readFileSync(index),beforeCount=h.store.listSessions().length;
    let entered=0;let oldCurrentAtNotice:boolean|undefined;
    const off=h.store.onWorkspaceBindingChanged(changed=>{
      if(changed!==id)return;
      entered++;oldCurrentAtNotice=old.current();h.owner.dispose();
    });
    let result:unknown;
    try{
      if(operation==="set")result=await h.set(id,choice!);
      if(operation==="clear")result=h.store.clearWorkspaceBinding(id);
      if(operation==="delete")result=h.store.deleteSession(id);
    }finally{off();}
    const evidence={entered,oldCurrentAtNotice,terminal:!h.owner.isLive(),siblingRetired:!sibling.current(),
      rejected:operation==="set"?(result as {ok:boolean}).ok===false:operation==="clear"?result===null:result===false,
      fileExists:fs.existsSync(file),bodySame:fs.existsSync(file)&&fs.readFileSync(file).equals(body),
      catalogSame:fs.readFileSync(index).equals(catalog),sessionDelta:h.store.listSessions().length-beforeCount};
    console.log("B3_R2B_REENTRANT_EVIDENCE "+JSON.stringify({operation,...evidence}));
    expect(evidence).toEqual({entered:1,oldCurrentAtNotice:false,terminal:true,siblingRetired:true,rejected:true,fileExists:true,bodySame:true,catalogSame:true,sessionDelta:0});
  });
  it("pending begin cannot issue or publish after terminal; reinit, reattach and same-owner registration deny",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);
    const scope=h.owner.scope(id)!,pending=h.owner.begin(id)!;
    const admitted=pending.newBinding(scope.binding!);expect(admitted.bindingId).toEqual(expect.any(String));
    const file=path.join(h.store.getRootDir(),"sessions",id+".json"),index=path.join(h.store.getRootDir(),"index.json");
    const body=fs.readFileSync(file),catalog=fs.readFileSync(index),beforeCount=h.store.listSessions().length;
    h.owner.dispose();
    const evidence={scopeCurrent:scope.current(),directoryCurrent:scope.directoryCurrent(),
      observed:scope.observedDirectoryKey(scope.directory!.key),publish:pending.publish(admitted,scope.directory!),
      newBindingRejected:false,reattachRejected:false,reinitRejected:false,reRegisterRejected:false,
      directCreateRejected:false,bodySame:false,catalogSame:false,sessionDelta:0};
    const closed=(e:unknown)=>/WORKSPACE_OWNER_(FROZEN|CLOSED|ALREADY_SELECTED)/.test(String(e));
    try{pending.newBinding(scope.binding!);}catch(e){evidence.newBindingRejected=closed(e);}
    evidence.reattachRejected=!h.owner.attach({},()=>{});
    try{h.store.initialize(h.owner);}catch(e){evidence.reinitRejected=closed(e);}
    const {registerChatsIpc}=await import("./chats-ipc");
    try{registerChatsIpc(undefined,{workspaceBindingOwner:h.owner,getChatContents:()=>h.event.sender as unknown as WebContents});}
    catch(e){evidence.reRegisterRejected=closed(e);}
    try{h.store.createSession({mode:"work"});}catch(e){evidence.directCreateRejected=closed(e);}
    evidence.bodySame=fs.readFileSync(file).equals(body);evidence.catalogSame=fs.readFileSync(index).equals(catalog);evidence.sessionDelta=h.store.listSessions().length-beforeCount;
    console.log("B3_R2B_PENDING_EVIDENCE "+JSON.stringify(evidence));
    expect(evidence).toEqual({scopeCurrent:false,directoryCurrent:false,observed:false,publish:false,newBindingRejected:true,reattachRejected:true,reinitRejected:true,reRegisterRejected:true,directCreateRejected:true,bodySame:true,catalogSame:true,sessionDelta:0});
  });
  it("real IPC memory delete entered before terminal and released afterward cannot write or notify",async()=>{
    type Memory=Pick<import("../../agent/memory-runtime/main-desktop-memory").MainDesktopMemory,"appendUser"|"mutate"|"ownsSession">;
    let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>{entered=r;}),gate=new Promise<void>(r=>{release=r;});
    let callbacks=0;const memory:Memory={ownsSession:()=>true,appendUser:async(_e,_i,_m,commit)=>commit(),mutate:async(_e,_i,_u,commit)=>{callbacks++;entered();await gate;return commit();}};
    const h=await setup(memory),id=h.create();await h.bind(id);
    const file=path.join(h.store.getRootDir(),"sessions",id+".json"),index=path.join(h.store.getRootDir(),"index.json");
    const body=fs.readFileSync(file),catalog=fs.readFileSync(index),scope=h.owner.scope(id)!;
    let notifications=0;const off=h.store.onWorkspaceBindingChanged(()=>{notifications++;});
    const pending=h.invoke(IPC.CHATS_DELETE,id);
    try{
      await started;const liveBefore=scope.current();h.owner.dispose();release();
      const result=await pending;
      const evidence={callbacks,liveBefore,terminal:!h.owner.isLive(),scopeCurrent:scope.current(),rejected:result===false,notifications,fileExists:fs.existsSync(file),bodySame:fs.existsSync(file)&&fs.readFileSync(file).equals(body),catalogSame:fs.readFileSync(index).equals(catalog)};
      console.log("B3_R2B_LATE_MEMORY_EVIDENCE "+JSON.stringify(evidence));
      expect(evidence).toEqual({callbacks:1,liveBefore:true,terminal:true,scopeCurrent:false,rejected:true,notifications:0,fileExists:true,bodySame:true,catalogSame:true});
    }finally{release();await Promise.resolve(pending).catch(()=>{});off();}
  });
});


// Restart-reselect contract: new store/Owner over the same isolated profile.
// This exercises real IPC/store after module restart, not a real OS/Electron reboot.
async function reopenSameSyntheticProfile(previous:Awaited<ReturnType<typeof setup>>) {
  previous.owner.dispose();vi.resetModules();edge.handles.clear();edge.dialog.mockReset();
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  const profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+path.join(edge.base,"profile")],env:{},isPackaged:false,productionAppData:path.join(edge.base,"production-fixture")})).dataRoot;
  expect(profile).toBe(edge.profile);
  return setup();
}
describe("R2-B reselect cutover existing session after process-owner restart",()=>{
  it.each(["work","code"] as const)("old %s history and backup cannot grant; actual fresh holder can reselect",async(mode)=>{
    const old=await setup(),id=old.create(mode);await old.bind(id,mode);
    old.store.appendMessage(id,{id:"history-for-restart",role:"user",content:"synthetic retained history",at:11});
    const prior=old.store.getWorkspaceBinding(id)!;
    const priorChoice=await old.pick(id,mode);const file=path.join(old.store.getRootDir(),"sessions",id+".json");
    const index=path.join(old.store.getRootDir(),"index.json");const oldBody=fs.readFileSync(file),oldIndex=fs.readFileSync(index);
    const oldScope=old.owner.scope(id)!;const h=await reopenSameSyntheticProfile(old);h.active(id,mode);
    const retained=h.store.getSession(id);
    const initial={history:retained?.messages.some(x=>x.id==="history-for-restart"),mode:retained?.mode,oldCurrent:oldScope.current(),
      noBinding:h.store.getWorkspaceBinding(id)===undefined,accessDenied:h.store.captureWorkspaceBindingForAccess(id)===null,
      noDisplay:h.store.listSessions().find(x=>x.id===id)?.workspaceRoot===undefined};
    fs.writeFileSync(file,oldBody);fs.writeFileSync(index,oldIndex); // actual app-only prior projection bytes
    const replay=await h.set(id,priorChoice);
    const direct=await h.invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:prior.workspaceRoot});
    const restored={oldRefDenied:replay.ok===false,directDenied:direct.ok===false,noBinding:h.store.getWorkspaceBinding(id)===undefined,scopeBeforePick:h.owner.scope(id)!==undefined};
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const picked=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode});
    const beforeCommit=h.store.getWorkspaceBinding(id);
    const committed=picked.ok?await h.set(id,picked):null;
    const now=h.store.getWorkspaceBinding(id);
    const fresh={dialogCalls:edge.dialog.mock.calls.length,picked:!!picked.ok,ref:typeof picked.selectionRef==="string",noGrantBeforeSet:beforeCommit===undefined,
      committed:committed?.ok===true,newRoot:now?.workspaceRoot===fs.realpathSync(edge.folder),newId:!!now?.bindingId&&now.bindingId!==prior.bindingId,
      oldStillRetired:!oldScope.current(),historyStillPresent:h.store.getSession(id)?.messages.some(x=>x.id==="history-for-restart")};
    const evidence={initial,restored,fresh};console.log("B3_RESELECT_EVIDENCE "+JSON.stringify({mode,...evidence}));
    expect(evidence).toMatchObject({initial:{history:true,mode,oldCurrent:false,noBinding:true,accessDenied:true,noDisplay:true},
      restored:{oldRefDenied:true,directDenied:true,noBinding:true},fresh:{dialogCalls:1,picked:true,ref:true,noGrantBeforeSet:true,committed:true,newRoot:true,newId:true,oldStillRetired:true,historyStillPresent:true}});
  });
  it.each(["duplicate","mode","id","temporary","purpose","missing","unreadable"] as const)("invalid old session identity %s never opens picker or enrolls grant",async(kind)=>{
    const old=await setup(),id=old.create();await old.bind(id);
    const file=path.join(old.store.getRootDir(),"sessions",id+".json"),index=path.join(old.store.getRootDir(),"index.json");
    const raw=JSON.parse(fs.readFileSync(file,"utf8"));const rows=JSON.parse(fs.readFileSync(index,"utf8"));
    if(kind==="duplicate"){rows.push({...rows.find((x:{id:string})=>x.id===id)});fs.writeFileSync(index,JSON.stringify(rows));}
    else if(kind==="missing")fs.unlinkSync(file);
    else if(kind==="unreadable")fs.writeFileSync(file,"not-json");
    else {if(kind==="mode")raw.mode="code";if(kind==="id")raw.id=(await import("node:crypto")).randomUUID();if(kind==="temporary")raw.temporary=true;if(kind==="purpose")raw.purpose="proactive-chat";fs.writeFileSync(file,JSON.stringify(raw));}
    const h=await reopenSameSyntheticProfile(old);h.active(id);
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const picked=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"work"});
    expect({ok:picked.ok,dialogs:edge.dialog.mock.calls.length,scope:!!h.owner.scope(id),grant:!!h.store.getWorkspaceBinding(id)}).toEqual({ok:false,dialogs:0,scope:false,grant:false});
  });
  it.each(["mode","id","temporary","purpose","missing","unreadable"] as const)("body identity changed after real picker %s cannot authorize SET",async(kind)=>{
    const h=await setup(),id=h.create();const picked=await h.pick(id);
    const file=path.join(h.store.getRootDir(),"sessions",id+".json"),index=path.join(h.store.getRootDir(),"index.json");
    const raw=JSON.parse(fs.readFileSync(file,"utf8"));let wrongId:string|undefined;
    if(kind==="missing")fs.unlinkSync(file);
    else if(kind==="unreadable")fs.writeFileSync(file,"not-json");
    else{if(kind==="mode")raw.mode="code";if(kind==="id"){wrongId=(await import("node:crypto")).randomUUID();raw.id=wrongId;}if(kind==="temporary")raw.temporary=true;if(kind==="purpose")raw.purpose="proactive-chat";fs.writeFileSync(file,JSON.stringify(raw));}
    const before=fs.existsSync(file)?fs.readFileSync(file):undefined,catalog=fs.readFileSync(index);
    const result=await h.set(id,picked);
    const evidence={kind,rejected:result.ok===false,noGrant:h.store.getWorkspaceBinding(id)===undefined,
      bodySame:before===undefined?!fs.existsSync(file):fs.existsSync(file)&&fs.readFileSync(file).equals(before),
      indexSame:fs.readFileSync(index).equals(catalog),noWrongFile:wrongId===undefined||!fs.existsSync(path.join(h.store.getRootDir(),"sessions",wrongId+".json"))};
    console.log("B3_RESELECT_BODY_EVIDENCE "+JSON.stringify(evidence));
    expect(evidence).toEqual({kind,rejected:true,noGrant:true,bodySame:true,indexSame:true,noWrongFile:true});
  });
  it("foreign frame, nonactive session and mismatched mode cannot enroll old sessions",async()=>{
    const old=await setup(),id=old.create(),other=old.create();const h=await reopenSameSyntheticProfile(old);
    const payload={purpose:"bind-session",sessionId:id,mode:"work"};
    h.active(id);
    const foreign=await edge.handles.get(IPC.CHATS_PICK_WORKSPACE_FOLDER)!({...h.event,senderFrame:{}},payload);
    h.active(other);
    const nonactive=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,payload);
    h.active(id,"code");
    const wrongMode=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,payload);
    expect({foreign:foreign.ok,nonactive:nonactive.ok,wrongMode:wrongMode.ok,dialogs:edge.dialog.mock.calls.length,scope:!!h.owner.scope(id),grant:!!h.store.getWorkspaceBinding(id)}).toEqual({foreign:false,nonactive:false,wrongMode:false,dialogs:0,scope:false,grant:false});
  });
  it("cold first cancel grants nothing; fresh reselect then same-process reopen retains the cell",async()=>{
    const old=await setup(),id=old.create();await old.bind(id);const prior=old.store.getWorkspaceBinding(id)!;
    const h=await reopenSameSyntheticProfile(old);
    h.active(id);edge.dialog.mockResolvedValueOnce({canceled:true,filePaths:[]});
    const canceled=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"work",sessionId:id});
    const noGrantAfterCancel=h.store.getWorkspaceBinding(id)===undefined;
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[edge.folder]});
    const picked=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"work",sessionId:id});
    const committed=picked.ok?await h.set(id,picked):null;
    const live=h.store.getWorkspaceBinding(id);
    h.active(h.create());h.active(id);
    const evidence={canceled:canceled.canceled===true,noGrantAfterCancel,dialogs:edge.dialog.mock.calls.length,committed:committed?.ok===true,newId:!!live?.bindingId&&live.bindingId!==prior.bindingId,sameCell:!!live&&h.store.getWorkspaceBinding(id)?.bindingId===live.bindingId};
    console.log("B3_RESELECT_CANCEL_EVIDENCE "+JSON.stringify(evidence));
    expect(evidence).toEqual({canceled:true,noGrantAfterCancel:true,dialogs:2,committed:true,newId:true,sameCell:true});
  });
  it("hand-edited old body and backup binding root/id never become authority",async()=>{
    const old=await setup(),id=old.create();await old.bind(id);const prior=old.store.getWorkspaceBinding(id)!;
    const file=path.join(old.store.getRootDir(),"sessions",id+".json"),index=path.join(old.store.getRootDir(),"index.json");
    const raw=JSON.parse(fs.readFileSync(file,"utf8")),rows=JSON.parse(fs.readFileSync(index,"utf8"));
    const fakeRoot=path.join(edge.base,"unselected");fs.mkdirSync(fakeRoot);
    raw.workspaceBinding={...prior,workspaceRoot:fakeRoot,bindingId:prior.bindingId};raw.workspaceRoot=fakeRoot;
    const row=rows.find((x:{id:string})=>x.id===id);Object.assign(row,{workspaceRoot:fakeRoot,workspaceBinding:raw.workspaceBinding});
    fs.writeFileSync(file,JSON.stringify(raw));fs.writeFileSync(index,JSON.stringify(rows));
    const h=await reopenSameSyntheticProfile(old);h.active(id);
    const direct=await h.invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:fakeRoot,selectionRef:prior.bindingId});
    expect({direct:direct.ok,grant:!!h.store.getWorkspaceBinding(id),capture:!!h.store.captureWorkspaceBindingForAccess(id),display:h.store.listSessions().find(x=>x.id===id)?.workspaceRoot}).toEqual({direct:false,grant:false,capture:false,display:undefined});
  });
  it("missing catalog and dangerous id never enroll or open dialog",async()=>{
    const old=await setup(),id=old.create();await old.bind(id);
    const index=path.join(old.store.getRootDir(),"index.json");fs.writeFileSync(index,"[]");
    const h=await reopenSameSyntheticProfile(old);h.active(id);
    const missing=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"work",sessionId:id});
    const dangerous="../outside-fixture";h.active(dangerous);
    const traversal=await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"work",sessionId:dangerous});
    expect({missing:missing.ok,traversal:traversal.ok,dialogs:edge.dialog.mock.calls.length,scope:!!h.owner.scope(id),dangerousScope:!!h.owner.scope(dangerous)}).toEqual({missing:false,traversal:false,dialogs:0,scope:false,dangerousScope:false});
  });
  it.each(["mode","id","temporary"] as const)("invalid changed %s before SET does not retire previously admitted binding",async(kind)=>{
    const h=await setup(),id=h.create();await h.bind(id);const prior=h.store.getWorkspaceBinding(id)!,scope=h.owner.scope(id)!;
    const picked=await h.pick(id),file=path.join(h.store.getRootDir(),"sessions",id+".json"),index=path.join(h.store.getRootDir(),"index.json");
    const raw=JSON.parse(fs.readFileSync(file,"utf8"));
    if(kind==="mode")raw.mode="code";if(kind==="id")raw.id=(await import("node:crypto")).randomUUID();if(kind==="temporary")raw.temporary=true;
    fs.writeFileSync(file,JSON.stringify(raw));const body=fs.readFileSync(file),catalog=fs.readFileSync(index);
    const result=await h.set(id,picked);
    const evidence={kind,rejected:result.ok===false,priorRetained:h.store.getWorkspaceBinding(id)?.bindingId===prior.bindingId,scopeCurrent:scope.current(),bodySame:fs.readFileSync(file).equals(body),indexSame:fs.readFileSync(index).equals(catalog)};
    console.log("B3_RESELECT_BOUND_BODY_EVIDENCE "+JSON.stringify(evidence));
    expect(evidence).toEqual({kind,rejected:true,priorRetained:true,scopeCurrent:true,bodySame:true,indexSame:true});
  });
  it("a synchronous observer replacing the valid session body blocks the original pending SET sink",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);
    const previous=h.owner.scope(id)!,picked=await h.pick(id);
    const file=path.join(h.store.getRootDir(),"sessions",id+".json"),index=path.join(h.store.getRootDir(),"index.json");
    const catalog=fs.readFileSync(index),raw=JSON.parse(fs.readFileSync(file,"utf8"));
    raw.mode="code";
    const edited=JSON.stringify(raw);let notices=0;
    const off=h.store.onWorkspaceBindingChanged(changed=>{
      if(changed!==id)return;notices++;
      const stage=file+".fixture-edit";fs.writeFileSync(stage,edited);fs.renameSync(stage,file);
    });
    try{
      const result=await h.set(id,picked);
      expect({rejected:result.ok===false,oldRetired:!previous.current(),grant:!!h.store.getWorkspaceBinding(id),notices,bodyPreserved:fs.readFileSync(file,"utf8")===edited,catalogSame:fs.readFileSync(index).equals(catalog)}).toEqual({rejected:true,oldRetired:true,grant:false,notices:1,bodyPreserved:true,catalogSame:true});
    }finally{off();}
  });
  it("cancelled reselect preserves actual current grant and chat history remains non-workspace",async()=>{
    const h=await setup(),id=h.create();await h.bind(id);const before=h.store.getWorkspaceBinding(id)!;
    edge.dialog.mockResolvedValueOnce({canceled:true,filePaths:[]});
    expect(await h.invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"work"})).toMatchObject({ok:false,canceled:true});
    expect(h.store.getWorkspaceBinding(id)).toEqual(before);
    const chat=h.invoke(IPC.CHATS_CREATE,{mode:"chat"}).id as string;expect(h.store.getSession(chat)?.mode).toBe("chat");
    expect(h.owner.scope(chat)).toBeUndefined();expect(h.store.captureWorkspaceBindingForAccess(chat)).toBeNull();
  });
});

it("recognizes only the authenticated immediately previous binding after a verified normal restart; rebind retires it",async()=>{
 const {createWorkspaceBindingOwner,directoryKey}=await import("./workspace-binding-owner");
 const canonical=fs.realpathSync(edge.folder),key=directoryKey(canonical)!;
 let lifecycle!:Parameters<import("./workspace-binding-owner").WorkspaceRestartPort["register"]>[0];
 const owner=createWorkspaceBindingOwner({
   register(value){lifecycle=value;},
   consumeVerified:()=>[{id:"session-a",mode:"work",witness:"session-witness",root:canonical,key,label:"fixture",at:10,previousBinding:"binding-old"}],
   admitSession:()=>"session-witness",currentSession:()=>"session-witness",seal(){}
 });
 lifecycle.restoreAtStartup();
 const restored=owner.scope("session-a")!;
 expect(restored.binding!.bindingId).not.toBe("binding-old");
 expect(restored.matchesRecoveryBinding("binding-old",canonical)).toBe(true);
 expect(restored.matchesRecoveryBinding("wrong",canonical)).toBe(false);
 expect(restored.matchesRecoveryBinding("binding-old",edge.base)).toBe(false);
 const change=owner.begin("session-a")!,next=change.newBinding({workspaceRoot:canonical,displayName:"fixture",boundAt:12});
 expect(change.publish(next,{root:canonical,key})).toBe(true);
 expect(restored.matchesRecoveryBinding("binding-old",canonical)).toBe(false);
 expect(owner.scope("session-a")!.matchesRecoveryBinding("binding-old",canonical)).toBe(false);
 expect(owner.scope("session-a")!.matchesRecoveryBinding(next.bindingId!,canonical)).toBe(true);
 owner.dispose();
});

it("one host-owned continuation excludes ordinary rebind from another captured window until release, but never prevents explicit revoke",async()=>{
 const h=await setup(),id=h.create();await h.bind(id);
 const first=h.store.captureWorkspaceBindingForAccess(id,()=>true)!;
 const second=h.store.captureWorkspaceBindingForAccess(id,()=>true)!;
 const claim=first.claimRecovery()!;
 expect(claim.current()).toBe(true);
 expect(second.claimRecovery()).toBeUndefined();
 const {directoryKey}=await import("./workspace-binding-owner");
 const root=fs.realpathSync(edge.folder),key=directoryKey(root)!;
 const binding={workspaceRoot:root,displayName:"new-selection",boundAt:Date.now()};
 expect(()=>h.store.setWorkspaceBinding(id,binding,{root,key})).toThrow("AGENT_RUN_RECOVERY_BUSY");
 expect(first.directoryCurrent()).toBe(true);
 claim.release();
 expect(h.store.setWorkspaceBinding(id,binding,{root,key})?.workspaceBinding).toBeTruthy();
 expect(claim.current()).toBe(false);
 const current=h.store.captureWorkspaceBindingForAccess(id,()=>true)!,stopped=current.claimRecovery()!;
 expect(stopped.current()).toBe(true);
 expect(h.store.clearWorkspaceBinding(id)).toBeTruthy();
 expect(stopped.current()).toBe(false);
 stopped.release();
 expect(h.store.setWorkspaceBinding(id,binding,{root,key})?.workspaceBinding).toBeTruthy();
});
