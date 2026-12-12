import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { DriverReason, DriverResult } from "./driver";

type HelperPhase = "starting" | "ready" | "invoked" | "terminal";

const receiptLimit = 256;
const requestLimit = 32 * 1024;
const defaultDeadlineMs = 2500;
const exitDeadlineMs = 1000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function receiptState(line: Buffer): string | null {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).length !== 1 || !Object.hasOwn(value, "state")) return null;
    const state = (value as { state: unknown }).state;
    return typeof state === "string" ? state : null;
  } catch {
    return null;
  }
}

export interface PreparedControlProcess {
  invoke(): Promise<DriverResult<void>>;
  close(): Promise<void>;
}

/** Internal helper protocol. Production callers must provide an owned Windows Job-supervised child. */
export async function prepareDirectControlProcess(
  child: ChildProcessWithoutNullStreams,
  payload: Readonly<Record<string, unknown>>,
  options: { signal?: AbortSignal; deadlineMs?: number } = {},
): Promise<PreparedControlProcess | null> {
  const { signal } = options;
  const ready = deferred<PreparedControlProcess | null>();
  const result = deferred<DriverResult<void>>();
  const exited = deferred<void>();
  let phase: HelperPhase = "starting";
  let buffered: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let childClosed = false;
  let didSendInvoke = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  function finish(reason: DriverReason, state?: "delivered" | "unknown" | "rejected-not-delivered") {
    if (phase === "terminal") return;
    phase = "terminal";
    clearTimeout(deadline);
    signal?.removeEventListener("abort", abort);
    ready.resolve(null);
    if (didSendInvoke) {
      result.resolve(state === "delivered" ? { state }
        : { state: state ?? "unknown", reason });
    }
    if (!child.stdin.destroyed) child.stdin.end();
    if (!state && !childClosed) child.kill();
  }
  function abort() { finish("cancelled"); }
  async function close() {
    if (phase !== "terminal") abort();
    if (childClosed) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([exited.promise, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          child.kill();
          reject(new Error("Direct-control helper exit not yet confirmed"));
        }, exitDeadlineMs);
      })]);
    } finally {
      clearTimeout(timeout);
    }
  }

  const prepared: PreparedControlProcess = {
    async invoke() {
      if (phase !== "ready" || signal?.aborted) return { state: "rejected-not-delivered", reason: "cancelled" };
      phase = "invoked";
      didSendInvoke = true;
      child.stdin.write("invoke\n", error => { if (error) finish("disconnected"); });
      return await result.promise;
    },
    close,
  };

  function handleReceipt(line: Buffer) {
    const state = receiptState(line);
    if (phase === "starting" && state === "ready") {
      phase = "ready";
      ready.resolve(prepared);
    } else if (phase === "invoked" && state === "delivered") {
      finish("unsupported", "delivered");
    } else if (phase === "invoked" && state === "unknown") {
      finish("protocol-error", "unknown");
    } else if ((phase === "starting" || phase === "invoked") && state === "rejected-not-delivered") {
      finish("safety-not-validated", "rejected-not-delivered");
    } else {
      finish("protocol-error");
    }
  }
  child.stdout.on("data", (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length && phase !== "terminal") {
      const nl = chunk.indexOf(10, offset);
      const end = nl === -1 ? chunk.length : nl;
      if (buffered.length + end - offset > receiptLimit) {
        finish("protocol-error");
        return;
      }
      buffered = Buffer.concat([buffered, chunk.subarray(offset, end)]);
      if (nl === -1) return;
      const line = buffered;
      buffered = Buffer.alloc(0);
      handleReceipt(line);
      offset = nl + 1;
    }
  });
  child.stderr.resume(); // Drain privately; native diagnostics never flow to tools, logs, or the model.
  child.stdin.on("error", () => finish("disconnected"));
  child.stdout.on("error", () => finish("disconnected"));
  child.stderr.on("error", () => finish("disconnected"));
  child.on("error", () => finish("disconnected"));
  child.on("close", () => {
    childClosed = true;
    exited.resolve();
    finish("disconnected");
  });
  signal?.addEventListener("abort", abort, { once: true });
  deadline = setTimeout(() => finish("unavailable"), options.deadlineMs ?? defaultDeadlineMs);
  if (signal?.aborted) { abort(); await close(); return null; }
  {
    try {
      const line = JSON.stringify(payload) + "\n";
      if (Buffer.byteLength(line) <= requestLimit) {
        child.stdin.write(line, error => { if (error) finish("disconnected"); });
      } else {
        finish("invalid-input");
      }
    } catch {
      finish("invalid-input");
    }
  }
  const value = await ready.promise;
  if (!value) await close();
  return value;
}
