import { randomUUID } from "node:crypto";
import type { IpcMainInvokeEvent } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import type { SideChatKey, SideChatMessage, SideRevokedEvent, SideRunEvent, SideIntent, SideRunIdentity, SideSnapshot, SideTerminal } from "../../../shared/side-chat";
import type { LiveTaskView, SideControlPatch } from "../../../shared/side-session-controls";
import { createIpcScope, type IpcScope } from "../../base/ipc/ipc-scope";
import { ephemeralConversations } from "../../base/storage/ephemeral-conversations";
import type { ActiveChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import { createSideChatOwner, isLiveSideChatLease, isPrivateSideSession, type SideChatLease, type SideChatOwnerOptions } from "../../platform/interaction/side-chat-owner";
import * as chatsStore from "../sessions/chats-store";
import type { SideAguiIngress } from "./agui-bridge";
import type { ApprovalRequest } from "../../../shared/permission-approval";
import { answerApproval, getPendingApproval } from "../../platform/permission/permission";
import { toastEvents } from "../../platform/interaction/toast-events";

const MAX_TURN_BYTES = 16 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
const MAX_TURNS = 32;
const MAX_PRE_ACK_EVENTS = 128;
const MAX_PRE_ACK_BYTES = 128 * 1024;
const unavailable = (): never => { throw Error("SIDE_CHAT_UNAVAILABLE"); };
const nonce = () => "side-intent-" + randomUUID();
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function clip(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  const encoded = Buffer.from(text, "utf8");
  let end = Math.max(0, limit);
  // A cut through a UTF-8 code point must not add a replacement character or exceed the advertised limit.
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return encoded.subarray(0, end).toString("utf8");
}
function plain(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return unavailable();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some(key => typeof key !== "string" || !keys.includes(key) || !("value" in descriptors[key]!)))
    return unavailable();
  return value as Record<string, unknown>;
}
function keyFrom(value: Record<string, unknown>): SideChatKey {
  if (typeof value.sideId !== "string" || value.sideId.length > 128
      || typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 1) return unavailable();
  return { sideId: value.sideId, generation: value.generation };
}
const id = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
function patchFrom(value: Record<string, unknown>): SideControlPatch {
  const { modelProfileId, fileAccessLevel } = value;
  if (modelProfileId !== undefined && !id(modelProfileId) || fileAccessLevel !== undefined && fileAccessLevel !== "full" && fileAccessLevel !== "per-action" && fileAccessLevel !== "read-only"
      || modelProfileId === undefined && fileAccessLevel === undefined) return unavailable();
  return { ...(modelProfileId !== undefined ? {modelProfileId} : {}), ...(fileAccessLevel !== undefined ? {fileAccessLevel} : {}) };
}
type ChildTarget = { taskId: string; childRunId: string };
function childFrom(value: Record<string, unknown>): ChildTarget {
  if (!id(value.taskId) || !id(value.childRunId)) return unavailable();
  return {taskId:value.taskId, childRunId:value.childRunId};
}
function intentFrom(value: Record<string, unknown>): SideIntent {
  const key = keyFrom(value);
  if (typeof value.intentId !== "string" || value.intentId.length > 128) return unavailable();
  return { ...key, intentId: value.intentId };
}

