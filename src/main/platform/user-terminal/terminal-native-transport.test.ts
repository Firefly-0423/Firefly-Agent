import { describe, expect, it, vi } from "vitest";
import { TERMINAL_LIMITS } from "../../../shared/user-terminal-types";
import { NativeTerminalFrame, NativeTerminalDecoder, encodeNativeTerminalFrame, parseNativeTerminalReaped } from "./terminal-native-protocol";
import { createNativeTerminalTransport, type NativeTerminalConnection, type NativeTerminalCallbacks } from "./terminal-native-transport";

const ROOT = "D:\\authorized-project";
function proof(rootCreated: boolean, exitCode: number | null, flags = rootCreated ? 0xff : 0xf3, version = 1) {
  const bytes = Buffer.alloc(8);
  bytes[0] = version; bytes[1] = flags; bytes[2] = exitCode !== null ? 1 : 0;
  bytes.writeUInt32LE(exitCode ?? 0, 4);
  return bytes;
}
const complete = proof(true, 7);
const noRoot = proof(false, null);
const code = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const ack = (seq: number, bytes: number) => { const b = Buffer.alloc(8); b.writeUInt32LE(seq); b.writeUInt32LE(bytes, 4); return b; };
const viewport = (cols: number, rows: number) => { const b = Buffer.alloc(4); b.writeUInt16LE(cols); b.writeUInt16LE(rows, 2); return b; };
const frame = (tag: NativeTerminalFrame, data: Uint8Array = Buffer.alloc(0)) => encodeNativeTerminalFrame(tag, data);
async function ticks() { for (let i = 0; i < 5; i++) await Promise.resolve(); }

function fixture() {
  const signal = new AbortController();
  const onData = vi.fn();
  const onExit = vi.fn();
  let hooks: NativeTerminalCallbacks | undefined;
  const control: Buffer[] = [];
  const input: Buffer[] = [];
  const connection: NativeTerminalConnection = {
    control: vi.fn((bytes: Buffer) => { control.push(Buffer.from(bytes)); return true; }),
    input: vi.fn((bytes: Buffer) => { input.push(Buffer.from(bytes)); return true; }),
    discardInput: vi.fn(),
    closeControl: vi.fn(),
    terminate: vi.fn(),
  };
  const launch = vi.fn((h: NativeTerminalCallbacks) => { hooks = h; return connection; });
  const transport = createNativeTerminalTransport(
    { root: ROOT, cols: 80, rows: 24, signal: signal.signal, onData, onExit },
    { launch, timeoutMs: 100 },
  );
  const incoming = (tag: NativeTerminalFrame, data?: Uint8Array) => hooks!.onBytes(frame(tag, data));
  const closed = (exit: number | null = 0, signal: string | null = null) => hooks!.onClosed(exit, signal);
  return {
    transport, launch, connection, signal, onData, onExit, control, input, incoming, closed,
    raw: (data: Buffer) => hooks!.onBytes(data),
    fault: () => hooks!.onFailure(),
    async run() {
      const p = transport.prepare();
      incoming(NativeTerminalFrame.Prepared);
      expect(await p).toBe(true);
      const s = transport.start();
      incoming(NativeTerminalFrame.Running);
      expect(await s).toBe(true);
    },
  };
}

describe("bounded private native terminal protocol", () => {
  it("decodes fragmented and concatenated binary frames without converting VT bytes to text", () => {
    const d = new NativeTerminalDecoder();
    const first = frame(NativeTerminalFrame.Output, Buffer.from([0, 0xff, 0x1b, 0xe4, 0xb8, 0xad]));
    const next = frame(NativeTerminalFrame.Prepared);
    expect(d.push(first.subarray(0, 2))).toEqual([]);
    expect(d.push(first.subarray(2, 7))).toEqual([]);
    expect(d.push(Buffer.concat([first.subarray(7), next]))).toEqual([
      { tag: NativeTerminalFrame.Output, data: Buffer.from([0, 0xff, 0x1b, 0xe4, 0xb8, 0xad]) },
      { tag: NativeTerminalFrame.Prepared, data: Buffer.alloc(0) },
    ]);
    expect(d.finish()).toBe(true);
  });

  it("rejects unknown tags, impossible lengths and a partial tail rather than allocating an attacker-sized frame", () => {
    const huge = Buffer.alloc(5); huge[0] = NativeTerminalFrame.Output; huge.writeUInt32LE(0xffffffff, 1);
    expect(() => new NativeTerminalDecoder().push(huge)).toThrow();
    const mysterious = Buffer.from([0xfe, 0, 0, 0, 0]);
    expect(() => new NativeTerminalDecoder().push(mysterious)).toThrow();
    const duplicate = frame(NativeTerminalFrame.Prepared);
    const d = new NativeTerminalDecoder();
    expect(d.push(duplicate.subarray(0, 4))).toEqual([]);
    expect(d.finish()).toBe(false);
    expect(() => encodeNativeTerminalFrame(NativeTerminalFrame.Output, Buffer.alloc(TERMINAL_LIMITS.chunkBytes + 1))).toThrow();
  });

  it("accepts only the exact independent native cleanup proof, not an exit message or a passed-text flag", () => {
    expect(parseNativeTerminalReaped(complete)).toEqual({ settled: true, exitCode: 7, rootCreated: true });
    expect(parseNativeTerminalReaped(noRoot)).toEqual({ settled: true, exitCode: null, rootCreated: false });
    const reserved = Buffer.from(complete); reserved[3] = 1;
    for (const invalid of [
      ...[1, 2, 4, 8, 16, 32, 64, 128].map(bit => proof(true, 7, 0xff ^ bit)),
      proof(true, null), proof(false, 0), proof(false, null, 0xf3, 2),
      complete.subarray(0, 7), Buffer.concat([complete, Buffer.from([0])]), reserved,
      Buffer.from('{"exitCode":0,"passed":true}'),
    ]) expect(parseNativeTerminalReaped(invalid)).toBeNull();
    expect(parseNativeTerminalReaped(Buffer.from("passed:true"))).toBeNull();
  });
});

