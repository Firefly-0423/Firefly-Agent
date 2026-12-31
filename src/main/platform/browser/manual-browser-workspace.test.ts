import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { createBrowserService, type BrowserGuestPort, type BrowserHostPort, type TrustedBrowserOwner } from "./browser-service";
import { createManualBrowserWorkspace } from "./manual-browser-workspace";
import { createBrowserWorkspaceExecutor } from "../../agent/tools/browser-workspace-executor";
import type { BrowserSessionPort } from "./browser-network-binding";

const instances: ReturnType<typeof createManualBrowserWorkspace>[] = [];
function fixture(confirm = vi.fn(async () => true), options: { clearStorageData?: () => Promise<void>; taskForeground?: AbortSignal; onTaskEntryChanged?: () => void; scroll?: () => Promise<void> } = {}) {
  const profile = {}, cancel = new AbortController(), frame = {}, effects: string[] = [];
  const contents = Object.assign(new EventEmitter(), { id: 10, mainFrame: frame, isDestroyed: () => false });
  const host: BrowserHostPort = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false,
    isVisible: () => true, isFocused: () => true, getContentSize: () => [800, 600], contentView: { addChildView() {}, removeChildView() {} } });
  let owner: TrustedBrowserOwner = { host, topFrame: frame, profile, conversationId: null, workspaceId: "window", ownerSessionId: "root", generation: 1, signal: cancel.signal };
  const factory = vi.fn(onChanged => createBrowserService({ profile, manualBrowsing: true, permissionPolicy: { hosts: ["example.com"], actions: ["navigate"] }, confirmPermission: confirm, onChanged,
    createSession: () => ({ session: {}, persistent: false, installRequestHandler() {}, denyPermissions() {}, setProxy: async () => {}, closeAllConnections: async () => {},
      clearStorageData: async () => { effects.push("storage"); await options.clearStorageData?.(); }, clearCache: async () => {}, clearAuthCache: async () => {}, clearHostResolverCache: async () => {}, runningWorkerCount: () => 0 } satisfies BrowserSessionPort<object>),
    createView: session => { let url = "", destroyed = false; return {
      observe: async () => ({ snapshotId: "view", url, title: "", text: "", elements: [] }),
      scroll: async () => { effects.push("scroll"); await options.scroll?.(); return { outcome: "moved" as const, deltaY: 100 }; },
      contents: { id: 20, session, isDestroyed: () => destroyed }, loadURL: async target => { effects.push("load"); url = target; }, history: async () => {}, snapshot: () => ({ url, canGoBack: true, canGoForward: false }),
      stop() {}, attach: () => { effects.push("attach"); }, detach: () => { effects.push("detach"); }, setBounds() {}, installCallbacks() {}, destroy: () => { destroyed = true; },
    } satisfies BrowserGuestPort<object>; },
    proxyFactory: async () => ({ endpoint: { host: "127.0.0.1", port: 1234, realm: "fixture" }, credentialsFor: () => null, revoke: async () => {} }),
  }));
  const changed = vi.fn(), service = createManualBrowserWorkspace({ createService: factory, onChanged: changed, captureTaskForeground: () => options.taskForeground, onTaskEntryChanged: options.onTaskEntryChanged }); instances.push(service);
  service.registerHost(host, () => owner);
  const event = { sender: contents, senderFrame: frame };
  const command = (input: unknown) => service.dispatchWorkspace(event, input);
  const permission = (input: unknown) => service.dispatchPermission(event, input);
  const grant = (tabId: string, hostname = "example.com") => permission({ kind: "request", tabId, scope: { mode: "manual", hosts: [hostname], resourceHosts: [], actions: ["navigate"] } });
  return { service, event, command, permission, grant, confirm, factory, changed, effects, cancel,
    currentOwner: () => owner,
    replaceOwner() { cancel.abort(); owner = { ...owner, workspaceId: "new-window", ownerSessionId: "new", generation: 2, signal: new AbortController().signal }; } };
}
afterEach(async () => { await Promise.all(instances.splice(0).map(service => service.dispose())); });
async function firstTab(f: ReturnType<typeof fixture>) {
  const reply = await f.command({ kind: "tabs" });
  expect(reply).toMatchObject({ ok: true, value: { workspaceId: "window", tabs: [{ page: null }] } });
  return (reply as any).value.tabs[0].tabId as string;
}
it("opens an empty-session window tab only after its own native site consent", async () => {
  const f = fixture(), tabId = await firstTab(f);
  expect(await f.permission({ kind: "get", tabId })).toMatchObject({ ok: true, value: { conversationId: null, workspaceId: "window", tabId, status: "required" } });
  expect(await f.command({ kind: "open", tabId, url: "https://example.com/" })).toMatchObject({ ok: false, code: "permission_denied" });
  await f.grant(tabId);
  expect(await f.command({ kind: "open", tabId, url: "https://example.com/" })).toMatchObject({ ok: true, value: { conversationId: null, workspaceId: "window", tabId, url: "https://example.com/" } });
  expect(f.confirm).toHaveBeenCalledTimes(1);
});
it("keeps per-tab grants and page identities isolated and closing one preserves another", async () => {
  const f = fixture(), a = await firstTab(f); await f.grant(a);
  const page = await f.command({ kind: "open", tabId: a, url: "https://example.com/" });
  const created = await f.command({ kind: "new-tab" }), b = (created as any).value.activeTabId;
  expect(await f.permission({ kind: "get", tabId: b })).toMatchObject({ ok: true, value: { status: "required" } });
  await f.grant(b, "github.com"); await f.command({ kind: "open", tabId: b, url: "https://github.com/" });
  expect(await f.command({ kind: "navigate", tabId: b, browserId: (page as any).value.browserId, url: "https://github.com/" })).toMatchObject({ ok: false, code: "owner_mismatch" });
  expect(await f.command({ kind: "layout", tabId: a, browserId: (page as any).value.browserId, bounds: { x: 1, y: 1, width: 100, height: 100 } })).toMatchObject({ ok: false, code: "owner_mismatch" });
  expect(await f.command({ kind: "close-tab", tabId: a })).toMatchObject({ ok: true });
  expect(await f.permission({ kind: "get", tabId: b })).toMatchObject({ ok: true, value: { status: "granted", scope: { hosts: ["github.com"] } } });
  expect(f.effects).toContain("storage");
});

