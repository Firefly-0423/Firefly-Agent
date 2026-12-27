import {
  TERMINAL_LIMITS, type TerminalCloseRequest, type TerminalError,
  type TerminalState, type WorkspaceTerminalAPI,
} from "../../../../../shared/user-terminal-types";

export interface TerminalViewport { cols: number; rows: number }
export interface TerminalPanelSurface {
  /** Resolves after the emulator consumes the bytes, or false when disposed. */
  write(bytes: Uint8Array): Promise<boolean>;
  resize(size: TerminalViewport): void;
  reset(): void;
  /** Real emulator disposal, DOM removal and local presentation clearance. */
  clear(): Promise<boolean>;
}
export interface TerminalPanelView {
  phase: "idle" | TerminalState["phase"];
  canStart: boolean;
  outputLost: boolean;
}
interface Dependencies {
  createToken(): string;
  createSurface(size: TerminalViewport): TerminalPanelSurface;
  changed(view: TerminalPanelView): void;
  notifyError(code: TerminalError): void;
}
interface Attempt {
  token: string;
  state?: TerminalState;
  id?: string;
  started: boolean;
  openDone: boolean;
  retired: boolean;
  surface?: TerminalPanelSurface;
  creating: boolean;
  clearStarted: boolean;
  cleared: boolean;
  ackSent?: string;
  stopByToken: boolean;
  stopById: boolean;
  noOwner: boolean;
  unsubscribe?: () => void;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  afterSeq: number;
  latestSeq: number;
  reading: boolean;
  readWanted: boolean;
  outputLost: boolean;
  queue: Uint8Array[];
  queuedBytes: number;
  writing: boolean;
  size: TerminalViewport;
  pendingSize?: TerminalViewport;
  resizing: boolean;
}
const EMPTY_VIEW: TerminalPanelView = { phase: "idle", canStart: true, outputLost: false };
const validSize = (s: TerminalViewport) => Number.isInteger(s.cols) && Number.isInteger(s.rows)
  && s.cols >= TERMINAL_LIMITS.minCols && s.cols <= TERMINAL_LIMITS.maxCols
  && s.rows >= TERMINAL_LIMITS.minRows && s.rows <= TERMINAL_LIMITS.maxRows;
const sameSize = (a: TerminalViewport, b: TerminalViewport) => a.cols === b.cols && a.rows === b.rows;
const isRetired = (state: TerminalState) => state.phase === "closing" || state.phase === "closed" || state.phase === "failed";
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
function decode(data: string): Uint8Array {
  if (typeof data !== "string" || data.length > Math.ceil(TERMINAL_LIMITS.chunkBytes / 3) * 4) throw new Error("Invalid terminal chunk");
  const raw = atob(data);
  if (!raw.length || raw.length > TERMINAL_LIMITS.chunkBytes) throw new Error("Invalid terminal chunk");
  return Uint8Array.from(raw, char => char.charCodeAt(0));
}

/** One renderer pane's correlated lifetime. This is presentation state only;
 * Main owns all permission, process and cancellation decisions. No automatic
 * opening, replayed keys, renderer-generated prompts or raw agent-job access. */
