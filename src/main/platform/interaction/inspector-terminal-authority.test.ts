import { EventEmitter } from "node:events";
import type { WebContents, WebFrameMain } from "electron";
import { expect, it, vi } from "vitest";
import { createInspectorTerminalAuthority } from "./inspector-terminal-authority";
import type { ActiveChatTarget } from "./active-chat-target";

class Contents extends EventEmitter {
  constructor(readonly id: number) { super(); }
  mainFrame = {url:"http://localhost:5173/react/"} as WebFrameMain;
  gone = false;
  send = vi.fn();
  isDestroyed() { return this.gone; }
  asContents() { return this as unknown as WebContents; }
  requester(frame = this.mainFrame) { return {sender:this.asContents(),senderFrame:frame}; }
}

function fixture() {
  const contents = new Contents(1);
  const other = new Contents(2);
  let host: Contents | undefined = contents;
  let mode: "chat" | "work" | "code" = "code";
  let target: ActiveChatTarget | null = {webContentsId:contents.id,rendererTargetId:"real-page",sessionId:"parent",mode};
  let active = new AbortController();
  let scope: object | undefined = {};
  let permission: object | undefined = {};
  let level: unknown = "full";
  let ready = true;
  let workspaceCurrent = true;
  let directoryCurrent = true;
  let root = "D:/authorized";
  let bindingId = "host-grant";
  let bindingRevision = 0;
  let temporary = false;
  const permissionChanges = new Set<(next: object|undefined)=>void>();
  const workspaceChanges = new Set<(sessionId:string)=>void>();
  const captureWorkspace = vi.fn((id:string, selectedMode:"work"|"code") =>
    id === target?.sessionId && selectedMode === mode
      ? {root,bindingId,current:()=>workspaceCurrent} : null);
  const startupDirectoryCurrent=vi.fn(()=>directoryCurrent);
  const captureTerminalWorkspace=vi.fn((id:string,selectedMode:"work"|"code") =>
    id===target?.sessionId&&selectedMode===mode ? {root,bindingId,current:()=>workspaceCurrent,directoryCurrent:startupDirectoryCurrent}:null);
  const getPermissionGeneration=vi.fn(()=>permission),getPermissionLevel=vi.fn(()=>level);
  const authority = createInspectorTerminalAuthority({
    getChatContents:()=>host?.asContents(),
    getActiveTarget:()=>target,
    captureActiveSignal:()=>active.signal,
    getSessionKind:id=>id===target?.sessionId ? {mode,temporary}:null,
    getStorageIdentity:()=>scope,
    getPermissionGeneration,getPermissionLevel,
    onPermissionGenerationChange(fn){permissionChanges.add(fn);return()=>{permissionChanges.delete(fn);};},
    captureWorkspace,captureTerminalWorkspace,
    isTerminalPage:url=>url==="http://localhost:5173/react/"||url==="http://localhost:5173/react/?session=parent#terminal",
    onWorkspaceBindingChanged(fn){workspaceChanges.add(fn);return()=>{workspaceChanges.delete(fn);};},
    isReady:()=>ready,
  });
  return {
    authority,contents,other,captureWorkspace,captureTerminalWorkspace,startupDirectoryCurrent,getPermissionGeneration,getPermissionLevel,permissionChanges,workspaceChanges,
    setPermission(next: unknown) {level=next;permission={};for(const fn of permissionChanges)fn(permission);},
    forgetPermission() {permission=undefined;for(const fn of permissionChanges)fn(undefined);},
    setMode(v: typeof mode) {mode=v;active.abort();active=new AbortController();if(target)target={...target,mode};},
    switchSession(id:string) {active.abort();active=new AbortController();if(target)target={...target,sessionId:id};},
    setHost(next:Contents) {host=next;},
    setRendererTargetId(id:string) {active.abort();active=new AbortController();if(target)target={...target,rendererTargetId:id};},
    setWorkspaceCurrent(v:boolean) {workspaceCurrent=v;},
    setDirectoryCurrent(v:boolean) {directoryCurrent=v;},
    setURL(url:string) {Object.assign(contents.mainFrame,{url});},
    changeWorkspace(id:string,nextRoot:string) {
      if(id===target?.sessionId){root=nextRoot;bindingId=`host-grant-${++bindingRevision}`;}
      for(const fn of workspaceChanges)fn(id);
    },
    setScope(v:object|undefined) {scope=v;},
    setReady(v:boolean) {ready=v;},
    setTemporary(v:boolean) {temporary=v;},
  };
}

