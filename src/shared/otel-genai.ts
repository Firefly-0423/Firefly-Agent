/**
 * OTel GenAI v1.37.0 observability contract shared across Main, Preload, and Renderer.
 * Zero Node.js imports — safe for renderer bundles.
 */

export const OTEL_GENAI_SCHEMA_URL = "https://opentelemetry.io/schemas/1.37.0" as const;
export const OTEL_GENAI_SCOPE_NAME = "firefly.agent.telemetry" as const;
export const OTEL_GENAI_SCOPE_VERSION = "1.0.0" as const;

export const OTEL_GENAI_ATTRS = {
  // Standard OTel GenAI v1.37.0 attributes (gen_ai.provider.name — NEVER deprecated gen_ai.system)
  providerName: "gen_ai.provider.name",
  operationName: "gen_ai.operation.name",
  requestModel: "gen_ai.request.model",
  usageInputTokens: "gen_ai.usage.input_tokens",
  usageOutputTokens: "gen_ai.usage.output_tokens",
  usageCacheReadInputTokens: "gen_ai.usage.cache_read.input_tokens",
  usageCacheCreationInputTokens: "gen_ai.usage.cache_creation.input_tokens",
  toolName: "gen_ai.tool.name",
  toolCallId: "gen_ai.tool.call.id",
  agentName: "gen_ai.agent.name",
  errorType: "error.type",
  // Firefly extension attributes
  primitive: "firefly.primitive",
  spanKind: "firefly.span_kind",
  sessionId: "firefly.session_id",
  runId: "firefly.run_id",
  round: "firefly.round",
  toolOutcome: "firefly.tool.outcome",
  toolRealTarget: "firefly.tool.real_target",
  routeTier: "firefly.route_tier",
  costUsd: "firefly.cost_usd",
  ttftMs: "firefly.ttft_ms",
  argSummary: "firefly.arg_summary",
} as const;

export const EXECUTION_PRIMITIVES = [
  "orchestrator",
  "researcher",
  "coder",
  "desktop_operator",
  "independent_reviewer",
  "compaction",
] as const;
export type ExecutionPrimitive = (typeof EXECUTION_PRIMITIVES)[number];

export const TELEMETRY_SPAN_KINDS = [
  "session",
  "turn",
  "subagent",
  "llm",
  "tool",
  "compaction",
] as const;
export type TelemetrySpanKind = (typeof TELEMETRY_SPAN_KINDS)[number];

export const TELEMETRY_SPAN_STATUSES = ["ok", "error", "cancelled"] as const;
export type TelemetrySpanStatus = (typeof TELEMETRY_SPAN_STATUSES)[number];

export const TOOL_EXECUTION_OUTCOMES = [
  "success",
  "failure",
  "unknown",
  "not_executed",
] as const;
export type ToolExecutionOutcome = (typeof TOOL_EXECUTION_OUTCOMES)[number];

export type GenAiOperationName = "invoke_agent" | "chat" | "execute_tool" | "compaction";

export type TelemetryAttributeValue = string | number | boolean;

export interface ToolHealthRow {
  toolName: string;
  realTarget: string;
  executedCount: number;
  successCount: number;
  failureCount: number;
  unknownCount: number;
  notExecutedCount: number;
  successRate: number | null;
  lowSample: boolean;
  alert: boolean;
}

export interface PrimitiveUsageRow {
  primitive: ExecutionPrimitive;
  spanCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  usageComplete?: boolean;
  costUsd: number | null;
  costComplete: boolean;
}

