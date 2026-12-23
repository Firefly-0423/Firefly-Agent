/**
 * Allowlist-first privacy summarizer and secondary secret-sentinel redactor.
 *
 * Guarantees that raw shell commands, full file paths, free text, user/model
 * messages, memory/document contents, screenshots/base64 blobs, and unknown
 * keys never enter telemetry storage or OTLP exports.
 */

import path from "node:path";
import {
  isExecutionPrimitive,
  isTelemetrySpanKind,
  isToolExecutionOutcome,
  OTEL_GENAI_ATTRS,
  type TelemetryArgSizeBucket,
  type TelemetryArgSummary,
  type TelemetryAttributeValue,
  type TelemetryLineCountBucket,
  type TelemetryRouteTier,
} from "../../../shared/otel-genai";

const ALLOWED_ATTR_KEYS = new Set<string>(Object.values(OTEL_GENAI_ATTRS));

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|token|authorization)\s*[:=]\s*["']?[^\s"'&,;}{]+["']?/gi,
  /:\/\/[^/\s:@]+:[^/\s@]+@/g,
  /data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=\s]{16,}/gi,
];

const WINDOWS_PATH_RE = /[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n\s]+\\)*[^\\/:*?"<>|\r\n\s]*/g;
const POSIX_PATH_RE = /(?:^|[\s"'(=])(\/(?:Users|home|tmp|var|etc|opt|root|proc|private|mnt|Volumes)\/[^\s"'<>|]+)/g;
const BASE64_BLOB_RE = /[A-Za-z0-9+/=_-]{80,}/g;

const SAFE_ENUM_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/;
const SAFE_EXT_RE = /^\.[a-zA-Z0-9]{1,10}$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,47}$/;
const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9_.:/-]{1,96}$/;
const SAFE_SPAN_NAME_RE = /^[a-zA-Z0-9_.:/\- ]{1,96}$/;

const ALLOWED_OPERATION_NAMES = new Set(["chat", "execute_tool", "invoke_agent", "compaction"]);
const ALLOWED_SIZE_BUCKETS = new Set<TelemetryArgSizeBucket>(["0B", "<=1KB", "<=16KB", ">16KB"]);
const ALLOWED_LINE_BUCKETS = new Set<TelemetryLineCountBucket>(["0", "<=50", "<=200", ">200"]);
const SAFE_INTEGER_ATTR_KEYS = new Set<string>([
  OTEL_GENAI_ATTRS.usageInputTokens,
  OTEL_GENAI_ATTRS.usageOutputTokens,
  OTEL_GENAI_ATTRS.usageCacheReadInputTokens,
  OTEL_GENAI_ATTRS.usageCacheCreationInputTokens,
  OTEL_GENAI_ATTRS.round,
]);
const SAFE_NONNEG_NUMBER_ATTR_KEYS = new Set<string>([
  OTEL_GENAI_ATTRS.costUsd,
  OTEL_GENAI_ATTRS.ttftMs,
]);
const SAFE_IDENTIFIER_ATTR_KEYS = new Set<string>([
  OTEL_GENAI_ATTRS.agentName,
  OTEL_GENAI_ATTRS.sessionId,
  OTEL_GENAI_ATTRS.runId,
]);

const PATH_FIELD_NAMES = new Set([
  "path",
  "filepath",
  "file_path",
  "targetpath",
  "target_path",
  "sourcepath",
  "source_path",
  "destpath",
  "dest_path",
  "cwd",
  "dir",
  "directory",
  "filename",
  "file",
  "root",
  "workdir",
]);

const KNOWN_SAFE_ENUM_VALUES = new Set([
  // modes
  "foreground", "background", "chat", "work", "code", "learn", "read", "write",
  "search", "grep", "glob", "list", "replace", "patch", "append", "create",
  "delete", "overwrite", "auto", "manual", "strict", "relaxed", "json", "text",
  "markdown", "html", "diff", "summary", "full", "head", "tail", "range",
  // actions
  "click", "double_click", "right_click", "move", "drag", "type", "key", "hotkey",
  "wheel", "scroll", "observe", "screenshot", "select_window", "focus", "finish",
  "open", "close", "navigate", "snapshot", "eval", "wait", "hover", "press",
  "fill", "select", "upload", "download", "start", "stop", "status", "query",
  "get", "set", "run", "exec", "execute", "invoke", "cancel", "retry", "check",
  "verify", "inspect", "index", "refresh", "reset", "clear", "export", "import",
  // verificationType
  "pixel", "uia", "dom", "hash", "exit_code", "schema", "none", "structural",
  "visual", "semantic", "receipt", "offline", "deterministic",
  // operations
  "invoke_agent", "execute_tool", "compaction", "add", "update", "remove",
  "rename", "copy", "stat", "exists", "mkdir", "rmdir", "ls", "find",
]);

const MAX_ATTR_STRING_LEN = 256;
const MAX_ARG_SUMMARY_LEN = 512;
const MAX_MEASURE_DEPTH = 4;

/** Secondary defense: scrubs known secret sentinels, credentials, data URIs, and paths. */
export function redactSecrets(input: string): string {
  if (!input) return "";
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  out = out.replace(WINDOWS_PATH_RE, "[PATH]");
  out = out.replace(POSIX_PATH_RE, (full, p: string) => full.replace(p, "[PATH]"));
  out = out.replace(BASE64_BLOB_RE, "[REDACTED_BLOB]");
  return out;
}

export function hasSecretSentinel(input: string): boolean {
  if (!input) return false;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(input)) return true;
  }
  BASE64_BLOB_RE.lastIndex = 0;
  if (BASE64_BLOB_RE.test(input)) return true;
  return false;
}