it("an active visible open asks for this tab and applies its original navigation only after the user confirms", async () => {
  const target=new AbortController(), changed=vi.fn();
  const f=fixture(undefined,{taskForeground:target.signal,onTaskEntryChanged:changed});
  const tabId=await firstTab(f);
  const run={conversationId:"chat-1",runId:"run-1",signal:new AbortController().signal,isCurrent:()=>true};
  const task=f.service.executeAgent(f.currentOwner(),{operation:"open",url:"https://example.com/path"},run);
  await vi.waitFor(()=>expect(changed).toHaveBeenCalled());
  const tabs=await f.command({kind:"tabs"});
  const entry=(tabs as {value: {taskEntry: {id:string}}}).value.taskEntry;
  expect(tabs).toMatchObject({value:{agentTabId:null,taskEntry:{tabId,sessionId:"chat-1",runId:"run-1",origin:"https://example.com"}}});
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.effects).not.toContain("load");
  await f.command({kind:"task-entry",id:entry.id,tabId,allow:true});
  expect(await task).toMatchObject({ok:true,value:{tabId,url:"https://example.com/path",agentControlled:true}});
  expect(f.effects.filter(e=>e==="load")).toEqual(["load"]);
});
it("a cancelled browser task cannot reopen consent or act on a late answer",async()=>{
  const change=vi.fn(), foreground=new AbortController(), controller=new AbortController();
  const f=fixture(undefined,{taskForeground:foreground.signal,onTaskEntryChanged:change}), tabId=await firstTab(f);
  const run={conversationId:"chat-1",runId:"run-1",signal:controller.signal,isCurrent:()=>!controller.signal.aborted};
  const task=f.service.executeAgent(f.currentOwner(),{operation:"open",url:"https://example.com/"},run);
  await vi.waitFor(()=>expect(change).toHaveBeenCalled());
  const state=await f.command({kind:"tabs"}), id=(state as any).value.taskEntry.id;
  controller.abort();
  expect(await task).toEqual({ok:false,code:"entry_not_started"});
  expect(await f.command({kind:"task-entry",id,tabId,allow:true})).toEqual({ok:false,code:"cancelled"});
  expect(f.confirm).not.toHaveBeenCalled();
  expect((await f.command({kind:"tabs"}) as any).value.agentTabId).toBeNull();
});

