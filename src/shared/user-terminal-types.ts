/**
 * User-only terminal boundary. A workspace ID and viewport are requests, not
 * authority; the Main-process owner supplies the actual document and directory.
 * No process path, command, environment, permission, or raw agent job ID crosses
 * this contract.
 */
export const TERMINAL_LIMITS = Object.freeze({
  writeBytes: 16 * 1024,
  queuedInputBytes: 64 * 1024,
  chunkBytes: 16 * 1024,
  readBytes: 64 * 1024,
  ringBytes: 1024 * 1024,
  ringChunks: 1024,
  changedIntervalMs: 50,
  minCols: 2, maxCols: 300,
  minRows: 2, maxRows: 200,
});

export type TerminalError =
  | "unavailable" | "unauthorized" | "permission_required" | "not_foreground"
  | "invalid_request" | "busy" | "closed" | "queue_limit" | "cleanup_unknown";
export type TerminalReply<T> = { ok: true; value: T } | { ok: false; code: TerminalError };
export type TerminalPhase = "starting" | "running" | "closing" | "closed" | "failed";
export interface TerminalState {
  terminalId: string;
  /** Correlation for a single explicit renderer opening, never authority. */
  openRequestToken?: string;
  phase: TerminalPhase;
  settled: boolean;
  lastSeq: number;
  exitCode: number | null;
  /** Old display cleanup challenge, never an authorization or process receipt. */
  clearToken?: string;
}
/** Main -> the originating document only. Output is retrieved separately. */
export type TerminalChanged = TerminalState;

export interface TerminalOpenRequest { sessionId: string; cols: number; rows: number; openRequestToken?: string }
export interface TerminalWriteRequest { terminalId: string; dataBase64: string }
export interface TerminalResizeRequest { terminalId: string; cols: number; rows: number }
export interface TerminalReadRequest { terminalId: string; afterSeq: number }
/** Either the established terminal ID (optional display ACK), OR cancel one pending opening. */
export type TerminalCloseRequest = { terminalId: string; displayClearedToken?: string } | { openRequestToken: string };
export interface TerminalListJobsRequest { sessionId: string }
export interface TerminalStopJobRequest { sessionId: string; jobToken: string }
export interface TerminalChunk { seq: number; dataBase64: string }
export interface TerminalReadResult {
  state: TerminalState;
  chunks: TerminalChunk[];
  /** First retained sequence when the requested earlier output was discarded. */
  lostBeforeSeq: number | null;
  hasMore: boolean;
}

export type TerminalJobPhase = "running" | "stopping" | "settled" | "unknown";
export type TerminalJobStatus = "running" | "exited" | "timed_out" | "stopped" | "failed";
export interface TerminalJobItem {
  jobToken: string;
  phase: TerminalJobPhase;
  status: TerminalJobStatus;
  processSettled: boolean;
  startedAt: string;
  durationMs: number;
  totalBytes: number;
  exitCode: number | null;
  shell: "powershell" | "cmd" | "bash" | "other";
}
export interface TerminalJobsResult {
  available: boolean;
  jobs: TerminalJobItem[];
  /** Capacity-limited metadata; never imply all jobs were enumerated. */
  truncated?: boolean;
}
export interface TerminalStopJobResult {
  jobToken: string;
  phase: TerminalJobPhase;
  processSettled: boolean;
}

export interface WorkspaceTerminalAPI {
  open(request: TerminalOpenRequest): Promise<TerminalReply<TerminalState>>;
  write(request: TerminalWriteRequest): Promise<TerminalReply<{ acceptedBytes: number }>>;
  resize(request: TerminalResizeRequest): Promise<TerminalReply<null>>;
  read(request: TerminalReadRequest): Promise<TerminalReply<TerminalReadResult>>;
  close(request: TerminalCloseRequest): Promise<TerminalReply<{ state: TerminalState }>>;
  listJobs(request: TerminalListJobsRequest): Promise<TerminalReply<TerminalJobsResult>>;
  stopJob(request: TerminalStopJobRequest): Promise<TerminalReply<TerminalStopJobResult>>;
  onChanged(listener: (event: TerminalChanged) => void): () => void;
}

