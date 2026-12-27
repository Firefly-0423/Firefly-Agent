import { describe, expect, it, vi } from "vitest";
import { TERMINAL_LIMITS, type TerminalChanged, type TerminalReply, type TerminalState } from "../../../shared/user-terminal-types";
import { createTerminalOwner, type TerminalAccess, type TerminalOwnerDependencies, type TerminalRequester, type TerminalTransport, type TerminalTransportOptions } from "./terminal-owner";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const sessionId = "d0a4777f-a683-4d9a-89c3-a30fab3b59df";
const openArgs = { sessionId, cols: 80, rows: 24 };
const otherSession = "49731a4c-f603-4aca-b31a-360a3cf2b200";

function valueOf<T>(reply: TerminalReply<T>): T {
  if (!reply.ok) throw new Error(`Unexpected terminal error: ${reply.code}`);
  return reply.value;
}

async function microtasks() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function fixture() {
  const ownerDocument = {};
  const requester: TerminalRequester = { document: ownerDocument };
  const stranger: TerminalRequester = { document: {} };
  const invalid = new AbortController();
  const gone = new AbortController();
  let current = true;
  let directoryCurrent = true;
  const startupDirectoryCurrent=vi.fn(()=>directoryCurrent);
  let occupied = false;
  const released = vi.fn(() => { occupied = false; });
  const emitChanged = vi.fn((_sender: TerminalRequester, _event: TerminalChanged) => {});
  const access: TerminalAccess = {
    sessionId, root: "D:\\authorized-project", signal: invalid.signal, documentGone: gone.signal,
    current: () => current && !invalid.signal.aborted && !gone.signal.aborted,
    startupDirectoryCurrent,
  };
  let callbacks: TerminalTransportOptions | undefined;
  const written: Buffer[] = [];
  const transport = {
    prepare: vi.fn(async () => true),
    start: vi.fn(async () => true),
    write: vi.fn((bytes: Uint8Array) => { written.push(Buffer.from(bytes)); return true; }),
    resize: vi.fn((_cols: number, _rows: number) => true),
    stop: vi.fn(async (): Promise<{ settled: boolean; exitCode: number | null }> => ({ settled: true, exitCode: 0 })),
  } satisfies TerminalTransport;
  const tryAcquireExclusive = vi.fn(() => {
    if (occupied) return null;
    occupied = true;
    return { release: released };
  });
  const confirmUser = vi.fn(async (_requester: TerminalRequester, _access: TerminalAccess, _signal: AbortSignal) => true);
  const createTransport = vi.fn((options: TerminalTransportOptions) => { callbacks = options; return transport; });
  const captureAccess = vi.fn((who: TerminalRequester, wantedSession: string) =>
    who.document === ownerDocument && wantedSession === sessionId ? access : null);
  const deps: TerminalOwnerDependencies = {
    captureAccess, tryAcquireExclusive, confirmUser, createTransport, emitChanged,
  };
  const owner = createTerminalOwner(deps);
  return {
    owner, requester, stranger, access, deps, transport, written, confirmUser, createTransport, tryAcquireExclusive, emitChanged, released,startupDirectoryCurrent,
    setDirectoryCurrent: (next:boolean)=>{directoryCurrent=next;},
    invalidate: () => invalid.abort(), documentGone: () => gone.abort(), setCurrent: (next: boolean) => { current = next; },
    occupy: () => { occupied = true; },
    output(data: Uint8Array) { if (!callbacks) throw new Error("transport not attached"); callbacks.onData(data); },
    exit(exitCode: number | null) { if (!callbacks) throw new Error("transport not attached"); callbacks.onExit(exitCode); },
    get transportSignal() { return callbacks?.signal; },
    async open(): Promise<TerminalState> { return valueOf(await owner.open(requester, openArgs)); },
  };
}

