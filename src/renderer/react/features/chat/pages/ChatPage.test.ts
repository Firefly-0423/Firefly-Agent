// @vitest-environment jsdom
import React, { act, createElement as element, useRef, type ComponentProps } from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { IPC } from "../../../../../shared/ipc-channels";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatMessage, ChatSession } from "../../../../../shared/chat-types";
import type { ChatStoreApi } from "./chat-page-bridge";
import type { AgentRunInput } from "./run/AgentRunController";
import type { ChatMessageList } from "../components/ChatMessageList";
import type { ChatComposer } from "../components/ChatComposer";
import type { ChatPageNavigation } from "../components/ChatPageNavigation";
import { shouldListenForDeferredPlanEvents } from "./conversation-run-policy";
import { t } from "../../../i18n";

const nativeEdge=vi.hoisted(()=>({profile:"",win:undefined as any,contents:undefined as any,handlers:new Map<string,(event:any,payload?:any)=>any>(),listeners:new Map<string,(event:any,payload?:any)=>any>(),pick:vi.fn()}));
vi.mock("electron",()=>({
  app:{getPath:()=>nativeEdge.profile},
  ipcMain:{handle:(key:string,fn:(event:any,payload?:any)=>any)=>nativeEdge.handlers.set(key,fn),on:(key:string,fn:(event:any,payload?:any)=>any)=>nativeEdge.listeners.set(key,fn),removeHandler:(key:string)=>nativeEdge.handlers.delete(key),removeListener:(key:string)=>nativeEdge.listeners.delete(key)},
  BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===nativeEdge.contents?nativeEdge.win:null},
  screen:{},dialog:{showOpenDialog:nativeEdge.pick},shell:{openPath:vi.fn()},
}));
const surface = vi.hoisted(() => ({
  list: undefined as ComponentProps<typeof ChatMessageList> | undefined,
  composer: undefined as ComponentProps<typeof ChatComposer> | undefined,
  navigation: undefined as ComponentProps<typeof ChatPageNavigation> | undefined,
  runs: [] as AgentRunInput[], taskEditAccepted: false,
  notice: vi.fn(), alert: vi.fn(async () => {}), confirm: vi.fn(async () => true),
}));
vi.mock("../../../components/feedback/FeedbackProvider", () => ({ useFeedback: () => ({ notice: surface.notice, alert: surface.alert, confirm: surface.confirm }) }));
vi.mock("./run/AgentRunController", () => ({ AgentRunController: class {
  constructor(private readonly input: AgentRunInput) { surface.runs.push(input); }
  async start() { this.input.onWorkCodeTurnAdmission?.(surface.taskEditAccepted); }
} }));
vi.mock("react-resizable-panels", () => ({
  Group: (props: { children: React.ReactNode; elementRef: React.Ref<HTMLDivElement> }) => element("div", { ref: props.elementRef }, props.children),
  Panel: (props: { children: React.ReactNode }) => element("div", null, props.children),
  Separator: () => null, useDefaultLayout: () => ({}), usePanelRef: () => useRef({ expand() {}, collapse() {} }),
}));
vi.mock("../components/ChatMessageList", () => ({ ChatMessageList: (props: ComponentProps<typeof ChatMessageList>) => { surface.list = props; return element("output", { "data-transcript": true }, props.messages.map(message => message.content).join("|")); } }));
vi.mock("../components/ChatComposer", () => ({
  ChatComposer: (props: ComponentProps<typeof ChatComposer>) => { surface.composer = props; return null; },
  parseComposerMessage: (_mode: string, text: string) => ({ rawContent: text, visibleContent: text }),
}));
vi.mock("../components/ChatPageNavigation", () => ({ ChatPageNavigation: (props: ComponentProps<typeof ChatPageNavigation>) => {
  surface.navigation = props;
  return element("nav", null,
    element("button", { id: "preferences", onClick: props.onOpenSettings }, "Preferences"),
    element("button", { id: "schedule", onClick: () => props.onTogglePanel("scheduled") }, "Scheduled tasks"));
} }));
vi.mock("../components/ChatPagePanelHost", () => ({ ChatPagePanelHost: ({ panel }: { panel: string }) => element("section", { "data-panel": panel }, panel) }));
vi.mock("../components/ChatPageInspector", () => ({ ChatPageInspector: () => null }));
import { ChatPage } from "./ChatPage";

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => { await dispose?.(); dispose = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
async function page(mode: "chat" | "work" | "code" = "chat", override?: ChatStoreApi, welcome=false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addListener() {}, removeListener() {} })));
  const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
  const browserConfirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  localStorage.clear(); localStorage.setItem("firefly-react-last-mode", mode);
  surface.runs = []; surface.taskEditAccepted = false; surface.list = undefined; surface.composer = undefined; surface.navigation = undefined;
  surface.notice.mockClear(); surface.alert.mockClear(); surface.confirm.mockClear();
  const session: ChatSession = { id: "revision-session", mode, title: "Revision example", identityId: null, createdAt: 5, updatedAt: 5, messageCount: 2, messages: [
    { id: "original-question", role: "user", content: "Original question", at: 2 },
    { id: "original-answer", role: "model", content: "Original answer", at: 3 },
  ] };
  if (mode !== "chat") {
    session.workspaceBinding = { workspaceRoot: "E:/test-workspace", displayName: "fixture", boundAt: 21 };
    Object.assign(session.messages[1], { answersUserMessageId: "original-question",
      runSnapshot: { status: "terminal", terminalStatus: "success", runId: "finished-run", updatedAt: 5 } });
  }
  const replace = vi.fn(async (_id: string, offset: number, rows: ChatMessage[]) => { session.messages = [...session.messages.slice(0, offset), ...rows]; return session; });
  const openSettings = vi.fn(); vi.stubGlobal("sidebar", { openSettings });
  const store = {
    list: vi.fn(async (options?: { mode?: string }) => options?.mode === mode ? [session] : []),
    get: vi.fn(async () => session), replaceTail: replace,
    setActiveSession: vi.fn(async () => {}), pendingList: vi.fn(async () => []), pendingClaim: vi.fn(async () => ({ ok: true, claimed: false })),
    onChanged: () => () => {}, onReactSwitchSession: () => () => {}, notifyReactReady() {}, getRendererTargetId: () => "page-contracts",
    exportWorkMarkdown: vi.fn(async () => ({ ok: false, canceled: false })),
    workspaceAuthorityMode: vi.fn(async () => "legacy" as const),
    pickWorkspaceFolder: vi.fn(async () => ({ ok: true, path: "C:/project", displayName: "Project" })),
    setWorkspace: vi.fn(async () => ({ ok: false, error: "fixture workspace failure" })),
  };
  vi.stubGlobal("chatStore", override ?? store as unknown as ChatStoreApi);
  const container = document.body.appendChild(document.createElement("article")); const renderer = createRoot(container);
  dispose = async () => { await act(async () => renderer.unmount()); container.remove(); };
  await act(async () => renderer.render(element(ChatPage)));
  if(!welcome)expect(container.querySelector("header h1")?.textContent).toBe("Revision example");
  return { container, store, replace, openSettings, browserAlert, browserConfirm };
}

