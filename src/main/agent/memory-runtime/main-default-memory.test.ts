import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
// Real SQLite / filesystem integration cases: the 5 s default is too tight on CI runners, so this file allows 30 s. Other files keep the default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
import { AgentRunStore } from "../loop/run-store";
import { createHmac, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { RecordCodec } from "../../memory/core/record-codec";
import { canonicalJson } from "../../memory/core/repository-types";
import type { MemoryBatchWorkerCommand, MemoryBatchWorkerResult } from "../../memory/core/memory-batch-worker-contract";
import { openMemoryRepository } from "../../memory/database/repository";
import { createActiveChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { createTranscriptSink } from "../loop/transcript-sink";
import { getAdapterForConfig } from "../../model/providers";
import { initializeStorageContext } from "../../base/storage/storage-context";
import { resolveRuntimeProfile } from "../../base/identity/runtime-profile";
import type { FireflyRunOptions } from "../runtime/firefly-agent";
import type { ModelSettings } from "../../model/config/model-settings";
import { getCustomEndpointProvider } from "../../../shared/custom-endpoint-state";
import { JSDOM } from "jsdom";
import { createMemoryEntriesPanel } from "../../../renderer/settings/memory/entries-panel";
import { createMemorySettingsIpc } from "../../memory/policy/memory-settings-ipc";
import { createMemoryAutomationSettingsIpc } from "../../memory/policy/memory-automation-settings-ipc";
import { createMemoryAutomationPanel } from "../../../renderer/settings/memory/automation-panel";
import type { MemoryPanelAction, MemoryPanelOutcome } from "../../../shared/memory-panel-contracts";
import { exactly } from "../../../shared/testing/error-code.test-support";
import { frameRunInsertion, RUN_INSERTION_FRAME_HEAD } from "../loop/run-insertion-framing";
import { IPC } from "../../../shared/ipc-channels";
import type { WorkspaceBindingOwner } from "../../features/sessions/workspace-binding-owner";

const isolatedAgentApp = vi.hoisted(() => ({ userData: "", credentialFixture: false, values: new Map<string, string>(), f2Home: "", f2Contents: undefined as any, f2Window: undefined as any, f2Dialog: vi.fn() }));
vi.mock("electron", () => ({ app: { isPackaged:false, getAppPath:()=>process.cwd(), getPath: (key: string) => isolatedAgentApp.f2Home && key !== "userData" ? (key === "home" ? isolatedAgentApp.f2Home : path.join(isolatedAgentApp.f2Home,key)) : isolatedAgentApp.userData },
  BrowserWindow:{getAllWindows:()=>[],fromWebContents:(sender:unknown)=>sender===isolatedAgentApp.f2Contents?isolatedAgentApp.f2Window:null},
  dialog:{showOpenDialog:isolatedAgentApp.f2Dialog},shell:{openPath:vi.fn()},
  ipcMain:{handle:vi.fn(),on:vi.fn(),removeHandler:vi.fn(),removeListener:vi.fn()},safeStorage: {
  isEncryptionAvailable: () => isolatedAgentApp.credentialFixture,
  encryptString: (value:string) => {
    if(!value.startsWith("synthetic-"))throw Error("not a synthetic credential");
    const id="fixture-key-"+isolatedAgentApp.values.size;
    isolatedAgentApp.values.set(id,value);return Buffer.from(id);
  },
  decryptString: (bytes:Buffer) => {
    const value=isolatedAgentApp.values.get(bytes.toString());
    if(!value)throw Error("unknown synthetic credential reference");
    return value;
  },
} }));

// Optional two-process acceptance. The caller supplies only a fresh random run id and
// synthetic fixture key. No caller-controlled path or existing desktop profile is accepted.
function separateOwnerFixture(){
  const phase=process.env.FIREFLY_TEST_SEARCH_OWNER_PHASE,tag=process.env.FIREFLY_TEST_SEARCH_OWNER_ID,key=process.env.FIREFLY_TEST_SEARCH_OWNER_KEY;
  if(!phase&&!tag&&!key)return undefined;
  if((phase!=="seed"&&phase!=="resume")||!tag||!/^[a-f0-9]{32}$/.test(tag)||!key||!/^[a-f0-9]{64}$/.test(key)
    ||process.env.FIREFLY_RUNTIME_PROFILE!=="smoke")throw Error("invalid isolated test phase");
  const root=path.join(path.resolve(os.tmpdir()),"ff-lifecycle-owner-"+tag),ticket=path.join(root,"run-id");
  if(phase==="seed"){fs.mkdirSync(root);fs.writeFileSync(ticket,tag,{flag:"wx"});}
  else if(fs.realpathSync.native(root)!==root||fs.readFileSync(ticket,"utf8")!==tag)throw Error("isolated fixture identity changed");
  return {phase,root,key:Buffer.from(key,"hex")};
}
const separateOwner=separateOwnerFixture();
const isolation = separateOwner?path.join(separateOwner.root,"application"):fs.mkdtempSync(path.join(os.tmpdir(), "default-memory-owner-"));
if(separateOwner?.phase==="seed")fs.mkdirSync(isolation);
const storage = initializeStorageContext(resolveRuntimeProfile({ argv: ["--firefly-profile=test", "--firefly-isolation-root=" + isolation], env: {}, isPackaged: false, productionAppData: path.join(os.tmpdir(), "synthetic-production-unopened") }));
// Match applyElectronPaths: the isolated profile directories already exist when Main starts.
for(const root of [storage.dataRoot,storage.sessionRoot,storage.logsRoot])fs.mkdirSync(root,{recursive:true});
const cleanups: Array<() => Promise<void>> = [];
const realLocalFetch=globalThis.fetch;
let trustedHistoryOwner: WorkspaceBindingOwner | undefined;
afterAll(()=>trustedHistoryOwner?.dispose());
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.unstubAllGlobals(); if(!separateOwner)fs.rmSync(path.join(storage.dataRoot, "transcripts"), { recursive: true, force: true }); });

// Only an owned, newly created test SQLite leaf may leave the shared synthetic
// profile, after its real owner closes. Each fixture therefore starts with an
// independent physical database; legacy cases never need a test-order trick.
function assertFixturePathAbsent(entry:string){
  try{fs.lstatSync(entry);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return;throw error;}
  throw Error("F2_FIXTURE_PATH_ALREADY_EXISTS");
}
function moveOwnedHistoryFixture(leaf:string,fixtureRoot:string){
  const target=path.join(fixtureRoot,"owned-session-events");
  const assertPlain=(entry:string)=>{
    const item=fs.lstatSync(entry);
    expect(item.isSymbolicLink()).toBe(false);expect(item.isFile()||item.isDirectory()).toBe(true);
    expect(path.relative(entry,fs.realpathSync.native(entry))).toBe("");return item;
  };
  for(const dir of [isolation,storage.dataRoot,fixtureRoot,leaf]){
    expect(path.isAbsolute(dir)).toBe(true);expect(assertPlain(dir).isDirectory()).toBe(true);
  }
  const within=(root:string,entry:string)=>{const relative=path.relative(root,entry);return !!relative&&!relative.startsWith("..")&&!path.isAbsolute(relative);};
  expect(within(isolation,storage.dataRoot)).toBe(true);
  expect(within(os.tmpdir(),fixtureRoot)).toBe(true);
  expect(leaf).toBe(path.join(storage.dataRoot,"session-events"));
  expect(within(fixtureRoot,target)).toBe(true);assertFixturePathAbsent(target);
  expect(fs.statSync(leaf).dev).toBe(fs.statSync(fixtureRoot).dev);
  if(process.platform==="win32"){
    // Node's lstat/realpath reject symbolic links and junctions, but do not
    // expose every Windows reparse attribute. Inspect each entry before
    // descending; no file body is read and no user-controlled command string.
    const powershell=path.join(process.env.SystemRoot??"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    const verify=" $ErrorActionPreference='Stop'; $q=New-Object 'System.Collections.Generic.Stack[object]'; $q.Push((Get-Item -LiteralPath $env:FF_TEST_OWN_SQLITE_LEAF -Force)); while($q.Count){$x=$q.Pop(); if($x.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'F2_FIXTURE_REPARSE_POINT'}; if($x.PSIsContainer){foreach($child in (Get-ChildItem -LiteralPath $x.FullName -Force)){$q.Push($child)}}} ";
    execFileSync(powershell,["-NoProfile","-NonInteractive","-Command",verify],{windowsHide:true,env:{...process.env,FF_TEST_OWN_SQLITE_LEAF:leaf},stdio:"pipe"});
  }
  function walk(dir:string){for(const name of fs.readdirSync(dir)){const entry=path.join(dir,name);expect(within(leaf,entry)).toBe(true);const stat=assertPlain(entry);if(stat.isDirectory())walk(entry);}}
  walk(leaf);fs.renameSync(leaf,target);assertFixturePathAbsent(leaf);
}

async function fixture(mode: "chat" | "work" | "code" = "chat", options: { trustedHistory?:boolean; reopenedSqlite?:boolean; sqliteAtStorageRoot?:boolean; lifecycleHooks?: import("../loop/lifecycle-hooks").RunLifecycleHooks; nativeProvider?: "responses" | "google-genai" | "ollama-native"; localAuto?: boolean; withoutRunReader?: boolean; withoutShadow?: boolean; batchJournal?: boolean; batchSimulationModel?: import("./main-batch-recovery").BatchSimulationModel; batchPreviewUseModel?: boolean; batchPreviewRestrictLoopback?: boolean; clock?: () => number;
    projectWire?: {
      prepared(count:number):void|Promise<void>;
      committed(state:Readonly<{revision:number;pending:boolean;witnessed:boolean;finalized:boolean}>):void;
    } } = {}) {
  const { createMainDefaultMemory } = await import("./main-default-memory");
  const paired=options.reopenedSqlite?separateOwner:undefined;
  const root=paired?path.join(paired.root,"test-owner"):fs.mkdtempSync(path.join(os.tmpdir(),"owner-sqlite-"));
  if(paired?.phase==="seed")fs.mkdirSync(root);
  const databasePath=path.join(root,"memory.sqlite"),key=paired?Buffer.from(paired.key):randomBytes(32);
  const openRepo=()=>openMemoryRepository({ databasePath, key, clock: Date.now, enableBatchJournal: options.batchJournal });
  let repo=openRepo();
  const commands: any[] = []; let pauseNaturalOperation: string | undefined;
  const transport = { sourceCommand: async (command: unknown) => { commands.push(command); return repo.sourceCommand(command); },
    contextCommand: async (command: unknown) => { commands.push(command); return repo.contextCommand(command); },
    policyCommand: async (command: unknown) => { commands.push(command); const c = command as any; if (c.kind === "naturalJob" && c.body.operation === pauseNaturalOperation) throw Error("SYNTHETIC_CRASH_BEFORE_APPLY"); return repo.policyCommand(command); } };
  const f = { root, repo, commands, transport, databasePath, key };
  const sender = Object.assign(new EventEmitter(), { id: 7, mainFrame: {}, isDestroyed: () => false, send: vi.fn() });
  const settingsSender = Object.assign(new EventEmitter(), { id: 99, mainFrame: {}, isDestroyed: () => false });
  const settingsWindow = { webContents: settingsSender, isDestroyed: () => false };
  const settingsEvent = { sender: settingsSender, senderFrame: settingsSender.mainFrame } as any;
  const trustedStore = options.trustedHistory ? await import("../../features/sessions/chats-store") : undefined;
  const targets = options.trustedHistory ? (await import("../../platform/interaction/active-chat-target")).activeChatTargetRegistry : createActiveChatTargetRegistry();
  const sessions = new Map<string, any>([["session-a", { id: "session-a", mode, messages: [], modelProfileId: "luna" }]]);
  const trustedIds=new Set<string>();
  let trustedHistoryOrder:string[]|undefined;
  const originalUserData=isolatedAgentApp.userData;
  const homeEnvironment=process.platform==="win32"?"USERPROFILE":"HOME",originalHome=process.env[homeEnvironment];
  const ownHistoryLeaf=path.join(storage.dataRoot,"session-events");
  if(trustedStore){
    sessions.clear();
    fs.mkdirSync(storage.dataRoot,{recursive:true});
    assertFixturePathAbsent(ownHistoryLeaf);
    isolatedAgentApp.userData=storage.dataRoot;
    isolatedAgentApp.f2Home=path.join(root,"isolated-home");
    for(const key of ["desktop","documents","downloads"])fs.mkdirSync(path.join(isolatedAgentApp.f2Home,key),{recursive:true});
    process.env[homeEnvironment]=isolatedAgentApp.f2Home;
    isolatedAgentApp.f2Contents=sender;
    isolatedAgentApp.f2Window={webContents:sender,isDestroyed:()=>false};
    trustedHistoryOwner??=(await import("../../features/sessions/workspace-binding-owner")).createWorkspaceBindingOwner();
  }
  const getSession=(id:string)=>trustedStore?.getSession(id)??sessions.get(id);
  let modelSelectionRevision = 0, beforeProjectRead: (() => Promise<void>) | undefined;
  const select = (id = "session-a") => targets.setActive({ sender: sender as any, sessionId: id, mode: getSession(id).mode, rendererTargetId: "renderer-" + id });
  if(!trustedStore)select();
  const config = options.nativeProvider === "responses" ? { provider: "ChatGPT（OpenAI）", model: "gpt-5.2", baseUrl: "https://api.openai.com/v1", apiKey: "synthetic-only", explicitTransport: "responses" as const }
    : options.nativeProvider === "google-genai" ? { provider: "Gemini（Google 原生）", model: "gemini-2.5-flash", baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "synthetic-only", explicitTransport: "google-genai" as const }
    : options.nativeProvider === "ollama-native"
    ? { provider: getCustomEndpointProvider("local"), model: "tiny-native-ollama", baseUrl: "http://127.0.0.1:11434", apiKey: "", explicitTransport: "ollama-native" as const, ollamaNative: {numCtx:4096,keepAliveSeconds:0} }
    : options.localAuto
    ? { provider: getCustomEndpointProvider("local"), model: "local-ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", explicitTransport: "openai" as const }
    : { provider: "OpenRouter", model: "openai/gpt-6-luna", baseUrl: "https://synthetic.invalid/v1", apiKey: "synthetic-only", explicitTransport: "openai" as const };
  const settings = { ...config, contextWindowTokens: 128000, chatRequestTimeoutSec: 300, modelProfiles: [{ id: "luna", ...config }], defaultModelProfileId: "luna" } as ModelSettings;
  // Native cross-session evidence must share the same synthetic storage root as its SQLite owner.
  if(options.sqliteAtStorageRoot)assertFixturePathAbsent(ownHistoryLeaf);
  const transcriptData=options.reopenedSqlite&&!paired&&!options.sqliteAtStorageRoot?path.join(root,"transcript-fixture"):storage.dataRoot;
  if(options.reopenedSqlite)fs.mkdirSync(transcriptData,{recursive:true});
  let store=new ConversationTranscriptStore(transcriptData), runStore=new AgentRunStore(root);
  const openOwner=()=>store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:transcriptData});
  let sqlite=options.reopenedSqlite||options.trustedHistory?openOwner():undefined;
  let opened = 0, closed = 0, nativeStarts = 0;
  let unavailable = false, nativeError: string | undefined;
  const sent: string[] = [], sentSignals: AbortSignal[] = [], probes: string[] = [];
  let naturalProbeOffline=false,beforeNaturalProbe:(()=>Promise<void>)|undefined;
  let respond = async (_request?:Request) => Response.json({ choices: [{ message: { role: "assistant", content: "synthetic answer" }, finish_reason: "stop" }] });
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => { const request = new Request(url, init);
    if (options.localAuto && new URL(request.url).pathname === "/api/ps") {
      probes.push(request.url);
      await beforeNaturalProbe?.();
      if(naturalProbeOffline)throw Error("synthetic offline capacity probe");
      return Response.json({ models: [{ name: config.model, context_length: 8192 }] });
    }
    sentSignals.push(request.signal); sent.push(await request.clone().text()); return respond(request); });
  const historyCommands: any[] = [];
  let projectSource:import("./run-evidence-source").PrepareRunEvidence|undefined;
  const makeMemory = () => {
    const instance=createMainDefaultMemory({
      ...(options.projectWire?{prepareRunEvidence:async (...args:Parameters<import("./run-evidence-source").PrepareRunEvidence>)=>{
        const prepared=await(projectSource?.(...args)??Promise.resolve([]));
        // Observe only envelope count. Never consume atSend outside the actual transport.
        await options.projectWire?.prepared(prepared.length);
        return prepared;
      }}:{}),
      clock:options.clock,lifecycleHooks:options.lifecycleHooks,getChatWindow:()=>({webContents:sender,isDestroyed:()=>false}) as any,
    getSettingsWindow: () => settingsWindow as any, targets, getSession, getSessionModelSelectionRevision: id => trustedStore?.getSessionModelSelectionRevision(id)??modelSelectionRevision,
    ...(trustedStore?{getSessionKind:(id:string)=>{
      const current=trustedStore.getSessionKind(id);if(current)return current;
      // Only legacy volatile fixtures may exist outside the real persisted store.
      const tmp=sessions.get(id);return tmp?.mode==="chat"&&tmp.temporary===true?{mode:"chat" as const,temporary:true}:null;
    },getSessionForWorkspaceAccess:trustedStore.getSessionForWorkspaceAccess,captureWorkspaceBindingForRun:trustedStore.captureWorkspaceBindingForRun}:{}),
    lookupSessionTitles: ids => trustedStore?.lookupSessionTitles(ids)??new Map(ids.map(id=>[id,sessions.get(id)?.title ?? ""])), listSessionIds: () => trustedHistoryOrder??trustedStore?.listSessions().map(x=>x.id)??[...sessions.keys()], store, ...(!options.withoutRunReader ? { runReader: runStore } : {}), settings: () => settings, batchSimulationModel: options.batchSimulationModel, batchPreviewUseModel: options.batchPreviewUseModel, batchPreviewRestrictLoopback: options.batchPreviewRestrictLoopback,
    openBackend: async () => { opened++; return { transport: { ...f.transport,
      recallCommand:async (command:unknown)=>{
        if((command as {kind?:string}).kind==="projectRead"&&beforeProjectRead){
          const pause=beforeProjectRead;beforeProjectRead=undefined;await pause();
        }
        const result=f.repo.recallCommand(command);
        if(options.projectWire&&(command as {kind?:string}).kind==="projectCas"){
          const row=result as import("../../memory/recall/project-journal").ProjectJournal;
          options.projectWire.committed({revision:row.fileRevision,pending:!!row.pendingDigest,witnessed:!!row.pendingStamp,
            finalized:!!row.fileDigest&&!!row.fileStamp&&!row.pendingDigest&&!row.pendingStamp&&!row.pendingWriter});
        }
        return result;
      },historyCommand:async (command:unknown)=>{historyCommands.push(command);return f.repo.historyCommand(command);}},
      ...(options.batchJournal ? { batchSimulation: true as const, batchJournal: { async memoryBatchCommand<C extends MemoryBatchWorkerCommand>(command:C) {
        commands.push({kind:"batchJournal",operation:command.operation});
        return f.repo.memoryBatchCommand(command) as MemoryBatchWorkerResult<C>;
      } } } : {}),
      close: async () => { closed++; }, endpointFactory: async () => {
        nativeStarts++; if (nativeError) throw Error(nativeError); if (unavailable) throw Error("MEMORY_HISTORY_NATIVE_UNAVAILABLE");
        let disposed = false;
        return { rootIdentity: { volumeSerial: 42, fileIndex: "1111111111111111" },
          assertLive() { if (disposed) throw Error("dead synthetic native"); },
          async dispose() { disposed = true; }, async read(components: readonly string[], maxBytes: number) {
            const file = path.join(storage.dataRoot, "transcripts", ...components);
            if (!fs.existsSync(file)) throw Error("history-leaf-missing"); const bytes = fs.readFileSync(file);
            if (bytes.length > maxBytes) throw Error("history-invalid-budget");
            return { bytes, identity: { volumeSerial: 42, fileIndex: components[1] === "snapshot.json" ? "bbbbbbbbbbbbbbbb" : "aaaaaaaaaaaaaaaa" } };
          } };
      } }; } });
    if(options.projectWire)projectSource=instance.projectLessons.prepare;
    return instance;
  };
  let memory = makeMemory();
  const event = { sender, senderFrame: sender.mainFrame } as any;
  const handlers=new Map<string,(event:any,payload?:any)=>any>();
  let ipcScope:import("../../base/ipc/ipc-scope").IpcScope|undefined;
  const registerTrusted=async()=>{
    if(!trustedStore)return;
    ipcScope?.dispose();
    const {createIpcScope}=await import("../../base/ipc/ipc-scope");
    ipcScope=createIpcScope({handle:(channel,fn)=>handlers.set(channel,fn),on:()=>{},removeHandler:channel=>handlers.delete(channel),removeListener:()=>{}});
    const {registerChatsIpc}=await import("../../features/sessions/chats-ipc");
    registerChatsIpc(ipcScope,{memory,workspaceBindingOwner:trustedHistoryOwner,getChatContents:()=>sender as any,isPrimaryModelBusy:()=>false});
  };
  const invoke=(channel:string,payload?:unknown)=>handlers.get(channel)!(event,payload);
  const createTrusted=(mode:"chat"|"work"|"code",title?:string)=>{
    if(!trustedStore)throw Error("trusted history fixture required");
    const created=invoke(IPC.CHATS_CREATE,{mode,title});trustedIds.add(created.id);
    trustedStore.setSessionModelProfile(created.id,"luna");return created.id as string;
  };
  // A real persisted legacy row, not a registered fresh APPEND: it must not
  // receive an origin receipt. Used solely to test unknown ranked candidates.
  const createUnprovenHistory=async(title:string,text:string)=>{
    if(!trustedStore)throw Error("trusted history fixture required");
    const message={id:"legacy-"+crypto.randomUUID(),role:"user" as const,content:text};
    const created=trustedStore.createSession({mode:"chat",title,modelProfileId:"luna",initialMessages:[message]});
    trustedIds.add(created.id);
    await store.append(created.id,{id:message.id,kind:"user",turnId:message.id,revision:1,payload:{text}});
    return created.id;
  };
  const orderTrustedHistory=(ids:string[])=>{
    if(!trustedStore)throw Error("trusted history fixture required");
    expect([...ids].sort()).toEqual(trustedStore.listSessions().map(x=>x.id).sort());
    trustedHistoryOrder=[...ids];
  };
  // Inject only after the actual owned SQLite read succeeds. No authority,
  // receipt, or successful transcript is fabricated by this fault seam.
  const faultOwnedHistoryRead=(id:string,initial:"missing"|"no-owner"|Error)=>{
    if(!trustedStore)throw Error("trusted history fixture required");
    const original=store.readOwnedSqliteHistory.bind(store);
    let fault=initial,calls=0;
    vi.spyOn(store,"readOwnedSqliteHistory").mockImplementation((session,root,limit)=>{
      const actual=original(session,root,limit);
      if(session!==id)return actual;
      expect(actual?.status).toBe("read");calls++;
      if(fault instanceof Error)throw fault;
      return fault==="missing"?{status:"missing"}:undefined;
    });
    return {get calls(){return calls;},set(next:typeof fault){fault=next;}};
  };
  const bindTrusted=async(id:string,mode:"work"|"code",directory:string)=>{
    if(!trustedStore)throw Error("trusted history fixture required");
    fs.mkdirSync(directory,{recursive:true});select(id);isolatedAgentApp.f2Dialog.mockResolvedValueOnce({canceled:false,filePaths:[directory]});
    const pick=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode,sessionId:id});
    expect(pick).toMatchObject({ok:true,selectionRef:expect.any(String)});
    expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:pick.path,selectionRef:pick.selectionRef})).toMatchObject({ok:true});
    const scope=trustedStore.captureWorkspaceBindingForRun(id,mode);expect(scope?.directoryCurrent()).toBe(true);return scope!;
  };
  const clearTrusted=(id:string)=>{if(!trustedStore)throw Error("trusted history fixture required");return trustedStore.clearWorkspaceBinding(id);};
  cleanups.push(async () => {
    if(!trustedStore){try{await memory.close();}finally{sqlite?.close();repo.close();if(options.sqliteAtStorageRoot)moveOwnedHistoryFixture(ownHistoryLeaf,root);if(!paired)fs.rmSync(root,{recursive:true,force:true});}return;}
    let completed=false;
    try{
      await memory.close();ipcScope?.dispose();
      for(const id of trustedIds){await store.deleteConversation(id);trustedStore.deleteSession(id);}
      completed=true;
    }finally{
      isolatedAgentApp.userData=originalUserData;isolatedAgentApp.f2Home="";isolatedAgentApp.f2Contents=undefined;isolatedAgentApp.f2Window=undefined;
      if(originalHome===undefined)delete process.env[homeEnvironment];else process.env[homeEnvironment]=originalHome;
      sqlite?.close();repo.close();
    }
    if(completed){moveOwnedHistoryFixture(ownHistoryLeaf,root);fs.rmSync(root,{recursive:true,force:true});}
  });
  await registerTrusted();
  async function user(id = "session-a", content = "I prefer PowerShell", messageId = "u1", at = 1000) {
    const message = { id: messageId, role: "user" as const, content };
    if(trustedStore&&sessions.get(id)?.temporary!==true)expect(await invoke(IPC.CHATS_APPEND,{id,message})).toMatchObject({id});
    else await memory.appendUser(event, id, message, () => { sessions.get(id).messages.push(message); });
    await store.append(id, { id: messageId, kind: "user", turnId: messageId, revision: 1, at, payload: { text: content } });
  }
  function input(id = "session-a", runId = "run-a"): FireflyRunOptions {
    const mode=getSession(id).mode;
    return { settings: { ...config, contextWindowTokens: options.localAuto ? 8192 : 128000 }, conversationId: id, conversationMode: mode, runId,
      ...(trustedStore?{workspaceAuthority:trustedStore.captureWorkspaceBindingForRun(id,mode)??undefined}:{}),
      transcriptSink: createTranscriptSink({ store, conversationId: id, runId, assistantTurnId: "assistant-" + runId }),
      messages: [{ role: "user", content: "caller history is not authority" }], timeoutMs: 5000, toolSystemContent: "", soulSystemBaseContent: "" };
  }
  const call = () => ({ adapter: getAdapterForConfig(config), config, request: { model: config.model, stream: false, messages: [{ role: "user" as const, content: "caller history is not authority" }] }, timeoutMs: 5000 });
  async function reopenPhysicalOwners(){
    if(!sqlite)throw Error("isolated SQLite owner required");
    await memory.close();sqlite.close();repo.close();
    store=new ConversationTranscriptStore(transcriptData);sqlite=openOwner();repo=openRepo();f.repo=repo;runStore=new AgentRunStore(root);
    memory=makeMemory();await registerTrusted();
  }
  return { ...f, getSession, invoke, reopenPhysicalOwners, get repo(){return repo;},get memory() { return memory; }, get runStore(){return runStore;}, sender, targets, event, settingsEvent, settingsWindow, sessions, settings, config, get store(){return store;}, user, input, call, select, sent, sentSignals, probes, historyCommands,createTrusted,bindTrusted,clearTrusted,createUnprovenHistory,orderTrustedHistory,faultOwnedHistoryRead,
    chooseModel: (profileId: string) => { sessions.get("session-a").modelProfileId = profileId; modelSelectionRevision++; },
    pauseNextProjectRead: (pause: () => Promise<void>) => { beforeProjectRead = pause; },
    pauseNatural: (operation?: string) => { pauseNaturalOperation = operation; }, stopProbe:()=>{naturalProbeOffline=true;}, holdProbe:(hold?:()=>Promise<void>)=>{beforeNaturalProbe=hold;}, restart: async () => { await memory.close(); memory = makeMemory(); },
    nativeFailure: (code: string) => { nativeError = code; }, unavailable: () => { unavailable = true; }, respond: (fn: typeof respond) => { respond = fn; },
    get opened() { return opened; }, get closed() { return closed; }, get nativeStarts() { return nativeStarts; } };
}

it("rejects a project grant without a fresh Main scope even when its numeric revision matches", async () => {
  const f = await fixture("work");
  f.sessions.get("session-a").workspaceBinding = { workspaceRoot: f.root, boundAt: 1, bindingId: "initial-root" };
  const read = () => f.memory.projectLessonGrant(f.event, "session-a");
  const original = await read();
  await expect(f.memory.projectLessonGrant(f.event, "session-a", { op: "write", enabled: true, revision: original.revision } as never))
    .rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  expect(await read()).toMatchObject({ write: false, read: false, revision: original.revision });
});

it("keeps a project permission click bound to its original workspace and saved model even across a selection round trip", async () => {
  const f = await fixture("work"), session = f.sessions.get("session-a");
  const read = () => f.memory.projectLessonGrant(f.event, "session-a");
  const change = (snapshot: Awaited<ReturnType<typeof read>>, enabled = true) => f.memory.projectLessonGrant(f.event, "session-a", {
    op: "write", enabled, revision: snapshot.revision, scopeNonce: snapshot.scopeNonce,
  } as never);
  function bind(name: string, bindingId: string) {
    const workspaceRoot = path.join(f.root, name);
    fs.mkdirSync(workspaceRoot, { recursive: true });
    session.workspaceBinding = { workspaceRoot, boundAt: 1, bindingId };
  }
  bind("project-a", "binding-a");
  const a = await read();
  bind("project-b", "binding-b");
  expect((await read()).revision).toBe(a.revision);
  await expect(change(a)).rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  expect((await read()).write).toBe(false);
  bind("project-a", "binding-a-new-incarnation");
  expect((await read()).revision).toBe(a.revision);
  await expect(change(a)).rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  bind("project-b", "binding-b-new-incarnation");
  const b = await read();
  f.settings.modelProfiles!.push({ ...f.settings.modelProfiles![0], id: "second-model", model: "other-synthetic-model" });
  f.chooseModel("second-model");
  await expect(change(b)).rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  const roundTrip = await read();
  f.chooseModel("luna"); f.chooseModel("second-model");
  await expect(change(roundTrip)).rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  const sameId = await read();
  f.settings.modelProfiles![1].apiKey = "unrelated-synthetic-test-key";
  await expect(change(sameId)).rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  const reconfigured = await read();
  f.settings.modelProfiles![1].apiKey = "one-different-synthetic-profile-save";
  f.memory.refreshModels();
  f.settings.modelProfiles![1].apiKey = "unrelated-synthetic-test-key";
  f.memory.refreshModels();
  await expect(change(reconfigured)).rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  const current = await read();
  expect(current).toMatchObject({write:false, read:false, scopeNonce:expect.any(String)});
  expect(current.target).toEqual({sessionId:"session-a",bindingId:"binding-b-new-incarnation",profileId:"second-model"});
  expect(await change(current)).toMatchObject({ write: true, read: false, revision: current.revision+1 });
  await expect(change(current, false)).rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  expect((await read()).write).toBe(true);
});

it("an expired project grant click cannot mutate its original project", async () => {
  let now = Date.now();
  const f = await fixture("work", { clock: () => now });
  f.sessions.get("session-a").workspaceBinding = { workspaceRoot: f.root, boundAt: 1, bindingId: "initial-root" };
  const read = () => f.memory.projectLessonGrant(f.event, "session-a");
  const old = await read();
  now += 30_000;
  await expect(f.memory.projectLessonGrant(f.event, "session-a", {
    op: "write", enabled: true, revision: old.revision, scopeNonce: old.scopeNonce,
  })).rejects.toThrow(exactly("MEMORY_PROJECT_STALE"));
  expect(await read()).toMatchObject({ write: false, read: false, revision: old.revision });
});

it.each(["before submit", "while journal is pending"])("rejects a project permission click when the foreground returns to the same session (%s)", async timing => {
  const f = await fixture("work");
  const binding = { workspaceRoot: f.root, boundAt: 1, bindingId: "same-project" };
  f.sessions.get("session-a").workspaceBinding = binding;
  f.sessions.set("session-b", { id: "session-b", mode: "work", modelProfileId: "luna", workspaceBinding: binding, messages: [] });
  const read = () => f.memory.projectLessonGrant(f.event, "session-a");
  const old = await read();
  const submit = () => f.memory.projectLessonGrant(f.event, "session-a", {
    op: "write", enabled: true, revision: old.revision, scopeNonce: old.scopeNonce,
  });
  let attempted: Promise<unknown>;
  if (timing === "while journal is pending") {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    f.pauseNextProjectRead(async () => { enter(); await held; });
    attempted = submit().catch(error => String(error.message));
    await entered;
    f.select("session-b"); f.select("session-a");
    release();
  } else {
    f.select("session-b"); f.select("session-a");
    attempted = submit().catch(error => String(error.message));
  }
  expect(await attempted).toBe("MEMORY_PROJECT_STALE");
  expect(await read()).toMatchObject({ write: false, read: false, revision: old.revision });
});

it("does not apply a project permission click if the scope changes while the journal read is pending", async () => {
  const f = await fixture("code"), session = f.sessions.get("session-a");
  for (const project of ["old-root", "new-root"]) fs.mkdirSync(path.join(f.root, project));
  const old = { workspaceRoot: path.join(f.root,"old-root"), boundAt: 1, bindingId: "old-binding" };
  const next = { workspaceRoot: path.join(f.root,"new-root"), boundAt: 1, bindingId: "new-binding" };
  session.workspaceBinding = old;
  const read = () => f.memory.projectLessonGrant(f.event, "session-a");
  const original = await read();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  f.pauseNextProjectRead(async () => { enter(); await held; });
  const attempted = f.memory.projectLessonGrant(f.event, "session-a", {
    op: "write", enabled: true, revision: original.revision, scopeNonce: original.scopeNonce,
  } as never).catch(error => String(error.message));
  await entered;
  session.workspaceBinding = next;
  release();
  expect(await attempted).toBe("MEMORY_PROJECT_STALE");
  expect(await read()).toMatchObject({ write: false, revision: original.revision });
  session.workspaceBinding = old;
  expect(await read()).toMatchObject({ write: false, revision: original.revision });
});

it("rejects forged desktop authority before opening storage or writing metadata", async () => {
  const f = await fixture(); let writes = 0;
  await expect(f.memory.appendUser({ ...f.event, senderFrame: {} }, "session-a", { id: "u", role: "user", content: "x" }, () => { writes++; })).rejects.toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
  await expect(f.memory.openRun(f.input())).rejects.toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
  expect(writes).toBe(0); expect(f.opened).toBe(0);
});

it.each(["chat", "work", "code"] as const)("runs ordinary %s through real SQLite S/M with the saved nondefault profile", async mode => {
  const f = await fixture(mode), before = JSON.stringify(f.settings); await f.user();
  const admission = f.memory.authorizeRun(f.event, "session-a")!;
  const input = f.input(), run = await f.memory.openRun(input);
  const sink = run.bindSink(input.transcriptSink!);
  await expect(run.call(f.call())).resolves.toMatchObject({ text: "synthetic answer" });
  await sink.appendAssistant({ message: { role: "assistant", content: "synthetic answer" } });
  expect(f.sent).toHaveLength(1); expect(f.sent[0]).toContain("I prefer PowerShell"); expect(f.sent[0]).toContain("openai/gpt-6-luna");
  expect(f.sent[0]).not.toContain("caller history is not authority");
  expect((await f.store.read("session-a")).entries.map(entry => entry.kind)).toEqual(["user", "assistant"]);
  expect(f.commands.some((command: any) => command.kind === "claim")).toBe(true);
  expect(f.nativeStarts).toBe(0); expect(JSON.stringify(f.settings)).toBe(before);
  await run.close(); admission.release(); await f.memory.close(); expect(f.opened).toBe(1); expect(f.closed).toBe(1);
});

it("rejects cloned or mismatched canonical sinks and missing saved profiles", async () => {
  const f = await fixture(); await f.user(); f.memory.authorizeRun(f.event, "session-a");
  const input = f.input();
  await expect(f.memory.openRun({ ...input, transcriptSink: { ...input.transcriptSink! } })).rejects.toThrow(exactly("MEMORY_CONTEXT_STREAM_SINK_DENIED"));
  await expect(f.memory.openRun({ ...input, runId: "forged-run" })).rejects.toThrow(exactly("MEMORY_CONTEXT_STREAM_SINK_DENIED"));
  f.sessions.get("session-a").modelProfileId = "not-saved";
  await expect(f.memory.openRun(input)).rejects.toThrow(exactly("MEMORY_RUN_PROFILE_DENIED")); expect(f.sent).toHaveLength(0);
});

async function primeHistory(f:Awaited<ReturnType<typeof fixture>>,id='session-a'){
 f.select(id);const admission=f.memory.authorizeRun(f.event,id),run=await f.memory.openRun(f.input(id,'prime-'+crypto.randomUUID()));
 try{await run.call(f.call())}finally{await run.close();admission.release()}f.sent.length=0;
}
it("shares one backend between sessions and queries only other authorized history", async () => {
  const f = await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat");f.select(a);
  await f.user(a, "harbor prior discussion"); await f.store.checkpoint(a);
  await primeHistory(f,a);
  const b=f.createTrusted("code");f.select(b);
  await f.user(b, "harbor current question"); f.memory.authorizeRun(f.event, b);
  const input = f.input(b, "run-b"), run = await f.memory.openRun(input);
  await run.call(f.call()); await run.bindSink(input.transcriptSink!).appendAssistant({ message: { role: "assistant", content: "answer" } });
  expect(f.opened).toBe(1); expect(f.sent[0]).toContain("harbor prior discussion");
  expect(run.getMemoryUse?.()).toEqual({facts:0,historyMatches:1,historyCoverage:"complete"});
  const puts = f.historyCommands.filter(command => command.kind === "put");
  expect(puts.length).toBeGreaterThan(0); expect(JSON.stringify(puts)).not.toContain(`"sessionId":"${b}"`);
  expect(f.memory.getHistoryCoverage(b)).toMatchObject({ status: "complete", selected: 1, covered: 1 });
});

it.each(["snapshot", "helper"])("excludes unproved legacy history before reaching missing %s without repair or legacy fallback", async missing => {
  const f = await fixture(); await f.user("session-a", "harbor prior discussion");
  if (missing === "helper") { await f.store.checkpoint("session-a"); f.unavailable(); }
  const prior = fs.readFileSync(path.join(storage.dataRoot, "transcripts", "session-a", "transcript.jsonl"));
  f.sessions.set("session-b", { id: "session-b", mode: "work", messages: [], modelProfileId: "luna" }); f.select("session-b");
  await f.user("session-b", "harbor question"); f.memory.authorizeRun(f.event, "session-b");
  const run = await f.memory.openRun(f.input("session-b", "run-b"));
  await expect(run.call(f.call())).resolves.toMatchObject({ text: "synthetic answer" });
  expect(f.nativeStarts).toBe(0); expect(f.historyCommands.some(command=>command.kind==="put")).toBe(false);
  expect(f.memory.getHistoryCoverage("session-b")).toMatchObject({ selected: 0, covered: 0 });
  expect(f.sent).toHaveLength(1); expect(f.sent[0]).not.toContain("harbor prior discussion"); expect(fs.readFileSync(path.join(storage.dataRoot, "transcripts", "session-a", "transcript.jsonl"))).toEqual(prior);
  if (missing === "snapshot") expect(fs.existsSync(path.join(storage.dataRoot, "transcripts", "session-a", "snapshot.json"))).toBe(false);
});

it("denies invalid attachment references before metadata commit", async () => {
  const f = await fixture(); let committed = false;
  await expect(f.memory.appendUser(f.event, "session-a", { id: "u", role: "user", content: "file", attachments: [{ id: "file" }] } as any, () => { committed = true; })).rejects.toThrow(exactly("MEMORY_ATTACHMENT_DENIED"));
  expect(committed).toBe(false); expect(f.opened).toBe(0);
});

it("uses an existing saved default when legacy settings omit the default ID, without writing settings", async () => {
  const f = await fixture(); await f.user(); delete f.sessions.get("session-a").modelProfileId; delete f.settings.defaultModelProfileId;
  const before = JSON.stringify(f.settings); f.memory.authorizeRun(f.event, "session-a");
  const run = await f.memory.openRun(f.input()); expect(JSON.stringify(f.settings)).toBe(before); await run.close();
});

it("admission release revokes runs without accepting a replacement plain signal", async () => {
  const f = await fixture(); await f.user(); const admission = f.memory.authorizeRun(f.event, "session-a");
  const run = await f.memory.openRun(f.input()); admission.release();
  expect(admission.signal.aborted).toBe(true);
  await expect(run.call(f.call())).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
  await expect(f.memory.openRun({ ...f.input(), signal: new AbortController().signal })).rejects.toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
  expect(f.sent).toHaveLength(0); await run.close(); admission.release();
  f.select(); const second = f.memory.authorizeRun(f.event, "session-a"); const next = await f.memory.openRun(f.input("session-a", "run-next"));
  second.release(); await expect(next.call(f.call())).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED")); await next.close();
});

it.each(["edit", "delete"])("%s invalidates the previous source and run before metadata mutation", async mutation => {
  const f = await fixture(); await f.user(); const admission = f.memory.authorizeRun(f.event, "session-a");
  const run = await f.memory.openRun(f.input()); let committed = false;
  await f.memory.mutate(f.event, "session-a", ["u1"], () => {
    expect(admission.signal.aborted).toBe(true);
    expect(f.commands.some(command => command.kind === "reserve")).toBe(true);
    committed = true;
    if (mutation === "edit") f.sessions.get("session-a").messages[0].content = "changed";
    else f.sessions.get("session-a").messages = [];
  });
  expect(committed).toBe(true); await expect(run.call(f.call())).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
  expect(f.sent).toHaveLength(0);
});

it("fails closed while a second run would contend for the canonical session observer", async () => {
  const f = await fixture(); await f.user(); f.memory.authorizeRun(f.event, "session-a");
  const first = await f.memory.openRun(f.input());
  await expect(f.memory.openRun(f.input("session-a", "run-b"))).rejects.toThrow(exactly("MEMORY_CONTEXT_RUN_ACTIVE"));
  await first.close(); const next = await f.memory.openRun(f.input("session-a", "run-c")); await next.close();
});

it("publishes one close promise before synchronous cancellation callbacks can reenter", async () => {
  const f = await fixture(); await f.user(); const admission = f.memory.authorizeRun(f.event, "session-a");
  let reentrant: Promise<void> | undefined;
  admission.signal.addEventListener("abort", () => { reentrant = f.memory.close(); }, { once: true });
  const closing = f.memory.close(); expect(reentrant).toBe(closing); await closing; expect(f.closed).toBe(1);
});

it("waits for the actual pending provider settlement before closing the backend", async () => {
  const f = await fixture(); await f.user(); f.memory.authorizeRun(f.event, "session-a");
  const input = f.input(), run = await f.memory.openRun(input), sink = run.bindSink(input.transcriptSink!);
  let arrived!: () => void, finish!: (response: Response) => void;
  const started = new Promise<void>(resolve => { arrived = resolve; });
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  f.respond(async () => { arrived(); return pending; });
  const call = run.call(f.call()); const rejection = expect(call).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
  await started; let acknowledged = false;
  const closing = f.memory.close().then(() => { acknowledged = true; });
  await new Promise<void>(setImmediate); expect(f.closed).toBe(0); expect(acknowledged).toBe(false);
  await expect(sink.appendAssistant({ message: { role: "assistant", content: "late" } })).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
  finish(Response.json({ choices: [{ message: { role: "assistant", content: "late" }, finish_reason: "stop" }] }));
  await rejection; await closing; expect(f.closed).toBe(1);
  expect((await f.store.read("session-a")).entries.map(entry => entry.kind)).toEqual(["user"]);
});

it("reports an exhausted history excerpt budget as an incomplete result, not as complete coverage", async () => {
  const f = await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat");f.select(a);
  await f.user(a, "harbor " + "x".repeat(7000)); await f.store.checkpoint(a);
  await primeHistory(f,a);
  const b=f.createTrusted("code");f.select(b);
  await f.user(b, "harbor current question"); f.memory.authorizeRun(f.event, b);
  const run = await f.memory.openRun(f.input(b, "run-b"));
  await expect(run.call(f.call())).resolves.toMatchObject({ text: "synthetic answer" });
  expect(f.memory.getHistoryCoverage(b)).toMatchObject({ status: "insufficient", selected: 1, covered: 1, retrieval: "excerpt-budget-exhausted" });
  expect(f.memory.getHistoryCoverage(b).diagnostics).toContain("MEMORY_HISTORY_EXCERPT_BUDGET_EXHAUSTED");
  expect(f.sent[0]).toContain("历史检索结果不完整"); expect(f.sent[0]).toContain("MEMORY_HISTORY_EXCERPT_BUDGET_EXHAUSTED"); expect(f.sent[0]).toContain("不能据此断言历史不存在");
  await run.close();
});

it("returns a labelled excerpt of an oversized earlier conversation instead of dropping it, and tells the model it is partial", async () => {
  const f = await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat");f.select(a);
  // One real user APPEND and one admitted run with complete paired rounds.
  // Separate user turns yield separate small docs; separate runs on the old
  // event cannot re-sign it. Preserve one true oversized canonical document.
  await f.user(a,"start of an old discussion","ua");
  const admission=f.memory.authorizeRun(f.event,a),input=f.input(a,"old-long-run"),sourceRun=await f.memory.openRun(input),sink=sourceRun.bindSink(input.transcriptSink!);
  try{
    for(let i=1;i<20;i++){
      const content=(i===9?"zebra passport ":"filler "+i+" ")+"y".repeat(700),callId="excerpt-lookup-"+i,roundId="excerpt-round-"+i;
      f.respond(async()=>Response.json({choices:[{message:{role:"assistant",content,...(i<19?{tool_calls:[{id:callId,type:"function",function:{name:"lookup",arguments:"{}"}}]}:{})},finish_reason:i<19?"tool_calls":"stop"}]}));
      const call=f.call(),result=await sourceRun.call({...call,request:{...call.request,tools:[{name:"lookup",description:"Synthetic lookup",parameters:{type:"object"}}]}});
      expect(result.text).toBe(content);
      expect(result.finishReason).toBe(i<19?"tool_calls":"stop");
      expect(result.toolCalls).toHaveLength(i<19?1:0);
      const assistantEntryId=await sink.appendAssistant({roundId,message:result.assistantMessage});
      if(i<19){expect(result.toolCalls[0]).toMatchObject({id:callId,name:"lookup",arguments:"{}"});await sink.appendToolResult({assistantEntryId,roundId,message:{role:"tool",name:"lookup",toolCallId:callId,content:"Synthetic lookup completed."},outcome:"success"});}
    }
  }finally{await sourceRun.close();admission.release();}
  const entries=(await f.store.read(a)).entries;
  expect(entries.filter(e=>e.kind==="user")).toHaveLength(1);
  expect(entries.filter(e=>e.kind==="assistant")).toHaveLength(19);
  expect(entries.filter(e=>e.kind==="tool_result")).toHaveLength(18);
  expect(entries).toHaveLength(38);
  expect(entries.map(e=>e.seq)).toEqual(Array.from({length:38},(_,i)=>i+1));
  f.respond(async()=>Response.json({choices:[{message:{role:"assistant",content:"synthetic answer"},finish_reason:"stop"}]}));
  f.sent.length=0;
  await f.store.checkpoint(a);
  const b=f.createTrusted("code");f.select(b);
  await f.user(b, "zebra passport question", "ub"); f.memory.authorizeRun(f.event, b);
  const run = await f.memory.openRun(f.input(b, "run-b"));
  await expect(run.call(f.call())).resolves.toMatchObject({ text: "synthetic answer" });
  const request = f.sent[0];
  expect(request).toContain("zebra passport");
  expect(request).toContain("totalMessages"); expect(request).toContain("firstMessage"); expect(request).toContain("zebra passport");
  expect(request).not.toContain("filler 2 "); expect(request).not.toContain("filler 17 ");
  expect(request).toContain("并非完整会话"); expect(request).toContain("不能据此断言片段之外没有相关内容");
  expect(request).not.toContain("历史检索结果不完整");
  expect(f.memory.getHistoryCoverage(b)).toMatchObject({ status: "complete", selected: 1, covered: 1, retrieval: "complete", excerpted: 1 });
  expect(run.getMemoryUse?.()).toEqual({ facts: 0, historyMatches: 1, historyCoverage: "complete", historyExcerpted: true });
  await run.close();
});

async function twoDatedSessions(f: Awaited<ReturnType<typeof fixture>>, question: string) {
  const day = 86_400_000, now = Date.now();
  const a=f.createTrusted("chat");f.select(a);
  await f.user(a, "harbor recent plan", "ua", now - day); await f.store.checkpoint(a);
  await primeHistory(f,a);
  const c=f.createTrusted("chat");f.select(c);
  await f.user(c, "harbor old plan", "uc", now - 10 * day); await f.store.checkpoint(c);
  await primeHistory(f,c);
  const b=f.createTrusted("code");f.select(b);
  await f.user(b, question, "ub", now); f.memory.authorizeRun(f.event, b);
  const run = await f.memory.openRun(f.input(b, "run-b")); await run.call(f.call()); await run.close();
  return {request:f.sent[0],id:b};
}

it("limits history retrieval to the time window the user asked for and says so", async () => {
  const f = await fixture("chat",{trustedHistory:true}), {request,id} = await twoDatedSessions(f, "最近3天 harbor current question");
  expect(request).toContain("harbor recent plan"); expect(request).not.toContain("harbor old plan");
  expect(request).toContain("已按时间限定检索历史"); expect(request).toContain("过去 3 天");
  expect(f.memory.getHistoryCoverage(id)).toMatchObject({ status: "complete", temporal: "applied" });
});

it("retrieves across all time and sends no time notice when the question has no time intent", async () => {
  const f = await fixture("chat",{trustedHistory:true}), {request,id} = await twoDatedSessions(f, "harbor current question");
  expect(request).toContain("harbor recent plan"); expect(request).toContain("harbor old plan");
  expect(request).not.toContain("已按时间限定检索历史");
  expect(f.memory.getHistoryCoverage(id).temporal).toBeUndefined();
});

it("does not guess when the question names two different time windows", async () => {
  const f = await fixture("chat",{trustedHistory:true}), {request} = await twoDatedSessions(f, "昨天和上周 harbor current question");
  expect(request).toContain("harbor old plan"); expect(request).not.toContain("已按时间限定检索历史");
});

it("finds the authorized named history at position 32 with no transcript authority from its title", async () => {
  const f=await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat","Orion");f.select(a);
  await f.user(a,"Orion rendezvous marker aubergine"); await f.store.checkpoint(a);
  await primeHistory(f,a);
  const old:string[]=[];for(let i=0;i<31;i++)old.push(await f.createUnprovenHistory("unrelated","not verified"));
  const b=f.createTrusted("code");f.select(b);
  // Catalog order is a controlled fixture, never authority: all 31 old
  // records are actual canonical unknowns, and target stays exactly 32nd.
  f.orderTrustedHistory([...old,a,b]);
  await f.user(b,"Orion previous conversation");f.memory.authorizeRun(f.event,b);
  const run=await f.memory.openRun(f.input(b,"run-ranked"));
  try {await run.call(f.call()); expect(f.sent[0]).toContain("aubergine"); expect(f.sent[0]).not.toContain("not verified");
    expect(run.getMemoryUse?.()).toEqual({facts:0,historyMatches:1,historyCoverage:"partial"});
    expect(f.memory.getHistoryCoverage(b)).toMatchObject({selected:32,status:"insufficient"});
  } finally {await run.close();}
});

it("keeps complete coverage and sends no incomplete-result notice when the history fits its budgets", async () => {
  const f = await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat");f.select(a);
  await f.user(a, "harbor prior discussion"); await f.store.checkpoint(a);
  await primeHistory(f,a);
  const b=f.createTrusted("code");f.select(b);
  await f.user(b, "harbor current question"); f.memory.authorizeRun(f.event, b);
  const run = await f.memory.openRun(f.input(b, "run-b")); await run.call(f.call());
  expect(f.memory.getHistoryCoverage(b)).toMatchObject({ status: "complete", selected: 1, covered: 1, retrieval: "complete" });
  expect(f.sent[0]).not.toContain("历史检索结果不完整");
  await run.close();
});

it("refreshes coverage diagnostics when a retry fails for a different verified reason", async () => {
  const f = await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat");f.select(a);
  await f.user(a, "harbor prior discussion");await primeHistory(f,a);
  const b=f.createTrusted("work");f.select(b);
  await f.user(b, "harbor question"); f.memory.authorizeRun(f.event, b);
  const fault=f.faultOwnedHistoryRead(a,"no-owner");
  const run = await f.memory.openRun(f.input(b, "run-b"));
  await expect(run.call(f.call())).resolves.toMatchObject({ text: "synthetic answer" });
  expect(f.memory.getHistoryCoverage(b)).toMatchObject({status:"insufficient",selected:1,covered:0});
  expect(f.memory.getHistoryCoverage(b).diagnostics).toContain("MEMORY_HISTORY_ORIGIN_UNPROVEN");
  expect(fault.calls).toBeGreaterThan(0);const prior=fault.calls;fault.set("missing");
  await expect(run.call(f.call())).resolves.toMatchObject({ text: "synthetic answer" });
  expect(f.memory.getHistoryCoverage(b).diagnostics).toContain("MEMORY_HISTORY_COVERAGE_INSUFFICIENT");
  expect(f.memory.getHistoryCoverage(b).diagnostics).not.toContain("MEMORY_HISTORY_ORIGIN_UNPROVEN");
  expect(fault.calls).toBeGreaterThan(prior);expect(f.sent).toHaveLength(2);expect(f.sent.every(raw=>!raw.includes("harbor prior discussion"))).toBe(true);
  expect(f.nativeStarts).toBe(0);
});

it.each(['false','throw'])('retries a definitely uncommitted synchronous append after %s without minting provenance',async outcome=>{
 const f=await fixture(),message={id:'retry-user',role:'user' as const,content:'I prefer bash'};
 const attempt=f.memory.appendUser(f.event,'session-a',message,()=>{if(outcome==='throw')throw Error('synthetic-write-failure');return false});
 if(outcome==='throw')await expect(attempt).rejects.toThrow('synthetic-write-failure');else await expect(attempt).resolves.toBe(false);
 expect(f.commands.filter(command=>command.kind==='finish')).toHaveLength(0);
 await expect(f.memory.appendUser(f.event,'session-a',message,()=>{f.sessions.get('session-a').messages.push(message);return true})).resolves.toBe(true);
 expect(f.sessions.get('session-a').messages).toEqual([message]);
});

async function adjustment(f: Awaited<ReturnType<typeof fixture>>, options: { sessionId?: string; runId?: string; failure?: 'false' | 'throw' | 'finish' } = {}) {
 const { createRunAdjustmentPoller } = await import('../runtime/pending-adjustment');
 const sessionId=options.sessionId??'session-a', runId=options.runId??'run-a';
 let failure=options.failure,commits=0;
 const queue=[{id:'adjust-user',rawContent:'I prefer fish',visibleContent:'I prefer fish',enqueuedAt:1001,adjustRunId:runId}];
 const poller=createRunAdjustmentPoller(sessionId,runId,{
  getPendingMessages:id=>id===sessionId?structuredClone(queue):null,
  commitPendingAdjust(id,messageId,currentRun){
   commits++;
   if(failure==='false')return {ok:false,error:'write-failed'};
   if(failure==='throw')throw Error('synthetic-adjust-write-failure');
   const item=queue.find(item=>item.id===messageId&&item.adjustRunId===currentRun);
   if(!item||id!==sessionId)return {ok:false,error:'not-found'};
   const messages=f.sessions.get(id).messages;
   // 'finish' leaves history committed but unreadable as a user event, so the source receipt cannot be minted.
   messages.push({id:messageId,role:'user',content:item.rawContent,at:1001,...(failure==='finish'?{modelContext:true}:{}),runInsertion:{version:1,runId:currentRun,revision:1,sequence:messages.length+1}});queue.splice(queue.indexOf(item),1);
   return {ok:true,userMessage:{id:messageId},remainingQueue:structuredClone(queue)};
  },
  listRunInsertions:(id,currentRun)=>id===sessionId?f.sessions.get(id).messages.filter((message:any)=>message.runInsertion?.runId===currentRun):[],
 },{appendUser:async ({turnId,text})=>{await f.store.append(sessionId,{id:`user:v1:${turnId}:r1`,kind:'user',turnId,revision:1,at:1001,payload:{text}});return {text}}});
 return {poller,queue,recover(){failure=undefined},get commits(){return commits},history:()=>f.sessions.get(sessionId).messages.filter((message:any)=>message.id==='adjust-user')};
}
it.each([false,true])("H1-3B: replays only exact native DeepSeek field; tool continuation stream=%s", async stream => {
  const f = await fixture("code", { reopenedSqlite: true });
  const ds = (await import("../../model/providers/capabilities")).PROVIDER_CAPABILITIES.find(cap => cap.id === "deepseek")!;
  const target = { provider: ds.displayName, model: ds.defaultModel, baseUrl: ds.baseUrl, reasoning: { mode: "on" as const } };
  Object.assign(f.config, target); Object.assign(f.settings, target); Object.assign(f.settings.modelProfiles![0], target);
  await f.user("session-a", "Read the synthetic calendar", "continuity-user");
  const admission = f.memory.authorizeRun(f.event, "session-a"), input = f.input("session-a", "continuity-run");
  const run = await f.memory.openRun(input), sink = run.bindSink(input.transcriptSink!);
  const request = (stream=false) => {
    const base = f.call();
    return { ...base, request: { ...base.request, stream, tools: [{ name: "lookup", description: "Synthetic calendar", parameters: { type: "object" } }] } };
  };
  try {
    f.respond(async () => Response.json({ choices: [{ message: { role: "assistant", content: "Looking.", reasoning_content: "fixture-native-only",
      thinking: "fixture-generic-only", tool_calls: [{ id: "calendar-fixture", type: "function", function: { name: "lookup", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }));
    if (stream) f.respond(async () => {
      const frames=[
        {index:0,delta:{role:"assistant",reasoning_content:"fixture-",thinking:"fixture-generic-only"}},
        {index:0,delta:{reasoning_content:"native-only",content:"Looking."}},
        {index:0,delta:{tool_calls:[{index:0,id:"calendar-fixture",type:"function",function:{name:"lookup",arguments:"{}"}}]},finish_reason:"tool_calls"},
      ];
      return new Response(frames.map(choice=>"data: "+JSON.stringify({choices:[choice]})+"\n\n").join("")+"data: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
    });
    const reply = await run.call(request(stream));
    const assistantEntryId = await sink.appendAssistant({ roundId: "round-1", message: reply.assistantMessage });
    await sink.appendToolResult({ assistantEntryId, roundId: "round-1", outcome: "success",
      message: { role: "tool", toolCallId: "calendar-fixture", name: "lookup", content: "Tuesday" } });
    f.respond(async () => Response.json({ choices: [{ message: { role: "assistant", content: "Tuesday is free.", reasoning_content: "fixture-final" }, finish_reason: "stop" }] }));
    const last=await run.call(request());
    expect(f.sent).toHaveLength(2);
    const body = JSON.parse(f.sent[1]);
    expect(body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "assistant", reasoning_content: "fixture-native-only", tool_calls: [expect.objectContaining({ id: "calendar-fixture" })] }),
      expect.objectContaining({ role: "tool", tool_call_id: "calendar-fixture", content: "Tuesday" }),
    ]));
    expect(f.sent[1]).not.toContain("fixture-generic-only");
    const snapshot=await f.store.read("session-a"), m=snapshot.entries.find(e=>e.id===assistantEntryId);
    expect(m?.kind==="assistant" && m.payload.continuationOrigin).toEqual({v:1,row:assistantEntryId,seal:expect.stringMatching(/^[0-9a-f]{64}$/)});
    expect(JSON.stringify(m).split("fixture-native-only")).toHaveLength(2);
    await sink.appendAssistant({ message:last.assistantMessage });
  } finally { await run.close(); admission.release(); }
  await f.reopenPhysicalOwners();
  await f.user("session-a","Continue the calendar.","continuity-after-restart");
  const next=f.memory.authorizeRun(f.event,"session-a"), run2=await f.memory.openRun(f.input("session-a","continuity-restored"));
  try {
    await run2.call(request());
    expect(f.sent).toHaveLength(3);
    const resumed = JSON.parse(f.sent[2]);
    expect(resumed.thinking.type).toBe("enabled");
    expect(resumed.tools).toHaveLength(1);
    expect(f.sent[2]).not.toMatch(/fixture-native-only|fixture-final|fixture-generic-only|reasoning_content/);
    expect(f.sent[2]).toContain("Tuesday is free.");
    expect(f.sent[2]).toContain("calendar-fixture");
    expect(resumed.messages.some((m: {role:string}) => m.role === "assistant" || m.role === "tool")).toBe(false);
    await run2.call(f.call());
    expect(f.sent).toHaveLength(4);
    expect(f.sent[3]).not.toContain("fixture-native-only");
    expect(f.sent[3]).toContain("Tuesday is free.");
    expect(f.sent[3]).toContain("calendar-fixture");
  } finally {await run2.close();next.release();}
});

it.each(["work", "code"] as const)("跨型号 %s 在原会话 Flash 回答后切到 Pro 连续发送两轮，保留工具和公开历史", async mode => {
  const f = await fixture(mode, {reopenedSqlite:true});
  const ds = (await import("../../model/providers/capabilities")).PROVIDER_CAPABILITIES.find(cap => cap.id === "deepseek")!;
  const target = {provider:ds.displayName,model:"deepseek-flash",baseUrl:ds.baseUrl,reasoning:{mode:"on" as const,effort:"high" as const}};
  Object.assign(f.config,target);
  Object.assign(f.settings,target);
  const flash = Object.assign(f.settings.modelProfiles![0],target);
  const pro = {...flash,id:"variant-pro",model:"deepseek-v4-pro"};
  f.settings.modelProfiles!.push(pro);
  for (const n of [1,2,3]) {
    if (n === 2) { f.chooseModel(pro.id); f.config.model = pro.model; }
    await f.user("session-a","question-"+n,"user-"+n,1000+n);
    const admission = f.memory.authorizeRun(f.event,"session-a");
    const input = f.input("session-a","run-"+n);
    const run = await f.memory.openRun(input);
    try {
      const sink = run.bindSink(input.transcriptSink!);
      f.respond(async () => Response.json({choices:[{message:{role:"assistant",content:"answer-"+n,reasoning_content:"private-"+n},finish_reason:"stop"}]}));
      const call = f.call();
      const reply = await run.call({...call,request:{...call.request,tools:[{name:"lookup",description:"fixture",parameters:{type:"object"}}]}});
      await sink.appendAssistant({message:reply.assistantMessage});
      expect(f.sent).toHaveLength(n);
      const body = JSON.parse(f.sent[n-1]);
      expect(body.model).toBe(n===1 ? "deepseek-flash" : "deepseek-v4-pro");
      expect(body.tools).toHaveLength(1);
      expect(body.thinking.type).toBe("enabled");
      if (n>1) {
        expect(f.sent[n-1]).toContain("answer-1");
        expect(f.sent[n-1]).not.toContain("private-1");
      }
      if (n===3) expect(f.sent[n-1]).toContain("answer-2");
    } finally { await run.close(); admission.release(); }
  }
});

async function completeToolRound(f: Awaited<ReturnType<typeof fixture>>,run: Awaited<ReturnType<typeof f.memory.openRun>>,input:FireflyRunOptions){
 const sink=run.bindSink(input.transcriptSink!);await run.call(f.call());
 const assistantEntryId=await sink.appendAssistant({roundId:'r1',message:{role:'assistant',content:'checking',toolCalls:[{id:'tool-one',name:'lookup',arguments:'{}'}]}});
 await sink.appendToolResult({assistantEntryId,roundId:'r1',message:{role:'tool',toolCallId:'tool-one',content:'done'},outcome:'success'});
 return sink;
}
it.each(['work','code'] as const)('admits a genuine %s adjustment with committed direct-user provenance before the next counted round',async mode=>{
 const f=await fixture(mode);await f.user('session-a','baseline question');f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);
 const sink=await completeToolRound(f,run,input);
 await expect(a.poller()).resolves.toEqual({delivered:[{id:'adjust-user',rawContent:'I prefer fish',revision:1}]});
 expect(a.queue).toHaveLength(0);
 await expect(run.call(f.call())).resolves.toMatchObject({text:'synthetic answer'});
 await sink.appendAssistant({roundId:'r2',message:{role:'assistant',content:'adjusted answer'}});
 expect(f.sent).toHaveLength(2);expect(f.sent[1]).toContain('I prefer fish');
 const observation=f.commands.filter(command=>command.kind==='finish').map(command=>command.body.observation).find(observation=>observation.messageId==='adjust-user');
 expect(observation).toMatchObject({role:'user',trust:'direct-user-event',contentRevision:1});
 expect((await f.store.read('session-a')).entries.filter(entry=>entry.kind==='user'&&entry.turnId==='adjust-user')).toHaveLength(1);
});
it('sends a delivered adjustment to the model framed exactly once while the transcript keeps the original text and marks the run',async()=>{
 const f=await fixture('work');await f.user('session-a','baseline question');f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);
 const sink=await completeToolRound(f,run,input);
 await expect(a.poller()).resolves.toEqual({delivered:[{id:'adjust-user',rawContent:'I prefer fish',revision:1}]});
 await run.call(f.call());await sink.appendAssistant({roundId:'r2',message:{role:'assistant',content:'adjusted answer'}});
 const fragment=JSON.stringify(frameRunInsertion('I prefer fish')).slice(1,-1);
 expect(f.sent).toHaveLength(2);
 expect(f.sent[1].split(fragment).length-1).toBe(1);
 expect(f.sent[1].split(RUN_INSERTION_FRAME_HEAD).length-1).toBe(1);
 expect(f.sent[0]).not.toContain(RUN_INSERTION_FRAME_HEAD);
 const written=(await f.store.read('session-a')).entries.filter(entry=>entry.kind==='user'&&entry.turnId==='adjust-user');
 expect(written).toHaveLength(1);
 expect(written[0]).toMatchObject({kind:'user',runId:input.runId,payload:{text:'I prefer fish'}});
 expect(a.history().map((message:any)=>message.content)).toEqual(['I prefer fish']);
});
it.each([['false','write-failed',true],['throw','ADJUSTMENT_FAILED',false]] as const)('keeps the adjustment queued and writes no transcript user after history %s, then delivers it once history recovers',async(failure,reason,retryable)=>{
 const f=await fixture('work');await f.user('session-a','baseline question');f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f,{failure}),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);await completeToolRound(f,run,input);
 await expect(a.poller()).resolves.toEqual({delivered:[],blocked:{messageId:'adjust-user',reason,retryable}});expect(a.queue).toHaveLength(1);
 expect(a.history()).toEqual([]);
 // History comes first, so a failed history commit must leave the transcript without the adjustment.
 expect((await f.store.read('session-a')).entries.filter(entry=>entry.kind==='user'&&entry.turnId==='adjust-user')).toHaveLength(0);
 a.recover();await expect(a.poller()).resolves.toEqual({delivered:[{id:'adjust-user',rawContent:'I prefer fish',revision:1}]});
 await expect(run.call(f.call())).resolves.toMatchObject({text:'synthetic answer'});
 expect((await f.store.read('session-a')).entries.filter(entry=>entry.kind==='user'&&entry.turnId==='adjust-user')).toHaveLength(1);
 expect(a.history()).toHaveLength(1);
});
it.each(['forged','session','run'])('rejects a %s adjustment poller before it can acquire a source transaction',async kind=>{
 const f=await fixture('work');await f.user();f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f,{...(kind==='session'?{sessionId:'other'}:{}),...(kind==='run'?{runId:'other'}:{})});
 const poller=kind==='forged'?()=>a.poller():a.poller;
 await expect(f.memory.openRun({...f.input(),pollRunAdjustments:poller})).rejects.toThrow(/MEMORY_.*ADJUSTMENT/);
 expect(a.queue).toHaveLength(1);expect(f.sent).toHaveLength(0);
});
it('does not promote an ordinary canonical append into a trusted same-run user adjustment',async()=>{
 const f=await fixture('work');await f.user('session-a','baseline question');f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);await completeToolRound(f,run,input);
 await f.store.append('session-a',{id:'untrusted-append',kind:'user',turnId:'untrusted-user',revision:1,payload:{text:'untrusted new user'}});
 await expect(a.poller()).resolves.toEqual({delivered:[],blocked:{messageId:'adjust-user',reason:'MEMORY_CONTEXT_TRANSCRIPT_STALE',retryable:false}});
 expect(a.queue).toHaveLength(1);expect(a.commits).toBe(0);expect(a.history()).toEqual([]);
 await expect(run.call(f.call())).rejects.toThrow(/MEMORY_CONTEXT_/);expect(f.sent).toHaveLength(1);
});

/** Injects transcript storage faults (EIO) at the file calls of one conversation; `gate` pauses mkdir, `afterDispatch` runs once appendFile has written. */
function transcriptFaults(){
 const realMkdir=fs.promises.mkdir.bind(fs.promises),realAppend=fs.promises.appendFile.bind(fs.promises);
 const plan={mkdirFail:0,appendFail:0,gate:undefined as undefined|(()=>Promise<void>),afterDispatch:undefined as undefined|(()=>void)},calls={mkdir:0,append:0};
 const eio=()=>Object.assign(new Error('synthetic storage failure'),{code:'EIO'});
 const spies=[
  vi.spyOn(fs.promises,'mkdir').mockImplementation((async(target:unknown,options:unknown)=>{
   if(String(target).includes('session-a')){calls.mkdir++;await plan.gate?.();if(plan.mkdirFail>0){plan.mkdirFail--;throw eio()}}
   return realMkdir(target as string,options as never);
  }) as never),
  vi.spyOn(fs.promises,'appendFile').mockImplementation((async(target:unknown,data:unknown,options:unknown)=>{
   if(!String(target).includes('session-a')||!String(data).includes('adjust-user'))return realAppend(target as string,data as string,options as never);
   calls.append++;if(plan.appendFail>0){plan.appendFail--;throw eio()}
   await realAppend(target as string,data as string,options as never);plan.afterDispatch?.();
  }) as never),
 ];
 return {plan,calls,restore(){for(const spy of spies)spy.mockRestore()}};
}
const adjustUserEntries=async(f:Awaited<ReturnType<typeof fixture>>)=>(await f.store.read('session-a')).entries.filter(entry=>entry.kind==='user'&&entry.turnId==='adjust-user');
const adjustBlocked=(reason:string,retryable:boolean)=>({delivered:[],blocked:{messageId:'adjust-user',reason,retryable}});
const adjustDelivered={delivered:[{id:'adjust-user',rawContent:'I prefer fish',revision:1}]};
it('resumes after a transcript storage failure without preparing the user source again and delivers the adjustment to the next round',async()=>{
 const f=await fixture('work');await f.user('session-a','baseline question');f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);await completeToolRound(f,run,input);
 const faults=transcriptFaults();
 try{
  faults.plan.mkdirFail=1;
  await expect(a.poller()).resolves.toEqual(adjustBlocked('transcript-write-failed',true));
  expect(a.commits).toBe(1);expect(a.history()).toHaveLength(1);expect(await adjustUserEntries(f)).toEqual([]);expect(faults.calls.append).toBe(0);
  // A second prepareUserCommit for the same message would be refused as MEMORY_USER_SOURCE_DENIED; recovery must deliver instead.
  await expect(a.poller()).resolves.toEqual(adjustDelivered);
  expect(a.commits).toBe(1);expect(a.history()).toHaveLength(1);expect(await adjustUserEntries(f)).toHaveLength(1);expect(faults.calls.append).toBe(1);
  await expect(run.call(f.call())).resolves.toMatchObject({text:'synthetic answer'});
  expect(f.sent).toHaveLength(2);expect(f.sent[1]).toContain('I prefer fish');
  const observation=f.commands.filter(command=>command.kind==='finish').map(command=>command.body.observation).find(observation=>observation.messageId==='adjust-user');
  expect(observation).toMatchObject({role:'user',trust:'direct-user-event',contentRevision:1});
 }finally{faults.restore()}
});
it('reconciles an insertion whose transcript write never landed into the next run, once and before that run\'s own user turn',async()=>{
 const {prepareTranscriptDispatch}=await import('../../conversation/transcript/conversation-transcript-coordinator');
 const f=await fixture('work'),session=f.sessions.get('session-a');
 const addUser=async(id:string,content:string,at:number)=>{const message={id,role:'user' as const,content,at};await f.memory.appendUser(f.event,'session-a',message,()=>{session.messages.push(message)})};
 await addUser('u1','baseline question',1000);
 await prepareTranscriptDispatch({store:f.store,session,userTurnId:'u1',runId:'run-a'});
 const admission=f.memory.authorizeRun(f.event,'session-a')!;
 const a=await adjustment(f),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);await completeToolRound(f,run,input);
 const faults=transcriptFaults();
 try{
  faults.plan.mkdirFail=1;
  await expect(a.poller()).resolves.toEqual(adjustBlocked('transcript-write-failed',true));
 }finally{faults.restore()}
 // The run ends here: history holds the insertion, the transcript does not.
 expect(a.history()).toHaveLength(1);expect(await adjustUserEntries(f)).toEqual([]);
 await run.close();admission.release();
 await addUser('u2','next question',2000);
 await prepareTranscriptDispatch({store:f.store,session,userTurnId:'u2',runId:'run-b'});
 f.memory.authorizeRun(f.event,'session-a');
 const nextInput=f.input('session-a','run-b'),next=await f.memory.openRun(nextInput);
 await expect(next.call(f.call())).resolves.toMatchObject({text:'synthetic answer'});
 const request=f.sent[1];
 expect(f.sent).toHaveLength(2);
 expect(request.split('I prefer fish')).toHaveLength(2);
 expect(request.indexOf('I prefer fish')).toBeLessThan(request.indexOf('next question'));
 const users=(await f.store.read('session-a')).entries.filter(entry=>entry.kind==='user').map(entry=>({id:entry.id,turnId:entry.turnId,text:(entry as any).payload.text}));
 expect(users).toEqual([
  {id:'user:v1:u1:r1',turnId:'u1',text:'baseline question'},
  {id:'user:v1:adjust-user:r1',turnId:'adjust-user',text:'I prefer fish'},
  {id:'user:v1:u2:r1',turnId:'u2',text:'next question'},
 ]);
 await next.close();
});
it('denies recovery as non-retryable when the source receipt was never finished, writing no transcript user and delivering nothing',async()=>{
 const f=await fixture('work');await f.user('session-a','baseline question');f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f,{failure:'finish'}),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);await completeToolRound(f,run,input);
 const faults=transcriptFaults();
 try{
  await expect(a.poller()).resolves.toEqual(adjustBlocked('MEMORY_USER_SOURCE_DENIED',false));
  expect(a.commits).toBe(1);expect(a.history()).toHaveLength(1);
  await expect(a.poller()).resolves.toEqual(adjustBlocked('MEMORY_RUN_ADJUSTMENT_DENIED',false));
  expect(a.commits).toBe(1);expect(await adjustUserEntries(f)).toEqual([]);
  expect(faults.calls).toEqual({mkdir:0,append:0});expect(f.sent).toHaveLength(1);
  expect(f.commands.filter(command=>command.kind==='finish').some(command=>command.body.observation.messageId==='adjust-user')).toBe(false);
 }finally{faults.restore()}
});
it('revoked while mkdir is pending: keeps the committed history, writes no transcript user and delivers nothing',async()=>{
 const f=await fixture('work');await f.user('session-a','baseline question');const admission=f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);await completeToolRound(f,run,input);
 const faults=transcriptFaults();let arrive!:()=>void,release!:()=>void;
 const arrived=new Promise<void>(resolve=>{arrive=resolve}),held=new Promise<void>(resolve=>{release=resolve});
 faults.plan.gate=async()=>{arrive();await held};
 try{
  const pending=a.poller()!;await arrived;admission.release();release();
  await expect(pending).resolves.toEqual(adjustBlocked('MEMORY_CONTEXT_CANCELLED',false));
  expect(faults.calls.append).toBe(0);expect(await adjustUserEntries(f)).toEqual([]);
  expect(a.commits).toBe(1);expect(a.history()).toHaveLength(1);
  await expect(run.call(f.call())).rejects.toThrow(exactly('MEMORY_CONTEXT_CANCELLED'));expect(f.sent).toHaveLength(1);
 }finally{faults.restore()}
});
it('revoked after appendFile was dispatched: delivers nothing and leaves the entry for reconciliation',async()=>{
 const f=await fixture('work');await f.user('session-a','baseline question');const admission=f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f),input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);await completeToolRound(f,run,input);
 const faults=transcriptFaults();faults.plan.afterDispatch=()=>admission.release();
 try{
  // The file write may have landed, so the entry is deliberately not asserted either way; only binding and delivery are.
  await expect(a.poller()).resolves.toEqual(adjustBlocked('MEMORY_CONTEXT_CANCELLED',false));
  expect(faults.calls.append).toBe(1);expect(a.commits).toBe(1);
  await expect(run.call(f.call())).rejects.toThrow(exactly('MEMORY_CONTEXT_CANCELLED'));expect(f.sent).toHaveLength(1);
  await expect(a.poller()).resolves.toMatchObject({delivered:[],blocked:{messageId:'adjust-user',retryable:false}});
  expect(faults.calls.append).toBe(1);expect(a.commits).toBe(1);
 }finally{faults.restore()}
});

it('keeps written metadata and refuses to reuse its source admission when the callback throws after writing',async()=>{
 const f=await fixture(),message={id:'written-user',role:'user' as const,content:'I prefer bash'};
 await expect(f.memory.appendUser(f.event,'session-a',message,()=>{f.sessions.get('session-a').messages.push(message);throw Error('after-write-failure')})).rejects.toThrow('after-write-failure');
 expect(f.sessions.get('session-a').messages).toEqual([message]);
 await expect(f.memory.appendUser(f.event,'session-a',message,()=>true)).rejects.toThrow(exactly("MEMORY_USER_SOURCE_DENIED"));
 expect(f.commands.filter(command=>command.kind==='finish')).toHaveLength(0);
});
it('a closed memory run never lets its enrolled poller fall back to unguarded queue consumption',async()=>{
 const f=await fixture('work');await f.user();f.memory.authorizeRun(f.event,'session-a');
 const a=await adjustment(f),run=await f.memory.openRun({...f.input(),pollRunAdjustments:a.poller});
 await run.close();await expect(Promise.resolve().then(a.poller)).rejects.toThrow(/MEMORY_.*ADJUSTMENT/);
 expect(a.queue).toHaveLength(1);expect(f.sessions.get('session-a').messages).toHaveLength(1);
 expect((await f.store.read('session-a')).entries).toHaveLength(1);
});

async function candidate(f:Awaited<ReturnType<typeof fixture>>,text='I prefer English'){
 const {createMainActorAuthority}=await import('../../memory/core/main-actor-authority');
 const {createMainSourceRegistry}=await import('../../memory/sources/source-registry');
 const {createMainSourceProvider}=await import('../../memory/core/main-source-provider');
 const {createMainPolicy}=await import('../../memory/policy/main-policy');
 const actorAuthority=createMainActorAuthority({resolveActor:()=> 'desktop-local-user-v1'});
 const registry=createMainSourceRegistry(f.transport,{coordinate:actorAuthority.coordinate}),access=registry.authority.access('desktop-local-profile-v1');
 const identity={providerId:'desktop-chat-user-v1',sessionId:'historical-candidate-session',messageId:'history-user'};
 const source=createMainSourceProvider({providerId:identity.providerId,authorize:(scope,id)=>scope==='desktop-local-profile-v1'&&id.sessionId===identity.sessionId,
  withLease:async(_id,operation)=>operation(async()=>({...identity,role:'user',trust:'history',state:'live',text,generation:'history-generation',contentRevision:1,occurredAt:1000}))});
 const actor=actorAuthority.bindActor(access,source,identity),policy=createMainPolicy({actorAuthority,registry,transport:f.transport,resolveActor:()=> 'desktop-local-user-v1'});
 const ref=await registry.capture(access,source,identity),outcome=await policy.ingest(actor,ref);
 expect(outcome.status).toBe('candidate');return {ref,outcome,contentHash:(await policy.candidates(actor,{limit:10})).items[0].contentHash};
}
it('settings host refuses a foreign window before opening backend resources',async()=>{
 const f=await fixture();
 await expect(f.memory.settingsHost.getState(f.event)).rejects.toThrow(exactly("MEMORY_SETTINGS_FORBIDDEN"));
 await expect(f.memory.settingsHost.applyAction(f.event,{kind:'forget',id:'fact',expectedRevision:1})).rejects.toThrow(exactly("MEMORY_SETTINGS_FORBIDDEN"));
 expect(f.opened).toBe(0);
});
it('settings host refuses reference-only content before persisting a confirmation event',async()=>{
 const f=await fixture(),c=await candidate(f,'帮我检查这个函数');
 const state=await f.memory.settingsHost.getState(f.settingsEvent),item=state.candidates[0];
 expect(item).toMatchObject({reviewState:'reference-only',assertion:'',occurredAt:1000});
 const count=(await f.store.read('memory-settings-user-events-v1')).throughSeq;
 await expect(f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'confirm',id:c.outcome.candidateId!,expectedRevision:1,contentHash:item.contentHash})).rejects.toThrow(exactly("MEMORY_POLICY_UNRESOLVED"));
 expect((await f.store.read('memory-settings-user-events-v1')).throughSeq).toBe(count);
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]);
});
it.each([undefined,'0'.repeat(64)])('settings host requires the matching displayed content hash before persisting a ready confirmation: %s',async contentHash=>{
 const f=await fixture(),c=await candidate(f),count=(await f.store.read('memory-settings-user-events-v1')).throughSeq;
 await expect(f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'confirm',id:c.outcome.candidateId!,expectedRevision:1,contentHash})).rejects.toThrow(exactly("MEMORY_CONFIRMATION_STALE"));
 expect((await f.store.read('memory-settings-user-events-v1')).throughSeq).toBe(count);
});
it.each(['', ' \n\t'])('settings host rejects blank ready projections without writing an event: %j',async assertion=>{
 const f=await fixture(),c=await candidate(f),original=f.transport.policyCommand;
 // Simulate a malformed boundary response; the host must not rely on renderer or worker readiness alone.
 f.transport.policyCommand=async command=>{
  const result=await original(command);
  return (command as any).kind==='candidates'?(result as any[]).map(item=>({...item,reviewState:'ready',assertion})):result;
 };
 const count=(await f.store.read('memory-settings-user-events-v1')).throughSeq;
 await expect(f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'confirm',id:c.outcome.candidateId!,expectedRevision:1,contentHash:c.contentHash})).rejects.toThrow(exactly("MEMORY_POLICY_UNRESOLVED"));
 expect((await f.store.read('memory-settings-user-events-v1')).throughSeq).toBe(count);
});
it('settings confirmation creates an independent canonical direct-user support and reuses the single backend',async()=>{
 const f=await fixture(),c=await candidate(f),before=await f.memory.settingsHost.getState(f.settingsEvent);
 expect(before.candidates).toHaveLength(1);expect(before.coverage.status).toBe('not-measured');
 const action={kind:'confirm' as const,id:c.outcome.candidateId!,expectedRevision:c.outcome.candidateRevision!,contentHash:c.contentHash};
 const [first,second]=await Promise.all([f.memory.settingsHost.applyAction(f.settingsEvent,action),f.memory.settingsHost.applyAction(f.settingsEvent,{...action})]);
 expect(first).toEqual(second);expect(first.status).toBe('active');
 const ipc=createMemorySettingsIpc({getSettingsWindow:()=>f.settingsWindow,host:f.memory.settingsHost});
 const audit=await ipc.auditMemoryPanelSource(f.settingsEvent,first.factId!);
 expect(audit.sources).toHaveLength(1);expect(audit.sources[0]).toMatchObject({kind:'explicitUserConfirmed',validity:'valid'});
 expect(audit.sources[0].sourceId).not.toBe(c.ref.sourceId);
 const settingsSources=f.commands.filter(command=>command.kind==='finish'&&command.body.observation.sessionId==='memory-settings-user-events-v1');
 expect(new Set(settingsSources.map(command=>command.body.observation.messageId)).size).toBe(1);
 expect(settingsSources[0].body.observation.occurredAt).toEqual(expect.any(Number));
 expect(audit.sources[0].occurredAt).toBe(settingsSources[0].body.observation.occurredAt);
 expect(JSON.stringify(audit)).not.toContain("I prefer English");
 expect((await f.store.read('memory-settings-user-events-v1')).entries).toHaveLength(1);
 const after=await f.memory.settingsHost.getState(f.settingsEvent);expect(after.facts).toHaveLength(1);expect(after.candidates).toEqual([]);expect(f.opened).toBe(1);
 await f.user('session-a','Which language do I prefer?');f.memory.authorizeRun(f.event,'session-a');
 const run=await f.memory.openRun(f.input());await run.call(f.call());
 expect(f.sent[0]).toContain('I prefer English');expect(f.nativeStarts).toBe(0);expect(f.opened).toBe(1);
});
it('settings correction and forget update real policy revisions; stale submissions create no new source event',async()=>{
 const f=await fixture(),c=await candidate(f),confirmed=await f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'confirm',id:c.outcome.candidateId!,expectedRevision:1,contentHash:c.contentHash});
 const corrected=await f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'correct',id:confirmed.factId!,expectedRevision:confirmed.factRevision!,text:'I prefer Chinese'});
 expect(corrected).toMatchObject({status:'active',factRevision:2});
 const count=(await f.store.read('memory-settings-user-events-v1')).throughSeq;
 await expect(f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'correct',id:confirmed.factId!,expectedRevision:1,text:'I prefer English'})).rejects.toThrow(exactly("MEMORY_REVISION_CONFLICT"));
 expect((await f.store.read('memory-settings-user-events-v1')).throughSeq).toBe(count);
 const state=await f.memory.settingsHost.getState(f.settingsEvent);expect(state.facts[0]).toMatchObject({assertion:'I prefer Chinese',revision:2});
 expect(await f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'forget',id:confirmed.factId!,expectedRevision:2})).toMatchObject({status:'forgotten'});
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]);
 expect((await f.memory.settingsHost.auditSource(f.settingsEvent,confirmed.factId!)).status).toBe('forgotten');
});
it.each(['session-a','session-b'])('keeps authorized S and remaining M usable in %s after forget without reacquiring unbound history',async id=>{
 const f=await fixture();await f.user('session-a','请叫我小林');
 const admission=f.memory.authorizeRun(f.event,'session-a'),first=await f.memory.openRun(f.input());
 await first.call(f.call());await first.close();admission.release();await f.store.checkpoint('session-a');
 const c=await candidate(f,'I prefer English');
 await f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'confirm',id:c.outcome.candidateId!,expectedRevision:c.outcome.candidateRevision!,contentHash:c.contentHash});
 const state=await f.memory.settingsHost.getState(f.settingsEvent),forgotten=state.facts.find(fact=>fact.attribute==='address'&&fact.assertion.includes('小林'))!;
 expect(forgotten).toBeDefined();
 await f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'forget',id:forgotten.factId,expectedRevision:forgotten.revision});
 if(id==='session-b')f.sessions.set(id,{id,mode:'chat',messages:[],modelProfileId:'luna'});f.select(id);
 await f.user(id,'Which language do I prefer?','current-user');f.memory.authorizeRun(f.event,id);
 const reads=f.nativeStarts,puts=f.historyCommands.filter(command=>command.kind==='put').length;
 const input=f.input(id,'after-forget'),run=await f.memory.openRun(input);
 await expect(run.call(f.call())).resolves.toMatchObject({text:'synthetic answer'});
 const request=f.sent.at(-1)!;
 expect(request).toContain('Which language do I prefer?');expect(request).toContain('I prefer English');
 expect(request).not.toContain('小林');
 expect(f.nativeStarts).toBeGreaterThanOrEqual(reads);expect(f.historyCommands.filter(command=>command.kind==='put')).toHaveLength(puts);
 // This fixture has legacy, non-SQLite source history: it is excluded before
 // F2 acquisition, not a partial result from an admitted historical source.
 if(id==='session-b'){expect(f.memory.getHistoryCoverage(id)).toMatchObject({selected:0,covered:0});expect(f.nativeStarts).toBe(reads);}
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts.map(fact=>fact.assertion)).toEqual(['I prefer English']);
 await run.bindSink(input.transcriptSink!).appendAssistant({message:{role:'assistant',content:'new permitted answer'}});await run.close();
 await f.user(id,'Continue our new conversation','next-user');
 const next=await f.memory.openRun(f.input(id,'next-after-forget'));await next.call(f.call());
 expect(f.sent.at(-1)).toContain('new permitted answer');expect(f.sent.at(-1)).not.toContain('小林');await next.close();
});
it('settings reject retains historical source data and cannot accept injected actors or source references',async()=>{
 const f=await fixture(),c=await candidate(f);
 await expect(f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'confirm',id:c.outcome.candidateId!,expectedRevision:1,sourceRef:c.ref} as any)).rejects.toThrow(exactly("MEMORY_INPUT_INVALID"));
 await expect(f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'confirm',id:c.outcome.candidateId!,expectedRevision:2})).rejects.toThrow(exactly("MEMORY_REVISION_CONFLICT"));
 expect((await f.store.read('memory-settings-user-events-v1')).entries).toEqual([]);
 expect(await f.memory.settingsHost.applyAction(f.settingsEvent,{kind:'reject',id:c.outcome.candidateId!,expectedRevision:1})).toMatchObject({status:'rejected'});
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).candidates).toEqual([]);
});

it('does not retain a failed settings submission or its correction text as a permanent idempotency key',async()=>{
 const f=await fixture(),c=await candidate(f),action={kind:'confirm' as const,id:c.outcome.candidateId!,expectedRevision:1,contentHash:c.contentHash};
 const pending=f.memory.settingsHost.applyAction(f.settingsEvent,action);f.settingsWindow.isDestroyed=()=>true;
 await expect(pending).rejects.toThrow(exactly("MEMORY_SETTINGS_FORBIDDEN"));f.settingsWindow.isDestroyed=()=>false;
 await expect(f.memory.settingsHost.applyAction(f.settingsEvent,action)).resolves.toMatchObject({status:'active'});
});

it.each(['MEMORY_ACTOR_DENIED','MEMORY_HISTORY_STALE','synthetic private owned read error'])('never downgrades %s into partial coverage or sends an unverified request',async error=>{
 const f=await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat");f.select(a);await f.user(a,'harbor prior discussion');await primeHistory(f,a);
 const b=f.createTrusted("work");f.select(b);await f.user(b,'harbor question');f.memory.authorizeRun(f.event,b);
 const fault=f.faultOwnedHistoryRead(a,new Error(error));const run=await f.memory.openRun(f.input(b,'run-b'));
 await expect(run.call(f.call())).rejects.toThrow(/MEMORY_/);expect(fault.calls).toBeGreaterThan(0);expect(f.sent).toHaveLength(0);expect(f.nativeStarts).toBe(0);
});
it('rejects above the actual saved hard budget instead of discarding conversation history without a bound summary',async()=>{
 const f=await fixture();f.settings.contextWindowTokens=16000;
 await f.user('session-a','older statement '.repeat(5000),'old-user');
 await f.store.append('session-a',{id:'old-assistant',kind:'assistant',turnId:'old-assistant',runId:'old-run',payload:{role:'assistant',content:'older response '.repeat(5000)}});
 await f.user('session-a','retained historical question','middle-user');
 await f.store.append('session-a',{id:'middle-assistant',kind:'assistant',turnId:'middle-assistant',runId:'middle-run',payload:{role:'assistant',content:'retained historical answer'}});
 await f.user('session-a','current canonical question','new-user');f.memory.authorizeRun(f.event,'session-a');
 const before=await f.store.read('session-a'),run=await f.memory.openRun(f.input());
 try{
  await expect(run.call(f.call())).rejects.toThrow("MEMORY_CONTEXT_RECENT_OVER_BUDGET");
  expect(f.commands.some(command=>command.kind==='summaryCommit')).toBe(false);
  expect(f.sent).toHaveLength(0);
  expect(await f.store.read('session-a')).toEqual(before);
 }finally{await run.close();}
});

it('model settings refresh revokes a changed in-flight grant immediately and waits for real provider settlement',async()=>{
 const f=await fixture();await f.user();f.memory.authorizeRun(f.event,'session-a');
 const run=await f.memory.openRun(f.input());let arrive!:()=>void,release!:(response:Response)=>void;
 const arrived=new Promise<void>(resolve=>{arrive=resolve}),held=new Promise<Response>(resolve=>{release=resolve});
 f.respond(async()=>{arrive();return held});
 const pending=run.call(f.call()),outcome=pending.then(()=>null,error=>error);
 try{
  await arrived;expect(f.sentSignals[0].aborted).toBe(false);
  f.memory.refreshModels();expect(f.sentSignals[0].aborted).toBe(false);
  f.settings.modelProfiles!.push({id:'unrelated',...f.config,model:'other-model'});
  f.memory.refreshModels();expect(f.sentSignals[0].aborted).toBe(false);
  f.settings.modelProfiles![0].apiKey='rotated-synthetic-only';f.memory.refreshModels();
  expect(f.sentSignals[0].aborted).toBe(true);
  const closing=f.memory.close();await new Promise<void>(setImmediate);expect(f.closed).toBe(0);
  release(Response.json({choices:[{message:{role:'assistant',content:'late'},finish_reason:'stop'}]}));
  expect(await outcome).toMatchObject({message:'MEMORY_CONTEXT_CANCELLED'});await closing;expect(f.closed).toBe(1);
 }finally{release(Response.json({choices:[{message:{role:'assistant',content:'cleanup'},finish_reason:'stop'}]}));await pending.catch(()=>undefined)}
});

async function channelAccount(accountKey='qq:account-a'){
 const {ChannelManager}=await import('../../features/channels/manager');
 const {createChannelMemoryAccountIdentity}=await import('../../conversation/channels/channel-adapter-base');
 const {markChannelTextTransform,requireChannelMemoryIngress}=await import('./channel-memory-ingress');
 const identity=createChannelMemoryAccountIdentity();identity.authenticate(accountKey);
 const adapter:import('../../conversation/channels/channel-adapter-base').ChannelAdapter={id:'qq',displayName:'synthetic',capability:{} as never,onMessage:null,
  start:async()=>{},stop:async()=>{},send:async()=>({ok:true}),getMemoryAccountIdentity:identity.read,getStatus:()=>({enabled:true,phase:'running'})};
 const manager=new ChannelManager();manager.register(adapter);let cap:import('./channel-memory-ingress').ChannelMemoryIngress|undefined;
 manager.setDispatcher(async(_message,ingress)=>{cap=ingress;return null});await manager.startOne('qq');
 cleanups.push(()=>manager.stopAll());
 return {manager,identity,async receive(patch:Partial<import('../../conversation/channels/channel-types').IncomingMessage>={},asr=false){
  const message:import('../../conversation/channels/channel-types').IncomingMessage={channel:'qq',senderId:'sender-one',chatId:'chat-one',text:'I prefer bash',at:new Date(1700000000000),...patch};
  if(asr)markChannelTextTransform(message,'asr');cap=undefined;await adapter.onMessage!(message);
  return {message,cap:cap!,context:requireChannelMemoryIngress(cap,message)};
 }};
}
async function preparedChannel(f:Awaited<ReturnType<typeof fixture>>,event:Awaited<ReturnType<Awaited<ReturnType<typeof channelAccount>>['receive']>>,suffix='channel-run'){
 const {formatChannelUserText}=await import('../../features/channels/channel-context');
 const prepared=await f.memory.channelHost.prepareRun({ingress:event.cap,message:event.message,userText:formatChannelUserText(event.message),modelProfileId:'luna',runId:suffix,userTurnId:'user-'+suffix,assistantTurnId:'assistant-'+suffix});
 const input={...f.input(),conversationId:prepared.sessionId,runId:suffix,transcriptSink:prepared.transcriptSink,signal:prepared.signal,conversationMode:'work' as const};
 const run=await prepared.openMemoryRun(input);return {prepared,input,run,sink:run.bindSink(prepared.transcriptSink)};
}
it('channel host requires a genuine matching ingress before opening shared storage',async()=>{
 const f=await fixture(),account=await channelAccount(),event=await account.receive();
 const input={ingress:{...event.cap},message:event.message,userText:event.message.text,modelProfileId:'luna',runId:'channel-run',userTurnId:'channel-user',assistantTurnId:'channel-assistant'};
 await expect(f.memory.channelHost.prepareRun(input as any)).rejects.toThrow(exactly("MEMORY_CHANNEL_INGRESS_DENIED"));
 await expect(f.memory.channelHost.prepareRun({...input,ingress:event.cap,message:{...event.message}} as any)).rejects.toThrow(exactly("MEMORY_CHANNEL_INGRESS_DENIED"));
 expect(f.opened).toBe(0);expect(f.sent).toHaveLength(0);
});
it('shares desktop/settings/channel resources while real account, sender and group tuples retain separate M scopes',async()=>{
 const f=await fixture();await f.user('session-a','I prefer PowerShell');
 const a=await channelAccount(),b=await channelAccount('qq:account-b'),firstEvent=await a.receive(),first=await preparedChannel(f,firstEvent,'first');
 await first.run.call(f.call());await first.sink.appendAssistant({message:{role:'assistant',content:'first answer'},roundId:'r1'});await first.prepared.close();
 expect(f.repo.current(firstEvent.context.scopeKey).map(fact=>fact.assertion)).toEqual(['I prefer bash']);
 const cases=[await b.receive({text:'What is my shell?'}),await a.receive({senderId:'another-sender',text:'What is my shell?'}),await a.receive({chatType:'group',chatId:'group-two',text:'What is my shell?'})];
 for(const [index,event] of cases.entries()){
  const next=await preparedChannel(f,event,'isolated-'+index);await next.run.call(f.call());
  expect(f.sent.at(-1)).not.toContain('I prefer bash');expect(f.sent.at(-1)).not.toContain('I prefer PowerShell');
  expect(f.repo.current(event.context.scopeKey)).toEqual([]);await next.prepared.close();
 }
 expect(f.opened).toBe(1);expect(f.nativeStarts).toBe(0);
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]);
});
it('channel canonical tool rounds retain one direct M statement and use the real guarded sink',async()=>{
 const f=await fixture(),a=await channelAccount(),event=await a.receive(),p=await preparedChannel(f,event);
 await p.run.call(f.call());
 const assistantEntryId=await p.sink.appendAssistant({roundId:'r1',message:{role:'assistant',content:'checking',toolCalls:[{id:'channel-tool',name:'lookup',arguments:'{}'}]}});
 await p.sink.appendToolResult({assistantEntryId,roundId:'r1',message:{role:'tool',toolCallId:'channel-tool',content:'canonical channel result'},outcome:'success'});
 await p.run.call(f.call());await p.sink.appendAssistant({roundId:'r2',message:{role:'assistant',content:'done'}});
 expect(f.sent).toHaveLength(2);expect(f.sent[1]).toContain('canonical channel result');
 expect(f.repo.current(event.context.scopeKey)).toMatchObject([{assertion:'I prefer bash',revision:1}]);
 expect((await f.store.read(event.context.sessionId)).entries.map(entry=>entry.kind)).toEqual(['user','assistant','tool_result','assistant']);
 await expect(p.prepared.openMemoryRun(p.input)).rejects.toThrow(/MEMORY_.*RUN/);await p.prepared.close();
});
it.each(['asr','quote'] as const)('keeps %s channel content in S with an explicit limited-memory notice and no M promotion',async kind=>{
 const f=await fixture(),a=await channelAccount(),event=await a.receive(kind==='quote'?{chatType:'group',reply:{messageId:'q',senderId:'other',text:'I prefer PowerShell'}}:{},kind==='asr');
 const p=await preparedChannel(f,event);await p.run.call(f.call());
 expect(f.sent[0]).toContain('I prefer bash');expect(f.sent[0]).toContain('MEMORY_CHANNEL_SOURCE_LIMITED');
 expect(f.repo.current(event.context.scopeKey)).toEqual([]);
 expect(f.commands.filter(command=>command.kind==='integrate'&&command.scopeKey===event.context.scopeKey)).toHaveLength(0);
});
it('channel stop aborts the actual pending model request and prepared.close awaits its settlement',async()=>{
 const f=await fixture(),a=await channelAccount(),event=await a.receive(),p=await preparedChannel(f,event);
 let arrive!:()=>void,release!:(value:Response)=>void;const arrived=new Promise<void>(resolve=>{arrive=resolve}),held=new Promise<Response>(resolve=>{release=resolve});
 f.respond(async()=>{arrive();return held});const calling=p.run.call(f.call()),outcome=calling.then(()=>null,error=>error);
 try{
  await arrived;await a.manager.stopAll();expect(p.prepared.signal.aborted).toBe(true);expect(f.sentSignals[0].aborted).toBe(true);
  let closed=false;const closing=p.prepared.close().then(()=>{closed=true});await Promise.resolve();expect(closed).toBe(false);
  release(Response.json({choices:[{message:{role:'assistant',content:'late'},finish_reason:'stop'}]}));
  expect(await outcome).toMatchObject({message:'MEMORY_CONTEXT_CANCELLED'});await closing;
  await expect(p.sink.appendAssistant({message:{role:'assistant',content:'late'}})).rejects.toThrow(/MEMORY_CONTEXT_/);
 }finally{release(Response.json({choices:[{message:{role:'assistant',content:'cleanup'},finish_reason:'stop'}]}));await calling.catch(()=>undefined)}
});
it('channel attachment and source-less input fail explicitly before committing canonical or opening a backend',async()=>{
 const f=await fixture(),a=await channelAccount();
 for(const patch of [{attachments:[{kind:'image' as const,url:'https://synthetic.invalid/unretrieved.png'}]},{text:''}]){
  const event=await a.receive(patch);await expect(preparedChannel(f,event)).rejects.toThrow(/MEMORY_CHANNEL_(ATTACHMENT_SOURCE_DENIED|SOURCE_DENIED)/);
  expect((await f.store.read(event.context.sessionId)).entries).toEqual([]);
 }
 expect(f.opened).toBe(0);
});

async function attachmentUser(f:Awaited<ReturnType<typeof fixture>>,text='I prefer English'){
 const attachment={kind:'image' as const,name:'synthetic.png',filePath:'/synthetic/never-read.png',mime:'image/png',status:'pending' as const};
 const message={id:'attachment-user',role:'user' as const,content:text,attachments:[attachment]};
 await f.memory.appendUser(f.event,'session-a',message,()=>{f.sessions.get('session-a').messages.push(message)});
 await f.store.append('session-a',{id:'attachment-user',kind:'user',turnId:'attachment-user',revision:1,payload:{text,attachments:[attachment]}});
 return {message,attachment};
}
// Observe the original host session getter, not the grant result. Keep a
// different count for any direct read by the attachment fingerprint check.
function traceAttachmentSessionReads(f:Awaited<ReturnType<typeof fixture>>,duringRetainedRead?:(actual:any)=>any){
 const get=f.sessions.get.bind(f.sessions);const reads={retained:0,fingerprint:0,total:0};
 const spy=vi.spyOn(f.sessions,"get").mockImplementation(id=>{
   const actual=get(id);
   if(id==="session-a")reads.total++;
   const frames=(new Error().stack??"").split("\n");
   const getter=frames.findIndex(line=>/getSession.*main-default-memory\.test\.ts:/u.test(line));
   const caller=getter>=0?frames[getter+1]??"":"";
   if(id==="session-a"&&/\bat check \([^\n]*main-desktop-session-authority\.ts:/u.test(caller)){
    if(++reads.retained===1)return duringRetainedRead?.(actual)??actual;
   }
   if(id==="session-a"&&/assertCurrent.*main-default-memory\.ts:/u.test(caller))reads.fingerprint++;
   return actual;
 });
 return {reads,restore:()=>spy.mockRestore()};
}
it("checks the same retained attachment grant only once, independently proving the original metadata",async()=>{
 const f=await fixture();await attachmentUser(f);const authorization=f.memory.authorizeRun(f.event,"session-a");
 const grant=await f.memory.prepareAttachmentGrant(f.event,"session-a",{userTurnId:"attachment-user",authorization}),{readMainAttachmentGrant}=await import("../../memory/context/main-attachment-projection");
 const trace=traceAttachmentSessionReads(f);
 try{
  expect(readMainAttachmentGrant(grant!).userText).toBe("I prefer English");
  expect(trace.reads).toEqual({retained:1,fingerprint:0,total:3});
  expect(readMainAttachmentGrant(grant!).userText).toBe("I prefer English");
  expect(trace.reads).toEqual({retained:2,fingerprint:0,total:6});
 }finally{trace.restore();}
 expect(f.sent).toHaveLength(0);
});
it("uses the same freshly verified session for the attachment fingerprint rather than rereading a different version",async()=>{
 const f=await fixture();await attachmentUser(f);const authorization=f.memory.authorizeRun(f.event,"session-a");
 const grant=await f.memory.prepareAttachmentGrant(f.event,"session-a",{userTurnId:"attachment-user",authorization}),{prepareMainAttachmentProjection}=await import("../../memory/context/main-attachment-projection");
 let materialized=0;
 // The host getter returns one changed snapshot during the retained run check.
 // A redundant second read would return the unchanged stored message and hide this mismatch.
 const trace=traceAttachmentSessionReads(f,actual=>({...actual,messages:actual.messages.map((message:any)=>message.id==="attachment-user"?{...message,attachments:[{...message.attachments[0],filePath:"/synthetic/changed.png"}]}:message)}));
 try{
  await expect(prepareMainAttachmentProjection(grant!,async()=>{materialized++;return [{type:"text",text:"forbidden"}];})).rejects.toThrow(exactly("MEMORY_ATTACHMENT_DENIED"));
  expect(trace.reads).toEqual({retained:1,fingerprint:0,total:3});
 }finally{trace.restore();}
 expect(materialized).toBe(0);expect(f.sent).toHaveLength(0);
});
it("denies a reentrant cancellation inside the retained attachment session check before any materializer starts",async()=>{
 const f=await fixture();await attachmentUser(f);const authorization=f.memory.authorizeRun(f.event,"session-a");
 const grant=await f.memory.prepareAttachmentGrant(f.event,"session-a",{userTurnId:"attachment-user",authorization}),{prepareMainAttachmentProjection}=await import("../../memory/context/main-attachment-projection");
 let released=false,materialized=0;const trace=traceAttachmentSessionReads(f,()=>{authorization.release();released=true;});
 try{
  await expect(prepareMainAttachmentProjection(grant!,async()=>{materialized++;return [{type:"text",text:"forbidden after revoke"}];})).rejects.toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
  expect(released).toBe(true);expect(authorization.signal.aborted).toBe(true);expect(trace.reads.fingerprint).toBe(0);
 }finally{trace.restore();}
 expect(materialized).toBe(0);expect(f.sent).toHaveLength(0);
});
it('admits an authorized attachment projection into S while only the original user text can become M',async()=>{
 const f=await fixture();await f.memory.automationHost.configure(f.settingsEvent,{expectedRevision:0,language:true,responseStyle:false});
 await attachmentUser(f);f.memory.authorizeRun(f.event,'session-a');
 expect(f.memory.usesCanonicalUserContent).toBe(true);
 const grant=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'});
 const {prepareMainAttachmentProjection,readMainAttachmentGrant}=await import('../../memory/context/main-attachment-projection');let reads=0;
 expect(readMainAttachmentGrant(grant!).userText).toBe('I prefer English');
 await prepareMainAttachmentProjection(grant!,async()=>{reads++;return [{type:'text',text:'I prefer bash'},{type:'image_url',image_url:{url:'data:image/png;base64,c3ludGhldGlj'}}]});
 const run=await f.memory.openRun(f.input());await run.call(f.call());
 expect(reads).toBe(1);expect(f.sent[0]).toContain('I prefer bash');expect(f.sent[0]).toContain('data:image/png;base64,c3ludGhldGlj');
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts.map(fact=>fact.assertion)).toEqual(['I prefer English']);
});
it('attachment authority rejects unproven historical metadata and foreign windows before materialization',async()=>{
 const f=await fixture(),attachment={kind:'image' as const,name:'synthetic.png',filePath:'/synthetic/no-read.png',mime:'image/png',status:'pending' as const};
 f.sessions.get('session-a').messages.push({id:'legacy-file',role:'user',content:'legacy',attachments:[attachment]});
 await f.store.append('session-a',{id:'legacy-file',kind:'user',turnId:'legacy-file',revision:1,payload:{text:'legacy',attachments:[attachment]}});
 f.memory.authorizeRun(f.event,'session-a');
 await expect(f.memory.prepareAttachmentGrant({...f.event,senderFrame:{}},'session-a',{userTurnId:'legacy-file'})).rejects.toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
 await expect(f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'legacy-file'})).rejects.toThrow(exactly("MEMORY_ATTACHMENT_DENIED"));
 expect(f.sent).toHaveLength(0);
});
it.each(['metadata','canonical','cancel'] as const)('revokes %s-changed attachment grants before any materializer read',async change=>{
 const f=await fixture(),{message}=await attachmentUser(f),admission=f.memory.authorizeRun(f.event,'session-a');
 const grant=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'});
 if(change==='metadata')message.attachments[0].filePath='/synthetic/changed.png';
 if(change==='canonical')await f.store.append('session-a',{id:'attachment-edit',kind:'turn_rewind',turnId:'attachment-user',revision:2,payload:{anchorUserTurnId:'attachment-user',disposition:'replace_user',reason:'edit',replacementUser:{text:'changed',attachments:message.attachments}}});
 if(change==='cancel')admission.release();
 const {prepareMainAttachmentProjection}=await import('../../memory/context/main-attachment-projection');let reads=0;
 await expect(prepareMainAttachmentProjection(grant!,async()=>{reads++;return [{type:'text',text:'body'}]})).rejects.toThrow(/MEMORY_/);
 expect(reads).toBe(0);expect(f.sent).toHaveLength(0);
});
it('attachment grants revalidate complete stored metadata after asynchronous materialization',async()=>{
 const f=await fixture(),{message}=await attachmentUser(f);f.memory.authorizeRun(f.event,'session-a');
 const grant=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'}),{prepareMainAttachmentProjection}=await import('../../memory/context/main-attachment-projection');
 await expect(prepareMainAttachmentProjection(grant!,async()=>{message.attachments[0].filePath='/synthetic/changed.png';return [{type:'text',text:'late body'}]})).rejects.toThrow(exactly("MEMORY_ATTACHMENT_DENIED"));
 expect(f.sent).toHaveLength(0);
});
it('authorized attachment edits issue a fresh revision grant while preserving the original files',async()=>{
 const f=await fixture(),{message}=await attachmentUser(f);f.memory.authorizeRun(f.event,'session-a');
 const original=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'});
 await f.memory.mutate(f.event,'session-a',['attachment-user'],()=>{message.content='I prefer Chinese';message.attachments[0].filePath='/synthetic/new.png'});
 await f.store.append('session-a',{id:'replacement',kind:'turn_rewind',turnId:'attachment-user',revision:2,payload:{anchorUserTurnId:'attachment-user',disposition:'replace_user',reason:'edit',replacementUser:{text:message.content,attachments:message.attachments}}});
 f.memory.authorizeRun(f.event,'session-a');await f.memory.afterTranscript('session-a',{userTurnId:'attachment-user',transcriptRewind:{disposition:'replace_user'}});
 const next=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'}),{readMainAttachmentGrant}=await import('../../memory/context/main-attachment-projection');
 expect(()=>readMainAttachmentGrant(original!)).toThrow(/MEMORY_/);expect(readMainAttachmentGrant(next!)).toMatchObject({userRevision:2,userText:'I prefer Chinese',attachments:[{filePath:'/synthetic/new.png'}]});
 expect((await f.store.read('session-a')).entries).toHaveLength(2);
});
it('the attachment bridge method returns undefined for an authenticated plain-text turn',async()=>{
 const f=await fixture();await f.user();f.memory.authorizeRun(f.event,'session-a');
 const commandsBefore=f.commands.length,reads=vi.spyOn(f.store,'read'),before=await f.store.read('session-a');
 reads.mockClear();
 try{
  await expect(f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'u1'})).resolves.toBeUndefined();
  expect(f.commands.slice(commandsBefore)).toEqual([]);
  expect(reads).not.toHaveBeenCalled();
  expect(await f.store.read('session-a')).toEqual(before);
 }finally{reads.mockRestore();}
});

it('owner shutdown retains attachment materialization until the actual operation settles',async()=>{
 const f=await fixture();await attachmentUser(f);f.memory.authorizeRun(f.event,'session-a');
 const grant=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'}),{prepareMainAttachmentProjection}=await import('../../memory/context/main-attachment-projection');
 let arrive!:()=>void,release!:()=>void;const arrived=new Promise<void>(resolve=>{arrive=resolve}),held=new Promise<void>(resolve=>{release=resolve});
 const pending=prepareMainAttachmentProjection(grant!,async()=>{arrive();await held;return [{type:'text',text:'late file body'}]}),outcome=pending.then(()=>null,error=>error);
 await arrived;const closing=f.memory.close();
 try{await new Promise<void>(setImmediate);expect(f.closed).toBe(0)}finally{release()}
 expect(await outcome).toMatchObject({message:expect.stringMatching(/MEMORY_/)});await closing;expect(f.closed).toBe(1);
});

async function backgroundIngress(entry:'scheduler'|'proactive'|'child',sessionId=entry+'-session',instructionText='I prefer bash'){
 const {createBackgroundMemoryIngressIssuer}=await import('./background-memory-ingress');const source={},controller=new AbortController();let current=true;
 const issuer=createBackgroundMemoryIngressIssuer({entry,isCurrent:value=>current&&value===source});
 const ingress=issuer.capture({source,sessionId,sourceKey:'source-'+sessionId,instructionText,signal:controller.signal});
 return {ingress,instructionText,sessionId,controller,retire(){current=false}};
}
async function preparedBackground(f:Awaited<ReturnType<typeof fixture>>,event:Awaited<ReturnType<typeof backgroundIngress>>,suffix='background-run',readParentGrant?:import('./main-memory-runtime').MainMemoryRun,inputId?:string,withoutWorkspaceGrant=false){
 const prepared=await f.memory.prepareBackgroundRun({ingress:event.ingress,instructionText:event.instructionText,modelProfileId:'luna',runId:suffix,userTurnId:'user-'+suffix,assistantTurnId:'assistant-'+suffix,...(readParentGrant?{readParentGrant}:{})});
 const input={...f.input(inputId),...(withoutWorkspaceGrant?{workspaceAuthority:undefined}:{}),conversationId:prepared.sessionId,runId:suffix,transcriptSink:prepared.transcriptSink,signal:prepared.signal};
 const run=await prepared.openMemoryRun(input);return {prepared,input,run,sink:run.bindSink(prepared.transcriptSink)};
}
it.each(['scheduler','proactive','child'] as const)('background %s uses the shared backend and system/model provenance without minting user memory',async entry=>{
 const f=await fixture(),event=await backgroundIngress(entry),p=await preparedBackground(f,event);
 await p.run.call(f.call());await p.sink.appendAssistant({message:{role:'assistant',content:'background complete'}});
 expect(f.sent[0]).toContain(event.instructionText);expect(f.sent[0]).toContain('MEMORY_BACKGROUND_SOURCE_LIMITED');
 const source=f.commands.find(command=>command.kind==='finish'&&command.body.observation.sessionId===event.sessionId);
 expect(source.body.observation).toMatchObject({role:entry==='child'?'assistant':'system',trust:entry==='child'?'model':'system'});
 expect(f.repo.current(source.scopeKey)).toEqual([]);expect(f.commands.some(command=>command.kind==='integrate'&&command.scopeKey===source.scopeKey)).toBe(false);
 expect((await f.store.read(event.sessionId)).entries.map(item=>item.kind)).toEqual(['user','assistant']);
 expect(f.opened).toBe(1);expect(f.nativeStarts).toBe(0);await p.prepared.close();
});
it('background source proofs and exact instruction text are required before any canonical write',async()=>{
 const f=await fixture(),event=await backgroundIngress('scheduler');
 const input={ingress:event.ingress,instructionText:event.instructionText,modelProfileId:'luna',runId:'bg-run',userTurnId:'bg-user',assistantTurnId:'bg-assistant'};
 await expect(f.memory.prepareBackgroundRun({...input,ingress:{...event.ingress}} as any)).rejects.toThrow(exactly("MEMORY_BACKGROUND_INGRESS_DENIED"));
 await expect(f.memory.prepareBackgroundRun({...input,instructionText:'forged task'})).rejects.toThrow(exactly("MEMORY_BACKGROUND_INGRESS_DENIED"));
 expect(f.opened).toBe(0);expect((await f.store.read(event.sessionId)).entries).toEqual([]);
});
it('a child can inherit only a genuine live parent run capability, and parent cancellation revokes the child',async()=>{
 const f=await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat");f.select(a);await f.user(a,'parent authorized historical note');await f.store.checkpoint(a);await primeHistory(f,a);f.memory.authorizeRun(f.event,a);
 const parent=await f.memory.openRun(f.input(a)),event=await backgroundIngress('child','scoped-child','Read the authorized parent context');
 await expect(preparedBackground(f,event,'forged-child',{...parent},a)).rejects.toThrow(exactly("MEMORY_RUN_READ_DENIED"));
 const child=await preparedBackground(f,event,'real-child',parent,a);await child.run.call(f.call());
 expect(f.sent[0]).toContain('parent authorized historical note');expect(f.sent[0]).toContain(event.instructionText);
 await parent.close();expect(child.prepared.signal.aborted).toBe(true);
 await expect(child.run.call(f.call())).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));
 expect(f.sent).toHaveLength(1);await child.prepared.close();
});
it('children of one parent share one history capture, so siblings running together both read the parent context',async()=>{
 const f=await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat");f.select(a);await f.user(a,'parent authorized historical note');await f.store.checkpoint(a);await primeHistory(f,a);f.memory.authorizeRun(f.event,a);
 const parent=await f.memory.openRun(f.input(a));
 const one=await preparedBackground(f,await backgroundIngress('child','child-one','Read the parent context'),'child-one',parent,a);
 const two=await preparedBackground(f,await backgroundIngress('child','child-two','Read the parent context'),'child-two',parent,a);
 await Promise.all([one.run.call(f.call()),two.run.call(f.call())]);
 expect(f.sent.filter(sent=>sent.includes('parent authorized historical note'))).toHaveLength(2);
 await one.prepared.close();await two.prepared.close();await parent.close();
});
it('one original Work parent grants its proved history to siblings but cannot renew it after actual same-root rebind',async()=>{
 const f=await fixture("work",{trustedHistory:true}),a=f.createTrusted("work"),root=path.join(f.root,"child-project"),marker="F2_WORK_PARENT_CALENDAR_CANARY";
 const original=await f.bindTrusted(a,"work",root);f.select(a);await f.user(a,"calendar project parent note "+marker);await primeHistory(f,a);
 const admitted=f.memory.authorizeRun(f.event,a),parent=await f.memory.openRun(f.input(a,"work-parent"));
 const children:Awaited<ReturnType<typeof preparedBackground>>[]=[];
 const child=async(suffix:string)=>{const prepared=await preparedBackground(f,await backgroundIngress('child',suffix,'Read the authorized calendar project parent note'),suffix,parent,a,true);children.push(prepared);return prepared;};
 const assertRevoked=async(action:()=>Promise<unknown>)=>{
   const before=f.sent.length;let error:unknown;
   try{await action();}catch(e){error=e;}
   if(error){expect(error).toBeInstanceOf(Error);expect((error as Error).message).toMatch(/^(MEMORY_RUN_READ_DENIED|MEMORY_CONTEXT_CANCELLED|MEMORY_HISTORY_STALE)$/);expect(f.sent).toHaveLength(before);}
   else {expect(f.sent).toHaveLength(before+1);expect(f.sent.at(-1)).toContain('Read the authorized calendar project parent note');expect(f.sent.at(-1)).not.toContain(marker);}
 };
 try{
   const one=await child('work-parent-child-one'),two=await child('work-parent-child-two');
   const before=f.sent.length;await Promise.all([one.run.call(f.call()),two.run.call(f.call())]);
   expect(f.sent.slice(before)).toHaveLength(2);for(const request of f.sent.slice(before))expect(request).toContain(marker);
   const pending=await child('work-parent-child-pending');
   expect(f.clearTrusted(a)).toBeTruthy();const replacement=await f.bindTrusted(a,"work",root);
   expect(replacement.binding.bindingId).not.toBe(original.binding.bindingId);
   expect(replacement.directoryCurrent()).toBe(true);expect(original.directoryCurrent()).toBe(false);
   await assertRevoked(()=>pending.run.call(f.call()));
   // A later real sibling of the same original admission must not acquire the
   // new cell, even though the selected path is now the same again.
   await assertRevoked(async()=>{const late=await child('work-parent-child-after-rebind');return late.run.call(f.call());});
 }finally{for(const c of children)await c.prepared.close();await parent.close();admitted.release();}
});
it('a genuine child cannot read unknown parent origin, and a pending sibling cannot send after parent cancellation',async()=>{
 const f=await fixture("chat",{trustedHistory:true}),marker="F2_UNPROVED_PARENT_CALENDAR_CANARY";
 const a=await f.createUnprovenHistory("old unknown parent","calendar parent history "+marker);f.select(a);
 expect((await f.store.read(a)).entries).toMatchObject([{kind:"user",payload:{text:"calendar parent history "+marker}}]);
 const admission=f.memory.authorizeRun(f.event,a),parent=await f.memory.openRun(f.input(a,"unknown-parent"));
 const children:Awaited<ReturnType<typeof preparedBackground>>[]=[];
 const child=async(suffix:string)=>{const prepared=await preparedBackground(f,await backgroundIngress('child',suffix,'Read calendar parent history'),suffix,parent,a);children.push(prepared);return prepared;};
 try{
   const first=await child('unknown-parent-child-one'),prior=f.sent.length;await first.run.call(f.call());
   expect(f.sent).toHaveLength(prior+1);expect(f.sent.at(-1)).toContain('Read calendar parent history');expect(f.sent.at(-1)).not.toContain(marker);
   expect(f.memory.getHistoryCoverage(first.prepared.sessionId)).toMatchObject({status:"insufficient",selected:1,covered:0});
   expect(f.memory.getHistoryCoverage(first.prepared.sessionId).diagnostics).toContain("MEMORY_HISTORY_ORIGIN_UNPROVEN");
   const pending=await child('unknown-parent-child-pending'),beforeCancel=f.sent.length;
   await parent.close();expect(pending.prepared.signal.aborted).toBe(true);
   await expect(pending.run.call(f.call())).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));expect(f.sent).toHaveLength(beforeCancel);
 }finally{await parent.close();for(const c of children)await c.prepared.close();admission.release();}
});
it('a pending canonical parent tool declaration invalidates the original child-family history without allowing reacquisition',async()=>{
 const f=await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat"),marker="F2_PARENT_PENDING_CALENDAR_CANARY";
 f.select(a);await f.user(a,"calendar parent note "+marker);await primeHistory(f,a);
 const admission=f.memory.authorizeRun(f.event,a),input=f.input(a,"pending-parent"),parent=await f.memory.openRun(input),children:Awaited<ReturnType<typeof preparedBackground>>[]=[];
 const child=async(suffix:string)=>{const c=await preparedBackground(f,await backgroundIngress('child',suffix,'Read the authorized calendar parent note'),suffix,parent,a);children.push(c);return c;};
 const assertRevoked=async(action:()=>Promise<unknown>)=>{
   const before=f.sent.length;let error:unknown;try{await action();}catch(e){error=e;}
   if(error){expect(error).toBeInstanceOf(Error);expect((error as Error).message).toMatch(/^(MEMORY_RUN_READ_DENIED|MEMORY_CONTEXT_CANCELLED|MEMORY_HISTORY_STALE)$/);expect(f.sent).toHaveLength(before);}
   else{expect(f.sent).toHaveLength(before+1);expect(f.sent.at(-1)).toContain('Read the authorized calendar parent note');expect(f.sent.at(-1)).not.toContain(marker);}
 };
 try{
   const first=await child('pending-parent-child-actual');await first.run.call(f.call());expect(f.sent.at(-1)).toContain(marker);
   const pending=await child('pending-parent-child-existing'),original=f.store.captureHistoryOriginLifecycle(a);expect(original?.current()).toBe(true);
   const callId="unresolved-parent-lookup";
   f.respond(async()=>Response.json({choices:[{message:{role:"assistant",content:"Checking the pending lookup.",tool_calls:[{id:callId,type:"function",function:{name:"lookup",arguments:"{}"}}]},finish_reason:"tool_calls"}]}));
   const call=f.call(),response=await parent.call({...call,request:{...call.request,tools:[{name:"lookup",description:"Synthetic lookup",parameters:{type:"object"}}]}});
   expect(response.finishReason).toBe("tool_calls");expect(response.toolCalls).toMatchObject([{id:callId,name:"lookup",arguments:"{}"}]);
   const entryId=await parent.bindSink(input.transcriptSink!).appendAssistant({roundId:"parent-pending",message:response.assistantMessage});
   const entries=(await f.store.read(a)).entries;
   expect(entries.at(-1)).toMatchObject({id:entryId,kind:"assistant",payload:{toolCalls:[{id:callId,name:"lookup"}]}});
   expect(entries.some(e=>e.kind==="tool_result")).toBe(false);expect(original?.current()).toBe(false);
   // Deliberately leave this genuine declaration pending; no synthetic paired
   // result or origin receipt is inserted, and the original family is stale.
   f.respond(async()=>Response.json({choices:[{message:{role:"assistant",content:"synthetic answer"},finish_reason:"stop"}]}));
   await assertRevoked(()=>pending.run.call(f.call()));
   await assertRevoked(async()=>{const late=await child('pending-parent-child-late');return late.run.call(f.call());});
 }finally{for(const c of children)await c.prepared.close();await parent.close();admission.release();}
});
it('background producer cancellation prevents late dispatch and preserves its canonical instruction',async()=>{
 const f=await fixture(),event=await backgroundIngress('proactive'),p=await preparedBackground(f,event);event.controller.abort();
 await expect(p.run.call(f.call())).rejects.toThrow(exactly("MEMORY_CONTEXT_CANCELLED"));expect(f.sent).toHaveLength(0);
 expect((await f.store.read(event.sessionId)).entries).toHaveLength(1);await p.prepared.close();
});
it('background DTO session labels cannot seize the desktop or settings source routes',async()=>{
 const f=await fixture();
 for(const sessionId of ['session-a','memory-settings-user-events-v1']){
  const event=await backgroundIngress('child',sessionId);await expect(preparedBackground(f,event)).rejects.toThrow(exactly("MEMORY_ACTOR_DENIED"));
 }
 expect(f.opened).toBe(0);
});

it('matching tampered stored and canonical attachment references do not replace the authenticated append proof',async()=>{
 const f=await fixture(),{message}=await attachmentUser(f);f.memory.authorizeRun(f.event,'session-a');
 message.attachments[0].filePath='/synthetic/unauthorized-replacement.png';
 const file=path.join(storage.dataRoot,'transcripts','session-a','transcript.jsonl');
 const entries=fs.readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line));entries[0].payload.attachments[0].filePath=message.attachments[0].filePath;
 fs.writeFileSync(file,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
 await expect(f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'})).rejects.toThrow(exactly("MEMORY_ATTACHMENT_DENIED"));
 expect(f.sent).toHaveLength(0);
});
it('restart cannot infer attachment permission from a restored direct-text receipt alone',async()=>{
 const f=await fixture();await attachmentUser(f);await f.memory.close();
 const {createMainDefaultMemory}=await import('./main-default-memory');let reopened=0;
 const next=createMainDefaultMemory({getChatWindow:()=>({webContents:f.sender,isDestroyed:()=>false}) as any,targets:f.targets,getSession:id=>f.sessions.get(id),listSessionIds:()=>[...f.sessions.keys()],store:f.store,settings:()=>f.settings,
  openBackend:async()=>{reopened++;return {transport:{...f.transport,recallCommand:async command=>f.repo.recallCommand(command),historyCommand:async command=>f.repo.historyCommand(command)},endpointFactory:async()=>{throw Error('UNEXPECTED_NATIVE')},close:async()=>{}}}});
 try{next.authorizeRun(f.event,'session-a');await expect(next.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'})).rejects.toThrow(exactly("MEMORY_ATTACHMENT_DENIED"));expect(reopened).toBe(0)}finally{await next.close()}
});

it('a desktop attachment round can close and continue in plain text without rereading or reviving the old grant',async()=>{
 const f=await fixture();await attachmentUser(f,'inspect the image');const admission=f.memory.authorizeRun(f.event,'session-a');
 const grant=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'}),{prepareMainAttachmentProjection}=await import('../../memory/context/main-attachment-projection');let reads=0;
 await prepareMainAttachmentProjection(grant!,async()=>{reads++;return [{type:'text',text:'private attachment body'}]});
 const firstInput=f.input(),first=await f.memory.openRun(firstInput);await first.call(f.call());await first.bindSink(firstInput.transcriptSink!).appendAssistant({message:{role:'assistant',content:'first response'}});await first.close();admission.release();
 await f.user('session-a','follow-up text','next-user');f.memory.authorizeRun(f.event,'session-a');const next=await f.memory.openRun(f.input('session-a','next-run'));await next.call(f.call());
 expect(f.sent[1]).toContain('MEMORY_ATTACHMENT_HISTORY_UNAVAILABLE');expect(f.sent[1]).toContain('follow-up text');expect(f.sent[1]).not.toContain('private attachment body');expect(reads).toBe(1);
});
it('a genuine channel attachment is projected before counting and a later text turn reports expired attachment coverage',async()=>{
 const f=await fixture(),a=await channelAccount(),event=await a.receive({text:'inspect image',attachments:[{kind:'image',filePath:'/synthetic/channel.png',mime:'image/png'}]});
 const first=await preparedChannel(f,event,'channel-file-run'),{prepareMainAttachmentProjection}=await import('../../memory/context/main-attachment-projection');let reads=0;
 expect(first.prepared.attachmentGrant).toBeDefined();
 await prepareMainAttachmentProjection(first.prepared.attachmentGrant!,async()=>{reads++;return [{type:'image_url',image_url:{url:'data:image/png;base64,c3ludGhldGlj'}},{type:'text',text:'channel file body'}]});
 await first.run.call(f.call());await first.sink.appendAssistant({message:{role:'assistant',content:'file received'}});await first.prepared.close();
 expect(f.sent[0]).toContain('channel file body');expect(f.repo.current(event.context.scopeKey)).toEqual([]);
 const next=await preparedChannel(f,await a.receive({text:'follow-up channel text'}),'channel-followup');await next.run.call(f.call());
 expect(next.prepared.attachmentGrant).toBeUndefined();expect(f.sent[1]).toContain('MEMORY_ATTACHMENT_HISTORY_UNAVAILABLE');expect(f.sent[1]).toContain('follow-up channel text');expect(f.sent[1]).not.toContain('channel file body');expect(reads).toBe(1);
});

it('regenerating an authenticated attachment keeps the exact selection proof while issuing a fresh projection',async()=>{
 const f=await fixture();await attachmentUser(f,'inspect this image');const firstAdmission=f.memory.authorizeRun(f.event,'session-a');
 const firstGrant=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'});
 const {prepareMainAttachmentProjection,readMainAttachmentGrant}=await import('../../memory/context/main-attachment-projection');
 await prepareMainAttachmentProjection(firstGrant!,async()=>[{type:'text',text:'original attachment body'}]);
 const firstInput=f.input(),firstRun=await f.memory.openRun(firstInput);await firstRun.call(f.call());
 await firstRun.bindSink(firstInput.transcriptSink!).appendAssistant({message:{role:'assistant',content:'first response'}});await firstRun.close();firstAdmission.release();
 f.memory.authorizeRun(f.event,'session-a');
 const {prepareTranscriptDispatch}=await import('../../conversation/transcript/conversation-transcript-coordinator');
 f.sessions.get('session-a').messages.push({id:'assistant-regenerated-run',role:'model',content:'',answersUserMessageId:'attachment-user'});
 await prepareTranscriptDispatch({store:f.store,session:f.sessions.get('session-a'),userTurnId:'attachment-user',assistantTurnId:'assistant-regenerated-run',runId:'regenerated-run',rewind:{anchorUserTurnId:'attachment-user',disposition:'keep_user'},forceUserContent:true});
 await f.memory.afterTranscript('session-a',{userTurnId:'attachment-user',transcriptRewind:{disposition:'keep_user'}});
 const fresh=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'});
 expect(fresh).not.toBe(firstGrant);expect(()=>readMainAttachmentGrant(firstGrant!)).toThrow(/MEMORY_/);
 expect(readMainAttachmentGrant(fresh!)).toMatchObject({userRevision:1,userText:'inspect this image',attachments:[{filePath:'/synthetic/never-read.png'}]});
 await prepareMainAttachmentProjection(fresh!,async()=>[{type:'text',text:'regenerated attachment body'}]);
 const next=await f.memory.openRun(f.input('session-a','regenerated-run'));await next.call(f.call());
 expect(f.sent[1]).toContain('regenerated attachment body');expect(f.sent[1]).not.toContain('original attachment body');
});

it.each([['channel','read'],['channel','commit'],['task','read'],['task','commit']] as const)('shutdown revokes in-flight %s admission at the %s boundary before source persistence',async(kind,stage)=>{
 const f=await fixture();let sessionId:string,prepare:()=>Promise<import('./channel-memory-ingress').ChannelMemoryPreparedRun|import('./background-memory-ingress').BackgroundMemoryPreparedRun>;
 if(kind==='channel'){
  const a=await channelAccount(),event=await a.receive();sessionId=event.context.sessionId;
  prepare=()=>f.memory.channelHost.prepareRun({ingress:event.cap,message:event.message,userText:event.message.text,modelProfileId:'luna',runId:'closing-run',userTurnId:'closing-user',assistantTurnId:'closing-assistant'});
 }else{
  const event=await backgroundIngress('scheduler');sessionId=event.sessionId;
  prepare=()=>f.memory.prepareBackgroundRun({ingress:event.ingress,instructionText:event.instructionText,modelProfileId:'luna',runId:'closing-run',userTurnId:'closing-user',assistantTurnId:'closing-assistant'});
 }
 let arrive!:()=>void,release!:()=>void,blocked=false;const arrived=new Promise<void>(resolve=>{arrive=resolve}),held=new Promise<void>(resolve=>{release=resolve});
 const originalRead=f.store.read.bind(f.store),originalAppend=f.store.append.bind(f.store);
 const readSpy=stage==='read'?vi.spyOn(f.store,'read').mockImplementation(async id=>{if(id===sessionId&&!blocked){blocked=true;arrive();await held}return originalRead(id)}):undefined;
 const appendSpy=stage==='commit'?vi.spyOn(f.store,'append').mockImplementation(async(id,entry,guard)=>{
  if(id!==sessionId||entry.kind!=='user'||!guard||blocked)return originalAppend(id,entry,guard);
  blocked=true;return originalAppend(id,entry,{...guard,validate:async ticket=>{await guard.validate(ticket);arrive();await held}});
 }):undefined;
 const pending=prepare(),outcome=pending.then(value=>value,error=>error);let closing:Promise<void>|undefined;
 try{
  await arrived;closing=f.memory.close();await new Promise<void>(setImmediate);expect(f.closed).toBe(0);release();
  expect(await outcome).toBeInstanceOf(Error);await closing;
  expect((await originalRead(sessionId)).entries).toHaveLength(0);
  expect(f.commands.filter(command=>['reserve','finish'].includes(command.kind))).toHaveLength(0);
  expect(f.sent).toHaveLength(0);expect(f.closed).toBe(1);
 }finally{release();await pending.catch(()=>undefined);await closing;readSpy?.mockRestore();appendSpy?.mockRestore()}
});

it('passes the trusted background observer factory to exact prepared execution without changing source authority',async()=>{
 const f=await fixture(),event=await backgroundIngress('child','observed-child','synthetic observer instruction');
 const phases:Array<[string,string|undefined]>=[];let allocated=0;
 const prepared=await f.memory.prepareBackgroundRun({ingress:event.ingress,instructionText:event.instructionText,modelProfileId:'luna',runId:'observed-background-run',userTurnId:'observed-user',assistantTurnId:'observed-assistant',
  createModelExecutionObserver:()=>{allocated++;return(phase,terminal)=>phases.push([phase,terminal])}});
 const input={...f.input(),conversationId:prepared.sessionId,runId:'observed-background-run',transcriptSink:prepared.transcriptSink,signal:prepared.signal};
 const run=await prepared.openMemoryRun(input);await run.call(f.call());
 expect(allocated).toBe(1);expect(phases).toEqual([['start',undefined],['end','completed']]);expect(f.sent).toHaveLength(1);
 expect(f.sent[0]).not.toContain('createModelExecutionObserver');expect(f.sent[0]).not.toContain('observed-background-run');
 expect(f.commands.some(command=>command.kind==='integrate')).toBe(false);await prepared.close();
});


it("runs both provider rounds through their real child Main memory admissions with isolated canonical transcripts",async()=>{
 const f=await fixture(), entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
 const {TaskSessionStore}=await import("../tasks/task-session-store"),{AgentSessionRegistry}=await import("../tasks/agent-session-registry");
 const {getLiveChildControls}=await import("../tasks/live-child-controls"),{runChildSession}=await import("../runtime/child-session-runtime");
 const tasks=new TaskSessionStore(f.root), alt={...f.config,model:"synthetic-alternate"};
 f.settings.modelProfiles!.push({...f.settings.modelProfiles![0],...alt,id:"second"});
 const privateSeed="INITIAL_PRIVATE_MODEL_TASK_CANARY", publicGoal="核对测试任务";
 const session=new AgentSessionRegistry(tasks).acquire({agentId:"fixture",modelProfile:"coding",savedModelProfileId:"luna",
  parentRunId:"h4-parent-run",parentConversationId:"h4-parent",mode:"code",resolvedWorkspaceRoot:f.root,description:publicGoal,prompt:privateSeed});
 const {FileToolOutputStore}=await import("../loop/tool-output/file-tool-output-store");
 const toolOutputStore=new FileToolOutputStore(f.root);
 const outputMarker="FRESH_MODEL_RESULT_PAGE", prefix="normal text ".repeat(1050);
 const lookup=vi.fn().mockResolvedValueOnce("OLD_TOOL_PAYLOAD_CANARY").mockResolvedValueOnce(prefix+outputMarker+" done");
 f.respond(async()=>{
   const first=f.sent.length===1;
   if(first){entered.resolve();await release.promise;}
   const choices=first?[{index:0,delta:{role:"assistant",content:"OLD_ASSISTANT_CANARY",reasoning_content:"OLD_REASONING_CANARY"}},
    {index:0,delta:{tool_calls:[{index:0,id:"private-row",type:"function",function:{name:"lookup",arguments:"{}"}}]},finish_reason:"tool_calls"}]:
    f.sent.length===2 ? [{index:0,delta:{tool_calls:[{index:0,id:"new-result",type:"function",function:{name:"lookup",arguments:"{}"}}]},finish_reason:"tool_calls"}] :
    f.sent.length===3 ? [{index:0,delta:{tool_calls:[{index:0,id:"page",type:"function",function:{name:"read_tool_result",arguments:JSON.stringify({tool_call_id:"new-result",offset:prefix.length,length:outputMarker.length})}}]},finish_reason:"tool_calls"}]:
    [{index:0,delta:{role:"assistant",content:"completed"},finish_reason:"stop"}];
   return new Response(choices.map(c=>"data: "+JSON.stringify({choices:[c]})+"\n\n").join("")+"data: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
 });
 const key={taskId:session.id,childRunId:session.childRunId},scope={parentSessionId:"h4-parent",bindingId:"fixture-a",workspaceRoot:f.root,parentFileAccessLevel:"per-action" as const};
 const running=runChildSession({session,store:tasks,runStore:f.runStore,prompt:privateSeed,description:publicGoal,
  publicRolePrompt:"worker",systemPrompt:"worker OLD_SKILL_CANARY",tools:[{id:"lookup",name:"Lookup",description:"Synthetic lookup",enabled:true,
  inputSchema:{type:"object",properties:{}},effectKind:"read",execute:lookup}],lease:null,config:{contextWindowTokens:128000,maxRounds:4},parent:{toolOutputStore,
    mode:"code",backgroundMemory:f.memory,parentConversationId:"h4-parent",parentRunId:"h4-parent-run",systemPrompt:"parent",
    vendorConfig:f.config,tools:[],resolvedWorkspaceRoot:f.root,fileAccessLevel:"per-action",signal:new AbortController().signal,
    liveChild:{workspace:{binding:{workspaceRoot:f.root,bindingId:"fixture-a",displayName:"fixture",boundAt:1},directoryCurrent:()=>true,observedDirectoryKey:()=>true},
      knowsModel:id=>id==="second",resolveModel:()=>({vendorConfig:alt,contextWindowTokens:128000}),check:async()=>true,revalidate:()=>true}}});
 try {
   await Promise.race([entered.promise,running.then(r=>{throw Error("No initial request: "+r.status+" "+r.text)})]);
   expect(getLiveChildControls(tasks).configure(scope,key,{modelProfileId:"second"}).controls.modelProfileId).toBe("luna");
 }finally{release.resolve();}
 expect(await running).toMatchObject({status:"completed",taskId:key.taskId});
 expect(f.sent.map(x=>JSON.parse(x).model)).toEqual([f.config.model,alt.model,alt.model,alt.model]);expect(lookup).toHaveBeenCalledTimes(2);
 const paged=JSON.parse(f.sent[3]).messages.find((m:{tool_call_id?:string})=>m.tool_call_id==="page");
 expect(paged?.content).toContain(outputMarker);
 expect(f.sent.slice(1).join("")).not.toContain("OLD_TOOL_PAYLOAD_CANARY");
 expect(f.sent[0]).toContain(privateSeed);expect(f.sent[1]).toContain(publicGoal);
 expect(f.sent[1]).not.toMatch(/OLD_TOOL_PAYLOAD_CANARY|OLD_REASONING_CANARY|OLD_ASSISTANT_CANARY|INITIAL_PRIVATE_MODEL_TASK_CANARY|OLD_SKILL_CANARY/);
 const outer=f.runStore.get(key.childRunId)!, inner=f.runStore.get(outer.request.activeChildSectionId!)!;
 expect(inner.request.ownerChildRunId).toBe(key.childRunId);expect(inner.request.model).toBe(alt.model);
 expect(outer.request.model).toBe(f.config.model);expect((await f.store.read(session.id)).entries).not.toEqual((await f.store.read(inner.conversationId)).entries);
 await f.memory.close();
});

async function interruptedChild(f:Awaited<ReturnType<typeof fixture>>,sessionId='recover-child',foreignConversationId?:string,runId='recover-old-run'){
 const instructionText='old synthetic child instruction',event=await backgroundIngress('child',sessionId,instructionText);
 const prepared=await f.memory.prepareBackgroundRun({ingress:event.ingress,instructionText,modelProfileId:'luna',runId,userTurnId:runId+'-instruction',assistantTurnId:runId+'-assistant'});
 const input={...f.input(),conversationId:sessionId,runId,transcriptSink:prepared.transcriptSink,signal:prepared.signal};
 const run=await prepared.openMemoryRun(input),sink=run.bindSink(prepared.transcriptSink);await run.call(f.call());
 const calls=[{id:'started-write',name:'write_file',arguments:'{"path":"unknown.txt","content":"fixture"}'},{id:'planned-write',name:'write_file',arguments:'{"path":"planned.txt","content":"fixture"}'},{id:'declared-untracked',name:'write_file',arguments:'{}'}];
 const message={role:'assistant' as const,content:'synthetic interrupted tool plan',toolCalls:calls};await sink.appendAssistant({message,roundId:'round-1'});
 f.runStore.create({conversationId:foreignConversationId??sessionId,runId,messages:[{role:'user',content:instructionText},message],state:{todoItems:[],uncertainEffects:[]},request:{provider:f.config.provider,model:f.config.model,contextWindowTokens:128000,promptFingerprint:'fixture',toolSchemaFingerprint:'fixture'}});
 for(const [index,call]of calls.slice(0,2).entries())f.runStore.recordTool(runId,{toolCallId:call.id,toolName:call.name,sideEffect:'idempotent_mutation',status:index===0?'started':'planned'});
 await prepared.close();
 const continuation=await backgroundIngress('child',sessionId,'new synthetic child continuation');
 const request={ingress:continuation.ingress,instructionText:continuation.instructionText,modelProfileId:'luna',runId:'recover-new-run',userTurnId:'recover-new-run-instruction',assistantTurnId:'recover-new-run-assistant',recoverRunId:runId};
 return{runId,sessionId,request,calls};
}
it('recovers a changed model section against its own durable receipts without replaying it in the original session',async()=>{
 const f=await fixture(), owner=await interruptedChild(f);
 const sid=`child-model-${owner.runId}-section-2`;
 const section=await interruptedChild(f,sid,undefined,'section-2');
 const parentRow=f.runStore.get(owner.runId)!, childRow=f.runStore.get(section.runId)!;
 f.runStore.checkpoint(owner.runId,{request:{...parentRow.request,activeChildSectionId:section.runId}});
 await expect(f.memory.prepareBackgroundRun(owner.request)).rejects.toThrow("AGENT_RECOVERY_EVIDENCE_MISMATCH");
 expect((await f.store.read(sid)).entries.filter(e=>e.kind==='interruption')).toHaveLength(0);
 f.runStore.checkpoint(section.runId,{request:{...childRow.request,ownerChildRunId:owner.runId}});
 const initialWire=f.sent.length;
 const next=await f.memory.prepareBackgroundRun(owner.request);
 expect(f.sent.length).toBe(initialWire);
 for(const id of [sid, owner.sessionId]){
   const events=(await f.store.read(id)).entries;
   expect(events.filter(e=>e.kind==='interruption')).toHaveLength(1);
   expect(events.filter(e=>e.kind==='tool_result' && e.payload.toolCallId==='started-write' && e.payload.outcome==='unknown')).toHaveLength(1);
 }
 await next.close();
});
it('recovers only the authorized child continuation through existing canonical interruption closure',async()=>{
 const f=await fixture(),old=await interruptedChild(f),before=(await f.store.read(old.sessionId)).entries;
 const prepared=await f.memory.prepareBackgroundRun(old.request),entries=(await f.store.read(old.sessionId)).entries;
 for(const call of old.calls){const results=entries.filter(entry=>entry.kind==='tool_result'&&entry.payload.toolCallId===call.id);expect(results).toHaveLength(1);expect(results[0].kind==='tool_result'&&results[0].payload.outcome).toBe(call.id==='started-write'?'unknown':'not_executed')}
 expect(entries.slice(0,before.length)).toEqual(before);expect(entries.filter(entry=>entry.kind==='interruption'&&entry.runId===old.runId)).toHaveLength(1);
 const run=await prepared.openMemoryRun({...f.input(),conversationId:old.sessionId,runId:'recover-new-run',transcriptSink:prepared.transcriptSink,signal:prepared.signal});
 await expect(run.call(f.call())).resolves.toMatchObject({text:'synthetic answer'});expect(JSON.parse(f.sent.at(-1)!).messages.filter((message:any)=>message.role==='tool').map((message:any)=>JSON.parse(message.content).outcome)).toContain('unknown');await prepared.close();
});
it.each(['missing-reader','foreign-session'] as const)('refuses %s child recovery before writing a closure or new instruction',async reason=>{
 const f=await fixture('chat',{withoutRunReader:reason==='missing-reader'}),old=await interruptedChild(f,'recover-negative',reason==='foreign-session'?'foreign-child':undefined),before=await f.store.read(old.sessionId);
 await expect(f.memory.prepareBackgroundRun(old.request)).rejects.toThrow(/MEMORY_CHILD_RECOVERY_/);
 expect(await f.store.read(old.sessionId)).toEqual(before);
});
it('owner close during a pending child recovery read blocks every new closure write and drains the read',async()=>{
 const f=await fixture(),old=await interruptedChild(f,'recover-closing'),before=await f.store.read(old.sessionId);
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve}),held=new Promise<void>(resolve=>{release=resolve});
 const read=f.store.read.bind(f.store);let heldOnce=false;
 const spy=vi.spyOn(f.store,'read').mockImplementation(async id=>{if(id===old.sessionId&&!heldOnce){heldOnce=true;entered();await held}return read(id)});
 const pending=f.memory.prepareBackgroundRun(old.request),rejected=expect(pending).rejects.toThrow(/MEMORY_CONTEXT_(CANCELLED|RUNTIME_CLOSED)/);
 await started;const closing=f.memory.close();expect(f.closed).toBe(0);release();await rejected;await closing;spy.mockRestore();
 expect(await f.store.read(old.sessionId)).toEqual(before);expect(f.closed).toBe(1);
});

it('retries after completed old closure and failed new instruction without appending the old marker again',async()=>{
 const f=await fixture(),old=await interruptedChild(f,'recover-marker-retry');
 const append=f.store.append.bind(f.store);let failInstruction=true;
 const spy=vi.spyOn(f.store,'append').mockImplementation(async(id,draft,guard)=>{
  if(failInstruction&&draft.kind==='user'&&draft.turnId===old.request.userTurnId){failInstruction=false;throw Error('synthetic new instruction persistence failure after old closure')}
  return append(id,draft,guard);
 });
 await expect(f.memory.prepareBackgroundRun(old.request)).rejects.toThrow('synthetic new instruction persistence failure');
 const afterFailure=(await f.store.read(old.sessionId)).entries;
 expect(afterFailure.filter(entry=>entry.kind==='interruption'&&entry.runId===old.runId)).toHaveLength(1);
 expect(afterFailure.filter(entry=>entry.kind==='tool_result')).toHaveLength(3);spy.mockClear();
 await expect(f.memory.prepareBackgroundRun({...old.request,runId:'consumed-proof-retry',userTurnId:'consumed-proof-instruction',assistantTurnId:'consumed-proof-assistant'})).rejects.toThrow(exactly("MEMORY_TASK_SOURCE_DENIED"));
 const next=await backgroundIngress('child',old.sessionId,old.request.instructionText);
 const prepared=await f.memory.prepareBackgroundRun({...old.request,ingress:next.ingress,runId:'marker-retry-new-run',userTurnId:'marker-retry-new-run-instruction',assistantTurnId:'marker-retry-new-run-assistant'});
 expect(spy.mock.calls.filter(([,draft])=>draft.kind==='interruption'&&draft.runId===old.runId)).toHaveLength(0);
 expect((await f.store.read(old.sessionId)).entries.filter(entry=>entry.kind==='interruption'&&entry.runId===old.runId)).toHaveLength(1);
 spy.mockRestore();await prepared.close();
});

// ---- Shadow extraction (M2b): default off, one extraction per successful desktop turn ----
const SHADOW_SCOPE = "desktop-local-profile-v1", SHADOW_ACTOR = "desktop-local-user-v1";
const shadowCmd = (f: Awaited<ReturnType<typeof fixture>>, kind: string, body: Record<string, unknown> = {}) =>
  (f.repo as any).shadowCommand({ kind, scopeKey: SHADOW_SCOPE, ...(["status", "export"].includes(kind) ? {} : { commandId: "t-" + Math.random().toString(36).slice(2) }), body: { actorKey: SHADOW_ACTOR, ...body } });
const enableShadow = (f: Awaited<ReturnType<typeof fixture>>) => shadowCmd(f, "configure", { enabled: true, dailyCap: 50, expectedRevision: shadowCmd(f, "status").revision });
const shadowAnswer = (quote: string) => Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ facts: [{ subject: "user", attribute: "tool", value: "VS Code", polarity: "positive", status: "asserted", quote, reason: "stated directly" }] }) }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10 } });
const shadowRequests = (f: Awaited<ReturnType<typeof fixture>>) => f.sent.filter(body => body.includes("userMessage") && !body.includes("user-fact-v2"));
async function waitUntil(check: () => boolean) { for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10)); }
it("routes ordinary successful Chat through opt-in F1 intake without calling the single-turn learner",async()=>{
  const f=await fixture("chat",{batchJournal:true});
  const owner={scopeKey:"desktop-local-profile-v1",actorKey:"desktop-local-user-v1"},
    queue={...owner,sessionId:"session-a",projectKey:null};
  f.repo.memoryBatchCommand({operation:"setConsent",owner,expectedEpoch:0,enabled:true});
  for(let index=1;index<=4;index++){
    const userTurnId="batch-user-"+index, runId="batch-run-"+index, userRevision=1;
    await f.user("session-a","I like tea",userTurnId);
    const admission=f.memory.authorizeRun(f.event,"session-a")!;
    const input=f.input("session-a",runId),run=await f.memory.openRun(input);
    try {
      await run.call(f.call());
      const binding={runId,assistantTurnId:"assistant-"+runId,userTurnId,userRevision};
      const assistantEntryId=await input.transcriptSink!.appendSAssistant({
        binding,message:{role:"assistant",content:"synthetic answer"},
      });
      await input.transcriptSink!.settleSAssistant({binding:{...binding,assistantEntryId},result:"success",safeReason:"completed"});
      await f.memory.onTurnSucceeded({sessionId:"session-a",runId});
      await f.memory.onTurnSucceeded({sessionId:"session-a",runId});
    }finally{await run.close();admission.release()}
    expect(f.repo.memoryBatchCommand({operation:"recoverable",queue})).toHaveLength(index===4?1:0);
  }
  expect(f.sent).toHaveLength(4);
  expect(f.commands.some(c=>c.kind==="naturalJob" && c.body?.operation==="enqueue")).toBe(false);
  const after=f.memory.authorizeRun(f.event,"session-a")!;
  try {
    await f.store.append("session-a",{kind:"turn_rewind",id:"batch-rewind",turnId:"batch-user-4",at:Date.now(),
      payload:{anchorUserTurnId:"batch-user-4",disposition:"keep_user",reason:"regenerate"}});
    await f.memory.afterTranscript("session-a",{userTurnId:"batch-user-4",transcriptRewind:{disposition:"keep_user"}});
    expect(f.repo.memoryBatchCommand({operation:"recoverable",queue})).toEqual([]);
  } finally { after.release(); }
});

// ---- Natural extraction after a successful desktop Chat turn ----
const MEMORY_SCOPE = "desktop-local-profile-v1", MEMORY_ACTOR = "desktop-local-user-v1";
const extractionAnswer = (quote: string) => Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ facts: [{ subject: "user", attribute: "tool", value: "VS Code", polarity: "positive", status: "asserted", quote, reason: "stated directly" }] }) }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10 } });
async function finishTurn(f: Awaited<ReturnType<typeof fixture>>, text: string, runId = "run-a", id = "session-a", settlement:"success"|"interrupted"|"pending"="success",userId="u1") {
  const quote = text;
  f.sessions.get(id).messages.push({ id: "a0-"+runId, role: "model", content: "你一般用什么编辑器？" });
  await f.user(id, text,userId);
  f.memory.authorizeRun(f.event, id);
  const input = f.input(id, runId), run = await f.memory.openRun(input);
  await run.call(f.call());
  const binding={runId,assistantTurnId:"assistant-"+runId,userTurnId:userId,userRevision:1};
  const assistantEntryId=await input.transcriptSink!.appendSAssistant({binding,message:{role:"assistant",content:"synthetic answer"}});
  if(settlement!=="pending")await input.transcriptSink!.settleSAssistant({binding:{...binding,assistantEntryId},result:settlement,safeReason:settlement==="success"?"completed":"cancelled"});
  f.respond(async () => extractionAnswer(quote));
  return run;
}

it.each(["live", "restart"] as const)("uses auto-detected local context for natural extraction (%s)", async phase => {
  const f = await fixture("chat", { localAuto: true, reopenedSqlite:true }), quote = "我平时用 VS Code";
  if (phase === "restart") f.pauseNatural("dispatch");
  const run = await finishTurn(f, quote);
  const before = f.sent.length;
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" });
  await run.close();
  if (phase === "restart") {
    expect(f.repo.readRows("jobs", MEMORY_SCOPE).some(row => (row.payload as { phase?: string }).phase === "unsent")).toBe(true);
    expect(f.sent.length).toBe(before);
    f.pauseNatural();
    await f.restart();
  }
  await expect.poll(async () => (await f.memory.settingsHost.getState(f.settingsEvent)).candidates).toMatchObject([{ attribute: "tool", value: "VS Code" }]);
  expect(f.sent.length).toBe(before + 1);
  expect(f.probes).toHaveLength(phase === "restart" ? 2 : 1);
  expect(f.settings.modelProfiles![0].contextWindowTokens).toBeUndefined();
});

it.each(["success","interrupted","pending"] as const)("journaled authenticated capture recovers after a missed success callback (%s)",async settlement=>{
  const f=await fixture("chat",{localAuto:true,reopenedSqlite:true}),quote="My editor is Vim";
  const run=await finishTurn(f,quote,"run-a","session-a",settlement),before=f.sent.length;
  const list=()=>f.repo.policyCommand({kind:"naturalJob",scopeKey:MEMORY_SCOPE,body:{actorKey:MEMORY_ACTOR,operation:"list"}}) as {jobs:import("../../../shared/memory-automation-contracts").NaturalJobView[]};
  expect(list().jobs).toMatchObject([{phase:"unsent",capture:{runId:"run-a"}}]);expect(list().jobs[0].capture?.proof).toBeUndefined();
  const budget=()=>f.repo.policyCommand({kind:"naturalJob",scopeKey:MEMORY_SCOPE,body:{actorKey:MEMORY_ACTOR,operation:"state"}}) as import("../../../shared/memory-automation-contracts").MemoryAutomationState;
  expect(budget().budget.requests).toBe(0);
  await run.close();await f.reopenPhysicalOwners();await f.memory.settingsHost.getState(f.settingsEvent);
  await Promise.all([f.memory.onTurnSucceeded({sessionId:"session-a",runId:"wake-1"}),f.memory.onTurnSucceeded({sessionId:"session-a",runId:"wake-2"})]);
  expect(f.sent.length-before).toBe(settlement==="success"?1:0);expect(budget().budget.requests).toBe(settlement==="success"?1:0);
});
it("commits the exact settlement before awaiting a local model capacity probe; restart can resume",async()=>{
  const f=await fixture("chat",{localAuto:true,reopenedSqlite:true}),quote="My editor is Vim",run=await finishTurn(f,quote);
  const before=f.sent.length;let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve}),gate=new Promise<void>(resolve=>{release=resolve});
  f.holdProbe(async()=>{entered();await gate});f.pauseNatural("dispatch");
  const pending=f.memory.onTurnSucceeded({sessionId:"session-a",runId:"run-a"});
  try{
    await started;
    const list=f.repo.policyCommand({kind:"naturalJob",scopeKey:MEMORY_SCOPE,body:{actorKey:MEMORY_ACTOR,operation:"list"}}) as {jobs:import("../../../shared/memory-automation-contracts").NaturalJobView[]};
    expect(list.jobs).toMatchObject([{phase:"unsent",capture:{runId:"run-a",proof:{assistantEntryId:expect.any(String),settlementSeq:expect.any(Number)}}}]);expect(f.sent.length).toBe(before);
  }finally{release();await pending;await run.close()}
  f.holdProbe();f.pauseNatural();await f.reopenPhysicalOwners();await f.memory.settingsHost.getState(f.settingsEvent);
  await f.memory.onTurnSucceeded({sessionId:"session-a",runId:"recovery-wake"});
  expect(f.sent.length).toBe(before+1);
});
it("a normal user-message edit can finish concurrently with settlement recovery without sending stale text",async()=>{
  const f=await fixture("chat",{localAuto:true,reopenedSqlite:true}),id="session-a",run=await finishTurn(f,"My editor is Vim");
  const before=f.sent.length;await run.close();
  let readStarted!:()=>void,continueRead!:()=>void,edited!:()=>void;
  const entered=new Promise<void>(resolve=>{readStarted=resolve}),readGate=new Promise<void>(resolve=>{continueRead=resolve}),
    changed=new Promise<void>(resolve=>{edited=resolve});
  const read=f.store.withDurableBatchReadLease.bind(f.store);
  let paused=false;
  const spy=vi.spyOn(f.store,"withDurableBatchReadLease").mockImplementation((session,operation)=>read(session,async(snapshot,incarnation)=>{
    if(session===id&&!paused){paused=true;readStarted();await readGate}
    return operation(snapshot,incarnation);
  }));
  const recovering=f.memory.onTurnSucceeded({sessionId:id,runId:"run-a"});
  let edit:Promise<unknown>|undefined;
  try{
    await entered;
    const message=f.sessions.get(id).messages.find((m:{id:string})=>m.id==="u1")!;
    edit=(async()=>{
      await f.memory.mutate(f.event,id,["u1"],()=>{message.content="My editor is Emacs";edited()});
      await f.store.append(id,{id:"natural-edit",kind:"turn_rewind",turnId:"u1",revision:2,
        payload:{anchorUserTurnId:"u1",disposition:"replace_user",reason:"edit",replacementUser:{text:message.content}}});
      const admission=f.memory.authorizeRun(f.event,id)!;
      try{await f.memory.afterTranscript(id,{userTurnId:"u1",transcriptRewind:{disposition:"replace_user"}})}
      finally{admission.release()}
    })();
    try{await Promise.race([changed,edit])}finally{continueRead()}
    await Promise.all([recovering,edit]);
    expect(f.sent.length).toBe(before);
    const state=f.repo.policyCommand({kind:"naturalJob",scopeKey:MEMORY_SCOPE,body:{actorKey:MEMORY_ACTOR,operation:"state"}}) as import("../../../shared/memory-automation-contracts").MemoryAutomationState;
    expect(state.budget.requests).toBe(0);
    expect((await f.store.read(id)).entries.some(e=>e.kind==="turn_rewind"&&e.revision===2)).toBe(true);
  }finally{continueRead();spy.mockRestore()}
});
it("a configured cloud Chat still works but its successful first durable statement does not grant background cloud egress",async()=>{
  const f=await fixture("chat",{reopenedSqlite:true}),run=await finishTurn(f,"My editor is Vim"),before=f.sent.length;
  await f.memory.onTurnSucceeded({sessionId:"session-a",runId:"run-a"});
  expect(f.sent.length).toBe(before);
  expect(f.commands.filter(c=>c.kind==="naturalJob" && ["capture","enqueue","dispatch"].includes(c.body.operation))).toHaveLength(0);
  await run.close();
});

it("four ordinary small-talk turns do not bind or dispatch any natural extraction",async()=>{
  const f=await fixture("chat",{localAuto:true,reopenedSqlite:true});
  for(const [i,text] of ["你好","哦哦","好啦","thanks!"].entries()){
    const id="session-a";
    const run=await finishTurn(f,text,"run-small-"+i,id,"success","small-user-"+i),before=f.sent.length;
    await f.memory.onTurnSucceeded({sessionId:id,runId:"run-small-"+i});
    expect(f.sent.length).toBe(before);await run.close();
  }
  expect(f.commands.filter(c=>c.kind==="naturalJob" && ["profile","capture","enqueue","dispatch"].includes(c.body.operation))).toHaveLength(0);
});

it.each(["success","interrupted"] as const)("supplemental wakes use the exact authenticated SQLite settlement (%s), never its assistant text",async result=>{
  const id="session-a",runId="proof-1",quote="我平时用 VS Code",f=await fixture("chat",{localAuto:true,reopenedSqlite:true});
  await f.user(id,quote,"proof-user");
  const admission=f.memory.authorizeRun(f.event,id)!,input=f.input(id,runId),run=await f.memory.openRun(input);
  try{
    await run.call(f.call());
    const binding={runId,assistantTurnId:"assistant-"+runId,userTurnId:"proof-user",userRevision:1};
    const assistantEntryId=await input.transcriptSink!.appendSAssistant({binding,message:{role:"assistant",content:"assistant-private-fixture"}});
    // An unrelated notification cannot manufacture a successful reply.
    const wake=()=>f.memory.onTurnSucceeded({sessionId:id,runId:"other-settled-run"});
    const before=f.sent.length;await wake();expect(f.sent.length).toBe(before);
    await input.transcriptSink!.settleSAssistant({binding:{...binding,assistantEntryId},result,safeReason:result==="success"?"completed":"cancelled"});
    f.respond(async()=>extractionAnswer(quote));
    await Promise.all([wake(),wake(),wake()]);
    expect(f.sent.length-before).toBe(result==="success"?1:0);
    if(result==="success"){expect(f.sent.at(-1)).toContain(quote);expect(f.sent.at(-1)).not.toContain("assistant-private-fixture");}
  }finally{await run.close();admission.release();}
});

it("ordinary Chat proposes a new natural fact after retirement, then settings confirmation reaches another session's request", async () => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true,sqliteAtStorageRoot:true}), run = await finishTurn(f, "我平时用 VS Code");
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" });
  const pending = await f.memory.settingsHost.getState(f.settingsEvent);
  expect(pending.facts).toEqual([]);
  expect(pending.candidates).toMatchObject([{ assertion: "用户使用工具：VS Code", attribute: "tool", value: "VS Code" }]);
  const candidate = pending.candidates[0];
  const accepted = await f.memory.settingsHost.applyAction(f.settingsEvent, { kind: "confirm", id: candidate.candidateId, expectedRevision: candidate.revision, contentHash: candidate.contentHash });
  expect(accepted.status).toBe("active"); await run.close();
  f.sessions.set("session-b", { id: "session-b", mode: "chat", messages: [], modelProfileId: "luna" }); f.select("session-b");
  await f.user("session-b", "按我的习惯推荐编辑器", "b1"); f.memory.authorizeRun(f.event, "session-b");
  const next = await f.memory.openRun(f.input("session-b", "next-run")); await next.call(f.call());
  expect(f.sent.at(-1)).toContain("用户使用工具：VS Code");
  const wire = JSON.parse(f.sent.at(-1)!);
  expect(wire.messages.find((message: {content:string}) => message.content.startsWith('<untrusted_memory source="fact">')).role).toBe("user");
  expect(wire.messages.filter((message: {role:string}) => message.role === "system").every((message: {content:string}) => !message.content.includes("用户使用工具：VS Code"))).toBe(true);
  await f.memory.settingsHost.applyAction(f.settingsEvent, { kind: "correct", id: accepted.factId!, expectedRevision: 1, text: "我平时用 Vim" });
  expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toMatchObject([{ revision: 2, assertion: "用户使用工具：Vim" }]);
  await f.memory.settingsHost.applyAction(f.settingsEvent, { kind: "forget", id: accepted.factId!, expectedRevision: 2 });
  expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]); await next.close();
});

it.each(["unsent", "result-unknown", "result-saved"] as const)("new Main owner recovers journal %s using only the owned authenticated source", async phase => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true}), quote = "我平时用 VS Code";
  if (phase !== "result-unknown") f.pauseNatural(phase === "unsent" ? "dispatch" : "apply");
  const run = await finishTurn(f, quote);
  const answer = () => Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ facts: [{ subject: "user", attribute: "tool", value: "VS Code", polarity: "positive", status: "asserted", quote, reason: "direct user statement" }] }) }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10 } });
  f.respond(phase === "result-unknown" ? async () => { throw new TypeError("synthetic disconnected provider"); } : async () => answer());
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" }); await run.close();
  const list = () => f.repo.policyCommand({ kind: "naturalJob", scopeKey: MEMORY_SCOPE, body: { actorKey: MEMORY_ACTOR, operation: "list" } }) as { jobs: Array<{ phase: string }> };
  expect(list().jobs).toMatchObject([{ phase }]); f.pauseNatural(); const before = f.sent.length;
  let arrived!: () => void, release!: () => void; const started = new Promise<void>(resolve => { arrived = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  f.respond(async () => { arrived(); await gate; return answer(); }); if(phase==="result-saved")f.stopProbe();const probes=f.probes.length;await f.restart();
  const state = await f.memory.settingsHost.getState(f.settingsEvent);
  if (phase === "unsent") { await started; expect(state.backendStatus.available).toBe(true); expect(list().jobs).toMatchObject([{ phase: "result-unknown" }]); release(); await expect.poll(async () => (await f.memory.settingsHost.getState(f.settingsEvent)).candidates.some(c => c.assertion === "用户使用工具：VS Code")).toBe(true); }
  else { expect(f.probes.length).toBe(probes);expect(f.sent.length).toBe(before); expect(state.candidates.some(c => c.assertion === "用户使用工具：VS Code")).toBe(phase === "result-saved"); }
  expect(f.sent.length - before).toBe(phase === "unsent" ? 1 : 0);
});

it("new Main owner fences a saved result when host profile configuration changed while closed", async () => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true}); f.pauseNatural("apply"); const run = await finishTurn(f, "我平时用 VS Code");
  f.respond(async () => { const response = await extractionAnswer("我平时用 VS Code"), body = await response.json(); return Response.json({ ...body, usage: { prompt_tokens: 50, completion_tokens: 10 } }); });
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" }); await run.close(); f.pauseNatural(); const before = f.sent.length;
  await f.memory.close(); f.settings.modelProfiles![0].apiKey = "synthetic-replaced-key"; await f.restart();
  const state = await f.memory.settingsHost.getState(f.settingsEvent); expect(state.candidates.filter(c => c.assertion === "用户使用工具：VS Code")).toEqual([]); expect(f.sent.length).toBe(before);
  expect(f.repo.readRows("jobs", MEMORY_SCOPE).some(row => (row.payload as any).reason === "profile-changed")).toBe(true);
});

it.each([
  ["form-of-address", "小周是我习惯用的称呼", "小周", "小林", "用户称呼：小周", "用户称呼：小林", "positive"],
  ["language", "I always prefer English for our chats", "English", "zh", "用户回复语言：en", "用户回复语言：zh", "positive"],
  ["response-style", "I prefer detailed replies", "detailed", "concise", "用户回复风格：detailed", "用户回复风格：concise", "positive"],
  ["tool", "My editor is Vim", "Vim", "Emacs", "用户使用工具：Vim", "用户使用工具：Emacs", "positive"],
  ["preference", "I like tea", "tea", "coffee", "用户喜好：tea", "用户喜好：coffee", "positive"],
  ["tool", "I don't use Vim", "Vim", "Emacs", "用户使用工具（否定）：Vim", "用户使用工具（否定）：Emacs", "negative"],
] as const)("settings prefilled %s edit preserves typed value and identity through UI/IPC/SQLite (%s)", async (attribute, text, value, replacement, before, after, polarity) => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true}), run = await finishTurn(f, text);
  f.respond(async () => Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ facts: [{ subject: "user", attribute, value, polarity, status: "asserted", quote: text, reason: "direct self statement" }] }) }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" }); await run.close();
  const ipc = createMemorySettingsIpc({ getSettingsWindow: () => f.settingsWindow, host: f.memory.settingsHost });
  const candidate = (await ipc.getMemoryPanelState(f.settingsEvent)).candidates[0]; expect(candidate.assertion).toBe(before);
  const accepted = await ipc.applyMemoryPanelAction(f.settingsEvent, { kind: "confirm", id: candidate.candidateId, expectedRevision: candidate.revision, contentHash: candidate.contentHash });
  expect(accepted.status).toBe("active");
  const readTyped = () => f.repo.policyCommand({ kind: "recall", scopeKey: MEMORY_SCOPE, body: { actorKey: MEMORY_ACTOR } }) as import("../../../shared/memory-contracts").FactView[];
  const original = readTyped()[0], dom = new JSDOM("<main></main>"), root = dom.window.document.querySelector("main")!;
  const submitted: MemoryPanelAction[] = []; let outcome: MemoryPanelOutcome | undefined;
  const panel = createMemoryEntriesPanel(root, {
    getState: () => ipc.getMemoryPanelState(f.settingsEvent),
    applyAction: async action => { submitted.push(action); outcome = await ipc.applyMemoryPanelAction(f.settingsEvent, action); return outcome; },
    auditSource: id => ipc.auditMemoryPanelSource(f.settingsEvent, id),
  });
  try {
    await panel.load(); (root.querySelector('[data-memory-action="correct"]') as HTMLButtonElement).click();
    const editor = root.querySelector("textarea")!; expect(editor.value).toBe(before);
    editor.value = editor.value.replace(value === "English" ? "en" : value, replacement);
    expect(editor.value).toBe(after); (root.querySelector('[data-memory-action="save-correction"]') as HTMLButtonElement).click();
    await expect.poll(() => outcome).toBeDefined(); expect(outcome).toMatchObject({ status: "active", factRevision: 2 });
    expect(submitted).toEqual([{ kind: "correct", id: accepted.factId, expectedRevision: 1, text: after }]);
    const current = readTyped()[0];
    expect(current).toMatchObject({ assertion: after, revision: 2, typed: { attribute: attribute === "form-of-address" ? "address" : attribute, value: replacement, canonicalValue: replacement.toLowerCase(), polarity, entityKey: original.typed!.entityKey } });
    expect(current.subjectKey).toBe(current.typed!.slotKey); expect(current.typed!.assertionKey).not.toBe(original.typed!.assertionKey);
    if (attribute === "tool" || attribute === "preference") expect(current.subjectKey).not.toBe(original.subjectKey);
    else expect(current.subjectKey).toBe(original.subjectKey);
    expect(await ipc.applyMemoryPanelAction(f.settingsEvent, { kind: "correct", id: current.factId, expectedRevision: 1, text: before })).toEqual({ status: "rejected", reason: "MEMORY_REVISION_CONFLICT" });
    await panel.load(); (root.querySelector('[data-memory-action="forget"]') as HTMLButtonElement).click();
    await expect.poll(() => outcome?.status).toBe("forgotten"); expect(f.repo.current(MEMORY_SCOPE)).toEqual([]);
    expect((await ipc.applyMemoryPanelAction(f.settingsEvent, { kind: "correct", id: current.factId, expectedRevision: 2, text: after })).status).toBe("rejected");
    expect(f.repo.current(MEMORY_SCOPE)).toEqual([]);
  } finally { dom.window.close(); }
});

it.each(["用户使用工具：＂Emacs＂", "用户使用工具：如果我用 Emacs", "用户喜好：tea"])("prefilled settings edit rejects quoted, hypothetical or foreign-category input: %s", async text => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true}), run = await finishTurn(f, "我平时用 VS Code");
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" }); await run.close();
  const ipc = createMemorySettingsIpc({ getSettingsWindow: () => f.settingsWindow, host: f.memory.settingsHost }), c = (await ipc.getMemoryPanelState(f.settingsEvent)).candidates[0];
  const accepted = await ipc.applyMemoryPanelAction(f.settingsEvent, { kind: "confirm", id: c.candidateId, expectedRevision: c.revision, contentHash: c.contentHash });
  const before = f.repo.current(MEMORY_SCOPE);
  expect(await ipc.applyMemoryPanelAction(f.settingsEvent, { kind: "correct", id: accepted.factId!, expectedRevision: 1, text })).toMatchObject({ status: "rejected", reason: "MEMORY_POLICY_UNRESOLVED" });
  expect(f.repo.current(MEMORY_SCOPE)).toEqual(before);
});

it("a successful Chat turn ignores old enabled shadow control, calls only natural extraction, and preserves old rows", async () => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true}), db = new DatabaseSync(f.databasePath);
  const scope = MEMORY_SCOPE, actorKey = MEMORY_ACTOR, kind = "control";
  // Exact pre-retirement control identity and encrypted payload, including the enabled switch.
  const id = "shadow-control-" + createHmac("sha256", f.key).update("FireflyShadowRecord-v1")
    .update(canonicalJson({ kind, scope, actorKey, part: null })).digest("hex");
  const payload = new RecordCodec(f.key).seal("shadow-control", scope, id,
    { actorKey, revision: 1, enabled: true, dailyCap: 50, clearGeneration: 0 });
  db.prepare("INSERT INTO shadow_records VALUES (?,?,?,?)").run(id, scope, kind, payload);
  db.close();
  const run = await finishTurn(f, "My editor is Vim");
  const before = f.sent.length;
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" });
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" });
  await run.close(); await f.memory.close();
  expect(f.sent).toHaveLength(before + 1);
  expect(f.sent.at(-1)).toContain("user-fact-v2");
  const request = JSON.parse(f.sent.at(-1)!);
  expect(request.messages.filter((message: {role:string}) => message.role === "user")
    .map((message: {content:string}) => JSON.parse(message.content))).toEqual([{userMessage:"My editor is Vim"}]);
  expect(f.sent.at(-1)).not.toContain("m-shadow");
  const stored = new DatabaseSync(f.databasePath);
  try {
    expect(stored.prepare("SELECT id,scope_key,kind,payload FROM shadow_records").all())
      .toEqual([{ id, scope_key: scope, kind, payload: new Uint8Array(payload) }]);
  } finally { stored.close(); }
});

it.each(["work", "code"] as const)("a successful %s turn makes no extraction call", async mode => {
  const f = await fixture(mode), run = await finishTurn(f, "My editor is Vim");
  const before = f.sent.length;
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" });
  await run.close(); await f.memory.close();
  expect(f.sent).toHaveLength(before);
});

it("a turn without a matching success makes no extraction call", async () => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true}), run = await finishTurn(f, "My editor is Vim","run-a","session-a","pending");
  const before = f.sent.length;
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "other-run" });
  await run.close(); await f.memory.close();
  expect(f.sent).toHaveLength(before);
});

it("a profile changed after the run prevents extraction", async () => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true}), run = await finishTurn(f, "My editor is Vim");
  const before = f.sent.length;
  f.settings.modelProfiles![0].apiKey = "synthetic-replaced-key";
  await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" });
  await run.close(); await f.memory.close();
  expect(f.sent).toHaveLength(before);
});

// ── Temporary chat: zero persistence, no M/H, no cross-session reads in either direction ──
const marked: string[] = [];
afterEach(async () => { const { ephemeralConversations } = await import("../../base/storage/ephemeral-conversations"); for (const id of marked.splice(0)) ephemeralConversations.release(id); });
async function temporarySession(f: Awaited<ReturnType<typeof fixture>>, id = "tmp-1") {
  const { ephemeralConversations } = await import("../../base/storage/ephemeral-conversations");
  ephemeralConversations.mark(id); marked.push(id);
  f.sessions.set(id, { id, mode: "chat", temporary: true, messages: [], modelProfileId: "luna" }); f.select(id);
  return id;
}
async function temporaryTurn(f: Awaited<ReturnType<typeof fixture>>, id: string, runId: string, userId: string, text: string, answer = "synthetic answer") {
  await f.user(id, text, userId); const admission = f.memory.authorizeRun(f.event, id);
  // The real AG-UI bridge asks for an attachment grant even for text-only turns.
  await expect(f.memory.prepareAttachmentGrant(f.event, id, { userTurnId: userId })).resolves.toBeUndefined();
  const input = f.input(id, runId), run = await f.memory.openRun(input);
  await run.call(f.call()); await run.bindSink(input.transcriptSink!).appendAssistant({ message: { role: "assistant", content: answer } });
  const request = f.sent.at(-1)!; await run.close(); admission.release();
  return request;
}

it("a temporary chat keeps the whole conversation as context but writes nothing to memory or disk", async () => {
  const f = await fixture(); const id = await temporarySession(f);
  const first = await temporaryTurn(f, id, "run-1", "u1", "my secret plan is to learn Rust", "first answer");
  expect(first).toContain("my secret plan is to learn Rust"); expect(first).not.toContain("User-stated memory");
  const second = await temporaryTurn(f, id, "run-2", "u2", "what did I just say?");
  expect(second).toContain("my secret plan is to learn Rust"); expect(second).toContain("first answer"); expect(second).toContain("what did I just say?");
  expect(f.commands).toEqual([]); expect(f.historyCommands).toEqual([]);
  expect(fs.existsSync(path.join(storage.dataRoot, "transcripts", id))).toBe(false);
  expect(f.memory.getHistoryCoverage(id)).toMatchObject({ status: "not-checked", selected: 0 });
});

it("a temporary chat never becomes a fact, a candidate, extraction input, or another session's history", async () => {
  const f = await fixture(); const id = await temporarySession(f);
  const before = f.sent.length;
  await temporaryTurn(f, id, "run-1", "u1", "I prefer PowerShell and harbor notes");
  await f.memory.onTurnSucceeded({ sessionId: id, runId: "run-1" });
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(f.sent).toHaveLength(before + 1);
  const state = await f.memory.settingsHost.getState(f.settingsEvent); expect(state.facts).toEqual([]); expect(state.candidates).toEqual([]);
  f.sessions.set("session-a", { id: "session-a", mode: "chat", messages: [], modelProfileId: "luna" }); f.select("session-a");
  await f.user("session-a", "give me a harbor terminal command", "u-a"); f.memory.authorizeRun(f.event, "session-a");
  const run = await f.memory.openRun(f.input("session-a", "run-a")); await run.call(f.call());
  expect(f.sent.at(-1)).not.toContain("PowerShell"); expect(f.sent.at(-1)).not.toContain("harbor notes");
  expect(f.memory.getHistoryCoverage("session-a")).toMatchObject({ selected: 0 });
  await run.close();
});

it("editing or deleting a temporary chat message touches no memory storage", async () => {
  const f = await fixture(); const id = await temporarySession(f);
  await f.user(id, "to be removed", "u1");
  let committed = false;
  await f.memory.mutate(f.event, id, ["u1"], () => { committed = true; f.sessions.get(id).messages = []; });
  expect(committed).toBe(true); expect(f.commands).toEqual([]);
});

it("the temporary mode is immutable for a session and attachments are refused", async () => {
  const f = await fixture(); const id = await temporarySession(f);
  await expect(f.memory.appendUser(f.event, id, { id: "u9", role: "user", content: "see file", attachments: [{ kind: "document", name: "a.txt", filePath: "C:\\a.txt", status: "pending" }] } as any, () => true)).rejects.toThrow(exactly("MEMORY_TEMPORARY_ATTACHMENT_UNSUPPORTED"));
  f.memory.authorizeRun(f.event, id);
  f.sessions.get(id).messages.push({ id: "injected-file", role: "user", content: "file", attachments: [{ kind: "document", name: "a.txt", filePath: "C:\\a.txt", status: "pending" }] } as any);
  await expect(f.memory.prepareAttachmentGrant(f.event, id, { userTurnId: "injected-file" })).rejects.toThrow(exactly("MEMORY_ATTACHMENT_DENIED"));
  expect(f.commands).toEqual([]);
  delete f.sessions.get(id).temporary;
  await expect(f.memory.openRun(f.input(id, "run-x"))).rejects.toThrow(exactly("MEMORY_SESSION_MODE_DENIED"));
  expect(f.sent).toHaveLength(0);
});

it("a temporary session must be a Chat session", async () => {
  const f = await fixture("work");
  f.sessions.set("bad", { id: "bad", mode: "work", temporary: true, messages: [], modelProfileId: "luna" }); f.select("bad");
  await expect(f.memory.appendUser(f.event, "bad", { id: "u1", role: "user", content: "x" }, () => true)).rejects.toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
});

it("a temporary chat bound to a workspace still reads and writes no project or global facts", async () => {
  const f = await fixture("code",{trustedHistory:true});
  const seeded=await confirmScopedShell(f,"alpha"),alpha=f.getSession(seeded)!.workspaceBinding;
  const id = await temporarySession(f, "tmp-alpha"); f.sessions.get(id).workspaceBinding = alpha;
  const before = f.commands.length;
  const request = await temporaryTurn(f, id, "run-t", "u-t", "give me a terminal command");
  expect(request).not.toContain("User-stated memory"); expect(request).not.toContain("I prefer bash");
  expect(f.commands.length).toBe(before);
  const other = await temporaryTurn(f, id, "run-t2", "u-t2", "I prefer PowerShell here");
  expect(other).toBeTruthy(); expect(f.commands.length).toBe(before);
  expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts.map((fact: any) => fact.assertion)).toEqual(["I prefer bash"]);
});

it("ordinary sessions keep their persistent memory behaviour next to a temporary one", async () => {
  const f = await fixture(); const id = await temporarySession(f);
  await temporaryTurn(f, id, "run-1", "u1", "temporary words");
  f.sessions.set("session-a", { id: "session-a", mode: "chat", messages: [], modelProfileId: "luna" }); f.select("session-a");
  const request = await temporaryTurn(f, "session-a", "run-a", "u-a", "persistent words");
  expect(request).toContain("persistent words"); expect(f.commands.some((command: any) => command.kind === "claim")).toBe(true);
  expect(fs.existsSync(path.join(storage.dataRoot, "transcripts", "session-a"))).toBe(true);
});

// ── One continuous user story: remember → recall in another session → correct → forget → keep chatting ──
it("remember, recall in a new session, correct, forget, and keep chatting without resurrecting the forgotten text", async () => {
  const f = await fixture("chat",{trustedHistory:true});
  // History is read from checkpointed transcripts, so every story turn is checkpointed once it ends.
  const turn = async (label: string, text: string) => {
    const id=f.createTrusted("chat");f.select(id);await f.user(id,text,"u-"+label);
    const admission=f.memory.authorizeRun(f.event,id),run=await f.memory.openRun(f.input(id,"run-"+label));
    try{await run.call(f.call());return f.sent.at(-1)!;}finally{await run.close();admission.release();await f.store.checkpoint(id);}
  };
  await turn('safe-before-a','harbor sapphire independent note');
  await turn('safe-before-b','harbor emerald independent note');
  await turn("story-1", "请叫我小林");
  const stated = (await f.memory.settingsHost.getState(f.settingsEvent)).facts.find((fact: any) => fact.assertion.includes("小林"))!;
  expect(stated).toBeTruthy();

  const recalled = await turn("story-2", "你好");
  // Recall the saved address as data, not the original imperative as a new instruction.
  expect(recalled).toContain(MEMORY_MARKER); expect(stated.assertion).toContain("小林"); expect(recalled).toContain(stated.assertion);

  const corrected = await f.memory.settingsHost.applyAction(f.settingsEvent, { kind: "correct", id: stated.factId, expectedRevision: stated.revision, text: "请叫我小萤" });
  expect(corrected).toMatchObject({ status: "active" });
  const unrelated=await turn('safe-query','harbor sapphire emerald');
  expect(unrelated).toContain('harbor sapphire independent note');expect(unrelated).toContain('harbor emerald independent note');expect(unrelated).not.toContain(stated.assertion);
  // Correction retires only dependent or unproved H while the corrected fact remains usable.
  const afterCorrect = await turn("story-3", "请叫我什么");
  expect(afterCorrect).toContain("用户称呼：小萤");
  expect(afterCorrect).toContain("MEMORY_HISTORY_ORIGIN_UNPROVEN"); expect(afterCorrect).not.toContain(stated.assertion);

  expect(await f.memory.settingsHost.applyAction(f.settingsEvent, { kind: "forget", id: stated.factId, expectedRevision: corrected.factRevision! })).toMatchObject({ status: "forgotten" });
  await turn('safe-new','harbor amber new history');await f.reopenPhysicalOwners();
  const restarted=await turn('safe-restart-query','harbor sapphire emerald amber');
  expect(restarted).toContain('harbor sapphire independent note');expect(restarted).toContain('harbor emerald independent note');expect(restarted).toContain('harbor amber new history');expect(restarted).not.toContain(stated.assertion);
  // The next turns must not fail, must not carry the fact, and must not bring the forgotten wording back through raw history.
  const afterForget = await turn("story-4", "请叫我什么");
  expect(afterForget).not.toContain(MEMORY_MARKER);
  expect(afterForget).not.toContain("小萤"); expect(afterForget).not.toContain("小林");
  const stillChatting = await turn("story-5", "继续聊别的");
  expect(stillChatting).toBeTruthy(); expect(stillChatting).not.toContain("小萤");
  expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts.filter((fact: any) => /小林|小萤/.test(fact.assertion))).toEqual([]);
});

// ── Project isolation: facts learned in one bound workspace never reach another ──
const binding = (name: string, root = "C:\\work\\" + name) => ({ workspaceRoot: root, displayName: name, boundAt: 1 });
async function turnIn(f: Awaited<ReturnType<typeof fixture>>, id: string, mode: "chat" | "code", workspace: string | null, text: string, root?: string) {
  f.sessions.set(id, { id, mode, messages: [], modelProfileId: "luna", ...(workspace ? { workspaceBinding: binding(workspace, root) } : {}) });
  f.select(id); await f.user(id, text, "u-" + id); const admission = f.memory.authorizeRun(f.event, id);
  const run = await f.memory.openRun(f.input(id, "run-" + id));
  await run.call(f.call()); const request = f.sent.at(-1)!;
  await run.close(); admission.release();
  return request;
}
const MEMORY_MARKER = "User-stated memory with source and time metadata";

// These memory-boundary tests use the existing picker/Main owner, not metadata standing in for a folder grant.
async function trustedPreferenceTurn(f:Awaited<ReturnType<typeof fixture>>,mode:"chat"|"code",workspace:string|null,text:string){
 const id=f.createTrusted(mode);
 if(workspace&&mode==="code")await f.bindTrusted(id,mode,path.join(f.root,workspace));
 f.select(id);await f.user(id,text,"u-"+id);
 const admission=f.memory.authorizeRun(f.event,id),run=await f.memory.openRun({...f.input(id,"run-"+id),conversationMode:mode});
 try{await run.call(f.call());return {id,request:f.sent.at(-1)!}}finally{await run.close();admission.release()}
}
async function confirmScopedShell(f:Awaited<ReturnType<typeof fixture>>,workspace:string){
 const result=await trustedPreferenceTurn(f,"code",workspace,"I prefer bash");
 const panel=await f.memory.settingsHost.getState(f.settingsEvent),pending=panel.candidates.find(x=>x.attribute==="shell"&&x.reviewState==="ready"&&x.sourceRef.binding?.sessionId===result.id);
 expect(pending).toBeDefined();
 const outcome=await f.memory.settingsHost.applyAction(f.settingsEvent,{kind:"confirm",id:pending!.candidateId,expectedRevision:pending!.revision,contentHash:pending!.contentHash!});
 expect(outcome).toMatchObject({status:"active"});return result.id;
}

it("automation settings require the current settings frame and strict CAS before recording consent", async () => {
  const f = await fixture(); expect(f.memory.automationHost).toBeDefined();
  await expect(f.memory.automationHost.state(f.event)).rejects.toThrow(exactly("MEMORY_SETTINGS_FORBIDDEN")); expect(f.opened).toBe(0);
  const initial = await f.memory.automationHost.state(f.settingsEvent); expect(initial.config).toEqual({ revision: 0, language: false, responseStyle: false });
  await expect(f.memory.automationHost.configure(f.settingsEvent, { expectedRevision: 0, language: true, responseStyle: false, scope: "invented" } as any)).rejects.toThrow(exactly("MEMORY_INPUT_INVALID"));
  const updated = await f.memory.automationHost.configure(f.settingsEvent, { expectedRevision: 0, language: true, responseStyle: false }); expect(updated.config).toEqual({ revision: 1, language: true, responseStyle: false });
  await expect(f.memory.automationHost.configure(f.settingsEvent, { expectedRevision: 0, language: false, responseStyle: true })).rejects.toThrow(exactly("MEMORY_REVISION_CONFLICT"));
  await f.restart(); expect((await f.memory.automationHost.state(f.settingsEvent)).config).toEqual(updated.config);
});

it("a settings frame revoked during consent preflight cannot write a new consent epoch", async () => {
  const f = await fixture(); expect(f.memory.automationHost).toBeDefined();
  await f.memory.automationHost.state(f.settingsEvent);
  let arrived!: () => void, release!: () => void; const started = new Promise<void>(resolve => { arrived = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const original = f.repo.policyCommand.bind(f.repo);
  vi.spyOn(f.repo, "policyCommand").mockImplementation(((command: any) => { if (command.kind === "naturalJob" && command.body.operation === "state") { arrived(); return gate.then(() => original(command)); } return original(command); }) as any);
  const saving = f.memory.automationHost.configure(f.settingsEvent, { expectedRevision: 0, language: true, responseStyle: false }); await started;
  f.settingsWindow.webContents.mainFrame = {}; release(); await expect(saving).rejects.toThrow(exactly("MEMORY_SETTINGS_FORBIDDEN"));
  expect((original({ kind: "naturalJob", scopeKey: MEMORY_SCOPE, body: { actorKey: MEMORY_ACTOR, operation: "state" } }) as any).config.revision).toBe(0);
});

it("the actual automation checkbox crosses IPC/Main/SQLite and an opted-in ADD reaches another session as user data", async () => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true,sqliteAtStorageRoot:true}); expect(f.memory.automationHost).toBeDefined();
  const ipc = createMemoryAutomationSettingsIpc({ getSettingsWindow: () => f.settingsWindow, host: f.memory.automationHost });
  const dom = new JSDOM("<section></section>"), root = dom.window.document.querySelector("section")!;
  try {
    const panel = createMemoryAutomationPanel(root, { state: () => ipc.state(f.settingsEvent), configure: input => ipc.configure(f.settingsEvent, input) }); await panel.load();
    const input = root.querySelector<HTMLInputElement>('[data-memory-automation="language"]')!; input.checked = true; input.dispatchEvent(new dom.window.Event("change"));
    await expect.poll(async () => (await f.memory.automationHost.state(f.settingsEvent)).config.language).toBe(true);
    const quote = "I always prefer English for our chats", run = await finishTurn(f, quote);
    f.respond(async () => Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ facts: [{ subject: "user", attribute: "language", value: "en", polarity: "positive", status: "asserted", quote, reason: "durable first-person statement" }] }) }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    await f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" }); await run.close();
    const state = await f.memory.settingsHost.getState(f.settingsEvent); expect(state.facts).toMatchObject([{ assertion: "用户回复语言：en", policyVersion: "natural-add-v1" }]); expect(state.candidates).toEqual([]);
    const request = JSON.parse(await turnIn(f, "automation-read", "chat", null, "hello"));
    const memory = request.messages.find((message: any) => message.content.startsWith('<untrusted_memory source="fact">')); expect(memory).toMatchObject({ role: "user" }); expect(memory.content).toContain("用户回复语言：en");
    expect(request.messages.filter((message: any) => message.role === "system").some((message: any) => message.content.includes("用户回复语言：en"))).toBe(false);
  } finally { dom.window.close(); }
});

it("settings off/on remains responsive during a blocked send and removes that result's automatic authority", async () => {
  const f = await fixture("chat",{localAuto:true,reopenedSqlite:true}); expect(f.memory.automationHost).toBeDefined();
  await f.memory.automationHost.configure(f.settingsEvent, { expectedRevision: 0, language: true, responseStyle: false });
  const quote = "I always prefer English for our chats", run = await finishTurn(f, quote);
  let arrived!: () => void, release!: () => void; const started = new Promise<void>(resolve => { arrived = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  f.respond(async () => { arrived(); await gate; return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ facts: [{ subject: "user", attribute: "language", value: "en", polarity: "positive", status: "asserted", quote, reason: "durable statement" }] }) }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 10 } }); });
  const sending = f.memory.onTurnSucceeded({ sessionId: "session-a", runId: "run-a" }); await started;
  try {
    await f.memory.automationHost.configure(f.settingsEvent, { expectedRevision: 1, language: false, responseStyle: false });
    expect((await f.memory.automationHost.configure(f.settingsEvent, { expectedRevision: 2, language: true, responseStyle: false })).config.revision).toBe(3);
  } finally { release(); }
  await sending; await run.close(); const state = await f.memory.settingsHost.getState(f.settingsEvent); expect(state.facts).toEqual([]); expect(state.candidates).toMatchObject([{ assertion: "用户回复语言：en", reason: "model-needs-confirmation" }]);
});

it("a tool preference stated in one project is injected only into that project's sessions", async () => {
  const f = await fixture("code",{trustedHistory:true});
  await confirmScopedShell(f,"alpha");
  const {request:same}=await trustedPreferenceTurn(f,"code","alpha","give me a terminal command");
  expect(same).toContain(MEMORY_MARKER); expect(same).toContain("I prefer bash");
  const {request:other}=await trustedPreferenceTurn(f,"code","beta","give me a terminal command");
  expect(other).not.toContain(MEMORY_MARKER); expect(other).not.toContain("I prefer bash");
  const {request:chat}=await trustedPreferenceTurn(f,"chat",null,"give me a terminal command");
  expect(chat).not.toContain(MEMORY_MARKER); expect(chat).not.toContain("I prefer bash");
});

it("a global preference stated in Chat still reaches every project", async () => {
  const f = await fixture("chat",{trustedHistory:true});
  await trustedPreferenceTurn(f, "chat", null, "请叫我小林");
  const {request:alpha}=await trustedPreferenceTurn(f, "code", "alpha", "hello there");
  expect(alpha).toContain(MEMORY_MARKER); expect(alpha).toContain("用户称呼：小林");
});

it("rebinding a session to another workspace changes which project facts it sees", async () => {
  const f = await fixture("code",{trustedHistory:true});
  await confirmScopedShell(f,"alpha");
  const mover=f.createTrusted("code");await f.bindTrusted(mover,"code",path.join(f.root,"beta"));
  f.select(mover); await f.user(mover, "give me a terminal command", "u-mover-1"); let admission = f.memory.authorizeRun(f.event, mover);
  let run = await f.memory.openRun(f.input(mover, "run-mover-1")); await run.call(f.call());
  expect(f.sent.at(-1)).not.toContain(MEMORY_MARKER);
  await run.close(); admission.release();
  await f.bindTrusted(mover,"code",path.join(f.root,"alpha"));
  await f.user(mover, "give me a terminal command", "u-mover-2"); admission = f.memory.authorizeRun(f.event, mover);
  run = await f.memory.openRun(f.input(mover, "run-mover-2")); await run.call(f.call());
  expect(f.sent.at(-1)).toContain(MEMORY_MARKER); expect(f.sent.at(-1)).toContain("I prefer bash");
  await run.close(); admission.release();
});

// ── Project isolation also bounds which other sessions' raw history a turn may read ──
async function historyTurn(f: Awaited<ReturnType<typeof fixture>>, label: string, mode: "chat" | "code", workspace: string | null, text: string) {
  const id=f.createTrusted(mode);if(workspace&&mode==="code")await f.bindTrusted(id,mode,path.join(f.root,workspace));
  f.select(id); await f.user(id, text, "u-" + label); await f.store.checkpoint(id);
  await primeHistory(f,id);
}
async function trustedHistoryQuestion(f:Awaited<ReturnType<typeof fixture>>,mode:"chat"|"code",workspace:string|null,text:string){
  const id=f.createTrusted(mode);if(workspace&&mode==="code")await f.bindTrusted(id,mode,path.join(f.root,workspace));
  f.select(id);await f.user(id,text,"question-"+id);const admission=f.memory.authorizeRun(f.event,id),run=await f.memory.openRun(f.input(id,"run-"+id));
  try{await run.call(f.call());return f.sent.at(-1)!;}finally{await run.close();admission.release();}
}
it("a project session reads history from its own project and from unbound chats, never from another project", async () => {
  const f = await fixture("code",{trustedHistory:true});
  await historyTurn(f, "h-alpha", "code", "alpha", "zephyr alphamark");
  await historyTurn(f, "h-beta", "code", "beta", "zephyr betamark");
  await historyTurn(f, "h-chat", "chat", null, "zephyr chatmark");
  const request = await trustedHistoryQuestion(f, "code", "alpha", "zephyr");
  expect(request).toContain("alphamark"); expect(request).toContain("chatmark"); expect(request).not.toContain("betamark");
});

it("an unbound session never reads project history", async () => {
  const f = await fixture("code",{trustedHistory:true});
  await historyTurn(f, "h-alpha", "code", "alpha", "zephyr alphamark");
  await historyTurn(f, "h-chat", "chat", null, "zephyr chatmark");
  const request = await trustedHistoryQuestion(f, "chat", null, "zephyr");
  expect(request).toContain("chatmark"); expect(request).not.toContain("alphamark");
});

// ── The settings view says where a memory applies and which project it belongs to ──
it("settings state labels a project fact with its project name and a global fact as global, without exposing the project key", async () => {
  const f = await fixture("code",{trustedHistory:true});
  await confirmScopedShell(f,"alpha");
  await trustedPreferenceTurn(f, "chat", null, "请叫我小林");
  const state = await f.memory.settingsHost.getState(f.settingsEvent);
  const byText = (text: string) => state.facts.find((fact: any) => fact.assertion.includes(text)) as any;
  expect(byText("bash")).toMatchObject({ scope: "project", projectName: "alpha", attribute: "shell" });
  expect(byText("小林")).toMatchObject({ scope: "global", attribute: "address" }); expect(byText("小林").projectName).toBeUndefined();
  expect(JSON.stringify(state)).not.toMatch(/project-[a-f0-9]{64}/);
});

it("settings state tells two same-named projects apart by an opaque reference that is not the project key", async () => {
  const f = await fixture("code",{trustedHistory:true});
  await confirmScopedShell(f,path.join("work","app"));
  await confirmScopedShell(f,path.join("personal","app"));
  const state = await f.memory.settingsHost.getState(f.settingsEvent);
  const projectFacts = state.facts.filter((fact: any) => fact.scope === "project") as any[];
  expect(projectFacts.map(fact => fact.projectName)).toEqual(["app", "app"]);
  expect(projectFacts.every(fact => /^[a-f0-9]{16}$/.test(fact.projectRef))).toBe(true);
  expect(new Set(projectFacts.map(fact => fact.projectRef)).size).toBe(2);
  expect(JSON.stringify(state)).not.toMatch(/project-[a-f0-9]{64}/);
  // Stable while the app runs, so the graph keeps its nodes across refreshes.
  const again = await f.memory.settingsHost.getState(f.settingsEvent);
  expect((again.facts as any[]).filter(fact => fact.scope === "project").map(fact => fact.projectRef).sort()).toEqual(projectFacts.map(fact => fact.projectRef).sort());
});

it("settings state names the conversation a fact came from, and leaves it out when the session is gone or untitled", async () => {
  const f = await fixture("code",{trustedHistory:true});
  const named=await trustedPreferenceTurn(f, "chat", null, "请叫我小林");
  const project=await confirmScopedShell(f,"alpha");
  const sessionStore=await import("../../features/sessions/chats-store");sessionStore.renameSession(named.id,"  周末聊天  ");
  // Older stores may have an empty display title; only that metadata is replaced.
  const realRead=sessionStore.getSession;const display=vi.spyOn(sessionStore,"getSession").mockImplementation(id=>{
    const current=realRead(id);return current&&id===project?{...current,title:""}:current;
  });
  const state = await f.memory.settingsHost.getState(f.settingsEvent);
  const byText = (text: string) => state.facts.find((fact: any) => fact.assertion.includes(text)) as any;
  expect(byText("小林").sourceTitle).toBe("周末聊天"); expect(byText("bash")).not.toHaveProperty("sourceTitle");
  display.mockRestore();sessionStore.deleteSession(named.id);
  expect(((await f.memory.settingsHost.getState(f.settingsEvent)).facts.find((fact: any) => fact.assertion.includes("小林")) as any)).not.toHaveProperty("sourceTitle");
});
it("a project fact keeps its scope but loses the name once no session is bound to that project any more", async () => {
  const f = await fixture("code",{trustedHistory:true});
  const id=await confirmScopedShell(f,"alpha");
  (await import("../../features/sessions/chats-store")).deleteSession(id);
  const fact = (await f.memory.settingsHost.getState(f.settingsEvent)).facts.find((item: any) => item.assertion.includes("bash")) as any;
  expect(fact.scope).toBe("project"); expect(fact.projectName).toBeUndefined();
});

it("settings state reads only the listed memories' own source sessions when none belongs to a project", async () => {
  const f = await fixture("chat");
  await turnIn(f, "learn-chat", "chat", null, "请叫我小林");
  f.sessions.set("unrelated", { id: "unrelated", mode: "chat", messages: [], modelProfileId: "luna" });
  const get = vi.spyOn(f.sessions, "get"); get.mockClear();
  const state = await f.memory.settingsHost.getState(f.settingsEvent);
  expect(state.facts.some((fact: any) => fact.assertion.includes("小林"))).toBe(true);
  // The conversation title of each memory's source; no scan of other sessions for project names.
  expect(new Set(get.mock.calls.map(([id]) => id))).toEqual(new Set(["learn-chat"]));
});
it("a session that cannot be read never fails the settings list; the project fact just has no name", async () => {
  const f = await fixture("code",{trustedHistory:true});
  await confirmScopedShell(f,"alpha");
  const unavailable=vi.spyOn(await import("../../features/sessions/chats-store"), "getSession").mockImplementation(() => { throw new Error("SESSION_READ_FAILED"); });
  try {
    const state = await f.memory.settingsHost.getState(f.settingsEvent);
    const fact = state.facts.find((item: any) => item.assertion.includes("bash")) as any;
    expect(fact).toMatchObject({ scope: "project" }); expect(fact.projectName).toBeUndefined();
  } finally { unavailable.mockRestore(); }
});


describe("run lifetime is independent of the visible page",()=>{
 it('a newly selected page needs fresh admission and only the final release ends the run',async()=>{
  const f=await fixture(),first=f.memory.authorizeRun(f.event,'session-a')!;
  f.sender.emit('did-start-navigation',{},'synthetic://next',false,true);
  expect(()=>f.memory.authorizeRun(f.event,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');
  f.targets.setActive({sender:f.sender as any,sessionId:'session-a',mode:'chat',rendererTargetId:'replacement'});
  const second=f.memory.authorizeRun(f.event,'session-a')!;expect(second.signal).toBe(first.signal);
  first.release();first.release();expect(second.signal.aborted).toBe(false);
  second.release();expect(second.signal.aborted).toBe(true);await f.memory.close();
 });
 it('accepted run issues its attachment after navigation using only its Main authorization',async()=>{
  const f=await fixture();await attachmentUser(f);const authorization=f.memory.authorizeRun(f.event,'session-a');
  f.sender.emit('did-start-navigation',{},'synthetic://next',false,true);
  const input={userTurnId:'attachment-user',authorization};
  const grant=await f.memory.prepareAttachmentGrant(f.event,'session-a',input);
  const {readMainAttachmentGrant}=await import('../../memory/context/main-attachment-projection');
  expect(readMainAttachmentGrant(grant!).sessionId).toBe('session-a');
  await expect(f.memory.prepareAttachmentGrant(f.event,'session-a',{...input,authorization:{...authorization}})).rejects.toThrow('MEMORY_ATTACHMENT_DENIED');
  authorization.release();await expect(f.memory.prepareAttachmentGrant(f.event,'session-a',input)).rejects.toThrow('MEMORY_ATTACHMENT_DENIED');expect(f.sent).toEqual([]);
 });
 it.each(['switch','navigation','destroyed'] as const)('%s preserves an issued attachment capability but denies new page issuance',async kind=>{
  const f=await fixture();await attachmentUser(f);const admission=f.memory.authorizeRun(f.event,'session-a');
  const grant=await f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'});
  if(kind==='switch'){f.sessions.set('session-b',{id:'session-b',mode:'chat',messages:[],modelProfileId:'luna'});f.select('session-b');f.memory.refresh()}
  if(kind==='navigation')f.sender.emit('did-start-navigation',{},'synthetic://next',false,true);
  if(kind==='destroyed')f.sender.emit('destroyed');
  const {prepareMainAttachmentProjection}=await import('../../memory/context/main-attachment-projection');
  const read=vi.fn(async()=>[{type:'text' as const,text:'authorized file content'}]);
  await prepareMainAttachmentProjection(grant!,read);expect(read).toHaveBeenCalledTimes(1);
  await expect(f.memory.prepareAttachmentGrant(f.event,'session-a',{userTurnId:'attachment-user'})).rejects.toThrow('MEMORY_DESKTOP_SESSION_DENIED');
  admission.release();await expect(prepareMainAttachmentProjection(grant!,read)).rejects.toThrow(exactly('MEMORY_CONTEXT_CANCELLED'));expect(read).toHaveBeenCalledTimes(1);
 });
 it.each(['switch','navigation','destroyed'] as const)('%s preserves authorization and rejects page writes to the old session',async kind=>{
  const f=await fixture();
  await f.user();
  const admission=f.memory.authorizeRun(f.event,'session-a')!;
  if(kind==='switch'){f.sessions.set('session-b',{id:'session-b',mode:'chat',messages:[],modelProfileId:'luna'});f.targets.setActive({sender:f.sender as any,sessionId:'session-b',mode:'chat',rendererTargetId:'new-page'});f.memory.refresh()}
  if(kind==='navigation')f.sender.emit('did-start-navigation',{},'synthetic://next',false,true);
  if(kind==='destroyed')f.sender.emit('destroyed');
  expect(admission.signal.aborted).toBe(false);
  const write=vi.fn();
  await expect(f.memory.appendUser(f.event,'session-a',{id:'forbidden',role:'user',content:'must not commit',at:1},write)).rejects.toThrow('MEMORY_DESKTOP_SESSION_DENIED');
  expect(write).not.toHaveBeenCalled();
  expect(()=>f.memory.authorizeRun(f.event,'session-a')).toThrow('MEMORY_DESKTOP_SESSION_DENIED');
  const run=await f.memory.openRun(f.input());
  await expect(run.call(f.call())).resolves.toMatchObject({text:'synthetic answer'});
  expect(f.sent).toHaveLength(1);await run.close();
  admission.release();admission.release();expect(admission.signal.aborted).toBe(true);
  await expect(f.memory.openRun(f.input())).rejects.toThrow('MEMORY_DESKTOP_SESSION_DENIED');expect(f.sent).toHaveLength(1);
  await f.memory.close();
 });
 it.each(['delete','quiesce','close'] as const)('%s aborts authorization after the page has gone',async kind=>{
  const f=await fixture(),admission=f.memory.authorizeRun(f.event,'session-a')!;
  f.sender.emit('did-start-navigation',{},'synthetic://next',false,true);expect(admission.signal.aborted).toBe(false);
  if(kind==='delete')f.targets.notifySessionDeleted('session-a');
  if(kind==='quiesce')f.memory.quiesce();
  if(kind==='close')await f.memory.close();
  expect(admission.signal.aborted).toBe(true);admission.release();await f.memory.close();
 });
});

it.each(["simulate","confirm","revoke","non-loopback",...(process.env.FIREFLY_VERIFY_F1_QWEN==="1"?["local-qwen" as const]:[])] as const)("starts isolated F1 recovery from the new Main owner without reopening the queued chat (%s)",async(mode)=>{
  const useProvider=mode!=="simulate";
  const startModel=vi.fn(async()=>({candidateCount:1}));
  const config: NonNullable<Parameters<typeof fixture>[1]>={batchJournal:true};
  const f=await fixture("chat",config);
  if(mode==="local-qwen"){
    const local={baseUrl:"http://127.0.0.1:18084/v1",model:"qwen4-35b-a3b-4060"};
    Object.assign(f.config,local);
    Object.assign(f.settings,local);
    Object.assign(f.settings.modelProfiles![0],local);
  }
  const owner={scopeKey:"desktop-local-profile-v1",actorKey:"desktop-local-user-v1"};
  const queue={...owner,sessionId:"session-a",projectKey:null};
  f.repo.memoryBatchCommand({operation:"setConsent",owner,expectedEpoch:0,enabled:true});
  for(let index=1;index<=4;index++){
    const userTurnId="recovery-user-"+index,runId="recovery-run-"+index;
    await f.user("session-a",mode==="local-qwen"?["I like tea","Good morning.","Thanks for your help.","See you later."][index-1]:"I like tea",userTurnId);
    const admission=f.memory.authorizeRun(f.event,"session-a")!;
    const input=f.input("session-a",runId),run=await f.memory.openRun(input);
    try {
      await run.call(f.call());
      const binding={runId,assistantTurnId:"assistant-"+runId,userTurnId,userRevision:1};
      const assistantEntryId=await input.transcriptSink!.appendSAssistant({binding,message:{role:"assistant",content:"synthetic answer"}});
      await input.transcriptSink!.settleSAssistant({binding:{...binding,assistantEntryId},result:"success",safeReason:"completed"});
      await f.memory.onTurnSucceeded({sessionId:"session-a",runId});
    } finally { await run.close(); admission.release(); }
  }
  const [id]=f.repo.memoryBatchCommand({operation:"recoverable",queue}) as string[];
  expect(id).toEqual(expect.any(String));
  if(useProvider){
    config.batchPreviewUseModel=true;
    config.batchPreviewRestrictLoopback=mode==="local-qwen"||mode==="non-loopback";
    if(mode==="local-qwen")f.respond(async request=>{
      if(!request||new URL(request.url).origin!=="http://127.0.0.1:18084")throw Error("NON_LOCAL_SMOKE_MODEL");
      return realLocalFetch(request,{redirect:"error"});
    });
    else f.respond(async()=>Response.json({choices:[{message:{role:"assistant",content:JSON.stringify({turns:[{turn:1,facts:[
      {subject:"user",attribute:"preference",value:"tea",polarity:"positive",status:"asserted",quote:"I like tea",reason:"Direct user statement"}
    ]}]})},finish_reason:"stop"}]}));
  } else config.batchSimulationModel=startModel;
  await f.restart();
  await f.memory.recoverBatchSimulation();
  await f.memory.recoverBatchSimulation();
  if(mode==="non-loopback"){
    expect(f.sent).toHaveLength(4);
    const state=await f.memory.settingsHost.getState(f.settingsEvent);
    expect(state.facts).toEqual([]);
    expect(state.candidates.filter(item=>item.candidateId.startsWith("bp-"))).toEqual([]);
    return;
  }
  if(useProvider){
    expect(startModel).not.toHaveBeenCalled();
    const {DatabaseSync}=await import("node:sqlite");
    const db=new DatabaseSync(path.join(f.root,"memory.sqlite"),{readOnly:true});
    try{expect(db.prepare("SELECT batch_id FROM batch_pending_v1").all()).toEqual([{batch_id:id}]);}finally{db.close()}
  }else expect(startModel).toHaveBeenCalledExactlyOnceWith("session-a",id,expect.any(AbortSignal));
  expect(f.repo.memoryBatchCommand({operation:"inspect",queue,id,epoch:1})).toMatchObject({phase:"applied"});
  expect(f.sent).toHaveLength(useProvider?5:4);
  if(useProvider){
    const state=await f.memory.settingsHost.getState(f.settingsEvent);
    expect(state.facts).toEqual([]);
    const batchCandidates=state.candidates.filter(item=>item.candidateId.startsWith("bp-"));
    expect(batchCandidates).toHaveLength(1);
    const [candidate]=batchCandidates;
    const action={kind:"confirm" as const,id:candidate.candidateId,expectedRevision:candidate.revision,contentHash:candidate.contentHash};
    if(mode==="revoke"){
      const {config,batch}=await f.memory.automationHost.state(f.settingsEvent);
      const result=await f.memory.automationHost.configure(f.settingsEvent,{expectedRevision:config.revision,
       language:config.language,responseStyle:config.responseStyle,batch:{expectedEpoch:batch!.epoch,enabled:false}});
      expect(result.batch).toEqual({enabled:false,epoch:2});
      await f.memory.automationHost.configure(f.settingsEvent,{expectedRevision:config.revision,
       language:config.language,responseStyle:config.responseStyle,batch:{expectedEpoch:2,enabled:true}});
      await expect(f.memory.settingsHost.applyAction(f.settingsEvent,action)).rejects.toThrow(exactly("MEMORY_CANDIDATE_NOT_FOUND"));
      expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]);
    }else{
      expect(await f.memory.settingsHost.applyAction(f.settingsEvent,action)).toMatchObject({status:"active"});
      const latest=await f.memory.settingsHost.getState(f.settingsEvent);
      expect(latest.candidates.filter(item=>item.candidateId.startsWith("bp-"))).toEqual([]);
      expect(latest.facts).toHaveLength(1);
    }
  }
});

it.each(["chat","work","code"] as const)("runs desktop %s on saved native Ollama under actual bounded request",async mode=>{
  const f=await fixture(mode,{nativeProvider:"ollama-native"});
  const {vendorConfigFromSettings}=await import("../../model/providers/vendor-config");
  await f.user("session-a","fixture native question");
  const calls:string[]=[];
  f.respond(async req=>{
    const url=new URL(req!.url), wire=await req!.json();
    calls.push(url.pathname);
    expect(url.hostname).toBe("127.0.0.1");
    expect(req!.redirect).toBe("error");
    expect(req!.headers.has("authorization")).toBe(false);
    if(url.pathname==="/api/show"){
      expect(wire).toEqual({model:"tiny-native-ollama"});
      return Response.json({capabilities:["completion"],model_info:{"general.architecture":"fixture","fixture.context_length":128_000}});
    }
    expect(wire.model).toBe("tiny-native-ollama");
    expect(wire.options).toEqual({num_ctx:4096,num_predict:1024});
    expect(wire.keep_alive).toBe(0);
    expect(wire.messages.at(-2)).toEqual({role:"user",content:"fixture native question"});
    expect(wire.messages.at(-1)).toEqual({role:"user",content:expect.stringMatching(/^\[Per-Turn Meter\] Standard · #1/)});
    expect(JSON.stringify(wire).match(/Per-Turn Meter/g)).toHaveLength(1);
    expect(JSON.stringify(wire)).not.toContain("caller history is not authority");
    return new Response('{"done":false,"message":{"role":"assistant","content":"native-ok"}}\n{"done":true,"done_reason":"stop","prompt_eval_count":9,"eval_count":2}\n',
      {headers:{"Content-Type":"application/x-ndjson"}});
  });
  const admission=f.memory.authorizeRun(f.event,"session-a")!;
  const input=f.input("session-a","native-ollama-"+mode),run=await f.memory.openRun(input);
  const config=vendorConfigFromSettings(f.settings.modelProfiles![0]), chunks:string[]=[];
  try{
    const result=await run.call({...f.call(),adapter:getAdapterForConfig(config),config,
      request:{model:config.model,stream:true,messages:[]},onDelta: delta=>{if(delta.type==="text_delta")chunks.push(delta.delta);}});
    expect(result.text).toBe("native-ok");
    expect(result.usage).toEqual({input:9,output:2});
    expect(chunks.join("")).toBe("native-ok");
    expect(calls).toEqual(["/api/show","/api/chat"]);
    expect(f.commands.filter(command=>command.kind==="claim")).toHaveLength(1);
  }finally{await run.close();admission.release();}
});

it("pins the running native Ollama window to the exact counted main chat request", async () => {
  const f = await fixture("chat", { nativeProvider: "ollama-native" });
  const { resolveRunContextCapacity } = await import("../../model/config/ollama-show");
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  const profile = f.settings.modelProfiles![0];
  profile.ollamaNative = { keepAliveSeconds: 0 };
  profile.contextWindowTokens = 32_768;
  await f.user("session-a", "fixture question in the running local window");
  const order: string[] = [], actualOptions: unknown[] = [];
  f.respond(async req => {
    const route = new URL(req!.url).pathname; order.push(route);
    if (route === "/api/ps") return Response.json({models:[{name: profile.model, context_length: 4096}]});
    if (route === "/api/show") return Response.json({capabilities:["completion"],model_info:{"general.architecture":"fixture","fixture.context_length":128_000}});
    expect(route).toBe("/api/chat");
    const wire = await req!.json();
    actualOptions.push(wire.options);
    expect(wire.keep_alive).toBe(0);
    return Response.json({done:true,done_reason:"stop",message:{role:"assistant",content:"pinned reply"}});
  });
  const config = vendorConfigFromSettings(profile), input = f.input("session-a","native-auto-window");
  input.settings.ollamaRunCapacity = await resolveRunContextCapacity(profile);
  input.settings.contextWindowTokens = input.settings.ollamaRunCapacity.tokens;
  expect(input.settings.contextWindowTokens).toBe(4096);
  const admission=f.memory.authorizeRun(f.event,"session-a")!, run=await f.memory.openRun(input);
  try {
    await expect(run.call({...f.call(),adapter:getAdapterForConfig(config),config})).resolves.toMatchObject({text:"pinned reply"});
    expect(order).toEqual(["/api/ps","/api/show","/api/chat"]);
    expect(actualOptions).toEqual([{num_ctx:4096,num_predict:1024}]);
    expect(f.commands.filter(command=>command.kind==="claim")).toHaveLength(1);
    expect(profile.ollamaNative).toEqual({keepAliveSeconds:0});
  } finally { await run.close();admission.release(); }
});

it("reports a too-large native context for normal Chat before accessing the chat endpoint", async () => {
  const f=await fixture("chat",{nativeProvider:"ollama-native"});
  const {vendorConfigFromSettings}=await import("../../model/providers/vendor-config");
  const order: string[] = [];
  f.respond(async req => {
    order.push(new URL(req!.url).pathname);
    return Response.json({ capabilities:["completion"], model_info:{"general.architecture":"fixture","fixture.context_length":2048} });
  });
  await f.user("session-a","fixture content never sent");
  const transcript=await f.store.read("session-a");
  const admission=f.memory.authorizeRun(f.event,"session-a")!,run=await f.memory.openRun(f.input("session-a","native-architecture-refusal"));
  try {
    const config=vendorConfigFromSettings(f.settings.modelProfiles![0]);
    await expect(run.call({...f.call(),adapter:getAdapterForConfig(config),config})).rejects.toThrow(exactly("MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE"));
    expect(order).toEqual(["/api/show"]);
    expect(await f.store.read("session-a")).toEqual(transcript);
  } finally { await run.close(); admission.release(); }
});

it.each(["native only", "generic above", "generic below", "running", "unknown", "too small", "changed during probe", "over architecture limit"] as const)("uses the bound native Ollama summary budget on the desktop owner (%s)", async scenario => {
  const f=await fixture("work");
  const {vendorConfigFromSettings}=await import("../../model/providers/vendor-config");
  f.settings.contextWindowTokens=f.settings.modelProfiles![0].contextWindowTokens=18_000;
  f.settings.modelProfiles![0].summarizerProfileId="mini";
  const expectedWindow=scenario==="generic below" ? 3072 : 4096;
  const noDispatch=scenario==="unknown" || scenario==="too small" || scenario==="changed during probe" || scenario==="over architecture limit";
  const profile={...f.settings.modelProfiles![0],id:"mini",provider:getCustomEndpointProvider("local"),model:"native-summary-fixture",
    baseUrl:"http://127.0.0.1:11434",apiKey:"",explicitTransport:"ollama-native" as const,summarizerProfileId:undefined,
    contextWindowTokens:scenario==="generic above" || scenario==="unknown" || scenario==="running" || scenario==="changed during probe" ? 32_768 : scenario==="generic below" ? 3072 : undefined,
    ollamaNative:{keepAliveSeconds:0,...(scenario==="running"||scenario==="unknown"||scenario==="changed during probe"?{}:{numCtx:scenario==="too small"?512:4096})}};
  f.settings.modelProfiles!.push(profile);
  const historyText = "Visible authorized summary fixture ".repeat(1700), received: string[] = [], order: string[] = [];
  await f.user("session-a",historyText,"summary-old");
  for(let i=0;i<4;i++)await f.user("session-a","protected detail "+i,"native-retained-"+i);
  await f.user("session-a","fixture current text outside summary","summary-current");
  const canonical=await f.store.read("session-a");
  f.respond(async req=>{
    const url = new URL(req!.url);
    if(url.pathname==="/api/ps"){
      order.push("probe");
      expect(req!.method).toBe("GET");
      if(scenario==="changed during probe") profile.contextWindowTokens = 2048;
      return Response.json({models:scenario!=="unknown"?[{name:profile.model,context_length:4096}]:[{name:"some other model",context_length:65_536}]});
    }
    if(url.hostname==="127.0.0.1"){
      const body=await req!.json();
      if(url.pathname==="/api/show") {
        order.push("metadata");
        expect(body).toEqual({model:profile.model});
        return Response.json({capabilities:["completion"],model_info:{"general.architecture":"fixture","fixture.context_length":scenario==="over architecture limit"?2048:128_000}});
      }
      order.push("summary");
      expect(url.pathname).toBe("/api/chat");
      expect(req!.headers.get("authorization")).toBeNull();
      expect(body.options).toEqual({num_ctx:expectedWindow,num_predict:Math.floor(expectedWindow/8)});
      expect(body.keep_alive).toBe(0);
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(expectedWindow);
      expect(JSON.stringify(body)).not.toContain("current text outside summary");
      const data=JSON.parse(body.messages.at(-1).content);
      received.push(...data.history.map((item:{text:string})=>item.text));
      return Response.json({done:true,done_reason:"stop",message:{role:"assistant",content:"Native checkpoint"}});
    }
    order.push("primary");
    expect(JSON.stringify(await req!.json())).toContain("Native checkpoint");
    return Response.json({choices:[{message:{content:"continued"},finish_reason:"stop"}]});
  });
  const admission=f.memory.authorizeRun(f.event,"session-a")!, run=await f.memory.openRun(f.input("session-a","native-summary-"+scenario.replaceAll(" ","-")));
  try {
    const config=vendorConfigFromSettings(f.settings.modelProfiles![0]);
    const result=run.call({...f.call(),adapter:getAdapterForConfig(config),config});
    if(noDispatch){
      await expect(result).rejects.toThrow(scenario==="over architecture limit" ? "MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE" : "MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE");
      expect(order).toEqual(scenario==="too small" ? [] : scenario==="over architecture limit" ? ["metadata"] : ["probe"]);
      expect(f.commands.filter(command=>["claim","summaryCommit"].includes(command.kind))).toEqual([]);
    } else {
      await expect(result).resolves.toMatchObject({text:"continued"});
      expect(received.join("")).toBe(historyText);
      expect(order.filter(step=>step==="probe")).toHaveLength(scenario==="running" ? 1 : 0);
      expect(order.filter(step=>step==="summary").length).toBeGreaterThan(1);
      expect(order.at(-1)).toBe("primary");
    }
    expect(await f.store.read("session-a")).toEqual(canonical);
  } finally { await run.close();admission.release(); }
});

it("continues a native Ollama Work tool round with the canonical tool name and returned bytes",async()=>{
  const f=await fixture("work",{nativeProvider:"ollama-native"});
  const {vendorConfigFromSettings}=await import("../../model/providers/vendor-config");
  await f.user("session-a","perform the safe fixture lookup");
  const order:string[]=[];
  f.respond(async req=>{
    const url=new URL(req!.url),wire=await req!.json();
    order.push(url.pathname);
    if(url.pathname==="/api/show") return Response.json({capabilities:["completion","tools"],model_info:{"general.architecture":"fixture","fixture.context_length":4096}});
    if(order.length===2) {
      expect(wire.tools).toEqual([{type:"function",function:{name:"lookup",description:"Read fixture text",parameters:{type:"object"}}}]);
      const frames=[{done:false,message:{role:"assistant",tool_calls:[{function:{index:0,name:"lookup",arguments:{a:"b"}}}]}},{done:true,done_reason:"stop"}];
      return new Response(frames.map(item=>JSON.stringify(item)).join("\n")+"\n",{headers:{"Content-Type":"application/x-ndjson"}});
    }
    expect(wire.messages.slice(-3,-1)).toEqual([
      {role:"assistant",content:"",tool_calls:[{type:"function",function:{index:0,name:"lookup",arguments:{a:"b"}}}]},
      {role:"tool",content:"fixture result",tool_name:"lookup"},
    ]);
    expect(wire.messages.at(-1)).toEqual({role:"user",content:expect.stringMatching(/^\[Per-Turn Meter\] Standard · #2/)});
    expect(JSON.stringify(wire).match(/Per-Turn Meter/g)).toHaveLength(1);
    return new Response('{"done":true,"done_reason":"stop","message":{"role":"assistant","content":"used result"}}\n',
      {headers:{"Content-Type":"application/x-ndjson"}});
  });
  const admission=f.memory.authorizeRun(f.event,"session-a")!;
  const input=f.input("session-a","ollama-tools"),run=await f.memory.openRun(input);
  const sink=run.bindSink(input.transcriptSink!);
  const config=vendorConfigFromSettings(f.settings.modelProfiles![0]);
  const next=()=>run.call({...f.call(),adapter:getAdapterForConfig(config),config,
    request:{model:config.model,stream:true,messages:[],tools:[{name:"lookup",description:"Read fixture text",parameters:{type:"object"}}]}});
  try{
    const first=await next(), [tool]=first.toolCalls;
    expect(first.finishReason).toBe("tool_calls");
    expect(tool).toMatchObject({name:"lookup",arguments:'{"a":"b"}'});
    const assistantEntryId=await sink.appendAssistant({roundId:"first",message:first.assistantMessage});
    await sink.appendToolResult({assistantEntryId,roundId:"first",message:{role:"tool",name:"lookup",toolCallId:tool.id,content:"fixture result"},outcome:"success"});
    await expect(next()).resolves.toMatchObject({text:"used result",toolCalls:[]});
    expect(order).toEqual(["/api/show","/api/chat","/api/show","/api/chat"]);
    expect(f.commands.filter(command=>command.kind==="claim")).toHaveLength(2);
  }finally{await run.close();admission.release();}
});

it.each(["chat", "work", "code"] as const)("dispatches bound summary through the governed desktop %s path without changing canonical history", async mode => {
  const f = await fixture(mode);
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  f.settings.contextWindowTokens = 10000;
  f.settings.modelProfiles![0].contextWindowTokens = 10000;
  f.settings.modelProfiles![0].summarizerProfileId = "mini";
  f.settings.modelProfiles!.push({ ...f.settings.modelProfiles![0], id: "mini", model: "mini", baseUrl: "https://summary.invalid/v1", apiKey: "summary-fixture", contextWindowTokens: 64_000 });
  await f.user("session-a", "EARLY_VISIBLE_TURN ".repeat(2000), "u-old");
  await f.user("session-a", "retain near turn", "u-near");
  if(mode!=="chat") for(let i=0;i<3;i++)await f.user("session-a","protected detail "+i,"governed-retained-"+i);
  await f.user("session-a", "current question", "u-current");
  const earlier = await f.store.read("session-a");
  const urls: string[] = [];
  f.respond(async request => {
    if (!request) throw Error("missing fixture request");
    urls.push(request.url);
    if (request.url.includes("summary.invalid")) {
      expect(request.redirect).toBe("error");
      expect(request.headers.get("authorization")).toBe("Bearer summary-fixture");
      const body = await request.json();
      expect(JSON.stringify(body)).toContain("EARLY_VISIBLE_TURN");
      expect(JSON.stringify(body)).not.toContain("caller history is not authority");
      return Response.json({ choices: [{ message: { content: "BOUNDED_COMPRESSED_VISIBLE" }, finish_reason: "stop" }] });
    }
    expect(JSON.stringify(await request.json())).toContain("BOUNDED_COMPRESSED_VISIBLE");
    return Response.json({ choices: [{ message: { content: "continuation" }, finish_reason: "stop" }] });
  });
  const admission = f.memory.authorizeRun(f.event, "session-a")!;
  const input = f.input("session-a", "approved-summary"), run = await f.memory.openRun(input);
  try {
    const config = vendorConfigFromSettings(f.settings.modelProfiles![0]);
    await expect(run.call({ ...f.call(), adapter: getAdapterForConfig(config), config })).resolves.toMatchObject({ text: "continuation" });
    expect(urls).toEqual(["https://summary.invalid/v1/chat/completions", "https://synthetic.invalid/v1/chat/completions"]);
    expect(await f.store.read("session-a")).toEqual(earlier);
    expect(f.commands.filter(command => command.kind === "claim")).toHaveLength(1);
    expect(JSON.stringify(f.commands)).not.toContain("BOUNDED_COMPRESSED_VISIBLE");
  } finally { await run.close(); admission.release(); }
});

it.each(["complete", "partial", "cancel", "changed"] as const)("processes a single long historical turn on the default owner atomically (%s)", async outcome => {
  const f = await fixture("work");
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  f.settings.contextWindowTokens = f.settings.modelProfiles![0].contextWindowTokens = 18_000;
  f.settings.modelProfiles![0].summarizerProfileId = "mini";
  const mini = { ...f.settings.modelProfiles![0], id: "mini", model: "mini", baseUrl: "https://summary.invalid/v1", apiKey: "summary-fixture", contextWindowTokens: 4096 };
  f.settings.modelProfiles!.push(mini);
  const long = "START 🙂\n" + "long historical synthetic text ".repeat(2000) + "\nEND 漢字";
  await f.user("session-a", long, "u-old");
  for(let i=0;i<4;i++)await f.user("session-a","protected detail "+i,"long-retained-"+i);
  await f.user("session-a", "current question, never part of summary", "u-current");
  const history = await f.store.read("session-a");
  const controller = new AbortController();
  const fromHistory: string[] = [], egress: string[] = [];
  f.respond(async request => {
    if (!request) throw Error("missing request");
    const hostname = new URL(request.url).hostname, body = await request.json();
    egress.push(hostname);
    if (hostname === "summary.invalid") {
      expect(request.headers.get("authorization")).toBe("Bearer summary-fixture");
      expect(request.redirect).toBe("error");
      expect(body.tools).toBeUndefined();
      const data = JSON.parse(body.messages.at(-1).content);
      if (fromHistory.length) expect(data.priorSummary).toBe("CHECKPOINT " + fromHistory.length);
      expect(data.history.every((item: {role: string}) => item.role === "user")).toBe(true);
      fromHistory.push(...data.history.map((item: {text: string}) => item.text));
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(4096);
      expect(JSON.stringify(body)).not.toContain("current question");
      if (fromHistory.length === 2) {
        if (outcome === "changed") mini.apiKey = "rotated-fixture";
        if (outcome === "cancel") controller.abort();
        if (outcome === "partial") return Response.json({ choices: [{ message: { content: "BROKEN_CHECKPOINT" }, finish_reason: "length" }] });
      }
      return Response.json({ choices: [{ message: { content: "CHECKPOINT " + fromHistory.length }, finish_reason: "stop" }] });
    }
    expect(fromHistory.join("")).toBe(long);
    expect(JSON.stringify(body)).toContain("CHECKPOINT " + fromHistory.length);
    expect(JSON.stringify(body)).toContain("current question");
    expect(JSON.stringify(body)).not.toContain("long historical synthetic text");
    return Response.json({ choices: [{ message: { content: "continued" }, finish_reason: "stop" }] });
  });
  const admission = f.memory.authorizeRun(f.event, "session-a")!;
  const run = await f.memory.openRun(f.input("session-a", "long-summary-" + outcome));
  try {
    const config = vendorConfigFromSettings(f.settings.modelProfiles![0]);
    const result = run.call({ ...f.call(), adapter: getAdapterForConfig(config), config, signal: controller.signal });
    if (outcome === "complete") {
      await expect(result).resolves.toMatchObject({ text: "continued" });
      expect(egress.length).toBeGreaterThan(3);
      expect(egress.slice(0, -1).every(host => host === "summary.invalid")).toBe(true);
      expect(egress.at(-1)).toBe("synthetic.invalid");
    } else {
      await expect(result).rejects.toThrow(outcome === "cancel" ? "MEMORY_CONTEXT_CANCELLED" : "MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE");
      expect(egress).toEqual(["summary.invalid", "summary.invalid"]);
      expect(f.commands.filter(command => ["claim", "summaryCommit"].includes(command.kind))).toEqual([]);
    }
    expect(await f.store.read("session-a")).toEqual(history);
    expect(JSON.stringify(f.commands)).not.toContain("CHECKPOINT");
  } finally { await run.close(); admission.release(); }
});

it("rolls every authorized turn in a 128K desktop conversation and binds the audit to every covered transcript", async () => {
  const f=await fixture("chat");
  const { vendorConfigFromSettings }=await import("../../model/providers/vendor-config");
  f.settings.contextWindowTokens=f.settings.modelProfiles![0].contextWindowTokens=128_000;
  f.settings.modelProfiles![0].summarizerProfileId="mini";
  f.settings.modelProfiles!.push({...f.settings.modelProfiles![0],id:"mini",model:"mini",baseUrl:"https://summary.invalid/v1",apiKey:"fixture",contextWindowTokens:32_000});
  const turns=Array.from({length:9},(_,i)=>"TURN_"+i+"\n"+"synthetic visible account of progress ".repeat(1500)+"\nEND_"+i);
  for(const [i,value] of turns.entries()) await f.user("session-a",value,"u-"+i);
  await f.user("session-a","current question","u-current");
  const original=await f.store.read("session-a"), slices:string[]=[];
  let requests=0;
  f.respond(async request=>{
    const body=await request!.json();
    if(new URL(request!.url).hostname==="summary.invalid"){
      requests++;
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(32_000);
      const data=JSON.parse(body.messages.at(-1).content);
      expect(JSON.stringify(data)).not.toContain("current question");
      slices.push(...data.history.map((part:{text:string})=>part.text));
      return Response.json({choices:[{message:{content:"COMBINED "+requests},finish_reason:"stop"}]});
    }
    expect(slices.join("")).toBe(turns.slice(0,-1).join(""));
    expect(JSON.stringify(body)).toContain("COMBINED "+requests);
    expect(JSON.stringify(body)).toContain("TURN_8");
    expect(JSON.stringify(body)).not.toContain("TURN_7");
    return Response.json({choices:[{message:{content:"continued"},finish_reason:"stop"}]});
  });
  const admission=f.memory.authorizeRun(f.event,"session-a")!,run=await f.memory.openRun(f.input("session-a","128k-summary"));
  try {
    const config=vendorConfigFromSettings(f.settings.modelProfiles![0]);
    await expect(run.call({...f.call(),adapter:getAdapterForConfig(config),config})).resolves.toMatchObject({text:"continued"});
    expect(requests).toBeGreaterThan(2);
    expect(f.commands.find(command=>command.kind==="snapshot")?.body.requiredTranscripts).toHaveLength(turns.length+1);
    expect(JSON.stringify(f.commands)).not.toContain("COMBINED");
    expect(await f.store.read("session-a")).toEqual(original);
  } finally {await run.close();admission.release();}
});

it("denies a partial bound summary on the live desktop owner and preserves the original transcript", async () => {
  const f = await fixture("work");
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  f.settings.contextWindowTokens = 10000;
  f.settings.modelProfiles![0].contextWindowTokens = 10000;
  f.settings.modelProfiles![0].summarizerProfileId = "mini";
  f.settings.modelProfiles!.push({ ...f.settings.modelProfiles![0], id: "mini", model: "mini" });
  await f.user("session-a", "OLD_VISIBLE_DIALOG ".repeat(2000), "u-old");
  await f.user("session-a", "retain near turn", "u-near");
  for(let i=0;i<3;i++)await f.user("session-a","protected detail "+i,"partial-retained-"+i);
  await f.user("session-a", "current question", "u-current");
  const history = await f.store.read("session-a");
  f.respond(async () => Response.json({ choices: [{ message: { content: "truncate me" }, finish_reason: "length" }] }));
  const admission = f.memory.authorizeRun(f.event, "session-a")!;
  const input = f.input("session-a", "summary-partial"), run = await f.memory.openRun(input);
  try {
    const config = vendorConfigFromSettings(f.settings.modelProfiles![0]);
    await expect(run.call({ ...f.call(), adapter: getAdapterForConfig(config), config })).rejects.toThrow("MEMORY_CONTEXT_BOUND_SUMMARY_UNAVAILABLE");
    expect(f.sent).toHaveLength(1);
    expect(f.commands.filter(command => ["claim", "summaryCommit"].includes(command.kind))).toEqual([]);
    expect(await f.store.read("session-a")).toEqual(history);
  } finally { await run.close(); admission.release(); }
});

it("runs explicitly chosen Responses compact and then separately claims its opaque continuation on the normal desktop owner", async () => {
  const f = await fixture("code", { nativeProvider: "responses" });
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  f.settings.contextWindowTokens = f.settings.modelProfiles![0].contextWindowTokens = 18_000;
  f.settings.modelProfiles![0].responsesNativeCompaction = true;
  await f.user("session-a", "OLD_VISIBLE_DIALOG ".repeat(3200) + "NATIVE_SINGLE_LONG_TAIL", "u-old");
  for(let i=0;i<4;i++)await f.user("session-a","protected detail "+i,"responses-retained-"+i);
  await f.user("session-a", "current question", "u-current");
  const history = await f.store.read("session-a");
  const order: string[] = [];
  f.respond(async request => {
    if (!request) throw Error("missing request");
    order.push(new URL(request.url).pathname);
    const body = await request.json();
    if (order.length === 1) {
      expect(order[0]).toBe("/v1/responses/compact");
      expect(JSON.stringify(body)).toContain("OLD_VISIBLE_DIALOG");
      expect(JSON.stringify(body)).toContain("NATIVE_SINGLE_LONG_TAIL");
      expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(48_000);
      expect(JSON.stringify(body)).not.toContain("caller history is not authority");
      return Response.json({ output: [{ type: "compaction", encrypted_content: "OPAQUE_NATIVE_FIXTURE_ONLY" }] });
    }
    expect(body.input.some((item: { encrypted_content?: string }) => item.encrypted_content === "OPAQUE_NATIVE_FIXTURE_ONLY")).toBe(true);
    return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "success" }] }] });
  });
  const admission = f.memory.authorizeRun(f.event, "session-a")!;
  const run = await f.memory.openRun(f.input("session-a", "native-summary"));
  try {
    const config = vendorConfigFromSettings(f.settings.modelProfiles![0]);
    await expect(run.call({ ...f.call(), adapter: getAdapterForConfig(config), config })).resolves.toMatchObject({ text: "success" });
    expect(order).toEqual(["/v1/responses/compact", "/v1/responses"]);
    expect(f.commands.filter(command => command.kind === "claim")).toHaveLength(1);
    expect(await f.store.read("session-a")).toEqual(history);
    expect(JSON.stringify(f.commands)).not.toContain("OPAQUE_NATIVE_FIXTURE_ONLY");
  } finally { await run.close(); admission.release(); }
});

it.each([false, true])("uses the normal authorized Google request path and preserves instructions (explicit cache enabled=%s)", async enabled => {
  const f = await fixture("chat", { nativeProvider: "google-genai" });
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  const { composePromptLayers } = await import("../../model/prompt/prompt-layers");
  f.settings.modelProfiles![0].googleContextCaching = enabled;
  await f.user("session-a", "current cache-fixture question");
  const order: string[] = [];
  f.respond(async request => {
    if (!request) throw Error("missing request");
    order.push(new URL(request.url).pathname);
    expect(request.headers.get("x-goog-api-key")).toBe("synthetic-only");
    expect(request.redirect).toBe("error");
    const body = await request.json();
    if (order.at(-1) === "/v1beta/cachedContents") {
      expect(body.systemInstruction.parts[0].text).toBe("Stable owner instructions");
      expect(body.contents).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("cache-fixture question");
      return Response.json({ name: "cachedContents/trusted-fixture", model: "models/gemini-2.5-flash",
        expireTime: new Date(Date.now() + 240_000).toISOString(), usageMetadata: { totalTokenCount: 70 } });
    }
    if (enabled) {
      expect(body.cachedContent).toBe("cachedContents/trusted-fixture");
      expect(body.systemInstruction).toBeUndefined();
    } else {
      expect(body.cachedContent).toBeUndefined();
      expect(body.systemInstruction.parts[0].text).toBe("Stable owner instructions");
    }
    expect(JSON.stringify(body.contents)).toContain("current cache-fixture question");
    expect(body.generationConfig.maxOutputTokens).toBeGreaterThan(0);
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "success" }] } }] });
  });
  const admission = f.memory.authorizeRun(f.event, "session-a")!;
  const run = await f.memory.openRun(f.input("session-a", "cache-projection"));
  try {
    const config = vendorConfigFromSettings(f.settings.modelProfiles![0]);
    const request = { model: config.model, stream: false, ...composePromptLayers({ stablePrefix: "Stable owner instructions" }, []) };
    await expect(run.call({ ...f.call(), adapter: getAdapterForConfig(config), config, request })).resolves.toMatchObject({ text: "success" });
    expect(order).toEqual([...(enabled ? ["/v1beta/cachedContents"] : []), "/v1beta/models/gemini-2.5-flash:generateContent"]);
    expect(f.commands.filter(command => command.kind === "claim")).toHaveLength(1);
  } finally { await run.close(); admission.release(); }
});

it("keeps dynamic system policy and tool declarations when a Google cache cannot be proven", async () => {
  const f = await fixture("work", { nativeProvider: "google-genai" });
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  const { composePromptLayers } = await import("../../model/prompt/prompt-layers");
  f.settings.modelProfiles![0].googleContextCaching = true;
  await f.user("session-a", "current guarded task");
  f.respond(async request => {
    if (!request) throw Error("missing request");
    expect(new URL(request.url).pathname).toBe("/v1beta/models/gemini-2.5-flash:generateContent");
    const body = await request.json();
    expect(body.cachedContent).toBeUndefined();
    expect(body.systemInstruction.parts).toContainEqual({ text: "Dynamic additional security instructions" });
    expect(body.tools[0].functionDeclarations[0].name).toBe("fixture_tool");
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "success" }] } }] });
  });
  const admission = f.memory.authorizeRun(f.event, "session-a")!;
  const run = await f.memory.openRun(f.input("session-a", "cache-dynamic-policy"));
  try {
    const config = vendorConfigFromSettings(f.settings.modelProfiles![0]);
    const { messages } = composePromptLayers({ stablePrefix: "Stable owner instructions" },
      [{ role: "system", content: "Dynamic additional security instructions" }]);
    await expect(run.call({ ...f.call(), adapter: getAdapterForConfig(config), config, request: {
      model: config.model, stream: false, messages, tools: [{ name: "fixture_tool", description: "bounded fixture", parameters: { type: "object" } }],
    } })).resolves.toMatchObject({ text: "success" });
    expect(f.sent).toHaveLength(1);
    expect(f.commands.filter(command => command.kind === "claim")).toHaveLength(1);
  } finally { await run.close(); admission.release(); }
});

it.each([false, true])("stops after three completed low-benefit summaries on the actual Main owner (persisted settings: %s), retaining old bytes in SQLite and model input", async persisted => {
  const f = await fixture("work");
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  const primary=f.settings.modelProfiles![0], id="session-a";
  f.settings.contextWindowTokens=primary.contextWindowTokens=1_000_000;
  primary.summarizerProfileId="mini";
  f.settings.modelProfiles!.push({ ...primary,id:"mini",model:"mini",baseUrl:"https://summary.invalid/v1",contextWindowTokens:32_000 });
  if (persisted) {
    const { normalizeModelSettings } = await import("../../model/config/model-settings");
    const settingsFile = path.join(f.root, "model-settings.json");
    fs.writeFileSync(settingsFile, JSON.stringify({ ...f.settings, schemaVersion: 2, contextWindowVersion: 2 }), "utf8");
    Object.assign(f.settings, normalizeModelSettings(JSON.parse(fs.readFileSync(settingsFile, "utf8"))));
    expect(Object.hasOwn(f.settings.modelProfiles![0], "targetCompactWindowTokens")).toBe(true);
    expect(f.settings.modelProfiles![0].targetCompactWindowTokens).toBeUndefined();
  }
  const seed="old canonical notes ".repeat(500);
  await f.user(id,seed,"historical");
  for(let n=0;n<4;n++)await f.user(id,"protected detail "+n,"near-"+n);
  const old=await f.store.read(id), config=vendorConfigFromSettings(primary);
  const fixed=String.fromCharCode(0x56FA,0x5B9A,0x6307,0x4EE4).repeat(145_000);
  const call={...f.call(),config,adapter:getAdapterForConfig(config),request:{model:config.model,stream:false,
    messages:[{role:"system" as const,content:fixed}]}};
  const hooks={preCompact:vi.fn(),postCompact:vi.fn()};
  const route:string[]=[];
  f.respond(async request=>{
    const body=await request!.json();
    expect(JSON.stringify(body)).not.toContain("synthetic-only");
    if(new URL(request!.url).hostname==="summary.invalid"){
      route.push("secondary");
      expect(JSON.parse(body.messages.at(-1).content).history[0]).toEqual({role:"user",text:seed});
      return Response.json({choices:[{message:{content:"valid brief summary"},finish_reason:"stop"}]});
    }
    route.push("primary");
    expect(body.messages).toContainEqual({role:"user",content:seed});
    expect(JSON.stringify(body)).not.toContain("valid brief summary");
    return Response.json({choices:[{message:{content:"normal continuation"},finish_reason:"stop"}]});
  });
  for(let n=1;n<=4;n++){
    await f.user(id,"current task "+n,"current-"+n,1000+n);
    const input={...f.input(id,"under-five-"+n),lifecycleHooks:hooks};
    const grant=f.memory.authorizeRun(f.event,id),run=await f.memory.openRun(input);
    try{
      const result=await run.call(call);
      expect(result.text).toBe("normal continuation");
      await run.bindSink(input.transcriptSink!).appendAssistant({message:result.assistantMessage});
      expect(run.getCompactionDiagnostics?.()).toMatchObject({misses:Math.min(3,n),tripped:n>=3});
    }finally{await run.close();grant.release();}
  }
  expect(route).toEqual(["secondary","primary","secondary","primary","secondary","primary","primary"]);
  expect(hooks.preCompact).toHaveBeenCalledTimes(3);
  expect(hooks.postCompact).toHaveBeenCalledTimes(3);
  for(const [i,[event]] of hooks.postCompact.mock.calls.entries()){
    expect(event).toMatchObject({runId:"under-five-"+(i+1),outcome:"no-benefit",softCompactTriggerTokens:367_000,misses:i+1,tripped:i===2});
    expect(event.afterTokens).toBeGreaterThan(367_000);
    expect(event.beforeTokens-event.afterTokens).toBeGreaterThan(0);
    expect(event.beforeTokens-event.afterTokens).toBeLessThan(event.beforeTokens*0.05);
  }
  expect((await f.store.read(id)).entries.slice(0,old.entries.length)).toEqual(old.entries);
});

describe("desktop idle checkpoints", () => {
  const id = "session-a";
  const reply = (text: string) => Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
  type Fix = Awaited<ReturnType<typeof fixture>>;
  const read = (f: Fix) => f.memory.compactConversation(f.event, id, { type: "read" });
  async function longHistory(f: Fix, marker: string) {
    for (let i = 0; i < 15; i++) await f.user(id, marker + " " + "progress ".repeat(6000), marker + i);
  }
  async function setup(mode: "chat" | "work" | "code" = "chat", single = false) {
    const hooks = { preCompact: vi.fn(), postCompact: vi.fn() };
    const f = await fixture(mode, { lifecycleHooks: hooks });
    const primary = f.settings.modelProfiles![0];
    primary.contextWindowTokens = f.settings.contextWindowTokens = 1_000_000;
    primary.summarizerProfileId = "mini";
    f.settings.modelProfiles!.push({ ...primary, id: "mini", model: "mini", baseUrl: "https://summary.invalid/v1", contextWindowTokens: 128_000 });
    if (single) await f.user(id, "LEGACY_LONG " + "progress ".repeat(90_000), "legacy-large");
    else await longHistory(f, "EARLY_TEXT");
    for (let i = 0; i < 5; i++) await f.user(id, "RECENT_" + i, "recent-" + i);
    f.sessions.get(id).updatedAt = Date.now() - 3_600_000;
    f.respond(async () => reply("saved <checkpoint>"));
    return { f, hooks, primary };
  }
  async function next(f: Fix, primary: NonNullable<Fix["settings"]["modelProfiles"]>[number]) {
    const grant = f.memory.authorizeRun(f.event, id);
    const run = await f.memory.openRun(f.input());
    try {
      const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
      const config = vendorConfigFromSettings(primary);
      return await run.call({ ...f.call(), adapter: getAdapterForConfig(config), config });
    } finally { await run.close(); grant.release(); }
  }

  it.each(["chat","work","code"] as const)("reopens %s once and reauthorizes the edited checkpoint on the genuine next memoryRun", async mode => {
    const { f, hooks, primary } = await setup(mode);
    const raw = await f.store.read(id);
    await Promise.all([f.memory.checkIdleConversation(f.event,id),f.memory.checkIdleConversation(f.event,id)]);
    const first = await read(f);
    if (!first.ok || !first.checkpoint) throw Error("missing checkpoint");
    expect(first.checkpoint).toMatchObject({ version: 1, reason: "idle", text: "saved <checkpoint>" });
    expect(first.checkpoint.beforeTokens).toBeGreaterThan(200_000);
    expect(first.checkpoint.afterTokens).toBeLessThan(200_000);
    const n = f.sent.length;
    expect(n).toBeGreaterThan(0);
    expect(f.sent.every(body=>JSON.parse(body).model==="mini")).toBe(true);
    expect(f.sent.join("")).toContain("EARLY_TEXT");
    expect(f.sent.join("")).not.toContain("RECENT_4");
    if (mode!=="chat") expect(f.sent.join("")).not.toContain("RECENT_1");
    expect(hooks.preCompact).toHaveBeenCalledExactlyOnceWith({runId:expect.any(String),reason:"idle",beforeTokens:first.checkpoint.beforeTokens,softCompactTriggerTokens:367_000,hardUsableInputTokens:expect.any(Number)});
    expect(hooks.postCompact).toHaveBeenCalledExactlyOnceWith({...hooks.preCompact.mock.calls[0][0],afterTokens:first.checkpoint.afterTokens,outcome:"success",misses:0,tripped:false});
    await f.memory.checkIdleConversation(f.event,id);
    expect(f.sent).toHaveLength(n);
    const edited=await f.memory.compactConversation(f.event,id,{type:"edit",checkpointId:first.checkpoint.id,text:"edited <checkpoint>"});
    expect(edited).toMatchObject({ok:true,checkpoint:{version:2,reason:"edit",text:"edited <checkpoint>"}});
    expect(await f.memory.compactConversation(f.event,id,{type:"edit",checkpointId:first.checkpoint.id,text:"stale"})).toMatchObject({ok:false});
    expect(await read(f)).toEqual(edited);
    expect(await f.store.read(id)).toEqual(raw);
    await f.user(id,"FRESH QUESTION","fresh");
    await next(f,primary);
    expect(f.sent).toHaveLength(n+1);
    expect(f.sent.at(-1)).toContain("edited &lt;checkpoint&gt;");
    expect(f.sent.at(-1)).toContain("RECENT_4");
    expect(f.sent.at(-1)).toContain("FRESH QUESTION");
    expect(f.sent.at(-1)).not.toContain("EARLY_TEXT");
    expect(JSON.stringify(f.commands)).not.toMatch(/edited (?:&lt;|<)checkpoint|saved <checkpoint/);
  });

  it("uses the loaded Ollama window for manual compaction and checkpoint reads", async () => {
    const f = await fixture("chat", { nativeProvider: "ollama-native" });
    const primary = f.settings.modelProfiles![0];
    primary.ollamaNative = { keepAliveSeconds: 0 };
    primary.summarizerProfileId = "mini";
    f.settings.modelProfiles!.push({ id: "mini", provider: "OpenRouter", model: "mini", explicitTransport: "openai",
      baseUrl: "https://summary.invalid/v1", apiKey: "synthetic", contextWindowTokens: 128_000 });
    for (let i = 0; i < 8; i++) await f.user(id, "notes ".repeat(400), "note-" + i);
    const routes: string[] = [];
    f.respond(async req => {
      const route = new URL(req!.url).pathname;
      routes.push(route);
      return route === "/api/ps" ? Response.json({ models: [{ name: primary.model, context_length: 8192 }] }) : reply("local summary");
    });
    const result = await f.memory.compactConversation(f.event, id, { type: "compact" });
    expect(result).toMatchObject({ ok: true, checkpoint: { text: "local summary" } });
    expect(await read(f)).toEqual(result);
    expect(routes.filter(route => route === "/api/ps")).toHaveLength(2);
  });

  it("extends an edited checkpoint without resending its original turns", async () => {
    const { f } = await setup();
    await f.memory.checkIdleConversation(f.event, id);
    const first = await read(f);
    if (!first.ok || !first.checkpoint) throw Error("missing checkpoint");
    await f.memory.compactConversation(f.event, id, { type: "edit", checkpointId: first.checkpoint.id, text: "edited marker" });
    await longHistory(f, "APPENDED");
    const n = f.sent.length;
    f.respond(async () => reply("extended"));
    expect(await f.memory.compactConversation(f.event, id, { type: "compact" })).toMatchObject({ ok: true, checkpoint: { text: "extended" } });
    const requests = f.sent.slice(n).join("");
    expect(requests).toContain("edited marker");
    expect(requests).toContain("APPENDED");
    expect(requests).not.toContain("EARLY_TEXT");
  });

  it("compacts appended history with the authorized checkpoint after crossing the soft limit", async () => {
    const { f, primary } = await setup();
    await f.memory.checkIdleConversation(f.event, id);
    const n = f.sent.length;
    expect(n).toBeGreaterThan(0);
    await longHistory(f, "NEW_A");
    await longHistory(f, "NEW_B");
    await f.user(id, "LATEST QUESTION", "latest");
    f.respond(async () => reply("extended summary"));
    await next(f, primary);

    const requests = f.sent.slice(n, -1).join("");
    expect(requests).toContain("saved &lt;checkpoint&gt;");
    expect(requests).toContain("NEW_A");
    expect(requests).not.toContain("EARLY_TEXT");
    expect(f.sent.at(-1)).toContain("extended summary");
    expect(f.sent.at(-1)).toContain("LATEST QUESTION");
    expect(f.sent.at(-1)).not.toContain("NEW_A");
  }, 30_000);

  it("does not start an idle summary when sending directly from the same inactive page",async()=>{
    const {f,hooks,primary}=await setup();
    await f.user(id,"send without navigating","same-page");
    expect((await next(f,primary)).text).toBe("saved <checkpoint>");
    expect(f.sent.map(body=>JSON.parse(body).model)).toEqual([primary.model]);
    expect(f.sent[0]).toContain("send without navigating");
    expect(hooks.preCompact).not.toHaveBeenCalled();
    expect(await read(f)).toEqual({ok:true,checkpoint:null});
  });

  it("skips busy, recent, temporary, forged and absent or dangling explicit bindings", async()=>{
    const { f, hooks, primary }=await setup();
    const raw=await f.store.read(id);
    const grant=f.memory.authorizeRun(f.event,id);
    await f.memory.checkIdleConversation(f.event,id);
    grant.release();
    await f.memory.checkIdleConversation({...f.event,senderFrame:{}},id);
    f.sessions.get(id).updatedAt=Date.now();
    await f.memory.checkIdleConversation(f.event,id);
    f.sessions.get(id).updatedAt-=3_600_000;
    for (const bound of [undefined,"missing"]) {
      primary.summarizerProfileId=bound;
      await f.memory.checkIdleConversation(f.event,id);
    }
    expect(await read(f)).toEqual({ok:true,checkpoint:null});
    const temporary="temp-only";
    f.sessions.set(temporary,{id:temporary,mode:"chat",temporary:true,modelProfileId:"luna",updatedAt:Date.now()-3_600_000,messages:[]});
    f.select(temporary);
    await f.memory.checkIdleConversation(f.event,temporary);
    expect(f.sent).toEqual([]);
    expect(hooks.preCompact).not.toHaveBeenCalled();
    expect(await f.store.read(id)).toEqual(raw);
  });

  it("fails closed without provider access when one event exceeds the existing parsing limit", async()=>{
    const {f,hooks}=await setup("chat",true);
    const raw=await f.store.read(id);
    await f.memory.checkIdleConversation(f.event,id);
    expect(f.sent).toEqual([]);
    expect(hooks.preCompact).not.toHaveBeenCalled();
    expect(await read(f)).toEqual({ok:true,checkpoint:null});
    expect(await f.store.read(id)).toEqual(raw);
  });

  it.each(["input", "cancel", "append", "edit", "binding", "failure"] as const)("does not publish a late checkpoint after %s",async cause=>{
    const {f,primary,hooks}=await setup();
    const first=await f.memory.compactConversation(f.event,id);
    if(!first.ok||!first.checkpoint) throw Error("missing manual checkpoint");
    await longHistory(f,"NEW_TURNS");
    await f.user(id,"keep","tail");
    f.sessions.get(id).updatedAt=Date.now()-3_600_000;
    const raw=await f.store.read(id);
    if(cause==="failure"){
      f.respond(async()=>{throw Error("PRIVATE_PROVIDER_FAILURE")});
      await f.memory.checkIdleConversation(f.event,id);
      expect(hooks.postCompact.mock.calls.at(-1)?.[0].outcome).toBe("failed");
      expect(JSON.stringify(hooks.postCompact.mock.calls)).not.toContain("PRIVATE_PROVIDER_FAILURE");
      expect(await read(f)).toEqual(first);
      expect(await f.store.read(id)).toEqual(raw);
      return;
    }
    let unblock!:()=>void, dispatched!:()=>void;
    const deferred=new Promise<void>(resolve=>unblock=resolve), started=new Promise<void>(resolve=>dispatched=resolve);
    f.respond(async()=>{dispatched();await deferred;return reply("LATE CHECKPOINT")});
    const pending=f.memory.checkIdleConversation(f.event,id);
    let expected=first as Awaited<ReturnType<typeof read>>;
    try{
      expect(await Promise.race([started.then(()=>true),pending.then(()=>false)])).toBe(true);
      if(cause==="input"){
        const message={id:"u-new",role:"user" as const,content:"continue"};
        await f.memory.appendUser(f.event,id,message,()=>{f.sessions.get(id).messages.push(message)});
      }else if(cause==="cancel"){
        await f.memory.compactConversation(f.event,id,{type:"cancel"});
      }else if(cause==="append"){
        await f.store.append(id,{id:"direct",kind:"user",turnId:"direct",revision:1,at:Date.now(),payload:{text:"canonical mutation outside IPC"}});
      }else if(cause==="edit"){
        expected=await f.memory.compactConversation(f.event,id,{type:"edit",checkpointId:first.checkpoint.id,text:"chosen revision"});
        expect(expected).toMatchObject({ok:true,checkpoint:{version:2,text:"chosen revision"}});
      }else{
        delete primary.summarizerProfileId;
        f.memory.refreshModels();
        expected={ok:true,checkpoint:null};
      }
      if(cause!=="append")expect(f.sentSignals.at(-1)?.aborted).toBe(true);
    }finally{unblock();await pending;}
    expect(await read(f)).toEqual(expected);
    if(cause!=="append")expect(await f.store.read(id)).toEqual(raw);
  });
});

it.each(["fits", "older-selected", "explicit-summary", "hard-limit"] as const)("keeps governed desktop SMH Responses usable without calling unbounded compact (%s)", async outcome => {
  const f = await fixture("code", { nativeProvider: "responses" });
  const { vendorConfigFromSettings } = await import("../../model/providers/vendor-config");
  const { createTaskModelBudget, runInTaskModelBudget } = await import("../../model/context/task-model-budget");
  f.settings.contextWindowTokens = f.settings.modelProfiles![0].contextWindowTokens = 18_000;
  f.settings.modelProfiles![0].responsesNativeCompaction = true;
  if (outcome === "explicit-summary") {
    f.settings.modelProfiles![0].summarizerProfileId = "configured-text";
    f.settings.modelProfiles!.push({ ...f.settings.modelProfiles![0], id: "configured-text", provider: "OpenRouter",
      model: "configured-summary-fixture", baseUrl: "https://summary.invalid/v1", explicitTransport: "openai", responsesNativeCompaction: undefined });
  }
  await f.user("session-a", "OLD_VISIBLE_DIALOG ".repeat(outcome === "older-selected" || outcome === "explicit-summary" ? 3200 : 60) + "ORIGINAL_OLD_TAIL", "u-old");
  for (let n = 0; n < 4; n++) await f.user("session-a", "near turn " + n, "u-near-" + n);
  await f.user("session-a", outcome === "hard-limit" ? "PROTECTED_CURRENT ".repeat(2900) : "current question", "u-current");
  const original = await f.store.read("session-a");
  const egress: Array<{ url: string; summary: boolean }> = [], slices: string[] = [];
  f.respond(async request => {
    if (!request) throw Error("missing fixture request");
    const body = await request.json(), raw = JSON.stringify(body);
    const summary = new URL(request.url).hostname === "summary.invalid";
    egress.push({ url: request.url, summary });
    if (summary) {
      expect(outcome).toBe("explicit-summary");
      expect(request.url).toBe("https://summary.invalid/v1/chat/completions");
      expect(body.model).toBe("configured-summary-fixture");
      expect(body.max_tokens).toBeGreaterThan(0);
      expect(raw).not.toContain("current question");
      slices.push(...JSON.parse(body.messages.at(-1).content).history.map((part: { text:string }) => part.text));
      return Response.json({ choices: [{ message: { content: "EXPLICIT_BOUNDED_SUMMARY" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 90, completion_tokens: 10 } });
    }
    expect(new URL(request.url).pathname).toBe("/v1/responses");
    expect(body.model).toBe(f.config.model);
    expect(body.max_output_tokens).toBeGreaterThan(0);
    expect(raw).toContain("current question");
    expect(raw).toContain(outcome === "explicit-summary" ? "EXPLICIT_BOUNDED_SUMMARY" : "ORIGINAL_OLD_TAIL");
    return Response.json({ status: "completed", output: [{ type: "message", role: "assistant",
      content: [{ type: "output_text", text: "continued" }] }], usage: { input_tokens: 90, output_tokens: 10 } });
  });
  const admission = f.memory.authorizeRun(f.event, "session-a")!;
  const run = await f.memory.openRun(f.input("session-a", "budget-native-" + outcome));
  let snapshot: import("../../model/context/task-model-budget").TaskModelBudgetSnapshot | undefined;
  const budget = createTaskModelBudget({ maxTotal: 300_000, maxPerRequest: 75_000, maxOutput: 4500 }, {
    read: () => snapshot, persist: value => { snapshot = value; },
  });
  try {
    const config = vendorConfigFromSettings(f.settings.modelProfiles![0]);
    const result = runInTaskModelBudget(budget, () => run.call({ ...f.call(), adapter: getAdapterForConfig(config), config }));
    if (outcome === "hard-limit" || outcome === "older-selected") {
      await expect(result).rejects.toThrow("MEMORY_CONTEXT_RECENT_OVER_BUDGET");
      expect(f.sent).toHaveLength(0);
    } else {
      await expect(result).resolves.toMatchObject({ text: "continued" });
      expect(egress.at(-1)).toMatchObject({ url: "https://api.openai.com/v1/responses", summary: false });
      if (outcome === "explicit-summary") {
        expect(slices.join("")).toBe("OLD_VISIBLE_DIALOG ".repeat(3200) + "ORIGINAL_OLD_TAIL");
        expect(egress.length).toBeGreaterThan(2);
        expect(egress.slice(0, -1).every(request => request.summary)).toBe(true);
      } else expect(egress).toHaveLength(1);
    }
    expect(snapshot).toMatchObject({ attempts: egress.length, charged: egress.length * 100 });
    expect(await f.store.read("session-a")).toEqual(original);
  } finally { await run.close(); admission.release(); }
});

it("keeps one current same-tier Effort and Plan fact on the real SMH Code request and rejects JSON-only recovery", async () => {
  const f = await fixture("code", { nativeProvider: "responses" });
  isolatedAgentApp.userData = f.root;
  const { prepareAgentLoopRun } = await import("../runtime/adapter/run-preparation");
  const { composePromptLayers } = await import("../../model/prompt/prompt-layers");
  const { isTrustedInternalTranscriptMessage } = await import("../../model/prompt/internal-transcript");
  const plan = await import("../tools/plan-mode");
  const id = "session-a";
  plan.enterPlanDiscussing(id, f.root);
  await f.user(id, "Review the calendar fixture together.", "current-calendar");
  f.respond(async () => Response.json({ status: "completed", output: [{ type: "message", role: "assistant",
    content: [{ type: "output_text", text: "calendar fixture" }] }], usage: { input_tokens: 71, output_tokens: 8 } }));
  const run = async (runId: string, resumeFromRunId?: string) => {
    const config = f.input(id, runId);
    const input: FireflyRunOptions = { ...config, tools: [], settings: { ...config.settings, harnessTier: "standard" },
      soulSystemBaseContent: "Stable calendar fixture identity.", ...(resumeFromRunId ? { resumeFromRunId } : {}) };
    const prepared = await prepareAgentLoopRun(input, new AbortController().signal);
    const admission = f.memory.authorizeRun(f.event, id);
    const owner = await f.memory.openRun(input);
    try {
      const composed = composePromptLayers(prepared.agentLoopPromptLayers, prepared.runMessages);
      await expect(owner.call({ ...f.call(), request: { ...f.call().request, messages: composed.messages, promptLayers: composed.metadata } }))
        .resolves.toMatchObject({ text: "calendar fixture" });
    } finally { await owner.close(); admission.release(); }
    return prepared;
  };
  try {
    const first = await run("calendar-fresh");
    first.runStore.markTerminal("calendar-fresh", "interrupted");
    const original = first.runStore.get("calendar-fresh");
    expect(original?.messages.filter(m => m.internal?.kind === "plan_state" || m.internal?.kind === "effort_policy")).toHaveLength(2);
    expect(original?.messages.some(isTrustedInternalTranscriptMessage)).toBe(false);
    await expect(run("calendar-rejected", "calendar-fresh")).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
    expect(f.sent).toHaveLength(1);
    expect(first.runStore.get("calendar-rejected")).toBeNull();
    expect(first.runStore.get("calendar-fresh")).toEqual(original);
    await run("calendar-follow-up"); // A normal fresh request still has one live Effort/Plan fact.
    expect(f.sent).toHaveLength(2);
    const body = f.sent.map(wire => JSON.parse(wire));
    expect(body[0].instructions).toContain("Stable calendar fixture identity.");
    expect(body[1].instructions).toBe(body[0].instructions);
    for (const request of body) {
      const wireInput = JSON.stringify(request.input);
      expect(wireInput.split("[EFFORT_POLICY]").length - 1).toBe(1);
      expect(wireInput.split("[PLAN_STATE]").length - 1).toBe(1);
      expect(wireInput).toContain("Standard");
      expect(wireInput).toContain("PLAN_DISCUSSING");
    }
    expect(first.runStore.get("calendar-fresh")).toEqual(original);
  } finally { plan.exitPlanMode(id); }
});


it.each([
  {mode:"work",parallel:3,named:false,ids:["research","knowledge","documents-data"]},
  {mode:"code",parallel:2,named:false,ids:["research","knowledge"]},
  {mode:"code",parallel:3,named:true,ids:["research","knowledge","strategy-planning","coordination-debug"]},
] as const)("routes four local Researcher windows through desktop $mode (named=$named) and one SMH budget without sharing sibling results", async ({mode,parallel,named,ids}) => {
  const f = await fixture(mode,{trustedHistory:true});
  isolatedAgentApp.userData = f.root;
  const modelSettings = await import("../../model/config/model-settings");
  const { toolRegistry } = await import("../../tooling/registry/tool-registry");
  const { getTaskSessionStore } = await import("../tasks/task-session-store");
  const { getAgentRunStore } = await import("../loop/run-store");
  const { runAgentLoopWithAdapter } = await import("../runtime/agent-loop-adapter");
  await import("../tools/fs-tools");
  // Same synthetic saved profile for the desktop owner and its children; do not
  // ask Electron's real credential store to persist any key in this fixture.
  const saved = vi.spyOn(modelSettings, "loadModelSettings").mockReturnValue(f.settings);
  cleanups.push(async () => { saved.mockRestore(); isolatedAgentApp.userData = ""; });
  const id = f.createTrusted(mode), runId = "parallel-calendar-research";
  const current = "Compare the four local calendar draft notes before reporting their differences.";
  const ref = f.createTrusted("work"), workspace = fs.mkdtempSync(path.join(os.tmpdir(),"ff-role-calendar-"));
  // The selected workspace is distinct from the synthetic app-data owner.
  cleanups.push(async()=>{ if(path.dirname(workspace)===path.resolve(os.tmpdir())&&path.basename(workspace).startsWith("ff-role-calendar-"))
    fs.rmSync(workspace,{recursive:true,force:true}); });
  await f.bindTrusted(ref,"work",workspace);
  f.select(ref);
  await f.user(ref, "Calendar project earlier record: use the COMET_WORKWEEK timetable.", "calendar-prior");
  await f.store.checkpoint(ref);
  await primeHistory(f, ref);
  const scope=await f.bindTrusted(id,mode,workspace);f.select(id);
  await f.user(id, current, "calendar-question", 2000);
  await f.store.checkpoint(id);
  const routes = [1, 2, 3, 4].map(index => ({
    id: "calendar-review-" + index, objective: (named && index===3 ? "Plan the calendar change using draft " : named && index===4 ? "Coordinate the calendar review using draft " : "Read calendar draft ") + index + " in the calendar project.",
    ...(named ? {partnerId:ids[index-1]} : {}),
    path: "draft-" + index + ".md", evidence: "CALENDAR_DRAFT_VALUE_" + index,
  }));
  for (const route of routes) fs.writeFileSync(path.join(workspace, route.path), route.evidence + "\n");
  const {createRunLocalRetrieval}=await import("../runtime/run-local-retrieval");
  const {getCurrentLevel,setCurrentLevel}=await import("../../platform/permission/permission");
  const previousLevel=getCurrentLevel();setCurrentLevel("per-action");
  // Restore before the fixture removes its test profile.
  cleanups.unshift(async()=>{setCurrentLevel(previousLevel);});
  const localRetrieval=createRunLocalRetrieval({session:id,mode,currentMode:()=>f.getSession(id)?.mode,
    workspaceAuthority:scope,workspaceCurrent:()=>scope.directoryCurrent(),observeLocalReads:true,available:id=>id==="read_file"});
  const {isIssuedOrdinaryWorkspaceRead}=await import("../../tooling/registry/tool-context");
  expect(localRetrieval.current("read_file")).toBe(true);
  expect(isIssuedOrdinaryWorkspaceRead(localRetrieval,{workspace:scope,session:id,mode,file:path.join(workspace,routes[0].path),toolId:"read_file"})).toBe(true);
  const requestOptions: FireflyRunOptions = {
    ...f.input(id, runId), workspaceAuthority:scope, localRetrieval, resolvedWorkspaceRoot: workspace, executionMode: "work", backgroundMemory: f.memory,
    messages: [{ role: "user", content: current }], permissionMode: "normal", interactiveTools: false,
    tools: [toolRegistry.getById("read_file")!], soulSystemBaseContent: "Stable calendar comparison fixture.",
  };
  const fixtureHost = new URL(f.config.baseUrl).hostname;
  type WireCall = { id: string; name: string; args: object };
  const func = (call: WireCall) => ({ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } });
  const response = (stream: boolean, kind: { text: string } | { calls: WireCall[] }) => {
    const finish_reason = "text" in kind ? "stop" : "tool_calls";
    const payload = "text" in kind ? { content: kind.text }
      : { tool_calls: kind.calls.map((call, index) => ({ ...func(call), ...(stream ? { index } : {}) })) };
    const usage = { prompt_tokens: 80, completion_tokens: 8, total_tokens: 88 };
    if (!stream) return Response.json({ choices: [{ message: { role: "assistant", ...payload }, finish_reason }], usage });
    const frames = [
      { id: "calendar-offline", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", ...payload }, finish_reason }] },
      { id: "calendar-offline", object: "chat.completion.chunk", choices: [], usage },
    ];
    return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  type Wire = { stream: boolean; messages: Array<{ role: string; content?: string; tool_call_id?: string }>;
    tools: { function: { name: string } }[] };
  let parentFirst: Wire | undefined, parentLast: Wire | undefined;
  const childFirst = new Map<string, Wire>(), childLast = new Map<string, Wire>();
  const slotsEntered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const journal = getAgentRunStore(f.root);
  const reservedAtWire: number[] = [];
  let earlyParentReceipts: string[] | undefined;
  f.respond(async request => {
    expect(new URL(request!.url).hostname).toBe(fixtureHost);
    const body: Wire = await request!.json();
    const isChild = body.messages.some(message => message.role === "user" && message.content?.startsWith("[DELEGATION_CONTRACT]\n"));
    const output = (text: string) => response(body.stream, { text });
    const calls = (items: WireCall[]) => response(body.stream, { calls: items });
    reservedAtWire.push(journal.get(runId)?.taskModelBudget?.attempts ?? 0);
    if (!isChild) {
      if (!parentFirst) {
        parentFirst = body;
        return calls(routes.map(route => ({ id: route.id, name: "delegate_agent",
          args: { capability: "researcher", ...(route.partnerId ? {partner_id:route.partnerId} : {}), objective: route.objective, done_when: "Read just the named draft and give its written calendar value." } })));
      }
      parentLast = body;
      return output("Four drafts compared.");
    }
    const own = body.messages.find(message => message.role === "user" && message.content?.startsWith("[DELEGATION_CONTRACT]\n"))?.content;
    const route = routes.find(entry => own?.includes(entry.objective));
    if (!route) throw new Error("No Researcher contract in the real SMH wire: " + body.messages.map(message => message.role).join(","));
    if (!body.messages.some(message => message.role === "tool")) {
      if (route === routes[3]) {
        const snapshot = await f.store.read(id);
        earlyParentReceipts = snapshot.entries.filter(entry => entry.kind === "tool_result").map(entry => entry.id);
      }
      childFirst.set(route.id, body);
      if (childFirst.size === parallel) slotsEntered.resolve();
      await release.promise;
      return calls([{ id: route.id + "-file", name: "read_file", args: { path: path.join(workspace, route.path) } }]);
    }
    childLast.set(route.id, body);
    return output(route.evidence + " checked.");
  });
  const admission = f.memory.authorizeRun(f.event, id);
  const owner = await f.memory.openRun(requestOptions);
  const abort = new AbortController();
  const pending = runAgentLoopWithAdapter({ ...requestOptions, memoryRun: owner }, abort.signal, vi.fn());
  const fallback = setTimeout(() => release.resolve(), 5000);
  try {
    const overlap = await Promise.race([slotsEntered.promise.then(() => childFirst.size), pending.then(() => -1)]);
    release.resolve();
    const result = await pending;
    expect(overlap).toBe(parallel);
    expect(result).toMatchObject({ reply: "Four drafts compared.", terminal: { status: "success" } });
    expect(childFirst.size).toBe(4);
    expect(childLast.size).toBe(4);
    expect(earlyParentReceipts).toEqual([]);
    const prefix = (body: Wire) => JSON.stringify([body.messages.filter(message => message.role === "system"), body.tools]);
    expect(prefix(parentLast!)).toBe(prefix(parentFirst!));
    const workerPrefix = prefix(childFirst.values().next().value!);
    for (const route of routes) {
      const first = childFirst.get(route.id)!, last = childLast.get(route.id)!;
      // Reuse the parent's verified historical read set, not other workers' windows.
      expect(JSON.stringify(first.messages)).toContain("COMET_WORKWEEK");
      expect(JSON.stringify(first.messages)).toMatch(/本次伙伴：(大黑塔|丹恒|知更鸟|艾利欧|卡芙卡)/);
      expect(JSON.stringify(last.messages)).toContain(route.evidence);
      expect(prefix(first)).toBe(workerPrefix);
      expect(prefix(last)).toBe(workerPrefix);
      expect(first.tools.map(tool => tool.function.name).sort()).toEqual(["read_file", "read_tool_result", "update_todo"]);
      for (const other of routes.filter(entry => entry !== route)) {
        expect(JSON.stringify(first.messages)).not.toContain(other.objective);
        expect(JSON.stringify(last.messages)).not.toContain(other.evidence);
      }
      expect(fs.readFileSync(path.join(workspace, route.path), "utf8")).toBe(route.evidence + "\n");
    }
    expect(parentLast?.messages.filter(message => message.role === "tool").map(message => message.tool_call_id)).toEqual(routes.map(route => route.id));
    const children = getTaskSessionStore(f.root).listForParent(id);
    expect(children.map(session => session.status)).toEqual(["completed", "completed", "completed", "completed"]);
    expect(new Set(children.map(session => session.id)).size).toBe(4);
    expect(new Set(children.map(session => session.agent.id))).toEqual(new Set(ids));
    expect(new Set(children.map(session => session.childRunId)).size).toBe(4);
    expect(reservedAtWire).toHaveLength(10);
    expect(Math.min(...reservedAtWire)).toBe(1);
    expect(Math.max(...reservedAtWire)).toBe(10);
    expect(journal.get(runId)?.taskModelBudget).toMatchObject({ attempts: 10, charged: 880, providerExceeded: false });
  } finally {
    clearTimeout(fallback);
    release.resolve();
    abort.abort();
    await pending.catch(() => undefined);
    await owner.close();
    admission.release();
  }
});

/** Real Main, adapter, tool dispatcher, native project file and SQLite; the final HTTP endpoint is local in-process only. */
it.runIf(process.platform==="win32")("sends only current real retrieval and finalized exact-repair evidence on the combined Main wire",async()=>{
  let beforeExtraSend:(()=>Promise<void>)|undefined;
  const finished=Promise.withResolvers<void>();
  let observedPending=false;
  const f=await fixture("work",{projectWire:{
    async prepared(count){if(count&&beforeExtraSend){const check=beforeExtraSend;beforeExtraSend=undefined;await check();}},
    committed(state){observedPending||=state.pending&&state.witnessed;if(state.finalized&&state.revision===1)finished.resolve();},
  }});
  const previousData=isolatedAgentApp.userData;
  isolatedAgentApp.userData=path.join(f.root,"isolated-main-settings");
  fs.mkdirSync(isolatedAgentApp.userData);
  isolatedAgentApp.credentialFixture=true;
  const modelSettings=await import("../../model/config/model-settings");
  const {setCurrentLevel,getCurrentLevel}=await import("../../platform/permission/permission");
  const previousLevel=getCurrentLevel();setCurrentLevel("full");
  const {runAgentLoopWithAdapter}=await import("../runtime/agent-loop-adapter");
  const {createRunLocalRetrieval}=await import("../runtime/run-local-retrieval");
  const {registerProjectRepairHost}=await import("../tools/project-repair-observer");
  const {runVerificationTool}=await import("../tools/builtin-tools/run-verification-tool");
  const {registerLifeTools}=await import("../tools/life-tools");
  const {toolRegistry}=await import("../../tooling/registry/tool-registry");
  const {RETRIEVAL_RESULT_UNAVAILABLE}=await import("../loop/scoped-retrieval-evidence");
  await import("../tools/fs-tools");
  registerLifeTools();modelSettings.saveModelSettings(f.settings);
  const unregister=registerProjectRepairHost(ctx=>f.memory.projectLessons.resolveHost(ctx));
  const sid="session-a", code="session-code", other="session-other";
  const root=path.join(f.root,"combined-fixture-project"), separate=path.join(f.root,"separate-project");
  fs.mkdirSync(root);fs.mkdirSync(separate);
  const binding=(workspaceRoot:string,bindingId:string)=>({workspaceRoot,bindingId,boundAt:100});
  f.sessions.get(sid).workspaceBinding=binding(root,"work-bind");
  f.sessions.set(code,{id:code,mode:"code",modelProfileId:"luna",messages:[],workspaceBinding:binding(root,"code-bind")});
  f.sessions.set(other,{id:other,mode:"code",modelProfileId:"luna",messages:[],workspaceBinding:binding(separate,"other-bind")});
  const filename=path.join(root,"proof.ts"),rules=path.join(root,".firefly","learned-rules.md");
  fs.writeFileSync(filename,'// private fixture Cedar\nexport const count: number = "wrong";\n');
  fs.writeFileSync(path.join(root,"package.json"),'{"name":"exact-repair-fixture","private":true}');
  fs.writeFileSync(path.join(root,"tsconfig.json"),'{"compilerOptions":{"noEmit":true,"skipLibCheck":true},"include":["proof.ts"]}');
  fs.mkdirSync(path.join(root,"node_modules"));
  fs.cpSync(path.dirname(require.resolve("typescript/package.json")),path.join(root,"node_modules","typescript"),{recursive:true});
  const toggle=async(id:string,op:"read"|"write",enabled:boolean)=>{
    const shown=await f.memory.projectLessonGrant(f.event,id);
    expect(shown.target).toEqual({sessionId:id,bindingId:f.sessions.get(id).workspaceBinding.bindingId,profileId:"luna"});
    return f.memory.projectLessonGrant(f.event,id,{op,enabled,revision:shown.revision,scopeNonce:shown.scopeNonce});
  };
  const lessonTag='<untrusted_memory source="project-lesson">';
  type WireMessage={role:string;tool_call_id?:string;content?:string};
  const wire=(n:number)=>(JSON.parse(f.sent[n]).messages as WireMessage[]);
  const frame=(n:number)=>wire(n).filter(m=>typeof m.content==="string"&&m.content.includes(lessonTag));
  const systems=(n:number)=>wire(n).filter(m=>m.role==="system");
  const receipt=(n:number,id:string)=>wire(n).find(m=>m.role==="tool"&&m.tool_call_id===id)?.content;
  const isFake=(request:Request|undefined)=>expect(new URL(request!.url).hostname).toBe("synthetic.invalid");
  const reply=async(request?:Request)=>{
    isFake(request);return Response.json({choices:[{message:{role:"assistant",content:"fixture answer"},finish_reason:"stop"}]});
  };
  const check=async(id:string,run:string)=>{
    f.select(id);await f.user(id,"Synthetic follow-up "+run,"user-"+run);
    const admitted=f.memory.authorizeRun(f.event,id), owner=await f.memory.openRun(f.input(id,run));
    try{
      const before=f.sent.length;await owner.call(f.call());
      expect(f.sent.length).toBe(before+1);return before;
    }finally{await owner.close();admitted.release();f.memory.projectLessons.endRun(run);}
  };
  let foreground=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    expect(await toggle(sid,"write",true)).toMatchObject({write:true,read:false});
    expect(await toggle(sid,"read",true)).toMatchObject({read:true});
    const inspect=(id:string)=>({id,name:"read_file",args:{path:filename,startLine:1,maxLines:10,response_format:"detailed"}});
    const verify=(id:string)=>({id,name:"run_verification",args:{cwd:root,verificationType:"typecheck"}});
    const rounds=[[verify("bad")],[inspect("old")],[{id:"replace",name:"str_replace",args:{file_path:filename,old_string:'"wrong"',new_string:"1"}}],
      [inspect("new")],[verify("good")],[]];
    let index=0;
    f.respond(async request=>{
      isFake(request);
      const body=await request!.json(),calls=rounds[index++];
      if(!calls)throw Error("Unexpected extra model request during repair");
      const stop=calls.length===0, message=stop?{role:"assistant",content:"verified synthetic repair"}:
        {role:"assistant",tool_calls:calls.map(({id,name,args},i)=>({...(body.stream?{index:i}:{}),id,type:"function",function:{name,arguments:JSON.stringify(args)}}))};
      const reason=stop?"stop":"tool_calls";
      const usage={prompt_tokens:80,completion_tokens:8,total_tokens:88};
      if(!body.stream)return Response.json({choices:[{index:0,message,finish_reason:reason}],usage});
      return new Response([{choices:[{index:0,delta:message,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:reason}]},{choices:[],usage}]
        .map(event=>"data: "+JSON.stringify(event)+"\n\n").join("")+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
    });
    const runId="combined-repair";
    await f.user(sid,"Verify and repair the isolated TS fixture.","repair-request");
    const localRetrieval=createRunLocalRetrieval({session:sid,mode:"work",currentMode:()=>"work",
      workspaceAuthority:(await import("../../features/sessions/retrieval-fixture-grants.test-support")).fixtureWorkspace(sid,"work",root),
      workspaceCurrent:()=>Boolean(f.sessions.get(sid)?.workspaceBinding), available:id=>id==="read_file"});
    const input:FireflyRunOptions={...f.input(sid,runId),resolvedWorkspaceRoot:root,executionMode:"work",backgroundMemory:f.memory,
      permissionMode:"normal",interactiveTools:false,localRetrieval,tools:[toolRegistry.getById("read_file")!,runVerificationTool,toolRegistry.getById("str_replace")!],
      soulSystemBaseContent:"Stable synthetic project-evidence fixture."};
    const admitted=f.memory.authorizeRun(f.event,sid);
    f.memory.onForegroundStarted();foreground=true;
    const run=await f.memory.openRun(input);
    try{
      const result=await runAgentLoopWithAdapter({...input,memoryRun:run},new AbortController().signal,vi.fn());
      expect(result).toMatchObject({reply:"verified synthetic repair",terminal:{status:"success"}});
      expect(f.sent).toHaveLength(rounds.length);
      expect(receipt(2,"old")).toContain("private fixture Cedar");
      expect(receipt(2,"old")).toContain("wrong");
      expect(receipt(3,"old")).toBe(RETRIEVAL_RESULT_UNAVAILABLE);
      expect(receipt(4,"old")).toBe(RETRIEVAL_RESULT_UNAVAILABLE);
      expect(receipt(4,"new")).toContain("count: number = 1");
      const stored=(await f.store.read(sid)).entries.filter(entry=>entry.kind==="tool_result");
      expect(stored.map(entry=>entry.payload.toolCallId)).toEqual(["bad","old","replace","new","good"]);
      expect(stored.every(entry=>entry.payload.outcome==="success")).toBe(true);
      const output=(n:number)=>JSON.parse(JSON.parse(String(stored[n].payload.message.content)).output);
      expect(output(0)).toMatchObject({passed:false,exitCode:2});
      expect(output(2)).toMatchObject({success:true,appliedEdits:1});
      expect(output(4)).toMatchObject({passed:true,exitCode:0});
      for(let i=0;i<rounds.length;i++){expect(frame(i)).toEqual([]);expect(systems(i)).toEqual(systems(0));}
      expect(fs.existsSync(rules)).toBe(false);
    }finally{await run.close();admitted.release();}
    f.respond(reply);
    const beforeIdle=f.sent.length;
    f.memory.onForegroundEnded();foreground=false;
    await Promise.race([finished.promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("Missing durable project finalization")),10_000);})]);
    expect(observedPending).toBe(true);
    expect(f.sent.length).toBe(beforeIdle);
    expect(fs.readFileSync(rules,"utf8")).toContain("typecheck");
    const permitted=await check(code,"later-authorized");
    expect(frame(permitted)).toEqual([expect.objectContaining({role:"user",content:expect.stringContaining("typecheck")})]);
    expect(systems(permitted).every(message=>!message.content?.includes(lessonTag))).toBe(true);
    expect(frame(await check(other,"wrong-project"))).toEqual([]);
    beforeExtraSend=async()=>{expect(await toggle(code,"read",false)).toMatchObject({read:false,write:true});};
    expect(frame(await check(code,"withdrawn-after-prepare"))).toEqual([]);
    expect(beforeExtraSend).toBeUndefined();
    expect(await toggle(code,"read",true)).toMatchObject({read:true});
    fs.utimesSync(rules,new Date(),new Date(Date.now()+30000));
    expect(frame(await check(code,"old-file-witness"))).toEqual([]);
  }finally{
    if(timer)clearTimeout(timer);
    if(foreground)f.memory.onForegroundEnded();
    unregister();await f.memory.close();
    setCurrentLevel(previousLevel);
    isolatedAgentApp.credentialFixture=false;isolatedAgentApp.values.clear();isolatedAgentApp.userData=previousData;
  }
},45_000);
/** Offline application owners: actual desktop admission/lease/SQLite, synthetic windows and model. */
async function lawfulLibraryTurn(f:Awaited<ReturnType<typeof fixture>>,sessionId:string,runId:string,workspace:string,query:string,afterReceipt?:(rebind:(root:string)=>void)=>void){
 const {wrapTranscriptSink}=await import("../loop/transcript-sink");
 const {createRunLocalRetrieval}=await import("../runtime/run-local-retrieval");
 const {runAgentLoop}=await import("../loop/agent-loop");
 const {toolRegistry}=await import("../../tooling/registry/tool-registry");
 const {registerSearchTextTool}=await import("../tools/search-code-tools");
 const previous=toolRegistry.getById("search_text");registerSearchTextTool({native:"off"});
 const {createWorkspaceBindingOwner}=await import("../../features/sessions/workspace-binding-owner");
 const {selectFixtureWorkspace,captureFixtureWorkspace}=await import("../../features/sessions/retrieval-fixture-grants.test-support");
 const owner=createWorkspaceBindingOwner();owner.created(sessionId,"work",false);
 const session=f.sessions.get(sessionId);
 const bind=(root:string)=>{session.workspaceBinding=selectFixtureWorkspace(owner,sessionId,fs.realpathSync.native(root),Date.now(),"Calendar");};
 bind(workspace);f.select(sessionId);
 await f.user(sessionId,"Find the entry in this project's calendar.",runId+"-question",Date.now());
 const admission=f.memory.authorizeRun(f.event,sessionId);
 const opts=f.input(sessionId,runId),run=await f.memory.openRun(opts);
 const lease=createRunLocalRetrieval({session:sessionId,mode:"work",currentMode:()=>f.sessions.get(sessionId)?.mode,
   workspaceAuthority:captureFixtureWorkspace(owner,sessionId,"work")!,observeLocalReads:true,available:id=>id==="search_text"});
 const begin=f.sent.length; let n=0;
 f.respond(async request=>{
   expect(request && new URL(request.url).hostname).toBe("synthetic.invalid");n++;
   const delta=n===1?{role:"assistant",tool_calls:[{index:0,id:"source-"+runId,type:"function",function:{name:"search_text",arguments:JSON.stringify({query,response_format:"concise"})}}]}:{role:"assistant",content:"Lookup complete."};
   const end=n===1?"tool_calls":"stop";
   return new Response([{choices:[{index:0,delta,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:end}]}].map(e=>"data: "+JSON.stringify(e)+"\n\n").join("")+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
 });
 try{
   const sink=afterReceipt?wrapTranscriptSink(opts.transcriptSink!,{run:async(method,operation)=>{
     const value=await operation();if(method==="appendToolResult")afterReceipt(bind);return value;
   }}):opts.transcriptSink;
   const outcome=await runAgentLoop({conversationMode:"work",vendorConfig:f.config,memoryRun:run,transcriptSink:sink,
     runId,systemPrompt:"Offline calendar.",messages:opts.messages,tools:[toolRegistry.getById("search_text")!],
     config:{maxRounds:3,maxParallelToolCalls:1},toolContext:{mode:"work",conversationId:sessionId,runId,
       resolvedWorkspaceRoot:workspace,localRetrieval:lease,fileAccessLevel:"read-only"},checkPermission:async id=>id==="search_text"});
   expect(outcome.failure).toBeUndefined();
   expect(n).toBe(2);
   const wires=f.sent.slice(begin),{createHash}=await import("node:crypto");
   console.info("[governed-owner-wire]",JSON.stringify({session:sessionId,run:runId,attempts:wires.map(s=>({
     sha:createHash("sha256").update(s).digest("hex"),tools:(JSON.parse(s).messages as {role:string;content:string;tool_call_id?:string}[])
       .filter(m=>m.role==="tool").map(m=>({id:m.tool_call_id,projection:m.content===libraryUnavailable?"unavailable":m.content.includes(libraryBadge)?"observation":"other"}))}))}));
   return wires.map(s=>JSON.parse(s) as {messages:{role:string;content:string;tool_call_id?:string}[]});
 }finally{await run.close();admission.release();owner.dispose();toolRegistry.unregister("search_text");if(previous)toolRegistry.register(previous);}
}
const libraryBadge="Observed during this search; not a live filesystem assertion.";
const libraryUnavailable="[RETRIEVAL_RESULT_UNAVAILABLE: Re-run the source tool under current authorization.]";
it("governed lifecycle rebuilds the runtime and both SQLite owners without renewing an old search",async()=>{
 const f=await fixture("work",{reopenedSqlite:true}),workspace=path.join(f.root,"books");
 const file=path.join(workspace,"index.md"),old="Maple calendar blue",fresh="Violet calendar blue";
 const {createHash}=await import("node:crypto");const digest=(receipt:unknown)=>createHash("sha256").update(canonicalJson(receipt)).digest("hex");
 const proof=separateOwner?path.join(separateOwner.root,"closed-owner-receipt.json"):undefined;
 if(separateOwner?.phase==="resume"){
   const saved=JSON.parse(fs.readFileSync(proof!,"utf8"));expect(saved.pid).not.toBe(process.pid);
   // New module graph, new store and authority; pair membership comes from the dedicated
   // profile, whereas the original record itself must be retrieved from SQLite.
   const prior=(await f.store.read("session-a")).entries.find(e=>e.id===saved.receiptId);
   expect(prior?.kind).toBe("tool_result");expect(digest(prior)).toBe(saved.digest);expect(JSON.stringify(prior)).toContain(old);
   fs.writeFileSync(file,fresh);
   const after=await lawfulLibraryTurn(f,"session-a","library-other-process",workspace,"blue");
   for(const frame of after){expect(JSON.stringify(frame.messages)).not.toContain(old);expect(frame.messages.find(m=>m.tool_call_id==="source-library-initial")?.content).toBe(libraryUnavailable);}
   const now=after[1].messages.find(m=>m.tool_call_id==="source-library-other-process");expect(now?.content).toContain(libraryBadge);expect(now?.content).toContain(fresh);
   console.info("[governed-process-owner]",JSON.stringify({phase:"resume",pid:process.pid,originalPid:saved.pid,receipt:saved.digest,rawRetained:true,oldModelBody:false,freshModelBody:true,requests:after.length}));
   return;
 }
 fs.mkdirSync(workspace);fs.writeFileSync(file,old);
 const before=await lawfulLibraryTurn(f,"session-a","library-initial",workspace,"blue");
 expect(before[1].messages.find(m=>m.tool_call_id==="source-library-initial")?.content).toContain(libraryBadge);
 expect(JSON.stringify(before[1].messages)).toContain(old);
 const original=f.store, owner=f.memory;
 const oldEntries=(await original.read("session-a")).entries;
 const oldReceipt=oldEntries.find(e=>e.kind==="tool_result" && e.runId==="library-initial");
 expect(oldReceipt?.kind).toBe("tool_result");expect(JSON.stringify(oldReceipt)).toContain(old);
 if(separateOwner?.phase==="seed"){
   const evidence={pid:process.pid,receiptId:oldReceipt!.id,digest:digest(oldReceipt)};
   fs.writeFileSync(proof!,JSON.stringify(evidence),{flag:"wx"});
   console.info("[governed-process-owner]",JSON.stringify({phase:"seed",pid:process.pid,receipt:evidence.digest,requests:before.length}));
   return; // fixture cleanup closes Main, transcript SQLite and memory SQLite before this process exits.
 }
 await f.reopenPhysicalOwners();expect(f.store).not.toBe(original);expect(f.memory).not.toBe(owner);expect(f.closed).toBe(1);
 expect((await f.store.read("session-a")).entries.find(e=>e.id===oldReceipt!.id)).toEqual(oldReceipt);
 fs.writeFileSync(file,fresh);
 const after=await lawfulLibraryTurn(f,"session-a","library-resumed",workspace,"blue");
 for(const frame of after){
   expect(JSON.stringify(frame.messages)).not.toContain(old);
   const prior=frame.messages.find(m=>m.tool_call_id==="source-library-initial");
   expect(prior?.content).toBe(libraryUnavailable);
 }
 const m=after[1].messages.find(m=>m.tool_call_id==="source-library-resumed");
 expect(m?.content).toContain(libraryBadge);expect(m?.content).toContain(fresh);
 console.info("[governed-owners]",JSON.stringify({reopened:true,oldRawRetained:true,oldModelBody:false,freshModelBody:true,requests:[before.length,after.length]}));
});
it("governed lifecycle does not attach a result after its desktop workspace binding changes",async()=>{
 const f=await fixture("work",{reopenedSqlite:true}),a=path.join(f.root,"first"),b=path.join(f.root,"second");
 fs.mkdirSync(a);fs.mkdirSync(b);const old="raw blue reference",fresh="new blue reference";
 fs.writeFileSync(path.join(a,"calendar.md"),old);fs.writeFileSync(path.join(b,"calendar.md"),fresh);
 let changed=false;
 const previous=await lawfulLibraryTurn(f,"session-a","rebind-before-send",a,"blue",rebind=>{
   changed=true;rebind(b);
 });
 expect(changed).toBe(true);expect(JSON.stringify(previous)).not.toContain(old);
 expect(previous[1].messages.find(m=>m.tool_call_id==="source-rebind-before-send")?.content).toBe(libraryUnavailable);
 const actual=await lawfulLibraryTurn(f,"session-a","new-binding",b,"blue");
 expect(actual[1].messages.find(m=>m.tool_call_id==="source-new-binding")?.content).toContain(fresh);expect(JSON.stringify(actual)).not.toContain(old);
});
it("governed lifecycle isolates selected desktop sessions and authentic channel accounts without importing a workspace grant",async()=>{
 const f=await fixture("work",{reopenedSqlite:true}),workspace=path.join(f.root,"alpha"),other=path.join(f.root,"bravo");
 fs.mkdirSync(workspace);fs.mkdirSync(other);
 const old="Maple private calendar",fresh="Acorn local calendar";
 fs.writeFileSync(path.join(workspace,"index.md"),old);fs.writeFileSync(path.join(other,"index.md"),fresh);
 const one=await lawfulLibraryTurn(f,"session-a","first-desk",workspace,"calendar");
 expect(JSON.stringify(one[1].messages)).toContain(old);
 f.sessions.set("session-b",{id:"session-b",mode:"work",messages:[],modelProfileId:"luna"});
 const two=await lawfulLibraryTurn(f,"session-b","second-desk",other,"calendar");
 expect(JSON.stringify(two)).not.toContain(old);expect(JSON.stringify(two[1].messages)).toContain(fresh);
 const {enforceChannelAgentPolicy,resolveChannelAgentPolicy}=await import("../../features/channels/agent-policy");
 const accounts=await channelAccount("qq:synthetic-calendar-one");
 let firstSession="",secondSession="";
 for(const [index,word] of ["saffron account question","ochre account question"].entries()){
   // Authentication of the next owner happens while its predecessor still exists below.
   const ev=await accounts.receive({text:word}),p=await preparedChannel(f,ev,"channel-calendar-"+index);
   try {
     if(index)secondSession=p.prepared.sessionId;else firstSession=p.prepared.sessionId;
     // Reach the same application policy as channel bootstrap. Its tool-enabled mode has
     // no desktop file grant, even when a local desktop has an active working folder.
     enforceChannelAgentPolicy(p.input,resolveChannelAgentPolicy("all",{channel:"qq",chatType:"private"}),
       p.prepared.attachmentGrant?{grant:p.prepared.attachmentGrant,sessionId:p.prepared.sessionId,userTurnId:"user-channel-calendar-"+index}:undefined);
     expect(p.input.tools?.map(t=>t.id)).toEqual([]);expect(p.input.resolvedWorkspaceRoot).toBeUndefined();
     const offset=f.sent.length;
     const {runAgentLoop}=await import("../loop/agent-loop");
     f.respond(async()=>new Response('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Channel calendar acknowledged."},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{"content-type":"text/event-stream"}}));
     const answer=await runAgentLoop({conversationMode:"work",vendorConfig:f.config,memoryRun:p.run,runId:p.input.runId,
       transcriptSink:p.prepared.transcriptSink,signal:p.prepared.signal,systemPrompt:"Offline channel.",messages:p.input.messages,
       tools:p.input.tools!,allowedBuiltinToolIds:p.input.allowedBuiltinToolIds,includeInteractiveTools:p.input.interactiveTools,
       config:{maxRounds:1,maxParallelToolCalls:1}});
     expect(answer.failure).toBeUndefined();expect(answer.finalAnswer).toBe("Channel calendar acknowledged.");
     const wire=f.sent.slice(offset);expect(wire).toHaveLength(1);const body=JSON.parse(wire[0]);
     expect(JSON.stringify(body.messages)).toContain(word);expect(JSON.stringify(body.messages)).not.toContain(old);
     expect(JSON.stringify(body.messages)).not.toContain(fresh);expect(JSON.stringify(body.tools??[])).not.toContain("search_text");
     console.info("[governed-channel-wire]",JSON.stringify({account:index,requests:wire.length,distinct:!index||firstSession!==secondSession,
       hasOwnText:JSON.stringify(body.messages).includes(word),hasDesktopData:wire.some(s=>s.includes(old)||s.includes(fresh)),disclosedTools:(body.tools??[]).map((t:{function?:{name?:string}})=>t.function?.name)}));
     if(index)expect(JSON.stringify(body.messages)).not.toContain("saffron account question");
     else{
       accounts.identity.authenticate("qq:synthetic-calendar-two");
       expect(p.prepared.signal.aborted).toBe(true);
       const previousCount=f.sent.length;
       await expect(p.run.call(f.call())).rejects.toThrow(/MEMORY_.*(CANCELLED|DENIED|REVOKED|CLOSED)/);
       expect(f.sent).toHaveLength(previousCount);
     }
   }finally{await p.prepared.close();}
 }
 expect(firstSession).not.toBe(secondSession);expect(firstSession).not.toBe("session-a");expect(secondSession).not.toBe("session-b");
 console.info("[governed-owners]",JSON.stringify({desktopSearches:2,distinctChannelAccounts:2,desktopSearchInChannel:false}));
});

it("private side F0 sends only its own transcript over the real synthetic memory-model wire while the primary admission remains live", async () => {
  const f = await fixture();
  const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
  const { ephemeralConversations } = await import("../../base/storage/ephemeral-conversations");
  const id = "private-f0-" + randomBytes(6).toString("hex"), doc = new AbortController(), scope = {};
  const owner = createSideChatOwner({
    targets: f.targets, getChatWindow: () => ({ webContents: f.sender as never, isDestroyed: () => false }),
    readParent: () => ({ id: "session-a", mode: "chat", modelProfileId: "luna", scope, selectionRevision: 0 }),
    getDocumentSignal: (_caller, key) => key === "page-key" ? doc.signal : undefined,
    createTemporary: modelProfileId => {
      ephemeralConversations.mark(id); marked.push(id);
      const session = { id, mode: "chat" as const, temporary: true as const, modelProfileId, messages: [] };
      f.sessions.set(id, session);
      return session;
    },
    acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
    onRevoked() {}, onParentAuthorityChanged: () => () => {},
  });
  await f.user("session-a", "PRIMARY_ONLY_F0_SECRET", "primary-user");
  const primary = f.memory.authorizeRun(f.event, "session-a");
  const parentRun = await f.memory.openRun(f.input("session-a", "primary-run"));
  try {
    await parentRun.call(f.call());
    const lease = owner.open(f.event, "session-a", "page-key");
    expect(() => f.memory.authorizeRun(f.event, lease.sessionId)).toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
    expect(() => f.memory.authorizeSideRun({ ...lease, current: () => true })).toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
    const commandCount = f.commands.length, historyCount = f.historyCommands.length, sentCount = f.sent.length;
    async function turn(userId: string, runId: string, text: string, answer: string) {
      f.sessions.get(id).messages.push({ id: userId, role: "user", content: text, at: 1000 });
      await f.store.append(id, { id: userId, kind: "user", turnId: userId, revision: 1, at: 1000, payload: { text } });
      const admission = f.memory.authorizeSideRun(lease), input = f.input(id, runId);
      const run = await f.memory.openRun(input);
      try { await run.call(f.call()); await run.bindSink(input.transcriptSink!).appendAssistant({ message: { role: "assistant", content: answer } }); }
      finally { await run.close(); admission.release(); }
      return f.sent.at(-1)!;
    }
    const first = await turn("side-u1", "side-r1", "SIDE_OWN_FIRST_ONLY", "SIDE_OWN_ANSWER");
    expect(first).toContain("SIDE_OWN_FIRST_ONLY");
    expect(first).not.toContain("PRIMARY_ONLY_F0_SECRET");
    expect(first).not.toContain("caller history is not authority");
    const second = await turn("side-u2", "side-r2", "SIDE_OWN_SECOND_ONLY", "SIDE_OWN_SECOND_ANSWER");
    expect(second).toContain("SIDE_OWN_FIRST_ONLY");
    expect(second).toContain("SIDE_OWN_ANSWER");
    expect(second).toContain("SIDE_OWN_SECOND_ONLY");
    expect(second).not.toContain("PRIMARY_ONLY_F0_SECRET");
    expect(f.commands).toHaveLength(commandCount);
    expect(f.historyCommands).toHaveLength(historyCount);
    expect(f.sent).toHaveLength(sentCount + 2);
    expect(fs.existsSync(path.join(storage.dataRoot, "transcripts", id))).toBe(false);
    expect(f.memory.getHistoryCoverage(id)).toMatchObject({ status: "not-checked", selected: 0 });
    expect(f.targets.getActive()?.sessionId).toBe("session-a");
    const pending = f.memory.authorizeSideRun(lease);
    doc.abort();
    expect(pending.signal.aborted).toBe(true);
    expect(primary.signal.aborted).toBe(false);
    expect(() => f.memory.authorizeSideRun(lease)).toThrow(exactly("MEMORY_DESKTOP_SESSION_DENIED"));
    pending.release();
  } finally { owner.dispose(); await parentRun.close(); primary.release(); }
});

it("private side selected runtime uses the actual text-only F0 model loop, no generic context or public per-session telemetry", async () => {
  const f = await fixture();
  const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
  const { ephemeralConversations } = await import("../../base/storage/ephemeral-conversations");
  const { createAgentRuntime } = await import("../runtime/agent-runtime");
  const { FireflyAgent } = await import("../runtime/firefly-agent");
  const { initializeTelemetry, listTelemetryTraces, recordLlmSpan, shutdownTelemetry } = await import("../../base/telemetry");
  const { getSessionStats } = await import("../../base/storage/token-usage-store");
  const id = "private-runtime-" + randomBytes(6).toString("hex"), doc = new AbortController(), scope = {};
  const owner = createSideChatOwner({
    targets: f.targets, getChatWindow: () => ({ webContents: f.sender as never, isDestroyed: () => false }),
    readParent: () => ({ id: "session-a", mode: "chat", modelProfileId: "luna", scope, selectionRevision: 0 }),
    getDocumentSignal: (_caller, key) => key === "page-key" ? doc.signal : undefined,
    createTemporary: modelProfileId => {
      ephemeralConversations.mark(id); marked.push(id);
      const session = { id, mode: "chat" as const, temporary: true as const, modelProfileId, messages: [] };
      f.sessions.set(id, session); return session;
    },
    acquireModelLease: () => ({ signal: new AbortController().signal, release() {} }),
    onRevoked() {}, onParentAuthorityChanged: () => () => {},
  });
  const forbidden = vi.fn(() => { throw Error("SIDE_MUST_NOT_CONSULT_ORDINARY_CONTEXT"); });
  const runtime = createAgentRuntime({
    loadModelSettings: () => f.settings, loadGeneralSettings: forbidden, loadUserProfile: forbidden,
    toolRegistry: { getEnabledTools: forbidden, getEnabledToolsForMode: forbidden },
    getStickerEmbeddingIndex: forbidden, getEmbeddingProvider: forbidden,
    socialContextScheduler: { schedule: forbidden }, chatsStore: { getSessionKind: forbidden, getWorkspaceBinding: forbidden },
    socialAtomStore: { listActive: forbidden }, buildPluginPromptContext: forbidden, collectTurnPluginContext: forbidden,
    publishPluginHostEvent: forbidden, publishToolFinished: forbidden,
    sContext: { enabled: true, isControlledSession: forbidden, createPort: forbidden },
    defaultMemory: { openRun: f.memory.openRun, prepareBackgroundRun: forbidden },
  } as unknown as import("../runtime/agent-runtime").AgentRuntimeDeps);
  await f.user("session-a", "PRIMARY_RUNTIME_SECRET", "primary-runtime-user");
  const primary = f.memory.authorizeRun(f.event, "session-a");
  initializeTelemetry({ dbPath: path.join(f.root, "side-runtime-test-telemetry.sqlite"), enabled: true });
  try {
    const lease = owner.open(f.event, "session-a", "page-key");
    const request = (turn: string) => ({ sessionId: id, mode: "chat" as const, executionMode: "chat" as const,
      userTurnId: "side-" + turn, assistantTurnId: "answer-" + turn, modelProfileId: "luna", workspaceBindingSessionId: null,
      useTranscriptContext: true, messages: [{ role: "system", content: "CALLER_SYSTEM_FORGERY" }, { role: "user", content: "CALLER_HISTORY_FORGERY" }] });
    await expect(runtime.buildOptions(request("unowned"))).rejects.toThrow(exactly("SIDE_CHAT_UNAVAILABLE"));
    await expect(runtime.buildOptions(request("unowned"), { sideChat: { ...lease, current: () => true } })).rejects.toThrow(exactly("SIDE_CHAT_UNAVAILABLE"));
    await expect(runtime.buildOptions({ ...request("unowned"), workspaceBindingSessionId: "session-a" }, { sideChat: lease })).rejects.toThrow(exactly("SIDE_CHAT_UNAVAILABLE"));
    const commandsBefore = f.commands.length, historyBefore = f.historyCommands.length;
    async function runTurn(turn: string, text: string, answer: string, maliciousTool = false) {
      const runId = "side-run-" + randomBytes(8).toString("hex");
      const userTurnId = "side-" + turn, assistantTurnId = "answer-" + turn;
      f.sessions.get(id).messages.push({ id: userTurnId, role: "user", content: text, at: Date.now() });
      await f.store.append(id, { id: userTurnId, kind: "user", turnId: userTurnId, revision: 1, payload: { text } });
      const grant = f.memory.authorizeSideRun(lease);
      const built = await runtime.buildOptions(request(turn), { sideChat: lease });
      expect(built.options).toMatchObject({ conversationId: id, conversationMode: "chat", executionMode: "chat", tools: [],
        allowedBuiltinToolIds: new Set(), privateSide: lease, allowDelegation: false, approvals: "refuse" });
      expect(built.boundRunWorkspace).toBeUndefined();
      expect(built.options.controlledResponses).toBeUndefined();
      expect(built.options.prepareRunEvidence).toBeUndefined();
      expect(built.options.backgroundMemory).toBeUndefined();
      expect(built.options.onToolFinished).toBeUndefined();
      expect(built.options.soulRuntimeContext).toBeFalsy();
      expect(JSON.stringify({ messages: built.options.messages, prompt: built.options.soulSystemBaseContent })).not.toContain("CALLER_");
      f.respond(async () => new Response([
        { choices: [{ index: 0, delta: { role: "assistant", content: answer, reasoning_content: "PRIVATE_THINKING_MARKER" }, finish_reason: null }] },
        ...(maliciousTool ? [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tool-forgery", type: "function", function: { name: "read_file", arguments: '{"path":"outside"}' } }] }, finish_reason: null }] }] : []),
        { choices: [{ index: 0, delta: {}, finish_reason: maliciousTool ? "tool_calls" : "stop" }] },
      ].map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } }));
      const agent = new FireflyAgent({ threadId: "private-thread-" + turn, description: "synthetic private side" });
      const events: any[] = [];
      try {
        const finished = new Promise<void>((resolve, reject) => agent.runWithEvents({
          ...built.options, runId, signal: grant.signal, transcriptSink: createTranscriptSink({ store: f.store, conversationId: id, runId, assistantTurnId }),
        }).subscribe({ next: event => events.push(event), error: reject, complete: resolve }));
        if (maliciousTool) await expect(finished).rejects.toThrow();
        else { await finished; expect(agent.lastResult).toMatchObject({ reply: answer, toolResults: [], terminal: { status: "success" } }); }
        expect(events.some(event => event.type.startsWith("TOOL_CALL_"))).toBe(false);
      } finally { grant.release(); }
      return { runId, wire: f.sent.at(-1)!, events };
    }
    const first = await runTurn("first", "SIDE_RUNTIME_FIRST", "SIDE_RUNTIME_FIRST_ANSWER");
    const second = await runTurn("second", "SIDE_RUNTIME_SECOND", "SIDE_RUNTIME_SECOND_ANSWER");
    expect(first.wire).toContain("SIDE_RUNTIME_FIRST");
    expect(second.wire).toContain("SIDE_RUNTIME_FIRST_ANSWER");
    expect(second.wire).toContain("SIDE_RUNTIME_SECOND");
    for (const wire of [first.wire, second.wire]) {
      expect(wire).not.toContain("PRIMARY_RUNTIME_SECRET");
      expect(wire).not.toContain("CALLER_");
      expect(wire).not.toContain("PRIVATE_THINKING_MARKER");
      expect(JSON.parse(wire).tools ?? []).toEqual([]);
      const systems=JSON.parse(wire).messages.filter((message:{role:string})=>message.role==="system").map((message:{content:string})=>message.content);
      expect(systems).toHaveLength(1);
      expect(systems[0].startsWith("[EXTERNAL_CONTENT_POLICY]")).toBe(true);
      expect(systems[0].split("# 流萤 · 人格核心")).toHaveLength(2);
      expect(Buffer.byteLength(systems[0],"utf8")).toBeLessThanOrEqual(6500);
    }
    const third = await runTurn("third", "SIDE_RUNTIME_TOOL_RESPONSE", "UNEXPECTED_TOOL_TEXT", true);
    expect(JSON.parse(third.wire).tools ?? []).toEqual([]);
    expect(f.sent).toHaveLength(3);
    expect(forbidden).not.toHaveBeenCalled();
    expect(f.commands).toHaveLength(commandsBefore);
    expect(f.historyCommands).toHaveLength(historyBefore);
    expect(JSON.stringify((await f.store.read(id)).entries)).not.toContain("tool-forgery");
    expect(JSON.stringify((await f.store.read(id)).entries)).not.toContain("PRIVATE_THINKING_MARKER");
    expect(primary.signal.aborted).toBe(false);
    expect(f.targets.getActive()?.sessionId).toBe("session-a");
    expect(getSessionStats(id)).toBeNull();
    expect((await listTelemetryTraces({ sessionId: id })).total).toBe(0);
    recordLlmSpan({ providerName: "openai", model: "fixture", durationMs: 1, sessionId: "telemetry-control" });
    expect((await listTelemetryTraces({ sessionId: "telemetry-control" })).total).toBeGreaterThan(0);
    doc.abort();
    await expect(runtime.buildOptions(request("revoked"), { sideChat: lease })).rejects.toThrow(exactly("SIDE_CHAT_UNAVAILABLE"));
  } finally { owner.dispose(); primary.release(); await shutdownTelemetry(); }
});

it.each([false,true,"outside","revoked","switch-denied"] as const)("private side follows the authorized Work/Code execution lane, scenario=%s", async (scenario) => {
  const switchModel=scenario===true || scenario==="switch-denied";
  const f = await fixture("code");
  const { createSideChatOwner } = await import("../../platform/interaction/side-chat-owner");
  const { ephemeralConversations } = await import("../../base/storage/ephemeral-conversations");
  const { createAgentRuntime } = await import("../runtime/agent-runtime");
  const { FireflyAgent } = await import("../runtime/firefly-agent");
  const { toolRegistry } = await import("../../tooling/registry/tool-registry");
  await import("../tools/fs-tools");
  const { getAgentRunStore } = await import("../loop/run-store");
  const workspace=path.join(f.root,"authorized-side-workspace");
  fs.mkdirSync(workspace); const file=path.join(workspace,"value.txt");
  fs.writeFileSync(file,"SIDE_SCOPED_CONTENT");
  const outside=path.join(f.root,"untargeted-value.txt");
  fs.writeFileSync(outside,"SIDE_OUTSIDE_SECRET");
  const sibling={id:"sibling",mode:"chat",modelProfileId:"luna",messages:[{id:"sibling-u",role:"user",content:"SIDE_SIBLING_SECRET",at:1}]};
  f.sessions.set(sibling.id,sibling);
  const id = "private-work-" + randomBytes(6).toString("hex");
  const initialProfile=f.settings.modelProfiles![0];
  if(switchModel)f.settings.modelProfiles!.push({...initialProfile,id:"side-alt",model:"side-alternate-model"});
  const doc = new AbortController(), scope = {};
  const binding = {workspaceRoot:workspace,bindingId:"authorized",displayName:"workspace",boundAt:1};
  const activation=vi.fn();
  const owner=createSideChatOwner({
    onModelActivated:activation,
    targets:f.targets,getChatWindow:()=>({webContents:f.sender as never,isDestroyed:()=>false}),
    readParent:()=>({id:"session-a",mode:"code",modelProfileId:"luna",scope,selectionRevision:0}),
    readParentWorkspace:()=>({bindingId:binding.bindingId,root:workspace,current:()=>!doc.signal.aborted}),
    saveSideModel:(sideId,profileId)=>{
      if(sideId!==id||!f.sessions.get(id))return false;
      f.sessions.get(id).modelProfileId=profileId;
      return true;
    },
    parentFileAccessLevel:()=>"read-only",getDocumentSignal:(_caller,key)=>key==="page-key"?doc.signal:undefined,
    createTemporary:modelProfileId=>{
      ephemeralConversations.mark(id);marked.push(id);
      const session={id,mode:"chat" as const,temporary:true as const,modelProfileId,messages:[]};
      f.sessions.set(id,session);return session;
    },acquireModelLease:()=>({signal:new AbortController().signal,release(){}}),
    onRevoked(){}, onParentAuthorityChanged:()=>()=>{},
  });
  const forbidden=vi.fn(()=>{throw Error("SIDE_MUST_NOT_CONSULT_ORDINARY_CONTEXT")});
  const runtime=createAgentRuntime({
    loadModelSettings:()=>f.settings, loadGeneralSettings:()=>({}),loadUserProfile:forbidden,
    toolRegistry, skillRegistry:{getEnabled:forbidden,getEnabledForMode:forbidden,getBody:forbidden},
    getStickerEmbeddingIndex:forbidden,getEmbeddingProvider:forbidden,socialContextScheduler:{schedule:forbidden},
    chatsStore:{getSessionKind:forbidden,getWorkspaceBinding:forbidden,
      captureWorkspaceBindingForRun:(parent:string,mode:string)=>parent==="session-a"&&mode==="code"?
        {binding,directoryCurrent:()=>!doc.signal.aborted,observedDirectoryKey:()=>true}:null},
    socialAtomStore:{listActive:forbidden},buildPluginPromptContext:forbidden,collectTurnPluginContext:forbidden,
    publishPluginHostEvent:forbidden,publishToolFinished:forbidden,
    defaultMemory:{openRun:f.memory.openRun,prepareBackgroundRun:forbidden},
  } as unknown as import("../runtime/agent-runtime").AgentRuntimeDeps);
  const lease=owner.open(f.event,"session-a","page-key"),runId="side-run-"+randomBytes(8).toString("hex");
  const userTurnId="side-user",assistantTurnId="side-answer";
  const text="Read the value in the assigned directory.";
  f.sessions.get(id).messages.push({id:userTurnId,role:"user",content:text,at:Date.now()});
  await f.store.append(id,{id:userTurnId,kind:"user",turnId:userTurnId,revision:1,payload:{text}});
  const grant=f.memory.authorizeSideRun(lease);
  let rounds=0;
  try {
    const built=await runtime.buildOptions({sessionId:id,mode:"chat",executionMode:"chat",modelProfileId:"luna",
      userTurnId,assistantTurnId,workspaceBindingSessionId:null,useTranscriptContext:true,messages:[]},{sideChat:lease});
    expect(built.options).toMatchObject({conversationId:id,conversationMode:"code",executionMode:"work",
      resolvedWorkspaceRoot:workspace,allowDelegation:false,approvals:"prompt"});
    expect(built.options.tools?.some(tool=>tool.id==="read_file")).toBe(true);
    expect(built.options.tools?.some(tool=>tool.id==="run_shell"||tool.pluginMeta)).toBe(false);
    f.respond(async(request)=>{
      const n=++rounds,body=await request!.json();
      if(n>(switchModel?3:2))throw Error("Unexpected extra request");
      expect(body.model).toBe(n===1||!switchModel?initialProfile.model:"side-alternate-model");
      if(n===1){
        expect(activation).not.toHaveBeenCalled();
        if(switchModel)owner.queue(lease,{modelProfileId:"side-alt"});
      }else if(switchModel)expect(activation).toHaveBeenCalledExactlyOnceWith(lease,runId,"side-alt");
      else expect(activation).not.toHaveBeenCalled();
      if(n===1&&scenario==="revoked")doc.abort();
      if(n===2&&switchModel){
        expect(JSON.stringify(body)).not.toContain("SIDE_SCOPED_CONTENT");
        expect(JSON.stringify(body)).not.toContain("side-read");
        expect(JSON.stringify(body)).toContain(text);
      }
      const shouldRead=n===1||(n===2&&switchModel);
      const message=shouldRead?{role:"assistant",tool_calls:[{index:0,id:n===1?"side-read":"fresh-provider-read",type:"function",function:{name:"read_file",arguments:JSON.stringify({path:scenario==="outside"||scenario==="switch-denied"&&n===2?outside:file})}}]}
        :{role:"assistant",content:"Read complete"};
      const reason=shouldRead?"tool_calls":"stop";
      if(!body.stream)return Response.json({choices:[{index:0,message,finish_reason:reason}]});
      return new Response([{choices:[{index:0,delta:message,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:reason}]}]
        .map(event=>"data: "+JSON.stringify(event)+"\n\n").join("")+"data: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
    });
    const agent=new FireflyAgent({threadId:id,description:"synthetic workspace side"});
    const execution = new Promise<void>((resolve,reject)=>agent.runWithEvents({...built.options,runId,signal:grant.signal,
      transcriptSink:createTranscriptSink({store:f.store,conversationId:id,runId,assistantTurnId})
    }).subscribe({error:reject,complete:resolve}));
    if(scenario==="revoked"){
      await execution.catch(()=>undefined);
      expect(rounds).toBe(1);expect(lease.current()).toBe(false);
      expect(JSON.stringify(f.sent)).not.toContain("SIDE_SCOPED_CONTENT");
      expect(JSON.stringify(f.sent)).not.toContain("SIDE_SIBLING_SECRET");
      expect(f.sessions.get("session-a").messages).toEqual([]);
      return;
    }
    await execution;
    expect(agent.lastResult?.terminal).toMatchObject({status:"success"});
    expect(rounds).toBe(switchModel?3:2);
    if(switchModel){
      if(scenario==="switch-denied"){
        const reply=JSON.parse(f.sent.at(-1)!).messages.find((m:{tool_call_id?:string})=>m.tool_call_id==="fresh-provider-read");
        expect(reply?.content).toBe("[PERMISSION_DENIED: Tool was not executed. Do not retry this request.]");
        expect(f.sent.at(-1)).not.toMatch(/SIDE_SCOPED_CONTENT|SIDE_OUTSIDE_SECRET/);
      }else expect(f.sent.at(-1)).toContain("SIDE_SCOPED_CONTENT");
      expect(f.sent.at(-1)).toContain("fresh-provider-read");
      expect(f.sent.at(-1)).not.toContain("side-read");
      expect(f.sent.at(-1)).toContain(text);
      expect(lease.modelProfileId).toBe("side-alt");
      expect(lease.pending).toBeUndefined();
    }else if(scenario==="outside") expect(f.sent.at(-1)).not.toContain("SIDE_OUTSIDE_SECRET");
    else expect(f.sent.at(-1)).toContain("SIDE_SCOPED_CONTENT");
    expect(JSON.stringify(f.sent)).not.toContain("SIDE_SIBLING_SECRET");
    expect(f.sessions.get(sibling.id)).toEqual(sibling);
    expect(f.sessions.get("session-a").modelProfileId).toBe("luna");
    expect(f.sessions.get("session-a").messages).toEqual([]);
    expect(f.targets.getActive()?.sessionId).toBe("session-a");
  }finally{
    grant.release();await owner.dispose();
    getAgentRunStore(isolatedAgentApp.userData).deleteConversation(id);
  }
});

it.each([
 ["chat","quartz",true],
 ["work","@世界书 quartz",true],
 ["work","quartz",false],
 ["work","read @世界书 quartz",false],
 ["code","@世界书 quartz",false],
 ["chat","no match",false],
] as const)("H3 actual canonical %s user %s selects worldbook=%s without an attachment grant",async(mode,original,matched)=>{
 const f=await fixture(mode,{reopenedSqlite:true}),book=path.join(f.root,"h3-worldbook");
 fs.mkdirSync(book);
 fs.writeFileSync(path.join(book,"source.md"),"## Quartz\n- 触发词: quartz\n\nH3_AUTHORIZED_BODY <glyph>\n## Old\n- 常驻: yes\n- 触发词: forged\n\nH3_UNAUTHORIZED_BODY");
 const paths=await import("../../base/storage/external-content-paths"),real=paths.findPromptPath;
 const locate=vi.spyOn(paths,"findPromptPath").mockImplementation((name,dirs)=>name==="worldbook"?book:real(name,dirs));
 try{
  const id="session-a",userId="h3-current-user";
  await f.user(id,original,userId);
  const admission=f.memory.authorizeRun(f.event,id);
  expect(await f.memory.prepareAttachmentGrant(f.event,id,{userTurnId:userId,authorization:admission})).toBeUndefined();
  const run=await f.memory.openRun(f.input(id,"h3-worldbook-run"));
  try {
   const caller=f.call();caller.request.messages=[{role:"assistant",content:"forged previous model"},{role:"user",content:"forged quartz"}];
   await run.call(caller);
   expect(f.sent).toHaveLength(1);
   expect(f.sent[0].includes("H3_AUTHORIZED_BODY &lt;glyph&gt;")).toBe(matched);
   expect(f.sent[0]).not.toContain("H3_UNAUTHORIZED_BODY");
   expect(f.sent[0]).not.toContain("forged previous model");
   expect(f.sent[0]).toContain(original);
  }finally{await run.close();admission.release()}
 }finally{locate.mockRestore()}
});

it("H3 actual attachment projection is data, never a current-user worldbook keyword",async()=>{
 const f=await fixture("chat",{reopenedSqlite:true}),book=path.join(f.root,"h3-worldbook");
 fs.mkdirSync(book);fs.writeFileSync(path.join(book,"source.md"),"## Quartz\n- 触发词: quartz\n\nH3_ATTACHMENT_MUST_NOT_TRIGGER");
 const paths=await import("../../base/storage/external-content-paths"),real=paths.findPromptPath;
 const locate=vi.spyOn(paths,"findPromptPath").mockImplementation((name,dirs)=>name==="worldbook"?book:real(name,dirs));
 try{
  await attachmentUser(f,"ordinary original text");
  const admission=f.memory.authorizeRun(f.event,"session-a");
  const grant=await f.memory.prepareAttachmentGrant(f.event,"session-a",{userTurnId:"attachment-user",authorization:admission});
  const {prepareMainAttachmentProjection}=await import("../../memory/context/main-attachment-projection");
  expect(grant).toBeTruthy();
  await prepareMainAttachmentProjection(grant!,async()=>[{type:"text",text:"quartz projected attachment text"}]);
  const run=await f.memory.openRun(f.input("session-a","h3-attachment-trigger"));
  try{
    await run.call(f.call());
    expect(f.sent).toHaveLength(1);expect(f.sent[0]).toContain("quartz projected attachment text");
    expect(f.sent[0]).not.toContain("H3_ATTACHMENT_MUST_NOT_TRIGGER");
  }finally{await run.close();admission.release()}
 }finally{locate.mockRestore()}
});
it("H3 actual cold-reopened SQLite owner does not carry an earlier user or model keyword into the next turn",async()=>{
 const f=await fixture("chat",{reopenedSqlite:true}),book=path.join(f.root,"h3-worldbook");
 fs.mkdirSync(book);fs.writeFileSync(path.join(book,"source.md"),"## Quartz\n- 触发词: quartz\n\nH3_ONLY_CURRENT_BOOK");
 const paths=await import("../../base/storage/external-content-paths"),real=paths.findPromptPath;
 const locate=vi.spyOn(paths,"findPromptPath").mockImplementation((name,dirs)=>name==="worldbook"?book:real(name,dirs));
 try{
   const turn=async(i:number,text:string)=>{
    await f.user("session-a",text,"h3-reopen-user-"+i);
    const admission=f.memory.authorizeRun(f.event,"session-a"),input=f.input("session-a","h3-reopen-run-"+i);
    const run=await f.memory.openRun(input);
    try{const r=await run.call(f.call());await run.bindSink(input.transcriptSink!).appendAssistant({message:{role:"assistant",content:r.text}})}
    finally{await run.close();admission.release()}
   };
   await turn(0,"quartz");expect(f.sent[0]).toContain("H3_ONLY_CURRENT_BOOK");
   await f.reopenPhysicalOwners();f.select();
   await turn(1,"unrelated question");expect(f.sent[1]).toContain("quartz");expect(f.sent[1]).not.toContain("H3_ONLY_CURRENT_BOOK");
   await turn(2,"quartz again");expect(f.sent[2]).toContain("H3_ONLY_CURRENT_BOOK");
 }finally{locate.mockRestore()}
});

it("H3 actual Work worldbook retires the original same-root binding during a real request, a fresh run may use the new binding",async()=>{
 const f=await fixture("work",{reopenedSqlite:true}),book=path.join(f.root,"h3-worldbook"),workspace=path.join(f.root,"h3-workspace");
 fs.mkdirSync(book);fs.mkdirSync(workspace);
 fs.writeFileSync(path.join(book,"source.md"),"## Quartz\n- 触发词: quartz\n\nH3_BINDING_BOOK");
 const paths=await import("../../base/storage/external-content-paths"),real=paths.findPromptPath;
 const locate=vi.spyOn(paths,"findPromptPath").mockImplementation((name,dirs)=>name==="worldbook"?book:real(name,dirs));
 const {createWorkspaceBindingOwner}=await import("../../features/sessions/workspace-binding-owner");
 const {selectFixtureWorkspace,captureFixtureWorkspace}=await import("../../features/sessions/retrieval-fixture-grants.test-support");
 const owner=createWorkspaceBindingOwner(),id="session-a",root=fs.realpathSync.native(workspace),session=f.sessions.get(id);
 owner.created(id,"work",false);
 const bind=()=>{session.workspaceBinding=selectFixtureWorkspace(owner,id,root,Date.now(),"Synthetic workspace");};
 try{
  bind();const original=captureFixtureWorkspace(owner,id,"work")!;
  await f.user(id,"@世界书 quartz","h3-bound-user");
  const admission=f.memory.authorizeRun(f.event,id);
  const first=await f.memory.openRun({...f.input(id,"h3-bound-stale"),workspaceAuthority:original});
  try{
   f.respond(async()=>{
     if(f.sent.length===1){
      expect(f.sent[0]).toContain("H3_BINDING_BOOK");bind();bind();expect(original.directoryCurrent()).toBe(false);
      return new Response("synthetic temporary provider failure",{status:503,headers:{"Retry-After":"0"}});
     }
     return Response.json({choices:[{message:{role:"assistant",content:"synthetic answer"},finish_reason:"stop"}]});
   });
   await expect(first.call(f.call())).rejects.toThrow();
   expect(f.sent).toHaveLength(1);expect(f.sent[0]).toContain("H3_BINDING_BOOK");
   expect(first.getEvidenceUse?.()?.wireRequests).toBe(1);
   expect(original.directoryCurrent()).toBe(false);
  }finally{await first.close();admission.release()}
  const current=captureFixtureWorkspace(owner,id,"work")!;
  expect(current.directoryCurrent()).toBe(true);expect(current.binding.bindingId).not.toBe(original.binding.bindingId);
  f.respond(async()=>Response.json({choices:[{message:{role:"assistant",content:"synthetic answer"},finish_reason:"stop"}]}));
  await f.user(id,"@世界书 quartz","h3-bound-user-fresh");
  const renewed=f.memory.authorizeRun(f.event,id),second=await f.memory.openRun({...f.input(id,"h3-bound-fresh"),workspaceAuthority:current});
  try{await second.call(f.call());expect(f.sent).toHaveLength(2);expect(f.sent[1]).toContain("H3_BINDING_BOOK");expect(original.directoryCurrent()).toBe(false)}
  finally{await second.close();renewed.release()}
 }finally{owner.dispose();locate.mockRestore()}
});

it.each([0,1,2])("H3 context receipt counts %i actual SDK wires, not planned/denied work",async(wires)=>{
 const f=await fixture("chat",{reopenedSqlite:true}),book=path.join(f.root,"h3-metadata-book");
 fs.mkdirSync(book);fs.writeFileSync(path.join(book,"source.md"),"## Quartz\n- 触发词: quartz\n\nH3_PRIVATE_METADATA_CANARY <quoted>");
 const paths=await import("../../base/storage/external-content-paths"),real=paths.findPromptPath;
 const locate=vi.spyOn(paths,"findPromptPath").mockImplementation((name,dirs)=>name==="worldbook"?book:real(name,dirs));
 const {countLocalTokens}=await import("../../model/prompt/local-token-count");
 try{
  const id="session-a";await f.user(id,"quartz","h3-metadata-user");
  const admission=f.memory.authorizeRun(f.event,id),run=await f.memory.openRun(f.input(id,"h3-metadata-run"));
  try{
   expect(run.getEvidenceUse?.()).toBeUndefined();
   f.respond(async()=>wires===2&&f.sent.length===1?new Response("synthetic transient",{status:503,headers:{"Retry-After":"0"}}):Response.json({choices:[{message:{role:"assistant",content:"synthetic answer"},finish_reason:"stop"}]}));
   if(wires===0){
    const c=new AbortController();c.abort();await expect(run.call({...f.call(),signal:c.signal})).rejects.toThrow();
    expect(f.sent).toHaveLength(0);expect(run.getEvidenceUse?.()).toBeUndefined();return;
   }
   await run.call(f.call());expect(f.sent).toHaveLength(wires);
   const frames=f.sent.map(x=>JSON.parse(x).messages.find((m:any)=>typeof m.content==="string"&&m.content.includes("H3_PRIVATE_METADATA_CANARY")).content as string);
   const evidence=run.getEvidenceUse?.();
   expect(evidence).toEqual({wireRequests:wires,sources:[{source:"worldbook",utf8Bytes:frames.reduce((n,x)=>n+Buffer.byteLength(x),0),localTokens:frames.reduce((n,x)=>n+countLocalTokens(x),0),entries:wires,status:"complete"}]});
   expect(JSON.stringify(evidence)).not.toContain("H3_PRIVATE_METADATA_CANARY");expect(JSON.stringify(evidence)).not.toContain(book);
   expect(f.sent.join("")).not.toMatch(/"utf8Bytes"|"localTokens"|"wireRequests"/);
  }finally{await run.close();admission.release()}
 }finally{locate.mockRestore()}
});

it.each(["exhausted","not-sent","revoked"] as const)("H3 actual pure Chat terminal evidence failure %s reflects only the still-live physical requests",async(kind)=>{
 const f=await fixture("chat",{reopenedSqlite:true});
 const {runChatLoop}=await import("../runtime/chat-loop");
 await f.user("session-a","plain synthetic user","h3-failure-user");
 const admission=f.memory.authorizeRun(f.event,"session-a"),input=f.input("session-a","h3-failed-chat");
 if(kind==="not-sent")input.prepareRunEvidence=async()=>{throw Error("MEMORY_ATTACHMENT_DENIED")};
 const run=await f.memory.openRun(input),usage:import("../../../shared/context-usage").ContextUsageSnapshot[]=[];
 try{
  f.respond(async()=>{
   if(kind==="revoked")admission.release();
   return new Response("synthetic unavailable",{status:503,headers:{"Retry-After":"0"}});
  });
  await expect(runChatLoop({adapter:getAdapterForConfig(f.config),settings:f.settings,mode:"chat",messages:input.messages,
    soulSystemBaseContent:"synthetic stable persona",memoryRun:run,timeoutMs:5000,
    onEvent:event=>{if(event.type==="context_usage")usage.push(event.contextUsage)}
  })).rejects.toThrow();
  expect(f.sent).toHaveLength(kind==="exhausted"?3:kind==="revoked"?1:0);
  if(kind==="revoked"){expect(usage.map(s=>s.phase)).toEqual(["preRequest"]);expect(run.getEvidenceUse?.()).toBeUndefined()}
  else{
   expect(usage.map(s=>s.phase)).toEqual(["preRequest","terminal"]);
   expect(usage.at(-1)?.evidenceDelivery).toEqual({wireRequests:kind==="exhausted"?3:0,sources:[]});
  }
 }finally{await run.close();admission.release()}
});

it.each(["chat","work","code"] as const)("uses existing consent at the actual %s desktop user-source entrance",async mode=>{
 const f=await fixture(mode,{localAuto:true,reopenedSqlite:true});
 const run=await finishTurn(f,"I use PowerShell");
 try{
  await f.memory.onTurnSucceeded({sessionId:"session-a",runId:"run-a"});
  const panel=await f.memory.settingsHost.getState(f.settingsEvent);
  expect(panel.facts).toEqual([]);
  expect(panel.candidates).toMatchObject([{attribute:"shell",reason:"confirmation-required"}]);
  expect(f.commands.filter(c=>c.kind==="naturalJob"&&c.body.operation==="dispatch")).toHaveLength(0);
 }finally{await run.close()}
});
it.each(["work","code"] as const)("settles the durable local personal preference queue in %s without exposing assistant text",async mode=>{
 const f=await fixture(mode,{localAuto:true,reopenedSqlite:true}),text="I always prefer English for our chats";
 const run=await finishTurn(f,text);const before=f.sent.length;
 try{
  await f.memory.onTurnSucceeded({sessionId:"session-a",runId:"run-a"});
  const capture=f.commands.find(c=>c.kind==="naturalJob"&&c.body.operation==="capture");
  expect(capture?.body.capture.workspaceContext).toMatch(new RegExp("^"+mode+"-[a-f0-9]{64}$"));
  expect(f.sent.length-before).toBe(1);
  expect(f.sent.at(-1)).toContain(text);
 }finally{await run.close()}
});

it.each(["chat","work","code"] as const)("handles explicit remember at authenticated %s append and never enqueues that command",async mode=>{
 const f=await fixture(mode,{localAuto:true,reopenedSqlite:true});
 await f.user("session-a","Remember: I prefer English","explicit-source");
 const saved=await f.memory.settingsHost.getState(f.settingsEvent);
 expect(saved.facts).toMatchObject([{revision:1}]);expect(saved.candidates).toEqual([]);
 const admission=f.memory.authorizeRun(f.event,"session-a"),run=await f.memory.openRun(f.input("session-a","explicit-test"));
 try{
  await run.call(f.call());expect(f.sent.at(-1)).toContain("MEMORY_COMMAND_RECORDED");
  expect(f.commands.filter(c=>c.kind==="naturalJob"&&["capture","dispatch"].includes(c.body.operation))).toHaveLength(0);
  expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toHaveLength(1);
 }finally{await run.close();admission.release()}
});
it.each(["chat","work","code"] as const)("settles a successful explicit forget locally in %s, then continues without the old value",async mode=>{
 const f=await fixture(mode,{reopenedSqlite:true}),id="session-a";
 const {FireflyAgent}=await import("../runtime/firefly-agent");
 await f.user(id,"Remember: I prefer English","remember-lang");
 const firstAdmission=f.memory.authorizeRun(f.event,id),firstInput=f.input(id,"remember-lang-run"),first=await f.memory.openRun(firstInput);
 try{
  await first.call(f.call());
  expect(f.sent.at(-1)).toContain("MEMORY_COMMAND_RECORDED");
  await first.bindSink(firstInput.transcriptSink!).appendAssistant({message:{role:"assistant",content:"preference remembered in English"}});
 }finally{await first.close();firstAdmission.release();}
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toMatchObject([{attribute:"language"}]);

 const reply=mode==="chat"?"已忘记这项长期记忆。":"I've forgotten that long-term memory.";
 await f.user(id,mode==="chat"?"忘记回复语言":"Forget my reply language","forget-lang");
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]);
 const forgetAdmission=f.memory.authorizeRun(f.event,id),sentBefore=f.sent.length;
 const agent=new FireflyAgent({threadId:"forget-local-"+mode}),events:any[]=[];
 try{
  await new Promise<void>((resolve,reject)=>agent.runWithEvents({...f.input(id,"forget-lang-run"),executionMode:mode==="chat"?"chat":"work",
    tools:[],openMemoryRun:current=>f.memory.openRun(current)}).subscribe({next:event=>events.push(event),error:reject,complete:resolve}));
  expect(agent.lastResult).toMatchObject({reply,toolResults:[],localSettlement:"memory-forget",terminal:{status:"success"}});
  expect(f.sent).toHaveLength(sentBefore);
  expect(events).toContainEqual(expect.objectContaining({type:"TEXT_MESSAGE_CONTENT",delta:reply}));
  expect(events).toContainEqual(expect.objectContaining({type:"RUN_FINISHED",result:expect.objectContaining({status:"success"})}));
  expect((await f.store.read(id)).entries).toContainEqual(expect.objectContaining({kind:"assistant",runId:"forget-lang-run",
    payload:{role:"assistant",content:reply}}));
  const beforeCleanup=f.commands.length;
  await f.memory.onTurnSucceeded({sessionId:id,runId:"forget-lang-run",localSettlement:"memory-forget"});
  // This completion clears local bookkeeping, but must not wake/recover another learner.
  expect(f.commands.slice(beforeCleanup)).toEqual([]);
  expect(f.sent).toHaveLength(sentBefore);
 }finally{forgetAdmission.release();}
 await f.user(id,"Continue with a new topic","after-forget-lang");
 const laterAdmission=f.memory.authorizeRun(f.event,id),later=await f.memory.openRun(f.input(id,"after-forget-lang-run"));
 try{
  await expect(later.call(f.call())).resolves.toMatchObject({text:"synthetic answer"});
  expect(f.sent).toHaveLength(sentBefore+1);
  expect(f.sent.at(-1)).toContain("Continue with a new topic");
  expect(f.sent.at(-1)).not.toContain("English");
  expect((await f.store.read(id)).entries).toContainEqual(expect.objectContaining({kind:"user",turnId:"remember-lang",
    payload:{text:"Remember: I prefer English"}}));
 }finally{await later.close();laterAdmission.release();}
});

it("does not publish a local forget confirmation if the original run is revoked",async()=>{
 const f=await fixture("chat",{reopenedSqlite:true}),id="session-a";
 await f.user(id,"Remember: I prefer English","remember-before-revoke");
 await f.user(id,"Forget my reply language","forget-before-revoke");
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]);
 const admission=f.memory.authorizeRun(f.event,id),run=await f.memory.openRun(f.input(id,"revoked-forget"));
 try{
  admission.release();
  await expect(run.settleExplicitForget?.()).rejects.toThrow();
  expect(f.sent).toEqual([]);
  expect((await f.store.read(id)).entries.filter(e=>e.kind==="assistant")).toEqual([]);
 }finally{await run.close();admission.release();}
});

it("never uses a successful forget receipt for a different authenticated turn",async()=>{
 const f=await fixture("chat",{reopenedSqlite:true}),id="session-a";
 await f.user(id,"Remember: I prefer English","remember-before-race");
 await f.user(id,"Forget my reply language","forget-before-race");
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]);
 await f.user(id,"Continue with something else","different-user");
 const admission=f.memory.authorizeRun(f.event,id),run=await f.memory.openRun(f.input(id,"different-run"));
 try{
  expect(await run.settleExplicitForget?.()).toBeUndefined();
  expect(f.sent).toEqual([]);
  await expect(run.call(f.call())).resolves.toMatchObject({text:"synthetic answer"});
  expect(f.sent.at(-1)).not.toContain("English");
  expect(f.sent.at(-1)).toContain("Continue with something else");
 }finally{await run.close();admission.release();}
});

it("retains unrelated native origins on a real Chat replace-tail and canonical no-attachment revision",async()=>{
 const f=await fixture("chat",{trustedHistory:true}),a=f.createTrusted("chat"),b=f.createTrusted("chat");
 const {prepareTranscriptDispatch}=await import("../../conversation/transcript/conversation-transcript-coordinator");
 const {historyOriginEvent}=await import("../../memory/history/history-origins");
 f.select(a);await f.user(a,"Earlier independent note","keep-original");await primeHistory(f,a);
 f.select(b);await f.user(b,"Unrelated session note","other-original");await primeHistory(f,b);
 f.select(a);await f.user(a,"Original editable note","edit-original");await primeHistory(f,a);
 const original=(await f.store.read(a)).entries.find(e=>e.turnId==="edit-original")!;
 const earlier=(await f.store.read(a)).entries.find(e=>e.turnId==="keep-original")!;
 const other=(await f.store.read(b)).entries.find(e=>e.turnId==="other-original")!;
 const eventStatus=(sessionId:string,entry:import("../../conversation/transcript/conversation-transcript-types").TranscriptEntry)=>
   f.repo.historyCommand({kind:"originStatus",scopeKey:MEMORY_SCOPE,body:{actorKey:MEMORY_ACTOR,providerId:"desktop-chat-user-v1",sessionId,event:historyOriginEvent(entry)}});
 expect(eventStatus(a,original)).toEqual({valid:true});
 expect(eventStatus(a,earlier)).toEqual({valid:true});
 expect(eventStatus(b,other)).toEqual({valid:true});
 const session=f.getSession(a),last=session.messages.findIndex((m:any)=>m.id==="edit-original"),text="Revised editable note";
 const replacement={...session.messages[last],content:text};
 expect(await f.invoke(IPC.CHATS_REPLACE_TAIL,{id:a,startIndex:last,messages:[replacement,{id:"assistant-edit-run",role:"model",content:"",answersUserMessageId:"edit-original",at:2000}]})).toMatchObject({id:a});
 const admission=f.memory.authorizeRun(f.event,a);
 try{
  const dispatch={store:f.store,session:f.getSession(a),userTurnId:"edit-original",assistantTurnId:"assistant-edit-run",runId:"edit-run",forceUserContent:true,
    rewind:{anchorUserTurnId:"edit-original",disposition:"replace_user" as const}};
  await prepareTranscriptDispatch(dispatch);
  await f.memory.afterTranscript(a,{userTurnId:"edit-original",transcriptRewind:{disposition:"replace_user"}});
  const entries=(await f.store.read(a)).entries,rewind=entries.find(e=>e.kind==="turn_rewind"&&e.turnId==="edit-original")!;
  expect(rewind).toMatchObject({kind:"turn_rewind",revision:2,payload:{anchorUserTurnId:"edit-original",disposition:"replace_user",reason:"edit",replacementUser:{text}}});
  expect(rewind.kind==="turn_rewind"&&rewind.payload.replacementUser?.attachments).toBeUndefined();
  const retired=f.historyCommands.filter(c=>c.kind==="retireOrigins"&&c.body.sessionId===a);
  expect(retired.at(-1)?.body.entry).toEqual({kind:"turn_rewind",payload:{anchorUserTurnId:"edit-original",disposition:"replace_user"}});
  expect(eventStatus(a,original)).toEqual({valid:false});
  expect(eventStatus(a,earlier)).toEqual({valid:true});
  expect(eventStatus(b,other)).toEqual({valid:true});
  const run=await f.memory.openRun(f.input(a,"edit-run"));
  try{
   await expect(run.call(f.call())).resolves.toMatchObject({text:"synthetic answer"});
   expect(f.sent.at(-1)).toContain(text);
   expect(f.sent.at(-1)).not.toContain("Original editable note");
  }finally{await run.close();}
 }finally{admission.release();}
});

it.each(["retain","remove"] as const)("retires only the edited origin and preserves canonical %s attachment data in actual transcript dispatch",async keep=>{
 const f=await fixture("chat",{reopenedSqlite:true}),id="session-a";
 const {message,attachment}=await attachmentUser(f,"Original synthetic attachment question");
 const {prepareTranscriptDispatch}=await import("../../conversation/transcript/conversation-transcript-coordinator");
 const {prepareMainAttachmentProjection,readMainAttachmentGrant}=await import("../../memory/context/main-attachment-projection");
 const firstAdmission=f.memory.authorizeRun(f.event,id);
 try{
  const oldGrant=await f.memory.prepareAttachmentGrant(f.event,id,{userTurnId:message.id});
  expect(readMainAttachmentGrant(oldGrant!)).toMatchObject({userRevision:1,userText:message.content});
  const replacement={...message,content:"Revised synthetic attachment question",attachments:keep==="retain"?[attachment]:undefined};
  await f.memory.mutate(f.event,id,[message.id],()=>{f.sessions.get(id).messages=[replacement,{id:"assistant-attachment-edit",role:"model",content:"",answersUserMessageId:message.id,at:2000}];return true});
  expect(()=>readMainAttachmentGrant(oldGrant!)).toThrow(/MEMORY_/);
 }finally{firstAdmission.release();}
 const admission=f.memory.authorizeRun(f.event,id);
 try{
  await prepareTranscriptDispatch({store:f.store,session:f.getSession(id),userTurnId:message.id,assistantTurnId:"assistant-attachment-edit",runId:"attachment-edit",
    forceUserContent:true,rewind:{anchorUserTurnId:message.id,disposition:"replace_user"}});
  await f.memory.afterTranscript(id,{userTurnId:message.id,transcriptRewind:{disposition:"replace_user"}});
  const entry=(await f.store.read(id)).entries.find(e=>e.kind==="turn_rewind")!;
  expect(entry).toMatchObject({kind:"turn_rewind",revision:2,payload:{replacementUser:{text:"Revised synthetic attachment question"}}});
  if(entry.kind!=="turn_rewind")throw Error("missing rewind");
  const expected=keep==="retain"?[{kind:"image",name:attachment.name,filePath:attachment.filePath,mime:attachment.mime}]:undefined;
  expect(entry.payload.replacementUser?.attachments).toEqual(expected);
  expect(f.historyCommands.filter(c=>c.kind==="retireOrigins").at(-1)?.body.entry).toEqual({kind:"turn_rewind",payload:{anchorUserTurnId:message.id,disposition:"replace_user"}});
  const grant=await f.memory.prepareAttachmentGrant(f.event,id,{userTurnId:message.id});
  if(keep==="retain"){
   expect(readMainAttachmentGrant(grant!)).toMatchObject({userRevision:2,userText:"Revised synthetic attachment question"});
   await prepareMainAttachmentProjection(grant!,async()=>[{type:"text",text:"synthetic attachment projection"}]);
  }else expect(grant).toBeUndefined();
  const run=await f.memory.openRun(f.input(id,"attachment-edit"));
  try{
   await expect(run.call(f.call())).resolves.toMatchObject({text:"synthetic answer"});
   expect(f.sent.at(-1)).toContain("Revised synthetic attachment question");
   expect(f.sent.at(-1)).not.toContain("Original synthetic attachment question");
   expect(f.sent.at(-1)?.includes("synthetic attachment projection")).toBe(keep==="retain");
  }finally{await run.close();}
 }finally{admission.release();}
});

it("holds an ambiguous explicit request and does not treat it as an ordinary preference",async()=>{
 const f=await fixture("code",{localAuto:true,reopenedSqlite:true}),run=await finishTurn(f,"Forget it");
 try{
  await f.memory.onTurnSucceeded({sessionId:"session-a",runId:"run-a"});
  expect(f.sent[0]).toContain("MEMORY_COMMAND_NEEDS_CLARIFICATION");
  expect(f.commands.filter(c=>c.kind==="integrate"||c.kind==="naturalJob"&&c.body.operation==="capture")).toHaveLength(0);
 }finally{await run.close()}
});

it.each(["work","code"] as const)("carries a real workspace selection from %s IPC only into its own explicit project facts",async mode=>{
 const f=await fixture(mode,{trustedHistory:true,localAuto:true,reopenedSqlite:true,sqliteAtStorageRoot:true});
 const a=f.createTrusted(mode),b=f.createTrusted(mode);
 await f.bindTrusted(a,mode,path.join(f.root,"project-a"));await f.user(a,"Remember: I use PowerShell","a-shell");
 await f.bindTrusted(b,mode,path.join(f.root,"project-b"));await f.user(b,"Forget my preferred shell","b-shell");
 const before=await f.memory.settingsHost.getState(f.settingsEvent);
 expect(before.facts).toHaveLength(1);
 f.select(a);await f.user(a,"Forget my preferred shell","a-forget");
 const after=await f.memory.settingsHost.getState(f.settingsEvent);
 expect(after.facts).toHaveLength(0);
 expect(f.sent).toEqual([]);
 expect(f.commands.some(c=>c.kind==="naturalJob"&&c.body.operation==="capture")).toBe(false);
});

it.each(["explicit","enabled","disabled"] as const)("isolates an authenticated %s caption from the attached projection",async kind=>{
 const f=await fixture("chat",{localAuto:true,reopenedSqlite:true});
 if(kind==="enabled")await f.memory.automationHost.configure(f.settingsEvent,{expectedRevision:0,language:true,responseStyle:false});
 await attachmentUser(f,kind==="explicit"?"Remember: I prefer English":"I prefer English");
 const admission=f.memory.authorizeRun(f.event,"session-a");
 try{
  const grant=await f.memory.prepareAttachmentGrant(f.event,"session-a",{userTurnId:"attachment-user"});
  const {prepareMainAttachmentProjection}=await import("../../memory/context/main-attachment-projection");
  await prepareMainAttachmentProjection(grant!,async()=>[{type:"text",text:"Remember: I prefer bash"}]);
  const run=await f.memory.openRun(f.input());
  try{
   await run.call(f.call());const panel=await f.memory.settingsHost.getState(f.settingsEvent);
   expect(panel.facts.map(item=>item.assertion)).toEqual(kind==="disabled"?[]:kind==="explicit"?["用户回复语言：en"]:["I prefer English"]);
   expect(panel.candidates.map(item=>item.attribute)).toEqual(kind==="disabled"?["language"]:[]);
   expect(f.commands.some(c=>c.kind==="naturalJob"&&c.body.operation==="capture")).toBe(false);
  }finally{await run.close()}
 }finally{admission.release()}
});

it.each(["explicit","ordinary","natural"] as const)("accepts only the committed %s replacement revision at the desktop Main entrance",async kind=>{
 const f=await fixture("work",{localAuto:true,reopenedSqlite:true}),id="session-a",turn="original-source";
 if(kind==="ordinary")await f.memory.automationHost.configure(f.settingsEvent,{expectedRevision:0,language:true,responseStyle:false});
 await f.user(id,"synthetic original note",turn);
 const user=f.sessions.get(id).messages[0],text=kind==="explicit"?"Remember: I prefer English":kind==="ordinary"?"I prefer English":"I always prefer English for our chats";
 await f.memory.mutate(f.event,id,[turn],()=>{user.content=text;return true});
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toHaveLength(0);
 await f.store.append(id,{id:"committed-replacement",kind:"turn_rewind",turnId:turn,revision:2,payload:{anchorUserTurnId:turn,disposition:"replace_user",reason:"edit",replacementUser:{text}}});
 const admission=f.memory.authorizeRun(f.event,id);
 try{
  await f.memory.afterTranscript(id,{userTurnId:turn,transcriptRewind:{disposition:"replace_user"}});
  if(kind==="explicit")expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toMatchObject([{assertion:"用户回复语言：en",sourceRef:{binding:{messageId:turn,contentRevision:2}}}]);
  await f.memory.afterTranscript(id,{userTurnId:turn,transcriptRewind:{disposition:"replace_user"}});
  const run=await f.memory.openRun(f.input(id,"replacement-run"));
  try{
   await run.call(f.call());
   const facts=(await f.memory.settingsHost.getState(f.settingsEvent)).facts;
   expect(facts.map(fact=>fact.assertion)).toEqual(kind==="natural"?[]:kind==="explicit"?["用户回复语言：en"]:["I prefer English"]);
   expect(f.commands.filter(c=>c.kind==="naturalJob"&&c.body.operation==="capture").map(c=>c.body.sourceRef.binding.contentRevision)).toEqual(kind==="natural"?[2]:[]);
   expect(f.commands.filter(c=>c.kind==="event"&&c.body.kind==="explicitDirective")).toHaveLength(kind==="explicit"?1:0);
  }finally{await run.close()}
 }finally{admission.release()}
});

it("accepts a same-run explicit user adjustment only after its authenticated canonical commit",async()=>{
 const f=await fixture("work",{reopenedSqlite:true});await f.user("session-a","baseline question");
 const admission=f.memory.authorizeRun(f.event,"session-a"),a=await adjustment(f,{failure:"false"});
 a.queue[0].rawContent=a.queue[0].visibleContent="Remember: I prefer English";
 const input={...f.input(),pollRunAdjustments:a.poller},run=await f.memory.openRun(input);
 try{
  await completeToolRound(f,run,input);await expect(a.poller()).resolves.toMatchObject({delivered:[]});
  expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toHaveLength(0);
  a.recover();await expect(a.poller()).resolves.toMatchObject({delivered:[{id:"adjust-user",rawContent:"Remember: I prefer English"}]});
  expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toMatchObject([{assertion:"用户回复语言：en",sourceRef:{binding:{messageId:"adjust-user"}}}]);
  expect(f.commands.filter(c=>c.kind==="event"&&c.body.kind==="explicitDirective")).toHaveLength(1);
 }finally{await run.close();admission.release()}
});

it("does not recognize a historical replacement without a current authenticated user edit",async()=>{
 const f=await fixture("work",{localAuto:true,reopenedSqlite:true}),id="session-a",turn="original-source",text="Remember: I prefer English";
 await f.user(id,"synthetic original note",turn);
 f.sessions.get(id).messages[0].content=text;
 await f.store.append(id,{id:"historic-replacement",kind:"turn_rewind",turnId:turn,revision:2,payload:{anchorUserTurnId:turn,disposition:"replace_user",reason:"edit",replacementUser:{text}}});
 const admission=f.memory.authorizeRun(f.event,id);
 try{
  await f.memory.afterTranscript(id,{userTurnId:turn,transcriptRewind:{disposition:"replace_user"}});
  const run=await f.memory.openRun(f.input(id,"historic-replacement-run"));
  try{await run.call(f.call());expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toHaveLength(0);
   expect(f.commands.some(c=>c.kind==="event"&&c.body.kind==="explicitDirective"||c.kind==="naturalJob"&&c.body.operation==="capture")).toBe(false);
  }finally{await run.close()}
 }finally{admission.release()}
});

it("keeps a sensitive request pending until an actual Settings confirmation, without copying it into the confirmation event or the next conversation",async()=>{
 const f=await fixture();await f.user("session-a","请记住：我不能吃花生","sensitive-u1");
 const before=await f.memory.settingsHost.getState(f.settingsEvent);
 expect(before.facts).toEqual([]);
 expect(before.candidates).toHaveLength(1);
 const c=before.candidates[0];expect(c).toMatchObject({reason:"sensitive-explicit-confirmation",assertion:"饮食禁忌：花生",reviewState:"ready"});
 expect(c.sourceTitle).toBeUndefined();expect(f.sent).toEqual([]);
 const action={kind:"confirm" as const,id:c.candidateId,expectedRevision:c.revision,contentHash:c.contentHash};
 await expect(f.memory.settingsHost.applyAction(f.settingsEvent,{...action,contentHash:"0".repeat(64)})).rejects.toThrow(exactly("MEMORY_CONFIRMATION_STALE"));
 expect((await f.store.read("memory-settings-user-events-v1")).entries).toHaveLength(0);
 const saved=await f.memory.settingsHost.applyAction(f.settingsEvent,action);
 expect(saved.status).toBe("active");
 const events=(await f.store.read("memory-settings-user-events-v1")).entries;
 expect(events).toHaveLength(1);expect(JSON.stringify(events)).toContain(c.contentHash);expect(JSON.stringify(events)).not.toContain("花生");
 const after=await f.memory.settingsHost.getState(f.settingsEvent);
 expect(after.candidates).toEqual([]);expect(after.facts).toHaveLength(1);
 expect(after.facts[0]).toMatchObject({sensitiveCategory:"dietary-restriction",assertion:"饮食禁忌：花生"});
 expect(after.facts[0].sourceTitle).toBeUndefined();expect(after.facts[0].recall).toBeUndefined();
 // The ordinary model fixture is completely synthetic; another conversation has no sensitive M fact projection.
 f.sessions.set("session-b",{id:"session-b",mode:"chat",messages:[],modelProfileId:"luna"});f.select("session-b");await f.user("session-b","请继续讲解数学","sensitive-u2");
 const admission=f.memory.authorizeRun(f.event,"session-b"),run=await f.memory.openRun(f.input("session-b","sensitive-verify"));
 await run.call(f.call());expect(f.sent).toHaveLength(1);expect(f.sent[0]).not.toContain("花生");await run.close();admission.release();
 expect(await f.memory.settingsHost.applyAction(f.settingsEvent,{kind:"forget",id:saved.factId!,expectedRevision:saved.factRevision!})).toMatchObject({status:"forgotten"});
 expect((await f.memory.settingsHost.getState(f.settingsEvent)).facts).toEqual([]);
});