interface Flight {
  intentId: string;
  effectiveModelProfileId:string;
  text: string;
  userTurnId: string;
  assistantTurnId: string;
  runId?: string;
  rendered: string;
  renderedBytes: number;
  /** IDs announced by the installed permission owner; waiter state remains in that owner. */
  approvalIds: Set<string>;
  controller: AbortController;
  ack: Promise<SideRunIdentity>;
  acknowledged: boolean;
  started: boolean;
  preAckEvents: number;
  preAckBytes: number;
  done: Promise<void>;
  settleDone(): void;
  terminal?: SideTerminal;
  saved?: boolean;
  safeCode?: string;
}
interface RecordState {
  lease: SideChatLease;
  origin: IpcMainInvokeEvent["sender"];
  frame: NonNullable<IpcMainInvokeEvent["senderFrame"]>;
  pageKey: string;
  document: AbortSignal;
  seq: number;
  nextIntentId?: string;
  intents: Map<string, Flight>;
  active?: Flight;
  last?: Flight;
  truncated: boolean;
}
type SideIpcOptions = Omit<SideChatOwnerOptions, "targets" | "createTemporary" | "onRevoked" | "onModelActivated"> & {
  targets: SideChatOwnerOptions["targets"] & Pick<ActiveChatTargetRegistry, "notifySessionDeleted">;
  inspectTask?(lease: SideChatLease, target: ChildTarget): LiveTaskView;
  configureTask?(lease: SideChatLease, target: ChildTarget, patch: SideControlPatch): LiveTaskView;
  ingress: SideAguiIngress;
  deleteTemporaryTranscript(conversationId: string): Promise<void>;
  deleteTemporaryExecution?(conversationId: string): void | Promise<void>;
  clearObservedParent?(): void;
};

/** Main owns the lease, exact private turn identities, bounded public projection and settlement.
 * The existing volatile Chat and transcript stores remain the only conversation authorities.
 */
