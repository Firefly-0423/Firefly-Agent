import { randomUUID } from "node:crypto";
import type { IpcMainInvokeEvent, WebContents, WebFrameMain } from "electron";
import type { ConversationMode } from "../../../shared/chat-types";
import type { SideControlPatch, SideFileAccessLevel } from "../../../shared/side-session-controls";
import type { SideChatKey } from "../../../shared/side-chat";
import type { ActiveChatTarget, ActiveChatTargetRegistry } from "./active-chat-target";

type Caller = Pick<IpcMainInvokeEvent, "sender" | "senderFrame">;
interface ParentAuthority {
  id: string;
  mode: ConversationMode;
  modelProfileId: string;
  /** Installed Main storage/account owner, never an IPC value. */
  scope: object;
  selectionRevision: number;
}
interface TemporarySession {
  id: string;
  mode?: ConversationMode;
  temporary?: boolean;
  modelProfileId?: string;
}
interface ParentWorkspace {
  readonly bindingId: string;
  readonly root: string;
  current(): boolean;
}
interface ModelLease { signal: AbortSignal; release(): void }
export interface SideChatLease {
  readonly key: SideChatKey;
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly parentMode: ConversationMode;
  readonly modelProfileId: string;
  readonly fileAccessLevel: SideFileAccessLevel;
  readonly parentFileAccessLevel: SideFileAccessLevel;
  readonly workspaceBindingId?: string;
  readonly workspaceRoot?: string;
  readonly mode: ConversationMode;
  workspaceCurrent(): boolean;
  readonly pending?: SideControlPatch;
  applyPending(): void;
  /** Main runtime only: assert the installed provider is actually active for this outer run. */
  notifyModelActivated(runId:string,profileId:string):void;
  readonly webContentsId: number;
  readonly signal: AbortSignal;
  current(): boolean;
}
export interface SideChatOwnerOptions {
  targets: Pick<ActiveChatTargetRegistry, "getActive" | "captureActiveSignal" | "onSessionDeleted">;
  getChatWindow(): { webContents: WebContents; isDestroyed(): boolean } | null;
  /** Trusted transport closure supplies the current certified Main document epoch, not renderer DTO authority. */
  getDocumentSignal(caller: Caller, pageTargetKey: string): AbortSignal | undefined;
  readParent(id: string): ParentAuthority | null | undefined;
  isSelectableProfile?(profileId: string): boolean;
  acquireModelLease(profileId: string): ModelLease | undefined;
  parentFileAccessLevel?(parentSessionId: string): SideFileAccessLevel;
  readParentWorkspace?(parentSessionId: string, mode: ConversationMode): ParentWorkspace | undefined;
  onParentWorkspaceChanged?(listener: (sessionId: string) => void): () => void;
  saveSideModel?(privateSessionId: string, profileId: string): boolean;
  createTemporary(profileId: string): TemporarySession;
  /** Revoke first, then cancel/settle and purge the existing volatile stores. */
  onRevoked(lease: SideChatLease): void | Promise<void>;
  onModelActivated?(lease:SideChatLease,runId:string,profileId:string):void;
  onParentAuthorityChanged(listener: () => void): () => void;
}

interface LiveRecord {
  lease: SideChatLease;
  sender: WebContents;
  frame: WebFrameMain;
  target: Readonly<ActiveChatTarget>;
  parent: Readonly<ParentAuthority>;
  foreground: AbortSignal;
  document: AbortSignal;
  pageTargetKey: string;
  model: ModelLease;
  profileId: string;
  pending?: SideControlPatch;
  level: SideFileAccessLevel;
  stop: AbortController;
  invalidate(): void;
  retirement?: Promise<boolean>;
}

// Keep a process-local tombstone even after deletion: guessing or replaying an internal side ID
// must never gain access via an ordinary session/AGUI/permission endpoint.
const privateSideSessions = new Set<string>();
const issuedSideLeases = new WeakMap<object, (caller?: Caller, pageTargetKey?: string) => boolean>();
/** Structural look-alikes or reconstructed IPC objects are never an admitted Main lease. */
export function isLiveSideChatLease(value: unknown, caller?: Caller, pageTargetKey?: string): value is SideChatLease {
  return !!value && typeof value === "object" && issuedSideLeases.get(value)?.(caller, pageTargetKey) === true;
}
export const isPrivateSideSession = (id: unknown): boolean =>
  typeof id === "string" && privateSideSessions.has(id);
const unavailable = (): never => { throw new Error("SIDE_CHAT_UNAVAILABLE"); };
const validId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);

