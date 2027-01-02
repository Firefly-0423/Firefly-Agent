/**
 * Firefly CLI-0 私有 stdio/JSONL 宿主协议契约（无 Electron / 网络依赖）。
 * 约束：
 * - 单向 stdout 仅输出合法单行 JSONL 帧，日志走 stderr 或文件；
 * - 拒绝原型污染键、未知方法、越界/含控制字符的标识；
 * - 遵循 H-1（事件中严禁输出原始 reasoning）与 H-3（上下文摘要仅元数据）。
 */

export const CLI_HOST_PROTOCOL_VERSION = "1" as const;

export const CLI_HOST_SWITCH = "firefly-cli-host" as const;
export const CLI_HOST_FLAG = `--${CLI_HOST_SWITCH}` as const;

export type CliHostAccessLevel = "read-only" | "per-action" | "full";
export type CliHostConversationMode = "chat" | "work" | "code";

export type CliHostErrorCode =
  | "CLI_HOST_PROFILE_BUSY"
  | "CLI_HOST_PROTOCOL_INVALID"
  | "CLI_HOST_NOT_INITIALIZED"
  | "CLI_HOST_SESSION_NOT_FOUND"
  | "CLI_HOST_WORKSPACE_INVALID"
  | "CLI_HOST_RUN_ALREADY_ACTIVE"
  | "CLI_HOST_RUN_NOT_FOUND"
  | "CLI_HOST_APPROVAL_NOT_FOUND"
  | "CLI_HOST_PERMISSION_INVALID"
  | "CLI_HOST_CAPABILITY_UNSUPPORTED"
  | "CLI_HOST_INTERNAL_ERROR";

export interface CliHostError {
  readonly code: CliHostErrorCode;
  readonly message: string;
}

export interface CliHostMethodParams {
  "host.hello": { clientName?: string; clientVersion?: string };
  "host.shutdown": Record<string, never>;
  "models.list": Record<string, never>;
  "permission.get": Record<string, never>;
  "permission.set": { level: CliHostAccessLevel };
  "session.list": { limit?: number };
  "session.create": { mode: CliHostConversationMode; title?: string; workspaceRoot?: string; modelProfileId?: string };
  "session.get": { sessionId: string };
  "workspace.bind": { sessionId: string; workspaceRoot: string };
  "workspace.clear": { sessionId: string };
  "run.start": {
    sessionId: string;
    text: string;
    mode?: CliHostConversationMode;
    modelProfileId?: string;
    reasoningEffort?: string;
  };
  "run.cancel": { runId: string };
  "approval.resolve": { requestId: string; allowed: boolean };
}

export type CliHostMethod = keyof CliHostMethodParams;

export type CliHostRequest<M extends CliHostMethod = CliHostMethod> = {
  [K in M]: {
    readonly kind: "request";
    readonly id: string;
    readonly method: K;
    readonly params: CliHostMethodParams[K];
  };
}[M];

export type CliHostResponse =
  | { readonly kind: "response"; readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly kind: "response"; readonly id: string; readonly ok: false; readonly error: CliHostError };

export interface CliHostContextCategorySummary {
  readonly category: string;
  readonly tokens: number;
  readonly basis: "estimated-tokens";
  readonly status: "preRequest" | "terminal";
}

export interface CliHostEventPayloads {
  "host.ready": {
    protocolVersion: typeof CLI_HOST_PROTOCOL_VERSION;
    hostVersion: string;
    profileKind: string;
    accessLevel: CliHostAccessLevel;
    memoryMode: "f1-read-only-recall";
  };
  "host.error": CliHostError;
  "run.started": { runId: string; sessionId: string; mode: CliHostConversationMode; modelProfileId?: string };
  "text.delta": { runId: string; delta: string };
  "tool.started": { runId: string; toolCallId: string; toolId: string; toolName: string };
  "tool.finished": { runId: string; toolCallId: string; toolId: string; ok: boolean; summary?: string };
  "approval.requested": {
    requestId: string;
    runId?: string;
    toolId: string;
    toolName: string;
    toolDescription: string;
    risk: string;
    risks?: readonly string[];
    approvalTarget?: string;
    args: Record<string, unknown>;
  };
  "approval.settled": { requestId: string; runId?: string; reason: "answered" | "cancelled" | "unavailable" };
  "status.phase": { runId: string; phase: string; elapsedMs?: number };
  "context.summary": {
    runId: string;
    phase: "preRequest" | "terminal";
    totalTokens: number;
    totalBasis: "measured-tokens" | "estimated-tokens";
    contextWindowTokens: number;
    messageCount: number;
    measured: boolean;
    memoryUse?: {
      readonly facts: number;
      readonly historyMatches: number;
      readonly historyCoverage?: "complete" | "partial";
      readonly historyExcerpted?: true;
    };
    categories: readonly CliHostContextCategorySummary[];
  };
  "run.finished": { runId: string; sessionId: string; assistantTurnId?: string; finalText: string };
  "run.error": { runId: string; sessionId: string; code: string; message: string; category?: string };
}

