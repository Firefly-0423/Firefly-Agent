import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import type { WebContents } from "electron";
import { IPC } from "../../../shared/ipc-channels";

const edge=vi.hoisted(()=>({base:"",profile:"",root:"",window:undefined as any,contents:undefined as any,
  handlers:new Map<string,(event:any,input?:any)=>any>(),pick:vi.fn(),confirm:vi.fn(),level:"full" as "full"|"read-only"|"per-action"}));
vi.mock("electron",()=>({app:{getPath:()=>edge.profile},BrowserWindow:{getAllWindows:()=>[],fromWebContents:(w:unknown)=>w===edge.contents?edge.window:null},
  ipcMain:{handle:(id:string,handler:(event:any,input?:any)=>any)=>edge.handlers.set(id,handler)},dialog:{showOpenDialog:edge.pick,showMessageBox:edge.confirm},shell:{}}));
vi.mock("../../platform/permission/permission",async original=>({...await original<typeof import("../../platform/permission/permission")>(),getCurrentLevel:()=>edge.level}));
beforeEach(async()=>{
  vi.resetModules();edge.handlers.clear();edge.pick.mockReset();edge.confirm.mockReset();edge.confirm.mockResolvedValue({response:1});edge.level="full";
  edge.base=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-review-owner-"));
  edge.root=path.join(edge.base,"selected");fs.mkdirSync(edge.root);
  const isolate=path.join(edge.base,"profile"),standard=path.join(edge.base,"unused-production");fs.mkdirSync(isolate);fs.mkdirSync(standard);
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  edge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+isolate],env:{},isPackaged:false,productionAppData:standard})).dataRoot;
  vi.stubGlobal("fetch",vi.fn(async()=>{throw Error("Offline restore fixture");}));
});
afterEach(()=>{
  expect(fetch).not.toHaveBeenCalled();vi.unstubAllGlobals();vi.restoreAllMocks();
  fs.rmSync(edge.base,{recursive:true,force:true});
});
async function setup(){
  const contents=Object.assign(new EventEmitter(),{id:808,mainFrame:{},isDestroyed:()=>false});
  edge.contents=contents;edge.window={webContents:contents,isDestroyed:()=>false};
  const event={sender:contents,senderFrame:contents.mainFrame};
  const store=await import("./chats-store"),{registerChatsIpc}=await import("./chats-ipc");
  const {createWorkspaceBindingOwner}=await import("./workspace-binding-owner");
  const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
  const owner=createWorkspaceBindingOwner();
  registerChatsIpc(undefined,{workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
  const invoke=(channel:string,payload?:unknown,notice=event)=>edge.handlers.get(channel)!(notice,payload);
  const id=invoke(IPC.CHATS_CREATE,{mode:"code"}).id as string;
  const active=()=>targets.setActive({sender:contents as unknown as WebContents,mode:"code",sessionId:id,rendererTargetId:"review-page"});
  const bind=async()=>{
    active();edge.pick.mockResolvedValueOnce({canceled:false,filePaths:[edge.root]});
    const choice=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"code"});
    expect(choice).toMatchObject({ok:true,selectionRef:expect.any(String)});
    const result=await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:choice.path,selectionRef:choice.selectionRef});
    expect(result).toMatchObject({ok:true});return store.getWorkspaceBinding(id)!;
  };
  await bind();
  const {getRunReviewTracker}=await import("../../agent/review/run-review-tracker");
  const {getAgentRunStore}=await import("../../agent/loop/run-store");
  const tracker=getRunReviewTracker(edge.profile),runs=getAgentRunStore(edge.profile);
  function capture(runId:string,file:string,before:string,after:string){
    fs.writeFileSync(file,before);
    tracker.captureBefore(runId,file,path.relative(edge.root,file),undefined,{userQuery:"Synthetic confirmed prior edit",conversationId:id,runId,mode:"code",resolvedWorkspaceRoot:edge.root,fileAccessLevel:"full"});
    fs.writeFileSync(file,after);
  }
  function historical(runId:string,files:Array<{file:string;before:string;after:string}>,finalize=true){
    runs.create({runId,conversationId:id,messages:[],request:{workspaceRoot:edge.root,mode:"code",toolSchemaFingerprint:"fixture",promptFingerprint:"fixture",contextWindowTokens:128000,model:"offline",provider:"fixture"}});
    for(const file of files)capture(runId,file.file,file.before,file.after);
    const terminal=runs.markTerminal(runId,"completed");
    return finalize?tracker.finalizeReview(runId,terminal.createdAt,"completed"):null;
  }
  return {id,store,owner,invoke,active,bind,tracker,runs,event,historical,capture};
}
const changed=(name="note.txt")=>({file:path.join(edge.root,name),before:"Original synthetic bytes\n",after:"Changed synthetic bytes\n"});
function gate(){let release!:()=>void,reached!:()=>void;const waiting=new Promise<void>(resolve=>{release=resolve;}),arrived=new Promise<void>(resolve=>{reached=resolve;});return {release,arrived,wait:()=>{reached();return waiting;}};}