export function createSideChatOwner(options: SideChatOwnerOptions) {
  let generation = 0;
  let live: LiveRecord | undefined;
  let closing: LiveRecord | undefined;
  let disposed = false;
  let opening = false;
  let cleanupFailed = false;

  const levels: readonly SideFileAccessLevel[] = ["read-only", "per-action", "full"];
  function ceiling(parentSessionId:string): SideFileAccessLevel {
    const level = options.parentFileAccessLevel?.(parentSessionId);
    return level && levels.includes(level) ? level : "read-only";
  }
  function clamp(record: LiveRecord): SideFileAccessLevel {
    const limit = ceiling(record.parent.id);
    if (levels.indexOf(record.level) > levels.indexOf(limit)) record.level = limit;
    return record.level;
  }

  function trusted(caller: Caller): caller is Caller & { senderFrame: WebFrameMain } {
    try {
      const window = options.getChatWindow();
      return !!window && !window.isDestroyed() && !!caller.sender && !caller.sender.isDestroyed()
        && window.webContents === caller.sender && !!caller.senderFrame && caller.senderFrame === caller.sender.mainFrame;
    } catch { return false; }
  }
  function sameOriginalCaller(record: LiveRecord, caller: Caller, pageTargetKey: string | undefined): boolean {
    return trusted(caller) && caller.sender === record.sender && caller.senderFrame === record.frame && pageTargetKey === record.pageTargetKey;
  }
  function sameCaller(record: LiveRecord, caller: Caller, pageTargetKey: string | undefined): boolean {
    try {
      return sameOriginalCaller(record, caller, pageTargetKey) && !record.document.aborted
        && options.getDocumentSignal(caller, record.pageTargetKey) === record.document;
    } catch { return false; }
  }
  function sameKey(record: LiveRecord, key: SideChatKey): boolean {
    return !!key && record.lease.key.sideId === key.sideId && record.lease.key.generation === key.generation;
  }
  function sameParent(left: ParentAuthority, right: ParentAuthority | null | undefined): boolean {
    return !!right && left.id === right.id && left.mode === right.mode && left.modelProfileId === right.modelProfileId
      && left.scope === right.scope && left.selectionRevision === right.selectionRevision;
  }
  function selected(caller: Caller, parentId: string): ParentAuthority {
    if (!trusted(caller) || !validId(parentId) || isPrivateSideSession(parentId)) return unavailable();
    const target = options.targets.getActive();
    if (!target || target.sessionId !== parentId || target.webContentsId !== caller.sender.id) return unavailable();
    const parent = options.readParent(parentId);
    if (!parent || parent.id !== parentId || parent.mode !== target.mode || !validId(parent.modelProfileId)
        || !parent.scope || typeof parent.scope !== "object" || !Number.isSafeInteger(parent.selectionRevision)
        || parent.selectionRevision < 0) return unavailable();
    return parent;
  }
  function retire(record: LiveRecord): Promise<boolean> {
    if (record.retirement) return record.retirement;
    let complete!: (ok: boolean) => void;
    const result = new Promise<boolean>(resolve => { complete = resolve; });
    record.retirement = result;
    if (live === record) live = undefined;
    closing = record; // block reentrant open before any abort listener or cleanup callback executes
    issuedSideLeases.delete(record.lease);
    record.foreground.removeEventListener("abort", record.invalidate);
    record.document.removeEventListener("abort", record.invalidate);
    record.model.signal.removeEventListener("abort", record.invalidate);
    record.stop.abort();
    const settled = (ok: boolean) => {
      if (!ok) cleanupFailed = true;
      if (closing === record) closing = undefined;
      complete(ok);
    };
    let released = true;
    try { record.model.release(); } catch { released = false; }
    try {
      void Promise.resolve(options.onRevoked(record.lease)).then(() => settled(released), () => settled(false));
    } catch { settled(false); }
    return result;
  }
  function current(record: LiveRecord): boolean {
    if (disposed || live !== record || record.stop.signal.aborted) return false;
    try {
      const target = options.targets.getActive();
      if (!record.model.signal.aborted && !record.foreground.aborted && options.targets.captureActiveSignal() === record.foreground
          && sameCaller(record, { sender: record.sender, senderFrame: record.frame }, record.pageTargetKey) && target
          && target.sessionId === record.target.sessionId && target.mode === record.target.mode
          && target.rendererTargetId === record.target.rendererTargetId && target.webContentsId === record.target.webContentsId
          && sameParent(record.parent, options.readParent(record.target.sessionId))) return true;
    } catch { /* A failed authority lookup is a revocation, not a fallback grant. */ }
    void retire(record);
    return false;
  }
  function refresh(): void { if (live) { clamp(live); current(live); } }
  const stopWorkspaceChanges = options.onParentWorkspaceChanged?.(id => {
    if (live && id === live.lease.parentSessionId) void retire(live);
  });
  const stopParentChanges = options.onParentAuthorityChanged(refresh);
  const stopDeleted = options.targets.onSessionDeleted(id => {
    if (live && (id === live.lease.parentSessionId || id === live.lease.sessionId)) void retire(live);
  });

  function checkedControls(lease: SideChatLease, patch: SideControlPatch): LiveRecord {
    const record = live;
    if (!record || record.lease !== lease || !current(record)) return unavailable();
    const level = patch.fileAccessLevel, id = patch.modelProfileId;
    if (level !== undefined && (!levels.includes(level) || levels.indexOf(level) > levels.indexOf(ceiling(record.parent.id)))
        || id !== undefined && (!validId(id) || options.isSelectableProfile?.(id) === false)) return unavailable();
    return record;
  }
  function validate(lease: SideChatLease, patch: SideControlPatch): void {
      const record = checkedControls(lease,patch), id = patch.modelProfileId;
      if (!id || id === record.profileId) return;
      const test = options.acquireModelLease(id);
      if (!test) return unavailable();
      try { if (test.signal.aborted) return unavailable(); } finally { test.release(); }
    }
  function configure(lease: SideChatLease, patch: SideControlPatch): void {
      const record = checkedControls(lease,patch);
      const level = patch.fileAccessLevel, id = patch.modelProfileId;
      if (id !== undefined && id !== record.profileId) {
        if (!validId(id) || !options.saveSideModel) return unavailable();
        const next = options.acquireModelLease(id);
        if (!next) return unavailable();
        let installed = false;
        try {
          if (next.signal.aborted || !current(record) || !options.saveSideModel(lease.sessionId, id)) return unavailable();
          if (next.signal.aborted || !current(record)) { void retire(record); return unavailable(); }
          const previous = record.model;
          previous.signal.removeEventListener("abort", record.invalidate);
          record.model = next; record.profileId = id; installed = true;
          next.signal.addEventListener("abort", record.invalidate, { once: true });
          previous.release();
        } finally { if (!installed) next.release(); }
      }
      if (level !== undefined) record.level = level;
    }
  function applyPending(lease:SideChatLease): void {
    const record=checkedControls(lease,{});
    if(!record.pending)return;
    configure(lease,record.pending);
    record.pending=undefined;
  }
  return Object.freeze({
    async openForWorkspace(caller: Caller, parentSessionId: string, pageTargetKey: string, expectedBinding: string): Promise<SideChatLease> {
      if (!validId(expectedBinding)) return unavailable();
      const parent = selected(caller,parentSessionId);
      const document = options.getDocumentSignal(caller,pageTargetKey);
      const binding = options.readParentWorkspace?.(parentSessionId,parent.mode);
      if (!document || document.aborted || parent.mode==="chat" || binding?.bindingId!==expectedBinding || !binding.current()) return unavailable();
      // A new, host-selected workspace can open a new conversation only after the previous
      // private transcript and pending execution are settled. Revocation by itself never opens one.
      if (closing && (closing.lease.parentSessionId!==parentSessionId || !sameCaller(closing,caller,pageTargetKey) || !await closing.retirement)) return unavailable();
      if (document.aborted || options.getDocumentSignal(caller,pageTargetKey)!==document ||
          !sameParent(parent,selected(caller,parentSessionId)) || !binding.current() ||
          options.readParentWorkspace?.(parentSessionId,parent.mode)?.bindingId!==expectedBinding) return unavailable();
      const lease=this.open(caller,parentSessionId,pageTargetKey);
      if (lease.workspaceBindingId!==expectedBinding || !lease.workspaceCurrent()) return unavailable();
      return lease;
    },
    open(caller: Caller, parentSessionId: string, pageTargetKey: string): SideChatLease {
      if (disposed || opening || closing || cleanupFailed) return unavailable();
      if (live) {
        if (sameCaller(live, caller, pageTargetKey) && live.lease.parentSessionId === parentSessionId && current(live)) return live.lease;
        return unavailable();
      }
      opening = true;
      let model: ModelLease | undefined;
      let record: LiveRecord | undefined;
      try {
        const parent = Object.freeze({ ...selected(caller, parentSessionId) });
        const target = options.targets.getActive();
        const foreground = options.targets.captureActiveSignal(), frame = caller.senderFrame;
        if (!target || !foreground || foreground.aborted || !frame || !validId(pageTargetKey)) return unavailable();
        const document = options.getDocumentSignal(caller, pageTargetKey);
        if (!document || document.aborted) return unavailable();
        model = options.acquireModelLease(parent.modelProfileId);
        if (!model || model.signal.aborted || foreground.aborted || document.aborted) return unavailable();
        const workspace = parent.mode !== "chat" ? options.readParentWorkspace?.(parentSessionId, parent.mode) : undefined;
        if (workspace && (!validId(workspace.bindingId) || !workspace.root || !workspace.current())) return unavailable();
        const session = options.createTemporary(parent.modelProfileId);
        if (!validId(session?.id) || session.id === parentSessionId || session.mode !== "chat" || session.temporary !== true
            || session.modelProfileId !== parent.modelProfileId || isPrivateSideSession(session.id)) return unavailable();
        privateSideSessions.add(session.id);
        const stop = new AbortController();
        const key = Object.freeze({ sideId: "side-" + randomUUID(), generation: ++generation });
        const lease: SideChatLease = Object.freeze({
          key, sessionId: session.id, parentSessionId, parentMode: parent.mode,
          mode: workspace ? parent.mode : "chat", workspaceBindingId: workspace?.bindingId, workspaceRoot: workspace?.root,
          workspaceCurrent: () => {
            if(!workspace||stop.signal.aborted)return false;
            if(workspace.current())return true;
            if(record)void retire(record);
            return false;
          },
          get modelProfileId() { return record?.profileId ?? parent.modelProfileId; },
          get pending(){return record?.pending;}, applyPending:()=>applyPending(lease),
          notifyModelActivated(runId:string,profileId:string){
            if(!record||!current(record)||record.profileId!==profileId)return;
            try{options.onModelActivated?.(lease,runId,profileId);}catch{/* Display only: never change the real execution. */}
          },
          get fileAccessLevel() { return record ? clamp(record) : "read-only"; },
          get parentFileAccessLevel() { return ceiling(parentSessionId); },
          webContentsId: caller.sender.id, signal: stop.signal, current: () => !!record && current(record),
        });
        record = { lease, sender: caller.sender, frame, target: Object.freeze({ ...target }), parent, foreground,
          document, pageTargetKey, model, profileId: parent.modelProfileId, level: ceiling(parentSessionId), stop, invalidate: () => { if (record) void retire(record); } };
        live = record;
        const admitted = record;
        issuedSideLeases.set(lease, (invocation, key) => (!invocation || sameCaller(admitted, invocation, key)) && current(admitted));
        foreground.addEventListener("abort", record.invalidate, { once: true });
        document.addEventListener("abort", record.invalidate, { once: true });
        model.signal.addEventListener("abort", record.invalidate, { once: true });
        if (!current(record)) return unavailable();
        return lease;
      } catch {
        if (record) void retire(record);
        else try { model?.release(); } catch { cleanupFailed = true; }
        return unavailable();
      } finally { opening = false; }
    },
    require(caller: Caller, key: SideChatKey, pageTargetKey: string): SideChatLease {
      const record = live;
      if (!record || !sameKey(record, key) || !sameCaller(record, caller, pageTargetKey) || !current(record)) return unavailable();
      return record.lease;
    },
    configure,
    queue(lease:SideChatLease,patch:SideControlPatch):void {
      const record=checkedControls(lease,patch), pending=Object.freeze({...record.pending,...patch});
      validate(lease,pending);
      // Withdrawal of an existing grant must govern a tool even before the next model request.
      if (patch.fileAccessLevel!==undefined && levels.indexOf(patch.fileAccessLevel)<levels.indexOf(record.level)) record.level=patch.fileAccessLevel;
      record.pending=pending;
    },
    applyPending,
    close(caller: Caller, key: SideChatKey, pageTargetKey: string): Promise<boolean> {
      const record = live;
      if (record && sameKey(record, key) && sameOriginalCaller(record, caller, pageTargetKey)) return retire(record);
      if (closing && sameKey(closing, key) && sameOriginalCaller(closing, caller, pageTargetKey)) return closing.retirement!;
      return Promise.resolve(false);
    },
    refresh,
    dispose(): Promise<boolean> {
      if (!disposed) {
        disposed = true;
        if (live) void retire(live);
        stopParentChanges(); stopWorkspaceChanges?.();
        stopDeleted();
      }
      return closing?.retirement ?? Promise.resolve(!cleanupFailed);
    },
  });
}
export type SideChatOwner = ReturnType<typeof createSideChatOwner>;
