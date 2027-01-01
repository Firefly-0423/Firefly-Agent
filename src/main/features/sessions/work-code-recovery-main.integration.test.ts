import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import type { ModelSettings } from "../../model/config/model-settings";
import { IPC } from "../../../shared/ipc-channels";
import type { ApprovalRequest } from "../../../shared/permission-approval";

const edge = vi.hoisted(() => ({
  profile: "", home: "", contents: undefined as any, window: undefined as any,
  handlers: new Map<string, (event: any, payload?: any) => any>(), dialog: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: (key: string) => {
    if (key === "userData") return edge.profile;
    if (key === "home") return edge.home;
    if (["desktop", "documents", "downloads"].includes(key)) return path.join(edge.home, key);
    throw Error("synthetic profile paths only");
  }},
  BrowserWindow: { getAllWindows: () => edge.window ? [edge.window] : [], fromWebContents: (sender: unknown) => sender === edge.contents ? edge.window : null },
  dialog: { showOpenDialog: edge.dialog }, shell: { openPath: vi.fn() },
  ipcMain: { handle: (key: string, fn: (event: any, payload?: any) => any) => edge.handlers.set(key, fn),
    on: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
}));

it("Main-owned Code interruption and explicit same-session continuation preserves real receipts, current approval, and plan", async () => {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),"ff-239-main-continuation-"));
  const home=path.join(base,"home"),profileRoot=path.join(base,"profile"),production=path.join(base,"unopened-production"),project=path.join(base,"workspace");
  for(const dir of [home,profileRoot,production,project])fs.mkdirSync(dir);
  for(const name of ["desktop","documents","downloads"])fs.mkdirSync(path.join(home,name));
  edge.home=home;vi.stubEnv(process.platform==="win32"?"USERPROFILE":"HOME",home);
  const config={provider:"Offline continuation OpenAI compatible",model:"offline-fixture",baseUrl:"http://127.0.0.1:19777/v1",apiKey:"synthetic-only",explicitTransport:"openai" as const};
  const settings={...config,contextWindowTokens:128000,modelProfiles:[{id:"offline-continuity",...config,contextWindowTokens:128000}],defaultModelProfileId:"offline-continuity",chatRequestTimeoutSec:15} as ModelSettings;
  type Step={id:string;step:string}|{id:string;toolName:string;args:Record<string,unknown>}|{disconnect:true}|{reply:true|string}|{hold:true};
  const sequence:Step[]=[];
  const requests:any[]=[], decisions:{userText:string;candidate:unknown}[]=[];
  let intentDecision:"same_task"|"new_task"|"unclear"|"fail"|"hold"="same_task",intentHeld=false,intentAborted=false;
  let expectedUser="", enteredHold=false;
  vi.stubGlobal("fetch",async(input:RequestInfo|URL,init?:RequestInit)=>{
    const request=new Request(input,init),url=new URL(request.url);
    // The actual native Responses adapter is exercised only through this intercepted synthetic transport.
    if(url.origin==="https://api.openai.com"&&url.pathname==="/v1/responses"&&request.method==="POST"){
      const body=JSON.parse(await request.text());requests.push(body);
      const textOf=(m:any)=>typeof m.content==="string"?m.content:(m.content??[]).map((v:any)=>v.text??"").join("");
      const classification=String(body.instructions??"").startsWith("Classify only the current user's direct message");
      let content:string;
      if(classification){
        expect(body.tools??[]).toEqual([]);expect(body.input).toHaveLength(1);
        const decoded=JSON.parse(textOf(body.input[0]));expect(decoded.userText).toBe(expectedUser);
        expect(Object.keys(decoded.candidate).sort()).toEqual(["mode","reason","rounds","todoCount"]);
        decisions.push(decoded);expect(intentDecision).toBe("same_task");
        content=JSON.stringify({intent:intentDecision,evidence:expectedUser});
      }else{
        expect(body.input.some((m:any)=>m.role==="user"&&textOf(m)===expectedUser)).toBe(true);
        const step=sequence[0];if(!step)throw Error("Unexpected synthetic Responses call");
        if("disconnect" in step)throw Object.assign(new TypeError("Synthetic connection lost"),{cause:{code:"ECONNRESET"}});
        if(!("reply" in step))throw Error("Expected a synthetic Responses text turn");
        sequence.shift();content=typeof step.reply==="string"?step.reply:"Finished remaining synthetic work";
      }
      const result={id:"resp-fixture-"+requests.length,object:"response",status:"completed",model:"gpt-5.2",output:[{type:"message",id:"msg-fixture-"+requests.length,status:"completed",role:"assistant",content:[{type:"output_text",text:content,annotations:[]}]}],usage:{input_tokens:12,output_tokens:4,total_tokens:16}};
      return body.stream?new Response([ {type:"response.output_text.delta",delta:content},{type:"response.completed",response:result} ].map(event=>"data: "+JSON.stringify(event)+"\n\n").join(""),{status:200,headers:{"content-type":"text/event-stream"}}):Response.json(result);
    }
    if(url.origin!=="http://127.0.0.1:19777")throw Error("Synthetic-only; external network is forbidden");
    if(url.pathname==="/api/ps"||url.pathname==="/api/show")return new Response("",{status:404});
    if(url.pathname!=="/v1/chat/completions"||request.method!=="POST")throw Error("Unexpected synthetic transport request");
    const body=JSON.parse(await request.text());requests.push(body);
    if(body.messages?.some((m:any)=>m.role==="system"&&String(m.content).startsWith("Classify only the current user's direct message"))){
      expect(body.tools??[]).toEqual([]);
      const raw=body.messages.find((m:any)=>m.role==="user");const decoded=JSON.parse(raw.content);
      expect(decoded.userText).toBe(expectedUser);
      expect(Object.keys(decoded.candidate).sort()).toEqual(["mode","reason","rounds","todoCount"]);
      expect(body.messages.filter((m:any)=>m.role!=="system")).toHaveLength(1);
      decisions.push(decoded);
      if(intentDecision==="fail")throw Object.assign(new TypeError("Synthetic classifier transport failure"),{cause:{code:"ECONNRESET"}});
      if(intentDecision==="hold"){
        intentHeld=true;
        return new Promise<Response>((_resolve,reject)=>{
          const abort=()=>{intentAborted=true;reject(request.signal.reason);};
          if(request.signal.aborted)abort();else request.signal.addEventListener("abort",abort,{once:true});
        });
      }
      const content=JSON.stringify({intent:intentDecision,evidence:expectedUser});
      const chunk=(delta:object,finish_reason:string|null)=>JSON.stringify({id:"intent-fixture",object:"chat.completion.chunk",created:1,model:"offline-fixture",choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}:{})});
      return body.stream?new Response("data: "+chunk({role:"assistant",content},null)+"\n\ndata: "+chunk({},"stop")+"\n\ndata: [DONE]\n\n",{status:200,headers:{"content-type":"text/event-stream"}}):new Response(JSON.stringify({id:"intent-fixture",object:"chat.completion",created:1,model:"offline-fixture",choices:[{message:{role:"assistant",content},finish_reason:"stop"}],usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}),{status:200,headers:{"content-type":"application/json"}});
    }
    if(!body.messages?.some((m:any)=>m.role==="user"&&m.content===expectedUser))throw Error("Missing current canonical user message");
    // Disconnect remains terminal even if the SDK internally attempts a bounded retry.
    const step=sequence[0];
    if(!step)throw Error("Unexpected synthetic model call");
    if("disconnect" in step)throw Object.assign(new TypeError("Synthetic connection lost"),{cause:{code:"ECONNRESET"}});
    sequence.shift();
    if("hold" in step){
      enteredHold=true;
      return new Promise<Response>((_resolve,reject)=>{
        if(request.signal.aborted)reject(request.signal.reason);
        else request.signal.addEventListener("abort",()=>reject(request.signal.reason),{once:true});
      });
    }
    const answer="reply" in step&&typeof step.reply==="string"?step.reply:"Finished remaining synthetic work";
    const planned="id" in step?{id:step.id,type:"function",function:"toolName" in step?{name:step.toolName,arguments:JSON.stringify(step.args)}:{name:step.step==="partial"?"continuity_fixture_uncertain":"continuity_fixture_mutation",arguments:JSON.stringify({step:step.step})}}:undefined;
    const chunk=(delta:object,finish_reason:string|null)=>JSON.stringify({id:"continuation-"+requests.length,object:"chat.completion.chunk",created:1,model:"offline-fixture",choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}:{})});
    return body.stream ? new Response("data: "+chunk(planned?{role:"assistant",tool_calls:[{...planned,index:0}]}:{role:"assistant",content:answer},null)+"\n\ndata: "+chunk({},planned?"tool_calls":"stop")+"\n\ndata: [DONE]\n\n",{status:200,headers:{"content-type":"text/event-stream"}}):
      new Response(JSON.stringify({id:"continuation",object:"chat.completion",created:1,model:"offline-fixture",choices:[{message:planned?{role:"assistant",tool_calls:[planned]}:{role:"assistant",content:answer},finish_reason:planned?"tool_calls":"stop"}],usage:{prompt_tokens:12,completion_tokens:4,total_tokens:16}}),{status:200,headers:{"content-type":"application/json"}});
  });
  let close: (() => Promise<void>) | undefined;
  try {
    const { initializeStorageContext } = await import("../../base/storage/storage-context");
    const { resolveRuntimeProfile } = await import("../../base/identity/runtime-profile");
    edge.profile = initializeStorageContext(resolveRuntimeProfile({
      argv: ["--firefly-profile=test", "--firefly-isolation-root=" + profileRoot], env: {}, isPackaged: false, productionAppData: production,
    })).dataRoot;
    fs.mkdirSync(edge.profile, { recursive: true });
    for (const name of ["session", "logs"]) fs.mkdirSync(path.join(edge.profile, name), { recursive: true });
    const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
    const transcript = getConversationTranscriptStore(edge.profile);
    const transcriptOwner = transcript.startSqliteOwner({ assertPrimary: () => true, legacyDataRoot: edge.profile });
    const { openMemoryRepository } = await import("../../memory/database/repository");
    const repo = openMemoryRepository({ databasePath: path.join(base, "memory.sqlite"), key: randomBytes(32), clock: Date.now });
    const events: any[] = [], approvals: ApprovalRequest[] = []; const terminalCandidates: unknown[] = []; let sessionId = "";
    const contents = Object.assign(new EventEmitter(), { id: 37, mainFrame: {}, isDestroyed: () => false,
      send: vi.fn((channel: string, payload: unknown) => { if (channel === IPC.PERMISSION_APPROVAL_REQUEST) approvals.push(payload as ApprovalRequest); if (channel === IPC.AGUI_EVENT) { events.push(payload); if(sessionId && ["RUN_ERROR","RUN_FINISHED"].includes((payload as {type:string}).type)) terminalCandidates.push(edge.handlers.get(IPC.AGENT_RUN_GET_INTERRUPTED)!(event,sessionId)); } }) });
    edge.contents = contents; edge.window = { webContents: contents, isDestroyed: () => false };
    const event = { sender: contents, senderFrame: contents.mainFrame };
    const store = await import("./chats-store"), { registerChatsIpc } = await import("./chats-ipc");
    const { createWorkspaceBindingOwner } = await import("./workspace-binding-owner");
    const { activeChatTargetRegistry: targets } = await import("../../platform/interaction/active-chat-target");
    const { createMainDefaultMemory } = await import("../../agent/memory-runtime/main-default-memory");
    const { getAgentRunStore } = await import("../../agent/loop/run-store");
    const runStore = getAgentRunStore(edge.profile);
    const memory = createMainDefaultMemory({
      getChatWindow: () => edge.window, targets, getSession: store.getSession,
      getSessionKind: store.getSessionKind, getSessionForWorkspaceAccess: store.getSessionForWorkspaceAccess,
      captureWorkspaceBindingForRun: store.captureWorkspaceBindingForRun, getSessionModelSelectionRevision: store.getSessionModelSelectionRevision,
      listSessionIds: () => store.listSessions().map(row => row.id), lookupSessionTitles: store.lookupSessionTitles,
      store: transcript, runReader: { get: id => runStore.evidence(id), session: id => runStore.session(id) }, settings: () => settings,
      openBackend: async () => ({ transport: { sourceCommand: async c => repo.sourceCommand(c), contextCommand: async c => repo.contextCommand(c),
        policyCommand: async c => repo.policyCommand(c), recallCommand: async c => repo.recallCommand(c), historyCommand: async c => repo.historyCommand(c) },
        endpointFactory: async () => { throw Error("requires real SQLite owner"); }, close: async () => {} }),
    });
    const owner = createWorkspaceBindingOwner();
    registerChatsIpc(undefined, { memory, workspaceBindingOwner: owner, getChatContents: () => contents as unknown as WebContents, isPrimaryModelBusy: () => false });
    const { setReactChatWindow } = await import("../../platform/windows/window-state"); setReactChatWindow(edge.window);
    const { registerChatUiIpc } = await import("./chat-ui-ipc");
    registerChatUiIpc({ windowManager: null, live2dWindowLifecycle: { getDiagnostics: () => ({}) }, onActiveTargetChanged: () => memory.refresh() });
    const { toolRegistry } = await import("../../tooling/registry/tool-registry");
        await import("../../agent/tools/fs-tools");
    const {getCurrentLevel,setCurrentLevel,registerPermissionIpc}=await import("../../platform/permission/permission");
    const {observePermissionRegistration}=await import("../../base/status/observed-permission-generation");
    const {createIpcScope}=await import("../../base/ipc/ipc-scope");
    const {ipcMain}=await import("electron");
    setCurrentLevel("per-action");
    const permissionScope=observePermissionRegistration(createIpcScope(ipcMain),getCurrentLevel);
    registerPermissionIpc(permissionScope);
    const executions:string[]=[];
    const toolId="continuity_fixture_mutation", uncertaintyId="continuity_fixture_uncertain";
    for(const id of [toolId,uncertaintyId])toolRegistry.register({id,name:"Synthetic mutation fixture",description:"Records a synthetic operation in memory; no external side effects.",
      risk:"fs-write",enabled:true,effectKind:"mutation",inputSchema:{type:"object",properties:{step:{type:"string"}},required:["step"]},
      execute:async args=>{executions.push(String(args.step)); return JSON.stringify(args.step==="partial"?
        {success:false,errorCode:"E_PARTIAL_FIXTURE",category:"partial_failure",effectState:"unknown",retryable:false}:
        {success:true,effectKey:"untrusted-output"});}});
    const { createAgentRuntime } = await import("../../agent/runtime/agent-runtime"), hostSettings = await import("../../platform/settings/settings-facade");
    const runtime = createAgentRuntime({ chatsStore: store, toolRegistry, loadGeneralSettings: hostSettings.loadGeneralSettings, loadModelSettings: () => settings,
      loadUserProfile: () => ({}), socialAtomStore: { listActive: () => [] }, socialContextScheduler: { schedule: vi.fn() }, getEmbeddingProvider: () => undefined,
      getStickerEmbeddingIndex: () => undefined, publishPluginHostEvent: async () => {}, buildPluginPromptContext: async () => "", defaultMemory: memory,
    } as unknown as import("../../agent/runtime/agent-runtime").AgentRuntimeDeps);
    const agui = await import("../chat/agui-bridge");
    const { onTurnSucceeded: _unrelatedPostTurn, ...foreground } = memory;
    agui.registerAgUiIpc(runtime.buildOptions, () => {}, () => edge.window, undefined, undefined, undefined, foreground);
    close = async () => { expect(agui.hasActiveConversationRun()).toBe(false); await memory.close(); permissionScope.dispose(); toolRegistry.unregister(toolId);toolRegistry.unregister(uncertaintyId); owner.dispose(); setReactChatWindow(null); transcriptOwner.close(); repo.close(); };
    const invoke = (channel: string, value?: unknown) => edge.handlers.get(channel)!(event, value);
    sessionId=invoke(IPC.CHATS_CREATE,{mode:"code"}).id;
    let id=sessionId;
    expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:id,mode:"code",rendererTargetId:"239-main"})).toBe(true);
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[project]});
    const pick=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"code",sessionId:id});
    expect(pick).toMatchObject({ok:true,selectionRef:expect.any(String)});
    expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:pick.path,selectionRef:pick.selectionRef})).toMatchObject({ok:true});
    const authority=store.captureWorkspaceBindingForRun(id,"code")!;
    expect(authority.directoryCurrent()).toBe(true);
    const plan=await import("../../agent/tools/plan-mode"),{approveFixturePlan}=await import("../../agent/tools/plan-mode.test-support");
    expect(plan.enterPlanDiscussing(id,project,authority).ok).toBe(true);
    const planFile=plan.getPlanPath(id);fs.mkdirSync(path.dirname(planFile),{recursive:true});fs.writeFileSync(planFile,"- Finish synthetic fixture");
    plan.markPlanWritten(id);expect(plan.moveToReview(id)).toBe(true);expect(approveFixturePlan(id,"- Finish synthetic fixture")).toBe(true);
    async function send(text:string, previous?:string){
      expectedUser=text;
      const user=randomUUID(),assistant=randomUUID(),at=Date.now();
      expect(await invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:id,entry:{id:user,rawContent:text,visibleContent:text}})).toMatchObject({ok:true,enqueued:true});
      expect(await invoke(IPC.CHATS_PENDING_CLAIM,id)).toMatchObject({ok:true,claimed:true,userMessage:{id:user}});
      expect(await invoke(IPC.CHATS_APPEND,{id,message:{id:assistant,role:"model",content:"",answersUserMessageId:user,at:at+1}})).toMatchObject({id});
      const ack=await invoke(IPC.AGUI_RUN,{sessionId:id,mode:"code",messages:[{role:"user",content:text}],userTurnId:user,assistantTurnId:assistant});
      expect(ack).toMatchObject({success:true,mainOwnsTerminal:true,runId:expect.any(String)});
      if(previous)expect(ack.resumedFromRunId).toBe(previous);else expect(ack.resumedFromRunId).toBeUndefined();
      expect(await invoke(IPC.CHATS_PENDING_COMPLETE_DISPATCH,{sessionId:id,messageId:user})).toMatchObject({ok:true,cleared:true});
      return {ack,user,assistant};
    }
    async function approve(runId:string,toolCallId:string,allowed:boolean){
      await expect.poll(()=>approvals.find(a=>a.runId===runId&&a.toolCallId===toolCallId),{timeout:15000}).toBeDefined();
      const card=approvals.find(a=>a.runId===runId&&a.toolCallId===toolCallId)!;
      expect(await invoke(IPC.PERMISSION_APPROVAL_RESOLVE,{id:card.id,allowed})).toMatchObject({ok:true});
    }
    const idle=async()=>expect.poll(()=>agui.hasActiveConversationRun(),{timeout:20000}).toBe(false);
    // The existing budget owner may charge subsequent actual model calls to the original task.
    // Recovery must leave its prior transcript, tools, approval facts, state and checkpoint intact.
    function expectPriorCheckpointUnchanged(previous:NonNullable<ReturnType<typeof runStore.get>>){
      const current=runStore.get(previous.runId)!;
      const {taskModelBudget:previousBudget,...old}=previous,{taskModelBudget:currentBudget,...now}=current;
      expect(now).toEqual(old);
      if(previousBudget&&currentBudget){expect(currentBudget.attempts).toBeGreaterThanOrEqual(previousBudget.attempts);expect(currentBudget.charged).toBeGreaterThanOrEqual(previousBudget.charged);}
    }
    sequence.push({id:"completed-one",step:"A"},{id:"unknown-one",step:"partial"},{disconnect:true});
    const originalRetry=store.retryRunTerminal;
    let finishTerminal:(()=>void)|undefined;
    const retry=vi.spyOn(store,"retryRunTerminal").mockImplementationOnce((...args)=>{finishTerminal=()=>originalRetry(...args);});
    const first=await send("Apply synthetic A and inspect remaining work");
    await approve(first.ack.runId,"completed-one",true);
    await approve(first.ack.runId,"unknown-one",true);
    await expect.poll(()=>finishTerminal,{timeout:15000}).toBeTypeOf("function");
    try{
      expect(agui.hasActiveConversationRun()).toBe(true);
      expect(terminalCandidates).toHaveLength(0);
    }finally{finishTerminal!();retry.mockRestore();}
    await idle();
    expect(executions).toEqual(["A","partial"]);
    expect(runStore.get(first.ack.runId)).toMatchObject({status:"interrupted",recoveryReason:"model_interrupted"});
    expect(plan.getPlanState(id)).toBe("EXECUTING");
    const prior=await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id);
    expect(prior).toMatchObject({kind:"work_code",mode:"code",reason:"model_interrupted",runId:first.ack.runId});
    // A renderer can ask as soon as it sees the failure terminal, including before a delayed presentation save.
    expect(await Promise.resolve(terminalCandidates[0])).toMatchObject({kind:"work_code",runId:first.ack.runId});
    expect(decisions).toHaveLength(0);
    const original=(await transcript.read(id)).entries.filter(e=>e.runId===first.ack.runId&&e.kind==="tool_result");
    expect(original.map(e=>e.kind==="tool_result"&&e.payload.outcome)).toEqual(["success","failure"]);
    expect(runStore.get(first.ack.runId)?.toolCalls.find(c=>c.toolCallId==="completed-one")?.completedEffectKey).toMatch(/^sha256:/);
    // The actual pre-recovery journal has no pending notebook effect. The canonical SQLite
    // receipt and host lifecycle alone must keep the unresolved direct operation from replaying.
    const oldCheckpoint=runStore.get(first.ack.runId)!;
    expect(oldCheckpoint.state.uncertainEffects).toEqual([]);
    expect(oldCheckpoint.toolCalls).toContainEqual(expect.objectContaining({toolCallId:"unknown-one",status:"committed"}));
    expect(oldCheckpoint.toolCalls.find(c=>c.toolCallId==="unknown-one")?.completedEffectKey).toBeUndefined();
    sequence.length=0;
    // Normal conversation while a task is interrupted: no tool dispatch, no new task journal, no old-plan completion.
    // The semantic request deliberately returns unclear for a question, fails for another, and is not sent for very long input.
    for(const [text,decision,expectedClassifications] of [
      ["你刚才说的继续是什么意思？","unclear",1],
      ["请解释一下为什么会发生模型断流","fail",1],
      ["请解释这个很长的普通问题："+"内容".repeat(1100),"same_task",0],
    ] as const){
      intentDecision=decision;
      const before=decisions.length,wireBefore=requests.length;
      sequence.push({reply:"这是当前问题的解释，没有执行旧任务。"});
      const conversational=await send(text);await idle();
      expect(decisions.length-before).toBe(expectedClassifications);
      expect(requests.slice(wireBefore).at(-1)?.tools??[]).toEqual([]);
      expect(events.find(e=>e.runId===conversational.ack.runId&&e.type==="RUN_FINISHED")).toMatchObject({result:{status:"success"}});
      expect(runStore.get(conversational.ack.runId)).toBeNull();
      expect((await transcript.read(id)).entries.some(e=>e.runId===conversational.ack.runId&&e.kind==="assistant"&&e.payload.content==="这是当前问题的解释，没有执行旧任务。")).toBe(true);
      expect(await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id)).toMatchObject({runId:first.ack.runId});
      expect(executions).toEqual(["A","partial"]);
      expect(plan.getPlanState(id)).toBe("EXECUTING");
    }
    // Ordinary authenticated F1 management is not a task, even in Code with a retained plan.
    const priorSemanticDecisions=decisions.length;
    for(const [text,notice] of [["Remember that I like tea","MEMORY_COMMAND_RECORDED"],["请记住我的回复语言是中文","MEMORY_COMMAND_RECORDED"],["纠正：我偏好英文","MEMORY_COMMAND_CORRECTED"],["记住我不能吃花生","MEMORY_COMMAND_NEEDS_CONFIRMATION"]] as const){
      sequence.push({reply:"这是当前记忆请求的回复，没有执行旧任务。"});const before=requests.length;
      const managed=await send(text);await idle();
      expect(requests.length-before).toBe(1);
      expect(requests.at(-1)?.tools??[]).toEqual([]);
      expect(JSON.stringify(requests.at(-1))).toContain(notice);
      expect(events.find(e=>e.runId===managed.ack.runId&&e.type==="RUN_FINISHED")).toMatchObject({result:{status:"success"}});
      expect(runStore.get(managed.ack.runId)).toBeNull();
      expect(await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id)).toMatchObject({runId:first.ack.runId});
      expect(plan.getPlanState(id)).toBe("EXECUTING");
    }
    const beforeForget=requests.length,forgotten=await send("Forget that I like tea");await idle();
    expect(requests.length).toBe(beforeForget); // The existing successful explicit forget settles locally.
    expect(events.find(e=>e.runId===forgotten.ack.runId&&e.type==="RUN_FINISHED")).toMatchObject({result:{status:"success"}});
    expect(runStore.get(forgotten.ack.runId)).toBeNull();
    expect(decisions).toHaveLength(priorSemanticDecisions);
    expect(await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id)).toMatchObject({runId:first.ack.runId});
    expect(plan.getPlanState(id)).toBe("EXECUTING");
    expect(executions).toEqual(["A","partial"]);
    // Cancellation before the Main run acknowledgement must cancel only this currently held semantic request.
    intentDecision="hold";expectedUser="接着刚才的工作";
    const holdId=randomUUID(),holdReply=randomUUID();
    expect(await invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:id,entry:{id:holdId,rawContent:expectedUser,visibleContent:expectedUser}})).toMatchObject({ok:true,enqueued:true});
    expect(await invoke(IPC.CHATS_PENDING_CLAIM,id)).toMatchObject({ok:true,claimed:true});
    expect(await invoke(IPC.CHATS_APPEND,{id,message:{id:holdReply,role:"model",content:"",answersUserMessageId:holdId,at:Date.now()}})).toMatchObject({id});
    const beforeStop=decisions.length,heldRequest={sessionId:id,mode:"code",messages:[{role:"user",content:expectedUser}],userTurnId:holdId,assistantTurnId:holdReply};
    const held=Promise.resolve(invoke(IPC.AGUI_RUN,heldRequest));void held.catch(()=>undefined);
    await expect.poll(()=>intentHeld,{timeout:15000}).toBe(true);
    await edge.handlers.get(IPC.AGUI_CANCEL)!({sender:{id:998,mainFrame:{}},senderFrame:{}});
    expect(intentAborted).toBe(false);
    await invoke(IPC.AGUI_CANCEL);
    await expect(held).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
    await idle();
    expect(intentAborted).toBe(true);expect(decisions.length-beforeStop).toBe(1);
    expect(store.getSession(id)?.pendingDispatch?.recoveryDisposition).toEqual({candidateRunId:first.ack.runId,decision:"deciding"});
    await expect(invoke(IPC.AGUI_RUN,heldRequest)).rejects.toThrow("AGENT_RUN_RECOVERY_NOT_CURRENT");
    expect(decisions.length-beforeStop).toBe(1);
    expect(await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id)).toMatchObject({runId:first.ack.runId});
    expect(executions).toEqual(["A","partial"]);
    expect(await invoke(IPC.CHATS_PENDING_COMPLETE_DISPATCH,{sessionId:id,messageId:holdId})).toMatchObject({ok:true,cleared:true});
    intentDecision="same_task";
    sequence.push({id:"repeat-new-id",step:"A"},{id:"uncertain-new-id",step:"partial"},{id:"new-B",step:"B"},{reply:true});
    const next=await send("流萤接着把刚才的任务做完吧",first.ack.runId);
    await approve(next.ack.runId,"new-B",true);
    await idle();
    expect(executions).toEqual(["A","partial","B"]);
    expect(approvals.filter(a=>a.runId===next.ack.runId).map(a=>a.toolCallId)).toEqual(["new-B"]);
    expect(runStore.get(next.ack.runId)).toMatchObject({resumedFromRunId:first.ack.runId,status:"interrupted",recoveryReason:"unconfirmed_effect"});
    expect((await transcript.read(id)).entries.filter(e=>e.runId===next.ack.runId&&e.kind==="tool_result").map(e=>e.kind==="tool_result"&&e.payload.outcome)).toEqual(["not_executed","not_executed","success"]);
    expect(await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id)).toMatchObject({kind:"work_code",runId:next.ack.runId,reason:"unconfirmed_effect"});
    expect(plan.getPlanState(id)).toBe("EXECUTING");
    expect(runStore.get(next.ack.runId)?.state.uncertainEffects).toContainEqual(expect.objectContaining({toolName:uncertaintyId,id:first.ack.runId+":unknown-one"}));
    expectPriorCheckpointUnchanged(oldCheckpoint);
    const resumedJournal=runStore.get(next.ack.runId)!;
    expect(resumedJournal.cache).toEqual({cacheEpoch:oldCheckpoint.cache.cacheEpoch+1,epochReason:"recovery"});
    expect(resumedJournal.request.promptFingerprint).toBe(oldCheckpoint.request.promptFingerprint);
    sequence.push({hold:true});
    const stopped=await send("Please pick up where we left off",next.ack.runId);
    await expect.poll(()=>enteredHold,{timeout:15000}).toBe(true);
    await invoke(IPC.AGUI_CANCEL,stopped.ack.runId);
    await idle();
    expect(runStore.get(stopped.ack.runId)).toMatchObject({status:"cancelled",userStopRequested:true});
    expect(await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id)).toBeNull();
    expect(executions).toEqual(["A","partial","B"]);
    expect(plan.getPlanState(id)).toBe("NORMAL");
    const priorKey=runStore.get(first.ack.runId)?.toolCalls.find(c=>c.toolCallId==="completed-one")?.completedEffectKey;
    expect(JSON.stringify(requests)).not.toContain(priorKey!);
    expect(sequence).toEqual([]);
    expect(decisions.map(row=>row.userText)).toEqual(["你刚才说的继续是什么意思？","请解释一下为什么会发生模型断流","接着刚才的工作","流萤接着把刚才的任务做完吧","Please pick up where we left off"]);

    // A genuinely different, newly authored task must stay an ordinary turn. It must neither reuse the old approval nor be frozen.
    sessionId=invoke(IPC.CHATS_CREATE,{mode:"code"}).id;id=sessionId;
    expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:id,mode:"code",rendererTargetId:"239-main"})).toBe(true);
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[project]});
    const newPick=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"code",sessionId:id});
    expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:newPick.path,selectionRef:newPick.selectionRef})).toMatchObject({ok:true});
    const newAuthority=store.captureWorkspaceBindingForRun(id,"code")!;
    expect(plan.enterPlanDiscussing(id,project,newAuthority).ok).toBe(true);
    const newPlan=plan.getPlanPath(id);fs.mkdirSync(path.dirname(newPlan),{recursive:true});fs.writeFileSync(newPlan,"- Old approved synthetic task");
    plan.markPlanWritten(id);expect(plan.moveToReview(id)).toBe(true);expect(approveFixturePlan(id,"- Old approved synthetic task")).toBe(true);
    sequence.push({disconnect:true});
    const old=await send("Review the old synthetic task");await idle();
    expect(runStore.get(old.ack.runId)).toMatchObject({status:"interrupted",recoveryReason:"model_interrupted"});
    expect(plan.getPlanState(id)).toBe("EXECUTING");
    expect(decisions).toHaveLength(5);
    sequence.length=0;sequence.push({reply:true});intentDecision="new_task";
    const unrelated=await send("不要做刚才的任务了，给我解释今天的课程安排");await idle();
    expect(runStore.get(unrelated.ack.runId)).toMatchObject({status:"completed"});
    expect(runStore.get(unrelated.ack.runId)?.resumedFromRunId).toBeUndefined();
    expect(await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id)).toBeNull();
    expect(plan.getPlanState(id)).toBe("NORMAL");
    expect(fs.readFileSync(newPlan,"utf8")).toBe("- Old approved synthetic task");
    expect(decisions).toHaveLength(6);
    expect(executions).toEqual(["A","partial","B"]);
    // A valid continuation uses the current plan, never the approval in an old journal.
    sessionId=invoke(IPC.CHATS_CREATE,{mode:"code"}).id;id=sessionId;
    expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:id,mode:"code",rendererTargetId:"239-main"})).toBe(true);
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[project]});
    const changedPick=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"code",sessionId:id});
    expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:changedPick.path,selectionRef:changedPick.selectionRef})).toMatchObject({ok:true});
    const changedAuthority=store.captureWorkspaceBindingForRun(id,"code")!;
    expect(plan.enterPlanDiscussing(id,project,changedAuthority).ok).toBe(true);
    const changedPlan=plan.getPlanPath(id);fs.mkdirSync(path.dirname(changedPlan),{recursive:true});fs.writeFileSync(changedPlan,"LEGACY_APPROVED_FIXTURE_DO_NOT_REUSE");
    plan.markPlanWritten(id);expect(plan.moveToReview(id)).toBe(true);expect(approveFixturePlan(id,"LEGACY_APPROVED_FIXTURE_DO_NOT_REUSE")).toBe(true);
    sequence.push({disconnect:true});
    const changedOld=await send("Review an approved synthetic plan");await idle();
    const changedJournal=runStore.get(changedOld.ack.runId)!;
    expect(changedJournal).toMatchObject({status:"interrupted",recoveryReason:"model_interrupted"});
    expect(changedJournal.messages.filter(m=>m.internal?.kind==="plan_state")).toEqual([expect.objectContaining({content:expect.stringContaining("LEGACY_APPROVED_FIXTURE_DO_NOT_REUSE")})]);
    plan.exitPlanMode(id); // Explicitly retire the approval before the next authenticated user turn.
    expect(plan.getPlanState(id)).toBe("NORMAL");
    expect(plan.getApprovedPlan(id)).toBeUndefined();
    sequence.length=0;sequence.push({reply:true});intentDecision="same_task";
    const changedStart=requests.length;
    const changedResume=await send("Please carry on with the same synthetic task",changedOld.ack.runId);await idle();
    expect(runStore.get(changedResume.ack.runId)).toMatchObject({status:"completed",resumedFromRunId:changedOld.ack.runId});
    const changedWire=requests.slice(changedStart).at(-1);
    expect(JSON.stringify(changedWire)).not.toContain("LEGACY_APPROVED_FIXTURE_DO_NOT_REUSE");
    expect(changedWire.messages.filter((m:any)=>m.role!=="system").some((m:any)=>String(m.content).includes("[PLAN_STATE]\nEXECUTING"))).toBe(false);
    expect(plan.getPlanState(id)).toBe("NORMAL");expect(plan.getApprovedPlan(id)).toBeUndefined();
    expectPriorCheckpointUnchanged(changedJournal);
    expect(fs.readFileSync(changedPlan,"utf8")).toBe("LEGACY_APPROVED_FIXTURE_DO_NOT_REUSE");
    // Reproduce the real product acceptance: two committed internal todo results around an A write,
    // then a disconnect, a fresh natural-language resumption, one B write and final completed todo.
    sessionId=invoke(IPC.CHATS_CREATE,{mode:"code"}).id;id=sessionId;
    expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:id,mode:"code",rendererTargetId:"239-main"})).toBe(true);
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[project]});
    const todoPick=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"code",sessionId:id});
    expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:todoPick.path,selectionRef:todoPick.selectionRef})).toMatchObject({ok:true});
    const todoAuthority=store.captureWorkspaceBindingForRun(id,"code")!;
    expect(plan.enterPlanDiscussing(id,project,todoAuthority).ok).toBe(true);
    const todoPlan=plan.getPlanPath(id);fs.mkdirSync(path.dirname(todoPlan),{recursive:true});fs.writeFileSync(todoPlan,"- Write synthetic A and B");
    plan.markPlanWritten(id);expect(plan.moveToReview(id)).toBe(true);expect(approveFixturePlan(id,"- Write synthetic A and B")).toBe(true);
    const nativeWrites=process.platform==="win32"&&fs.existsSync(path.join(process.cwd(),"native","target","release","firefly-workspace.exe"));
    // CI without the existing native helper still exercises the genuine Main dispatcher and canonical effect receipt via an isolated in-memory mutation.
    const writeStep=(callId:string,note:"a"|"b"):Step=>nativeWrites?{id:callId,toolName:"write_file",args:{path:"todo-fixture-"+note+".txt",content:"Verified synthetic "+note}}:{id:callId,step:"todo-note-"+note};
    const todoStep=(callId:string,a:string,b:string):Step=>({id:callId,toolName:"update_todo",args:{todos:[{id:"a",content:"Write synthetic A",status:a},{id:"b",content:"Write synthetic B",status:b}]}});
    async function settleWrites(runId:string,allowedCalls:string[]){
      const seen=new Set<string>();
      await expect.poll(async()=>{
        for(const card of approvals.filter(card=>card.runId===runId&&!seen.has(card.id))){
          expect(allowedCalls).toContain(card.toolCallId);seen.add(card.id);
          expect(await invoke(IPC.PERMISSION_APPROVAL_RESOLVE,{id:card.id,allowed:true})).toMatchObject({ok:true});
        }
        return agui.hasActiveConversationRun();
      },{timeout:20000}).toBe(false);
    }
    sequence.push(todoStep("todo-initial","in_progress","pending"),writeStep("note-a-once","a"),todoStep("todo-partial","completed","pending"),{disconnect:true});
    const todoOld=await send("Write synthetic A and B in order");await settleWrites(todoOld.ack.runId,["note-a-once"]);
    expect(runStore.get(todoOld.ack.runId)).toMatchObject({status:"interrupted",recoveryReason:"model_interrupted",state:{uncertainEffects:[],todoItems:[{id:"a",status:"completed"},{id:"b",status:"pending"}]}});
    const beforeTodo=await transcript.read(id);
    const oldPairs=beforeTodo.entries.filter(e=>e.runId===todoOld.ack.runId&&e.kind==="tool_result");
    expect(oldPairs.map(e=>e.kind==="tool_result"&&[e.payload.toolCallId,e.payload.outcome])).toEqual([["todo-initial","success"],["note-a-once","success"],["todo-partial","success"]]);
    expect(runStore.get(todoOld.ack.runId)?.toolCalls.filter(c=>c.toolName==="update_todo")).toEqual([expect.objectContaining({toolCallId:"todo-initial",status:"committed"}),expect.objectContaining({toolCallId:"todo-partial",status:"committed"})]);
    const aKey=runStore.get(todoOld.ack.runId)?.toolCalls.find(c=>c.toolCallId==="note-a-once")?.completedEffectKey;
    expect(aKey).toMatch(/^sha256:/);
    if(nativeWrites){expect(fs.readFileSync(path.join(project,"todo-fixture-a.txt"),"utf8")).toBe("Verified synthetic a");expect(fs.existsSync(path.join(project,"todo-fixture-b.txt"))).toBe(false);}
    sequence.length=0;sequence.push(writeStep("note-a-duplicate-probe","a"),writeStep("note-b-once","b"),todoStep("todo-complete","completed","completed"),{reply:true});intentDecision="same_task";
    const todoNew=await send("流萤，接着把还没完成的笔记做完吧",todoOld.ack.runId);await settleWrites(todoNew.ack.runId,["note-b-once"]);
    const newPairs=(await transcript.read(id)).entries.filter(e=>e.runId===todoNew.ack.runId&&e.kind==="tool_result");
    expect(newPairs.map(e=>e.kind==="tool_result"&&[e.payload.toolCallId,e.payload.outcome])).toEqual([["note-a-duplicate-probe","not_executed"],["note-b-once","success"],["todo-complete","success"]]);
    expect(runStore.get(todoNew.ack.runId)).toMatchObject({status:"completed",resumedFromRunId:todoOld.ack.runId,state:{uncertainEffects:[],priorCompletedEffectKeys:[aKey],todoItems:[{id:"a",status:"completed"},{id:"b",status:"completed"}]}});
    expect(runStore.get(todoNew.ack.runId)?.recoveryReason).toBeUndefined();
    expect(await invoke(IPC.AGENT_RUN_GET_INTERRUPTED,id)).toBeNull();expect(plan.getPlanState(id)).toBe("NORMAL");
    if(nativeWrites){expect(fs.readFileSync(path.join(project,"todo-fixture-a.txt"),"utf8")).toBe("Verified synthetic a");expect(fs.readFileSync(path.join(project,"todo-fixture-b.txt"),"utf8")).toBe("Verified synthetic b");}
    else expect(executions.slice(-2)).toEqual(["todo-note-a","todo-note-b"]);

    // Native Responses SMH: genuinely admitted recovery with current workspace and live Code plan,
    // not old JSON transcripts. The provider wire has exactly one current Plan and Effort fact.
    const nativeProfile={id:"offline-continuity",provider:"ChatGPT(OpenAI)",model:"gpt-5.2",baseUrl:"https://api.openai.com/v1",apiKey:"synthetic-only",explicitTransport:"responses" as const,contextWindowTokens:128000,harnessTier:"standard" as const};
    Object.assign(settings,nativeProfile,{modelProfiles:[nativeProfile],defaultModelProfileId:nativeProfile.id});
    sessionId=invoke(IPC.CHATS_CREATE,{mode:"code"}).id;id=sessionId;
    expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:id,mode:"code",rendererTargetId:"239-main"})).toBe(true);
    edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[project]});
    const nativePick=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"code",sessionId:id});
    expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:nativePick.path,selectionRef:nativePick.selectionRef})).toMatchObject({ok:true});
    const nativeAuthority=store.captureWorkspaceBindingForRun(id,"code")!;
    expect(plan.enterPlanDiscussing(id,project,nativeAuthority).ok).toBe(true);
    const nativeStart=requests.length;sequence.push({disconnect:true});
    const nativeOld=await send("Discuss the calendar fixture together");await idle();
    const nativeJournal=runStore.get(nativeOld.ack.runId)!;
    expect(nativeJournal).toMatchObject({status:"interrupted",recoveryReason:"model_interrupted"});
    expect(plan.getPlanState(id)).toBe("PLAN_DISCUSSING");
    const firstNative=requests.slice(nativeStart).find(body=>Array.isArray(body.input));
    expect(firstNative).toBeDefined();
    sequence.length=0;sequence.push({reply:"Calendar fixture discussion"});intentDecision="same_task";
    const nativeResumeStart=requests.length;
    const nativeResumed=await send("Please continue discussing that same calendar fixture",nativeOld.ack.runId);await idle();
    const resumedNativeBodies=requests.slice(nativeResumeStart);
    expect(resumedNativeBodies).toHaveLength(2); // One model-only intent decision and one actual SMH request.
    const resumedNative=resumedNativeBodies.at(-1);
    expect(resumedNative.instructions).toBe(firstNative.instructions);
    for(const body of [firstNative,resumedNative]){
      const input=JSON.stringify(body.input);
      expect(input.split("[EFFORT_POLICY]").length-1).toBe(1);
      expect(input.split("[PLAN_STATE]").length-1).toBe(1);
      expect(input).toContain("Standard");expect(input).toContain("PLAN_DISCUSSING");
    }
    expect(JSON.stringify(resumedNative.input)).toContain("[RECOVERY_CONTEXT]");
    expect(runStore.get(nativeResumed.ack.runId)).toMatchObject({status:"completed",resumedFromRunId:nativeOld.ack.runId,
      cache:{cacheEpoch:nativeJournal.cache.cacheEpoch+1,epochReason:"recovery"},request:{promptFingerprint:nativeJournal.request.promptFingerprint}});
    expectPriorCheckpointUnchanged(nativeJournal);

    // The explicit new planning goal must not enter the old-task intent classifier.
    // Existing ordinary #265 continuity above still has precisely its original wire behavior.
    sequence.length=0;sequence.push({disconnect:true});
    const left=await send("Discuss a separate synthetic calendar");await idle();
    expect(runStore.get(left.ack.runId)).toMatchObject({status:"interrupted"});
    plan.markUserPlanning(id);
    expectedUser="Plan a new calendar review";
    const freshUser=randomUUID(),freshReply=randomUUID();
    expect(await invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:id,entry:{id:freshUser,rawContent:expectedUser,visibleContent:expectedUser,planningOnly:true}}))
      .toMatchObject({ok:true,enqueued:true,queue:[{planIntent:{sessionId:id,bindingId:nativeAuthority.binding.bindingId}}]});
    expect(await invoke(IPC.CHATS_PENDING_CLAIM,id)).toMatchObject({ok:true,claimed:true,userMessage:{planIntent:{sessionId:id}}});
    expect(await invoke(IPC.CHATS_APPEND,{id,message:{id:freshReply,role:"model",content:"",answersUserMessageId:freshUser,at:Date.now()}})).toMatchObject({id});
    const plannedCount=requests.length;sequence.length=0;sequence.push({reply:"New calendar plan discussion"});
    const planned=await invoke(IPC.AGUI_RUN,{sessionId:id,mode:"code",messages:[{role:"user",content:expectedUser}],userTurnId:freshUser,assistantTurnId:freshReply});
    expect(planned).toMatchObject({success:true});expect(planned.resumedFromRunId).toBeUndefined();
    await idle();
    const afterPlanning=requests.length;
    await expect(invoke(IPC.AGUI_RUN,{sessionId:id,mode:"code",messages:[{role:"user",content:expectedUser}],userTurnId:freshUser,assistantTurnId:randomUUID()})).rejects.toThrow("PLAN_REQUEST_NEEDS_CONFIRMATION");
    expect(requests.length).toBe(afterPlanning);
    expect(await invoke(IPC.CHATS_PENDING_COMPLETE_DISPATCH,{sessionId:id,messageId:freshUser})).toMatchObject({ok:true,cleared:true});
    const planningBodies=requests.slice(plannedCount);
    expect(planningBodies).toHaveLength(1);
    expect(JSON.stringify(planningBodies[0].input)).toContain("PLAN_DISCUSSING");
    expect(JSON.stringify(planningBodies[0].instructions)).not.toContain("Classify only the current");
    expect(plan.getPlanState(id)).toBe("PLAN_DISCUSSING");
    expect(runStore.get(planned.runId)?.request.workCodeRecoveryEligible).not.toBe(true);

    // A queued request with a stale discussion can be stopped without starting any model,
    // even when its claimed row survives the plan state and is replayed.
    plan.markUserPlanning(id);
    const staleUser=randomUUID(),staleReply=randomUUID();
    expect(await invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:id,entry:{id:staleUser,rawContent:"Plan stale topic",visibleContent:"Plan stale topic",planningOnly:true}})).toMatchObject({ok:true,enqueued:true});
    plan.exitPlanMode(id);
    expect(await invoke(IPC.CHATS_PENDING_CLAIM,id)).toMatchObject({ok:true,claimed:true});
    expect(await invoke(IPC.CHATS_APPEND,{id,message:{id:staleReply,role:"model",content:"",answersUserMessageId:staleUser,at:Date.now()}})).toMatchObject({id});
    const beforePlanningStop=requests.length;
    const staleRequest={sessionId:id,mode:"code",messages:[{role:"user",content:"Plan stale topic"}],userTurnId:staleUser,assistantTurnId:staleReply};
    await expect(invoke(IPC.AGUI_RUN,staleRequest)).rejects.toThrow("PLAN_REQUEST_NEEDS_CONFIRMATION");
    expect(requests.length).toBe(beforePlanningStop);
    expect(await invoke(IPC.CHATS_PENDING_COMPLETE_DISPATCH,{sessionId:id,messageId:staleUser})).toMatchObject({ok:true,cleared:true});
    await expect(invoke(IPC.AGUI_RUN,staleRequest)).rejects.toThrow("PLAN_REQUEST_NEEDS_CONFIRMATION");
    expect(requests.length).toBe(beforePlanningStop);

    // Each persisted intent is tied to the same live permission and workspace grant.
    expect(plan.enterPlanDiscussing(id,project,store.captureWorkspaceBindingForRun(id,"code")!).ok).toBe(true);
    for(const mismatch of ["permission","workspace","session"] as const){
      plan.markUserPlanning(id);
      const queuedUser=randomUUID(),queuedReply=randomUUID();
      expect(await invoke(IPC.CHATS_PENDING_ENQUEUE,{sessionId:id,entry:{id:queuedUser,rawContent:"Discuss fixture",visibleContent:"Discuss fixture",planningOnly:true}})).toMatchObject({ok:true,enqueued:true});
      expect(await invoke(IPC.CHATS_PENDING_CLAIM,id)).toMatchObject({ok:true,claimed:true});
      if(mismatch==="permission"){
        expect(await invoke(IPC.PERMISSION_SET_LEVEL,"read-only")).toMatchObject({ok:true});
      }else if(mismatch==="workspace"){
        edge.dialog.mockResolvedValueOnce({canceled:false,filePaths:[project]});
        const rebound=await invoke(IPC.CHATS_PICK_WORKSPACE_FOLDER,{purpose:"bind-session",mode:"code",sessionId:id});
        expect(await invoke(IPC.CHATS_SET_WORKSPACE,{sessionId:id,workspaceRoot:rebound.path,selectionRef:rebound.selectionRef})).toMatchObject({ok:true});
      }else{
        const unrelated=invoke(IPC.CHATS_CREATE,{mode:"code"}).id;
        expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:unrelated,mode:"code",rendererTargetId:"239-main"})).toBe(true);
      }
      await expect(invoke(IPC.AGUI_RUN,{sessionId:id,mode:"code",messages:[{role:"user",content:"Discuss fixture"}],userTurnId:queuedUser,assistantTurnId:queuedReply})).rejects.toThrow("PLAN_REQUEST_NEEDS_CONFIRMATION");
      expect(requests.length).toBe(beforePlanningStop);
      expect(await invoke(IPC.CHATS_PENDING_COMPLETE_DISPATCH,{sessionId:id,messageId:queuedUser})).toMatchObject({ok:true,cleared:true});
      if(mismatch==="permission")expect(await invoke(IPC.PERMISSION_SET_LEVEL,"per-action")).toMatchObject({ok:true});
      if(mismatch==="workspace"){
        plan.exitPlanMode(id);
        expect(plan.enterPlanDiscussing(id,project,store.captureWorkspaceBindingForRun(id,"code")!).ok).toBe(true);
      }
      if(mismatch==="session")expect(await invoke(IPC.CHATS_SET_ACTIVE_SESSION,{sessionId:id,mode:"code",rendererTargetId:"239-main"})).toBe(true);
    }
  }finally{
    await close?.();vi.unstubAllGlobals();vi.unstubAllEnvs();
    fs.rmSync(base,{recursive:true,force:true});
  }
},60000);