export interface LatencyStageStats {
  stage: TelemetrySpanKind | "ttft";
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface TelemetryDashboardSnapshot {
  days: number;
  generatedAt: number;
  enabled: boolean;
  unavailable?: boolean;
  cacheHitRate: number | null;
  cacheReadTokens: number;
  cacheTotalInputTokens: number;
  toolHealth: ToolHealthRow[];
  primitiveUsage: PrimitiveUsageRow[];
  latency: LatencyStageStats[];
  totalCostUsd: number | null;
  costComplete: boolean;
  droppedSpans: number;
  queueDepth: number;
  retainedSpans: number;
}

export interface TelemetryTraceSummary {
  traceId: string;
  rootSpanId: string;
  sessionId: string | null;
  runId: string | null;
  name: string;
  status: TelemetrySpanStatus;
  startedAtMs: number;
  durationMs: number;
  spanCount: number;
  failedSpanCount: number;
  totalTokens: number;
  usageComplete?: boolean;
  costUsd: number | null;
  primitive: ExecutionPrimitive;
}

export interface TelemetrySpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  kind: TelemetrySpanKind;
  primitive: ExecutionPrimitive;
  name: string;
  status: TelemetrySpanStatus;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  sessionId: string | null;
  runId: string | null;
  round: number | null;
  accountScope: string;
  attributes: Record<string, TelemetryAttributeValue>;
  errorType: string | null;
}

export interface TelemetryTraceTreeNode extends TelemetrySpanRecord {
  children: TelemetryTraceTreeNode[];
}

export interface TelemetryTracePage {
  items: TelemetryTraceSummary[];
  total: number;
  page: number;
  pageSize: number;
}

export interface TelemetryHealthSnapshot {
  enabled: boolean;
  initialized: boolean;
  droppedSpans: number;
  queueDepth: number;
  retainedSpans: number;
  lastError: string | null;
}

export type TelemetryArgSizeBucket = "0B" | "<=1KB" | "<=16KB" | ">16KB";
export type TelemetryLineCountBucket = "0" | "<=50" | "<=200" | ">200";
export type TelemetryRouteTier = "L1" | "L2" | "L3" | "L4";

export interface TelemetryArgSummary {
  argKeysCount: number;
  sizeBucket: TelemetryArgSizeBucket;
  lineCountBucket?: TelemetryLineCountBucket;
  mode?: string;
  action?: string;
  verificationType?: string;
  operation?: string;
  dryRun?: boolean;
  recursive?: boolean;
  caseSensitive?: boolean;
  hasPath?: boolean;
  pathExt?: string;
  routeTier?: TelemetryRouteTier;
  errorCode?: string;
}

export const TOOL_HEALTH_LOW_SAMPLE_THRESHOLD = 5;
export const TOOL_HEALTH_ALERT_THRESHOLD = 0.95;

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

export function isExecutionPrimitive(value: unknown): value is ExecutionPrimitive {
  return typeof value === "string" && (EXECUTION_PRIMITIVES as readonly string[]).includes(value);
}

export function isTelemetrySpanKind(value: unknown): value is TelemetrySpanKind {
  return typeof value === "string" && (TELEMETRY_SPAN_KINDS as readonly string[]).includes(value);
}

export function isTelemetrySpanStatus(value: unknown): value is TelemetrySpanStatus {
  return typeof value === "string" && (TELEMETRY_SPAN_STATUSES as readonly string[]).includes(value);
}

export function isToolExecutionOutcome(value: unknown): value is ToolExecutionOutcome {
  return typeof value === "string" && (TOOL_EXECUTION_OUTCOMES as readonly string[]).includes(value);
}

export function isValidTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID_RE.test(value) && value !== ZERO_TRACE_ID;
}

export function isValidSpanId(value: unknown): value is string {
  return typeof value === "string" && SPAN_ID_RE.test(value) && value !== ZERO_SPAN_ID;
}

export function computeToolHealthMetrics(counts: {
  successCount: number;
  failureCount: number;
  unknownCount: number;
}): {
  executedCount: number;
  successRate: number | null;
  lowSample: boolean;
  alert: boolean;
} {
  const executedCount = counts.successCount + counts.failureCount + counts.unknownCount;
  if (executedCount <= 0) {
    return { executedCount: 0, successRate: null, lowSample: false, alert: false };
  }
  const successRate = counts.successCount / executedCount;
  return {
    executedCount,
    successRate,
    lowSample: executedCount < TOOL_HEALTH_LOW_SAMPLE_THRESHOLD,
    alert: successRate < TOOL_HEALTH_ALERT_THRESHOLD,
  };
}

export function computePercentile(sortedValues: readonly number[], percentile: number): number | null {
  const n = sortedValues.length;
  if (n === 0) return null;
  const clamped = Math.max(0, Math.min(100, percentile));
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((clamped / 100) * n) - 1));
  const value = sortedValues[idx];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