it("rejects a foreign window/subframe before probing workspace; captures only the active host session and binds the exact current document", () => {
  const f = fixture();
  expect(f.authority.captureRequester(f.other.requester(),"real-page")).toBeNull();
  expect(f.authority.captureRequester(f.contents.requester({} as WebFrameMain),"real-page")).toBeNull();
  expect(f.authority.captureRequester(f.contents.requester(),"forged-page")).toBeNull();
  const requester = f.authority.captureRequester(f.contents.requester(),"real-page")!;
  expect(requester).not.toBeNull();
  expect(f.authority.captureRequester(f.contents.requester(),"real-page")?.document).toBe(requester.document);
  expect(f.authority.captureAccess(requester,"other")).toBeNull();
  expect(f.captureWorkspace).not.toHaveBeenCalled();
  const access = f.authority.captureAccess(requester,"parent")!;
  expect(access).toMatchObject({sessionId:"parent",root:"D:/authorized"});
  expect(access.current()).toBe(true);
  expect(access.signal.aborted).toBe(false);
  expect(access.documentGone.aborted).toBe(false);
  expect(f.captureWorkspace).not.toHaveBeenCalled();
  expect(f.captureTerminalWorkspace).toHaveBeenCalledExactlyOnceWith("parent","code");
  f.authority.dispose();
});

it("refuses chat, temporary and incomplete startup; a ready manual scope does not require AI permission initialization", () => {
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  f.setMode("chat");
  expect(f.authority.captureAccess(requester,"parent")).toBeNull();
  f.setMode("work");
  f.setTemporary(true);
  expect(f.authority.captureAccess(requester,"parent")).toBeNull();
  f.setTemporary(false);f.setReady(false);
  expect(f.authority.captureAccess(requester,"parent")).toBeNull();
  expect(f.captureTerminalWorkspace).not.toHaveBeenCalled();
  f.setReady(true);f.forgetPermission();
  expect(f.authority.captureAccess(requester,"parent")?.current()).toBe(true);
  expect(f.getPermissionGeneration).not.toHaveBeenCalled();
  expect(f.getPermissionLevel).not.toHaveBeenCalled();
  expect(f.authority.captureJobScope(requester,"parent")).toBeNull();
  expect(f.captureWorkspace).not.toHaveBeenCalled();
  f.authority.dispose();
});

it("AI permission ABA does not control an ordinary terminal; selected workspace change retires it synchronously", () => {
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  const first=f.authority.captureAccess(requester,"parent")!;
  f.setPermission("read-only");
  expect(first.signal.aborted).toBe(false);
  f.forgetPermission();
  expect(first.current()).toBe(true);
  f.setPermission("full");
  expect(first.current()).toBe(true);
  const next=f.authority.captureAccess(requester,"parent")!;
  f.changeWorkspace("other","D:/authorized");
  expect(next.signal.aborted).toBe(false);
  f.changeWorkspace("parent","D:/replacement");
  expect(next.signal.aborted).toBe(true);
  f.changeWorkspace("parent","D:/authorized");
  expect(next.current()).toBe(false);
  expect(first.documentGone.aborted).toBe(false);
  f.authority.dispose();
});

