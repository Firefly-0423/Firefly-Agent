import { randomUUID } from "node:crypto";
import {
  parseTerminalClose, parseTerminalOpen, parseTerminalRead, parseTerminalResize, parseTerminalWrite,
  TERMINAL_LIMITS,
  type TerminalChanged, type TerminalCloseRequest, type TerminalError, type TerminalOpenRequest,
  type TerminalReadRequest, type TerminalReadResult, type TerminalReply, type TerminalResizeRequest,
  type TerminalState, type TerminalWriteRequest,
} from "../../../shared/user-terminal-types";

/** The IPC adapter derives this object identity from the actual trusted document. */
export interface TerminalRequester { readonly document: object }
/** A Main-only capture; directory and lifecycle signals must not come from renderer input. */
export interface TerminalAccess {
  readonly sessionId: string;
  readonly root: string;
  /** Synchronous, sticky loss of document, foreground, binding, account or mode. */
  readonly signal: AbortSignal;
  /** Only when the originating document can no longer display its old output. */
  readonly documentGone: AbortSignal;
  /** Re-evaluate the original logical lease without probing the filesystem. */
  current(): boolean;
  /** Main-only physical directory proof, called only at startup boundaries. */
  startupDirectoryCurrent(): boolean;
}
export interface TerminalTransportOptions {
  readonly root: string;
  readonly cols: number;
  readonly rows: number;
  readonly signal: AbortSignal;
  onData(bytes: Uint8Array): void;
  /** A notification alone is not a native reaping proof. */
  onExit(exitCode: number | null): void;
}
export interface TerminalReap { settled: boolean; exitCode: number | null }
/**
 * createTransport must be side-effect-free; from prepare onwards the transport
 * owns all native work. prepare MUST NOT launch PowerShell. start commits the
 * prepared instance; stop must inhibit pending commits and verify actual native
 * job/helper/pipe cleanup, including a pending prepare/start.
 */
export interface TerminalTransport {
  prepare(): Promise<boolean>;
  start(): Promise<boolean>;
  write(bytes: Uint8Array): boolean;
  resize(cols: number, rows: number): boolean;
  stop(): Promise<TerminalReap>;
}
export interface TerminalOwnerDependencies {
  captureAccess(requester: TerminalRequester, sessionId: string): TerminalAccess | null;
  /** Atomic reservation shared with pending/active/unreaped CUA. */
  tryAcquireExclusive(): { release(): void } | null;
  confirmUser(requester: TerminalRequester, access: TerminalAccess, signal: AbortSignal): Promise<boolean>;
  createTransport(options: TerminalTransportOptions): TerminalTransport;
  emitChanged(requester: TerminalRequester, event: TerminalChanged): void;
}

interface StoredChunk { seq: number; bytes: Buffer }
interface Entry {
  requester: TerminalRequester;
  access: TerminalAccess;
  lease: { release(): void };
  id: string;
  openRequestToken?: string;
  controller: AbortController;
  phase: TerminalState["phase"];
  retired: boolean;
  settled: boolean;
  exitCode: number | null;
  startRequested: boolean;
  transport?: TerminalTransport;
  admissionPending: boolean;
  admissionDone: Promise<void>;
  finishAdmission: () => void;
  stopStarted: boolean;
  stopDone?: Promise<void>;
  chunks: StoredChunk[];
  bytes: number;
  lastSeq: number;
  exposed: boolean;
  displayCleared: boolean;
  releaseStarted: boolean;
  clearToken?: string;
  notifyTimer?: ReturnType<typeof setTimeout>;
  detachSignals: () => void;
}
const ok = <T>(value: T): TerminalReply<T> => ({ ok: true, value });
const no = <T>(code: TerminalError): TerminalReply<T> => ({ ok: false, code });
function capturedCurrent(access: TerminalAccess): boolean {
  if (access.signal.aborted || access.documentGone.aborted) return false;
  try {
    return access.current() === true && !access.signal.aborted && !access.documentGone.aborted;
  } catch {
    // A failure to revalidate the original authority is revocation.
    return false;
  }
}
function snapshot(e: Entry): TerminalState {
  return {
    terminalId: e.id, ...(e.openRequestToken ? { openRequestToken: e.openRequestToken } : {}),
    phase: e.phase, settled: e.settled, lastSeq: e.lastSeq,
    exitCode: e.exitCode, ...(e.clearToken ? { clearToken: e.clearToken } : {}),
  };
}
function forgetBytes(e: Entry): void {
  for (const chunk of e.chunks) chunk.bytes.fill(0);
  e.chunks = [];
  e.bytes = 0;
}
function validExitCode(exitCode: unknown): exitCode is number | null {
  return exitCode === null || (typeof exitCode === "number" && Number.isInteger(exitCode)
    && exitCode >= -0x80000000 && exitCode <= 0xffffffff);
}

