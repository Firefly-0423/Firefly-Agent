import { TERMINAL_LIMITS } from "../../../shared/user-terminal-types";

/**
 * Private Main <-> trusted native helper wire, not an IPC or model tool.
 * Header: tag:u8, length:u32 LE. Each stream is independently framed; terminal
 * bytes are never decoded as control messages. The input stream is separate
 * from the cancellation/control stream so output pressure cannot queue a stop
 * behind accepted keystrokes.
 */
export enum NativeTerminalFrame {
  Prepare = 0x01,
  Commit = 0x02,
  Resize = 0x03,
  Stop = 0x04,
  Input = 0x05,
  Prepared = 0x81,
  Running = 0x82,
  Output = 0x83,
  InputAck = 0x84,
  RootExited = 0x85,
  Reaped = 0x86,
  Failed = 0x87,
  Resized = 0x88,
}
export const NATIVE_TERMINAL_LIMITS = Object.freeze({
  ...TERMINAL_LIMITS,
  prepareBytes: 8192,
  inputFrames: 128,
  maxPushBytes: 256 * 1024,
  maxPushFrames: 2048,
  timeoutMs: 10_000,
});
export interface NativeTerminalPacket { tag: NativeTerminalFrame; data: Buffer }

function allowedLength(tag: number, length: number): boolean {
  switch (tag) {
    case NativeTerminalFrame.Prepare: return length > 0 && length <= NATIVE_TERMINAL_LIMITS.prepareBytes;
    case NativeTerminalFrame.Commit:
    case NativeTerminalFrame.Stop:
    case NativeTerminalFrame.Prepared:
    case NativeTerminalFrame.Running:
    case NativeTerminalFrame.Failed: return length === 0;
    case NativeTerminalFrame.Resize:
    case NativeTerminalFrame.Resized:
    case NativeTerminalFrame.RootExited: return length === 4;
    case NativeTerminalFrame.Input: return length > 4 && length <= 4 + TERMINAL_LIMITS.writeBytes;
    case NativeTerminalFrame.Output: return length > 0 && length <= TERMINAL_LIMITS.chunkBytes;
    case NativeTerminalFrame.InputAck:
    case NativeTerminalFrame.Reaped: return length === 8;
    default: return false;
  }
}

export function encodeNativeTerminalFrame(tag: NativeTerminalFrame, data: Uint8Array = new Uint8Array()): Buffer {
  if (!allowedLength(tag, data.byteLength)) throw new Error("Invalid native terminal frame");
  const packet = Buffer.alloc(5 + data.byteLength);
  packet[0] = tag;
  packet.writeUInt32LE(data.byteLength, 1);
  packet.set(data, 5);
  return packet;
}

/** State contains at most one bounded frame; reject before allocating its payload. */
export class NativeTerminalDecoder {
  private header = Buffer.alloc(5);
  private headerUsed = 0;
  private payload: Buffer | undefined;
  private payloadUsed = 0;
  private tag: NativeTerminalFrame | undefined;
  private broken = false;

  private fail(): never {
    this.broken = true;
    this.header.fill(0);
    this.payload?.fill(0);
    this.payload = undefined;
    throw new Error("Invalid native terminal frame");
  }

  push(input: Uint8Array): NativeTerminalPacket[] {
    if (this.broken || input.byteLength > NATIVE_TERMINAL_LIMITS.maxPushBytes) this.fail();
    const frames: NativeTerminalPacket[] = [];
    let offset = 0;
    function take(target: Buffer, used: number): number {
      const size = Math.min(target.length - used, input.byteLength - offset);
      target.set(input.subarray(offset, offset + size), used);
      offset += size;
      return used + size;
    }
    while (offset < input.byteLength) {
      if (!this.payload) {
        this.headerUsed = take(this.header, this.headerUsed);
        if (this.headerUsed !== this.header.length) break;
        const tag = this.header[0];
        const length = this.header.readUInt32LE(1);
        if (!allowedLength(tag, length)) this.fail();
        this.tag = tag as NativeTerminalFrame;
        this.payload = Buffer.alloc(length);
        this.payloadUsed = 0;
      }
      this.payloadUsed = take(this.payload, this.payloadUsed);
      if (this.payloadUsed !== this.payload.length) break;
      if (frames.length >= NATIVE_TERMINAL_LIMITS.maxPushFrames) this.fail();
      frames.push({ tag: this.tag!, data: this.payload });
      this.headerUsed = 0;
      this.payload = undefined;
      this.payloadUsed = 0;
      this.tag = undefined;
    }
    return frames;
  }

  finish(): boolean { return !this.broken && this.headerUsed === 0 && this.payload === undefined; }
}

export interface NativeTerminalReaped {
  settled: true;
  exitCode: number | null;
  rootCreated: boolean;
}
/**
 * Fixed eight-byte proof, never terminal text:
 * [version=1, proof flags, exitCode-present, reserved=0, exitCode:u32 LE].
 * Bits: outer membership verified, inner job empty, root created, root handle
 * signalled, retained member handles signalled, ConPTY closed, input closed,
 * output worker drained. All applicable bits are mandatory. A root that was
 * never created has exactly 0xf3; a created root must have exactly 0xff.
 */
export function parseNativeTerminalReaped(data: Uint8Array): NativeTerminalReaped | null {
  if (data.byteLength !== 8 || data[0] !== 1 || data[3] !== 0) return null;
  const exitCode = Buffer.from(data.buffer, data.byteOffset, data.byteLength).readUInt32LE(4);
  if (data[1] === 0xff && data[2] === 1) return { settled: true, exitCode, rootCreated: true };
  if (data[1] === 0xf3 && data[2] === 0 && exitCode === 0) return { settled: true, exitCode: null, rootCreated: false };
  return null;
}
