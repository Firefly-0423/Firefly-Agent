import { EventEmitter } from "node:events";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
import type { SideAguiRunRequest } from "./agui-bridge";
import type { SideSnapshot } from "../../../shared/side-chat";

const profile = vi.hoisted(() => ({ root: "", redirect: undefined as string | undefined, windows: [] as any[] }));
vi.mock("electron", () => ({ app: { getPath: () => profile.redirect ?? profile.root }, shell: { openPath: vi.fn() }, BrowserWindow: { getAllWindows: () => profile.windows } }));
beforeEach(() => { vi.resetModules(); profile.redirect = undefined; profile.windows = []; profile.root = fs.mkdtempSync(join(tmpdir(), "side-ipc-contract-")); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(profile.root, { recursive: true, force: true }); });

async function fixture() {
  const store = await import("../sessions/chats-store"); store.initialize();
  const { getConversationTranscriptStore } = await import("../../conversation/transcript/conversation-transcript-store");
  const { createActiveChatTargetRegistry } = await import("../../platform/interaction/active-chat-target");
  const { createIpcScope } = await import("../../base/ipc/ipc-scope");
  const { registerSideChatIpc } = await import("./side-chat-ipc");
  const primary = store.createSession({ mode: "code", modelProfileId: "saved-model", initialMessages: [
    { id: "primary-u", role: "user", content: "PRIMARY_ONLY_SECRET", at: 1 },
  ] });
  const sent: any[] = [];
  const sender = Object.assign(new EventEmitter(), { id: 8, mainFrame: {}, isDestroyed: () => false,
    send: vi.fn((channel: string, event: any) => sent.push({ channel, event })) });
  profile.windows = [{ webContents: sender }];
  const other = Object.assign(new EventEmitter(), { id: 9, mainFrame: {}, isDestroyed: () => false, send: vi.fn() });
  const caller = { sender: sender as never, senderFrame: sender.mainFrame as never };
  const targets = createActiveChatTargetRegistry();
  targets.setActive({ sender: sender as never, sessionId: primary.id, mode: "code", rendererTargetId: "foreground" });
  const scope = {}, doc = new AbortController(), model = new AbortController();
  const handlers = new Map<string, (...args: any[]) => any>();
  const routes = createIpcScope({ handle: (channel, fn) => handlers.set(channel, fn), on() {}, removeHandler: channel => handlers.delete(channel), removeListener() {} });
  const transcript = getConversationTranscriptStore(profile.root);
  let holdAck = false, failAdmission = false;
  const runs: { request: SideAguiRunRequest; runId: string; finishAck(): void }[] = [];
  const ingress = { startSide: vi.fn(async (_invocation: unknown, _key: string, request: SideAguiRunRequest) => {
    if (failAdmission) throw Error("PRIVATE_RAW_PROVIDER_ERROR");
    const runId = "side-run-fixture-" + (runs.length + 1);
    let finishAck!: () => void; const ack = new Promise<void>(resolve => { finishAck = resolve; });
    runs.push({ request, runId, finishAck });
    request.onPacket({ type: "RUN_STARTED", runId });
    if (holdAck) await ack;
    return { success: true, runId, mainOwnsTerminal: true };
  }) };
  const controller = registerSideChatIpc({
    targets, getChatWindow: () => ({ webContents: sender as never, isDestroyed: () => false }),
    getDocumentSignal: (_invocation: unknown, key: string) => key === "page-key" ? doc.signal : undefined,
    readParent: (id: string) => id === primary.id ? { id, mode: "code", modelProfileId: "saved-model", scope, selectionRevision: 0 } : null,
    acquireModelLease: () => ({ signal: model.signal, release() {} }), onParentAuthorityChanged: () => () => {},
    parentFileAccessLevel: () => "per-action", readParentWorkspace: () => ({bindingId:"selected-workspace",root:profile.root,current:()=>true}),
    inspectTask: vi.fn((lease, target) => {
      if (lease.parentSessionId !== primary.id || target.taskId !== "task-live" || target.childRunId !== "run-live") throw Error("TASK_UNAVAILABLE");
      return { taskId: target.taskId, childRunId: target.childRunId } as never;
    }),
    configureTask: vi.fn((lease, target, patch) => {
      if (lease.parentSessionId !== primary.id || target.taskId !== "task-live" || target.childRunId !== "run-live") throw Error("TASK_UNAVAILABLE");
      return { taskId: target.taskId, childRunId: target.childRunId, controls: patch } as never;
    }),
    ingress, deleteTemporaryTranscript: (id: string) => transcript.deleteConversation(id),
  }, routes);
  const invoke = (channel: string, payload: unknown, event = caller, pageKey = "page-key") =>
    Promise.resolve().then(() => handlers.get(channel)!(event, pageKey, payload));
  const open = () => invoke(IPC.SIDE_CHAT_OPEN, primary.id) as Promise<SideSnapshot>;
  const keyOf = ({ sideId, generation }: SideSnapshot) => ({ sideId, generation });
  const emit = (index: number, delta: string) => runs[index].request.onPacket({ type: "TEXT_MESSAGE_CONTENT", runId: runs[index].runId, delta });
  const finish = async (index: number, status: "success" | "cancelled" | "runtime_error", text: string, saved = true) => {
    const { request, runId } = runs[index];
    const s = store.getSession(request.lease.sessionId)!;
    if (saved) {
      store.upsertMessage(s.id, { ...s.messages.at(-1)!, content: text });
      await transcript.append(s.id, { id: request.userTurnId, kind: "user", turnId: request.userTurnId, revision: 1, payload: { text: s.messages.at(-2)!.content } });
    }
    request.onSettled({ runId, status, saved });
  };
  return { store, primary, caller, other, sender, sent, targets, doc, model, routes, transcript, runs, ingress, invoke, open, keyOf, emit, finish, controller,
    holdAck: () => { holdAck = true; }, failAdmission: () => { failAdmission = true; } };
}
describe("Main-owned side chat IPC", () => {
  it("projects only the real pending approval from the current private run and resolves it through that owner", async () => {
    const f = await fixture();
    const permission = await import("../../platform/permission/permission");
    let sideRun: string | undefined, finished = false;
    try {
      const opened=await f.open(), key=f.keyOf(opened);
      f.holdAck();
      const pendingAck=f.invoke(IPC.SIDE_CHAT_SEND,{...key,intentId:opened.nextIntentId,text:"Read fixture"});
      await vi.waitFor(()=>expect(f.runs).toHaveLength(1));
      sideRun=f.runs[0].runId;
      const request = { risk:"fs-read" as const, toolId:"read_file", toolName:"Read file", toolDescription:"Read a selected file",
        args:{path:join(profile.root,"fixture.txt"),content:"NONDISPLAY_PRIVATE_BODY"} };
      const foreign=permission.requestApproval({...request,runId:"main-foreign"});
      const promised=permission.requestApproval({...request,runId:sideRun},f.runs[0].request.signal);
      const cards=f.sent.filter(x=>x.channel===IPC.PERMISSION_APPROVAL_REQUEST).map(x=>x.event);
      const mine=cards.find(x=>x.runId===sideRun), unrelated=cards.find(x=>x.runId==="main-foreign");
      expect(mine).toBeDefined();expect(unrelated).toBeDefined();
      const { toastEvents } = await import("../../platform/interaction/toast-events");
      // Even a mismatched internal notification is not waiter authority.
      toastEvents.publishApprovalPending({...unrelated,runId:sideRun});
      const status=await f.invoke(IPC.SIDE_CHAT_STATUS,key) as SideSnapshot & { pendingApprovals?: unknown[] };
      expect(status.pendingApprovals).toEqual([expect.objectContaining({ id:mine.id, runId:sideRun, toolId:"read_file",
        args:{path:request.args.path} })]);
      expect(JSON.stringify(status)).not.toContain("NONDISPLAY_PRIVATE_BODY");
      expect(JSON.stringify(status)).not.toContain(unrelated.id);
      // The owner snapshot recovers a genuine pre-ACK approval without inventing a run identity.
      f.runs[0].finishAck();const ack=await pendingAck;
      const notice=f.sent.find(x=>x.channel===IPC.SIDE_CHAT_EVENT&&x.event.type==="approval");
      expect(notice?.event).toMatchObject({...key,intentId:ack.intentId,runId:sideRun,type:"approval"});
      expect(JSON.stringify(notice?.event)).not.toContain(mine.id);
      const decision={...key,intentId:ack.intentId,runId:sideRun,approvalId:mine.id,allowed:false};
      const resolve=IPC.SIDE_CHAT_APPROVAL_RESOLVE;
      for(const bad of [{...decision,runId:"side-run-other"},{...decision,approvalId:unrelated.id},{...decision,allowed:"true"},{...decision,generation:99}])
        expect(await f.invoke(resolve,bad)).toEqual({ok:false});
      expect(await f.invoke(resolve,decision,f.caller,"stale-page")).toEqual({ok:false});
      expect(await f.invoke(resolve,decision,{sender:f.other as never,senderFrame:f.other.mainFrame as never})).toEqual({ok:false});
      expect(permission.getPendingApproval(mine.id)).toBeDefined();
      const { createSideChatApi } = await import("../../../preload/inspector-bridges");
      const renderer = createSideChatApi({
        invoke: (channel, pageKey, payload) => {
          if(typeof pageKey!=="string")throw Error("test requires an actual page key");
          return f.invoke(channel, payload, f.caller, pageKey);
        },
        on: vi.fn(), removeListener: vi.fn(),
      }, "page-key");
      expect(await renderer.resolveApproval(decision)).toEqual({ok:true});
      await expect(promised).resolves.toBe(false);
      expect((await f.invoke(IPC.SIDE_CHAT_STATUS,key)).pendingApprovals??[]).toEqual([]);
      expect(await f.invoke(resolve,decision)).toEqual({ok:false});
      expect(permission.getPendingApproval(unrelated.id)).toBeDefined();
      permission.answerApproval(unrelated.id,false); await expect(foreign).resolves.toBe(false);
      const next=permission.requestApproval({...request,runId:sideRun},f.runs[0].request.signal);
      const approved=(await f.invoke(IPC.SIDE_CHAT_STATUS,key)).pendingApprovals[0];
      expect(await f.invoke(resolve,{...decision,approvalId:approved.id,allowed:true})).toEqual({ok:true});
      await expect(next).resolves.toBe(true);
      await f.finish(0,"success","finished");finished=true;
      expect((await f.invoke(IPC.SIDE_CHAT_STATUS,key)).pendingApprovals??[]).toEqual([]);
    } finally {
      // Resolve any real test waiter left by a failing assertion without granting it.
      for(const card of f.sent.filter(x=>x.channel===IPC.PERMISSION_APPROVAL_REQUEST))permission.answerApproval(card.event.id,false);
      if(sideRun){f.runs[0].finishAck();if(!finished)await f.finish(0,"cancelled","");}
      await f.controller.dispose();f.routes.dispose();f.targets.dispose();
    }
  });
  it.each(["cancel","revoke"] as const)("settles an actual side approval on %s and rejects a stale decision", async action=>{
    const f=await fixture();
    const permission=await import("../../platform/permission/permission");
    let finished=false;
    try{
      const opened=await f.open(),key=f.keyOf(opened);
      const ack=await f.invoke(IPC.SIDE_CHAT_SEND,{...key,intentId:opened.nextIntentId,text:"Read fixture"});
      const pending=permission.requestApproval({runId:ack.runId,risk:"fs-read",toolId:"read_file",toolName:"Read",toolDescription:"Fixture",args:{path:join(profile.root,"fixture.txt")}},f.runs[0].request.signal).then(value=>({value}),()=>({cancelled:true}));
      const card=f.sent.find(x=>x.channel===IPC.PERMISSION_APPROVAL_REQUEST&&x.event.runId===ack.runId)!.event;
      expect((await f.invoke(IPC.SIDE_CHAT_STATUS,key)).pendingApprovals).toEqual([expect.objectContaining({id:card.id})]);
      if(action==="cancel")await f.invoke(IPC.SIDE_CHAT_CANCEL,{...key,intentId:ack.intentId,runId:ack.runId});
      else f.doc.abort();
      await expect(pending).resolves.toEqual({cancelled:true});
      expect(await f.invoke(IPC.SIDE_CHAT_APPROVAL_RESOLVE,{...key,intentId:ack.intentId,runId:ack.runId,approvalId:card.id,allowed:true})).toEqual({ok:false});
      expect(permission.getPendingApproval(card.id)).toBeUndefined();
      await f.finish(0,"cancelled","");finished=true;
    }finally{
      for(const card of f.sent.filter(x=>x.channel===IPC.PERMISSION_APPROVAL_REQUEST))permission.answerApproval(card.event.id,false);
      if(f.runs.length&&!finished)await f.finish(0,"cancelled","");
      await f.controller.dispose();f.routes.dispose();f.targets.dispose();
    }
  });

  it("exposes all nine literal handlers to the existing IPC contract scanner", async () => {
    const { findIpcChannelUses } = await import("../../app/ipc-contract-scanner.test-support");
    const file = "src/main/features/chat/side-chat-ipc.ts";
    const uses = findIpcChannelUses(file, fs.readFileSync(new URL("./side-chat-ipc.ts", import.meta.url), "utf8"));
    expect(uses.filter(use => use.kind === "handle").map(use => use.channel).sort()).toEqual([
      "SIDE_CHAT_APPROVAL_RESOLVE", "SIDE_CHAT_CANCEL", "SIDE_CHAT_CLOSE", "SIDE_CHAT_CONFIGURE", "SIDE_CHAT_OPEN", "SIDE_CHAT_SEND", "SIDE_CHAT_STATUS", "SIDE_TASK_CONFIGURE", "SIDE_TASK_STATUS",
    ]);
    // Normal run frames and the metadata-only retirement use the same frozen outbound channel.
    expect(uses.filter(use => use.kind === "outbound").map(use => use.channel)).toEqual(["SIDE_CHAT_EVENT", "SIDE_CHAT_EVENT"]);
  });

  it("keeps the original active run while applying the chosen profile and level to the next private turn", async () => {
    const f = await fixture();
    try {
      const opened = await f.open(), key = f.keyOf(opened);
      expect(opened.controls).toMatchObject({workspaceBound:true, fileAccessLevel:"per-action", modelProfileId:"saved-model"});
      await f.invoke(IPC.SIDE_CHAT_SEND,{...key,intentId:opened.nextIntentId,text:"one"});
      const requested = {modelProfileId:"second",fileAccessLevel:"read-only"};
      expect((await f.invoke(IPC.SIDE_CHAT_CONFIGURE,{...key,...requested})).controls).toMatchObject({modelProfileId:"saved-model",pending:requested});
      expect(f.runs[0].request.lease.modelProfileId).toBe("saved-model");
      await f.finish(0,"success","first");
      const next = await f.invoke(IPC.SIDE_CHAT_STATUS,key);
      await f.invoke(IPC.SIDE_CHAT_SEND,{...key,intentId:next.nextIntentId,text:"two"});
      expect(f.runs[1].request.lease.modelProfileId).toBe("second");
      expect(f.runs[1].request.lease.fileAccessLevel).toBe("read-only");
      expect(f.store.getSession(f.runs[1].request.lease.sessionId)?.modelProfileId).toBe("second");
      expect(f.store.getSession(f.primary.id)?.modelProfileId).toBe("saved-model");
      await f.finish(1,"success","second");
    } finally { await f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });
  it("reports a pending provider until the true active-round rebind, then emits one content-free controls notification", async () => {
    const f = await fixture();let completed=false;
    try {
      const opened=await f.open(),key=f.keyOf(opened);
      const identity=await f.invoke(IPC.SIDE_CHAT_SEND,{...key,intentId:opened.nextIntentId,text:"work"});
      const lease=f.runs[0].request.lease;
      const patch={modelProfileId:"second"};
      expect((await f.invoke(IPC.SIDE_CHAT_CONFIGURE,{...key,...patch})).controls)
        .toMatchObject({modelProfileId:"saved-model",pending:patch});
      lease.applyPending(); // configuration saved, but new memory/transport is still being prepared
      expect((await f.invoke(IPC.SIDE_CHAT_STATUS,key)).controls)
        .toMatchObject({modelProfileId:"saved-model",pending:patch});
      expect(f.sent.filter(x=>x.event.type==="controls")).toHaveLength(0);
      lease.notifyModelActivated("side-run-wrong","second");
      lease.notifyModelActivated(identity.runId,"wrong-model");
      expect(f.sent.filter(x=>x.event.type==="controls")).toHaveLength(0);
      lease.notifyModelActivated(identity.runId,"second");
      lease.notifyModelActivated(identity.runId,"second");
      const notifications=f.sent.filter(x=>x.event.type==="controls");
      expect(notifications).toEqual([{channel:IPC.SIDE_CHAT_EVENT,event:{...identity,seq:expect.any(Number),type:"controls"}}]);
      const running=await f.invoke(IPC.SIDE_CHAT_STATUS,key);
      expect(running.phase).toBe("running");
      expect(running.controls.modelProfileId).toBe("second");expect(running.controls.pending).toBeUndefined();
      f.emit(0,"visible new model answer");
      expect(notifications[0].event.seq).toBeLessThan(f.sent.at(-1).event.seq);
      await f.finish(0,"success","visible new model answer");completed=true;
      lease.notifyModelActivated(identity.runId,"second");
      expect(f.sent.filter(x=>x.event.type==="controls")).toHaveLength(1);
    }finally{
      if(!completed&&f.runs.length)await f.finish(0,"cancelled","");
      await f.controller.dispose();f.routes.dispose();f.targets.dispose();
    }
  });
  it("admits task controls only through the original document and the exact real task pair", async () => {
    const f = await fixture();
    try {
      const key = f.keyOf(await f.open()), target = {...key,taskId:"task-live",childRunId:"run-live"};
      expect(await f.invoke(IPC.SIDE_TASK_STATUS,target)).toMatchObject({taskId:"task-live",childRunId:"run-live"});
      expect(await f.invoke(IPC.SIDE_TASK_CONFIGURE,{...target,modelProfileId:"second"})).toMatchObject({controls:{modelProfileId:"second"}});
      for (const payload of [{...target,childRunId:"other"}, {...target,workspaceRoot:"E:/other"}, {...target,parentSessionId:"other"}])
        await expect(f.invoke(IPC.SIDE_TASK_STATUS,payload)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      await expect(f.invoke(IPC.SIDE_TASK_CONFIGURE,{...target,modelProfileId:"second"},f.caller,"stale")).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      for (const invalid of [{...key,fileAccessLevel:"full"}, {...key,modelProfileId:""}, {...key,apiKey:"x"}, key])
        await expect(f.invoke(IPC.SIDE_CHAT_CONFIGURE,invalid)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
    } finally { await f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });
  it("uses host intent and turn identities, isolates text/snapshot, and deduplicates only the exact original send", async () => {
    const f = await fixture();
    try {
      const opened = await f.open(), key = f.keyOf(opened);
      expect(opened).toMatchObject({ phase: "idle", messages: [], nextIntentId: expect.any(String), seq: 0 });
      expect(await f.open()).toEqual(opened);
      await expect(f.invoke(IPC.SIDE_CHAT_OPEN, f.primary.id, { sender: f.other as never, senderFrame: f.other.mainFrame as never })).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      await expect(f.invoke(IPC.SIDE_CHAT_STATUS, key, f.caller, "old-page")).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      await expect(f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: "forged", text: "FORGED" })).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      const intent = { ...key, intentId: opened.nextIntentId!, text: "SIDE_QUESTION" };
      await expect(f.invoke(IPC.SIDE_CHAT_SEND, { ...intent, history: [{ role: "user", content: "PRIMARY_COPY" }] })).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      await expect(f.invoke(IPC.SIDE_CHAT_SEND, { ...intent, text: "你".repeat(6000) })).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      expect(f.ingress.startSide).not.toHaveBeenCalled();
      f.holdAck();
      const pending = f.invoke(IPC.SIDE_CHAT_SEND, intent);
      await vi.waitFor(() => expect(f.runs).toHaveLength(1));
      const duplicate = f.invoke(IPC.SIDE_CHAT_SEND, intent);
      await expect(f.invoke(IPC.SIDE_CHAT_SEND, { ...intent, text: "different" })).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      const { request, runId, finishAck } = f.runs[0];
      expect(request.lease.sessionId).not.toBe(f.primary.id);
      expect(f.store.listSessions().map(row => row.id)).toEqual([f.primary.id]);
      expect(fs.existsSync(join(profile.root, "firefly-chats", "sessions", request.lease.sessionId + ".json"))).toBe(false);
      request.onPacket({ type: "REASONING_MESSAGE_CONTENT", runId, delta: "HIDDEN_REASONING" });
      request.onPacket({ type: "TEXT_MESSAGE_CONTENT", runId: "side-run-wrong", delta: "WRONG_RUN" });
      f.emit(0, "SIDE_ANSWER");
      const during = await f.invoke(IPC.SIDE_CHAT_STATUS, key) as SideSnapshot;
      expect(during.messages.map(row => row.text)).toEqual(["SIDE_QUESTION", "SIDE_ANSWER"]);
      expect(during.nextIntentId).toBeUndefined();
      expect(JSON.stringify([during, f.sent])).not.toContain(request.lease.sessionId);
      expect(JSON.stringify([during, f.sent])).not.toContain("PRIMARY_ONLY_SECRET");
      expect(JSON.stringify([during, f.sent])).not.toContain("HIDDEN_REASONING");
      expect(JSON.stringify([during, f.sent])).not.toContain("WRONG_RUN");
      finishAck(); const result = await pending; expect(await duplicate).toEqual(result);
      expect(result).toMatchObject({ ...key, intentId: intent.intentId, runId, assistantTurnId: request.assistantTurnId });
      expect(f.ingress.startSide).toHaveBeenCalledTimes(1);
      expect(await f.invoke(IPC.SIDE_CHAT_CANCEL, { ...key, intentId: intent.intentId, runId: "side-run-fake" })).toEqual({ ok: false });
      expect(request.signal.aborted).toBe(false);
      await f.finish(0, "success", "SIDE_ANSWER");
      const finished = await f.invoke(IPC.SIDE_CHAT_STATUS, key) as SideSnapshot;
      expect(finished).toMatchObject({ phase: "terminal", terminal: "success", nextIntentId: expect.any(String) });
      expect(finished.nextIntentId).not.toBe(intent.intentId);
      const eventSeq = f.sent.map(row => row.event.seq);
      expect(eventSeq).toEqual([...new Set(eventSeq)].sort((a, b) => a - b));
      expect(await f.invoke(IPC.SIDE_CHAT_SEND, intent)).toEqual(result);
      expect(f.ingress.startSide).toHaveBeenCalledTimes(1);
      expect(await f.invoke(IPC.SIDE_CHAT_CLOSE, key)).toEqual({ ok: true });
      expect(f.store.getSession(request.lease.sessionId)).toBeNull();
      expect((await f.transcript.read(request.lease.sessionId)).entries).toHaveLength(0);
      expect(f.store.getSession(f.primary.id)?.messages[0].content).toBe("PRIMARY_ONLY_SECRET");
    } finally { f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });

  it("revokes before late ACK, rejects re-open during real settlement, then permits a fresh generation only", async () => {
    const f = await fixture();
    try {
      const opened = await f.open(), key = f.keyOf(opened);
      f.holdAck();
      const pending = f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: opened.nextIntentId!, text: "FIRST_SIDE" });
      const pendingResult = expect(pending).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      await vi.waitFor(() => expect(f.runs).toHaveLength(1));
      const { request, finishAck } = f.runs[0];
      const closing = f.invoke(IPC.SIDE_CHAT_CLOSE, key);
      await vi.waitFor(() => expect(request.signal.aborted).toBe(true));
      const sent = f.sent.length;
      f.emit(0, "LATE_SIDE_DATA");
      expect(f.sent).toHaveLength(sent);
      await expect(f.open()).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      await expect(f.invoke(IPC.SIDE_CHAT_STATUS, key)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      expect(f.store.getSession(request.lease.sessionId)).not.toBeNull();
      finishAck(); await pendingResult;
      await f.finish(0, "cancelled", "");
      expect(await closing).toEqual({ ok: true });
      expect(f.store.getSession(request.lease.sessionId)).toBeNull();
      expect((await f.transcript.read(request.lease.sessionId)).entries).toHaveLength(0);
      const reopened = await f.open();
      expect(reopened.sideId).not.toBe(opened.sideId);
      expect(reopened.generation).toBeGreaterThan(opened.generation);
      expect(reopened.messages).toEqual([]);
      expect(await f.invoke(IPC.SIDE_CHAT_CLOSE, key)).toEqual({ ok: false });
      await f.invoke(IPC.SIDE_CHAT_CLOSE, f.keyOf(reopened));
    } finally { f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });

  it("cuts a large Unicode delta at an explicit byte boundary and stops only that side run", async () => {
    const f = await fixture();
    try {
      const opened = await f.open(), key = f.keyOf(opened);
      await f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: opened.nextIntentId!, text: "short" });
      f.emit(0, "你".repeat(8000));
      const s = await f.invoke(IPC.SIDE_CHAT_STATUS, key) as SideSnapshot;
      expect(s.truncated).toBe(true);
      expect(Buffer.byteLength(s.messages.at(-1)!.text)).toBeLessThanOrEqual(16 * 1024);
      expect(s.messages.at(-1)!.text).not.toContain("\ufffd");
      expect(f.runs[0].request.signal.aborted).toBe(true);
      await f.finish(0, "cancelled", s.messages.at(-1)!.text);
      const terminal = await f.invoke(IPC.SIDE_CHAT_STATUS, key) as SideSnapshot;
      expect(terminal.nextIntentId).toBeUndefined();
      expect(terminal.safeCode).toBe("SIDE_CHAT_OUTPUT_LIMIT");
      await f.invoke(IPC.SIDE_CHAT_CLOSE, key);
    } finally { f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });

  it("allows intent-only cancellation strictly before ACK and requires the current exact run after ACK", async () => {
    const f = await fixture();
    try {
      const opened = await f.open(), key = f.keyOf(opened);
      f.holdAck();
      const firstIntent = opened.nextIntentId!;
      const first = f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: firstIntent, text: "first" });
      await vi.waitFor(() => expect(f.runs).toHaveLength(1));
      const firstRun = f.runs[0];
      expect(await f.invoke(IPC.SIDE_CHAT_CANCEL, { ...key, intentId: firstIntent })).toEqual({ ok: true });
      expect(firstRun.request.signal.aborted).toBe(true);
      firstRun.finishAck(); await first;
      await f.finish(0, "cancelled", "");
      const next = await f.invoke(IPC.SIDE_CHAT_STATUS, key) as SideSnapshot;
      const secondIntent = next.nextIntentId!;
      expect(secondIntent).not.toBe(firstIntent);
      const second = f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: secondIntent, text: "second" });
      await vi.waitFor(() => expect(f.runs).toHaveLength(2));
      const secondRun = f.runs[1]; secondRun.finishAck();
      const ack = await second;
      expect(await f.invoke(IPC.SIDE_CHAT_CANCEL, { ...key, intentId: firstIntent, runId: firstRun.runId })).toEqual({ ok: false });
      expect(await f.invoke(IPC.SIDE_CHAT_CANCEL, { ...key, intentId: secondIntent })).toEqual({ ok: false });
      expect(await f.invoke(IPC.SIDE_CHAT_CANCEL, { ...key, intentId: secondIntent, runId: firstRun.runId })).toEqual({ ok: false });
      expect(secondRun.request.signal.aborted).toBe(false);
      expect(await f.invoke(IPC.SIDE_CHAT_CANCEL, { ...key, intentId: secondIntent, runId: ack.runId })).toEqual({ ok: true });
      expect(secondRun.request.signal.aborted).toBe(true);
      await f.finish(1, "cancelled", "");
      await f.invoke(IPC.SIDE_CHAT_CLOSE, key);
    } finally { f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });

  it("sends metadata-only retirement to the same document on an idle or acknowledged side revocation", async () => {
    const idle = await fixture();
    try {
      const opened = await idle.open(), key = idle.keyOf(opened);
      idle.model.abort();
      expect(idle.doc.signal.aborted).toBe(false);
      expect(idle.sent).toEqual([{ channel: IPC.SIDE_CHAT_EVENT, event: { ...key, seq: 1, type: "revoked" } }]);
      await expect(idle.invoke(IPC.SIDE_CHAT_STATUS, key)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
    } finally { await idle.controller.dispose(); idle.routes.dispose(); idle.targets.dispose(); }

    const active = await fixture();
    try {
      const opened = await active.open(), key = active.keyOf(opened);
      await active.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: opened.nextIntentId!, text: "PRIVATE_SIDE_QUESTION" });
      active.emit(0, "PRIVATE_SIDE_VISIBLE");
      const before = await active.invoke(IPC.SIDE_CHAT_STATUS, key) as SideSnapshot;
      const { request } = active.runs[0];
      expect(before.messages.at(-1)?.text).toBe("PRIVATE_SIDE_VISIBLE");
      active.model.abort();
      expect(request.signal.aborted).toBe(true);
      expect(active.doc.signal.aborted).toBe(false);
      const control = active.sent.at(-1);
      expect(control).toEqual({ channel: IPC.SIDE_CHAT_EVENT, event: { ...key, seq: before.seq + 1, type: "revoked" } });
      expect(JSON.stringify(control)).not.toContain(request.lease.sessionId);
      const length = active.sent.length;
      active.emit(0, "LATE_PRIVATE_DELTA");
      expect(active.sent).toHaveLength(length);
      await expect(active.invoke(IPC.SIDE_CHAT_STATUS, key)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      await active.finish(0, "cancelled", "");
      await vi.waitFor(() => expect(active.store.getSession(request.lease.sessionId)).toBeNull());
      expect(active.sent).toHaveLength(length);
    } finally { await active.controller.dispose(); active.routes.dispose(); active.targets.dispose(); }
  });

  it("does not send retirement or late text to a document that has actually been revoked", async () => {
    const f = await fixture();
    try {
      const opened = await f.open(), key = f.keyOf(opened);
      await f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: opened.nextIntentId!, text: "private" });
      const before = f.sent.length, { request } = f.runs[0];
      f.doc.abort();
      expect(request.signal.aborted).toBe(true);
      f.emit(0, "LATE_DOCUMENT_TEXT");
      expect(f.sent).toHaveLength(before);
      await f.finish(0, "cancelled", "");
      await vi.waitFor(() => expect(f.store.getSession(request.lease.sessionId)).toBeNull());
    } finally { await f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });

  it("purges the original volatile transcript without re-resolving a changed Electron storage path", async () => {
    const f = await fixture();
    // Compare every ordinary file and directory in this isolated fixture, not just the side JSON filename.
    const diskTree = (root: string): unknown[] => fs.readdirSync(root, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
        const child = join(root, entry.name);
        return [entry.name, entry.isDirectory() ? diskTree(child) : fs.readFileSync(child).toString("base64")];
      });
    try {
      await f.transcript.append(f.primary.id, { id: "primary-history", kind: "user", turnId: "primary-u", revision: 1, payload: { text: "PRIMARY_ONLY_SECRET" } });
      const before = diskTree(profile.root), primaryBefore = await f.transcript.read(f.primary.id);
      const opened = await f.open(), key = f.keyOf(opened);
      await f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: opened.nextIntentId!, text: "PRIVATE_VOLATILE_SIDE" });
      await f.finish(0, "success", "side answer");
      const id = f.runs[0].request.lease.sessionId;
      expect((await f.transcript.read(id)).entries).toHaveLength(1);
      expect(diskTree(profile.root)).toEqual(before);
      profile.redirect = join(profile.root, "unopened-alternate-root");
      expect(await f.invoke(IPC.SIDE_CHAT_CLOSE, key)).toEqual({ ok: true });
      expect(f.store.getSession(id)).toBeNull();
      expect((await f.transcript.read(id)).entries).toEqual([]);
      expect(await f.transcript.read(f.primary.id)).toEqual(primaryBefore);
      expect(f.store.getSession(f.primary.id)?.messages).toEqual(f.primary.messages);
      expect(fs.existsSync(profile.redirect)).toBe(false);
      expect(diskTree(profile.root)).toEqual(before);
      expect(f.ingress.startSide).toHaveBeenCalledTimes(1);
    } finally { profile.redirect = undefined; await f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });

  it("requires Clear instead of any later model send after an oversized complete volatile answer", async () => {
    const f = await fixture();
    try {
      const opened = await f.open(), key = f.keyOf(opened);
      await f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: opened.nextIntentId!, text: "short input" });
      const { request, runId } = f.runs[0], id = request.lease.sessionId;
      const s = f.store.getSession(id)!;
      // Emulate an already-materialized non-streaming provider reply, not a physical-memory guarantee.
      const oversized = "你".repeat(100000);
      expect(Buffer.byteLength(oversized)).toBeGreaterThan(256 * 1024);
      f.store.upsertMessage(id, { ...s.messages.at(-1)!, content: oversized });
      await f.transcript.append(id, { id: request.userTurnId, kind: "user", turnId: request.userTurnId, revision: 1, payload: { text: "short input" } });
      await f.transcript.append(id, { id: request.assistantTurnId, kind: "assistant", payload: { role: "assistant", content: oversized } });
      request.onSettled({ runId, status: "success", saved: true });
      const terminal = await f.invoke(IPC.SIDE_CHAT_STATUS, key) as SideSnapshot;
      expect(terminal.truncated).toBe(true);
      expect(terminal.nextIntentId).toBeUndefined();
      expect(Buffer.byteLength(terminal.messages.at(-1)!.text)).toBeLessThanOrEqual(16 * 1024);
      await expect(f.invoke(IPC.SIDE_CHAT_SEND, { ...key, intentId: "invented-next-intent", text: "must not send" })).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      expect(f.ingress.startSide).toHaveBeenCalledTimes(1);
      expect(await f.invoke(IPC.SIDE_CHAT_CLOSE, key)).toEqual({ ok: true });
      expect(f.store.getSession(id)).toBeNull();
      expect((await f.transcript.read(id)).entries).toHaveLength(0);
    } finally { await f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });

  it("sanitizes admission failure and never replays a failed intent", async () => {
    const f = await fixture();
    try {
      const opened = await f.open(), key = f.keyOf(opened);
      const intent = { ...key, intentId: opened.nextIntentId!, text: "side request" };
      f.failAdmission();
      await expect(f.invoke(IPC.SIDE_CHAT_SEND, intent)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      const s = await f.invoke(IPC.SIDE_CHAT_STATUS, key) as SideSnapshot;
      expect(s).toMatchObject({ phase: "unavailable", terminal: "runtime_error", safeCode: "SIDE_CHAT_UNAVAILABLE" });
      expect(JSON.stringify(s)).not.toContain("PRIVATE_RAW_PROVIDER_ERROR");
      expect(s.nextIntentId).toBeUndefined();
      await expect(f.invoke(IPC.SIDE_CHAT_SEND, intent)).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
      expect(f.ingress.startSide).toHaveBeenCalledTimes(1);
      await f.invoke(IPC.SIDE_CHAT_CLOSE, key);
    } finally { f.controller.dispose(); f.routes.dispose(); f.targets.dispose(); }
  });
});