function sizeBucketOf(bytes: number): TelemetryArgSizeBucket {
  if (bytes <= 0) return "0B";
  if (bytes <= 1024) return "<=1KB";
  if (bytes <= 16_384) return "<=16KB";
  return ">16KB";
}

function lineCountBucketOf(lines: number): TelemetryLineCountBucket {
  if (lines <= 0) return "0";
  if (lines <= 50) return "<=50";
  if (lines <= 200) return "<=200";
  return ">200";
}

function measureArgs(value: unknown, depth: number): { bytes: number; lines: number; sawString: boolean } {
  if (value === null || value === undefined) return { bytes: 0, lines: 0, sawString: false };
  if (typeof value === "string") {
    const bytes = Buffer.byteLength(value, "utf8");
    let lines = value.length > 0 ? 1 : 0;
    for (let i = 0; i < value.length; i++) {
      if (value.charCodeAt(i) === 10) lines++;
    }
    return { bytes, lines, sawString: true };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { bytes: String(value).length, lines: 0, sawString: false };
  }
  if (depth >= MAX_MEASURE_DEPTH) return { bytes: 0, lines: 0, sawString: false };
  if (Array.isArray(value)) {
    let bytes = 2;
    let lines = 0;
    let sawString = false;
    const limit = Math.min(value.length, 64);
    for (let i = 0; i < limit; i++) {
      const m = measureArgs(value[i], depth + 1);
      bytes += m.bytes;
      lines += m.lines;
      if (m.sawString) sawString = true;
    }
    return { bytes, lines, sawString };
  }
  if (typeof value === "object") {
    let bytes = 2;
    let lines = 0;
    let sawString = false;
    const entries = Object.entries(value as Record<string, unknown>);
    const limit = Math.min(entries.length, 64);
    for (let i = 0; i < limit; i++) {
      const [k, v] = entries[i]!;
      bytes += Buffer.byteLength(k, "utf8") + 2;
      const m = measureArgs(v, depth + 1);
      bytes += m.bytes;
      lines += m.lines;
      if (m.sawString) sawString = true;
    }
    return { bytes, lines, sawString };
  }
  return { bytes: 0, lines: 0, sawString: false };
}

function safeEnumToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!SAFE_ENUM_RE.test(trimmed)) return undefined;
  if (hasSecretSentinel(trimmed)) return undefined;
  if (!KNOWN_SAFE_ENUM_VALUES.has(trimmed.toLowerCase())) return undefined;
  return trimmed.toLowerCase();
}

export function normalizeRouteTier(value: unknown): TelemetryRouteTier | undefined {
  if (typeof value !== "string") return undefined;
  const upper = value.trim().toUpperCase();
  if (upper === "L1" || upper.startsWith("L1_")) return "L1";
  if (upper === "L2" || upper.startsWith("L2_")) return "L2";
  if (upper === "L3" || upper.startsWith("L3_")) return "L3";
  if (upper === "L4" || upper.startsWith("L4_")) return "L4";
  return undefined;
}

export function sanitizeErrorCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!SAFE_ERROR_CODE_RE.test(trimmed)) return undefined;
  if (hasSecretSentinel(trimmed)) return undefined;
  return trimmed;
}

