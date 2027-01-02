import { EventEmitter } from "node:events";
import fs from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IPC } from "../../shared/ipc-channels";

const fixtureState = vi.hoisted(() => ({ root:"", dataRoot:"", modal:vi.fn() }));
vi.mock("electron", () => ({ app:{getPath:()=>fixtureState.dataRoot, getAppPath:()=>fixtureState.root, isPackaged:false}, shell:{openPath:vi.fn()}, dialog:{showMessageBox:fixtureState.modal} }));
vi.mock("../features/chat/agui-bridge", () => ({findActiveConversationForRun:()=>undefined}));

const modelFixture = (id:string, model:string) => ({id,provider:"Custom",baseUrl:"http://localhost:9/v1",model,apiKey:"",explicitTransport:"openai" as const});
beforeEach(()=>{
  vi.resetModules(); fixtureState.root=fs.mkdtempSync(join(tmpdir(),"inspect-backends-doc-"));
  fixtureState.dataRoot=fixtureState.root; fixtureState.modal.mockReset();
});
afterEach(()=>{
  vi.restoreAllMocks();
  const temp=fs.realpathSync(tmpdir());const target=fs.realpathSync(fixtureState.root);
  expect(relative(temp,target)).toMatch(/^inspect-backends-doc-[A-Za-z0-9]+$/);
  fs.rmSync(target,{recursive:true,force:true});
});