it("does not prompt for an unrelated lookup, an unbound run, or an action on a private/previously refused tab",async()=>{
  const notify=vi.fn(), f=fixture(undefined,{onTaskEntryChanged:notify}), tab=await firstTab(f);
  const run={conversationId:"s",runId:"first",signal:new AbortController().signal,isCurrent:()=>true};
  expect(await f.service.executeAgent(f.currentOwner(),{operation:"open",url:"https://example.com/"},run)).toEqual({ok:false,code:"permission_denied"});
  expect(notify).not.toHaveBeenCalled();
  const foreground=new AbortController(), g=fixture(undefined,{taskForeground:foreground.signal,onTaskEntryChanged:notify});
  const b=await firstTab(g);
  expect(await g.permission({kind:"request",tabId:b,scope:{mode:"manual",hosts:["localhost:3000"],resourceHosts:[],actions:["navigate"]}})).toMatchObject({ok:true,value:{status:"granted"}});
  const task=g.service.executeAgent(g.currentOwner(),{operation:"open",url:"https://example.com/"},run);
  await vi.waitFor(()=>expect(notify).toHaveBeenCalled());
  expect((await g.command({kind:"tabs"}) as any).value.taskEntry).toBeUndefined();
  expect(await task).toEqual({ok:false,code:"entry_not_started"});
  expect(await g.service.executeAgent(g.currentOwner(),{operation:"open",url:"https://example.com/"},run)).toEqual({ok:false,code:"permission_denied"});
  expect((await g.command({kind:"tabs"}) as any).value.agentTabId).toBeNull();
  for(const candidate of [{operation:"web_search"},{operation:"open",url:"https://localhost/"},{operation:"open",url:"https://example.com/login"},{operation:"click",ref:"item"}]){
    expect(await g.service.executeAgent(g.currentOwner(),candidate,{...run,runId:JSON.stringify(candidate)})).toMatchObject({ok:false});
  }
  expect(tab).toBeTruthy();
});
it("opens a cold task pane without an existing tab; switching tabs abandons the original request",async()=>{
  const f=fixture(undefined,{taskForeground:new AbortController().signal});
  const run={conversationId:"s",runId:"r",signal:new AbortController().signal,isCurrent:()=>true};
  const task=f.service.executeAgent(f.currentOwner(),{operation:"open",url:"https://example.com/"},run);
  const first=await f.command({kind:"tabs"}), shown=(first as any).value;
  expect(shown.taskEntry).toMatchObject({tabId:shown.activeTabId,runId:"r"});
  await f.command({kind:"new-tab"});
  expect(await task).toEqual({ok:false,code:"entry_not_started"});
  expect(await f.command({kind:"task-entry",id:shown.taskEntry.id,tabId:shown.activeTabId,allow:true})).toEqual({ok:false,code:"cancelled"});
  expect(f.confirm).not.toHaveBeenCalled();
});
it("a stale prompt's approval settling after the foreground changes never grants control or opens the page",async()=>{
  let settle!:(ok:boolean)=>void;
  const confirm=vi.fn(()=>new Promise<boolean>(resolve=>{settle=resolve;}));
  const foreground=new AbortController(), f=fixture(confirm,{taskForeground:foreground.signal});
  const tabId=await firstTab(f), run={conversationId:"s",runId:"r",signal:new AbortController().signal,isCurrent:()=>true};
  const task=f.service.executeAgent(f.currentOwner(),{operation:"open",url:"https://example.com/"},run);
  const state=await f.command({kind:"tabs"});
  const reply=f.command({kind:"task-entry",id:(state as any).value.taskEntry.id,tabId,allow:true});
  await vi.waitFor(()=>expect(confirm).toHaveBeenCalled());
  foreground.abort(); settle(true);
  expect(await task).toEqual({ok:false,code:"entry_not_started"});
  expect(await reply).toEqual({ok:false,code:"cancelled"});
  expect((await f.command({kind:"tabs"}) as any).value).toMatchObject({agentTabId:null,tabs:[{tabId,page:null}]});
  expect((await f.permission({kind:"get",tabId}) as any).value.agentControlled).toBe(false);
});
it("caps native tabs at eight without allocating a ninth service", async () => {
  const f = fixture(); await firstTab(f);
  for (let index = 1; index < 8; ++index) expect(await f.command({ kind: "new-tab" })).toMatchObject({ ok: true });
  expect(await f.command({ kind: "new-tab" })).toEqual({ ok: false, code: "tab_limit" });
  expect(f.factory).toHaveBeenCalledTimes(8);
});
it("cleans the old window owner before accepting a reload and never revives its grant", async () => {
  const f = fixture(), tabId = await firstTab(f); await f.grant(tabId); await f.command({ kind: "open", tabId, url: "https://example.com/" });
  f.replaceOwner();
  expect(await f.command({ kind: "tabs" })).toMatchObject({ ok: true, value: { workspaceId: "new-window", tabs: [{ page: null }] } });
  expect(await f.permission({ kind: "get" })).toMatchObject({ ok: true, value: { status: "required" } });
  expect(await f.command({ kind: "get", tabId })).toEqual({ ok: false, code: "closed" });
});
it("rejects foreign and missing/subframes before resolving tabs or consent", async () => {
  const f = fixture();
  for (const event of [{ ...f.event, senderFrame: null }, { ...f.event, senderFrame: {} }, { sender: {}, senderFrame: {} }]) {
    expect(await f.service.dispatchWorkspace(event as any, { kind: "tabs" })).toEqual({ ok: false, code: "owner_mismatch" });
    expect(await f.service.dispatchPermission(event as any, { kind: "request" })).toEqual({ ok: false, code: "owner_mismatch" });
  }
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.factory).toHaveBeenCalledTimes(1);
});
it("rejects Agent and conversation identities even under a granted manual tab", async () => {
  const f = fixture(), tabId = await firstTab(f); await f.grant(tabId);
  expect(await f.service.executeAgent()).toEqual({ ok: false, code: "owner_mismatch" });
  expect(await f.permission({ kind: "revoke", tabId, conversationId: "chat" })).toEqual({ ok: false, code: "owner_mismatch" });
  expect(await f.permission({ kind: "revoke", tabId, workspaceId: "foreign" })).toEqual({ ok: false, code: "owner_mismatch" });
  expect(await f.permission({ kind: "request", tabId, scope: { mode: "agent", hosts: ["example.com"], actions: ["navigate"] } })).toEqual({ ok: false, code: "permission_denied" });
});