test.each([["code", true], ["chat", false], ["work", false], ["learn", false]] as const)("deferred plan subscription in %s is %s", (mode, enabled) => {
  expect(shouldListenForDeferredPlanEvents(mode)).toBe(enabled);
});
test("the rail preferences action requests General exactly once", async () => {
  const view = await page(); await act(async () => view.container.querySelector<HTMLButtonElement>("#preferences")!.click());
  expect(view.openSettings.mock.calls).toEqual([["general"]]);
});
test("scheduled tasks toggle a main-window panel without opening any settings section", async () => {
  const view = await page();
  expect(surface.navigation).not.toHaveProperty("onOpenScheduledTasks");
  await act(async () => view.container.querySelector<HTMLButtonElement>("#schedule")!.click());
  expect(view.container.querySelector('[data-panel="scheduled"]')).not.toBeNull();
  expect(view.openSettings.mock.calls).toEqual([]);
  await act(async () => view.container.querySelector<HTMLButtonElement>("#schedule")!.click());
  expect(view.container.querySelector('[data-panel="scheduled"]')).toBeNull();
});
test("short export failures use error notices through feedback", async () => {
  const view = await page(); await act(async () => surface.navigation!.onExportSession("revision-session"));
  expect(surface.notice).toHaveBeenCalledWith({ tone: "error", message: t("sidebar.exportFailed") });
  expect(view.browserAlert.mock.calls).toEqual([]); expect(view.browserConfirm.mock.calls).toEqual([]);
});
test("a project created from the sidebar dialog unlocks the composer for its first task", async () => {
  await page("code");
  await act(async () => surface.navigation!.onNewProjectTask!("E:/demo-workspace", "demo-workspace"));
  expect(surface.composer!.workspaceName).toBe("demo-workspace");
});
test("a project created from the sidebar dialog starts a task bound to its folder right away", async () => {
  const view = await page("code");
  const task: ChatSession = { id: "project-task", mode: "code", title: "New task", identityId: null, createdAt: 9, updatedAt: 9, messageCount: 0, messages: [] };
  Object.assign(view.store, { create: vi.fn(async () => task), setWorkspace: vi.fn(async () => ({ ok: true })) });
  await act(async () => surface.navigation!.onNewProjectTask!("E:/demo-workspace", "demo-workspace"));
  expect(view.store.create).toHaveBeenCalledWith(expect.objectContaining({ mode: "code" }));
  expect(view.store.setWorkspace).toHaveBeenCalledWith("project-task", "E:/demo-workspace");
  expect(view.store.get).toHaveBeenCalledWith("project-task");
});
test("a project task created from the welcome page keeps the model picked there", async () => {
  const view = await page("code");
  const task: ChatSession = { id: "project-task", mode: "code", title: "New task", identityId: null, createdAt: 9, updatedAt: 9, messageCount: 0, messages: [] };
  Object.assign(view.store, { create: vi.fn(async () => task), setWorkspace: vi.fn(async () => ({ ok: true })), setModelProfile: vi.fn(async () => task) });
  await act(async () => surface.navigation!.onNewTask());
  await act(async () => surface.composer!.onSelectModelProfile!("saved-luna"));
  await act(async () => surface.navigation!.onNewProjectTask!("E:/demo-workspace", "demo-workspace"));
  expect(view.store.setModelProfile).toHaveBeenCalledWith("project-task", "saved-luna");
});
test("workspace failures use a readable feedback alert", async () => {
  const view = await page("code"); await act(async () => surface.composer!.onChooseWorkspace?.());
  expect(surface.alert).toHaveBeenCalledWith({ tone: "error", title: t("chatPage.setWorkspaceFailedTitle"), message: t("chatPage.setWorkspaceFailed", { error: "fixture workspace failure" }) });
  expect(view.browserAlert.mock.calls).toEqual([]); expect(view.browserConfirm.mock.calls).toEqual([]);
});
test.each(["edit", "regenerate"] as const)("%s dispatches the original user id as its transcript rewind anchor", async action => {
  const view = await page(); let accepted: boolean | undefined;
  await act(async () => { accepted = action === "edit"
    ? await surface.list!.onEditLastUserMessage!("original-question", "Edited question")
    : await surface.list!.onRegenerateLastResponse!("original-question", "original-answer"); });
  expect(accepted).toBe(true); expect(view.replace).toHaveBeenCalledTimes(1);
  expect(view.replace.mock.calls[0]).toEqual(["revision-session", 0, [expect.objectContaining({ id: "original-question", role: "user", content: action === "edit" ? "Edited question" : "Original question" })]]);
  expect(surface.runs).toHaveLength(1);
  expect(surface.runs[0]).toMatchObject({ targetMode: "chat", sessionId: "revision-session", userMessageId: "original-question", transcriptRewind: { anchorUserTurnId: "original-question", disposition: action === "edit" ? "replace_user" : "keep_user" } });
});