type Fields = Record<string, unknown>;
/** Extract own data properties only. Reject everything outside the specific DTO. */
function exact(input: unknown, required: readonly string[], optional: readonly string[] = []): Fields | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  try {
    const prototype: unknown = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const keys = Reflect.ownKeys(input);
    if (keys.length < required.length || keys.length > required.length + optional.length) return null;
    const fields: Fields = Object.create(null);
    for (const key of keys) {
      if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key))) return null;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null;
      fields[key] = descriptor.value;
    }
    return required.every(key => Object.hasOwn(fields, key)) ? fields : null;
  } catch {
    // A malformed shape is not a request.
    return null;
  }
}

const uuidV4 = (value: unknown): value is string =>
  typeof value === "string" && value.length === 36 && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const session = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/[^\x21-\x7e]/.test(value);
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const cols = (value: unknown): value is number => integer(value, TERMINAL_LIMITS.minCols, TERMINAL_LIMITS.maxCols);
const rows = (value: unknown): value is number => integer(value, TERMINAL_LIMITS.minRows, TERMINAL_LIMITS.maxRows);

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function canonicalInput(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0
    || value.length > Math.ceil(TERMINAL_LIMITS.writeBytes / 3) * 4) return false;
  const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const body = value.slice(0, value.length - pad);
  if (!body || /[^A-Za-z0-9+/]/.test(body)) return false;
  if (value.length / 4 * 3 - pad > TERMINAL_LIMITS.writeBytes) return false;
  // RFC 4648 canonical pad bits; Node/browser decoders otherwise accept aliases.
  if (pad === 2 && (base64Alphabet.indexOf(value[value.length - 3]) & 15) !== 0) return false;
  if (pad === 1 && (base64Alphabet.indexOf(value[value.length - 2]) & 3) !== 0) return false;
  return true;
}

export function parseTerminalOpen(input: unknown): TerminalOpenRequest | null {
  const x = exact(input, ["sessionId", "cols", "rows"], ["openRequestToken"]);
  if (!x || !session(x.sessionId) || !cols(x.cols) || !rows(x.rows)) return null;
  const opening = { sessionId: x.sessionId, cols: x.cols, rows: x.rows };
  if (!Object.hasOwn(x, "openRequestToken")) return opening;
  return uuidV4(x.openRequestToken) ? { ...opening, openRequestToken: x.openRequestToken } : null;
}
export function parseTerminalWrite(input: unknown): TerminalWriteRequest | null {
  const x = exact(input, ["terminalId", "dataBase64"]);
  return x && uuidV4(x.terminalId) && canonicalInput(x.dataBase64)
    ? { terminalId: x.terminalId, dataBase64: x.dataBase64 } : null;
}
export function parseTerminalResize(input: unknown): TerminalResizeRequest | null {
  const x = exact(input, ["terminalId", "cols", "rows"]);
  return x && uuidV4(x.terminalId) && cols(x.cols) && rows(x.rows)
    ? { terminalId: x.terminalId, cols: x.cols, rows: x.rows } : null;
}
export function parseTerminalRead(input: unknown): TerminalReadRequest | null {
  const x = exact(input, ["terminalId", "afterSeq"]);
  return x && uuidV4(x.terminalId) && integer(x.afterSeq, 0, Number.MAX_SAFE_INTEGER)
    ? { terminalId: x.terminalId, afterSeq: x.afterSeq } : null;
}
export function parseTerminalClose(input: unknown): TerminalCloseRequest | null {
  const cancel = exact(input, ["openRequestToken"]);
  if (cancel) return uuidV4(cancel.openRequestToken) ? { openRequestToken: cancel.openRequestToken } : null;
  const x = exact(input, ["terminalId"], ["displayClearedToken"]);
  if (!x || !uuidV4(x.terminalId)) return null;
  if (!Object.hasOwn(x, "displayClearedToken")) return { terminalId: x.terminalId };
  return uuidV4(x.displayClearedToken)
    ? { terminalId: x.terminalId, displayClearedToken: x.displayClearedToken } : null;
}
export function parseTerminalListJobs(input: unknown): TerminalListJobsRequest | null {
  const x = exact(input, ["sessionId"]);
  return x && session(x.sessionId) ? { sessionId: x.sessionId } : null;
}
export function parseTerminalStopJob(input: unknown): TerminalStopJobRequest | null {
  const x = exact(input, ["sessionId", "jobToken"]);
  return x && session(x.sessionId) && uuidV4(x.jobToken)
    ? { sessionId: x.sessionId, jobToken: x.jobToken } : null;
}