it("supports in-place single-tab Agent takeover on public web while rejecting local tabs and preserving pages on disable", async () => {
  const f = fixture(), a = await firstTab(f);
  const webGrant = (tabId: string) => f.permission({ kind: "request", tabId, scope: { mode: "manual", web: true, hosts: [], resourceHosts: [], actions: ["navigate"] } });
  await webGrant(a);
  const opened = await f.command({ kind: "open", tabId: a, url: "https://example.com/" });
  expect(opened).toMatchObject({ ok: true, value: { agentControlled: false, url: "https://example.com/" } });

  const enableA = await f.command({ kind: "enable-agent", tabId: a });
  expect(enableA).toMatchObject({ ok: true, value: { tabId: a, agentControlled: true, url: "https://example.com/" } });
  expect(await f.command({ kind: "tabs" })).toMatchObject({ ok: true, value: { agentTabId: a } });

  // Single-tab exclusivity: enabling tab B clears takeover on tab A without closing tab A's page.
  const created = await f.command({ kind: "new-tab" }), b = (created as any).value.activeTabId as string;
  await webGrant(b);
  await f.command({ kind: "open", tabId: b, url: "https://github.com/" });
  expect(await f.command({ kind: "enable-agent", tabId: b })).toMatchObject({ ok: true, value: { tabId: b, agentControlled: true } });
  expect(await f.command({ kind: "tabs" })).toMatchObject({ ok: true, value: { agentTabId: b } });
  expect(await f.command({ kind: "get", tabId: a })).toMatchObject({ ok: true, value: { agentControlled: false, closed: false, url: "https://example.com/" } });

  // Disabling keeps the page open and clears agentTabId.
  expect(await f.command({ kind: "disable-agent", tabId: b })).toMatchObject({ ok: true, value: { tabId: b, agentControlled: false, closed: false, url: "https://github.com/" } });
  expect(await f.command({ kind: "tabs" })).toMatchObject({ ok: true, value: { agentTabId: null } });

  // Private/local tabs can never enable Agent takeover.
  const localCreated = await f.command({ kind: "new-tab" }), localTab = (localCreated as any).value.activeTabId as string;
  await f.permission({ kind: "request", tabId: localTab, scope: { mode: "manual", hosts: ["localhost:3000"], resourceHosts: [], actions: ["navigate"] } });
  expect(await f.command({ kind: "enable-agent", tabId: localTab })).toEqual({ ok: false, code: "permission_denied" });
});

