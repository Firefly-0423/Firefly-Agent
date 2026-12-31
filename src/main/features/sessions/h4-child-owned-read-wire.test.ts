import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { EventEmitter } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import type { ModelSettings } from "../../model/config/model-settings";

const edge = vi.hoisted(() => ({ profile: "", home: "", window: undefined as any,
  handlers: new Map<string, (e: any, v?: any) => any>(), dialog: vi.fn() }));
vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: (name: string) => {
    if (name === "userData") return edge.profile;
    if (name === "home") return edge.home;
    if (["desktop", "documents", "downloads"].includes(name)) return path.join(edge.home, name);
    throw Error("unconfigured synthetic app path");
  } },
  BrowserWindow: { getAllWindows: () => [edge.window], fromWebContents: (c: unknown) => c === edge.window?.webContents ? edge.window : null },
  dialog: { showOpenDialog: edge.dialog }, shell: { openPath: vi.fn() },
  ipcMain: { handle: (key: string, fn: (e: any, v?: any) => any) => edge.handlers.set(key, fn),
    on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() }
}));

const cases = (["researcher", "coder"] as const).flatMap(role =>
  ([
    ...(["stable", "clear", "rebind", "downgrade", "cancel", "parent-selected", "child-taint"] as const).map(change => ({tool:"read_file" as const,change})),
    ...(["list_dir", "search_text"] as const).flatMap(tool=>(["stable","clear","rebind","downgrade","cancel","parent-selected"] as const).map(change=>({tool,change}))),
    {tool:"search_text" as const,change:"mixed" as const},
    {tool:"list_dir" as const,change:"outside-approved" as const},
    {tool:"read_file" as const,change:"switch-denied" as const},
  ]).map(value => ({role,...value})));