it("keeps an observed invalid host cell or replaced profile retired even when subsequent reads look valid", () => {
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  const first=f.authority.captureAccess(requester,"parent")!;
  f.setWorkspaceCurrent(false);
  expect(first.current()).toBe(false);
  expect(first.signal.aborted).toBe(true);
  f.setWorkspaceCurrent(true);
  expect(first.current()).toBe(false);
  const next=f.authority.captureAccess(requester,"parent")!;
  f.setScope({});
  expect(next.current()).toBe(false);
  expect(next.signal.aborted).toBe(true);
  f.authority.dispose();
});

it("a host session/mode change retires access but does not claim the old document was cleared", () => {
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  const access=f.authority.captureAccess(requester,"parent")!;
  f.switchSession("second");
  expect(access.signal.aborted).toBe(true);
  expect(access.documentGone.aborted).toBe(false);
  expect(f.authority.captureRequester(f.contents.requester(),"real-page")?.document).toBe(requester.document);
  expect(f.authority.isCurrentRequester(requester)).toBe(true);
  f.switchSession("parent");
  expect(access.current()).toBe(false);
  f.authority.dispose();
});

it("does not treat subframe or same-document navigation as disappearance; real navigation revokes before actual new document load", () => {
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  const access=f.authority.captureAccess(requester,"parent")!;
  f.contents.emit("did-start-navigation",{isMainFrame:false,isSameDocument:false});
  f.contents.emit("did-start-navigation",{isMainFrame:true,isSameDocument:true});
  expect(access.current()).toBe(true);
  f.contents.emit("did-start-navigation",{isMainFrame:true,isSameDocument:false});
  expect(access.signal.aborted).toBe(true);
  expect(access.documentGone.aborted).toBe(false);
  expect(f.authority.isCurrentRequester(requester)).toBe(true);
  f.contents.emit("did-frame-navigate",{},"",200,"",true);
  expect(access.documentGone.aborted).toBe(false);
  expect(f.authority.isCurrentRequester(requester)).toBe(false);
  f.contents.mainFrame={} as WebFrameMain;
  expect(f.authority.captureRequester(f.contents.requester(),"real-page")).toBeNull();
  f.contents.emit("did-finish-load");
  expect(access.documentGone.aborted).toBe(true);
  f.setRendererTargetId("replacement-page");
  expect(f.authority.captureRequester(f.contents.requester(),"real-page")).toBeNull();
  const replacement=f.authority.captureRequester(f.contents.requester(),"replacement-page")!;
  expect(replacement.document).not.toBe(requester.document);
  expect(f.authority.isCurrentRequester(requester)).toBe(false);
  f.authority.dispose();
});

it("renderer crash alone revokes, true destruction proves document disappearance; no per-capture host listeners", () => {
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  const first=f.authority.captureAccess(requester,"parent")!;
  const second=f.authority.captureAccess(requester,"parent")!;
  expect(f.contents.listenerCount("did-start-navigation")).toBe(1);
  expect(f.permissionChanges.size).toBe(1);
  expect(f.workspaceChanges.size).toBe(1);
  f.contents.emit("render-process-gone",{}, {});
  expect(first.signal.aborted).toBe(true);
  expect(second.signal.aborted).toBe(true);
  expect(first.documentGone.aborted).toBe(false);
  f.contents.gone=true;
  f.contents.emit("destroyed");
  expect(first.documentGone.aborted).toBe(true);
  expect(second.documentGone.aborted).toBe(true);
  expect(f.contents.listenerCount("did-start-navigation")).toBe(0);
  f.authority.dispose();
  expect(f.permissionChanges.size).toBe(0);
  expect(f.workspaceChanges.size).toBe(0);
});