describe("manual user terminal owner", () => {
  it("denies unowned sessions and documents before any approval or process side effect", async () => {
    const f = fixture();
    expect(await f.owner.open(f.stranger, openArgs)).toMatchObject({ ok: false });
    expect(await f.owner.open(f.requester, { ...openArgs, sessionId: otherSession })).toMatchObject({ ok: false });
    f.setCurrent(false);
    expect(await f.owner.open(f.requester, openArgs)).toMatchObject({ ok: false });
    expect(f.confirmUser).not.toHaveBeenCalled();
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.tryAcquireExclusive).not.toHaveBeenCalled();
  });

  it("refuses terminal admission while another exclusive desktop action owns the host", async () => {
    const f = fixture();
    f.occupy();
    expect(await f.owner.open(f.requester, openArgs)).toEqual({ ok: false, code: "busy" });
    expect(f.confirmUser).not.toHaveBeenCalled();
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.released).not.toHaveBeenCalled();
  });

  it("starts no transport if native user consent is declined and releases its reservation", async () => {
    const f = fixture();
    f.confirmUser.mockResolvedValueOnce(false);
    expect(await f.owner.open(f.requester, openArgs)).toEqual({ ok: false, code: "permission_required" });
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.released).toHaveBeenCalledTimes(1);
  });

  it("reserves exclusively before the modal and retires forever when the host scope changes during consent", async () => {
    const f = fixture();
    const consent = deferred<boolean>();
    f.confirmUser.mockImplementationOnce(() => consent.promise);
    const opening = f.owner.open(f.requester, openArgs);
    await microtasks();
    expect(f.confirmUser).toHaveBeenCalledTimes(1);
    expect(await f.owner.open(f.requester, openArgs)).toEqual({ ok: false, code: "busy" });
    f.invalidate();
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.released).not.toHaveBeenCalled();
    consent.resolve(true);
    expect(await opening).toMatchObject({ ok: false });
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.released).toHaveBeenCalledTimes(1);
    expect(await f.owner.open(f.requester, openArgs)).toMatchObject({ ok: false });
  });

  it("aborts during prepare without committing a late shell; does not free exclusive lease until admission and reap finish", async () => {
    const f = fixture();
    const preparation = deferred<boolean>();
    const reaped = deferred<{ settled: boolean; exitCode: number | null }>();
    f.transport.prepare.mockImplementationOnce(() => preparation.promise);
    f.transport.stop.mockImplementationOnce(() => reaped.promise);
    const opening = f.owner.open(f.requester, openArgs);
    await microtasks();
    expect(f.transport.prepare).toHaveBeenCalledTimes(1);
    f.invalidate();
    expect(f.transportSignal?.aborted).toBe(true);
    expect(f.transport.stop).toHaveBeenCalledTimes(1);
    reaped.resolve({ settled: true, exitCode: null });
    await microtasks();
    expect(f.released).not.toHaveBeenCalled();
    preparation.resolve(true);
    expect(await opening).toMatchObject({ ok: false });
    expect(f.transport.start).not.toHaveBeenCalled();
    expect(f.released).toHaveBeenCalledTimes(1);
  });

  it("aborts a pending commit and never reports an unauthorized late ready as running", async () => {
    const f = fixture();
    const starting = deferred<boolean>();
    f.transport.start.mockImplementationOnce(() => starting.promise);
    const opening = f.owner.open(f.requester, openArgs);
    await microtasks();
    expect(f.transport.start).toHaveBeenCalledTimes(1);
    f.invalidate();
    expect(f.transportSignal?.aborted).toBe(true);
    expect(f.transport.stop).toHaveBeenCalledTimes(1);
    expect(f.released).not.toHaveBeenCalled();
    starting.resolve(true);
    expect(await opening).toMatchObject({ ok: false });
    expect(f.emitChanged.mock.calls.some(([, changed]) => changed.phase === "running")).toBe(false);
    expect(f.released).toHaveBeenCalledTimes(1);
  });

  it("uses only the captured workspace root and exact bytes, returns startup output by cursor and isolates other documents", async () => {
    const f = fixture();
    f.transport.start.mockImplementationOnce(async () => {
      f.output(Buffer.from("real-prompt> "));
      return true;
    });
    const state = await f.open();
    expect(state).toMatchObject({ phase: "running", settled: false });
    const [{ root, cols, rows }] = f.createTransport.mock.calls[0];
    expect({ root, cols, rows }).toEqual({ root: f.access.root, cols: 80, rows: 24 });
    const read = { terminalId: state.terminalId, afterSeq: 0 };
    expect(valueOf(f.owner.read(f.requester, read)).chunks).toEqual([{ seq: 1, dataBase64: Buffer.from("real-prompt> ").toString("base64") }]);
    expect(valueOf(f.owner.read(f.requester, { ...read, afterSeq: 1 })).chunks).toEqual([]);
    expect(f.owner.read(f.stranger, read)).toMatchObject({ ok: false });
    expect(f.owner.close(f.stranger, { terminalId: state.terminalId })).toMatchObject({ ok: false });
    expect(f.owner.resize(f.stranger, { terminalId: state.terminalId, cols: 90, rows: 30 })).toMatchObject({ ok: false });
    expect(f.owner.write(f.stranger, { terminalId: state.terminalId, dataBase64: "Aw==" })).toMatchObject({ ok: false });
    expect(f.transport.stop).not.toHaveBeenCalled();
    expect(f.transport.write).not.toHaveBeenCalled();
    const bytes = Buffer.from([0x03, 0x20, 0x0d, 0x1b]);
    expect(valueOf(f.owner.write(f.requester, { terminalId: state.terminalId, dataBase64: bytes.toString("base64") }))).toEqual({ acceptedBytes: 4 });
    expect(f.written).toEqual([bytes]);
    expect(valueOf(f.owner.resize(f.requester, { terminalId: state.terminalId, cols: 90, rows: 30 }))).toBeNull();
    expect(f.transport.resize.mock.calls).toEqual([[90, 30]]);
    expect(f.emitChanged.mock.calls.every(([recipient, event]) =>
      recipient.document === f.requester.document && !("chunks" in event) && !("dataBase64" in event))).toBe(true);
    f.documentGone();
    await microtasks();
    expect(f.released).toHaveBeenCalledTimes(1);
  });

  it("returns bounded read pages with deterministic loss marker rather than retaining unbounded output", async () => {
    const f = fixture();
    const state = await f.open();
    const count = TERMINAL_LIMITS.ringBytes / TERMINAL_LIMITS.chunkBytes;
    for (let i = 0; i < count + 5; i++) f.output(Buffer.alloc(TERMINAL_LIMITS.chunkBytes, i));
    const first = valueOf(f.owner.read(f.requester, { terminalId: state.terminalId, afterSeq: 0 }));
    expect(first.lostBeforeSeq).toBe(6);
    expect(first.chunks[0].seq).toBe(6);
    expect(first.chunks.reduce((n, chunk) => n + Buffer.from(chunk.dataBase64, "base64").length, 0)).toBe(TERMINAL_LIMITS.readBytes);
    expect(first.hasMore).toBe(true);
    const last = valueOf(f.owner.read(f.requester, { terminalId: state.terminalId, afterSeq: count + 4 }));
    expect(last.chunks.map(({ seq }) => seq)).toEqual([count + 5]);
    expect(last.hasMore).toBe(false);
    expect(f.owner.read(f.requester, { terminalId: state.terminalId, afterSeq: count + 6 })).toMatchObject({ ok: false, code: "invalid_request" });
    f.documentGone();
    await microtasks();
  });

  it("preserves real queue refusal rather than acknowledging unsent bytes", async () => {
    const f = fixture();
    const state = await f.open();
    f.transport.write.mockReturnValueOnce(false);
    expect(f.owner.write(f.requester, { terminalId: state.terminalId, dataBase64: "YQ==" })).toEqual({ ok: false, code: "queue_limit" });
    f.documentGone();
    await microtasks();
  });

  it("revokes synchronously without a new input; ignores late outputs and waits for both display clearance and genuine reap", async () => {
    const f = fixture();
    const state = await f.open();
    const terminalId = state.terminalId;
    f.output(Buffer.from("visible-sensitive-bytes"));
    expect(valueOf(f.owner.read(f.requester, { terminalId, afterSeq: 0 })).chunks).toHaveLength(1);
    const completion = deferred<{ settled: boolean; exitCode: number | null }>();
    f.transport.stop.mockImplementationOnce(() => completion.promise);
    f.invalidate();
    expect(f.transportSignal?.aborted).toBe(true);
    expect(f.transport.stop).toHaveBeenCalledTimes(1);
    expect(f.owner.write(f.requester, { terminalId, dataBase64: "YQ==" })).toMatchObject({ ok: false });
    expect(f.owner.resize(f.requester, { terminalId, cols: 80, rows: 24 })).toMatchObject({ ok: false });
    f.output(Buffer.from("late-stale-bytes"));
    expect(f.owner.read(f.requester, { terminalId, afterSeq: 0 })).toMatchObject({ ok: false });
    const closing = valueOf(f.owner.close(f.requester, { terminalId })).state;
    expect(closing).toMatchObject({ phase: "closing", settled: false, clearToken: expect.any(String) });
    expect(f.released).not.toHaveBeenCalled();
    const displayClearedToken = closing.clearToken!;
    expect(f.owner.close(f.stranger, { terminalId, displayClearedToken })).toMatchObject({ ok: false });
    expect(f.owner.close(f.requester, { terminalId, displayClearedToken: "a0a787f6-db1e-4d2e-872b-923a450aad49" })).toMatchObject({ ok: false });
    expect(valueOf(f.owner.close(f.requester, { terminalId, displayClearedToken })).state.settled).toBe(false);
    expect(f.released).not.toHaveBeenCalled();
    completion.resolve({ settled: true, exitCode: 0 });
    await microtasks();
    expect(f.released).toHaveBeenCalledTimes(1);
    expect(valueOf(f.owner.close(f.requester, { terminalId })).state).toMatchObject({ settled: true, phase: "closed" });
    expect(f.owner.write(f.requester, { terminalId, dataBase64: "YQ==" })).toMatchObject({ ok: false });
    expect(f.transport.write).not.toHaveBeenCalled();
  });

  it("does not release a reaped terminal while the original visible pane still contains disclosed output", async () => {
    const f = fixture();
    const { terminalId } = await f.open();
    f.output(Buffer.from("visible output"));
    valueOf(f.owner.read(f.requester, { terminalId, afterSeq: 0 }));
    valueOf(f.owner.close(f.requester, { terminalId }));
    await microtasks();
    expect(f.released).not.toHaveBeenCalled();
    const closed = valueOf(f.owner.close(f.requester, { terminalId })).state;
    expect(closed).toMatchObject({ phase: "closed", settled: true, clearToken: expect.any(String) });
    expect(await f.owner.open(f.requester, openArgs)).toEqual({ ok: false, code: "busy" });
    f.documentGone();
    await microtasks();
    expect(f.released).toHaveBeenCalledTimes(1);
  });

  it("never reports process cleanup when the transport cannot prove it, even after the document disappears", async () => {
    const f = fixture();
    const { terminalId } = await f.open();
    f.transport.stop.mockResolvedValueOnce({ settled: false, exitCode: null });
    valueOf(f.owner.close(f.requester, { terminalId }));
    await microtasks();
    expect(valueOf(f.owner.close(f.requester, { terminalId })).state).toMatchObject({ phase: "failed", settled: false });
    f.documentGone();
    await microtasks();
    expect(f.released).not.toHaveBeenCalled();
    expect(f.transport.stop).toHaveBeenCalledTimes(1);
  });

  it("rejects a changed underlying authority on read, does not revive the terminal on restoration", async () => {
    const f = fixture();
    const { terminalId } = await f.open();
    f.output(Buffer.from("old-data"));
    f.setCurrent(false);
    expect(f.owner.read(f.requester, { terminalId, afterSeq: 0 })).toMatchObject({ ok: false });
    f.setCurrent(true);
    expect(f.owner.read(f.requester, { terminalId, afterSeq: 0 })).toMatchObject({ ok: false });
    await microtasks();
    expect(f.transport.stop).toHaveBeenCalledTimes(1);
    expect(f.released).toHaveBeenCalledTimes(1);
    const again = await f.open();
    expect(again.terminalId).not.toBe(terminalId);
    expect(f.owner.read(f.requester, { terminalId, afterSeq: 0 })).toMatchObject({ ok: false });
    f.documentGone();
    await microtasks();
  });

  it("keeps a host-exclusive lease when native stop throws instead of manufacturing a settled state", async () => {
    const f = fixture();
    const { terminalId } = await f.open();
    f.transport.stop.mockRejectedValueOnce(new Error("native cleanup unavailable"));
    f.documentGone();
    await microtasks();
    expect(valueOf(f.owner.close(f.requester, { terminalId })).state).toMatchObject({ phase: "failed", settled: false });
    expect(f.released).not.toHaveBeenCalled();
    expect(await f.owner.dispose()).toBe(false);
  });

  it("ignores a premature clear-ack rather than treating a renderer-supplied token as authority", async () => {
    const f = fixture();
    const { terminalId } = await f.open();
    const premature = f.owner.close(f.requester, { terminalId, displayClearedToken: "3d4f3523-42d5-4c82-b7d9-2434f2db3065" });
    expect(premature).toMatchObject({ ok: false });
    expect(f.transport.stop).not.toHaveBeenCalled();
    expect(f.owner.write(f.requester, { terminalId, dataBase64: "YQ==" }).ok).toBe(true);
    f.documentGone();
    await microtasks();
  });

  it("quiesces on owner disposal and waits for actual native completion", async () => {
    const f = fixture();
    await f.open();
    const completion = deferred<{ settled: boolean; exitCode: number | null }>();
    f.transport.stop.mockImplementationOnce(() => completion.promise);
    const disposal = f.owner.dispose();
    expect(f.transportSignal?.aborted).toBe(true);
    expect(f.transport.stop).toHaveBeenCalledTimes(1);
    expect(f.released).not.toHaveBeenCalled();
    expect(await f.owner.open(f.requester, openArgs)).toMatchObject({ ok: false });
    completion.resolve({ settled: true, exitCode: null });
    expect(await disposal).toBe(true);
    expect(f.released).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a native exit notification from a confirmed process-tree reap", async () => {
    const f = fixture();
    const { terminalId } = await f.open();
    const completion = deferred<{ settled: boolean; exitCode: number | null }>();
    f.transport.stop.mockImplementationOnce(() => completion.promise);
    f.exit(7);
    expect(valueOf(f.owner.close(f.requester, { terminalId })).state).toMatchObject({ phase: "closing", settled: false });
    expect(f.released).not.toHaveBeenCalled();
    completion.resolve({ settled: true, exitCode: 7 });
    await microtasks();
    expect(valueOf(f.owner.close(f.requester, { terminalId })).state).toMatchObject({ phase: "closed", settled: true, exitCode: 7 });
    expect(f.released).toHaveBeenCalledTimes(1);
  });
});