// Keep the original representative matrix and prove every newly-available
// identity uses its own selected-workspace grant and child ID on the SDK wire.
const namedCases = [
  ...["knowledge", "documents-data", "strategy-planning", "coordination-debug"].map(partnerId => ({ role:"researcher" as const, partnerId })),
  ...["architecture", "tooling-skills", "ops-release"].map(partnerId => ({ role:"coder" as const, partnerId })),
].flatMap(value => (["stable", "rebind"] as const).map(change => ({ ...value, tool:"read_file" as const, change })));
it.each([...cases.map(c => ({...c, partnerId: undefined as string | undefined})), ...namedCases, { role:"researcher" as const, partnerId:"knowledge", tool:"read_file" as const, change:"profile-switch" as const }])("shares the selected A read with the real $role/$partnerId child: $tool $change", async ({ role, partnerId, tool, change }) => {
  vi.resetModules();
  edge.handlers.clear();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ff-h4-child-wire-"));
  const folder = (name: string) => { const dir = path.join(base, name); fs.mkdirSync(dir); return dir; };
  const root = folder("A"), profileRoot = folder("profile"), production = folder("unused-production"); edge.home = folder("home");
  for (const name of ["desktop", "documents", "downloads"]) fs.mkdirSync(path.join(edge.home, name));
  const file = path.join(root, "note.txt"), marker = "H4-LIVE-CHILD-" + randomUUID();
  const excluded = "H4-UNSELECTED-" + randomUUID();
  const outside=path.join(folder("B"),"outside.txt");fs.writeFileSync(outside,excluded);
  if(tool==="list_dir")fs.writeFileSync(path.join(root,marker+".txt"),"directory fixture");
  if(change==="outside-approved")fs.writeFileSync(path.join(path.dirname(outside),marker+".txt"),excluded);
  const switching=change==="profile-switch";
  const localTaint = change === "child-taint", nextCall = "child-next", cleanCall = "sibling-read";
  const nextFile = path.join(root,"next.txt"); if(localTaint)fs.writeFileSync(nextFile,excluded);
  const modelSwitch=change==="switch-denied",selected=change==="parent-selected"||modelSwitch;
  if(modelSwitch)fs.writeFileSync(nextFile,"OLD_SECTION_READ");
  fs.writeFileSync(file, selected ? marker+"\n"+excluded : marker);
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", edge.home);
  const query = "Delegate this synthetic multi-part inspection and report completion.";
  const objective = "Inspect the selected workspace note and report completion.";
  const call = "child-read-note", external: string[] = [], cards: string[] = [];
  const childWire: Array<{ read: boolean; anywhere: boolean; denied:boolean; excluded: boolean; tools: string[] }> = [];
  const received: {model:string;authorization:string;body:string}[]=[];
  const cleanup: Array<() => void | Promise<void>> = [];
  const controller = new AbortController(); let validChildProof = false, boundToParent = false, ownedDenial = false;
  let verifyWire = async () => {};let switchProfile = () => {};
  const server = http.createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
    try {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const tools = (body.tools ?? []).map((t: {function: {name: string}}) => t.function.name);
      const msg = body.messages.find((m: {role:string;tool_call_id?:string}) => m.role === "tool" && m.tool_call_id === call);
      const requestText = JSON.stringify(body);
      received.push({model:body.model,authorization:req.headers.authorization??"",body:requestText});
      childWire.push({ denied:msg?.content==="[PERMISSION_DENIED: Tool was not executed. Do not retry this request.]", read: typeof msg?.content === "string" && msg.content.includes(marker), anywhere: requestText.includes(marker), excluded: requestText.includes(excluded), tools });
      if(modelSwitch){
        expect(body.model).toBe(childWire.length===1?"offline-fixture":"offline-second");
        if(childWire.length===1)switchProfile();
        else {
          expect(requestText).not.toMatch(/old-model-call|OLD_SECTION_READ/);
          if(childWire.length===2)expect(requestText).not.toContain("[PERMISSION_DENIED:");
        }
      }
      if (childWire.length > (localTaint?5:(modelSwitch||switching)?3:2)) throw Error("unexpected child request");
      if (childWire.length === (modelSwitch?3:2)) await verifyWire();
      const readId = modelSwitch?(childWire.length===1?"old-model-call":childWire.length===2?call:undefined):childWire.length===1?call:localTaint&&childWire.length===2?nextCall:localTaint&&childWire.length===4?cleanCall:undefined;
      const delta = readId ? { tool_calls: [{ index: 0, id: readId, type: "function",
        function: { name: tool, arguments: JSON.stringify(tool==="list_dir"?{path:change==="outside-approved"?path.dirname(outside):root}:tool==="search_text"?{query:"H4-LIVE-CHILD-",...(change==="mixed"?{paths:[file,outside]}:{})}:{ path: readId===call?file:nextFile }) } }] } : { content: "synthetic completion" };
      const finish_reason = readId ? "tool_calls" : "stop";
      if (body.stream) res.writeHead(200, { "content-type":"text/event-stream" }).end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\ndata: [DONE]\n\n");
      else res.writeHead(200, { "content-type":"application/json" }).end(JSON.stringify({ choices: [{ index: 0, message: {role:"assistant", ...delta}, finish_reason }] }));
    } catch (e) { external.push(String(e)); res.writeHead(400).end("fixture error"); }
  });
  await new Promise<void>((ok, reject) => { server.once("error", reject); server.listen(0,"127.0.0.1",ok); });
  const address = server.address(); if (!address || typeof address === "string") throw Error("no loopback endpoint");
  const origin = "http://127.0.0.1:" + address.port;
  const request = http.request, realFetch = globalThis.fetch;
  const deny = ():never => { external.push("blocked external request"); throw Error("blocked external request"); };
  vi.spyOn(https,"request").mockImplementation(deny);
  vi.spyOn(http,"request").mockImplementation(((...args:any[]) => {
    const x=args[0], dest=typeof x==="string" || x instanceof URL ? new URL(x) : new URL("http://"+(x.hostname??x.host)+":"+x.port);
    if(dest.origin!==origin)return deny(); return Reflect.apply(request,http,args);
  }) as never);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input,init); if (new URL(req.url).origin!==origin) return deny();
    return realFetch(req,{redirect:"error"});
  });
  try {
    const { initializeStorageContext } = await import("../../base/storage/storage-context");
    const { resolveRuntimeProfile } = await import("../../base/identity/runtime-profile");
    edge.profile = initializeStorageContext(resolveRuntimeProfile({ argv:["--firefly-profile=test", "--firefly-isolation-root="+profileRoot], env:{}, isPackaged:false, productionAppData:production })).dataRoot;
    fs.mkdirSync(edge.profile,{recursive:true});
    const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
    const transcript = getConversationTranscriptStore(edge.profile), db=transcript.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:edge.profile});
    cleanup.push(()=>db.close());
    const { openMemoryRepository }=await import("../../memory/database/repository");
    const repo=openMemoryRepository({databasePath:path.join(base,"memory.sqlite"), key:randomBytes(32), clock:Date.now}); cleanup.push(()=>repo.close());
    const contents=Object.assign(new EventEmitter(),{id:37,mainFrame:{},isDestroyed:()=>false,send:vi.fn((channel:string,payload:any)=>{
      if(channel===IPC.PERMISSION_APPROVAL_REQUEST){cards.push(payload.toolId);queueMicrotask(()=>invoke(IPC.PERMISSION_APPROVAL_RESOLVE,{id:payload.id,allowed:change==="outside-approved"}));}
    })}); edge.window={webContents:contents,isDestroyed:()=>false};
    const event={sender:contents,senderFrame:contents.mainFrame};
    const invoke=(key:string,value?:unknown)=>edge.handlers.get(key)!(event,value);
    const store=await import("./chats-store"), {registerChatsIpc}=await import("./chats-ipc");
    const {createWorkspaceBindingOwner}=await import("./workspace-binding-owner");
    const {activeChatTargetRegistry:targets}=await import("../../platform/interaction/active-chat-target");
    const owner=createWorkspaceBindingOwner(); cleanup.push(()=>owner.dispose());
    registerChatsIpc(undefined,{workspaceBindingOwner:owner,getChatContents:()=>contents as unknown as WebContents,isPrimaryModelBusy:()=>false});
    const id=invoke(IPC.CHATS_CREATE,{mode:"work"}).id as string;
    async function select() {
      targets.setActive({sender:contents as unknown as WebContents, mode:"work",sessionId:id,rendererTargetId:"h4-child-fixture"});
      edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[root]});
      const picked=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"work",sessionId:id});
      expect(picked).toMatchObject({ok:true});
      expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:picked.path,selectionRef:picked.selectionRef})).toMatchObject({ok:true});
      return store.getWorkspaceBinding(id)!.bindingId;
    }
    const binding=await select();
    const permission=await import("../../platform/permission/permission"); permission.registerPermissionIpc();
    expect(invoke(IPC.PERMISSION_SET_LEVEL,"per-action")).toMatchObject({ok:true});
    const profile={id:"offline-h4", provider:"OpenRouter", model:"offline-fixture", explicitTransport:"openai" as const, apiKey:"synthetic-only",
      contextWindowTokens:128000, baseUrl:origin+"/v1"};
    const settings={...profile,defaultModelProfileId:profile.id, modelProfiles:[profile,...(modelSwitch?[{...profile,id:"offline-second",model:"offline-second"}]:[])],chatRequestTimeoutSec:10,
      agentModelProfiles:{research:profile.id,coding:profile.id}} as ModelSettings;
    const models=await import("../../model/config/model-settings"); vi.spyOn(models,"loadModelSettings").mockImplementation(()=>settings);
    const {getAgentRunStore}=await import("../../agent/loop/run-store"); const runs=getAgentRunStore(edge.profile);
    const {createMainDefaultMemory}=await import("../../agent/memory-runtime/main-default-memory");
    const memory=createMainDefaultMemory({getChatWindow:()=>edge.window, targets, getSession:store.getSession, getSessionKind:store.getSessionKind,
      getSessionForWorkspaceAccess:store.getSessionForWorkspaceAccess,captureWorkspaceBindingForRun:store.captureWorkspaceBindingForRun,
      getSessionModelSelectionRevision:store.getSessionModelSelectionRevision,listSessionIds:()=>store.listSessions().map(s=>s.id), store:transcript,
      runReader:{get:key=>runs.evidence(key),session:key=>runs.session(key)},settings:()=>settings,
      openBackend:async()=>({transport:{sourceCommand:async c=>repo.sourceCommand(c),contextCommand:async c=>repo.contextCommand(c),
        policyCommand:async c=>repo.policyCommand(c),recallCommand:async c=>repo.recallCommand(c),historyCommand:async c=>repo.historyCommand(c)},
        endpointFactory:async()=>{throw Error("unexpected native history");},close:async()=>{}})});
    cleanup.push(()=>memory.close());
    const {toolRegistry}=await import("../../tooling/registry/tool-registry"); await import("../../agent/tools/fs-tools");
    if(tool==="search_text") (await import("../../agent/tools/search-code-tools")).registerSearchTextTool({native:"off"});
    const {createAgentRuntime}=await import("../../agent/runtime/agent-runtime");
    const host=await import("../../platform/settings/settings-facade");
    const runtime=createAgentRuntime({chatsStore:store,toolRegistry,loadGeneralSettings:host.loadGeneralSettings,loadModelSettings:()=>settings,
      loadUserProfile:()=>({}),skillRegistry:{getEnabled:()=>[],getEnabledForMode:()=>[],getBody:()=>null},
      socialAtomStore:{listActive:()=>[]},socialContextScheduler:{schedule:vi.fn()},getEmbeddingProvider:()=>undefined,getStickerEmbeddingIndex:()=>undefined,
      publishPluginHostEvent:async()=>{},buildPluginPromptContext:async()=>"",defaultMemory:memory} as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
    const runId=randomUUID();
    const scope=store.captureWorkspaceBindingForRun(id,"work")!;
    const {createMainAttachmentProjectionAuthority}=await import("../../memory/context/main-attachment-projection");
    const attachmentOwner=createMainAttachmentProjectionAuthority();cleanup.push(()=>attachmentOwner.close());
    const document={kind:"document" as const,name:"note.txt",filePath:file,readScope:{path:file,name:"note.txt",endLine:1,totalLines:2,partialAccepted:true,
      sha256:createHash("sha256").update(fs.readFileSync(file)).digest("hex")}};
    const attachmentGrant=selected?attachmentOwner.issue({sessionId:id,userTurnId:"fixture-user",userRevision:1,userText:query,
      attachments:[document],signal:controller.signal,assertCurrent(){if(!scope.directoryCurrent()||store.getWorkspaceBinding(id)?.bindingId!==binding)
        throw Error("selection no longer current");}}):undefined;
    const secondProfile={...profile,id:"offline-h4-second",model:"offline-fixture-second",apiKey:"synthetic-second-only"};
    if(switching)settings.modelProfiles.push(secondProfile);
    const {options}=await runtime.buildOptions({sessionId:id,mode:"work",executionMode:"work",userTurnId:"fixture-user",messages:[{role:"user",content:query}]},
      {workspaceAuthority:scope,...(attachmentGrant?{attachmentGrant}:{})});
    if(localTaint){
      const {saveGovernanceSettings}=await import("../../platform/settings/governance-settings");
      expect(saveGovernanceSettings({autoModeClassifierEnabled:true}).autoModeClassifierEnabled).toBe(true);
      const probe=await import("../../agent/governance/inbound-injection-probe"), original=probe.probeInboundToolOutput;
      // Neutral fixture signal at the detector edge; the real child tool round owns the state update.
      vi.spyOn(probe,"probeInboundToolOutput").mockImplementation((body,trust)=>body.includes(marker)&&trust==="untrusted_tool_result"
        ?{tainted:true,severity:"high",signals:["synthetic-child-evidence"]}:original(body,trust));
    }
    const {prepareToolRuntime}=await import("../../agent/runtime/adapter/tool-runtime");
    const tools=prepareToolRuntime({options:{...options,runId,conversationMode:"work",permissionMode:"normal",
      ...((modelSwitch||partnerId)?{isDesktopApprovalCurrent:(sender?:number)=>!controller.signal.aborted && scope.directoryCurrent() &&
        targets.getActive()?.sessionId===id && (sender===undefined || sender===contents.id)}:{})},
      prepared:{threadId:id,runId,systemPrompt:"local parent",vendorConfig:profile,tools:[toolRegistry.getById("read_file")!,toolRegistry.getById("write_file")!,...(tool==="read_file"?[]:[toolRegistry.getById(tool)!])],
        runStore:runs} as Parameters<typeof prepareToolRuntime>[0]["prepared"],signal:controller.signal,sendBaseEvent:()=>{}});
    cleanup.push(()=>tools.quiesceExecution());
    if(tool==="list_dir"&&change==="stable"){
      const {dispatchToolCall}=await import("../../agent/loop/tool-dispatcher");
      const {ExecutionLedger}=await import("../../agent/loop/execution-ledger");
      const mainDirectory=await dispatchToolCall({name:"list_dir",id:"main-directory",arguments:JSON.stringify({path:root})},
        {tools:[toolRegistry.getById("list_dir")!],toolContext:tools.toolContext,checkPermission:tools.checkPermission,executionLedger:new ExecutionLedger(),state:{uncertainEffects:[],todoItems:[]}});
      expect(mainDirectory.outcome,mainDirectory.message).toBe("success");expect(mainDirectory.output).toContain(marker);
      expect(mainDirectory.retrievalCurrent?.()).toBe(true);expect(cards).toEqual([]);
    }
    const {getTaskSessionStore}=await import("../../agent/tasks/task-session-store");
    const sessions=getTaskSessionStore(edge.profile);
    const {getLiveChildControls}=await import("../../agent/tasks/live-child-controls");
    const {resolveChildModelSection}=await import("../../agent/loop/child-model-section");
    switchProfile=()=>{
      const [child]=sessions.listForParent(id);
      const view=getLiveChildControls(sessions).configure({parentSessionId:id,bindingId:scope.binding.bindingId,workspaceRoot:scope.binding.workspaceRoot,parentFileAccessLevel:"per-action"},
        {taskId:child!.id,childRunId:child!.childRunId},{modelProfileId:"offline-second"});
      expect(view.controls.modelProfileId).toBe(profile.id);
    };
    const {currentStoredRetrievalMessage,currentStoredRetrievalDenial}=await import("../../agent/loop/scoped-retrieval-evidence");
    verifyWire=async()=>{
      const [child]=sessions.listForParent(id); if(!child) throw Error("missing child session");
      if(partnerId && (change==="stable"||switching)){
        const live=getLiveChildControls(sessions), target={taskId:child.id,childRunId:child.childRunId};
        const owner={parentSessionId:id,workspaceRoot:root,parentFileAccessLevel:"per-action" as const,bindingId:binding};
        const view=live.status(owner,target);
        expect(view).toMatchObject({...target,agentId:partnerId,status:"running",controls:{
          modelProfileId:child.agent.savedModelProfileId,fileAccessLevel:role==="researcher"?"read-only":"per-action",workspaceBound:true}});
        expect(view.progress.tools).toBeGreaterThan(0);
        expect(()=>live.status({...owner,parentSessionId:runId},target)).toThrow("SIDE_TASK_UNAVAILABLE");
        expect(()=>live.configure(owner,target,{fileAccessLevel:role==="researcher"?"per-action":"full"})).toThrow("SIDE_TASK_UNAVAILABLE");
      }
      const section=modelSwitch?resolveChildModelSection(runs.session(child.childRunId)!,key=>runs.session(key)):undefined;
      if(modelSwitch)expect(section?.runId).not.toBe(child.childRunId);
      const transcriptId=section?.conversationId??child.id, transcriptRun=section?.runId??child.childRunId;
      const {entries}=await transcript.read(transcriptId);
      const entry=entries.find(e=>e.kind==="tool_result"&&e.payload.toolCallId===call);
      if(!entry)return;
      validChildProof=!!currentStoredRetrievalMessage(transcript,transcriptId,transcriptRun,entry);
      boundToParent=!!currentStoredRetrievalMessage(transcript,id,runId,entry);
      if(selected && (tool==="read_file"||tool==="list_dir") && entry.kind==="tool_result"){
        const parent=entries.find(e=>e.id===entry.payload.assistantEntryId)!;
        ownedDenial=!!currentStoredRetrievalDenial(transcript,transcriptId,transcriptRun,entry,parent);
        if(modelSwitch){
          expect(currentStoredRetrievalDenial(transcript,child.id,child.childRunId,entry,parent)).toBeUndefined();
          expect(currentStoredRetrievalDenial(transcript,transcriptId,child.childRunId,entry,parent)).toBeUndefined();
        }
        expect(currentStoredRetrievalDenial(transcript,id,transcriptRun,entry,parent)).toBeUndefined();
        expect(currentStoredRetrievalDenial(transcript,`${child.id}-sibling`,transcriptRun,entry,parent)).toBeUndefined();
        expect(currentStoredRetrievalDenial(transcript,child.id,runId,entry,parent)).toBeUndefined();
      }
    };
    let transitions=0;
    const append=transcript.append.bind(transcript);
    // Observe the actual durable append. No receipt or guard result is synthesized.
    vi.spyOn(transcript,"append").mockImplementation(async(...args)=>{
      const row=await append(...args);
      if(row.kind==="tool_result"&&row.payload.toolCallId===call&&row.payload.outcome==="success"&&change!=="stable"&&!switching&&!localTaint){
        transitions++;
        if(change==="clear"||change==="rebind")expect(store.clearWorkspaceBinding(id)).toBeTruthy();
        if(change==="rebind")expect(await select()).not.toBe(binding);
        if(change==="downgrade")expect(invoke(IPC.PERMISSION_SET_LEVEL,"read-only")).toMatchObject({ok:true});
        if(change==="cancel")controller.abort();
      }
      return row;
    });
    const {openTaskModelBudget}=await import("../../agent/runtime/task-model-budget-owner");
    const {runInTaskModelBudget}=await import("../../model/context/task-model-budget");
    runs.create({conversationId:id,runId,messages:[],request:{provider:profile.provider,model:profile.model,contextWindowTokens:profile.contextWindowTokens,
      promptFingerprint:"fixture",toolSchemaFingerprint:"fixture",mode:"work"}});
    expect(tools.agentExecutor).toBeTypeOf("function");
    const result=await runInTaskModelBudget(openTaskModelBudget(runs,runId,id,profile.contextWindowTokens),()=>tools.agentExecutor!({
      agentId:role,prompt:objective,intent:{capability:role, ...(partnerId ? {partnerId} : {}),objective,done_when:"Report completion",toolCallId:"parent-delegate"}}));
    const child=sessions.get(result.sessionId)!;
    expect(child.id).not.toBe(id); expect(child.childRunId).not.toBe(runId);
    expect(child.agent.id).toBe(partnerId ?? (role==="researcher"?"research":"implementation"));
    if(modelSwitch){
      expect(external).toEqual([]);expect(cards).toEqual(["read_file","read_file"]);expect(result.status).toBe("completed");
      expect(childWire.map(w=>w.denied)).toEqual([false,false,true]);expect(ownedDenial).toBe(true);expect(validChildProof).toBe(false);
      expect(childWire.every(w=>!w.excluded)).toBe(true);
      if(role==="researcher")expect(childWire.every(w=>!w.tools.includes("write_file"))).toBe(true);
      return;
    }
    const receipt=(await transcript.read(child.id)).entries.filter(e=>e.kind==="tool_result"&&e.payload.toolCallId===call);
    expect(external).toEqual([]); expect(cards).toEqual(tool==="read_file"&&(change==="parent-selected"||localTaint)?["read_file"]:tool==="list_dir"&&(change==="parent-selected"||change==="outside-approved")?["list_dir"]:[]);
    expect(receipt).toHaveLength(1);
    const row = receipt[0];
    if(row.kind!=="tool_result")throw Error("no durable tool result");
    expect(row.runId).toBe(child.childRunId);
    expect(row.payload.outcome==="success").toBe(change!=="parent-selected"&&change!=="mixed"&&change!=="outside-approved");
    expect(childWire.some(w=>w.excluded)).toBe(false);
    expect((await transcript.read(id)).entries.some(e=>e.kind==="tool_result"&&e.payload.toolCallId===call)).toBe(false);
    expect(childWire[0]?.tools).toContain(tool);
    if(role==="researcher")expect(childWire[0].tools).not.toContain("write_file");
    if(change==="parent-selected" && (tool==="read_file"||tool==="list_dir")){
      expect(childWire.map(w=>w.denied)).toEqual([false,true]);
      expect(ownedDenial).toBe(true);expect(validChildProof).toBe(false);
    }
    if(localTaint){
      expect(result.status).toBe("completed");expect(validChildProof).toBe(true);expect(childWire).toHaveLength(3);
      const denied=(await transcript.read(child.id)).entries.find(e=>e.kind==="tool_result"&&e.payload.toolCallId===nextCall);
      expect(denied?.kind==="tool_result"&&denied.payload.outcome!=="success").toBe(true);
      expect(tools.toolContext.inboundTaint?.tainted).not.toBe(true);
      expect(await tools.checkPermission!("read_file",{path:nextFile},controller.signal,{toolCallId:"parent-clean"})).toBe(true);
      const partner=role==="researcher"?"coder":"researcher";
      const sibling=await runInTaskModelBudget(openTaskModelBudget(runs,runId,id,profile.contextWindowTokens),()=>tools.agentExecutor!({
        agentId:partner,prompt:objective,intent:{capability:partner,objective,done_when:"Report completion",toolCallId:"clean-sibling"}}));
      expect(sibling.status).toBe("completed");expect(sibling.sessionId).not.toBe(child.id);expect(childWire).toHaveLength(5);
      expect(childWire[4].excluded).toBe(true);expect(cards).toEqual(["read_file"]);
    }else if(change==="stable"||switching){
      expect(result.status).toBe("completed");expect(validChildProof).toBe(true);expect(boundToParent).toBe(false);
      expect(childWire.map(w=>w.read)).toEqual([false,true]); expect(childWire.map(w=>w.anywhere)).toEqual([false,true]);
      if(switching){
        const oldState=sessions.get(child.id), oldTranscript=await transcript.read(child.id);
        const {updateAgentRouting}=await import("../../model/config/agent-model-routing");
        Object.assign(settings,updateAgentRouting(settings,{kind:"agent",id:partnerId,profileId:secondProfile.id}));
        const nextRun=randomUUID(), nextObjective="New separate inspection";
        const fresh=await runtime.buildOptions({sessionId:id,mode:"work",executionMode:"work",userTurnId:"fixture-user-second",messages:[{role:"user",content:query}]},{workspaceAuthority:scope});
        const next=prepareToolRuntime({options:{...fresh.options,runId:nextRun,conversationMode:"work",permissionMode:"normal",isDesktopApprovalCurrent:()=>!controller.signal.aborted&&scope.directoryCurrent()},
          prepared:{threadId:id,runId:nextRun,systemPrompt:"local parent",vendorConfig:profile,tools:[toolRegistry.getById("read_file")!],
            runStore:runs} as Parameters<typeof prepareToolRuntime>[0]["prepared"],signal:controller.signal,sendBaseEvent:()=>{}});
        cleanup.push(()=>next.quiesceExecution());
        runs.create({conversationId:id,runId:nextRun,messages:[],request:{provider:profile.provider,model:profile.model,contextWindowTokens:profile.contextWindowTokens,
          promptFingerprint:"fixture",toolSchemaFingerprint:"fixture",mode:"work"}});
        const switched=await runInTaskModelBudget(openTaskModelBudget(runs,nextRun,id,profile.contextWindowTokens),()=>next.agentExecutor!({
          agentId:role,prompt:nextObjective,intent:{capability:role,partnerId,objective:nextObjective,done_when:"Report completion",toolCallId:"parent-delegate-second"}}));
        expect(switched.status).toBe("completed");
        const other=sessions.get(switched.sessionId)!;
        expect(other.id).not.toBe(child.id);expect(other.childRunId).not.toBe(child.childRunId);
        expect(other.agent).toMatchObject({id:partnerId,savedModelProfileId:secondProfile.id});
        expect(other.resolvedWorkspaceRoot).toBe(root);expect(other.parentConversationId).toBe(id);
        expect(sessions.get(child.id)).toEqual(oldState);expect(await transcript.read(child.id)).toEqual(oldTranscript);
        expect(sessions.listForParent(id).map(s=>s.id).sort()).toEqual([child.id,other.id].sort());
        expect(received.map(r=>r.model)).toEqual([profile.model,profile.model,secondProfile.model]);
        expect(received[2].authorization).toBe("Bearer "+secondProfile.apiKey);
        expect(received[2].body).not.toContain(marker);expect(received[2].body).not.toContain(objective);
        expect(received[2].body).not.toContain(profile.apiKey);expect(received[2].body).not.toContain("synthetic completion");
        expect(external).toEqual([]);expect(cards).toEqual([]);
      }
    }else{
      expect(transitions).toBe(change==="parent-selected"||change==="mixed"||change==="outside-approved"?0:1);expect(childWire.length).toBeGreaterThan(0);expect(childWire.some(w=>w.anywhere)).toBe(false);
    }
  }finally{
    controller.abort();for(const close of cleanup.reverse())await close();
    server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs();
    if(path.dirname(base)!==path.resolve(os.tmpdir())||!path.basename(base).startsWith("ff-h4-child-wire-"))throw Error("not the test directory");
    fs.rmSync(base,{recursive:true,force:true});
  }
},30000);
