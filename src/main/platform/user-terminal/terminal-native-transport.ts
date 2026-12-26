import { TERMINAL_LIMITS } from "../../../shared/user-terminal-types";
import type { TerminalReap, TerminalTransport, TerminalTransportOptions } from "./terminal-owner";
import {
  NativeTerminalDecoder, NativeTerminalFrame, NATIVE_TERMINAL_LIMITS, encodeNativeTerminalFrame,
  parseNativeTerminalReaped, type NativeTerminalPacket, type NativeTerminalReaped,
} from "./terminal-native-protocol";

/** A connection owns only the trusted helper and its private streams. */
export interface NativeTerminalConnection {
  /** True means queued/accepted by the bounded stream, not necessarily already delivered. */
  control(frame: Buffer): boolean;
  input(frame: Buffer): boolean;
  /** Discard unsent data and close the dedicated input stream. */
  discardInput(): void;
  /** Close control after STOP; EOF is also a cancellation request. */
  closeControl(): void;
  /** Last-resort helper termination; without a clean native receipt it cannot settle the job. */
  terminate(): void;
}
export interface NativeTerminalCallbacks {
  onBytes(data: Uint8Array): void;
  /** The actual helper close event, after stdout is drained. */
  onClosed(exitCode: number | null, signal: string | null): void;
  onFailure(): void;
}
export interface NativeTerminalDependencies {
  /** Null means unavailable BEFORE any process creation attempt. */
  launch(callbacks: NativeTerminalCallbacks): NativeTerminalConnection | null;
  timeoutMs?: number;
}
type Phase = "idle" | "preparing" | "prepared" | "starting" | "running" | "stopping" | "closed";
type Waiting = { promise: Promise<boolean>; resolve: (value: boolean) => void };
function waiting(): Waiting {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>(r => { resolve = r; });
  return { promise, resolve };
}
const unknownReap: TerminalReap = Object.freeze({ settled: false, exitCode: null });

function dimensions(cols: number, rows: number): Buffer | null {
  if (!Number.isInteger(cols) || cols < TERMINAL_LIMITS.minCols || cols > TERMINAL_LIMITS.maxCols
    || !Number.isInteger(rows) || rows < TERMINAL_LIMITS.minRows || rows > TERMINAL_LIMITS.maxRows) return null;
  const data = Buffer.alloc(4);
  data.writeUInt16LE(cols, 0);
  data.writeUInt16LE(rows, 2);
  return data;
}

/**
 * Pure transport lifecycle over an injected verified helper launcher. Creating
 * this object starts NO processes. Only prepare() may launch a helper; the
 * separate start() sends the sole shell commit after the owner revalidates.
 */