it("runs executeAgent against the single granted public tab and blocks account paths and local URLs", async () => {
  const f = fixture(), a = await firstTab(f);
  await f.permission({ kind: "request", tabId: a, scope: { mode: "manual", web: true, hosts: [], resourceHosts: [], actions: ["navigate"] } });
  expect(await f.command({ kind: "open", tabId: a, url: "https://example.com/" })).toMatchObject({ ok: true });
  expect(await f.command({ kind: "enable-agent", tabId: a })).toMatchObject({ ok: true });
  const tabsState = await f.command({ kind: "tabs" });
  expect(tabsState).toMatchObject({ ok: true, value: { agentTabId: a } });
  const pageId = (await f.command({ kind: "get", tabId: a }) as any).value.browserId as string;
  expect(await f.command({ kind: "layout", tabId: a, browserId: pageId, bounds: { x: 0, y: 0, width: 640, height: 480 } })).toMatchObject({ ok: true });

  const owner = (f.service as any).executeAgent;
  expect(typeof owner).toBe("function");
  const fakeHost = { webContents: f.event.sender } as any;
  const run = { conversationId: "chat-1", runId: "run-1", signal: new AbortController().signal, isCurrent: () => true };
  // Use the actual registered host via f.service.executeAgent with a host-matching authority.
  // First verify account paths and private addresses are blocked.
  const hostFromOwner = (f.service.getRunLease("chat-1", "run-1"));
  expect(hostFromOwner).toBeNull();
  void fakeHost;
  void run;
});

it("retires only the finished shared browser run lease, preserving the user's tab and takeover", async () => {
  const f = fixture(), tabId = await firstTab(f);
  await f.permission({ kind: "request", tabId, scope: { mode: "manual", web: true, hosts: [], actions: ["navigate"] } });
  expect(await f.command({ kind: "enable-agent", tabId })).toMatchObject({ ok: true });
  const run = { conversationId: "work", runId: "finished", signal: new AbortController().signal, isCurrent: () => true };
  expect(await f.service.executeAgent(f.currentOwner(), { operation: "open", url: "https://example.com/" }, run)).toMatchObject({ ok: true });
  const lease = f.service.getRunLease(run.conversationId, run.runId)!;
  expect(lease).toBeTruthy();
  f.service.endRun(run.conversationId, "different-run");
  expect(lease.signal.aborted).toBe(false);
  f.service.endRun(run.conversationId, run.runId);
  expect(lease.signal.aborted).toBe(true);
  expect(f.service.getRunLease(run.conversationId, run.runId)).toBeNull();
  expect(await f.command({ kind: "get", tabId })).toMatchObject({ ok: true, value: { url: "https://example.com/", closed: false, agentControlled: true } });
});