describe("registered historical review IPC consumes only a fresh explicit workspace operation",()=>{
  it("a saved historical snapshot remains visible after revocation but restore cannot write without a grant",async()=>{
    const f=await setup(),note=changed(),snapshot=f.historical("cold-review",[note]);expect(snapshot?.files.length).toBe(1);
    f.store.clearWorkspaceBinding(f.id);expect(f.store.getWorkspaceBinding(f.id)).toBeUndefined();
    expect(await f.invoke(IPC.REVIEW_GET,"cold-review")).toEqual(snapshot);
    const outcome=await f.invoke(IPC.REVIEW_RESTORE,"cold-review");
    expect(outcome.ok).toBe(false);expect(fs.readFileSync(note.file,"utf8")).toBe(note.after);
    expect(edge.confirm).not.toHaveBeenCalled();
  });
  it("a terminal old journal with no stored snapshot cannot lazily read present workspace files until reselected",async()=>{
    const f=await setup(),note=changed();f.historical("lazy-review",[note],false);
    expect(f.tracker.loadReview("lazy-review")).toBeNull();
    f.store.clearWorkspaceBinding(f.id);fs.writeFileSync(note.file,"Current only sentinel, not an archived observation");
    const result=await f.invoke(IPC.REVIEW_GET,"lazy-review");
    expect(result).toBeNull();expect(f.tracker.loadReview("lazy-review")).toBeNull();
  });
  it("a new explicit authorized operation can restore a former run after reselecting the same project, with exactly one native confirmation",async()=>{
    const f=await setup(),note=changed();f.historical("fresh-review",[note]);
    const original=f.store.getWorkspaceBinding(f.id)!;f.store.clearWorkspaceBinding(f.id);
    const current=await f.bind();expect(current.bindingId).not.toBe(original.bindingId);
    const result=await f.invoke(IPC.REVIEW_RESTORE,"fresh-review");
    expect(result).toMatchObject({ok:true,restored:1});
    expect(fs.readFileSync(note.file,"utf8")).toBe(note.before);
    expect(edge.confirm).toHaveBeenCalledTimes(1);
  });
  it("a foreign child frame or current read-only permission cannot restore a live binding",async()=>{
    const f=await setup(),note=changed();f.historical("wrong-review",[note]);
    const foreign=await f.invoke(IPC.REVIEW_RESTORE,"wrong-review",{...f.event,senderFrame:{}});
    const foreignBytes=fs.readFileSync(note.file,"utf8");
    fs.writeFileSync(note.file,note.after);edge.level="read-only";
    const readOnly=await f.invoke(IPC.REVIEW_RESTORE,"wrong-review");
    expect({foreign:foreign.ok,foreignBytes,readOnly:readOnly.ok,after:fs.readFileSync(note.file,"utf8")}).toEqual({foreign:false,foreignBytes:note.after,readOnly:false,after:note.after});
    expect(edge.confirm).not.toHaveBeenCalled();
  });
  it("a mixed journal with one outside target does not restore even the otherwise valid target",async()=>{
    const f=await setup(),note=changed(),outside=path.join(edge.base,"outside.txt");
    const other={file:outside,before:"outside baseline",after:"outside present"};
    f.historical("mixed-review",[note,other]);
    const result=await f.invoke(IPC.REVIEW_RESTORE,"mixed-review");
    expect({ok:result.ok,inside:fs.readFileSync(note.file,"utf8"),outside:fs.readFileSync(outside,"utf8")}).toEqual({ok:false,inside:note.after,outside:other.after});
    expect(edge.confirm).not.toHaveBeenCalled();
  });
  it("a real confirmation paused across same-root new selection does not commit the old operation",async()=>{
    vi.spyOn(Date,"now").mockReturnValue(1900000000000);const f=await setup(),note=changed();f.historical("late-review",[note]);const g=gate(),original=f.store.getWorkspaceBinding(f.id)!;
    edge.confirm.mockImplementationOnce(async()=>{await g.wait();return {response:1};});
    try{
      const pending=Promise.resolve(f.invoke(IPC.REVIEW_RESTORE,"late-review"));
      const paused=await Promise.race([g.arrived.then(()=>true),pending.then(()=>false)]);
      if(paused){const newer=await f.bind();expect(newer.boundAt).toBe(original.boundAt);expect(newer.bindingId).not.toBe(original.bindingId);g.release();}
      const result=await pending;
      expect({paused,ok:result.ok,bytes:fs.readFileSync(note.file,"utf8")}).toEqual({paused:true,ok:false,bytes:note.after});
      expect(edge.confirm).toHaveBeenCalledTimes(1);
    }finally{g.release();}
  });
});