export function createNativeTerminalTransport(options: TerminalTransportOptions, deps: NativeTerminalDependencies): TerminalTransport {
  const decoder = new NativeTerminalDecoder();
  let phase: Phase = "idle";
  let connection: NativeTerminalConnection | null = null;
  let launchAttempted = false;
  let launchPending = false;
  let commitSent = false;
  let runningSeen = false;
  let cleanupRequested = false;
  let faulted = false;
  let exitNotified = false;
  let rootExitCode: number | undefined;
  let proof: NativeTerminalReaped | null = null;
  let phaseWait: Waiting | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reapResult: TerminalReap | undefined;
  let resolveReap!: (value: TerminalReap) => void;
  const reap = new Promise<TerminalReap>(resolve => { resolveReap = resolve; });
  const timeoutMs = typeof deps.timeoutMs === "number" && Number.isSafeInteger(deps.timeoutMs) && deps.timeoutMs > 0
    ? Math.min(deps.timeoutMs, NATIVE_TERMINAL_LIMITS.timeoutMs) : NATIVE_TERMINAL_LIMITS.timeoutMs;
  const outstanding: { seq: number; bytes: number }[] = [];
  let outstandingBytes = 0;
  let nextInput = 1;
  let pendingResize: Buffer | undefined;

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
  }
  function arm(action: () => void): void {
    clearTimer();
    timer = setTimeout(action, timeoutMs);
    timer.unref?.();
  }
  function finishPhase(value: boolean): void {
    const waiter = phaseWait;
    phaseWait = undefined;
    clearTimer();
    waiter?.resolve(value);
  }
  function notifyExit(exitCode: number | null): void {
    if (exitNotified) return;
    exitNotified = true;
    try { options.onExit(exitCode); }
    catch { /* A consumer is not the authority for native cleanup. */ }
  }
  function clearOutstanding(): void {
    outstanding.length = 0;
    outstandingBytes = 0;
    pendingResize = undefined;
  }
  function finalize(result: TerminalReap): void {
    if (reapResult) return;
    // No late proof upgrades an uncertain cleanup result.
    phase = "closed";
    reapResult = result;
    finishPhase(false);
    clearOutstanding();
    options.signal.removeEventListener("abort", abort);
    resolveReap(result);
    notifyExit(rootExitCode ?? null);
  }
  function cancelNative(): void {
    if (!connection || cleanupRequested || reapResult) return;
    cleanupRequested = true;
    try { connection.discardInput(); }
    catch { faulted = true; }
    try {
      // This stream never accepts input payloads.
      if (!connection.control(encodeNativeTerminalFrame(NativeTerminalFrame.Stop))) faulted = true;
    } catch { faulted = true; }
    try { connection.closeControl(); }
    catch { faulted = true; }
    if (!reapResult) {
      arm(() => {
        faulted = true;
        // No callback fired during forced termination can manufacture a proof.
        finalize(unknownReap);
        try { connection?.terminate(); }
        catch { /* The failed state remains permanently unsettled. */ }
      });
    }
  }
  function beginStop(): void {
    if (reapResult) return;
    if (phase !== "stopping") {
      phase = "stopping";
      finishPhase(false);
      clearOutstanding();
    }
    if (!launchAttempted) {
      finalize({ settled: true, exitCode: null });
      return;
    }
    if (connection) cancelNative();
    else if (!launchPending) finalize(unknownReap);
  }
  function fail(): void {
    faulted = true;
    beginStop();
    notifyExit(rootExitCode ?? null);
  }
  function abort(): void { beginStop(); }
  // launch() may synchronously report failure or observe cancellation.
  const isStopping = (): boolean => phase === "stopping";

  function receive(packet: NativeTerminalPacket): void {
    if (reapResult) return;
    if (proof) { fail(); return; } // Reaped must be the final native packet.
    const { tag, data } = packet;

    // Revocation wins over all delayed acknowledgements and presentation data.
    if (options.signal.aborted && phase !== "stopping") beginStop();
    if (phase === "stopping") {
      if (tag === NativeTerminalFrame.Reaped) {
        const received = parseNativeTerminalReaped(data);
        if (!received || (received.rootCreated && !commitSent)
          || (runningSeen && !received.rootCreated)
          || (rootExitCode !== undefined && received.exitCode !== rootExitCode)) {
          fail();
          return;
        }
        proof = received;
      } else if (tag === NativeTerminalFrame.Running) {
        if (!commitSent || runningSeen) fail();
        else runningSeen = true;
      } else if (tag === NativeTerminalFrame.RootExited) {
        if (!commitSent || rootExitCode !== undefined) { fail(); return; }
        rootExitCode = data.readUInt32LE(0);
        notifyExit(rootExitCode);
      } else if (tag !== NativeTerminalFrame.Prepared && tag !== NativeTerminalFrame.Output
        && tag !== NativeTerminalFrame.InputAck && tag !== NativeTerminalFrame.Resized
        && tag !== NativeTerminalFrame.Failed) fail();
      return;
    }

    switch (tag) {
      case NativeTerminalFrame.Prepared:
        if (phase !== "preparing") { fail(); return; }
        phase = "prepared";
        finishPhase(true);
        return;
      case NativeTerminalFrame.Running:
        if (phase !== "starting" || !commitSent || runningSeen) { fail(); return; }
        phase = "running";
        runningSeen = true;
        finishPhase(true);
        return;
      case NativeTerminalFrame.Output:
        if (!commitSent || (phase !== "starting" && phase !== "running")) { fail(); return; }
        options.onData(data);
        return;
      case NativeTerminalFrame.InputAck: {
        const first = outstanding[0];
        if (phase !== "running" || !first || data.readUInt32LE(0) !== first.seq || data.readUInt32LE(4) !== first.bytes) {
          fail(); return;
        }
        outstanding.shift();
        outstandingBytes -= first.bytes;
        return;
      }
      case NativeTerminalFrame.Resized:
        if (phase !== "running" || !pendingResize?.equals(data)) { fail(); return; }
        pendingResize = undefined;
        return;
      case NativeTerminalFrame.RootExited:
        if (!commitSent || rootExitCode !== undefined || (phase !== "starting" && phase !== "running")) { fail(); return; }
        rootExitCode = data.readUInt32LE(0);
        beginStop();
        notifyExit(rootExitCode);
        return;
      case NativeTerminalFrame.Failed:
        beginStop();
        notifyExit(rootExitCode ?? null);
        return;
      default:
        fail();
    }
  }

  const callbacks: NativeTerminalCallbacks = {
    onBytes(bytes) {
      if (reapResult) return;
      try {
        for (const packet of decoder.push(bytes)) receive(packet);
      } catch { fail(); }
    },
    onClosed(code, signal) {
      if (reapResult) return;
      // The helper has actually exited and its stdout was drained. Neither this
      // event nor a native receipt alone can authorize a settled job.
      const verified = !faulted && decoder.finish() && code === 0 && signal === null && proof !== null;
      finalize(verified ? { settled: true, exitCode: proof!.exitCode } : unknownReap);
    },
    onFailure: fail,
  };

  async function prepare(): Promise<boolean> {
    if (phase !== "idle" || options.signal.aborted) return false;
    if (!dimensions(options.cols, options.rows)) return false;
    let request: Buffer;
    try {
      request = encodeNativeTerminalFrame(NativeTerminalFrame.Prepare, Buffer.from(JSON.stringify({
        root: options.root, cols: options.cols, rows: options.rows,
      })));
    } catch { return false; }

    phase = "preparing";
    const pending = waiting();
    phaseWait = pending;
    launchAttempted = true;
    launchPending = true;
    try { connection = deps.launch(callbacks); }
    catch { faulted = true; }
    finally { launchPending = false; }

    if (!connection) {
      // A null return certifies that no process creation was attempted; a throw
      // is intentionally distinguished because the helper state is unknown.
      finalize(faulted ? unknownReap : { settled: true, exitCode: null });
      return pending.promise;
    }
    if (reapResult) {
      // A synchronous launcher callback failed before the handle was returned.
      // Do not leave a possibly-created helper with open control pipes.
      try { connection.discardInput(); connection.closeControl(); connection.terminate(); }
      catch { /* Existing uncertain state is permanent. */ }
      return pending.promise;
    }
    if (options.signal.aborted || isStopping()) {
      beginStop();
      return pending.promise;
    }
    arm(() => { beginStop(); notifyExit(null); });
    try { if (!connection.control(request)) fail(); }
    catch { fail(); }
    return pending.promise;
  }

  async function start(): Promise<boolean> {
    if (phase !== "prepared" || !connection || options.signal.aborted) return false;
    phase = "starting";
    const pending = waiting();
    phaseWait = pending;
    commitSent = true;
    arm(() => { beginStop(); notifyExit(null); });
    try { if (!connection.control(encodeNativeTerminalFrame(NativeTerminalFrame.Commit))) fail(); }
    catch { fail(); }
    return pending.promise;
  }

  function write(bytes: Uint8Array): boolean {
    if (phase !== "running" || options.signal.aborted || !connection
      || bytes.byteLength === 0 || bytes.byteLength > TERMINAL_LIMITS.writeBytes
      || outstandingBytes + bytes.byteLength > TERMINAL_LIMITS.queuedInputBytes
      || outstanding.length >= NATIVE_TERMINAL_LIMITS.inputFrames || nextInput > 0xffffffff) return false;
    const payload = Buffer.alloc(4 + bytes.byteLength);
    const seq = nextInput++;
    payload.writeUInt32LE(seq, 0);
    payload.set(bytes, 4);
    const record = { seq, bytes: bytes.byteLength };
    outstanding.push(record);
    outstandingBytes += record.bytes;
    try {
      // Ownership of this copied frame transfers to the connection, never to
      // the owner caller's mutable/zeroed input buffer.
      if (!connection.input(encodeNativeTerminalFrame(NativeTerminalFrame.Input, payload))) {
        fail();
        return false;
      }
      return phase === "running" && !options.signal.aborted;
    } catch { fail(); return false; }
    finally { payload.fill(0); }
  }

  function resize(cols: number, rows: number): boolean {
    if (phase !== "running" || options.signal.aborted || !connection || pendingResize) return false;
    const data = dimensions(cols, rows);
    if (!data) return false;
    pendingResize = data;
    try {
      if (!connection.control(encodeNativeTerminalFrame(NativeTerminalFrame.Resize, data))) {
        fail();
        return false;
      }
      return phase === "running" && !options.signal.aborted;
    } catch { fail(); return false; }
  }

  function stop(): Promise<TerminalReap> { beginStop(); return reap; }
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
  return { prepare, start, write, resize, stop };
}