describe("opaque open-attempt correlation", () => {
  const attempt = "d3d9a773-0705-475a-92ab-4a9d97cb94b9";
  const another = "8d9be0ab-1c46-4fb6-b020-e188aaf6ab56";

  it("binds opening event and cancellation to the exact document and attempt before consent", async () => {
    const f=fixture();
    const consent=deferred<boolean>();
    f.confirmUser.mockImplementationOnce(()=>consent.promise);
    const opening=f.owner.open(f.requester,{...openArgs,openRequestToken:attempt});
    expect(f.emitChanged.mock.calls[0][1]).toMatchObject({phase:"starting",openRequestToken:attempt});
    expect(f.owner.close(f.stranger,{openRequestToken:attempt})).toMatchObject({ok:false});
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.owner.close(f.requester,{openRequestToken:attempt})).toMatchObject({ok:true,value:{state:{phase:"closing",openRequestToken:attempt}}});
    consent.resolve(true);
    expect(await opening).toMatchObject({ok:false});
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.released).toHaveBeenCalledTimes(1);
  });

  it("records a preordered cancel, never allows its attempt to start, and isolates documents", async () => {
    const f=fixture();
    expect(f.owner.close(f.requester,{openRequestToken:attempt})).toMatchObject({ok:false});
    expect(await f.owner.open(f.requester,{...openArgs,openRequestToken:attempt})).toMatchObject({ok:false});
    expect(f.confirmUser).not.toHaveBeenCalled();
    f.owner.close(f.stranger,{openRequestToken:another});
    const active=valueOf(await f.owner.open(f.requester,{...openArgs,openRequestToken:another}));
    expect(active).toMatchObject({phase:"running",openRequestToken:another});
    f.owner.close(f.requester,{openRequestToken:attempt});
    expect(f.owner.read(f.requester,{terminalId:active.terminalId,afterSeq:0})).toMatchObject({ok:true});
    f.owner.close(f.requester,{terminalId:active.terminalId});
    await microtasks();
    expect(await f.owner.open(f.requester,{...openArgs,openRequestToken:another})).toMatchObject({ok:false});
    expect(f.confirmUser).toHaveBeenCalledTimes(1);
  });

  it("rechecks a reentrant cancellation even during access capture/exclusive reservation", async () => {
    for(const boundary of ["access","lease"] as const) {
      const f=fixture();
      if(boundary==="access")
        f.deps.captureAccess=vi.fn((who,wanted)=>{
          f.owner.close(who,{openRequestToken:attempt});
          return wanted===sessionId?f.access:null;
        });
      else
        f.deps.tryAcquireExclusive=vi.fn(()=>{
          f.owner.close(f.requester,{openRequestToken:attempt});
          return {release:f.released};
        });
      expect(await f.owner.open(f.requester,{...openArgs,openRequestToken:attempt})).toMatchObject({ok:false});
      expect(f.confirmUser).not.toHaveBeenCalled();
      expect(f.createTransport).not.toHaveBeenCalled();
      if(boundary==="lease") expect(f.released).toHaveBeenCalledTimes(1);
    }
  });

  it("fails closed at the document attempt ledger cap rather than evicting a cancellation", async () => {
    const f=fixture();
    for(let i=0;i<256;i++) {
      const token="d3d9a773-0705-475a-92ab-"+i.toString(16).padStart(12,"0");
      f.owner.close(f.requester,{openRequestToken:token});
    }
    expect(await f.owner.open(f.requester,{...openArgs,openRequestToken:another})).toMatchObject({ok:false});
    expect(await f.owner.open(f.requester,{...openArgs,openRequestToken:"d3d9a773-0705-475a-92ab-000000000000"})).toMatchObject({ok:false});
    expect(f.confirmUser).not.toHaveBeenCalled();
  });
});