export function sanitizeErrorType(error: unknown): string {
  if (typeof error === "string") {
    const code = sanitizeErrorCode(error);
    return code ?? "error";
  }
  if (error && typeof error === "object") {
    const candidate = error as { code?: unknown; name?: unknown };
    const code = sanitizeErrorCode(candidate.code);
    if (code) return code;
    const name = sanitizeErrorCode(candidate.name);
    if (name && name !== "Error") return name;
  }
  return "error";
}

export function sanitizeSafeIdentifier(value: unknown, fallback = "unknown"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_IDENTIFIER_RE.test(trimmed)) return fallback;
  if (hasSecretSentinel(trimmed)) return fallback;
  if (/^[A-Za-z]:\\/.test(trimmed) || trimmed.startsWith("/")) return fallback;
  return trimmed;
}

// Endpoints and aliases in user profiles may contain tenant names.
const PROVIDERS = new Set(["openai", "anthropic", "google", "google-genai", "ollama", "deepseek", "openrouter"]);
const MODELS = new Set(["gpt-5", "gpt-4o", "claude-opus-4", "claude-sonnet-4", "deepseek-chat", "deepseek-reasoner"]);

export function telemetryProvider(value: unknown): string {
  return typeof value === "string" && PROVIDERS.has(value.toLowerCase()) ? value.toLowerCase() : "unknown";
}

export function telemetryModel(value: unknown): string {
  return typeof value === "string" && MODELS.has(value) ? value : "unknown";
}

const HOST_TOOLS = new Set([
  "mcp_search_tools", "mcp_load_schema",
  "ask_user", "update_todo", "delegate_agent", "confirm_uncertain_effect",
  "load_artifact", "read_tool_result", "enter_plan_mode", "write_plan", "pop_quiz",
  "read_file", "write_file", "read_image", "list_dir", "search_code", "search_text", "run_shell",
  "apply_patch", "str_replace", "ast_grep_replace", "ast_grep_search", "browser_workspace", "lsp",
  "git_commit", "git_diff", "git_init", "git_log", "git_push", "git_revert", "git_status", "git_switch_branch",
  "music_control", "music_get_playback_status",
  "web_search", "fetch_url", "download_file", "read_image_url", "run_verification",
  "computer_use_desktop", "desktop_control", "mcp_call", "install_mcp", "weather", "shell_job",
]);

export function sanitizeToolName(value: unknown): string {
  return typeof value === "string" && HOST_TOOLS.has(value) ? value : "unknown_tool";
}

export function sanitizeRealTarget(value: unknown, fallbackToolName: string): string {
  if ((fallbackToolName === "desktop_control" || fallbackToolName === "computer_use_desktop") && typeof value === "string" &&
      /^desktop_control:(foreground|background|readonly|unknown):(observe|select_window|click|double_click|right_click|type|key|scroll|move|drag|wheel|finish|apply_private_click|screenshot|unknown)$/.test(value)) {
    return value;
  }
  return sanitizeToolName(fallbackToolName);
}

function safePathExt(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1024) return undefined;
  // Extract extension only — never retain directory or filename stem.
  const base = path.win32.basename(path.posix.basename(trimmed));
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return undefined;
  const ext = base.slice(dotIdx).toLowerCase();
  if (!SAFE_EXT_RE.test(ext)) return undefined;
  return ext;
}

/**
 * Projects raw tool arguments strictly onto allowlisted non-sensitive metadata.
 * Unknown keys, free text, commands, paths, prompts, and blobs are never retained.
 */
