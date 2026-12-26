/**
 * Lightweight OTel GenAI v1.37.0 tracer using Node AsyncLocalStorage.
 *
 * - Nested span tree propagation: session -> turn -> subagent -> llm / tool / compaction
 * - Leaf-only LLM usage/cost accounting (matches turn-meter.ts exactly)
 * - Allowlist-first privacy summary for tool spans
 * - AbortSignal cancellation marks status "cancelled"
 * - Never throws or blocks callers
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { finiteNonNegative, type TurnMeterRates } from "../../../shared/harness-tier";
import {
  isToolExecutionOutcome,
  OTEL_GENAI_ATTRS,
  type ExecutionPrimitive,
  type GenAiOperationName,
  type TelemetryAttributeValue,
  type TelemetrySpanKind,
  type TelemetrySpanStatus,
  type ToolExecutionOutcome,
} from "../../../shared/otel-genai";
import {
  formatArgSummaryJson,
  normalizeRouteTier,
  sanitizeErrorCode,
  sanitizeErrorType,
  sanitizeHostSpanName,
  sanitizeRealTarget,
  sanitizeSafeIdentifier,
  sanitizeToolName,
  telemetryProvider,
  telemetryModel,
  projectSpanName,
  sanitizeSpanAttributes,
  summarizeToolArgsForTelemetry,
} from "./allowlist-summary";
import { buildOtlpExportRequest } from "./otlp-exporter";
import {
  enqueueTelemetrySpan,
  getTelemetryAccountScope,
  getTelemetryCaptureEpoch,
  getTelemetryTraceSpans,
  isTelemetryEnabled,
  type StoredSpanPayload,
} from "./telemetry-store";

interface ActiveSpanContext {
  traceId: string;
  spanId: string;
  sessionId: string | null;
  runId: string | null;
  round: number | null;
  primitive: ExecutionPrimitive;
  accountScope: string;
  captureEpoch: number;
}

const PROTECTED_SPAN_ATTR_KEYS = new Set<string>([
  OTEL_GENAI_ATTRS.operationName,
  OTEL_GENAI_ATTRS.primitive,
  OTEL_GENAI_ATTRS.spanKind,
  OTEL_GENAI_ATTRS.sessionId,
  OTEL_GENAI_ATTRS.runId,
  OTEL_GENAI_ATTRS.argSummary,
]);

const suppressed = new AsyncLocalStorage<boolean>();
const spanStorage = new AsyncLocalStorage<ActiveSpanContext>();

const NS_PER_MS = 1_000_000n;
const MAX_SPAN_NAME_LEN = 96;

function generateHexId(byteLength: number): string {
  const bytes = randomBytes(byteLength);
  // Guarantee non-zero W3C trace/span ID.
  if (bytes.every((b) => b === 0)) bytes[byteLength - 1] = 1;
  return bytes.toString("hex");
}

function nowEpochNano(): { ms: number; nano: string } {
  const ms = Date.now();
  return { ms, nano: (BigInt(ms) * NS_PER_MS).toString() };
}

function endNanoFrom(startNano: string, startMs: number, explicitDurationMs?: number): { endNano: string; durationMs: number } {
  const rawDuration = explicitDurationMs !== undefined && Number.isFinite(explicitDurationMs) && explicitDurationMs >= 0
    ? explicitDurationMs
    : Math.max(0, Date.now() - startMs);
  const deltaNs = BigInt(Math.round(rawDuration * 1_000_000));
  const endNano = (BigInt(startNano) + deltaNs).toString();
  return { endNano, durationMs: rawDuration };
}

function sanitizeSpanName(name: string): string {
  return sanitizeHostSpanName(name || "span", "span");
}

function defaultOperationFor(kind: TelemetrySpanKind): GenAiOperationName {
  if (kind === "llm") return "chat";
  if (kind === "tool") return "execute_tool";
  if (kind === "compaction") return "compaction";
  return "invoke_agent";
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

const isSafeCount = (value: unknown): value is number => finiteNonNegative(value) && Number.isSafeInteger(value);

export interface StartSpanInput {
  name: string;
  kind: TelemetrySpanKind;
  primitive?: ExecutionPrimitive;
  sessionId?: string | null;
  runId?: string | null;
  round?: number | null;
  accountScope?: string;
  traceId?: string;
  parentSpanId?: string | null;
  agentName?: string;
  routeTier?: string;
  attributes?: Record<string, TelemetryAttributeValue | undefined>;
}

export interface TelemetrySpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  setAttribute(key: string, value: TelemetryAttributeValue | undefined): void;
  recordError(error: unknown): void;
  end(options?: { status?: TelemetrySpanStatus; errorType?: string | null; durationMs?: number }): void;
}

const NOOP_HANDLE: TelemetrySpanHandle = {
  traceId: "",
  spanId: "",
  parentSpanId: null,
  setAttribute() {},
  recordError() {},
  end() {},
};

/** Run a private operation without recording any child spans, without toggling other runs. */
export function withTelemetrySuppressed<T>(fn: () => T): T {
  return suppressed.run(true, fn);
}