export type CliHostEventName = keyof CliHostEventPayloads;

export type CliHostEvent<E extends CliHostEventName = CliHostEventName> = {
  readonly kind: "event";
  readonly event: E;
  readonly payload: CliHostEventPayloads[E];
};

export type CliHostOutboundFrame = CliHostResponse | CliHostEvent;

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 256 * 1024;
const MAX_PATH_LENGTH = 4096;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const VALID_LEVELS = new Set<CliHostAccessLevel>(["read-only", "per-action", "full"]);
const VALID_MODES = new Set<CliHostConversationMode>(["chat", "work", "code"]);

const VALID_METHODS = new Set<CliHostMethod>([
  "host.hello",
  "host.shutdown",
  "models.list",
  "permission.get",
  "permission.set",
  "session.list",
  "session.create",
  "session.get",
  "workspace.bind",
  "workspace.clear",
  "run.start",
  "run.cancel",
  "approval.resolve",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function containsForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > 16 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => containsForbiddenKey(item, depth + 1));
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (containsForbiddenKey((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH && !CONTROL_CHAR_RE.test(value);
}

function isOptionalShortString(value: unknown, maxLen: number): boolean {
  return value === undefined || (typeof value === "string" && value.length <= maxLen && !CONTROL_CHAR_RE.test(value));
}

function isValidPathString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_PATH_LENGTH && !CONTROL_CHAR_RE.test(value);
}

function invalid(message: string, id?: string): { ok: false; id?: string; error: CliHostError } {
  return { ok: false, ...(id ? { id } : {}), error: { code: "CLI_HOST_PROTOCOL_INVALID", message } };
}

export type ParseCliHostRequestResult =
  | { readonly ok: true; readonly request: CliHostRequest }
  | { readonly ok: false; readonly id?: string; readonly error: CliHostError };

export function parseCliHostRequestLine(rawLine: string): ParseCliHostRequestResult {
  if (typeof rawLine !== "string" || rawLine.trim().length === 0) {
    return invalid("请求帧不能为空");
  }
  if (Buffer.byteLength(rawLine, "utf8") > MAX_LINE_BYTES) {
    return invalid("请求帧超过大小上限");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return invalid("请求帧不是合法 JSON");
  }

  if (!isPlainRecord(parsed) || containsForbiddenKey(parsed)) {
    return invalid("请求帧对象结构非法");
  }

  const id = isSafeId(parsed.id) ? parsed.id : undefined;
  if (parsed.kind !== "request" || !id) {
    return invalid("请求帧缺少合法的 kind 或 id", id);
  }

  const method = parsed.method;
  if (typeof method !== "string" || !VALID_METHODS.has(method as CliHostMethod)) {
    return invalid(`未知的请求方法: ${String(method)}`, id);
  }

  const params = parsed.params === undefined ? {} : parsed.params;
  if (!isPlainRecord(params)) {
    return invalid("params 必须是对象", id);
  }

  switch (method as CliHostMethod) {
    case "host.hello":
      if (!isOptionalShortString(params.clientName, 128) || !isOptionalShortString(params.clientVersion, 64)) {
        return invalid("host.hello 参数非法", id);
      }
      return { ok: true, request: { kind: "request", id, method: "host.hello", params: params as CliHostMethodParams["host.hello"] } };

    case "host.shutdown":
    case "models.list":
    case "permission.get":
      return { ok: true, request: { kind: "request", id, method: method as "host.shutdown" | "models.list" | "permission.get", params: {} } };

    case "permission.set":
      if (typeof params.level !== "string" || !VALID_LEVELS.has(params.level as CliHostAccessLevel)) {
        return { ok: false, id, error: { code: "CLI_HOST_PERMISSION_INVALID", message: `非法权限档位: ${String(params.level)}` } };
      }
      return { ok: true, request: { kind: "request", id, method: "permission.set", params: { level: params.level as CliHostAccessLevel } } };

    case "session.list":
      if (params.limit !== undefined && (!Number.isInteger(params.limit) || (params.limit as number) < 1 || (params.limit as number) > 200)) {
        return invalid("session.list.limit 必须为 1–200 的整数", id);
      }
      return { ok: true, request: { kind: "request", id, method: "session.list", params: params as CliHostMethodParams["session.list"] } };

    case "session.create":
      if (typeof params.mode !== "string" || !VALID_MODES.has(params.mode as CliHostConversationMode)) {
        return invalid("session.create.mode 必须为 chat/work/code", id);
      }
      if (!isOptionalShortString(params.title, 200)) {
        return invalid("session.create.title 非法", id);
      }
      if (params.workspaceRoot !== undefined && !isValidPathString(params.workspaceRoot)) {
        return invalid("session.create.workspaceRoot 非法", id);
      }
      if (params.modelProfileId !== undefined && !isSafeId(params.modelProfileId)) {
        return invalid("session.create.modelProfileId 非法", id);
      }
      return {
        ok: true,
        request: {
          kind: "request",
          id,
          method: "session.create",
          params: {
            mode: params.mode as CliHostConversationMode,
            ...(params.title !== undefined ? { title: params.title as string } : {}),
            ...(params.workspaceRoot !== undefined ? { workspaceRoot: params.workspaceRoot as string } : {}),
            ...(params.modelProfileId !== undefined ? { modelProfileId: params.modelProfileId as string } : {}),
          },
        },
      };

    case "session.get":
    case "workspace.clear":
      if (!isSafeId(params.sessionId)) {
        return invalid(`${method}.sessionId 非法`, id);
      }
      return { ok: true, request: { kind: "request", id, method: method as "session.get" | "workspace.clear", params: { sessionId: params.sessionId } } };

    case "workspace.bind":
      if (!isSafeId(params.sessionId) || !isValidPathString(params.workspaceRoot)) {
        return invalid("workspace.bind 需要合法的 sessionId 与 workspaceRoot", id);
      }
      return { ok: true, request: { kind: "request", id, method: "workspace.bind", params: { sessionId: params.sessionId, workspaceRoot: params.workspaceRoot } } };

    case "run.start":
      if (!isSafeId(params.sessionId) || typeof params.text !== "string" || params.text.trim().length === 0 || params.text.length > MAX_TEXT_LENGTH) {
        return invalid("run.start 需要合法的 sessionId 与非空 text", id);
      }
      if (params.mode !== undefined && (typeof params.mode !== "string" || !VALID_MODES.has(params.mode as CliHostConversationMode))) {
        return invalid("run.start.mode 必须为 chat/work/code", id);
      }
      if (!isOptionalShortString(params.modelProfileId, 128) || !isOptionalShortString(params.reasoningEffort, 32)) {
        return invalid("run.start 模型或档位参数非法", id);
      }
      return {
        ok: true,
        request: {
          kind: "request",
          id,
          method: "run.start",
          params: {
            sessionId: params.sessionId,
            text: params.text,
            ...(params.mode !== undefined ? { mode: params.mode as CliHostConversationMode } : {}),
            ...(params.modelProfileId !== undefined ? { modelProfileId: params.modelProfileId as string } : {}),
            ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort as string } : {}),
          },
        },
      };

    case "run.cancel":
      if (!isSafeId(params.runId)) {
        return invalid("run.cancel.runId 非法", id);
      }
      return { ok: true, request: { kind: "request", id, method: "run.cancel", params: { runId: params.runId } } };

    case "approval.resolve":
      if (!isSafeId(params.requestId) || typeof params.allowed !== "boolean") {
        return invalid("approval.resolve 需要合法的 requestId 与布尔值 allowed", id);
      }
      return { ok: true, request: { kind: "request", id, method: "approval.resolve", params: { requestId: params.requestId, allowed: params.allowed } } };
  }
}

export function encodeCliHostFrame(frame: CliHostOutboundFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

export function createCliHostOkResponse(id: string, result: unknown): CliHostResponse {
  return { kind: "response", id, ok: true, result };
}

export function createCliHostErrorResponse(id: string, code: CliHostErrorCode, message: string): CliHostResponse {
  return { kind: "response", id, ok: false, error: { code, message } };
}

export function createCliHostEvent<E extends CliHostEventName>(event: E, payload: CliHostEventPayloads[E]): CliHostEvent<E> {
  return { kind: "event", event, payload };
}