export function registerSideChatIpc(options: SideIpcOptions, suppliedRoutes?: IpcScope) {
  const routes = suppliedRoutes ?? createIpcScope();
  const registered = new Set<string>();
  let record: RecordState | undefined;
  let disposed = false;
  const owner = createSideChatOwner({
    ...options,
    saveSideModel: (id, model) => isPrivateSideSession(id) && ephemeralConversations.has(id)
      && chatsStore.setSessionModelProfile(id, model)?.modelProfileId === model,
    createTemporary: modelProfileId => chatsStore.createSession({ mode: "chat", temporary: true, modelProfileId }),
    onModelActivated(lease,runId,profileId){
      const state=record,turn=state?.active;
      if(!state||state.lease!==lease||!turn||turn.runId!==runId||!live(state)||turn.terminal
          ||turn.controller.signal.aborted||turn.effectiveModelProfileId===profileId)return;
      turn.effectiveModelProfileId=profileId;
      publish(state,turn,{type:"controls"});
    },
    async onRevoked(lease) {
      const retired = record?.lease === lease ? record : undefined;
      if (retired) {
        record = undefined; // revoke content delivery before waiting on external settlement
        notifyRetiredDocument(retired);
      }
      let failed = false;
      try { options.clearObservedParent?.(); } catch { failed = true; }
      const running = retired?.active;
      if (running) {
        running.controller.abort();
        await running.done;
      }
      if (!isPrivateSideSession(lease.sessionId) || !ephemeralConversations.has(lease.sessionId)) throw Error("SIDE_CHAT_UNAVAILABLE");
      // Work/Code also owns volatile journal/tool outputs. Purge only the private side ID
      // after genuine terminal settlement, never the parent's persistent audit records.
      if (lease.mode !== "chat" && (running?.runId || retired?.last?.runId)) {
        try { await options.deleteTemporaryExecution?.(lease.sessionId); } catch { failed = true; }
      }
      try { options.targets.notifySessionDeleted(lease.sessionId); } catch { failed = true; }
      try { await options.deleteTemporaryTranscript(lease.sessionId); } catch { failed = true; }
      try {
        if (chatsStore.getSession(lease.sessionId) && !chatsStore.deleteSession(lease.sessionId)) failed = true;
      } catch { failed = true; }
      if (failed) throw Error("SIDE_CHAT_UNAVAILABLE");
    },
  });

  function notifyRetiredDocument(state: RecordState): void {
    try {
      // Lease authority is already revoked. Only a data-free control frame can reach
      // the exact original document, never a replaced frame or a navigated/reloaded page.
      const window = options.getChatWindow();
      if (!window || window.isDestroyed() || window.webContents !== state.origin || state.origin.isDestroyed()
          || state.origin.mainFrame !== state.frame || state.document.aborted
          || options.getDocumentSignal({ sender: state.origin, senderFrame: state.frame }, state.pageKey) !== state.document) return;
      const event: SideRevokedEvent = { ...state.lease.key, seq: ++state.seq, type: "revoked" };
      state.origin.send(IPC.SIDE_CHAT_EVENT, event);
    } catch { /* document is gone or unreachable; never send private data or redirect this control */ }
  }

  function requireRecord(event: IpcMainInvokeEvent, pageKey: string, key: SideChatKey): RecordState {
    const lease = owner.require(event, key, pageKey);
    if (!record || record.lease !== lease) return unavailable();
    return record;
  }
  function live(state: RecordState): boolean {
    return !disposed && record === state && isLiveSideChatLease(state.lease);
  }
  function projection(state: RecordState) {
    const session = chatsStore.getSession(state.lease.sessionId);
    if (!session || session.temporary !== true || session.mode !== "chat" || session.workspaceBinding)
      return unavailable();
    const messages: SideChatMessage[] = [];
    let total = 0, clipped = false;
    for (const row of session.messages.slice(0, MAX_TURNS * 2)) {
      if (row.role !== "user" && row.role !== "model") return unavailable();
      const raw = state.active?.assistantTurnId === row.id ? state.active.rendered : row.content;
      const text = clip(raw, Math.min(MAX_TURN_BYTES, MAX_TOTAL_BYTES - total));
      clipped ||= text !== raw;
      total += bytes(text);
      messages.push({ id: row.id, role: row.role === "user" ? "user" : "assistant", text });
    }
    clipped ||= session.messages.length > MAX_TURNS * 2;
    return { messages, total, clipped, count: session.messages.length };
  }
  function availableNext(state: RecordState): boolean {
    const current = projection(state);
    return !state.truncated && !current.clipped && current.count < MAX_TURNS * 2
      && current.total <= MAX_TOTAL_BYTES - MAX_TURN_BYTES * 2;
  }
  function identity(state: RecordState, flight: Flight): SideRunIdentity {
    if (!flight.runId) return unavailable();
    return { ...state.lease.key, intentId: flight.intentId, runId: flight.runId, assistantTurnId: flight.assistantTurnId };
  }
  function approvalRun(state: RecordState): Flight | undefined {
    const turn = state.active;
    return live(state) && state.lease.mode !== "chat" && state.lease.workspaceCurrent()
      && turn?.runId && !turn.terminal && !turn.controller.signal.aborted ? turn : undefined;
  }
  function pendingApprovals(state: RecordState): readonly ApprovalRequest[] {
    const turn = approvalRun(state);
    if (!turn?.runId) return [];
    return [...turn.approvalIds].map(getPendingApproval)
      .filter((card): card is ApprovalRequest => !!card && card.runId===turn.runId && !card.childRunId && !card.agentId).map(card => {
      // This is the existing card's display projection, not a transfer of the model's raw arguments.
      const args: Record<string, unknown> = {};
      for (const key of ["path","filePath"]) if (typeof card.args[key] === "string") args[key] = card.args[key];
      return {
        id: card.id, runId: card.runId, toolId: card.toolId, toolName: card.toolName,
        toolDescription: card.toolDescription, risk: card.risk, args,
        ...(card.risks ? { risks: [...card.risks] } : {}),
        ...(card.approvalTarget ? { approvalTarget: card.approvalTarget } : {}),
        ...(card.toolCallId ? { toolCallId: card.toolCallId } : {}),
      };
    });
  }
  function snapshot(state: RecordState): SideSnapshot {
    if (!live(state)) return unavailable();
    const projected = projection(state);
    const turn = state.active ?? state.last;
    const workspaceBound=state.lease.workspaceCurrent();
    // A profile can be saved before its new memory/transport has finished opening.
    // Only the real runner's activation signal changes a running turn's public model.
    const selectedModel=state.lease.modelProfileId;
    const modelProfileId=state.active?.effectiveModelProfileId??selectedModel;
    const pending=state.lease.pending;
    const pendingControls=state.active&&selectedModel!==modelProfileId
      ?{modelProfileId:selectedModel,...pending}:pending;
    const approvals = pendingApprovals(state);
    if (!live(state)) return unavailable();
    return {
      ...state.lease.key, seq: state.seq, messages: projected.messages,
      ...(approvals.length ? { pendingApprovals: approvals } : {}),
      controls: { mode:state.lease.mode, modelProfileId, fileAccessLevel:state.lease.fileAccessLevel,
        parentFileAccessLevel:state.lease.parentFileAccessLevel, workspaceBound,
        ...(pendingControls ? {pending:{...pendingControls}} : {}) },
      phase: state.active ? "running" : !turn ? "idle" : turn.saved ? "terminal" : "unavailable",
      ...(state.nextIntentId ? { nextIntentId: state.nextIntentId } : {}),
      ...(turn ? { intentId: turn.intentId, assistantTurnId: turn.assistantTurnId,
        ...(turn.runId ? { runId: turn.runId } : {}),
        ...(turn.terminal ? { terminal: turn.terminal } : {}), ...(turn.safeCode ? { safeCode: turn.safeCode } : {}) } : {}),
      ...(state.truncated || projected.clipped ? { truncated: true as const } : {}),
    };
  }
  function publish(state: RecordState, turn: Flight, fields: Pick<SideRunEvent, "type" | "text" | "terminal" | "safeCode">) {
    state.seq++;
    if (!live(state) || !turn.runId) return;
    const event: SideRunEvent = { ...identity(state, turn), seq: state.seq, ...fields };
    if (!turn.acknowledged) {
      if (++turn.preAckEvents > MAX_PRE_ACK_EVENTS || (turn.preAckBytes += bytes(JSON.stringify(event))) > MAX_PRE_ACK_BYTES)
        return; // authoritative status/seq recovers a missing frame without replaying the request
    }
    try { if (!state.origin.isDestroyed()) state.origin.send(IPC.SIDE_CHAT_EVENT, event); }
    catch { turn.controller.abort(); }
  }
  function acceptRun(turn: Flight, runId: string): boolean {
    if (typeof runId !== "string" || !runId.startsWith("side-run-") || runId.length > 128) return false;
    if (turn.runId !== undefined) return turn.runId === runId;
    turn.runId = runId;
    return true;
  }
  function settle(state: RecordState, turn: Flight, outcome: { runId?: string; status: SideTerminal; saved: boolean }) {
    if (turn.terminal) return;
    if (outcome.runId && !acceptRun(turn, outcome.runId)) return;
    turn.saved = outcome.saved;
    turn.terminal = outcome.saved ? outcome.status : "runtime_error";
    turn.safeCode = !outcome.saved ? "SIDE_CHAT_UNAVAILABLE" : state.truncated ? "SIDE_CHAT_OUTPUT_LIMIT"
      : outcome.status === "timeout" ? "SIDE_CHAT_TIMEOUT" : outcome.status === "runtime_error" ? "SIDE_CHAT_FAILED" : undefined;
    if (state.active === turn) {
      state.active = undefined;
      state.last = turn;
      if (live(state)) {
        try {
          if (turn.saved && (turn.terminal === "success" || turn.terminal === "cancelled") && availableNext(state))
            state.nextIntentId = nonce();
        } catch { turn.saved = false; turn.terminal = "runtime_error"; turn.safeCode = "SIDE_CHAT_UNAVAILABLE"; }
        publish(state, turn, { type: turn.terminal === "runtime_error" ? "error" : "finished",
          terminal: turn.terminal, ...(turn.safeCode ? { safeCode: turn.safeCode } : {}) });
      }
    }
    turn.settleDone();
  }
  function receive(state: RecordState, turn: Flight, packet: { type: string; runId: string; delta?: string }) {
    if (!live(state) || state.active !== turn || turn.terminal || turn.controller.signal.aborted) return;
    if (packet.type === "RUN_STARTED") {
      if (turn.started || !acceptRun(turn, packet.runId)) return;
      turn.started = true;
      publish(state, turn, { type: "started" });
      return;
    }
    if (packet.type !== "TEXT_MESSAGE_CONTENT" || typeof packet.delta !== "string" || !packet.delta
        || turn.runId !== packet.runId) return;
    const text = clip(packet.delta, MAX_TURN_BYTES - turn.renderedBytes);
    turn.rendered += text;
    turn.renderedBytes += bytes(text);
    if (text !== packet.delta) state.truncated = true;
    if (text) publish(state, turn, { type: "text-delta", text });
    if (state.truncated) turn.controller.abort();
  }

  async function send(event: IpcMainInvokeEvent, pageKey: string, payload: unknown): Promise<SideRunIdentity> {
    const value = plain(payload, ["sideId", "generation", "intentId", "text"]);
    const intent = intentFrom(value);
    const state = requireRecord(event, pageKey, intent);
    const text = value.text;
    if (typeof text !== "string" || !text.trim() || text.includes("\u0000") || bytes(text) > MAX_TURN_BYTES) return unavailable();
    const previous = state.intents.get(intent.intentId);
    if (previous) return previous.text === text ? previous.ack : unavailable();
    if (state.active || intent.intentId !== state.nextIntentId || !availableNext(state)) return unavailable();
    owner.applyPending(state.lease);
    let resolveAck!: (identity: SideRunIdentity) => void, rejectAck!: (error: Error) => void, settleDone!: () => void;
    const ack = new Promise<SideRunIdentity>((resolve, reject) => { resolveAck = resolve; rejectAck = reject; });
    const done = new Promise<void>(resolve => { settleDone = resolve; });
    const turn: Flight = {
      intentId: intent.intentId, effectiveModelProfileId:state.lease.modelProfileId,text, userTurnId: "side-user-" + randomUUID(), assistantTurnId: "side-answer-" + randomUUID(),
      rendered: "", renderedBytes: 0, approvalIds: new Set(), controller: new AbortController(), ack, done, settleDone,
      acknowledged: false, started: false, preAckEvents: 0, preAckBytes: 0,
    };
    state.nextIntentId = undefined;
    state.active = turn;
    state.intents.set(intent.intentId, turn);
    state.seq++;
    void (async () => {
      try {
        const session = chatsStore.getSession(state.lease.sessionId);
        if (!session || !live(state)) return unavailable();
        const written = chatsStore.replaceMessagesTail(session.id, session.messages.length, [
          { id: turn.userTurnId, role: "user", content: text, at: Date.now() },
          { id: turn.assistantTurnId, role: "model", content: "", at: Date.now(), answersUserMessageId: turn.userTurnId },
        ]);
        if (!written || written.messages.at(-1)?.id !== turn.assistantTurnId || !live(state)) return unavailable();
        const response = await options.ingress.startSide(event, pageKey, {
          lease: state.lease, userTurnId: turn.userTurnId, assistantTurnId: turn.assistantTurnId, signal: turn.controller.signal,
          onPacket: packet => receive(state, turn, packet),
          onSettled: outcome => settle(state, turn, outcome),
        });
        turn.acknowledged = true;
        if (!response.success || !acceptRun(turn, response.runId) || !live(state)) return unavailable();
        resolveAck(identity(state, turn));
      } catch {
        rejectAck(Error("SIDE_CHAT_UNAVAILABLE"));
        if (!turn.runId) settle(state, turn, { status: "runtime_error", saved: false });
        else if (!turn.terminal) turn.controller.abort(); // wait for admitted run's genuine settlement before purging
      }
    })();
    return ack;
  }
  const guard = <TArgs extends unknown[], TResult>(handler: (...args: TArgs) => TResult) => async (...args: TArgs): Promise<Awaited<TResult>> => {
    try { if (disposed) return unavailable(); return await handler(...args); }
    catch { return unavailable(); }
  };
  // Keep the existing permission owner and broadcast. These metadata notices only refresh
  // the exact private side snapshot; other runs and retired leases receive no side event.
  const stopApprovalPending = toastEvents.onApprovalPending(event => {
    const state = record;
    if (!state || !event.runId) return;
    // FireflyAgent announces RUN_STARTED synchronously before entering the agent loop.
    // The side learns that real run ID before any tool can ask, even before the send ACK.
    const turn = approvalRun(state);
    if (!turn || turn.runId !== event.runId || turn.approvalIds.has(event.id)) return;
    const card = getPendingApproval(event.id);
    if (!card || card.runId !== turn.runId || card.childRunId || card.agentId) return;
    turn.approvalIds.add(card.id);
    publish(state,turn,{type:"approval"});
  });
  const stopApprovalSettled = toastEvents.onApprovalSettled(event => {
    const state = record, turn = state?.active;
    if (!state || !turn || !event.runId || turn.runId !== event.runId || !turn.approvalIds.delete(event.id)) return;
    if (approvalRun(state) === turn) publish(state,turn,{type:"approval"});
  });
  try {
    routes.handle(IPC.SIDE_CHAT_OPEN, guard(async (event: IpcMainInvokeEvent, pageKey: string, parentId: unknown, expectedBinding?: unknown) => {
      if (typeof parentId !== "string" || !event.senderFrame) return unavailable();
      const document = options.getDocumentSignal(event, pageKey);
      if (!document || document.aborted) return unavailable();
      if (expectedBinding !== undefined && typeof expectedBinding !== "string") return unavailable();
      const lease = expectedBinding === undefined ? owner.open(event, parentId, pageKey)
        : await owner.openForWorkspace(event, parentId, pageKey, expectedBinding);
      if (!lease.current()) return unavailable();
      if (!record) record = { lease, origin: event.sender, frame: event.senderFrame, document, pageKey,
        seq: 0, intents: new Map(), nextIntentId: nonce(), truncated: false };
      if (record.lease !== lease || record.document !== document || record.frame !== event.senderFrame || record.pageKey !== pageKey)
        return unavailable();
      return snapshot(record);
    }));
    registered.add(IPC.SIDE_CHAT_OPEN);
    routes.handle(IPC.SIDE_CHAT_STATUS, guard((event: IpcMainInvokeEvent, pageKey: string, payload: unknown) =>
      snapshot(requireRecord(event, pageKey, keyFrom(plain(payload, ["sideId", "generation"]))))));
    registered.add(IPC.SIDE_CHAT_STATUS);
    routes.handle(IPC.SIDE_CHAT_CONFIGURE, guard((event: IpcMainInvokeEvent, pageKey: string, payload: unknown) => {
      const value = plain(payload, ["sideId","generation","modelProfileId","fileAccessLevel"]);
      const state = requireRecord(event,pageKey,keyFrom(value));
      owner.queue(state.lease,patchFrom(value));
      if(!state.active)owner.applyPending(state.lease);
      state.seq++;
      return snapshot(state);
    }));
    registered.add(IPC.SIDE_CHAT_CONFIGURE);
    routes.handle(IPC.SIDE_TASK_STATUS, guard((event: IpcMainInvokeEvent, pageKey: string, payload: unknown) => {
      const value = plain(payload, ["sideId","generation","taskId","childRunId"]);
      const state = requireRecord(event,pageKey,keyFrom(value));
      return options.inspectTask?.(state.lease, childFrom(value)) ?? unavailable();
    }));
    registered.add(IPC.SIDE_TASK_STATUS);
    routes.handle(IPC.SIDE_TASK_CONFIGURE, guard((event: IpcMainInvokeEvent, pageKey: string, payload: unknown) => {
      const value = plain(payload, ["sideId","generation","taskId","childRunId","modelProfileId","fileAccessLevel"]);
      const state = requireRecord(event,pageKey,keyFrom(value));
      return options.configureTask?.(state.lease, childFrom(value), patchFrom(value)) ?? unavailable();
    }));
    registered.add(IPC.SIDE_TASK_CONFIGURE);
    routes.handle(IPC.SIDE_CHAT_SEND, guard(send));
    registered.add(IPC.SIDE_CHAT_SEND);
    routes.handle(IPC.SIDE_CHAT_CANCEL, (event: IpcMainInvokeEvent, pageKey: string, payload: unknown) => {
      try {
        const value = plain(payload, ["sideId", "generation", "intentId", "runId"]), intent = intentFrom(value);
        const turn = requireRecord(event, pageKey, intent).active;
        if (!turn || turn.intentId !== intent.intentId) return { ok: false };
        // Before ACK the original Main intent is enough, because the run ID may not exist yet.
        // After ACK the current run identity is mandatory; a prior intent/run or omitted ID cannot stop it.
        if (turn.acknowledged ? !turn.runId || value.runId !== turn.runId
            : value.runId !== undefined && value.runId !== turn.runId) return { ok: false };
        turn.controller.abort(); return { ok: true };
      } catch { return { ok: false }; }
    });
    registered.add(IPC.SIDE_CHAT_CANCEL);
    routes.handle(IPC.SIDE_CHAT_APPROVAL_RESOLVE, (event: IpcMainInvokeEvent, pageKey: string, payload: unknown) => {
      try {
        const value = plain(payload, ["sideId","generation","intentId","runId","approvalId","allowed"]);
        const state = requireRecord(event,pageKey,intentFrom(value));
        const turn = approvalRun(state);
        if (!turn || turn.intentId !== value.intentId || turn.runId !== value.runId
            || !id(value.approvalId) || !turn.approvalIds.has(value.approvalId) || typeof value.allowed !== "boolean") return {ok:false};
        // Answer only the installed permission owner's still-current request. Neither a
        // renderer-selected run nor a stale card can confer authority over a different turn.
        const card = getPendingApproval(value.approvalId);
        if (!card || card.runId !== turn.runId || card.childRunId || card.agentId) return {ok:false};
        return {ok:answerApproval(card.id,value.allowed)};
      } catch { return {ok:false}; }
    });
    registered.add(IPC.SIDE_CHAT_APPROVAL_RESOLVE);
    routes.handle(IPC.SIDE_CHAT_CLOSE, async (event: IpcMainInvokeEvent, pageKey: string, payload: unknown) => {
      try { return { ok: await owner.close(event, keyFrom(plain(payload, ["sideId", "generation"])), pageKey) }; }
      catch { return { ok: false }; }
    });
    registered.add(IPC.SIDE_CHAT_CLOSE);
  } catch (error) {
    disposed = true; stopApprovalPending(); stopApprovalSettled(); void owner.dispose();
    for (const channel of registered) try { routes.removeHandler(channel); } catch { /* fail closed */ }
    throw error;
  }
  return Object.freeze({
    async dispose(): Promise<void> {
      disposed = true; stopApprovalPending(); stopApprovalSettled();
      // When plugged into a shared scope, never remove another feature's handlers.
      for (const channel of registered) try { routes.removeHandler(channel); } catch { /* the owning scope may already be closed */ }
      if (!suppliedRoutes) routes.dispose();
      if (!await owner.dispose()) throw Error("SIDE_CHAT_UNAVAILABLE");
    },
  });
}