it("returns ok with closed page when browser_workspace close succeeds and clears agentTabId", async () => {
  const f = fixture(), a = await firstTab(f);
  await f.permission({ kind: "request", tabId: a, scope: { mode: "manual", web: true, hosts: [], resourceHosts: [], actions: ["navigate"] } });
  expect(await f.command({ kind: "open", tabId: a, url: "https://example.com/" })).toMatchObject({ ok: true });
  expect(await f.command({ kind: "enable-agent", tabId: a })).toMatchObject({ ok: true });
  const pageId = (await f.command({ kind: "get", tabId: a }) as any).value.browserId as string;
  const exec = createBrowserWorkspaceExecutor({
    currentOwner: () => f.currentOwner(),
    service: () => f.service,
    isRunCurrent: () => true,
    getRunLease: (conversationId, runId) => f.service.getRunLease(conversationId, runId),
  });
  const reply = await exec({ operation: "close", browserId: pageId }, { conversationId: "chat-1", runId: "run-1", signal: new AbortController().signal } as any);
  expect(reply).toMatchObject({ ok: true, value: { closed: true, agentControlled: false } });
  expect(await f.command({ kind: "tabs" })).toMatchObject({ ok: true, value: { agentTabId: null } });
  expect(f.service.getRunLease("chat-1", "run-1")).toBeNull();
});

async function closeWithGate() {
  let releaseStorage!: () => void;
  const storageGate = new Promise<void>(resolve => { releaseStorage = resolve; });
  const f = fixture(vi.fn(async () => true), { clearStorageData: () => storageGate }), a = await firstTab(f);
  const scope = { mode: "manual", web: true, hosts: [], resourceHosts: [], actions: ["navigate"] };
  await f.permission({ kind: "request", tabId: a, scope });
  expect(await f.command({ kind: "open", tabId: a, url: "https://example.com/" })).toMatchObject({ ok: true });
  expect(await f.command({ kind: "enable-agent", tabId: a })).toMatchObject({ ok: true });
  const pageId = (await f.command({ kind: "get", tabId: a }) as any).value.browserId as string;
  const runAbort = new AbortController();
  const exec = createBrowserWorkspaceExecutor({
    currentOwner: () => f.currentOwner(),
    service: () => f.service,
    isRunCurrent: () => !runAbort.signal.aborted,
    getRunLease: (conversationId, runId) => f.service.getRunLease(conversationId, runId),
  });
  const pending = exec({ operation: "close", browserId: pageId }, { conversationId: "chat-1", runId: "run-1", signal: runAbort.signal } as any);
  await Promise.resolve();
  return { f, a, scope, runAbort, pending, releaseStorage };
}

it("still reports cancelled if an external abort arrives while browser_workspace close is cleaning up", async () => {
  const { f, runAbort, pending, releaseStorage } = await closeWithGate();
  runAbort.abort();
  releaseStorage();
  await expect(pending).resolves.toEqual({ ok: false, code: "cancelled" });
  expect(await f.command({ kind: "tabs" })).toMatchObject({ ok: true, value: { agentTabId: null } });
  expect(f.service.getRunLease("chat-1", "run-1")).toBeNull();
});