export function currentTelemetryContext(): ActiveSpanContext | undefined {
  return spanStorage.getStore();
}

export function startSpan(input: StartSpanInput): TelemetrySpanHandle {
  try {
    if (suppressed.getStore() || !isTelemetryEnabled()) return NOOP_HANDLE;
    const parent = spanStorage.getStore();
    const traceId = input.traceId ?? parent?.traceId ?? generateHexId(16);
    const parentSpanId = input.parentSpanId !== undefined ? input.parentSpanId : (parent?.spanId ?? null);
    const spanId = generateHexId(8);
    const primitive = input.primitive ?? parent?.primitive ?? "orchestrator";
    const sessionId = input.sessionId !== undefined ? input.sessionId : (parent?.sessionId ?? null);
    const runId = input.runId !== undefined ? input.runId : (parent?.runId ?? null);
    const round = input.round !== undefined ? input.round : (parent?.round ?? null);
    const accountScope = input.accountScope?.trim() || parent?.accountScope || getTelemetryAccountScope();
    const capturedEpoch = parent?.accountScope === accountScope ? parent.captureEpoch : getTelemetryCaptureEpoch(accountScope);
    const started = nowEpochNano();
    const startPerf = performance.now();
    let ended = false;
    let status: TelemetrySpanStatus = "ok";
    let errorType: string | null = null;

    const attrs: Record<string, unknown> = {
      ...(input.attributes ?? {}),
      [OTEL_GENAI_ATTRS.operationName]: defaultOperationFor(input.kind),
      [OTEL_GENAI_ATTRS.primitive]: primitive,
      [OTEL_GENAI_ATTRS.spanKind]: input.kind,
      ...(sessionId ? { [OTEL_GENAI_ATTRS.sessionId]: sessionId } : {}),
      ...(runId ? { [OTEL_GENAI_ATTRS.runId]: runId } : {}),
      ...(typeof round === "number" && Number.isFinite(round) ? { [OTEL_GENAI_ATTRS.round]: round } : {}),
      ...(input.agentName ? { [OTEL_GENAI_ATTRS.agentName]: sanitizeSafeIdentifier(input.agentName, "agent") } : {}),
    };
    const tier = normalizeRouteTier(input.routeTier);
    if (tier) attrs[OTEL_GENAI_ATTRS.routeTier] = tier;

    const name = sanitizeSpanName(input.name);

    return {
      traceId,
      spanId,
      parentSpanId,
      setAttribute(key, value) {
        if (ended || value === undefined || PROTECTED_SPAN_ATTR_KEYS.has(key)) return;
        attrs[key] = value;
      },
      recordError(error) {
        if (ended) return;
        status = "error";
        errorType = sanitizeErrorType(error);
        attrs[OTEL_GENAI_ATTRS.errorType] = errorType;
      },
      end(options) {
        if (ended) return;
        ended = true;
        try {
          if (options?.status) status = options.status;
          if (options?.errorType !== undefined && options.errorType !== null) {
            errorType = sanitizeErrorType(options.errorType);
            attrs[OTEL_GENAI_ATTRS.errorType] = errorType;
          } else if (status === "cancelled" && !errorType) {
            errorType = "cancelled";
            attrs[OTEL_GENAI_ATTRS.errorType] = errorType;
          }
          const durationMs = options?.durationMs !== undefined && Number.isFinite(options.durationMs)
            ? Math.max(0, options.durationMs)
            : Math.max(0, performance.now() - startPerf);
          const { endNano } = endNanoFrom(started.nano, started.ms, durationMs);
          const cleanAttrs = sanitizeSpanAttributes(attrs);
          const payload: StoredSpanPayload = {
            traceId,
            spanId,
            parentSpanId,
            kind: input.kind,
            primitive,
            name,
            status,
            startTimeUnixNano: started.nano,
            endTimeUnixNano: endNano,
            startedAtMs: started.ms,
            durationMs,
            sessionId: typeof cleanAttrs[OTEL_GENAI_ATTRS.sessionId] === "string" ? (cleanAttrs[OTEL_GENAI_ATTRS.sessionId] as string) : null,
            runId: typeof cleanAttrs[OTEL_GENAI_ATTRS.runId] === "string" ? (cleanAttrs[OTEL_GENAI_ATTRS.runId] as string) : null,
            round: typeof cleanAttrs[OTEL_GENAI_ATTRS.round] === "number" ? (cleanAttrs[OTEL_GENAI_ATTRS.round] as number) : null,
            accountScope,
            attributes: cleanAttrs,
            errorType,
            providerName: null,
            modelName: null,
            toolName: null,
            realTarget: null,
            toolOutcome: null,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheCreationTokens: null,
            costUsd: null,
            costComplete: true,
            ttftMs: null,
            deduplicated: false,
            captureEpoch: capturedEpoch,
          };
          enqueueTelemetrySpan(payload);
        } catch {
          // Never throw from telemetry finalization.
        }
      },
    };
  } catch {
    return NOOP_HANDLE;
  }
}