export function summarizeToolArgsForTelemetry(
  _toolName: string,
  rawArgs: unknown,
  extras?: { routeTier?: unknown; errorCode?: unknown },
): TelemetryArgSummary {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    const measured = measureArgs(rawArgs, 0);
    const summary: TelemetryArgSummary = {
      argKeysCount: 0,
      sizeBucket: sizeBucketOf(measured.bytes),
    };
    if (measured.sawString) summary.lineCountBucket = lineCountBucketOf(measured.lines);
    const tier = normalizeRouteTier(extras?.routeTier);
    if (tier) summary.routeTier = tier;
    const errCode = sanitizeErrorCode(extras?.errorCode);
    if (errCode) summary.errorCode = errCode;
    return summary;
  }

  const record = rawArgs as Record<string, unknown>;
  const keys = Object.keys(record);
  const measured = measureArgs(record, 0);

  const summary: TelemetryArgSummary = {
    argKeysCount: keys.length,
    sizeBucket: sizeBucketOf(measured.bytes),
  };
  if (measured.sawString) {
    summary.lineCountBucket = lineCountBucketOf(measured.lines);
  }

  const mode = safeEnumToken(record.mode);
  if (mode) summary.mode = mode;

  const action = safeEnumToken(record.action);
  if (action) summary.action = action;

  const verificationType = safeEnumToken(record.verificationType ?? record.verification_type);
  if (verificationType) summary.verificationType = verificationType;

  const operation = safeEnumToken(record.operation ?? record.op);
  if (operation) summary.operation = operation;

  if (typeof record.dryRun === "boolean") summary.dryRun = record.dryRun;
  else if (typeof record.dry_run === "boolean") summary.dryRun = record.dry_run;

  if (typeof record.recursive === "boolean") summary.recursive = record.recursive;

  if (typeof record.caseSensitive === "boolean") summary.caseSensitive = record.caseSensitive;
  else if (typeof record.case_sensitive === "boolean") summary.caseSensitive = record.case_sensitive;

  let foundPath = false;
  let foundExt: string | undefined;
  for (const key of keys) {
    if (PATH_FIELD_NAMES.has(key.toLowerCase())) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) {
        foundPath = true;
        if (!foundExt) foundExt = safePathExt(value);
      }
    }
  }
  if (foundPath) {
    summary.hasPath = true;
    if (foundExt) summary.pathExt = foundExt;
  }

  const routeTier = normalizeRouteTier(extras?.routeTier);
  if (routeTier) summary.routeTier = routeTier;

  const errorCode = sanitizeErrorCode(extras?.errorCode);
  if (errorCode) summary.errorCode = errorCode;

  return summary;
}

export function formatArgSummaryJson(summary: TelemetryArgSummary): string {
  const json = JSON.stringify(summary);
  if (json.length <= MAX_ARG_SUMMARY_LEN) return json;
  return json.slice(0, MAX_ARG_SUMMARY_LEN);
}

const HOST_SPANS = new Set([
  "firefly.session", "firefly.turn.chat", "firefly.turn.work", "firefly.turn.code", "gen_ai.chat",
  "compaction.summarizer", "compaction.responses_native", "compaction.summarize_history",
  "compaction.desktop_conversation", "compaction.summarize_for_profile",
  "subagent.researcher", "subagent.coder", "subagent.desktop_operator", "subagent.independent_reviewer",
]);

// Rebuild legacy display names instead of trusting the old, interpolated model/tool name.
export function projectSpanName(name: string, fallback = "span"): string {
  if (HOST_SPANS.has(name)) return name;
  if (name.startsWith("desktop_operator.")) {
    const target = "desktop_control:unknown:" + name.slice("desktop_operator.".length);
    if (sanitizeRealTarget(target, "computer_use_desktop") === target) return name;
  }
  if (name.startsWith("execute_tool ")) {
    const target = name.slice("execute_tool ".length);
    const tool = target.startsWith("desktop_control:") ? "computer_use_desktop" : sanitizeToolName(target);
    return "execute_tool " + sanitizeRealTarget(target, tool);
  }
  if (name.startsWith("chat ")) return "chat " + telemetryModel(name.slice(5));
  return fallback;
}

export function sanitizeHostSpanName(value: unknown, fallback = "span"): string {
  if (typeof value !== "string") return fallback;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed || collapsed.length > 96) return fallback;
  if (hasSecretSentinel(collapsed)) return fallback;
  if (/[A-Za-z]:\\/.test(collapsed) || /(?:^|\s)\/(?:Users|home|tmp|var|etc|opt|root|proc|private|mnt|Volumes)\//.test(collapsed)) {
    return fallback;
  }
  if (!SAFE_SPAN_NAME_RE.test(collapsed)) return fallback;
  return collapsed;
}

function sanitizeStrictIdentifierValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 96 || !SAFE_IDENTIFIER_RE.test(trimmed)) return undefined;
  if (hasSecretSentinel(trimmed)) return undefined;
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("/")) return undefined;
  return trimmed;
}

