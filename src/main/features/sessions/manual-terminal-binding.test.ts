import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach,beforeEach,expect,it,vi } from "vitest";

const fixture=vi.hoisted(()=>({base:"",dataRoot:"",folder:""}));
vi.mock("electron",()=>({app:{getPath:()=>fixture.dataRoot},shell:{openPath:vi.fn()}}));
beforeEach(async()=>{
  vi.resetModules();
  fixture.base=fs.mkdtempSync(path.join(tmpdir(),"firefly-manual-terminal-cell-"));
  const profile=path.join(fixture.base,"profile"), production=path.join(fixture.base,"unopened-production");
  fixture.folder=path.join(fixture.base,"chosen");fs.mkdirSync(profile);fs.mkdirSync(production);fs.mkdirSync(fixture.folder);
  const {resolveRuntimeProfile}=await import("../../base/identity/runtime-profile");
  const {initializeStorageContext}=await import("../../base/storage/storage-context");
  fixture.dataRoot=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+profile],
    env:{},isPackaged:false,productionAppData:production})).dataRoot;
});
afterEach(()=>{
  vi.restoreAllMocks();
  const base=fs.realpathSync(fixture.base),temp=fs.realpathSync(tmpdir());
  expect(path.relative(temp,base)).toMatch(/^firefly-manual-terminal-cell-[A-Za-z0-9]+$/);
  fs.rmSync(base,{recursive:true,force:true});
});

async function setup() {
  const store=await import("./chats-store");
  const {createWorkspaceBindingOwner,directoryKey}=await import("./workspace-binding-owner");
  const owner=createWorkspaceBindingOwner();store.initialize(owner);
  const session=store.createSession({mode:"work"},owner);
  const bind=()=>{
    const root=fs.realpathSync(fixture.folder),key=directoryKey(root)!;
    expect(key).toBeTruthy();
    expect(store.setWorkspaceBinding(session.id,{workspaceRoot:root,displayName:"chosen",boundAt:1},{root,key})).not.toBeNull();
    return root;
  };
  return {store,owner,session,bind};
}

it("rejects a legacy projection rather than accidentally using the old session JSON workspace for a manual terminal",async()=>{
  const store=await import("./chats-store");store.initialize();
  const session=store.createSession({mode:"work"});
  store.setWorkspaceBinding(session.id,{workspaceRoot:fixture.folder,displayName:"legacy",boundAt:1});
  expect(typeof store.captureWorkspaceBindingForTerminal).toBe("function");
  expect(store.captureWorkspaceBindingForTerminal(session.id,"work")).toBeNull();
});

it("captures the real bound cell and its logical lifetime without a filesystem probe",async()=>{
  const {store,owner,session,bind}=await setup();
  expect(typeof store.captureWorkspaceBindingForTerminal).toBe("function");
  expect(store.captureWorkspaceBindingForTerminal(session.id,"work")).toBeNull();
  const root=bind();
  expect(store.captureWorkspaceBindingForTerminal(session.id,"code")).toBeNull();
  expect(store.captureWorkspaceBindingForTerminal(session.id,"chat")).toBeNull();
  expect(store.captureWorkspaceBindingForTerminal("foreign","work")).toBeNull();
  const physical=vi.spyOn(fs,"realpathSync"),stat=vi.spyOn(fs,"statSync"),lstat=vi.spyOn(fs,"lstatSync"),read=vi.spyOn(fs,"readFileSync");
  const captured=store.captureWorkspaceBindingForTerminal(session.id,"work")!;
  expect(captured.binding).toBe(owner.scope(session.id)!.binding);
  expect(captured.binding.workspaceRoot).toBe(root);
  expect(captured.binding.bindingId).toBeTruthy();
  for(let n=0;n<100;n++)expect(captured.current()).toBe(true);
  expect(physical).not.toHaveBeenCalled();expect(stat).not.toHaveBeenCalled();
  expect(lstat).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled();
  expect(captured.directoryCurrent()).toBe(true);
  expect(physical).toHaveBeenCalledTimes(1);expect(stat).toHaveBeenCalledTimes(1);
  owner.dispose();
  expect(captured.current()).toBe(false);
});

it("unobserved external replacement does not alter logical capture, observed proof loss permanently retires; fresh same-root binding is distinct",async()=>{
  const {store,session,bind}=await setup();bind();
  expect(typeof store.captureWorkspaceBindingForTerminal).toBe("function");
  const first=store.captureWorkspaceBindingForTerminal(session.id,"work")!;
  const changed=vi.fn();
  const dispose=store.onWorkspaceBindingChanged(changed);
  const backup=path.join(fixture.base,"saved-original");
  fs.renameSync(fixture.folder,backup);fs.mkdirSync(fixture.folder);
  expect(first.current()).toBe(true);
  expect(changed).not.toHaveBeenCalled();
  expect(first.directoryCurrent()).toBe(false);
  expect(changed).toHaveBeenCalledWith(session.id);
  fs.rmdirSync(fixture.folder);fs.renameSync(backup,fixture.folder);
  expect(first.current()).toBe(false);
  expect(first.directoryCurrent()).toBe(false);
  expect(store.captureWorkspaceBindingForTerminal(session.id,"work")).toBeNull();
  bind();
  const next=store.captureWorkspaceBindingForTerminal(session.id,"work")!;
  expect(next.binding.workspaceRoot).toBe(first.binding.workspaceRoot);
  expect(next.binding.bindingId).not.toBe(first.binding.bindingId);
  expect(first.current()).toBe(false);expect(next.current()).toBe(true);
  expect(store.clearWorkspaceBinding(session.id)).not.toBeNull();
  expect(next.current()).toBe(false);
  dispose();
});