it("does not mint a new document using any actually retired page key even across multiple replacements", () => {
  const f=fixture();
  const replace = () => {
    f.contents.emit("did-start-navigation",{isMainFrame:true,isSameDocument:false});
    f.contents.emit("did-frame-navigate",{},"",200,"",true);
    f.contents.mainFrame={} as WebFrameMain;
    f.contents.emit("did-finish-load");
  };
  const original=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  expect(f.authority.documentSignal(original)).toBe(f.authority.documentSignal(original));
  replace();
  expect(f.authority.documentSignal(original)).toBeUndefined();
  f.setRendererTargetId("next-page");
  expect(f.authority.captureRequester(f.contents.requester(),"next-page")).not.toBeNull();
  replace();
  f.setRendererTargetId("real-page");
  expect(f.authority.captureRequester(f.contents.requester(),"real-page")).toBeNull();
  f.setRendererTargetId("fresh-page");
  expect(f.authority.captureRequester(f.contents.requester(),"fresh-page")).not.toBeNull();
  f.authority.dispose();
});

it("cleans a partially attached document watcher on registration failure before allowing a fresh capture", () => {
  const f=fixture();
  const on=f.contents.on.bind(f.contents);
  const attach=vi.spyOn(f.contents,"on").mockImplementation((event,listener) => {
    if (event === "did-frame-navigate") throw new Error("attach unavailable");
    return on(event,listener);
  });
  try {
    expect(f.authority.captureRequester(f.contents.requester(),"real-page")).toBeNull();
    expect(f.contents.listenerCount("did-start-navigation")).toBe(0);
  } finally {
    attach.mockRestore();
  }
  expect(f.authority.captureRequester(f.contents.requester(),"real-page")).not.toBeNull();
  expect(f.contents.listenerCount("did-start-navigation")).toBe(1);
  f.authority.dispose();
});


it.each(["read-only","per-action","full"])("admits own existing job metadata/stop and independently confirms manual terminal scope at %s", level=>{
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  f.setPermission(level);
  const job=f.authority.captureJobScope(requester,"parent");
  expect(job).toMatchObject({sessionId:"parent",root:"D:/authorized",bindingId:"host-grant"});
  expect(job?.current()).toBe(true);
  expect(job?.storageIdentity).toBeTruthy();
  expect(f.authority.captureAccess(requester,"parent")?.current()).toBe(true);
  f.authority.dispose();
});

it("fresh job scope remains usable after a known downgrade for the same binding, but retired captures and same-root rebinding cannot revive", () => {
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  const first=f.authority.captureJobScope(requester,"parent")!;
  f.setPermission("read-only");
  expect(first.signal.aborted).toBe(true);
  expect(first.current()).toBe(false);
  const downgraded=f.authority.captureJobScope(requester,"parent")!;
  expect(downgraded.current()).toBe(true);
  expect(downgraded.bindingId).toBe(first.bindingId);
  expect(downgraded.storageIdentity).toBe(first.storageIdentity);
  f.changeWorkspace("parent","D:/authorized");
  expect(downgraded.signal.aborted).toBe(true);
  expect(downgraded.current()).toBe(false);
  const rebound=f.authority.captureJobScope(requester,"parent")!;
  expect(rebound.bindingId).not.toBe(first.bindingId);
  expect(rebound.root).toBe(first.root);
  f.forgetPermission();
  expect(rebound.signal.aborted).toBe(true);
  expect(f.authority.captureJobScope(requester,"parent")).toBeNull();
  f.authority.dispose();
});

it("rejects unrelated, temporary, Chat and retired-profile job scope without workspace access", () => {
  const f=fixture();
  const requester=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  expect(f.authority.captureJobScope(requester,"other")).toBeNull();
  f.setMode("chat");
  expect(f.authority.captureJobScope(requester,"parent")).toBeNull();
  f.setMode("work"); f.setTemporary(true);
  expect(f.authority.captureJobScope(requester,"parent")).toBeNull();
  expect(f.captureWorkspace).not.toHaveBeenCalled();
  f.setTemporary(false);
  const valid=f.authority.captureJobScope(requester,"parent")!;
  f.setScope({});
  expect(valid.current()).toBe(false);
  expect(valid.signal.aborted).toBe(true);
  f.authority.dispose();
});

