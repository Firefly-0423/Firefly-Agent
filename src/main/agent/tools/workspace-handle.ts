import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { buildMinimalHelperEnv } from "../../base/security/child-process-env";
import path from "node:path";
import { app } from "electron";
import type { StrictWorkspacePolicy, ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import { assertWorkspaceBoundary, workspaceRestriction } from "./workspace-boundary";
import { assertUnprotectedFileTargets, assertUnprotectedLessonTarget } from "./protected-file-targets";

const MAX_BYTES = 32 * 1024 * 1024;
/** Largest file body one strict commit may carry; callers preflight against it. */
export const WORKSPACE_MAX_FILE_BYTES = MAX_BYTES;
const MAX_FRAME = MAX_BYTES * 2 + 128 * 1024;
export interface WorkspaceIdentity { readonly deviceId: string; readonly fileId: string }
export interface WorkspaceSnapshot {
  readonly exists: boolean;
  readonly kind: "file" | "directory" | "missing";
  readonly size: number;
  readonly identity: WorkspaceIdentity | null;
  readonly canonicalPath: string | null;
  /** Null for missing/directory/over-budget reads and receipt metadata. */
  readonly bytes: Buffer | null;
}
export interface WorkspaceEntry { readonly name: string; readonly kind: "file" | "directory"; readonly size: number; readonly identity: WorkspaceIdentity }
export interface WorkspaceWriteLease {
  readonly before: WorkspaceSnapshot;
  commit(bytes: Buffer, mode: "replace" | "append"): Promise<WorkspaceSnapshot>;
}
export type WorkspaceBatchItemSpec =
  | { readonly op: "add"; readonly path: string; readonly createParents: boolean }
  | { readonly op: "update"; readonly path: string }
  | { readonly op: "delete"; readonly path: string }
  | { readonly op: "move"; readonly path: string; readonly destinationPath: string; readonly createParents: boolean };
export interface WorkspacePreparedBatchItem {
  readonly index: number;
  readonly op: "add" | "update" | "delete" | "move";
  readonly before: WorkspaceSnapshot;
  readonly destinationCanonicalPath: string | null;
}
export interface WorkspaceBatchItemReceipt {
  readonly index: number;
  readonly op: "add" | "update" | "delete" | "move";
  readonly status: "committed" | "not-applied" | "unknown";
  readonly before: WorkspaceSnapshot;
  readonly after: WorkspaceSnapshot | null;
  readonly error: { readonly code: string; readonly reason: string } | null;
}
export interface WorkspaceBatchLease {
  readonly items: readonly WorkspacePreparedBatchItem[];
  commitItem(index: number, bytes: Buffer | null): Promise<WorkspaceBatchItemReceipt>;
}
export type WorkspaceErrorReason = "reparse-point" | "hard-link" | "outside-root" | "sharing-violation" | "missing" | "io"
  | "invalid-path" | "unsupported-filesystem" | "unsupported-platform" | "budget" | "protocol" | "timeout" | "aborted"
  | "root-missing" | "root-identity-mismatch" | "already-exists" | "batch-overlap" | "grant-revoked";
/** An unknown effect means a commit may have written bytes. It must not be retried as a clean failure. */
export class WorkspaceError extends ToolExecutionError {
  constructor(readonly reason: WorkspaceErrorReason, uncertain = false, code = "E_WORKSPACE_BOUNDARY") {
    super(uncertain ? "E_WORKSPACE_UNKNOWN_EFFECTS" : code,
      uncertain ? "工作区写入结果未知，可能已写入部分内容"
        : reason === "sharing-violation" ? "工作区文件正被占用"
        : reason === "grant-revoked" ? "工作区自动审批授权已撤销或失效"
        : reason === "root-missing" ? "授权工作区根目录不存在"
        : reason === "root-identity-mismatch" ? "授权工作区根目录身份不匹配"
        : reason === "batch-overlap" ? "补丁包含重叠或重复目标操作"
        : reason === "already-exists" ? "目标文件已存在，拒绝覆盖"
        : "无法通过工作区句柄安全访问目标",
      uncertain ? "partial_failure" : reason === "sharing-violation" ? "transient" : "permission_denied", false, uncertain ? "unknown" : "not_applied");
  }
}
function boundary(uncertain = false, reason: WorkspaceErrorReason = "protocol"): WorkspaceError {
  return new WorkspaceError(reason, uncertain);
}
const NATIVE_ERROR_REASONS = new Set<string>([
  "reparse-point", "hard-link", "outside-root", "sharing-violation", "missing", "io",
  "invalid-path", "unsupported-filesystem", "unsupported-platform", "budget", "protocol",
  "root-missing", "root-identity-mismatch", "already-exists", "batch-overlap",
]);
const NATIVE_ERROR_CODES: Record<string, string> = {
  "workspace-boundary": "E_WORKSPACE_BOUNDARY",
  "workspace-busy": "E_WORKSPACE_BUSY",
  "workspace-io": "E_WORKSPACE_IO",
  "workspace-missing": "E_WORKSPACE_MISSING",
  "workspace-budget": "E_WORKSPACE_BUDGET",
  "workspace-unsupported-platform": "E_WORKSPACE_BOUNDARY",
  "workspace-protocol": "E_WORKSPACE_BOUNDARY",
  "workspace-cli": "E_WORKSPACE_BOUNDARY",
  "workspace-input": "E_WORKSPACE_IO",
  "workspace-output": "E_WORKSPACE_IO",
  "workspace-parent": "E_WORKSPACE_IO",
  "workspace-root-missing": "E_WORKSPACE_ROOT_MISSING",
  "workspace-root-mismatch": "E_WORKSPACE_ROOT_MISMATCH",
  "workspace-conflict": "E_WORKSPACE_CONFLICT",
};
function nativeError(value: unknown, uncertain: boolean): WorkspaceError {
  const v = fields(value, ["type", "version", "code", "reason"]);
  if (typeof v.code !== "string" || !Object.hasOwn(NATIVE_ERROR_CODES, v.code) || typeof v.reason !== "string" || !NATIVE_ERROR_REASONS.has(v.reason)
    || (v.code === "workspace-busy") !== (v.reason === "sharing-violation")) throw boundary(uncertain);
  return new WorkspaceError(v.reason as WorkspaceErrorReason, uncertain, NATIVE_ERROR_CODES[v.code]);
}
function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw boundary();
  const object = value as Record<string, unknown>;
  if (Object.keys(object).sort().join(",") !== [...names].sort().join(",")) throw boundary();
  return object;
}
function identity(value: unknown): WorkspaceIdentity {
  const v = fields(value, ["deviceId", "fileId"]);
  if (typeof v.deviceId !== "string" || !/^[a-f0-9]{32}$/.test(v.deviceId) || typeof v.fileId !== "string" || !/^[a-f0-9]{32}$/.test(v.fileId)) throw boundary();
  return Object.freeze({ deviceId: v.deviceId, fileId: v.fileId });
}
function snapshot(value: unknown, maxBytes: number, requireBytes = false): WorkspaceSnapshot {
  const v = fields(value, ["exists", "kind", "size", "identity", "canonicalPath", "bytesHex"]);
  if (typeof v.exists !== "boolean" || !["file", "directory", "missing"].includes(String(v.kind)) || !Number.isSafeInteger(v.size) || (v.size as number) < 0) throw boundary();
  const id = v.identity === null ? null : identity(v.identity);
  const canonicalPath = v.canonicalPath === null ? null : typeof v.canonicalPath === "string" ? localPath(v.canonicalPath) : (() => { throw boundary(); })();
  if (!v.exists) {
    if (v.kind !== "missing" || v.size !== 0 || id !== null || v.bytesHex !== null) throw boundary();
  } else if (v.kind === "missing" || id === null || canonicalPath === null) throw boundary();
  let bytes: Buffer | null = null;
  if (v.bytesHex !== null) {
    if (v.kind !== "file" || typeof v.bytesHex !== "string" || v.bytesHex.length !== (v.size as number) * 2 || v.bytesHex.length > maxBytes * 2 || !/^[a-f0-9]*$/.test(v.bytesHex)) throw boundary();
    bytes = Buffer.from(v.bytesHex, "hex");
  } else if (v.kind === "file" && (requireBytes || (v.size as number) <= maxBytes)) throw boundary();
  return Object.freeze({ exists: v.exists, kind: v.kind as WorkspaceSnapshot["kind"], size: v.size as number, identity: id, canonicalPath, bytes });
}
function validName(name: string): boolean {
  if (!name || name === "." || name === ".." || name.length > 255 || /[. ]$|[\\/:*?"<>|\u0000-\u001f]/u.test(name)) return false;
  const stem = name.split(".")[0].toUpperCase();
  return !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/.test(stem);
}
function localPath(value: string): string {
  const text = value.replace(/^\\\\\?\\/, "").replace(/\//g, "\\");
  if (!/^[a-z]:\\/i.test(text) || text.length > 16000) throw boundary();
  const normalized = path.win32.normalize(text);
  if (normalized.slice(3).split("\\").filter(Boolean).some(c => !validName(c))) throw boundary();
  return normalized;
}
function target(root: string, file: string): { root: string; components: string[] } {
  const normalizedRoot = localPath(root), normalizedFile = localPath(file);
  const relative = path.win32.relative(normalizedRoot, normalizedFile);
  if (relative === ".." || relative.startsWith("..\\") || path.win32.isAbsolute(relative)) throw boundary(false, "outside-root");
  const components = relative ? relative.split("\\") : [];
  if (components.length > 512 || components.some(c => !validName(c))) throw boundary();
  return { root: normalizedRoot, components };
}
/** Mirrors desktopHistoryHelperPath: packaged resources are outside asar. No PATH/env lookup. */
export function workspaceHelperPath(application: { isPackaged: boolean; getAppPath(): string }, resources: string): string {
  return application.isPackaged ? path.join(resources, "bin", "firefly-workspace.exe")
    : path.join(application.getAppPath(), "native", "target", "release", "firefly-workspace.exe");
}

const BATCH_OPS = new Set(["add", "update", "delete", "move"]);
const BATCH_STATUSES = new Set(["committed", "not-applied", "unknown"]);

function preparedBatchItem(value: unknown, expectedIndex: number): WorkspacePreparedBatchItem {
  const v = fields(value, ["index", "op", "before", "destinationCanonicalPath"]);
  if (v.index !== expectedIndex || typeof v.op !== "string" || !BATCH_OPS.has(v.op)) throw boundary();
  const before = snapshot(v.before, -1);
  if (before.kind === "directory") throw boundary();
  const destinationCanonicalPath = v.destinationCanonicalPath === null
    ? null
    : typeof v.destinationCanonicalPath === "string"
      ? localPath(v.destinationCanonicalPath)
      : (() => { throw boundary(); })();
  return Object.freeze({
    index: expectedIndex,
    op: v.op as WorkspacePreparedBatchItem["op"],
    before,
    destinationCanonicalPath,
  });
}

function batchItemReceipt(value: unknown, expectedIndex: number, expectedOp: WorkspacePreparedBatchItem["op"]): WorkspaceBatchItemReceipt {
  const v = fields(value, ["type", "version", "index", "op", "status", "before", "after", "error"]);
  if (v.index !== expectedIndex || v.op !== expectedOp || typeof v.status !== "string" || !BATCH_STATUSES.has(v.status)) {
    throw boundary(true);
  }
  const before = snapshot(v.before, -1);
  const after = v.after === null ? null : snapshot(v.after, -1);
  let error: { readonly code: string; readonly reason: string } | null = null;
  if (v.error !== null) {
    const e = fields(v.error, ["code", "reason"]);
    if (typeof e.code !== "string" || !Object.hasOwn(NATIVE_ERROR_CODES, e.code)
      || typeof e.reason !== "string" || !NATIVE_ERROR_REASONS.has(e.reason)) {
      throw boundary(true);
    }
    error = Object.freeze({ code: NATIVE_ERROR_CODES[e.code], reason: e.reason });
  }
  if (v.status === "committed" && (after === null || error !== null)) throw boundary(true);
  if (v.status !== "committed" && error === null) throw boundary(true);
  return Object.freeze({
    index: expectedIndex,
    op: expectedOp,
    status: v.status as WorkspaceBatchItemReceipt["status"],
    before,
    after,
    error,
  });
}

interface Session {
  request(command: object, type: "snapshot" | "entries" | "batch-prepared" | "batch-item-before" | "batch-item-receipt" | "lesson-sources"): Promise<Record<string, unknown>>;
  release(): Promise<void>;
}
/** Main-only dependency injection, used by mock-process tests. Production exports use fixed defaults. */
export function createWorkspaceHandleBridge(options: {
  platform?: NodeJS.Platform;
  spawn?: typeof nodeSpawn;
  resolveBinary?: () => string;
  timeoutMs?: number;
} = {}) {
  const platform = options.platform ?? process.platform;
  const spawn = options.spawn ?? nodeSpawn;
  const timeoutMs = options.timeoutMs ?? 30000;
  const support = Object.freeze(platform === "win32" ? { supported: true as const, code: "workspace-handles" as const }
    : { supported: false as const, code: "workspace-unsupported-platform" as const });
  function validateStrictPolicy(strict: StrictWorkspacePolicy): WorkspaceIdentity {
    if (!strict.isGrantActive()) {
      throw new WorkspaceError("grant-revoked", false, "E_WORKSPACE_GRANT_REVOKED");
    }
    return identity(strict.rootIdentity);
  }
  function scope(file: string, access: "read" | "write", context?: ToolContext) {
    const strict = context?.strictWorkspacePolicy;
    const root = workspaceRestriction(access, context, platform);
    if (access === "write" && context?.codeWritePilot) {
      if (!support.supported || strict) throw boundary(false, "unsupported-platform");
      assertUnprotectedFileTargets([file]);
      try { return { ...target(context.codeWritePilot(file, context), file), strict: undefined, rootIdentity: undefined }; }
      catch { throw new ToolExecutionError("CODE_WRITE_PILOT_STALE", "试点的目录、任务锁或本次审批已失效，未写入", "permission_denied", false, "not_applied"); }
    }
    if (strict) {
      if (!support.supported) throw boundary(false, "unsupported-platform");
      if (!root) throw boundary(false, "root-missing");
      const rootIdentity = validateStrictPolicy(strict);
      assertUnprotectedFileTargets([file]);
      return { ...target(root, file), strict, rootIdentity };
    }
    if (!root || !support.supported) {
      // Explicit non-Windows fallback: preserves the legacy guard AND its known race.
      assertWorkspaceBoundary(file, access, context);
      return undefined;
    }
    return { ...target(root, file), strict: undefined, rootIdentity: undefined };
  }
  function scopeStrictRoot(access: "read" | "write", context?: ToolContext) {
    const strict = context?.strictWorkspacePolicy;
    if (!strict) return undefined;
    const root = workspaceRestriction(access, context, platform);
    if (!support.supported) throw boundary(false, "unsupported-platform");
    if (!root) throw boundary(false, "root-missing");
    const rootIdentity = validateStrictPolicy(strict);
    return { root: localPath(root), strict, rootIdentity };
  }
  async function session(root: string, context?: ToolContext, strict?: StrictWorkspacePolicy): Promise<Session> {
    if (context?.signal?.aborted) throw boundary(false, "aborted");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw boundary();
    const expectedVersion = strict ? 2 : 1;
    const expectedIdentity = strict ? validateStrictPolicy(strict) : undefined;
    let child: ChildProcessWithoutNullStreams;
    try {
      const binary = (options.resolveBinary ?? (() => workspaceHelperPath(app, process.resourcesPath)))();
      const args = ["--root", root, "--parent-pid", String(process.pid), "--deadline-ms", String(timeoutMs)];
      if (strict && expectedIdentity) {
        args.push("--strict", "--expected-device-id", expectedIdentity.deviceId, "--expected-file-id", expectedIdentity.fileId);
      }
      child = spawn(binary, args, {
        shell: false, windowsHide: true, cwd: path.dirname(binary), env: buildMinimalHelperEnv(), stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) { throw boundary(false, (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "io"); }
    let pending: { type: string; resolve(v: Record<string, unknown>): void; reject(error: unknown): void } | undefined;
    let failure: WorkspaceError | undefined, fragments: Buffer[] = [], buffered = 0, closed = false, releasing = false, uncertain = false, committedEffects = false;
    let resolveExit!: () => void;
    const exited = new Promise<void>(resolve => { resolveExit = resolve; });
    const fail = (error = boundary(uncertain)) => {
      if (failure) return;
      failure = error;
      fragments = []; buffered = 0;
      const waiter = pending; pending = undefined; waiter?.reject(failure);
      if (!closed) { try { child.kill(); } catch { /* Cleanup still requires close or reports failure. */ } }
    };
    const abort = () => fail(boundary(uncertain, "aborted"));
    const timer = setTimeout(() => fail(boundary(uncertain, "timeout")), timeoutMs);
    const clean = () => { clearTimeout(timer); context?.signal?.removeEventListener("abort", abort); };
    const next = (type: string) => {
      if (failure) return Promise.reject(failure);
      if (closed || pending) return Promise.reject(boundary(uncertain));
      return new Promise<Record<string, unknown>>((resolve, reject) => { pending = { type, resolve, reject }; });
    };
    const send = (command: object) => {
      if (failure || closed || context?.signal?.aborted) throw failure ?? boundary(uncertain);
      const commandType = (command as { type?: string }).type;
      if (strict && commandType !== "release" && !strict.isGrantActive()) {
        throw new WorkspaceError("grant-revoked", false, "E_WORKSPACE_GRANT_REVOKED");
      }
      const line = JSON.stringify(command) + "\n";
      if (Buffer.byteLength(line) > MAX_FRAME) throw boundary(uncertain);
      // Only a sent commit can have effects. An expired/aborted lease above is a clean failure.
      if (commandType === "commit" || commandType === "commit-batch-item") uncertain = true;
      child.stdin.write(line, error => { if (error) fail(boundary(uncertain, "io")); });
    };
    // Register the waiter before any data listener can receive the ready frame.
    const ready = next("ready");
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      let offset = 0;
      while (offset < chunk.length) {
        const end = chunk.indexOf(10, offset), stop = end < 0 ? chunk.length : end;
        const part = chunk.subarray(offset, stop);
        if (buffered + part.length > MAX_FRAME) { fail(); return; }
        fragments.push(part); buffered += part.length;
        if (end < 0) return;
        // Join once per frame; repeated concatenation is quadratic for large files.
        const line = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, buffered);
        fragments = []; buffered = 0;
        try {
          const v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)) as Record<string, unknown>;
          if (!pending || v.version !== expectedVersion) throw boundary(uncertain);
          if (v.type === "error") { fail(nativeError(v, uncertain)); return; }
          if (v.type !== pending.type) throw boundary(uncertain);
          if (pending.type === "ready" && strict && expectedIdentity) {
            fields(v, ["type", "version", "mode", "rootIdentity", "canonicalRoot"]);
            if (v.mode !== "strict" || typeof v.canonicalRoot !== "string") throw boundary(uncertain);
            localPath(v.canonicalRoot);
            const reported = identity(v.rootIdentity);
            if (reported.deviceId !== expectedIdentity.deviceId || reported.fileId !== expectedIdentity.fileId) {
              fail(new WorkspaceError("root-identity-mismatch", false, "E_WORKSPACE_ROOT_MISMATCH"));
              return;
            }
          } else {
            const expectedFields = pending.type === "snapshot" ? ["type", "version", "snapshot"]
              : pending.type === "entries" ? ["type", "version", "entries"]
              : pending.type === "lesson-sources" ? ["type", "version", "sources"]
              : pending.type === "batch-prepared" ? ["type", "version", "items"]
              : pending.type === "batch-item-before" ? ["type", "version", "index", "bytesHex"]
              : pending.type === "batch-item-receipt" ? ["type", "version", "index", "op", "status", "before", "after", "error"]
              : ["type", "version"];
            fields(v, expectedFields);
          }
          // A committed receipt is a known effect: later helper failures stay uncertain, never not_applied.
          if (pending.type === "batch-item-receipt") {
            if (v.status === "committed") committedEffects = true;
            if (v.status === "not-applied") uncertain = committedEffects;
          }
          const waiter = pending; pending = undefined; waiter.resolve(v);
        } catch (error) {
          // Once a commit is on the wire, a malformed reply cannot downgrade the effect to not_applied.
          fail(error instanceof WorkspaceError && (!uncertain || error.effectState === "unknown") ? error : boundary(uncertain, error instanceof WorkspaceError ? error.reason : "protocol"));
          return;
        }
        offset = end + 1;
      }
    });
    child.stdout.on("end", () => { if (pending || buffered || !releasing) fail(); });
    child.stderr.on("data", () => { /* Drain without retaining file bodies/native paths. */ });
    for (const emitter of [child, child.stdin, child.stdout, child.stderr]) emitter.on("error", (error: NodeJS.ErrnoException) => fail(boundary(uncertain, error.code === "ENOENT" ? "missing" : "io")));
    child.once("close", (code: number | null) => {
      closed = true;
      if (code !== 0 || pending || buffered || !releasing) fail();
      clean(); resolveExit();
    });
    context?.signal?.addEventListener("abort", abort, { once: true });
    if (context?.signal?.aborted) fail();
    const release = async () => {
      try {
        if (!closed && !failure) {
          releasing = true;
          const ack = next("released"); void ack.catch(() => undefined);
          send({ type: "release", version: expectedVersion }); await ack;
        }
        if (failure && !closed) { try { child.kill(); } catch { /* Timeout below reports unconfirmed exit. */ } }
        let bound: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([exited, new Promise<never>((_, reject) => { bound = setTimeout(() => reject(boundary(uncertain)), 1000); })]); }
        finally { if (bound) clearTimeout(bound); }
        if (failure) throw failure;
      } catch (error) { fail(error instanceof WorkspaceError ? error : boundary(uncertain)); throw failure; }
      finally {
        // This path owns a repository task lock. Even after a failed/aborted
        // request it cannot let another writer in until the helper really exits.
        if (context?.codeWritePilot && !closed) await exited;
        clean();
      }
    };
    try { await ready; if (failure) throw failure; }
    catch (error) { try { await release(); } catch { /* Preserve initial failure. */ } throw error; }
    return {
      async request(command, type) {
        const value = next(type);
        void value.catch(() => undefined);
        try { send(command); const result = await value; if (failure) throw failure; return result; }
        catch (error) { fail(error instanceof WorkspaceError ? error : boundary(uncertain)); throw failure; }
      },
      release,
    };
  }
  async function using<T>(root: string, context: ToolContext | undefined, strict: StrictWorkspacePolicy | undefined, run: (s: Session) => Promise<T>): Promise<T> {
    const s = await session(root, context, strict);
    let failed = false;
    try { return await run(s); }
    catch (error) { failed = true; throw error; }
    finally { try { await s.release(); } catch (error) { if (!failed) throw error; } }
  }
  async function readWithRetry<T>(context: ToolContext | undefined, run: () => Promise<T>): Promise<T> {
    const retryDeadline = Date.now() + 250;
    let lastBusy: WorkspaceError | undefined;
    for (let attempt = 1; ; attempt++) {
      if (context?.signal?.aborted) throw boundary(false, "aborted");
      if (lastBusy && Date.now() >= retryDeadline) throw lastBusy;
      try { return await run(); }
      catch (error) {
        if (!(error instanceof WorkspaceError) || error.code !== "E_WORKSPACE_BUSY" || attempt >= 5 || Date.now() + 40 >= retryDeadline) throw error;
        lastBusy = error;
        await new Promise<void>(resolve => setTimeout(resolve, 40));
      }
    }
  }
  async function withLessonPins<T>(
    files: readonly string[], context: ToolContext, maxBytes: number,
    consume: (pinned: readonly WorkspaceSnapshot[], s: Session, root: string) => Promise<T>,
    ownRuleRead=false,
  ): Promise<T> {
    const scoped = scopeStrictRoot("read", context);
    if (!scoped || !files.length || files.length > 16 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 262144) {
      throw boundary(false, "budget");
    }
    const fixed=path.win32.join(scoped.root,".firefly","learned-rules.md");
    if(ownRuleRead&&files.length===1&&localPath(files[0]).toLowerCase()===fixed.toLowerCase())
      assertUnprotectedLessonTarget(scoped.root,files[0]);
    else assertUnprotectedFileTargets(files);
    const sources = files.map(file => target(scoped.root, file).components);
    return using(scoped.root, context, scoped.strict, async s => {
      const frame = await s.request({ type: "pin-lesson-sources", version: 2, sources, maxBytes }, "lesson-sources");
      if (!Array.isArray(frame.sources) || frame.sources.length !== sources.length) throw boundary();
      const pinned = frame.sources.map(value => snapshot(value, maxBytes, true));
      if (pinned.some(p => p.kind !== "file")) throw boundary();
      return consume(pinned, s, scoped.root);
    });
  }
  return {
    support,
    readLessonFile(file: string, context: ToolContext, maxBytes: number) {
      return withLessonPins([file], context, maxBytes, async ([pinned]) => pinned,true);
    },
    async writeLessonRules(files: readonly string[], context: ToolContext, bytes: Buffer,
      verify: (pinned: readonly WorkspaceSnapshot[]) => Promise<boolean>,
      admit: (before: WorkspaceSnapshot) => Promise<"commit" | "unchanged" | "deny">,
      seal: (after: WorkspaceSnapshot) => Promise<boolean>,
    ): Promise<boolean> {
      if (bytes.length > 16384) throw boundary(false, "budget");
      return withLessonPins(files, context, 262144, async (pinned, s, root) => {
        const fixed = path.win32.join(root, ".firefly", "learned-rules.md");
        const checkRuleWrite=()=>{
          const scoped=scopeStrictRoot("write",context);
          if(!scoped||context.codeWritePilot||scoped.root.toLowerCase()!==root.toLowerCase())throw boundary(false,"outside-root");
          assertUnprotectedLessonTarget(root,fixed);
        };
        checkRuleWrite();
        if (!await verify(pinned)) return false;
        const before = snapshot((await s.request({ type: "prepare-lesson-rules", version: 2 }, "snapshot")).snapshot, 16384, true);
        if (!before.canonicalPath || before.canonicalPath.toLowerCase() !== fixed.toLowerCase() || before.kind === "directory") throw boundary();
        const decision = await admit(before);
        if (decision !== "commit") return decision === "unchanged" ? seal(before) : false;
        checkRuleWrite();
        const result = await s.request({ type: "commit", version: 2, mode: "replace", bytesHex: bytes.toString("hex") }, "snapshot");
        const after = snapshot(result.snapshot, 16384, true);
        if (after.kind !== "file" || !after.bytes?.equals(bytes)) throw boundary(true);
        // Keep the actual output handle and all validated sources until the owner records the witness.
        return seal(after);
      });
    },
    async readAttachment(file:string, context:ToolContext, maxBytes:number) {
      const workspace=context.workspaceAuthority;
      if (!support.supported || !workspace?.directoryCurrent() || context.strictWorkspacePolicy ||
          !Number.isSafeInteger(maxBytes) || maxBytes<1 || maxBytes>MAX_BYTES) throw boundary();
      assertWorkspaceBoundary(file,"read",context);
      const scoped=target(workspace.binding.workspaceRoot,file);
      return using(scoped.root,context,undefined,async s=>{
        const result = await s.request({ type:"read", version:1, components:scoped.components, maxBytes }, "snapshot");
        const view = snapshot(result.snapshot, maxBytes);
        if(!workspace.directoryCurrent())throw boundary();
        return view;
      });
    },
    async readFile(file: string, context?: ToolContext, maxBytes = MAX_BYTES, access: "read" | "write" = "read"): Promise<WorkspaceSnapshot | undefined> {
      const scoped = scope(file, access, context); if (!scoped) return undefined;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES) throw boundary();
      const version = scoped.strict ? 2 : 1;
      return readWithRetry(context, () => {
        scope(file, access, context);
        return using(scoped.root, context, scoped.strict, async s => snapshot((await s.request({ type: "read", version, components: scoped.components, maxBytes }, "snapshot")).snapshot, maxBytes));
      });
    },
    async statEntry(file: string, context?: ToolContext, access: "read" | "write" = "read"): Promise<WorkspaceSnapshot | undefined> {
      const scoped = scope(file, access, context); if (!scoped) return undefined;
      const version = scoped.strict ? 2 : 1;
      // stat has no bytes, even for a small file.
      return using(scoped.root, context, scoped.strict, async s => snapshot((await s.request({ type: "stat", version, components: scoped.components }, "snapshot")).snapshot, -1));
    },
    async listDirectory(file: string, context?: ToolContext): Promise<WorkspaceEntry[] | undefined> {
      const scoped = scope(file, "read", context); if (!scoped) return undefined;
      const version = scoped.strict ? 2 : 1;
      return readWithRetry(context, () => {
        scope(file, "read", context);
        return using(scoped.root, context, scoped.strict, async s => {
          const value = (await s.request({ type: "list", version, components: scoped.components }, "entries")).entries;
          if (!Array.isArray(value) || value.length > 100000) throw boundary();
          const seen = new Set<string>();
          return value.map(entry => {
            const v = fields(entry, ["name", "kind", "size", "identity"]);
            if (typeof v.name !== "string" || !validName(v.name) || seen.has(v.name.toLowerCase()) || (v.kind !== "file" && v.kind !== "directory") || !Number.isSafeInteger(v.size) || (v.size as number) < 0) throw boundary();
            seen.add(v.name.toLowerCase());
            return Object.freeze({ name: v.name, kind: v.kind, size: v.size as number, identity: identity(v.identity) });
          });
        });
      });
    },
    async withWrite<T>(file: string, context: ToolContext | undefined, createParents: boolean, run: (lease: WorkspaceWriteLease | undefined) => Promise<T>): Promise<T> {
      const scoped = scope(file, "write", context); if (!scoped) return run(undefined);
      const version = scoped.strict ? 2 : 1;
      const pilot = context?.codeWritePilot;
      return using(scoped.root, context, scoped.strict, async s => {
        if (pilot) scope(file, "write", context);
        const before = snapshot((await s.request({ type: "prepare-write", version, components: scoped.components,
          createParents: pilot ? false : createParents }, "snapshot")).snapshot, MAX_BYTES, true);
        if (before.kind === "directory" || !before.canonicalPath) throw boundary();
        if (pilot && localPath(file).toLowerCase() !== before.canonicalPath.toLowerCase()) throw boundary();
        let committed = false;
        return run({ before, async commit(bytes, mode) {
          if (committed || !Buffer.isBuffer(bytes) || bytes.length + (mode === "append" ? before.size : 0) > MAX_BYTES) throw boundary();
          const current = scope(file, "write", context);
          if ((pilot && !current) || (current && current.root.toLowerCase() !== scoped.root.toLowerCase())) throw boundary();
          committed = true;
          const result = await s.request({ type: "commit", version, mode, bytesHex: bytes.toString("hex") }, "snapshot");
          try {
            const after = snapshot(result.snapshot, MAX_BYTES, true);
            if (!after.exists || after.kind !== "file" || (before.identity && (after.identity?.fileId !== before.identity.fileId || after.identity?.deviceId !== before.identity.deviceId))) throw boundary(true);
            return after;
          } catch (error) { throw boundary(true, error instanceof WorkspaceError ? error.reason : "protocol"); }
        } });
      });
    },
    async withPatchBatch<T>(items: readonly WorkspaceBatchItemSpec[], context: ToolContext | undefined, run: (lease: WorkspaceBatchLease | undefined) => Promise<T>): Promise<T> {
      const targets = (item: WorkspaceBatchItemSpec) => item.op === "move" ? [item.path, item.destinationPath] : [item.path];
      const scopedRoot = scopeStrictRoot("write", context);
      if (!scopedRoot) return run(undefined);
      assertUnprotectedFileTargets(items.flatMap(targets));
      if (!items.length) throw boundary(false, "invalid-path");
      const nativeItems = items.map(item => {
        const src = target(scopedRoot.root, item.path);
        if (!src.components.length) throw boundary(false, "invalid-path");
        if (item.op === "add") {
          return { op: "add", components: src.components, createParents: item.createParents };
        }
        if (item.op === "update") {
          return { op: "update", components: src.components };
        }
        if (item.op === "delete") {
          return { op: "delete", components: src.components };
        }
        const dst = target(scopedRoot.root, item.destinationPath);
        if (!dst.components.length) throw boundary(false, "invalid-path");
        return { op: "move", components: src.components, destinationComponents: dst.components, createParents: item.createParents };
      });
      return using(scopedRoot.root, context, scopedRoot.strict, async s => {
        const preparedFrame = await s.request({ type: "prepare-batch", version: 2, items: nativeItems }, "batch-prepared");
        if (!Array.isArray(preparedFrame.items) || preparedFrame.items.length !== items.length) throw boundary();
        const preparedItems = preparedFrame.items.map((raw, index) => {
          const parsed = preparedBatchItem(raw, index);
          if (parsed.op !== items[index].op) throw boundary();
          return parsed;
        });
        for (let index = 0; index < preparedItems.length; index++) {
          const item = preparedItems[index];
          assertUnprotectedFileTargets(targets(items[index]));
          const frame = await s.request({ type: "read-batch-before", version: 2, index }, "batch-item-before");
          if (frame.index !== index || item.before.size > MAX_BYTES) throw boundary();
          const { bytes: _bytes, ...metadata } = item.before;
          const before = snapshot({ ...metadata, bytesHex: frame.bytesHex }, MAX_BYTES, item.op !== "add");
          preparedItems[index] = Object.freeze({ ...item, before });
        }
        let nextIndex = 0;
        let sealed = false;
        return run({
          items: Object.freeze(preparedItems),
          async commitItem(index, bytes) {
            if (sealed || index !== nextIndex || index < 0 || index >= preparedItems.length) throw boundary();
            const expected = preparedItems[index];
            assertUnprotectedFileTargets(targets(items[index]));
            if (expected.op === "delete") {
              if (bytes !== null) throw boundary();
            } else {
              if (!Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES) throw boundary();
            }
            const currentRoot = scopeStrictRoot("write", context);
            if (!currentRoot || currentRoot.root.toLowerCase() !== scopedRoot.root.toLowerCase()) throw boundary();
            const sentBytes = bytes === null ? null : Buffer.from(bytes);
            nextIndex += 1;
            let frame: Record<string, unknown>;
            try {
              frame = await s.request({
                type: "commit-batch-item",
                version: 2,
                index,
                bytesHex: sentBytes === null ? null : sentBytes.toString("hex"),
              }, "batch-item-receipt");
            } catch (error) {
              sealed = true;
              if (error instanceof WorkspaceError) throw error;
              throw boundary(true);
            }
            try {
              const receipt = batchItemReceipt(frame, index, expected.op);
              if (receipt.status !== "committed") sealed = true;
              if (receipt.status === "committed" && sentBytes !== null) {
                if (!receipt.after?.exists || receipt.after.kind !== "file" || receipt.after.size !== sentBytes.length) throw boundary(true);
                return Object.freeze({ ...receipt, after: Object.freeze({ ...receipt.after, bytes: sentBytes }) });
              }
              return receipt;
            } catch (error) {
              sealed = true;
              throw boundary(true, error instanceof WorkspaceError ? error.reason : "protocol");
            }
          },
        });
      });
    },
  };
}
const bridge = createWorkspaceHandleBridge();
export const workspaceHandleSupport = bridge.support;
export const readWorkspaceAttachment = bridge.readAttachment;
export const readWorkspaceFile = bridge.readFile;
export const readLessonWorkspaceFile = bridge.readLessonFile;
export const writeLessonWorkspaceRules = bridge.writeLessonRules;
export const listWorkspaceDirectory = bridge.listDirectory;
export const statWorkspaceEntry = bridge.statEntry;
export const withWorkspaceWrite = bridge.withWrite;
export const withWorkspacePatchBatch = bridge.withPatchBatch;