test.each(["work", "code"] as const)("uses the original %s workspace and leaves the edit draft on a rejected Main start", async (mode) => {
  const view = await page(mode); let accepted: boolean | undefined;
  expect(surface.list?.onEditLastUserMessage).toBeTypeOf("function");
  await act(async () => { accepted = await surface.list!.onEditLastUserMessage!("original-question", "A new instruction", "original-answer"); });
  expect(accepted).toBe(false);
  expect(view.replace).not.toHaveBeenCalled();
  expect(view.container.querySelector("[data-transcript]")?.textContent).toBe("Original question|Original answer");
  expect(surface.runs).toEqual([expect.objectContaining({
    targetMode: mode, sessionId: "revision-session", userMessageId: "original-question", attachments: [],
    workCodeTurnEdit: { previousAssistantTurnId: "original-answer", workspaceRoot: "E:/test-workspace", boundAt: 21, text: "A new instruction" },
    transcriptRewind: { anchorUserTurnId: "original-question", disposition: "replace_user" },
  })]);
  expect(surface.runs[0].resumeFromRunId).toBeUndefined();
  expect(surface.runs[0].takeoverFromRunId).toBeUndefined();
});

// Actual ChatPage mounted with existing controlled component rendering, actual preload
// IPC client and actual Main registrations/storage. Native chooser and Electron window
// transport only are controlled boundaries; not a desktop GUI/OS picker attestation.
async function actualWorkspacePage(isolated:boolean,welcome=false, taskMode:"work"|"code"="work"){
  vi.resetModules();nativeEdge.handlers.clear();nativeEdge.listeners.clear();nativeEdge.pick.mockReset();
  const base=fs.mkdtempSync(path.join(os.tmpdir(),"firefly-react-owner-")),folder=path.join(base,"project"),secondFolder=path.join(base,"second");
  fs.mkdirSync(folder);fs.mkdirSync(secondFolder);
  const testDir=path.join(base,"profile"),production=path.join(base,"unused-production");fs.mkdirSync(testDir);fs.mkdirSync(production);
  const {resolveRuntimeProfile}=await import("../../../../../main/base/identity/runtime-profile");
  const {initializeStorageContext}=await import("../../../../../main/base/storage/storage-context");
  nativeEdge.profile=initializeStorageContext(resolveRuntimeProfile({argv:["--firefly-profile=test","--firefly-isolation-root="+testDir],env:{},isPackaged:false,productionAppData:production})).dataRoot;
  const contents=Object.assign(new EventEmitter(),{id:83,mainFrame:{},isDestroyed:()=>false,send:vi.fn()});
  const win={webContents:contents,isDestroyed:()=>false};nativeEdge.contents=contents;nativeEdge.win=win;
  const event={sender:contents,senderFrame:contents.mainFrame};
  const host=await import("../../../../../main/features/sessions/chats-store");
  const {registerChatsIpc}=await import("../../../../../main/features/sessions/chats-ipc");
  const {registerChatUiIpc}=await import("../../../../../main/features/sessions/chat-ui-ipc");
  const {setReactChatWindow}=await import("../../../../../main/platform/windows/window-state");
  const {activeChatTargetRegistry:targets}=await import("../../../../../main/platform/interaction/active-chat-target");
  const {createWorkspaceBindingOwner}=await import("../../../../../main/features/sessions/workspace-binding-owner");
  const {observePermissionRegistration}=await import("../../../../../main/base/status/observed-permission-generation");
  const {createIpcScope}=await import("../../../../../main/base/ipc/ipc-scope");
  const permissionScope=observePermissionRegistration(createIpcScope(),()=>"read-only");
  permissionScope.handle(IPC.PERMISSION_SET_LEVEL,()=>({ok:true,level:"read-only"}));
  const planState=await import("../../../../../main/agent/tools/plan-mode");
  const enterPlanning=(conversationId:string)=>{
    const authority=host.captureWorkspaceBindingForAccess(conversationId);
    if(authority===null)throw Error("fixture workspace refused");
    if(planState.getPlanState(conversationId)==="NORMAL")
      expect(planState.enterPlanDiscussing(conversationId,host.getWorkspaceBinding(conversationId)?.workspaceRoot,authority).ok).toBe(true);
    planState.markUserPlanning(conversationId);
    return {ok:true,state:"PLAN_DISCUSSING"};
  };
  const owner=isolated?createWorkspaceBindingOwner():undefined;
  setReactChatWindow(win as never);registerChatsIpc(undefined,{workspaceBindingOwner:owner,getChatContents:()=>contents as never,isPrimaryModelBusy:()=>false});
  registerChatUiIpc({windowManager:null,live2dWindowLifecycle:{getDiagnostics:()=>({})}});
  const transport:{before?:(channel:string,args:unknown[])=>unknown[];after?:(channel:string,value:any)=>Promise<any>}={};
  const invoke=vi.fn(async(channel:string,...args:unknown[])=>{
    const handler=nativeEdge.handlers.get(channel);if(!handler)throw Error("unexpected IPC "+channel);
    const passed=transport.before?.(channel,args)??args;
    const value=await handler(event,passed[0]);return transport.after?transport.after(channel,value):value;
  });
  const {createChatStoreApi}=await import("../../../../../preload/agui");
  const bridge=createChatStoreApi({invoke,send:(channel,...args)=>nativeEdge.listeners.get(channel)?.(event,args[0]),on:vi.fn(),removeListener:vi.fn()},"react-owner-fixture");
  let source:ChatSession|undefined;
  if(!welcome){
    source=await bridge.create({mode:taskMode,title:"Revision example"});await bridge.setActiveSession(source!.id,taskMode);
    nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[folder]});
    const selected=await bridge.pickWorkspaceFolder(isolated?{purpose:"bind-session",mode:taskMode,sessionId:source!.id}:undefined);
    expect(selected.ok).toBe(true);
    expect(await bridge.setWorkspace(source!.id,selected.path!,selected.selectionRef)).toMatchObject({ok:true});
  }
  window.history.replaceState(null,"",window.location.pathname);
  const view=await page(taskMode,bridge as unknown as ChatStoreApi,true);
  const unmount=dispose;dispose=async()=>{
    await unmount?.();permissionScope.dispose();targets.dispose();owner?.dispose();setReactChatWindow(null);
    fs.rmSync(base,{recursive:true,force:true});
  };
  if(source){
    await act(async()=>surface.navigation!.onSelectSession(source!.id));
    await vi.waitFor(async()=>{await act(async()=>{});expect(surface.composer?.conversationId).toBe(source!.id);});
  }
  return {view,bridge,invoke,host,source,folder,secondFolder,targets,owner,transport,enterPlanning};
}
test("actual isolated ChatPage active picker sends live intent and adopts Main committed id, cancel preserves grant",async()=>{
  const f=await actualWorkspacePage(true),id=f.source!.id;const old=f.host.getWorkspaceBinding(id)!;
  expect(surface.composer?.conversationId).toBe(id);expect(surface.composer?.workspaceBindingKey).toBe(old.bindingId);
  nativeEdge.pick.mockClear().mockResolvedValueOnce({canceled:true,filePaths:[]});
  await act(async()=>surface.composer!.onChooseWorkspace());
  expect(f.host.getWorkspaceBinding(id)).toEqual(old);const canceledDialogCalled=nativeEdge.pick.mock.calls.length;
  nativeEdge.pick.mockReset().mockResolvedValueOnce({canceled:false,filePaths:[f.secondFolder]});f.invoke.mockClear();
  await act(async()=>surface.composer!.onChooseWorkspace());
  const binding=f.host.getWorkspaceBinding(id);
  expect({canceledDialogCalled,pick:f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_PICK_WORKSPACE_FOLDER),root:binding?.workspaceRoot,newId:binding?.bindingId,uiKey:surface.composer?.workspaceBindingKey}).toMatchObject({
    canceledDialogCalled:1,pick:[IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",sessionId:id,mode:"work"}],root:fs.realpathSync(f.secondFolder),newId:expect.any(String),uiKey:binding?.bindingId,
  });
  expect(binding?.bindingId).not.toBe(old.bindingId);
});
test("actual isolated welcome pick reserves and consumes its real reference at first send, not an ordinary pathname",async()=>{
  const f=await actualWorkspacePage(true,true);
  expect(surface.composer?.conversationId).toBeUndefined();
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.folder]});
  await act(async()=>surface.composer!.onChooseWorkspace());
  await act(async()=>surface.composer!.onSubmit("synthetic welcome task"));
  await vi.waitFor(async()=>{await act(async()=>{});expect(f.host.listSessions({mode:"work"})).toHaveLength(1);expect(f.invoke.mock.calls.some(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE)).toBe(true);});
  const [fresh]=f.host.listSessions({mode:"work"});const actual=f.host.getWorkspaceBinding(fresh.id);
  expect({pick:f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_PICK_WORKSPACE_FOLDER),actual,create:f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_CREATE),set:f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_SET_WORKSPACE)}).toMatchObject({
    pick:[IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"new-task",mode:"work"}],actual:{bindingId:expect.any(String),workspaceRoot:fs.realpathSync(f.folder)},
    create:[IPC.CHATS_CREATE,expect.objectContaining({workspaceSelectionRef:expect.any(String)})],set:[IPC.CHATS_SET_WORKSPACE,expect.objectContaining({sessionId:fresh.id,selectionRef:expect.any(String)})],
  });
});
test.each([true,false])("actual ChatPage new task inherits real source on isolated=%s and legacy preserves normal behavior",async isolated=>{
  const f=await actualWorkspacePage(isolated),source=f.source!.id,previous=f.host.getWorkspaceBinding(source)!;f.invoke.mockClear();
  await act(async()=>surface.navigation!.onNewTask());
  await vi.waitFor(async()=>{await act(async()=>{});expect(surface.composer?.conversationId).toBeUndefined();});
  await act(async()=>surface.composer!.onSubmit("synthetic inherited task"));
  await vi.waitFor(async()=>{await act(async()=>{});expect(f.host.listSessions({mode:"work"})).toHaveLength(2);expect(f.invoke.mock.calls.some(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE)).toBe(true);});
  const fresh=f.host.listSessions({mode:"work"}).find(x=>x.id!==source)!;
  const grant=f.host.getWorkspaceBinding(fresh.id);
  const create=f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_CREATE),set=f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_SET_WORKSPACE);
  expect({grant,create,set}).toMatchObject(isolated?{
    grant:{workspaceRoot:previous.workspaceRoot,bindingId:expect.any(String)},create:[IPC.CHATS_CREATE,expect.objectContaining({inheritWorkspaceFrom:{sessionId:source,bindingId:previous.bindingId}})],set:undefined,
  }:{grant:{workspaceRoot:previous.workspaceRoot,bindingId:expect.any(String)},create:[IPC.CHATS_CREATE,expect.objectContaining({mode:"work"})],set:[IPC.CHATS_SET_WORKSPACE,{sessionId:fresh.id,workspaceRoot:previous.workspaceRoot}]});
  expect(grant?.bindingId).not.toBe(previous.bindingId);
});
test.each(["session","mode"] as const)("an actual delayed valid picker reply cannot target another %s in ChatPage",async kind=>{
  const f=await actualWorkspacePage(true),id=f.source!.id;
  // A separate genuine session exists before the action. Its grant must stay unchanged.
  const other=await f.bridge.create({mode:kind==="mode"?"code":"work",title:"Other fixture"});
  await f.bridge.setActiveSession(other.id,other.mode);
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.folder]});
  const otherChoice=await f.bridge.pickWorkspaceFolder({purpose:"bind-session",mode:other.mode as "work"|"code",sessionId:other.id});
  expect(await f.bridge.setWorkspace(other.id,otherChoice.path!,otherChoice.selectionRef)).toMatchObject({ok:true});
  const otherGrant=f.host.getWorkspaceBinding(other.id)!;
  await act(async()=>surface.navigation!.onSelectSession(id));
  await vi.waitFor(async()=>{await act(async()=>{});expect(f.targets.getActive()?.sessionId).toBe(id);});
  let release!:()=>void;const held=new Promise<void>(done=>{release=done;});let received!:()=>void;const signed=new Promise<void>(done=>{received=done;});
  // Isolate target-switch behavior from the separately red missing-intent defect. Only
  // old preload's missing parameter is supplied; the ticket is genuine Main-issued.
  f.transport.before=(channel,args)=>channel===IPC.CHATS_PICK_WORKSPACE_FOLDER&&args.length===0?[{purpose:"bind-session",mode:"work",sessionId:id}]:args;
  f.transport.after=async(channel,value)=>{if(channel===IPC.CHATS_PICK_WORKSPACE_FOLDER){expect(value).toMatchObject({ok:true,selectionRef:expect.any(String)});received();await held;}return value;};
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.secondFolder]});f.invoke.mockClear();
  try{
    await act(async()=>{surface.composer!.onChooseWorkspace();await signed;});
    if(kind==="mode"){await act(async()=>surface.navigation!.onModeChange("code"));}
    await act(async()=>surface.navigation!.onSelectSession(other.id));
    await vi.waitFor(async()=>{await act(async()=>{});expect(f.targets.getActive()?.sessionId).toBe(other.id);});
    await act(async()=>release());
    expect(f.host.getWorkspaceBinding(other.id)).toEqual(otherGrant);
    expect({set:f.invoke.mock.calls.filter(([ch])=>ch===IPC.CHATS_SET_WORKSPACE),label:surface.composer?.workspaceName}).toEqual({set:[],label:otherGrant.displayName});
  }finally{release();}
});
test("an old welcome SET completion must not clear a newer welcome folder, even in the actual legacy composition",async()=>{
  const f=await actualWorkspacePage(false,true);
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.folder]});
  await act(async()=>surface.composer!.onChooseWorkspace());
  expect(surface.composer?.workspaceName).toBe(path.basename(f.folder));
  let release!:()=>void;const held=new Promise<void>(done=>{release=done;});let reached!:()=>void;const committed=new Promise<void>(done=>{reached=done;});
  let first=true;f.transport.after=async(channel,result)=>{
    if(first&&channel===IPC.CHATS_SET_WORKSPACE){first=false;expect(result).toMatchObject({ok:true});reached();await held;}
    return result;
  };
  try{
    await act(async()=>{surface.composer!.onSubmit("first synthetic task");await committed;});
    const previous=f.host.listSessions({mode:"work"})[0];expect(f.host.getWorkspaceBinding(previous.id)?.workspaceRoot).toBe(fs.realpathSync(f.folder));
    await act(async()=>surface.navigation!.onNewTask());
    await vi.waitFor(async()=>{await act(async()=>{});expect(surface.composer?.conversationId).toBeUndefined();});
    nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.secondFolder]});
    await act(async()=>surface.composer!.onChooseWorkspace());
    expect(surface.composer?.workspaceName).toBe(path.basename(f.secondFolder));
    await act(async()=>release());
    await vi.waitFor(async()=>{await act(async()=>{});expect(f.invoke.mock.calls.some(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE)).toBe(true);});
    const currentName=surface.composer?.workspaceName;
    f.invoke.mockClear();await act(async()=>surface.composer!.onSubmit("second synthetic task"));
    await vi.waitFor(async()=>{await act(async()=>{});expect(f.host.listSessions({mode:"work"})).toHaveLength(2);expect(f.invoke.mock.calls.some(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE)).toBe(true);});
    const next=f.host.listSessions({mode:"work"}).find(row=>row.id!==previous.id)!;
    expect({currentName,root:f.host.getWorkspaceBinding(next.id)?.workspaceRoot}).toEqual({currentName:path.basename(f.secondFolder),root:fs.realpathSync(f.secondFolder)});
  }finally{release();}
});
test("actual ChatPage sidebar explicit project creation consumes the genuine new-task selection after selecting the destination",async()=>{
  const f=await actualWorkspacePage(true),source=f.source!.id;const old=f.host.getWorkspaceBinding(source)!;
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.secondFolder]});
  const choice=await f.bridge.pickWorkspaceFolder({purpose:"new-task",mode:"work"});
  expect(choice).toMatchObject({ok:true,selectionRef:expect.any(String)});
  f.invoke.mockClear();
  const createProject=surface.navigation!.onNewProjectTask as (root:string,display:string,intent:{selectionRef:string})=>void;
  await act(async()=>createProject(choice.path!,"Chosen project",{selectionRef:choice.selectionRef!}));
  await vi.waitFor(async()=>{await act(async()=>{});expect(f.host.listSessions({mode:"work"})).toHaveLength(2);expect(f.invoke.mock.calls.some(([ch])=>ch===IPC.CHATS_SET_WORKSPACE)).toBe(true);});
  const next=f.host.listSessions({mode:"work"}).find(row=>row.id!==source)!;
  const grant=f.host.getWorkspaceBinding(next.id);
  expect({grant,create:f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_CREATE),set:f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_SET_WORKSPACE)}).toMatchObject({
    grant:{workspaceRoot:choice.path,bindingId:expect.any(String)},create:[IPC.CHATS_CREATE,expect.objectContaining({workspaceSelectionRef:choice.selectionRef})],
    set:[IPC.CHATS_SET_WORKSPACE,{sessionId:next.id,workspaceRoot:choice.path,selectionRef:choice.selectionRef}],
  });
  expect(f.host.getWorkspaceBinding(source)).toEqual(old);
});
test("actual ChatPage sidebar existing project inherits a non-active live source instead of granting its displayed path",async()=>{
  const f=await actualWorkspacePage(true),active=f.source!.id;
  const other=await f.bridge.create({mode:"work",title:"Other actual project"});await f.bridge.setActiveSession(other.id,"work");
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.secondFolder]});
  const selected=await f.bridge.pickWorkspaceFolder({purpose:"bind-session",sessionId:other.id,mode:"work"});
  expect(await f.bridge.setWorkspace(other.id,selected.path!,selected.selectionRef)).toMatchObject({ok:true});
  const source=f.host.getWorkspaceBinding(other.id)!;
  await f.bridge.setActiveSession(active,"work");f.invoke.mockClear();
  const action=surface.navigation!.onNewProjectTask as (root:string,name:string,intent:{sourceSessionId:string})=>void;
  await act(async()=>action(source.workspaceRoot,"Existing project",{sourceSessionId:other.id}));
  await vi.waitFor(async()=>{await act(async()=>{});expect(f.host.listSessions({mode:"work"})).toHaveLength(3);});
  const next=f.host.listSessions({mode:"work"}).find(row=>row.id!==active&&row.id!==other.id)!;
  const grant=f.host.getWorkspaceBinding(next.id);
  expect({grant,create:f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_CREATE),set:f.invoke.mock.calls.find(([ch])=>ch===IPC.CHATS_SET_WORKSPACE)}).toMatchObject({
    grant:{workspaceRoot:source.workspaceRoot,bindingId:expect.any(String)},create:[IPC.CHATS_CREATE,expect.objectContaining({inheritWorkspaceFrom:{sessionId:other.id,bindingId:source.bindingId}})],set:undefined,
  });
  expect(grant?.bindingId).not.toBe(source.bindingId);
});
test("a genuine old SET whose transport reply throws cannot clear or relabel a newer welcome choice",async()=>{
  const f=await actualWorkspacePage(false,true);
  expect(await f.bridge.workspaceAuthorityMode()).toBe("legacy");
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.folder]});
  await act(async()=>surface.composer!.onChooseWorkspace());
  let release!:()=>void;const held=new Promise<void>(done=>{release=done;});let reached!:()=>void;const committed=new Promise<void>(done=>{reached=done;});
  let first=true;f.transport.after=async(channel,result)=>{
    if(first&&channel===IPC.CHATS_SET_WORKSPACE){first=false;expect(result).toMatchObject({ok:true});reached();await held;throw Error("controlled late transport failure after host commit");}
    return result;
  };
  try{
    await act(async()=>{surface.composer!.onSubmit("first synthetic task");await committed;});
    const previous=f.host.listSessions({mode:"work"})[0];expect(f.host.getWorkspaceBinding(previous.id)?.workspaceRoot).toBe(fs.realpathSync(f.folder));
    await act(async()=>surface.navigation!.onNewTask());
    await vi.waitFor(async()=>{await act(async()=>{});expect(surface.composer?.conversationId).toBeUndefined();});
    nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.secondFolder]});
    await act(async()=>surface.composer!.onChooseWorkspace());expect(surface.composer?.workspaceName).toBe(path.basename(f.secondFolder));
    await act(async()=>release());expect(surface.composer?.workspaceName).toBe(path.basename(f.secondFolder));
    f.invoke.mockClear();await act(async()=>surface.composer!.onSubmit("second synthetic task"));
    await vi.waitFor(async()=>{await act(async()=>{});expect(f.host.listSessions({mode:"work"})).toHaveLength(2);expect(f.invoke.mock.calls.some(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE)).toBe(true);});
    const next=f.host.listSessions({mode:"work"}).find(row=>row.id!==previous.id)!;
    expect(f.host.getWorkspaceBinding(next.id)?.workspaceRoot).toBe(fs.realpathSync(f.secondFolder));
  }finally{release();}
});
test("actual composition capability rejects unavailable/failed transport without falling back to pathname PICK or SET",async()=>{
  const f=await actualWorkspacePage(true),id=f.source!.id,binding=f.host.getWorkspaceBinding(id)!;
  expect(await f.bridge.workspaceAuthorityMode()).toBe("isolated");
  expect(await nativeEdge.handlers.get(IPC.CHATS_WORKSPACE_AUTHORITY_MODE)!({sender:nativeEdge.contents,senderFrame:{}})).toBe("unavailable");
  for(const fault of ["unknown","throw"]){
    f.transport.after=async(channel,value)=>{
      if(channel===IPC.CHATS_WORKSPACE_AUTHORITY_MODE){if(fault==="throw")throw Error("controlled authority reply loss");return "unknown";}
      return value;
    };
    f.invoke.mockClear();await act(async()=>surface.composer!.onChooseWorkspace());
    expect(f.invoke.mock.calls.map(([ch])=>ch)).toContain(IPC.CHATS_WORKSPACE_AUTHORITY_MODE);
    expect(f.invoke.mock.calls.map(([ch])=>ch)).not.toContain(IPC.CHATS_PICK_WORKSPACE_FOLDER);
    expect(f.invoke.mock.calls.map(([ch])=>ch)).not.toContain(IPC.CHATS_SET_WORKSPACE);
    expect(f.host.getWorkspaceBinding(id)).toEqual(binding);
  }
});
test.each(["","prepare fixture"] as const)("Code welcome /plan uses the real selection, active target and queue (topic=%s)",async topic=>{
  const f=await actualWorkspacePage(true,true,"code");
  expect(surface.composer?.onPlan).toBeUndefined();
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.folder]});
  await act(async()=>surface.composer!.onChooseWorkspace());
  const plan=vi.fn(async({conversationId}:{conversationId:string})=>{
    expect(f.host.getWorkspaceBinding(conversationId)?.bindingId).toBeTruthy();
    expect(f.targets.getActive()?.sessionId).toBe(conversationId);
    return f.enterPlanning(conversationId);
  });vi.stubGlobal("settings",{setPlanMode:plan});
  const text=topic?"/plan "+topic:"/plan";
  await act(async()=>surface.composer!.onChange(text));
  let success=false;
  await act(async()=>{success=await surface.composer!.onPlan!(topic||undefined);});
  expect(success).toBe(true);expect(plan).toHaveBeenCalledOnce();
  const added=f.invoke.mock.calls.filter(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE);
  if(topic){expect(added).toHaveLength(1);expect(added[0][1]).toMatchObject({entry:{rawContent:topic,planningOnly:true}});
     const stored=f.host.getSession(f.targets.getActive()!.sessionId!);
     const stamp=stored?.messages.find(m=>m.role==="user")?.planIntent??stored?.pendingMessages?.[0]?.planIntent;
     expect(stamp).toMatchObject({bindingId:stored?.workspaceBinding?.bindingId});
   }
  else expect(added).toHaveLength(0);
});
test.each(["EXECUTING","PLAN_REVIEW"])("does not send a /plan topic when Main returns %s",async state=>{
  const f=await actualWorkspacePage(true,false,"code");
  const plan=vi.fn(async()=>({ok:true,state}));vi.stubGlobal("settings",{setPlanMode:plan});
  await act(async()=>surface.composer!.onChange("/plan new task"));
  let success=true;await act(async()=>{success=await surface.composer!.onPlan!("new task");});
  expect(success).toBe(false);expect(plan).toHaveBeenCalledOnce();expect(surface.composer!.value).toBe("/plan new task");
  expect(f.invoke.mock.calls.some(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE)).toBe(false);
});