it("terminal-only requester refuses foreign, subframe, stale page and wrong entry while shared job/Side requester remains unchanged",()=>{
  const f=fixture();
  expect(typeof f.authority.captureTerminalRequester).toBe("function");
  expect(f.authority.captureTerminalRequester(f.other.requester(),"real-page")).toBeNull();
  expect(f.authority.captureTerminalRequester(f.contents.requester({url:"http://localhost:5173/react/"} as WebFrameMain),"real-page")).toBeNull();
  f.setURL("http://localhost:5173/settings/");
  expect(f.authority.captureTerminalRequester(f.contents.requester(),"real-page")).toBeNull();
  const shared=f.authority.captureRequester(f.contents.requester(),"real-page")!;
  expect(shared).toBeTruthy();
  expect(f.authority.captureAccess(shared,"parent")).toBeNull();
  expect(f.captureTerminalWorkspace).not.toHaveBeenCalled();
  expect(f.authority.captureJobScope(shared,"parent")?.current()).toBe(true);
  // A document first observed at another entry cannot claim terminal identity
  // by moving its same-document URL back to the expected string.
  f.setURL("http://localhost:5173/react/?session=parent#terminal");
  expect(f.authority.captureTerminalRequester(f.contents.requester(),"real-page")).toBeNull();
  f.authority.dispose();

  const live=fixture();
  live.setURL("http://localhost:5173/react/?session=parent#terminal");
  expect(live.authority.captureTerminalRequester(live.contents.requester(),"stale-page")).toBeNull();
  const request=live.authority.captureTerminalRequester(live.contents.requester(),"real-page")!;
  const access=live.authority.captureAccess(request,"parent")!;
  expect(access.current()).toBe(true);
  live.setURL("http://localhost:5173/react/");
  expect(live.authority.captureTerminalRequester(live.other.requester(),"real-page")).toBeNull();
  expect(live.authority.captureTerminalRequester(live.contents.requester({url:"https://example.invalid/"} as WebFrameMain),"real-page")).toBeNull();
  expect(live.authority.captureTerminalRequester(live.contents.requester(),"wrong-key")).toBeNull();
  expect(access.signal.aborted).toBe(false);expect(access.current()).toBe(true);
  live.setURL("https://example.invalid/react/");
  expect(live.authority.captureTerminalRequester(live.contents.requester(),"real-page")).toBeNull();
  expect(access.signal.aborted).toBe(true);
  expect(live.authority.terminalContentsFor(request)).toBeUndefined();
  expect(live.authority.contentsFor(request)).toBe(live.contents.asContents());
  live.setURL("http://localhost:5173/react/");
  expect(access.current()).toBe(false);
  expect(live.authority.captureTerminalRequester(live.contents.requester(),"real-page")).toBeNull();
  live.authority.dispose();
});

it("manual scope has distinct startup directory verifier and runtime logical lease; observed startup loss sticks but plain I/O does not probe",()=>{
  const f=fixture();
  const request=f.authority.captureTerminalRequester(f.contents.requester(),"real-page")!;
  const access=f.authority.captureAccess(request,"parent")!;
  expect(f.startupDirectoryCurrent).not.toHaveBeenCalled();
  f.setDirectoryCurrent(false);
  for(let i=0;i<100;i++)expect(access.current()).toBe(true);
  expect(f.startupDirectoryCurrent).not.toHaveBeenCalled();
  expect(access.startupDirectoryCurrent()).toBe(false);
  expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(1);
  expect(access.signal.aborted).toBe(true);
  f.setDirectoryCurrent(true);
  expect(access.current()).toBe(false);expect(access.startupDirectoryCurrent()).toBe(false);
  expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(1);
  f.authority.dispose();
});