export interface WithSpanInput extends StartSpanInput {
  signal?: AbortSignal;
}

export function withSpan<T>(
  input: WithSpanInput,
  fn: (span: TelemetrySpanHandle) => T,
): T {
  if (suppressed.getStore() || !isTelemetryEnabled()) {
    return suppressed.run(true, () => fn(NOOP_HANDLE));
  }
  const span = startSpan(input);
  if (span === NOOP_HANDLE) {
    return suppressed.run(true, () => fn(NOOP_HANDLE));
  }
  const parent = spanStorage.getStore();
  const accountScope = input.accountScope?.trim() || parent?.accountScope || getTelemetryAccountScope();
  const ctx: ActiveSpanContext = {
    traceId: span.traceId,
    spanId: span.spanId,
    sessionId: input.sessionId !== undefined ? input.sessionId : (parent?.sessionId ?? null),
    runId: input.runId !== undefined ? input.runId : (parent?.runId ?? null),
    round: input.round !== undefined ? input.round : (parent?.round ?? null),
    primitive: input.primitive ?? parent?.primitive ?? "orchestrator",
    accountScope,
    captureEpoch: parent?.accountScope === accountScope ? parent.captureEpoch : getTelemetryCaptureEpoch(accountScope),
  };

  let settled = false;
  const finishWithError = (error: unknown) => {
    if (settled) return;
    settled = true;
    if (isAbortLike(error, input.signal)) {
      span.end({ status: "cancelled", errorType: "cancelled" });
    } else {
      span.recordError(error);
      span.end({ status: "error" });
    }
  };

  const finishOk = () => {
    if (settled) return;
    settled = true;
    if (input.signal?.aborted) {
      span.end({ status: "cancelled", errorType: "cancelled" });
    } else {
      span.end({ status: "ok" });
    }
  };

  try {
    const result = spanStorage.run(ctx, () => fn(span));
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
      return (result as unknown as Promise<unknown>).then(
        (value) => {
          finishOk();
          return value;
        },
        (error) => {
          finishWithError(error);
          throw error;
        },
      ) as T;
    }
    finishOk();
    return result;
  } catch (error) {
    finishWithError(error);
    throw error;
  }
}