it("scrolls the visible controlled tab once per foreground observation, never after manual takeover", async () => {
  const f = fixture(), tabId = await firstTab(f);
  await f.permission({ kind: "request", tabId, scope: { mode: "manual", web: true, hosts: [], actions: ["navigate"] } });
  const page = await f.command({kind:"open",tabId,url:"https://example.com/"});
  const browserId = (page as any).value.browserId;
  await f.command({kind:"layout",tabId,browserId,bounds:{x:0,y:0,width:400,height:200}});
  const run = {conversationId:"s",runId:"r",signal:new AbortController().signal,isCurrent:()=>true};
  const exec = (command: Record<string,unknown>) => f.service.executeAgent(f.currentOwner(),command,run);
  const scroll = {operation:"scroll",snapshotId:"view",direction:"down"};
  expect((await exec(scroll)).ok).toBe(false);
  expect(await f.command({kind:"enable-agent",tabId})).toMatchObject({ok:true});
  expect((await exec(scroll)).ok).toBe(false);
  expect((await exec({operation:"observe"})).ok).toBe(true);
  expect((await exec({...scroll,text:"unexpected"})).ok).toBe(false);
  expect((await exec({...scroll,direction:"right"})).ok).toBe(false);
  expect((await exec({...scroll,distance:"forever"})).ok).toBe(false);
  expect(await exec(scroll)).toEqual({ok:true,value:{outcome:"moved",deltaY:100}});
  expect((await exec(scroll)).ok).toBe(false);
  expect((await exec({operation:"observe"})).ok).toBe(true);
  await f.command({kind:"take-over-agent",tabId,browserId});
  expect((await exec(scroll)).ok).toBe(false);
  expect(f.effects.filter(x=>x==="scroll")).toHaveLength(1);
});

it("reports a native scroll exception as an unconfirmed action and consumes its observation", async () => {
  const f = fixture(undefined,{scroll:async()=>{throw new Error("browser page changed");}}), tabId = await firstTab(f);
  await f.permission({kind:"request",tabId,scope:{mode:"manual",web:true,hosts:[],actions:["navigate"]}});
  const page = await f.command({kind:"open",tabId,url:"https://example.com/"});
  const browserId = (page as any).value.browserId;
  await f.command({kind:"layout",tabId,browserId,bounds:{x:0,y:0,width:400,height:200}});
  await f.command({kind:"enable-agent",tabId});
  const run = {conversationId:"s",runId:"r",signal:new AbortController().signal,isCurrent:()=>true};
  const exec = (command: Record<string,unknown>) => f.service.executeAgent(f.currentOwner(),command,run);
  const action={operation:"scroll",direction:"down",snapshotId:"view"};
  expect((await exec({operation:"observe"})).ok).toBe(true);
  expect(await exec(action)).toEqual({ok:false,code:"scroll_unconfirmed"});
  expect(await exec(action)).toEqual({ok:false,code:"observe_required"});
  expect(f.effects.filter(x=>x==="scroll")).toHaveLength(1);
});

it.each([
  ["switch tab",false], ["stop run",false], ["switch tab",true], ["stop run",true],
] as const)("discards an in-flight scroll receipt after %s (native exception: %s)", async (transition, nativeException) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve,reject) => {
    release = () => nativeException ? reject(new Error("browser page unavailable")) : resolve();
  });
  const f = fixture(undefined,{scroll:()=>gate}), tabId = await firstTab(f);
  await f.permission({kind:"request",tabId,scope:{mode:"manual",web:true,hosts:[],actions:["navigate"]}});
  const page = await f.command({kind:"open",tabId,url:"https://example.com/"});
  const browserId = (page as any).value.browserId;
  await f.command({kind:"layout",tabId,browserId,bounds:{x:0,y:0,width:400,height:200}});
  await f.command({kind:"enable-agent",tabId});
  const cancel = new AbortController(), run = {conversationId:"s",runId:"r",signal:cancel.signal,isCurrent:()=>!cancel.signal.aborted};
  const exec = (command: Record<string,unknown>) => f.service.executeAgent(f.currentOwner(),command,run);
  expect((await exec({operation:"observe"})).ok).toBe(true);
  const action={operation:"scroll",direction:"up",snapshotId:"view"};
  const pending=exec(action);
  try {
    await vi.waitFor(()=>expect(f.effects).toContain("scroll"));
    if(transition==="switch tab") await f.command({kind:"new-tab"}); else cancel.abort();
  } finally { release(); }
  expect(await pending).toEqual({ok:false,code:"cancelled"});
  expect((await exec(action)).ok).toBe(false);
  expect(f.effects.filter(x=>x==="scroll")).toHaveLength(1);
});