describe("manual terminal startup-only original directory proof with real confirmation port preserved",()=>{
  it("rejects an invalid initial directory before native consent or helper creation",async()=>{
    const f=fixture();f.setDirectoryCurrent(false);
    expect(await f.owner.open(f.requester,openArgs)).toEqual({ok:false,code:"unauthorized"});
    expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(1);
    expect(f.confirmUser).not.toHaveBeenCalled();
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.released).toHaveBeenCalledTimes(1);
  });
  it("rechecks the directory after actual confirmation and before any helper prepare",async()=>{
    const f=fixture(),consent=deferred<boolean>();
    f.confirmUser.mockImplementationOnce(()=>consent.promise);
    const opening=f.owner.open(f.requester,openArgs);await microtasks();
    expect(f.confirmUser).toHaveBeenCalledTimes(1);
    expect(f.createTransport).not.toHaveBeenCalled();
    f.setDirectoryCurrent(false);
    consent.resolve(true);
    expect(await opening).toEqual({ok:false,code:"unauthorized"});
    expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(2);
    expect(f.createTransport).not.toHaveBeenCalled();
    expect(f.released).toHaveBeenCalledTimes(1);
  });
  it("rejects replaced original directory after prepare and before the sole shell commit, waits for independent reap",async()=>{
    const f=fixture(),prepared=deferred<boolean>(),reaped=deferred<{settled:boolean;exitCode:number|null}>();
    f.transport.prepare.mockImplementationOnce(()=>prepared.promise);
    f.transport.stop.mockImplementationOnce(()=>reaped.promise);
    const opening=f.owner.open(f.requester,openArgs);await microtasks();
    expect(f.transport.prepare).toHaveBeenCalledTimes(1);
    f.setDirectoryCurrent(false);prepared.resolve(true);
    expect(await opening).toEqual({ok:false,code:"unauthorized"});
    expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(3);
    expect(f.transport.start).not.toHaveBeenCalled();
    expect(f.transport.stop).toHaveBeenCalledTimes(1);
    expect(f.released).not.toHaveBeenCalled();
    reaped.resolve({settled:true,exitCode:null});await microtasks();
    expect(f.released).toHaveBeenCalledTimes(1);
  });
  it("after native start, a replaced directory prevents running publication or any buffered output delivery",async()=>{
    const f=fixture(),started=deferred<boolean>(),reaped=deferred<{settled:boolean;exitCode:number|null}>();
    f.transport.start.mockImplementationOnce(()=>started.promise);
    f.transport.stop.mockImplementationOnce(()=>reaped.promise);
    const opening=f.owner.open(f.requester,openArgs);await microtasks();
    expect(f.transport.start).toHaveBeenCalledTimes(1);
    const terminalId=f.emitChanged.mock.calls.find(([,event])=>event.phase==="starting")![1].terminalId;
    f.output(Buffer.from("buffered-before-publication"));
    f.setDirectoryCurrent(false);started.resolve(true);
    expect(await opening).toEqual({ok:false,code:"unauthorized"});
    expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(4);
    expect(f.emitChanged.mock.calls.some(([,event])=>event.phase==="running")).toBe(false);
    expect(f.owner.read(f.requester,{terminalId,afterSeq:0})).toEqual({ok:false,code:"closed"});
    expect(f.transport.stop).toHaveBeenCalledTimes(1);expect(f.released).not.toHaveBeenCalled();
    reaped.resolve({settled:true,exitCode:null});await microtasks();
    expect(f.released).toHaveBeenCalledTimes(1);
  });
  it("four startup proofs, no directory probes on running read/write/resize/data, and observed logical revoke immediately stops",async()=>{
    const f=fixture(),state=await f.open();
    expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(4);
    expect(f.confirmUser).toHaveBeenCalledTimes(1);
    f.setDirectoryCurrent(false); // Simulate an unobserved outside directory replacement.
    for(let i=0;i<8;i++) {
      f.output(Buffer.from("valid"));
      expect(valueOf(f.owner.read(f.requester,{terminalId:state.terminalId,afterSeq:i})).chunks).toHaveLength(1);
      expect(f.owner.write(f.requester,{terminalId:state.terminalId,dataBase64:"YQ=="}).ok).toBe(true);
      expect(f.owner.resize(f.requester,{terminalId:state.terminalId,cols:90,rows:25}).ok).toBe(true);
    }
    expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(4);
    expect(f.transport.stop).not.toHaveBeenCalled();
    f.setCurrent(false);
    f.output(Buffer.from("must-not-be-observed"));
    expect(f.transport.stop).toHaveBeenCalledTimes(1); // No next read needed to observe logical loss.
    f.setCurrent(true);
    expect(f.owner.read(f.requester,{terminalId:state.terminalId,afterSeq:0})).toEqual({ok:false,code:"closed"});
    expect(f.owner.write(f.requester,{terminalId:state.terminalId,dataBase64:"YQ=="})).toEqual({ok:false,code:"closed"});
    expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(4);
    await microtasks();expect(f.released).not.toHaveBeenCalled(); // Old screen still visible.
    f.documentGone();await microtasks();expect(f.released).toHaveBeenCalledTimes(1);
  });
  it("confirmation rejection or error never prepares a helper or consumes further directory checks",async()=>{
    for(const deny of [true,false]) {
      const f=fixture();
      if(deny)f.confirmUser.mockResolvedValueOnce(false);else f.confirmUser.mockRejectedValueOnce(Error("fixture confirmation failure"));
      expect((await f.owner.open(f.requester,openArgs)).ok).toBe(false);
      expect(f.startupDirectoryCurrent).toHaveBeenCalledTimes(1);
      expect(f.confirmUser).toHaveBeenCalledTimes(1);
      expect(f.createTransport).not.toHaveBeenCalled();
      expect(f.released).toHaveBeenCalledTimes(1);
    }
  });
});