export function createTerminalOwner(deps: TerminalOwnerDependencies) {
  let active: Entry | undefined;
  // Bounded metadata tombstone for idempotent close. Never retains output or a grant.
  let previous: { document: object; id: string; state: TerminalState } | undefined;
  let disposed = false;
  const MAX_DOCUMENT_ATTEMPTS = 256;
  // This is a bounded one-time *cancel/open correlation* ledger, never an
  // authorization cache. A preordered cancel is sticky for the real doc.
  // No eviction can make an old token valid again; reload creates a new doc.
  const attempts = new WeakMap<object, Map<string, boolean>>();
  function ledger(document: object): Map<string, boolean> {
    let result = attempts.get(document);
    if (!result) { result = new Map(); attempts.set(document, result); }
    return result;
  }

  const live = (e: Entry): boolean =>
    active === e && !disposed && !e.retired && capturedCurrent(e.access)
    && active === e && !e.retired && !disposed;

  function startupCurrent(e: Entry): boolean {
    if (!live(e)) return false;
    try { return e.access.startupDirectoryCurrent() === true && live(e); }
    catch { return false; }
  }

  function emit(e: Entry): void {
    if (e.notifyTimer) { clearTimeout(e.notifyTimer); e.notifyTimer = undefined; }
    if (active !== e || e.access.documentGone.aborted) return;
    try { deps.emitChanged(e.requester, snapshot(e)); }
    catch { /* Notification failure grants nothing; the owner remains authoritative. */ }
  }

  function scheduleChanged(e: Entry): void {
    if (e.notifyTimer || e.retired) return;
    e.notifyTimer = setTimeout(() => {
      e.notifyTimer = undefined;
      if (live(e)) emit(e);
      else retire(e);
    }, TERMINAL_LIMITS.changedIntervalMs);
    e.notifyTimer.unref?.();
  }

  function maybeRelease(e: Entry): void {
    if (active !== e || e.admissionPending || !e.retired || !e.settled || e.releaseStarted) return;
    if (e.exposed && !e.displayCleared && !e.access.documentGone.aborted) return;
    e.releaseStarted = true;
    // No other admission may succeed until the exclusive lease release returns.
    try { e.lease.release(); }
    catch {
      // Unknown state of the exclusion owner: never reopen around it.
      e.phase = "failed";
      emit(e);
      return;
    }
    e.detachSignals();
    if (e.notifyTimer) clearTimeout(e.notifyTimer);
    forgetBytes(e);
    e.clearToken = undefined;
    previous = { document: e.requester.document, id: e.id, state: snapshot(e) };
    active = undefined;
  }

  function acceptReap(e: Entry, result: TerminalReap): void {
    // Only the transport's independently verified result can settle a job.
    if (result?.settled === true && validExitCode(result.exitCode)) {
      e.settled = true;
      e.exitCode = result.exitCode;
      e.phase = "closed";
    } else {
      e.settled = false;
      e.exitCode = null;
      e.phase = "failed";
    }
    emit(e);
    maybeRelease(e);
  }
  function beginStop(e: Entry): void {
    if (e.stopStarted || !e.transport) return;
    e.stopStarted = true;
    try {
      e.stopDone = Promise.resolve(e.transport.stop()).then(
        result => acceptReap(e, result),
        () => acceptReap(e, { settled: false, exitCode: null }),
      );
    } catch {
      acceptReap(e, { settled: false, exitCode: null });
      e.stopDone = Promise.resolve();
    }
  }

  function retire(e: Entry): void {
    if (active !== e || e.retired) return;
    e.retired = true;
    e.phase = "closing";
    forgetBytes(e);
    if (e.exposed && !e.access.documentGone.aborted) {
      try { e.clearToken = randomUUID(); }
      catch { /* No token means the display barrier stays locked until document loss. */ }
    }
    // The security cut occurs synchronously, independently of native reaping.
    e.controller.abort();
    if (e.transport) beginStop(e);
    else if (!e.admissionPending) {
      e.settled = true;
      e.phase = "closed";
    }
    emit(e);
    maybeRelease(e);
  }

  function retireIfGone(e: Entry): void {
    retire(e);
    if (e.access.documentGone.aborted) {
      e.clearToken = undefined;
      maybeRelease(e);
    }
  }

  function receive(e: Entry, bytes: Uint8Array): void {
    if (active !== e || e.retired) return;
    if (!live(e)) { retireIfGone(e); return; }
    // Native output remains private until read(). Running I/O observes only
    // the original logical lease; physical directory proofs belong to startup.
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > TERMINAL_LIMITS.chunkBytes
      || e.lastSeq >= Number.MAX_SAFE_INTEGER || !e.startRequested) {
      // Out-of-contract native frames are not forwarded or treated as legitimate output.
      retire(e);
      return;
    }
    if (bytes.byteLength === 0) return;
    const copy = Buffer.from(bytes);
    e.chunks.push({ seq: ++e.lastSeq, bytes: copy });
    e.bytes += copy.length;
    while (e.bytes > TERMINAL_LIMITS.ringBytes || e.chunks.length > TERMINAL_LIMITS.ringChunks) {
      const removed = e.chunks.shift()!;
      e.bytes -= removed.bytes.length;
      removed.bytes.fill(0);
    }
    scheduleChanged(e);
  }

  function activeFor(requester: TerminalRequester, terminalId: string): Entry | undefined {
    const e = active;
    return e && e.id === terminalId && e.requester.document === requester.document ? e : undefined;
  }
  function usable(e: Entry | undefined): e is Entry {
    if (!e || e.retired) return false;
    if (!live(e)) { retire(e); return false; }
    return e.phase === "running";
  }

  async function open(requester: TerminalRequester, request: TerminalOpenRequest): Promise<TerminalReply<TerminalState>> {
    const parsed = parseTerminalOpen(request);
    if (!parsed) return no("invalid_request");
    if (disposed) return no("unavailable");
    if (active) return no("busy");
    const token = parsed.openRequestToken;
    const attempt = token ? ledger(requester.document) : undefined;
    if (token && attempt) {
      if (attempt.has(token) || attempt.size >= MAX_DOCUMENT_ATTEMPTS) return no("closed");
      attempt.set(token, false);
    }
    const openingCurrent = () => !token || attempt?.get(token) === false;
    let access: TerminalAccess | null;
    try { access = deps.captureAccess(requester, parsed.sessionId); }
    catch { return no("unauthorized"); }
    if (!access || access.sessionId !== parsed.sessionId || !access.root || !capturedCurrent(access) || !openingCurrent()) return no("unauthorized");

    let lease: ReturnType<TerminalOwnerDependencies["tryAcquireExclusive"]>;
    try { lease = deps.tryAcquireExclusive(); }
    catch { return no("unavailable"); }
    if (!lease) return no("busy");

    let finishAdmission!: () => void;
    const admissionDone = new Promise<void>(resolve => { finishAdmission = resolve; });
    const e: Entry = {
      requester: { document: requester.document }, access, lease, id: randomUUID(), openRequestToken: token,
      controller: new AbortController(), phase: "starting", retired: false, settled: false, exitCode: null,
      startRequested: false, admissionPending: true, admissionDone, finishAdmission,
      stopStarted: false, chunks: [], bytes: 0, lastSeq: 0, exposed: false,
      displayCleared: false, releaseStarted: false,
      detachSignals: () => {},
    };
    previous = undefined;
    active = e;
    const invalidated = () => retireIfGone(e);
    const documentGone = () => retireIfGone(e);
    access.signal.addEventListener("abort", invalidated, { once: true });
    access.documentGone.addEventListener("abort", documentGone, { once: true });
    e.detachSignals = () => {
      access.signal.removeEventListener("abort", invalidated);
      access.documentGone.removeEventListener("abort", documentGone);
    };
    function refuse(code: TerminalError): TerminalReply<TerminalState> {
      retire(e);
      return no(code);
    }
    try {
      if (!openingCurrent()) return refuse("closed");
      if (!startupCurrent(e)) return refuse("unauthorized");
      emit(e);
      // emitChanged and other injected trusted callbacks are still stage boundaries.
      if (!live(e)) return refuse("unauthorized");
      const consent = await deps.confirmUser(e.requester, access, e.controller.signal);
      if (!live(e)) return refuse("unauthorized");
      if (consent !== true) return refuse("permission_required");
      if (!startupCurrent(e)) return refuse("unauthorized");

      e.transport = deps.createTransport({
        root: access.root, cols: parsed.cols, rows: parsed.rows, signal: e.controller.signal,
        onData: data => receive(e, data),
        onExit: () => retire(e),
      });
      // A synchronous side-effect-free factory may trigger invalidation callbacks.
      // In that case its returned handle still needs its stop proof.
      if (!live(e)) { beginStop(e); return refuse("unauthorized"); }
      const prepared = await e.transport.prepare();
      if (!live(e)) return refuse("unauthorized");
      if (prepared !== true) return refuse("unavailable");
      if (!startupCurrent(e)) return refuse("unauthorized");

      e.startRequested = true;
      const started = await e.transport.start();
      if (!live(e)) return refuse("unauthorized");
      if (started !== true) return refuse("unavailable");
      if (!startupCurrent(e)) return refuse("unauthorized");
      e.phase = "running";
      emit(e);
      if (!live(e)) return refuse("unauthorized");
      return ok(snapshot(e));
    } catch {
      return refuse("unavailable");
    } finally {
      e.admissionPending = false;
      if (e.retired && !e.transport) {
        e.settled = true;
        e.phase = "closed";
        emit(e);
      } else if (e.retired) beginStop(e);
      e.finishAdmission();
      maybeRelease(e);
    }
  }

  function read(requester: TerminalRequester, request: TerminalReadRequest): TerminalReply<TerminalReadResult> {
    const parsed = parseTerminalRead(request);
    if (!parsed) return no("invalid_request");
    const e = activeFor(requester, parsed.terminalId);
    if (!usable(e)) return no("closed");
    if (parsed.afterSeq > e.lastSeq) return no("invalid_request");
    const first = e.chunks[0]?.seq;
    const lostBeforeSeq = first !== undefined && parsed.afterSeq < first - 1 ? first : null;
    const chunks: TerminalReadResult["chunks"] = [];
    let readBytes = 0;
    for (const chunk of e.chunks) {
      if (chunk.seq <= parsed.afterSeq) continue;
      if (readBytes + chunk.bytes.length > TERMINAL_LIMITS.readBytes) break;
      chunks.push({ seq: chunk.seq, dataBase64: chunk.bytes.toString("base64") });
      readBytes += chunk.bytes.length;
    }
    // No return of data after observed revocation, even if current() retires it.
    if (!usable(e)) return no("closed");
    if (chunks.length) e.exposed = true;
    const last = chunks.at(-1)?.seq ?? parsed.afterSeq;
    return ok({ state: snapshot(e), chunks, lostBeforeSeq, hasMore: last < e.lastSeq });
  }

  function write(requester: TerminalRequester, request: TerminalWriteRequest): TerminalReply<{ acceptedBytes: number }> {
    const parsed = parseTerminalWrite(request);
    if (!parsed) return no("invalid_request");
    const e = activeFor(requester, parsed.terminalId);
    const bytes = Buffer.from(parsed.dataBase64, "base64");
    try {
      if (!usable(e) || !e.transport) return no("closed");
      // Transport writes must copy into its bounded queue before returning.
      const accepted = e.transport.write(bytes);
      if (!usable(e)) return no("closed");
      return accepted ? ok({ acceptedBytes: bytes.length }) : no("queue_limit");
    } catch { if (e) retire(e); return no("unavailable"); }
    finally { bytes.fill(0); }
  }

  function resize(requester: TerminalRequester, request: TerminalResizeRequest): TerminalReply<null> {
    const parsed = parseTerminalResize(request);
    if (!parsed) return no("invalid_request");
    const e = activeFor(requester, parsed.terminalId);
    if (!usable(e) || !e.transport) return no("closed");
    try {
      const accepted = e.transport.resize(parsed.cols, parsed.rows);
      if (!usable(e)) return no("closed");
      return accepted ? ok(null) : no("queue_limit");
    } catch { retire(e); return no("unavailable"); }
  }

  function close(requester: TerminalRequester, request: TerminalCloseRequest): TerminalReply<{ state: TerminalState }> {
    const parsed = parseTerminalClose(request);
    if (!parsed) return no("invalid_request");
    if ("openRequestToken" in parsed) {
      const token = parsed.openRequestToken;
      const attempt = ledger(requester.document);
      // Record only this real document. At capacity every new opening is
      // refused, so an unknown cancellation cannot later revive an attempt.
      if (attempt.has(token) || attempt.size < MAX_DOCUMENT_ATTEMPTS) attempt.set(token, true);
      const e = active;
      if (!e || e.requester.document !== requester.document || e.openRequestToken !== token) return no("closed");
      retire(e);
      return ok({ state: snapshot(e) });
    }
    const e = activeFor(requester, parsed.terminalId);
    if (!e) {
      if (!parsed.displayClearedToken && previous?.id === parsed.terminalId && previous.document === requester.document) {
        return ok({ state: { ...previous.state } });
      }
      return no("closed");
    }
    if (parsed.displayClearedToken) {
      // Cancellation/clearance only: old, revoked document cannot read/write or create.
      if (!e.retired || e.clearToken !== parsed.displayClearedToken || e.access.documentGone.aborted) return no("invalid_request");
      e.clearToken = undefined;
      e.displayCleared = true;
      emit(e);
      maybeRelease(e);
    } else retire(e);
    return ok({ state: snapshot(e) });
  }

  async function dispose(): Promise<boolean> {
    disposed = true;
    const e = active;
    if (!e) return true;
    retire(e);
    await e.admissionDone;
    await e.stopDone;
    // This value confirms native cleanup only; the display barrier is separate.
    return e.settled;
  }

  return { open, read, write, resize, close, dispose };
}
export type TerminalOwner = ReturnType<typeof createTerminalOwner>;