export interface RecordLlmSpanInput {
  name?: string;
  providerName: string;
  model: string;
  primitive?: ExecutionPrimitive;
  kind?: "llm" | "compaction";
  operationName?: "chat" | "compaction";
  cacheAccounting?: "separate" | "included";
  usage?: {
    input?: number;
    output?: number;
    cachedInput?: number;
    cacheCreation?: number;
  };
  rates?: TurnMeterRates;
  durationMs: number;
  ttftMs?: number;
  status?: TelemetrySpanStatus;
  errorType?: string | null;
  error?: unknown;
  sessionId?: string | null;
  runId?: string | null;
  round?: number | null;
  accountScope?: string;
  traceId?: string;
  parentSpanId?: string | null;
  startedAtMs?: number;
  routeTier?: string;
}

/**
 * Records a leaf LLM span. ONLY leaf LLM spans carry token usage and cost.
 * Cache normalization matches `turn-meter.ts`:
 * - `"separate"` (Anthropic): totalInput = input + cacheRead + cacheCreation; uncached = input
 * - `"included"` (OpenAI/default): totalInput = input; uncached = input - cacheRead
 */
export function recordLlmSpan(input: RecordLlmSpanInput): TelemetrySpanHandle | null {
  try {
    if (suppressed.getStore() || !isTelemetryEnabled()) return null;
    const parent = spanStorage.getStore();
    const traceId = input.traceId ?? parent?.traceId ?? generateHexId(16);
    const parentSpanId = input.parentSpanId !== undefined ? input.parentSpanId : (parent?.spanId ?? null);
    const spanId = generateHexId(8);
    const primitive = input.primitive ?? parent?.primitive ?? "orchestrator";
    const sessionId = input.sessionId !== undefined ? input.sessionId : (parent?.sessionId ?? null);
    const runId = input.runId !== undefined ? input.runId : (parent?.runId ?? null);
    const round = input.round !== undefined ? input.round : (parent?.round ?? null);
    const accountScope = input.accountScope?.trim() || parent?.accountScope || getTelemetryAccountScope();
    const capturedEpoch = parent?.accountScope === accountScope ? parent.captureEpoch : getTelemetryCaptureEpoch(accountScope);
    const durationMs = Number.isFinite(input.durationMs) && input.durationMs >= 0 ? input.durationMs : 0;
    const startMs = input.startedAtMs !== undefined && Number.isFinite(input.startedAtMs)
      ? Math.floor(input.startedAtMs)
      : Math.max(0, Math.floor(Date.now() - durationMs));
    const startNano = (BigInt(startMs) * NS_PER_MS).toString();
    const { endNano } = endNanoFrom(startNano, startMs, durationMs);

    const safeProvider = telemetryProvider(input.providerName);
    const safeModel = telemetryModel(input.model);
    const operationName: GenAiOperationName = input.operationName ?? (input.kind === "compaction" ? "compaction" : "chat");

    const usage = input.usage;
    const hasCoreUsage = Boolean(usage && isSafeCount(usage.input) && isSafeCount(usage.output));
    const separate = (input.cacheAccounting ?? "included") === "separate";
    const rawInput = hasCoreUsage ? usage!.input! : null;
    const outputTokens = hasCoreUsage ? usage!.output! : null;
    const cacheReadRaw = usage?.cachedInput;
    const cacheWriteRaw = usage?.cacheCreation;
    const cacheReadTokens = isSafeCount(cacheReadRaw) && rawInput !== null && (separate || cacheReadRaw <= rawInput) ? cacheReadRaw : null;
    const cacheCreationTokens = isSafeCount(cacheWriteRaw) ? cacheWriteRaw : null;

    let totalInputTokens: number | null = null;
    let costUsd: number | null = null;
    let costComplete = false;

    if (hasCoreUsage && rawInput !== null && outputTokens !== null) {
      totalInputTokens = separate
        ? rawInput + (cacheReadTokens ?? 0) + (cacheCreationTokens ?? 0)
        : rawInput;

      const validCacheRead = cacheReadRaw === undefined || (isSafeCount(cacheReadRaw) && cacheReadRaw <= totalInputTokens);
      const validCacheWrite = cacheWriteRaw === undefined || isSafeCount(cacheWriteRaw);
      const uncached = separate ? rawInput : totalInputTokens - (cacheReadTokens ?? 0);
      const rates = input.rates;

      if (
        rates
        && validCacheRead
        && validCacheWrite
        && uncached >= 0
        && (!(cacheReadTokens && cacheReadTokens > 0) || rates.cacheRead !== undefined)
        && (!(cacheCreationTokens && cacheCreationTokens > 0) || rates.cacheWrite !== undefined)
      ) {
        const computed = (
          uncached * rates.input
          + outputTokens * rates.output
          + (cacheReadTokens ?? 0) * (rates.cacheRead ?? 0)
          + (cacheCreationTokens ?? 0) * (rates.cacheWrite ?? 0)
        ) / 1_000_000;
        if (Number.isFinite(computed) && computed >= 0) {
          costUsd = Number(computed.toPrecision(10));
          costComplete = true;
        }
      }
    }

    const ttftMs = input.ttftMs !== undefined && Number.isFinite(input.ttftMs) && input.ttftMs >= 0
      ? input.ttftMs
      : null;

    let status: TelemetrySpanStatus = input.status ?? "ok";
    let errorType: string | null = null;
    if (input.error !== undefined) {
      if (isAbortLike(input.error)) {
        status = "cancelled";
        errorType = "cancelled";
      } else {
        status = "error";
        errorType = sanitizeErrorType(input.error);
      }
    } else if (input.errorType) {
      errorType = sanitizeErrorType(input.errorType);
    } else if (status === "cancelled") {
      errorType = "cancelled";
    }

    const rawAttrs: Record<string, unknown> = {
      [OTEL_GENAI_ATTRS.providerName]: safeProvider,
      [OTEL_GENAI_ATTRS.operationName]: operationName,
      [OTEL_GENAI_ATTRS.requestModel]: safeModel,
      [OTEL_GENAI_ATTRS.primitive]: primitive,
      [OTEL_GENAI_ATTRS.spanKind]: "llm",
      ...(sessionId ? { [OTEL_GENAI_ATTRS.sessionId]: sessionId } : {}),
      ...(runId ? { [OTEL_GENAI_ATTRS.runId]: runId } : {}),
      ...(typeof round === "number" && Number.isFinite(round) ? { [OTEL_GENAI_ATTRS.round]: round } : {}),
      ...(totalInputTokens !== null ? { [OTEL_GENAI_ATTRS.usageInputTokens]: totalInputTokens } : {}),
      ...(outputTokens !== null ? { [OTEL_GENAI_ATTRS.usageOutputTokens]: outputTokens } : {}),
      ...(cacheReadTokens !== null ? { [OTEL_GENAI_ATTRS.usageCacheReadInputTokens]: cacheReadTokens } : {}),
      ...(cacheCreationTokens !== null ? { [OTEL_GENAI_ATTRS.usageCacheCreationInputTokens]: cacheCreationTokens } : {}),
      ...(costUsd !== null ? { [OTEL_GENAI_ATTRS.costUsd]: costUsd } : {}),
      ...(ttftMs !== null ? { [OTEL_GENAI_ATTRS.ttftMs]: ttftMs } : {}),
      ...(errorType ? { [OTEL_GENAI_ATTRS.errorType]: errorType } : {}),
    };
    const tier = normalizeRouteTier(input.routeTier);
    if (tier) rawAttrs[OTEL_GENAI_ATTRS.routeTier] = tier;

    const cleanAttrs = sanitizeSpanAttributes(rawAttrs);
    const name = projectSpanName(input.name ?? "", `${operationName} ${safeModel}`);

    const payload: StoredSpanPayload = {
      traceId,
      spanId,
      parentSpanId,
      // Always stored with leaf kind "llm" so dashboard/cost aggregation counts it once
      // even when operationName === "compaction".
      kind: "llm",
      primitive,
      name,
      status,
      startTimeUnixNano: startNano,
      endTimeUnixNano: endNano,
      startedAtMs: startMs,
      durationMs,
      sessionId: typeof cleanAttrs[OTEL_GENAI_ATTRS.sessionId] === "string" ? (cleanAttrs[OTEL_GENAI_ATTRS.sessionId] as string) : null,
      runId: typeof cleanAttrs[OTEL_GENAI_ATTRS.runId] === "string" ? (cleanAttrs[OTEL_GENAI_ATTRS.runId] as string) : null,
      round: typeof cleanAttrs[OTEL_GENAI_ATTRS.round] === "number" ? (cleanAttrs[OTEL_GENAI_ATTRS.round] as number) : null,
      accountScope,
      attributes: cleanAttrs,
      errorType,
      providerName: safeProvider,
      modelName: safeModel,
      toolName: null,
      realTarget: null,
      toolOutcome: null,
      inputTokens: totalInputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      costUsd,
      costComplete,
      ttftMs,
      deduplicated: false,
      captureEpoch: capturedEpoch,
    };

    enqueueTelemetrySpan(payload);
    return {
      traceId,
      spanId,
      parentSpanId,
      setAttribute() {},
      recordError() {},
      end() {},
    };
  } catch {
    return null;
  }
}