describe("manual terminal native transport (no native process in these tests)", () => {
  it("opens a connection only on prepare, sends a host-owned cwd with no shell/env, then commits separately", async () => {
    const f = fixture();
    expect(f.launch).not.toHaveBeenCalled();
    const preparing = f.transport.prepare();
    expect(f.launch).toHaveBeenCalledTimes(1);
    const decoded = new NativeTerminalDecoder().push(f.control[0]);
    expect(decoded.map(x => x.tag)).toEqual([NativeTerminalFrame.Prepare]);
    expect(JSON.parse(decoded[0].data.toString())).toEqual({ root: ROOT, cols: 80, rows: 24 });
    expect(f.control).toHaveLength(1);
    expect(await f.transport.start()).toBe(false);
    f.incoming(NativeTerminalFrame.Prepared);
    expect(await preparing).toBe(true);
    const starting = f.transport.start();
    expect(new NativeTerminalDecoder().push(f.control[1])).toEqual([{ tag: NativeTerminalFrame.Commit, data: Buffer.alloc(0) }]);
    f.incoming(NativeTerminalFrame.Output, Buffer.from("actual startup bytes"));
    f.incoming(NativeTerminalFrame.Running);
    expect(await starting).toBe(true);
    expect(f.onData).toHaveBeenCalledTimes(1);
    expect(f.onData).toHaveBeenCalledWith(Buffer.from("actual startup bytes"));
    const stopped = f.transport.stop();
    f.incoming(NativeTerminalFrame.Reaped, complete); f.closed();
    expect(await stopped).toEqual({ settled: true, exitCode: 7 });
  });

  it("does not launch on an already aborted owner; only an untouched transport can settle without native evidence", async () => {
    const f = fixture();
    f.signal.abort();
    expect(await f.transport.prepare()).toBe(false);
    expect(await f.transport.start()).toBe(false);
    expect(await f.transport.stop()).toEqual({ settled: true, exitCode: null });
    expect(f.launch).not.toHaveBeenCalled();
  });

  it("rechecks a synchronous launcher cancellation before writing PREPARE to the returned connection", async () => {
    const f = fixture();
    let native!: NativeTerminalCallbacks;
    f.launch.mockImplementationOnce(callbacks => {
      native = callbacks;
      f.signal.abort();
      return f.connection;
    });
    expect(await f.transport.prepare()).toBe(false);
    expect(f.control.map(bytes => new NativeTerminalDecoder().push(bytes)[0].tag)).toEqual([NativeTerminalFrame.Stop]);
    expect(await f.transport.start()).toBe(false);
    const stopped = f.transport.stop();
    native.onBytes(frame(NativeTerminalFrame.Reaped, noRoot));
    native.onClosed(0, null);
    expect(await stopped).toEqual({ settled: true, exitCode: null });
  });
  it("on revoke closes the independent input pipe and signals cancellation without waiting for it; never commits after late prepared", async () => {
    const f = fixture();
    const preparing = f.transport.prepare();
    f.signal.abort();
    expect(await preparing).toBe(false);
    expect(f.connection.discardInput).toHaveBeenCalledTimes(1);
    expect(f.connection.closeControl).toHaveBeenCalledTimes(1);
    expect(new NativeTerminalDecoder().push(f.control.at(-1)!)[0].tag).toBe(NativeTerminalFrame.Stop);
    f.incoming(NativeTerminalFrame.Prepared);
    expect(await f.transport.start()).toBe(false);
    expect(f.transport.write(Buffer.from("stale"))).toBe(false);
    expect(f.input).toEqual([]);
    expect(f.control.some(b => new NativeTerminalDecoder().push(b).some(p => p.tag === NativeTerminalFrame.Commit))).toBe(false);
    const stopped = f.transport.stop();
    let done = false; void stopped.then(() => { done = true; });
    f.incoming(NativeTerminalFrame.Reaped, noRoot);
    await ticks();
    expect(done).toBe(false); // proof alone isn't the helper process exit + drained stream
    f.closed();
    expect(await stopped).toEqual({ settled: true, exitCode: null });
  });

  it("does not disclose any output or acknowledge any input after abort, even when a ready/output frame arrives late", async () => {
    const f = fixture();
    const p = f.transport.prepare(); f.incoming(NativeTerminalFrame.Prepared); await p;
    const s = f.transport.start();
    f.signal.abort();
    expect(await s).toBe(false);
    f.incoming(NativeTerminalFrame.Running);
    f.incoming(NativeTerminalFrame.Output, Buffer.from("late"));
    expect(f.onData).not.toHaveBeenCalled();
    expect(f.transport.write(Buffer.from("late"))).toBe(false);
    const stopped = f.transport.stop();
    f.incoming(NativeTerminalFrame.Reaped, complete); f.closed();
    expect(await stopped).toEqual({ settled: true, exitCode: 7 });
  });

  it("places only bounded buffered bytes on the independent input channel and validates every acknowledgement", async () => {
    const f = fixture(); await f.run();
    const bytes = Buffer.alloc(TERMINAL_LIMITS.writeBytes, 0x61);
    for (let i = 0; i < 4; i++) expect(f.transport.write(bytes)).toBe(true);
    expect(f.transport.write(Buffer.from("x"))).toBe(false);
    expect(f.control).toHaveLength(2); // prepare + commit; input never blocks control
    const data = new NativeTerminalDecoder().push(f.input[0])[0];
    expect(data.tag).toBe(NativeTerminalFrame.Input);
    expect(data.data.readUInt32LE(0)).toBe(1);
    expect(data.data.subarray(4)).toEqual(bytes);
    bytes.fill(0);
    expect(f.input[0].includes(0x61)).toBe(true); // caller can wipe its own buffer
    f.incoming(NativeTerminalFrame.InputAck, ack(1, TERMINAL_LIMITS.writeBytes));
    expect(f.transport.write(Buffer.from("x"))).toBe(true);
    f.incoming(NativeTerminalFrame.InputAck, ack(99, 1)); // wrong sequence must fail closed
    expect(f.transport.write(Buffer.from("y"))).toBe(false);
    expect(f.connection.discardInput).toHaveBeenCalled();
    const stopped = f.transport.stop();
    f.closed(1);
    expect(await stopped).toEqual({ settled: false, exitCode: null });
  });

  it("does not accept a resize until the previous actual resize acknowledgement", async () => {
    const f = fixture(); await f.run();
    expect(f.transport.resize(90, 30)).toBe(true);
    expect(new NativeTerminalDecoder().push(f.control.at(-1)!)).toEqual([{ tag: NativeTerminalFrame.Resize, data: viewport(90, 30) }]);
    expect(f.transport.resize(100, 40)).toBe(false);
    f.incoming(NativeTerminalFrame.Resized, viewport(90, 30));
    expect(f.transport.resize(100, 40)).toBe(true);
    expect(f.transport.resize(100, 1000)).toBe(false);
    const stopped = f.transport.stop(); f.incoming(NativeTerminalFrame.Reaped, complete); f.closed();
    expect(await stopped).toEqual({ settled: true, exitCode: 7 });
  });

  it("rejects output before a committed shell and keeps unknown cleanup locked even if a later proof appears", async () => {
    const f = fixture();
    const p = f.transport.prepare();
    f.incoming(NativeTerminalFrame.Output, Buffer.from("unexpected"));
    expect(await p).toBe(false);
    expect(f.onData).not.toHaveBeenCalled();
    expect(f.connection.discardInput).toHaveBeenCalled();
    const stopped = f.transport.stop();
    f.incoming(NativeTerminalFrame.Reaped, noRoot); f.closed();
    expect(await stopped).toEqual({ settled: false, exitCode: null });
  });

  it("an exited root notification is not sufficient to claim process-tree cleanup", async () => {
    const f = fixture(); await f.run();
    f.incoming(NativeTerminalFrame.RootExited, code(7));
    expect(f.onExit).toHaveBeenCalledWith(7);
    const stopped = f.transport.stop();
    f.closed();
    expect(await stopped).toEqual({ settled: false, exitCode: null });
  });

  it("rejects a real proof if helper exits abnormally or the stream has an incomplete tail", async () => {
    for (const abnormal of [true, false]) {
      const f = fixture(); await f.run();
      const stopped = f.transport.stop();
      f.incoming(NativeTerminalFrame.Reaped, complete);
      if (!abnormal) f.raw(Buffer.from([NativeTerminalFrame.Output, 1]));
      f.closed(abnormal ? 1 : 0);
      expect(await stopped).toEqual({ settled: false, exitCode: null });
    }
  });

  it("terminates a nonresponsive helper after the bounded cleanup window without claiming job reaped", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(); await f.run();
      const stopped = f.transport.stop();
      await vi.advanceTimersByTimeAsync(101);
      expect(f.connection.terminate).toHaveBeenCalledTimes(1);
      expect(await stopped).toEqual({ settled: false, exitCode: null });
      f.incoming(NativeTerminalFrame.Reaped, complete); f.closed();
      expect(await f.transport.stop()).toEqual({ settled: false, exitCode: null });
    } finally { vi.useRealTimers(); }
  });
});