test("a delayed Plan acknowledgement cannot enqueue a topic after selection changes",async()=>{
  const f=await actualWorkspacePage(true,false,"code");
  const other=await f.bridge.create({mode:"code",title:"Another example"});
  let finish!:(v:{ok:boolean;state:string})=>void,called!:()=>void;
  const pending=new Promise<void>(resolve=>{called=resolve;});
  const setPlanMode=vi.fn(()=>new Promise<{ok:boolean;state:string}>(resolve=>{finish=resolve;called();}));
  vi.stubGlobal("settings",{setPlanMode});
  let done:Promise<boolean>;
  await act(async()=>{done=surface.composer!.onPlan!("old topic");await pending;});
  await act(async()=>surface.navigation!.onSelectSession(other.id));
  await act(async()=>{finish({ok:true,state:"PLAN_DISCUSSING"});expect(await done).toBe(false);});
  expect(f.invoke.mock.calls.some(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE)).toBe(false);
});
test("bare Plan carries a welcome attachment forward; a topic submits that exact attachment once",async()=>{
  const f=await actualWorkspacePage(true,true,"code");
  nativeEdge.pick.mockResolvedValueOnce({canceled:false,filePaths:[f.folder]});
  await act(async()=>surface.composer!.onChooseWorkspace());
  const file={kind:"document",name:"fixture.txt",filePath:path.join(f.folder,"fixture.txt")};
  fs.writeFileSync(file.filePath,"fixture");
  vi.stubGlobal("chat",{ingestDroppedFiles:vi.fn(async()=>[file])});
  vi.stubGlobal("settings",{setPlanMode:vi.fn(async({conversationId}:{conversationId:string})=>f.enterPlanning(conversationId))});
  await act(async()=>surface.composer!.onChooseFiles([new File(["fixture"],file.name)]));
  await act(async()=>{expect(await surface.composer!.onPlan!()).toBe(true);});
  expect(surface.composer!.attachments).toEqual([file]);
  await act(async()=>{expect(await surface.composer!.onPlan!("inspect fixture")).toBe(true);});
  const added=f.invoke.mock.calls.filter(([ch])=>ch===IPC.CHATS_PENDING_ENQUEUE);
  expect(added).toHaveLength(1);expect(added[0][1]).toMatchObject({entry:{rawContent:"inspect fixture",attachments:[file]}});
  expect(surface.composer!.attachments).toEqual([]);
});