function sanitizeArgSummaryJson(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_ARG_SUMMARY_LEN) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const raw = parsed as Record<string, unknown>;
  const argKeysCount = raw.argKeysCount;
  const sizeBucket = raw.sizeBucket;
  if (typeof argKeysCount !== "number" || !Number.isSafeInteger(argKeysCount) || argKeysCount < 0) return undefined;
  if (typeof sizeBucket !== "string" || !ALLOWED_SIZE_BUCKETS.has(sizeBucket as TelemetryArgSizeBucket)) return undefined;

  const clean: TelemetryArgSummary = {
    argKeysCount,
    sizeBucket: sizeBucket as TelemetryArgSizeBucket,
  };
  if (typeof raw.lineCountBucket === "string" && ALLOWED_LINE_BUCKETS.has(raw.lineCountBucket as TelemetryLineCountBucket)) {
    clean.lineCountBucket = raw.lineCountBucket as TelemetryLineCountBucket;
  }
  const mode = safeEnumToken(raw.mode);
  if (mode) clean.mode = mode;
  const action = safeEnumToken(raw.action);
  if (action) clean.action = action;
  const verificationType = safeEnumToken(raw.verificationType);
  if (verificationType) clean.verificationType = verificationType;
  const operation = safeEnumToken(raw.operation);
  if (operation) clean.operation = operation;
  if (typeof raw.dryRun === "boolean") clean.dryRun = raw.dryRun;
  if (typeof raw.recursive === "boolean") clean.recursive = raw.recursive;
  if (typeof raw.caseSensitive === "boolean") clean.caseSensitive = raw.caseSensitive;
  if (typeof raw.hasPath === "boolean") clean.hasPath = raw.hasPath;
  if (typeof raw.pathExt === "string" && SAFE_EXT_RE.test(raw.pathExt)) clean.pathExt = raw.pathExt.toLowerCase();
  const routeTier = normalizeRouteTier(raw.routeTier);
  if (routeTier) clean.routeTier = routeTier;
  const errorCode = sanitizeErrorCode(raw.errorCode);
  if (errorCode) clean.errorCode = errorCode;

  const json = JSON.stringify(clean);
  if (json.length > MAX_ARG_SUMMARY_LEN) return undefined;
  return json;
}

/**
 * Filters span attributes strictly to host-approved OTel GenAI v1.37.0 + Firefly
 * keys AND validates each value against its per-key host schema (never keeping free text).
 */
export function sanitizeSpanAttributes(
  raw: Record<string, unknown> | undefined,
): Record<string, TelemetryAttributeValue> {
  const result: Record<string, TelemetryAttributeValue> = {};
  if (!raw) return result;

  for (const [key, value] of Object.entries(raw)) {
    // Explicitly block deprecated gen_ai.system and any non-allowlisted key.
    if (key === "gen_ai.system" || !ALLOWED_ATTR_KEYS.has(key)) continue;
    if (value === undefined || value === null) continue;

    if (SAFE_INTEGER_ATTR_KEYS.has(key)) {
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        result[key] = value;
      }
      continue;
    }
    if (SAFE_NONNEG_NUMBER_ATTR_KEYS.has(key)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        result[key] = value;
      }
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.operationName) {
      if (typeof value === "string" && ALLOWED_OPERATION_NAMES.has(value)) result[key] = value;
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.primitive) {
      if (isExecutionPrimitive(value)) result[key] = value;
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.spanKind) {
      if (isTelemetrySpanKind(value)) result[key] = value;
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.toolOutcome) {
      if (isToolExecutionOutcome(value)) result[key] = value;
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.routeTier) {
      const tier = normalizeRouteTier(value);
      if (tier) result[key] = tier;
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.errorType) {
      const code = sanitizeErrorCode(value);
      if (code) result[key] = code;
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.providerName) {
      result[key] = telemetryProvider(value);
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.requestModel) {
      result[key] = telemetryModel(value);
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.toolName) {
      if (value === sanitizeToolName(value)) result[key] = value;
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.toolRealTarget) {
      const tool = raw[OTEL_GENAI_ATTRS.primitive] === "desktop_operator" ? "desktop_control" : sanitizeToolName(raw[OTEL_GENAI_ATTRS.toolName]);
      if (value === sanitizeRealTarget(value, tool)) result[key] = value;
      continue;
    }
    if (key === OTEL_GENAI_ATTRS.argSummary) {
      const cleanSummary = sanitizeArgSummaryJson(value);
      if (cleanSummary) result[key] = cleanSummary;
      continue;
    }
    if (SAFE_IDENTIFIER_ATTR_KEYS.has(key)) {
      const safe = sanitizeStrictIdentifierValue(value);
      if (safe) result[key] = safe;
      continue;
    }
  }
  return result;
}