describe("review target and native confirmation boundaries",()=>{
  it.each(["content","parent"] as const)("rejects a changed %s after the native confirmation begins",async change=>{
    const f=await setup(),parent=path.join(edge.root,"notes");fs.mkdirSync(parent);
    const note={...changed(),file:path.join(parent,"note.txt")};
    f.historical("changed-during-confirm",[note]);const g=gate();
    edge.confirm.mockImplementationOnce(async()=>{await g.wait();return {response:1};});
    try{
      const pending=Promise.resolve(f.invoke(IPC.REVIEW_RESTORE,"changed-during-confirm"));
      const paused=await Promise.race([g.arrived.then(()=>true),pending.then(()=>false)]);
      if(paused){
        if(change==="parent"){fs.renameSync(parent,parent+"-original");fs.mkdirSync(parent);}
        fs.writeFileSync(note.file,"New synthetic user content");
        g.release();
      }
      const result=await pending;
      expect({paused,ok:result.ok,bytes:fs.readFileSync(note.file,"utf8")}).toEqual({paused:true,ok:false,bytes:"New synthetic user content"});
      expect(edge.confirm).toHaveBeenCalledTimes(1);
    }finally{g.release();}
  });
  it("preflights real journal rename endpoints before touching the valid source",async()=>{
    const f=await setup(),source=changed(),outside=path.join(edge.base,"moved-outside.txt");
    f.historical("outside-rename",[source],false);
    fs.renameSync(source.file,outside);
    f.tracker.recordRename("outside-rename",source.file,outside);
    const result=await f.invoke(IPC.REVIEW_RESTORE,"outside-rename");
    expect({ok:result.ok,sourceExists:fs.existsSync(source.file),outsideExists:fs.existsSync(outside),outside:fs.existsSync(outside)?fs.readFileSync(outside,"utf8"):null}).toEqual({ok:false,sourceExists:false,outsideExists:true,outside:source.after});
    expect(edge.confirm).not.toHaveBeenCalled();
  });
  it("foreign frame cannot get saved snapshot or trigger a live lazy file read",async()=>{
    const f=await setup(),note=changed();
    f.historical("saved-foreign",[note]);
    f.historical("lazy-foreign",[note],false);
    const foreign={...f.event,senderFrame:{}};
    const read=vi.spyOn(fs,"readFileSync"),observed=vi.spyOn(f.tracker as any,"readFileSafe"),meta=vi.spyOn(f.tracker as any,"computeFileMeta");
    try{
      const saved=await f.invoke(IPC.REVIEW_GET,"saved-foreign",foreign);
      const lazy=await f.invoke(IPC.REVIEW_GET,"lazy-foreign",foreign);
      const reads=read.mock.calls.filter(([file])=>typeof file==="string"&&path.resolve(file)===path.resolve(note.file)).length;
      expect({saved,lazy,reads,observed:observed.mock.calls.length,meta:meta.mock.calls.length}).toEqual({saved:null,lazy:null,reads:0,observed:0,meta:0});
    }finally{read.mockRestore();observed.mockRestore();meta.mockRestore();}
  });
});

it("a journal and baseline changed after final matching inspection cannot redirect confirmed restore",async()=>{
  const f=await setup(),note=changed(),other=path.join(edge.root,"unconfirmed.txt");
  fs.writeFileSync(other,"Unconfirmed synthetic file");
  f.historical("frozen-operations",[note]);
  const {createHash}=await import("node:crypto"),digest=createHash("sha256").update(note.file).digest("hex");
  const before=path.join(edge.profile,"firefly-runs","reviews","frozen-operations","before",digest);
  const nativePrepare=f.tracker.prepareRestore.bind(f.tracker);
  let reached=false,calls=0;
  const hook=vi.spyOn(f.tracker,"prepareRestore").mockImplementation((runId,root,current)=>nativePrepare(runId,root,()=>{
    const valid=current();
    if(valid&&++calls===4){
      reached=true;
      f.tracker.recordRename(runId,note.file,other);
      fs.writeFileSync(before,"Unconfirmed modified journal baseline");
    }
    return valid;
  }));
  try{
    const result=await f.invoke(IPC.REVIEW_RESTORE,"frozen-operations");
    expect(reached).toBe(true);expect(edge.confirm).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(other,"utf8")).toBe("Unconfirmed synthetic file");
    expect(fs.readFileSync(note.file,"utf8")).toBe(note.before);
    expect(result.ok).toBe(true);
  }finally{hook.mockRestore();}
});