test.each(["work","code"] as const)("/diff reads only current %s task receipts and opens no old task",async mode=>{
  const f=await actualWorkspacePage(true,false,mode),id=f.source!.id;
  let opened:boolean|undefined;await act(async()=>{opened=surface.composer!.onOpenChanges!();});
  expect(opened).toBe(false);
  await f.bridge.append(id,{id:"with-receipt",role:"model",content:"done",at:1,runSnapshot:{runId:"verified",status:"terminal",terminalStatus:"success",updatedAt:1},
    toolExecutions:[{id:"tool",name:"edit_file",status:"success",changes:[{file:"fixture.txt",kind:"modified",insertions:1,deletions:0,diff:[{type:"add",text:"example"}]}]}]});
  await act(async()=>surface.navigation!.onSelectSession(id));
  await vi.waitFor(async()=>{await act(async()=>{});expect(surface.list?.messages.at(-1)?.id).toBe("with-receipt");});
  await act(async()=>{opened=surface.composer!.onOpenChanges!();});expect(opened).toBe(true);
  await f.bridge.append(id,{id:"new-prompt",role:"user",content:"read only",at:2});
  await act(async()=>surface.navigation!.onSelectSession(id));
  await vi.waitFor(async()=>{await act(async()=>{});expect(surface.list?.messages.at(-1)?.id).toBe("new-prompt");});
  await act(async()=>{opened=surface.composer!.onOpenChanges!();});expect(opened).toBe(false);
});