export interface RecordToolSpanInput {
  toolName: string;
  toolCallId?: string;
  realTarget?: string;
  outcome: ToolExecutionOutcome;
  durationMs: number;
  rawArgs?: unknown;
  routeTier?: string;
  errorCode?: string | null;
  error?: unknown;
  cancelled?: boolean;
  deduplicated?: boolean;
  recoveryReplay?: boolean;
  primitive?: ExecutionPrimitive;
  sessionId?: string | null;
  runId?: string | null;
  round?: number | null;
  accountScope?: string;
  traceId?: string;
  parentSpanId?: string | null;
  startedAtMs?: number;
}

/**
 * Records a tool execution span using strict allowlist-first arg summarization.
 * Skips immediately when `deduplicated === true` or `recoveryReplay === true`.
 */
export function recordToolSpan(input: RecordToolSpanInput): TelemetrySpanHandle | null {
  try {
    if (suppressed.getStore() || !isTelemetryEnabled()) return null;
    if (input.deduplicated === true || input.recoveryReplay === true) return null;

    const parent = spanStorage.getStore();
    const traceId = input.traceId ?? parent?.traceId ?? generateHexId(16);
    const parentSpanId = input.parentSpanId !== undefined ? input.parentSpanId : (parent?.spanId ?? null);
    const spanId = generateHexId(8);
    const primitive = input.primitive ?? parent?.primitive ?? "orchestrator";
    const sessionId = input.sessionId !== undefined ? input.sessionId : (parent?.sessionId ?? null);
    const runId = input.runId !== undefined ? input.runId : (parent?.runId ?? null);
    const round = input.round !== undefined ? input.round : (parent?.round ?? null);
    const accountScope = input.accountScope?.trim() || parent?.accountScope || getTelemetryAccountScope();
    const durationMs = Number.isFinite(input.durationMs) && input.durationMs >= 0 ? input.durationMs : 0;
    const startMs = input.startedAtMs !== undefined && Number.isFinite(input.startedAtMs)
      ? Math.floor(input.startedAtMs)
      : Math.max(0, Math.floor(Date.now() - durationMs));
    const startNano = (BigInt(startMs) * NS_PER_MS).toString();
    const { endNano } = endNanoFrom(startNano, startMs, durationMs);

    const safeToolName = sanitizeToolName(input.toolName);
    const safeRealTarget = sanitizeRealTarget(input.realTarget, safeToolName);
    const safeOutcome: ToolExecutionOutcome = isToolExecutionOutcome(input.outcome) ? input.outcome : "unknown";
    const safeErrorCode = input.errorCode
      ? sanitizeErrorCode(input.errorCode) ?? sanitizeErrorType(input.errorCode)
      : (input.error !== undefined ? sanitizeErrorType(input.error) : undefined);

    const summary = summarizeToolArgsForTelemetry(safeToolName, input.rawArgs, {
      routeTier: input.routeTier,
      errorCode: safeErrorCode,
    });
    const argSummaryJson = formatArgSummaryJson(summary);

    let status: TelemetrySpanStatus = "ok";
    let errorType: string | null = null;
    if (input.cancelled) {
      status = "cancelled";
      errorType = "cancelled";
    } else if (safeOutcome === "failure") {
      status = "error";
      errorType = safeErrorCode ?? "tool_failure";
    } else if (safeOutcome === "unknown") {
      status = "error";
      errorType = safeErrorCode ?? "unknown_outcome";
    } else if (safeErrorCode && safeOutcome === "not_executed") {
      errorType = safeErrorCode;
    }

    const rawAttrs: Record<string, unknown> = {
      [OTEL_GENAI_ATTRS.operationName]: "execute_tool",
      [OTEL_GENAI_ATTRS.toolName]: safeToolName,
      [OTEL_GENAI_ATTRS.primitive]: primitive,
      [OTEL_GENAI_ATTRS.spanKind]: "tool",
      [OTEL_GENAI_ATTRS.toolOutcome]: safeOutcome,
      [OTEL_GENAI_ATTRS.toolRealTarget]: safeRealTarget,
      [OTEL_GENAI_ATTRS.argSummary]: argSummaryJson,
      ...(summary.routeTier ? { [OTEL_GENAI_ATTRS.routeTier]: summary.routeTier } : {}),
      ...(sessionId ? { [OTEL_GENAI_ATTRS.sessionId]: sessionId } : {}),
      ...(runId ? { [OTEL_GENAI_ATTRS.runId]: runId } : {}),
      ...(typeof round === "number" && Number.isFinite(round) ? { [OTEL_GENAI_ATTRS.round]: round } : {}),
      ...(errorType ? { [OTEL_GENAI_ATTRS.errorType]: errorType } : {}),
    };

    const cleanAttrs = sanitizeSpanAttributes(rawAttrs);
    const name = sanitizeSpanName(`execute_tool ${safeRealTarget}`);

    const payload: StoredSpanPayload = {
      traceId,
      spanId,
      parentSpanId,
      kind: "tool",
      primitive,
      name,
      status,
      startTimeUnixNano: startNano,
      endTimeUnixNano: endNano,
      startedAtMs: startMs,
      durationMs,
      sessionId: typeof cleanAttrs[OTEL_GENAI_ATTRS.sessionId] === "string" ? (cleanAttrs[OTEL_GENAI_ATTRS.sessionId] as string) : null,
      runId: typeof cleanAttrs[OTEL_GENAI_ATTRS.runId] === "string" ? (cleanAttrs[OTEL_GENAI_ATTRS.runId] as string) : null,
      round: typeof cleanAttrs[OTEL_GENAI_ATTRS.round] === "number" ? (cleanAttrs[OTEL_GENAI_ATTRS.round] as number) : null,
      accountScope,
      attributes: cleanAttrs,
      errorType,
      providerName: null,
      modelName: null,
      toolName: safeToolName,
      realTarget: safeRealTarget,
      toolOutcome: safeOutcome,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      costUsd: null,
      costComplete: true,
      ttftMs: null,
      deduplicated: false,
      captureEpoch: parent?.accountScope === accountScope ? parent.captureEpoch : getTelemetryCaptureEpoch(accountScope),
    };

    enqueueTelemetrySpan(payload);
    return {
      traceId,
      spanId,
      parentSpanId,
      setAttribute() {},
      recordError() {},
      end() {},
    };
  } catch {
    return null;
  }
}

/** Exports a single trace strictly scoped by `accountScope` as official OTLP/JSON (zero network). */
export async function exportTraceToOtlpJson(
  traceId: string,
  accountScope?: string,
): Promise<string | null> {
  const spans = await getTelemetryTraceSpans(traceId, accountScope);
  if (spans.length === 0) return null;
  const request = buildOtlpExportRequest(spans);
  return JSON.stringify(request, null, 2);
}