export function createTerminalPanelController(api: WorkspaceTerminalAPI, deps: Dependencies) {
  let active: Attempt | undefined;
  let disposed = false;
  const current = (a: Attempt) => active === a;
  const usable = (a: Attempt) => current(a) && !disposed && !a.retired && a.started && !!a.surface && !!a.id;
  function notify(a?: Attempt): void {
    if (disposed) return;
    const view: TerminalPanelView = a ? {
      phase: a.retired ? (a.state && isRetired(a.state) ? a.state.phase : "closing") : a.state?.phase ?? "starting",
      canStart: false, outputLost: a.outputLost,
    } : { ...EMPTY_VIEW };
    try { deps.changed(view); } catch { /* UI callbacks are not cleanup authority. */ }
  }
  function error(code: TerminalError): void { if (!disposed) try { deps.notifyError(code); } catch { /* no content logging */ } }
  function unsubscribe(a: Attempt): void {
    if (a.cleanupTimer) clearTimeout(a.cleanupTimer);
    a.cleanupTimer = undefined;
    const stop = a.unsubscribe; a.unsubscribe = undefined;
    try { stop?.(); } catch { /* No permission or native proof implied. */ }
  }
  function finish(a: Attempt): void {
    if (!current(a)) return;
    unsubscribe(a);
    active = undefined;
    if (!disposed) {
      try { deps.changed({ phase: a.state?.settled ? "closed" : "idle", canStart:true, outputLost:false }); }
      catch { /* no content logging */ }
    }
  }
  function discardInput(a: Attempt): void {
    for (const data of a.queue) data.fill(0);
    a.queue.length = 0; a.queuedBytes = 0; a.pendingSize = undefined;
  }
  function checkCleanup(a: Attempt): void {
    if (!current(a) || !a.retired || !a.cleared) return;
    const clearToken = a.state?.clearToken;
    if (clearToken && a.id && a.ackSent !== clearToken) {
      a.ackSent = clearToken; // Exactly once, not a speculative retry.
      sendClose(a, { terminalId: a.id, displayClearedToken: clearToken }, true);
      return;
    }
    if (a.openDone && !clearToken && (a.state?.settled === true || (!a.id && a.noOwner))) finish(a);
  }
  function hostState(a: Attempt, state: TerminalState): boolean {
    if (!current(a) || state.openRequestToken !== a.token || (a.id && a.id !== state.terminalId)) return false;
    if (!state.terminalId || !Number.isSafeInteger(state.lastSeq) || state.lastSeq < 0) return false;
    a.id = state.terminalId;
    a.latestSeq = Math.max(a.latestSeq,state.lastSeq);
    // A delayed running/closing reply cannot revive or downgrade a retired or
    // settled state. In particular an opening reply may arrive after cancel.
    if (a.retired && !isRetired(state)) return true;
    if (a.state?.settled && !state.settled) return true;
    a.state = state;
    if (isRetired(state)) retire(a,false);
    else notify(a);
    checkCleanup(a);
    return true;
  }
  function sendClose(a: Attempt, request: TerminalCloseRequest, acknowledgement = false): void {
    let result: ReturnType<WorkspaceTerminalAPI["close"]>;
    try { result = api.close(request); }
    catch { error("cleanup_unknown"); return; }
    void result.then(reply => {
      if (!current(a)) return;
      if (reply.ok) hostState(a,reply.value.state);
      else if (!acknowledgement && reply.code === "closed" && !a.id) a.noOwner = true;
      else if (reply.code !== "closed") error("cleanup_unknown");
      checkCleanup(a);
    },()=>error("cleanup_unknown"));
  }
  function requestStop(a: Attempt): void {
    if (a.id && !a.stopById) {
      a.stopById = true;
      sendClose(a,{terminalId:a.id});
    } else if (!a.id && !a.stopByToken) {
      a.stopByToken = true;
      // The same Main document records even a cancel that arrives before open.
      sendClose(a,{openRequestToken:a.token});
    }
  }
  function clearSurface(a: Attempt): void {
    if (a.clearStarted || a.creating) return;
    a.clearStarted = true;
    const surface = a.surface; a.surface = undefined;
    if (!surface) { a.cleared = true; checkCleanup(a); return; }
    let result: Promise<boolean>;
    try { result = surface.clear(); }
    catch { error("cleanup_unknown"); return; }
    void result.then(cleared => {
      a.cleared = cleared === true;
      if (!a.cleared) error("cleanup_unknown");
      checkCleanup(a);
    },()=>error("cleanup_unknown"));
  }
  function retire(a: Attempt, request: boolean): void {
    if (!current(a)) return;
    if (!a.retired) {
      a.retired = true;
      discardInput(a);
      // Keep only bounded cleanup notifications across an unmounted pane. No
      // delayed output can touch the disposed surface; no timeout claims reap.
      a.cleanupTimer = setTimeout(()=>{
        unsubscribe(a); if (current(a)) error("cleanup_unknown");
      },30_000);
      (a.cleanupTimer as unknown as {unref?:()=>void}).unref?.();
    }
    clearSurface(a);
    if (request && current(a)) requestStop(a);
    if (current(a)) notify(a);
    checkCleanup(a);
  }

  function pumpRead(a: Attempt): void {
    if (!usable(a) || a.reading) return;
    a.reading = true; a.readWanted = false;
    let more = false;
    void (async ()=>{
      try {
        const reply = await api.read({terminalId:a.id!,afterSeq:a.afterSeq});
        if (!usable(a)) return; // An in-flight reply is not a license to render after revoke.
        if (!reply.ok) { error(reply.code); retire(a,true); return; }
        const r = reply.value;
        if (!hostState(a,r.state) || !usable(a)) {
          if (!a.retired) { error("unavailable"); retire(a,true); }
          return;
        }
        if (!Array.isArray(r.chunks) || r.chunks.length > TERMINAL_LIMITS.ringChunks) throw new Error("Invalid page");
        if (r.lostBeforeSeq !== null) {
          if (!Number.isSafeInteger(r.lostBeforeSeq) || r.lostBeforeSeq <= a.afterSeq+1) throw new Error("Invalid gap");
          a.afterSeq=r.lostBeforeSeq-1; a.outputLost=true;
          a.surface!.reset(); notify(a);
        }
        let bytesRead=0;
        for (const chunk of r.chunks) {
          if (!usable(a)) return;
          if (chunk.seq !== a.afterSeq+1 || chunk.seq > r.state.lastSeq) throw new Error("Invalid cursor");
          const bytes=decode(chunk.dataBase64);
          try {
            bytesRead+=bytes.length;
            if (bytesRead>TERMINAL_LIMITS.readBytes) throw new Error("Invalid read bound");
            if (!(await a.surface!.write(bytes))) {
              if (usable(a)) { error("unavailable"); retire(a,true); }
              return;
            }
          } finally { bytes.fill(0); }
          if (!usable(a)) return;
          a.afterSeq=chunk.seq;
        }
        if (r.hasMore && !r.chunks.length) throw new Error("Empty continuation");
        more=r.hasMore || (r.chunks.length>0 && a.latestSeq>a.afterSeq);
      } catch { if (usable(a)) { error("unavailable"); retire(a,true); } }
      finally {
        a.reading=false;
        if (usable(a) && (more || a.readWanted)) pumpRead(a);
      }
    })();
  }

  function pumpWrite(a: Attempt): void {
    if (!usable(a) || a.writing || !a.queue.length) return;
    const bytes=a.queue.shift()!;
    const length=bytes.length;
    a.writing=true;
    void (async()=>{
      try {
        const reply=await api.write({terminalId:a.id!,dataBase64:encode(bytes)});
        if (!usable(a)) return;
        if (!reply.ok || reply.value.acceptedBytes!==length) {
          // No replay or automatic continuation of a partially accepted command.
          discardInput(a);
          error(reply.ok?"queue_limit":reply.code);
          if (!reply.ok && reply.code!=="queue_limit") retire(a,true);
        }
      } catch { if (usable(a)) { discardInput(a); error("unavailable"); retire(a,true); } }
      finally { bytes.fill(0); a.queuedBytes=Math.max(0,a.queuedBytes-length); a.writing=false; if (usable(a)) pumpWrite(a); }
    })();
  }

  function pumpResize(a: Attempt): void {
    if (!usable(a) || a.resizing || !a.pendingSize) return;
    const desired=a.pendingSize; a.pendingSize=undefined;
    if (sameSize(a.size,desired)) return;
    a.resizing=true;
    void (async()=>{
      try {
        const reply=await api.resize({terminalId:a.id!,...desired});
        if (!usable(a)) return;
        if (reply.ok) { a.size=desired; a.surface!.resize(desired); }
        else { error(reply.code); if (reply.code!=="queue_limit") retire(a,true); }
      } catch { if (usable(a)) { error("unavailable"); retire(a,true); } }
      finally { a.resizing=false; if (usable(a)) pumpResize(a); }
    })();
  }

  async function start(sessionId: string, size: TerminalViewport): Promise<void> {
    if (disposed || active) { error("busy"); return; }
    if (!validSize(size)) { error("invalid_request"); return; }
    let token:string;
    try { token=deps.createToken(); } catch { error("unavailable"); return; }
    const a:Attempt={token,started:false,openDone:false,retired:false,creating:false,clearStarted:false,cleared:false,
      stopByToken:false,stopById:false,noOwner:false,afterSeq:0,latestSeq:0,reading:false,readWanted:false,outputLost:false,
      queue:[],queuedBytes:0,writing:false,size:{...size},resizing:false};
    active=a; notify(a);
    try {
      a.unsubscribe=api.onChanged(state=>{
        if (!hostState(a,state)) return;
        if (a.retired && !isRetired(state) && !a.state?.settled) requestStop(a);
        if (usable(a) && a.latestSeq>a.afterSeq) { a.readWanted=true; pumpRead(a); }
      });
      if (a.retired) { a.noOwner=true; return; }
      const reply=await api.open({sessionId,...size,openRequestToken:token});
      if (!current(a)) return;
      if (!reply.ok) { if (!a.retired) error(reply.code); retire(a,true); return; }
      if (!hostState(a,reply.value)) { error("unavailable"); retire(a,true); return; }
      if (disposed || a.retired || reply.value.phase!=="running") {
        retire(a,true); return;
      }
      a.creating=true;
      try { a.surface=deps.createSurface(size); }
      finally { a.creating=false; }
      if (disposed || a.retired) { retire(a,true); return; }
      a.started=true; notify(a); pumpRead(a);
      if (a.pendingSize) pumpResize(a);
    } catch { if (current(a)) { error("unavailable"); retire(a,true); } }
    finally { a.openDone=true; checkCleanup(a); }
  }

  return {
    start,
    stop() { if (active) retire(active,true); },
    dispose() { disposed=true; if (active) retire(active,true); },
    write(bytes: Uint8Array) {
      const a=active;
      if (!a || !usable(a)) return;
      if (!bytes.length || bytes.length>TERMINAL_LIMITS.writeBytes || a.queuedBytes+bytes.length>TERMINAL_LIMITS.queuedInputBytes || a.queue.length>=128) {
        error("queue_limit"); return;
      }
      a.queue.push(bytes.slice()); a.queuedBytes+=bytes.length; pumpWrite(a);
    },
    resize(size:TerminalViewport) {
      const a=active;
      if (!a || a.retired || !validSize(size)) return;
      a.pendingSize={...size}; pumpResize(a);
    },
  };
}