it("opens a workspace-bound ordinary side chat for both fixed model bindings and connection defaults from the actual saved catalog", async () => {
  const {initializeStorageContext}=await import("../base/storage/storage-context");
  const {resolveRuntimeProfile}=await import("../base/identity/runtime-profile");
  const context=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+fixtureState.root],
    isPackaged:false,env:{},productionAppData:join(fixtureState.root,"..","unopened-inspector-production")}));
  fixtureState.dataRoot=context.dataRoot;
  const connection={...modelFixture("fixture-connection","flash"),availableModels:["flash","pro"]};
  fs.mkdirSync(context.dataRoot,{recursive:true});
  fs.writeFileSync(join(context.dataRoot,"model-settings.json"),JSON.stringify({schemaVersion:2,modelProfiles:[connection],defaultModelProfileId:connection.id}));
  const models=await import("../model/config/model-settings");
  const {modelChoiceRows}=await import("../model/config/model-catalog");
  const choices=modelChoiceRows(models.loadModelSettings().modelProfiles??[]);
  const flash=choices.find(row=>row.profile.model==="flash")!.bindingId;
  const pro=choices.find(row=>row.profile.model==="pro")!.bindingId;
  expect(flash).not.toBe(connection.id);expect(pro).not.toBe(connection.id);expect(pro).not.toBe(flash);
  const store=await import("../features/sessions/chats-store");
  const {createWorkspaceBindingOwner,directoryKey}=await import("../features/sessions/workspace-binding-owner");
  const owner=createWorkspaceBindingOwner();store.initialize(owner);
  const primary=store.createSession({mode:"work"},owner);
  const chosen=join(fixtureState.root,"fixture-workspace");fs.mkdirSync(chosen);
  const root=fs.realpathSync(chosen),directory=directoryKey(root)!;
  const bound=store.setWorkspaceBinding(primary.id,{workspaceRoot:root,displayName:"fixture",boundAt:1},{root,key:directory});
  const bindingId=bound?.workspaceBinding?.bindingId;expect(bindingId).toBeTruthy();
  const {activeChatTargetRegistry:targets}=await import("../platform/interaction/active-chat-target");
  const {createIpcScope}=await import("../base/ipc/ipc-scope");
  const {createInteractiveExecutionExclusion}=await import("../base/lifecycle/interactive-execution-exclusion");
  const {registerInspectorBackends}=await import("./inspector-backends");
  const sender=Object.assign(new EventEmitter(),{id:88,mainFrame:{},isDestroyed:()=>false,send:vi.fn()});
  const pageKey="model-selection-document",caller={sender,senderFrame:sender.mainFrame};
  targets.setActive({sender:sender as never,sessionId:primary.id,mode:"work",rendererTargetId:pageKey});
  const routes=new Map<string,(...args:any[])=>unknown>();
  const ipc=createIpcScope({handle:(channel,fn)=>routes.set(channel,fn),removeHandler:channel=>routes.delete(channel),on(){},removeListener(){}});
  const gate=createInteractiveExecutionExclusion(),sideIngress={startSide:vi.fn()};
  const installed=registerInspectorBackends({ipc,getChatWindow:()=>({webContents:sender,isDestroyed:()=>false}) as never,isReady:()=>true,
    tryAcquireTerminalExclusion:()=>gate.tryAcquire("terminal"),sideIngress});
  const invoke=(channel:string,payload:unknown)=>Promise.resolve().then(()=>routes.get(channel)!(caller,pageKey,payload,...(channel===IPC.SIDE_CHAT_OPEN?[bindingId]:[])));
  try {
    for(const kind of ["connection-default","fixed-flash","fixed-pro","unset"] as const){
      models.saveModelProfile({...connection});
      const explicit=kind==="fixed-flash"?flash:kind==="fixed-pro"?pro:kind==="connection-default"?connection.id:undefined;
      const expected=explicit??connection.id;
      store.setSessionModelProfile(primary.id,explicit);
      const opened=await invoke(IPC.SIDE_CHAT_OPEN,primary.id).catch(cause=>{throw new Error("Opening "+kind+" failed",{cause});}) as import("../../shared/side-chat").SideSnapshot;
      expect(opened).toMatchObject({phase:"idle",controls:{modelProfileId:expected,mode:"work",workspaceBound:true},messages:[],nextIntentId:expect.any(String)});
      expect(store.listSessions().map(s=>s.id)).toEqual([primary.id]);
      expect(await invoke(IPC.SIDE_CHAT_CLOSE,{sideId:opened.sideId,generation:opened.generation})).toEqual({ok:true});
      // The explicit binding never drifts when the connection default changes.
      models.saveModelProfile({...connection,model:"pro"});
      const next=await invoke(IPC.SIDE_CHAT_OPEN,primary.id) as import("../../shared/side-chat").SideSnapshot;
      expect(next.controls.modelProfileId).toBe(expected);
      expect(models.getCachedSavedModelProfile(expected)?.model).toBe(kind==="fixed-flash"?"flash":"pro");
      expect(await invoke(IPC.SIDE_CHAT_CLOSE,{sideId:next.sideId,generation:next.generation})).toEqual({ok:true});
    }
    // An unset parent uses a global pinned default without becoming an
    // explicit selection itself. The side may select its own saved model.
    store.setSessionModelProfile(primary.id,undefined);
    models.saveModelSettings({defaultModelProfileId:flash});
    const pinnedDefault=await invoke(IPC.SIDE_CHAT_OPEN,primary.id) as import("../../shared/side-chat").SideSnapshot;
    expect(pinnedDefault.controls.modelProfileId).toBe(flash);
    const pinnedKey={sideId:pinnedDefault.sideId,generation:pinnedDefault.generation};
    const independentlySelected=await invoke(IPC.SIDE_CHAT_CONFIGURE,{...pinnedKey,modelProfileId:pro}) as import("../../shared/side-chat").SideSnapshot;
    expect(independentlySelected.controls.modelProfileId).toBe(pro);
    expect(store.getSession(primary.id)?.modelProfileId).toBeUndefined();
    expect(await invoke(IPC.SIDE_CHAT_CLOSE,pinnedKey)).toEqual({ok:true});
    // The catalog is authoritative; removing a concrete selected model
    // means the same selection is unavailable, never implicitly defaulted.
    store.setSessionModelProfile(primary.id,flash);
    models.saveModelProfile({...connection,model:"pro",availableModels:["pro"]});
    expect(models.getCachedSavedModelProfile(flash)).toBeUndefined();
    await expect(invoke(IPC.SIDE_CHAT_OPEN,primary.id)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(store.getSession(primary.id)?.modelProfileId).toBe(flash);
    store.setSessionModelProfile(primary.id,undefined);
    await expect(invoke(IPC.SIDE_CHAT_OPEN,primary.id)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(sideIngress.startSide).not.toHaveBeenCalled();
  } finally {await installed.dispose();ipc.dispose();targets.dispose();}
});
