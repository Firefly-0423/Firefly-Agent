/**
 * Dedicated SQLite telemetry writer running inside a Node worker_threads Worker.
 *
 * Self-contained (zero relative runtime imports, erasable TS syntax only) so it
 * executes cleanly both after `tsc` compilation (.js in Electron/Node) and directly
 * under Node 24+/26 type-stripping (.ts in Vitest).
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import type {
  ExecutionPrimitive,
  LatencyStageStats,
  PrimitiveUsageRow,
  TelemetryAttributeValue,
  TelemetrySpanKind,
  TelemetrySpanRecord,
  TelemetrySpanStatus,
  TelemetryTracePage,
  TelemetryTraceSummary,
  TelemetryTraceTreeNode,
  ToolHealthRow,
} from "../../../shared/otel-genai";

if (isMainThread || !parentPort) {
  throw new Error("TELEMETRY_WORKER_REQUIRED");
}

interface WorkerInitData {
  dbPath: string;
  accountScope?: string;
  retentionDays: number;
  maxRetainedSpans: number;
  pruneEveryWrites: number;
}

interface StoredSpanInput {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  kind: TelemetrySpanKind;
  primitive: ExecutionPrimitive;
  name: string;
  status: TelemetrySpanStatus;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  startedAtMs: number;
  durationMs: number;
  sessionId: string | null;
  runId: string | null;
  round: number | null;
  accountScope: string;
  attributes: Record<string, TelemetryAttributeValue>;
  errorType: string | null;
  providerName: string | null;
  modelName: string | null;
  toolName: string | null;
  realTarget: string | null;
  toolOutcome: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  costUsd: number | null;
  costComplete: boolean;
  ttftMs: number | null;
  deduplicated: boolean;
}

const PRIMITIVES: readonly ExecutionPrimitive[] = [
  "orchestrator",
  "researcher",
  "coder",
  "desktop_operator",
  "independent_reviewer",
  "compaction",
];

const LATENCY_STAGES: readonly (TelemetrySpanKind | "ttft")[] = [
  "session",
  "turn",
  "subagent",
  "llm",
  "tool",
  "compaction",
  "ttft",
];

const init = workerData as WorkerInitData;
const port = parentPort;
const dbPath = init.dbPath;
const retentionDays = Math.max(1, Math.floor(init.retentionDays || 14));
const maxRetainedSpans = Math.max(10, Math.floor(init.maxRetainedSpans || 50_000));
const pruneEveryWrites = Math.max(1, Math.floor(init.pruneEveryWrites || 100));

const ALLOWED_KINDS = new Set<string>(["session", "turn", "subagent", "llm", "tool", "compaction"]);
const ALLOWED_PRIMITIVES = new Set<string>(PRIMITIVES);
const ALLOWED_STATUSES = new Set<string>(["ok", "error", "cancelled"]);
const ALLOWED_OUTCOMES = new Set<string>(["success", "failure", "unknown", "not_executed"]);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS telemetry_meta (
  account_scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_scope, key)
);
CREATE TABLE IF NOT EXISTS telemetry_spans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL UNIQUE,
  parent_span_id TEXT,
  kind TEXT NOT NULL,
  primitive TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  start_time_unix_nano TEXT NOT NULL,
  end_time_unix_nano TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  duration_ms REAL NOT NULL,
  session_id TEXT,
  run_id TEXT,
  round INTEGER,
  account_scope TEXT NOT NULL,
  attributes_json TEXT NOT NULL,
  error_type TEXT,
  provider_name TEXT,
  model_name TEXT,
  tool_name TEXT,
  real_target TEXT,
  tool_outcome TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  cost_usd REAL,
  cost_complete INTEGER NOT NULL DEFAULT 1,
  ttft_ms REAL,
  deduplicated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tel_scope_started ON telemetry_spans(account_scope, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_tel_trace ON telemetry_spans(account_scope, trace_id);
CREATE INDEX IF NOT EXISTS idx_tel_run ON telemetry_spans(account_scope, run_id);
CREATE INDEX IF NOT EXISTS idx_tel_session ON telemetry_spans(account_scope, session_id);
CREATE INDEX IF NOT EXISTS idx_tel_kind_started ON telemetry_spans(account_scope, kind, started_at_ms DESC);
`;

function quarantineCorruptDb(targetPath: string): void {
  const stamp = Date.now();
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = targetPath + suffix;
    try {
      if (fs.existsSync(file)) {
        fs.renameSync(file, `${targetPath}.corrupt.${stamp}${suffix}`);
      }
    } catch {
      // Best-effort quarantine; opening fresh DB below will surface real failure if unwritable.
    }
  }
}

function openTelemetryDatabase(targetPath: string): { db: DatabaseSync; recoveredFromCorruption: boolean } {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let recovered = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    let candidate: DatabaseSync | null = null;
    try {
      candidate = new DatabaseSync(targetPath);
      candidate.exec("PRAGMA journal_mode = WAL;");
      candidate.exec("PRAGMA synchronous = NORMAL;");
      candidate.exec("PRAGMA busy_timeout = 3000;");
      candidate.exec("PRAGMA temp_store = MEMORY;");
      const check = candidate.prepare("PRAGMA quick_check(1);").get() as Record<string, unknown> | undefined;
      const firstVal = check ? Object.values(check)[0] : "ok";
      if (firstVal !== "ok") {
        throw new Error(`TELEMETRY_DB_CORRUPT:${String(firstVal)}`);
      }
      // Best-effort WAL recovery fold after unclean exit.
      try {
        candidate.exec("PRAGMA wal_checkpoint(PASSIVE);");
      } catch {
        // Non-fatal if another reader holds a snapshot.
      }
      candidate.exec(SCHEMA_SQL);
      return { db: candidate, recoveredFromCorruption: recovered };
    } catch {
      try {
        candidate?.close();
      } catch {
        // Ignore close error on corrupt handle.
      }
      if (attempt === 0) {
        quarantineCorruptDb(targetPath);
        recovered = true;
      } else {
        throw new Error("TELEMETRY_DB_OPEN_FAILED");
      }
    }
  }
  throw new Error("TELEMETRY_DB_OPEN_FAILED");
}

const opened = openTelemetryDatabase(dbPath);
const db = opened.db;

const insertStmt = db.prepare(`
INSERT OR IGNORE INTO telemetry_spans (
  trace_id, span_id, parent_span_id, kind, primitive, name, status,
  start_time_unix_nano, end_time_unix_nano, started_at_ms, duration_ms,
  session_id, run_id, round, account_scope, attributes_json, error_type,
  provider_name, model_name, tool_name, real_target, tool_outcome,
  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
  cost_usd, cost_complete, ttft_ms, deduplicated
) VALUES (
  ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?,
  ?, ?, ?, ?,
  ?, ?, ?, ?
)
`);

const countAllStmt = db.prepare("SELECT COUNT(*) AS cnt FROM telemetry_spans;");
const countByScopeStmt = db.prepare("SELECT COUNT(*) AS cnt FROM telemetry_spans WHERE account_scope = ?;");
const deleteExpiredStmt = db.prepare("DELETE FROM telemetry_spans WHERE started_at_ms < ?;");
const deleteOverflowStmt = db.prepare(`
DELETE FROM telemetry_spans
WHERE id IN (
  SELECT id FROM telemetry_spans
  ORDER BY started_at_ms ASC, id ASC
  LIMIT ?
);
`);
const clearScopeStmt = db.prepare("DELETE FROM telemetry_spans WHERE account_scope = ?;");
const getMetaStmt = db.prepare("SELECT value FROM telemetry_meta WHERE account_scope = ? AND key = ?;");
const setMetaStmt = db.prepare(`
INSERT INTO telemetry_meta (account_scope, key, value, updated_at_ms)
VALUES (?, ?, ?, ?)
ON CONFLICT(account_scope, key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms;
`);

function readPersistedEnabled(accountScope: string): boolean | null {
  try {
    const row = getMetaStmt.get(accountScope, "enabled") as { value?: unknown } | undefined;
    if (row?.value === "0") return false;
    if (row?.value === "1") return true;
    return null;
  } catch {
    return null;
  }
}

function writePersistedEnabled(accountScope: string, next: boolean): { enabled: boolean } {
  setMetaStmt.run(accountScope, "enabled", next ? "1" : "0", Date.now());
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  } catch {
    // Non-fatal checkpoint.
  }
  return { enabled: next };
}

let writesSincePrune = 0;
let closing = false;

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function percentile(sorted: readonly number[], p: number): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
  const value = sorted[idx];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function getRetainedCount(accountScope?: string): number {
  const row = accountScope
    ? countByScopeStmt.get(accountScope)
    : countAllStmt.get();
  const cnt = row?.cnt;
  if (typeof cnt === "bigint") return Number(cnt);
  return typeof cnt === "number" && Number.isFinite(cnt) ? cnt : 0;
}

function pruneRetention(nowMs = Date.now(), overrideMax?: number, overrideDays?: number): { deleted: number; retainedSpans: number } {
  const days = Math.max(1, Math.floor(overrideDays ?? retentionDays));
  const cap = Math.max(10, Math.floor(overrideMax ?? maxRetainedSpans));
  const cutoff = nowMs - days * 86_400_000;
  let deleted = 0;
  const expiredRes = deleteExpiredStmt.run(cutoff);
  deleted += Number(expiredRes.changes);
  const current = getRetainedCount();
  if (current > cap) {
    const excess = current - cap;
    const overflowRes = deleteOverflowStmt.run(excess);
    deleted += Number(overflowRes.changes);
  }
  return { deleted, retainedSpans: getRetainedCount() };
}

function insertBatch(spans: readonly StoredSpanInput[]): { inserted: number; retainedSpans: number } {
  if (spans.length === 0) {
    return { inserted: 0, retainedSpans: getRetainedCount() };
  }
  let inserted = 0;
  db.exec("BEGIN IMMEDIATE;");
  try {
    for (const span of spans) {
      if (
        !ALLOWED_KINDS.has(span.kind)
        || !ALLOWED_PRIMITIVES.has(span.primitive)
        || !ALLOWED_STATUSES.has(span.status)
        || (span.toolOutcome !== null && !ALLOWED_OUTCOMES.has(span.toolOutcome))
      ) {
        continue;
      }
      let attrsJson = "{}";
      try {
        attrsJson = JSON.stringify(span.attributes ?? {});
      } catch {
        attrsJson = "{}";
      }
      const res = insertStmt.run(
        span.traceId,
        span.spanId,
        span.parentSpanId,
        span.kind,
        span.primitive,
        span.name,
        span.status,
        span.startTimeUnixNano,
        span.endTimeUnixNano,
        span.startedAtMs,
        span.durationMs,
        span.sessionId,
        span.runId,
        span.round,
        span.accountScope,
        attrsJson,
        span.errorType,
        span.providerName,
        span.modelName,
        span.toolName,
        span.realTarget,
        span.toolOutcome,
        span.inputTokens,
        span.outputTokens,
        span.cacheReadTokens,
        span.cacheCreationTokens,
        span.costUsd,
        span.costComplete ? 1 : 0,
        span.ttftMs,
        span.deduplicated ? 1 : 0,
      );
      inserted += Number(res.changes);
    }
    db.exec("COMMIT;");
  } catch (error) {
    try {
      if (db.isTransaction) db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  }

  writesSincePrune += spans.length;
  if (writesSincePrune >= pruneEveryWrites) {
    writesSincePrune = 0;
    const pruned = pruneRetention();
    return { inserted, retainedSpans: pruned.retainedSpans };
  }
  return { inserted, retainedSpans: getRetainedCount() };
}

function parseAttributesSafe(raw: unknown): Record<string, TelemetryAttributeValue> | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const clean: Record<string, TelemetryAttributeValue> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k === "gen_ai.system") continue;
      if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return null;
  }
}

function rowToSpanRecord(row: Record<string, unknown>): TelemetrySpanRecord | null {
  const attrs = parseAttributesSafe(row.attributes_json);
  if (!attrs) return null;
  const traceId = strOrNull(row.trace_id);
  const spanId = strOrNull(row.span_id);
  if (!traceId || !spanId) return null;
  return {
    traceId,
    spanId,
    parentSpanId: strOrNull(row.parent_span_id),
    kind: (strOrNull(row.kind) ?? "turn") as TelemetrySpanKind,
    primitive: (strOrNull(row.primitive) ?? "orchestrator") as ExecutionPrimitive,
    name: strOrNull(row.name) ?? "span",
    status: (strOrNull(row.status) ?? "ok") as TelemetrySpanStatus,
    startTimeUnixNano: strOrNull(row.start_time_unix_nano) ?? "0",
    endTimeUnixNano: strOrNull(row.end_time_unix_nano) ?? "0",
    durationMs: numOrNull(row.duration_ms) ?? 0,
    sessionId: strOrNull(row.session_id),
    runId: strOrNull(row.run_id),
    round: numOrNull(row.round),
    accountScope: strOrNull(row.account_scope) ?? "default",
    attributes: attrs,
    errorType: strOrNull(row.error_type),
  };
}

function queryDashboard(params: { days: number; accountScope: string; sinceMs: number }) {
  const rows = db.prepare(`
    SELECT
      kind, primitive, duration_ms, tool_name, real_target, tool_outcome,
      input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
      cost_usd, cost_complete, ttft_ms, deduplicated
    FROM telemetry_spans
    WHERE account_scope = ? AND started_at_ms >= ?
  `).all(params.accountScope, params.sinceMs);

  let cacheReadTokens = 0;
  let cacheTotalInputTokens = 0;
  let totalCostSum = 0;
  let totalCostComplete = true;
  let anyLlmWithCostCheck = false;

  const toolBuckets = new Map<string, {
    toolName: string;
    realTarget: string;
    successCount: number;
    failureCount: number;
    unknownCount: number;
    notExecutedCount: number;
  }>();

  const primitiveBuckets = new Map<ExecutionPrimitive, {
    primitive: ExecutionPrimitive;
    spanCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    usageComplete: boolean;
    costSum: number;
    costComplete: boolean;
    hasLlm: boolean;
  }>();
  for (const p of PRIMITIVES) {
    primitiveBuckets.set(p, {
      primitive: p,
      spanCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      usageComplete: true,
      costSum: 0,
      costComplete: true,
      hasLlm: false,
    });
  }

  const stageDurations = new Map<TelemetrySpanKind | "ttft", number[]>();
  for (const stage of LATENCY_STAGES) {
    stageDurations.set(stage, []);
  }

  for (const row of rows) {
    const kind = strOrNull(row.kind) as TelemetrySpanKind | null;
    const primitiveRaw = strOrNull(row.primitive) as ExecutionPrimitive | null;
    const primitive: ExecutionPrimitive = primitiveRaw && primitiveBuckets.has(primitiveRaw) ? primitiveRaw : "orchestrator";
    const durationMs = numOrNull(row.duration_ms);
    if (kind && stageDurations.has(kind) && durationMs !== null && durationMs >= 0) {
      stageDurations.get(kind)!.push(durationMs);
    }

    // Leaf-only LLM aggregation for tokens, cache hit rate, cost, and TTFT.
    if (kind === "llm") {
      anyLlmWithCostCheck = true;
      const bucket = primitiveBuckets.get(primitive)!;
      bucket.spanCount += 1;
      bucket.hasLlm = true;

      const inputTokens = numOrNull(row.input_tokens);
      const outputTokens = numOrNull(row.output_tokens);
      const rawCacheRead = numOrNull(row.cache_read_tokens);
      const cacheRead = rawCacheRead !== null && inputTokens !== null && rawCacheRead >= 0 && rawCacheRead <= inputTokens
        ? rawCacheRead : null;
      const cacheCreation = numOrNull(row.cache_creation_tokens);

      if (inputTokens === null || outputTokens === null) bucket.usageComplete = false;
      if (inputTokens !== null && inputTokens >= 0) bucket.inputTokens += inputTokens;
      if (outputTokens !== null && outputTokens >= 0) bucket.outputTokens += outputTokens;
      if (cacheRead !== null && cacheRead >= 0) bucket.cacheReadTokens += cacheRead;
      if (cacheCreation !== null && cacheCreation >= 0) bucket.cacheCreationTokens += cacheCreation;

      if (cacheRead !== null && inputTokens !== null && inputTokens > 0) {
        cacheReadTokens += cacheRead;
        cacheTotalInputTokens += inputTokens;
      }

      const costUsd = numOrNull(row.cost_usd);
      const rowCostComplete = Number(row.cost_complete) === 1 && costUsd !== null;
      if (rowCostComplete) {
        bucket.costSum += costUsd!;
        totalCostSum += costUsd!;
      } else {
        bucket.costComplete = false;
        totalCostComplete = false;
      }

      const ttftMs = numOrNull(row.ttft_ms);
      if (ttftMs !== null && ttftMs >= 0) {
        stageDurations.get("ttft")!.push(ttftMs);
      }
    }

    // Tool health: skip deduplicated rows and missing/invalid outcomes; separate not_executed from denominator.
    if (kind === "tool" && Number(row.deduplicated) === 0) {
      const outcome = strOrNull(row.tool_outcome);
      if (!outcome || !ALLOWED_OUTCOMES.has(outcome)) continue;
      const toolName = strOrNull(row.tool_name) ?? "unknown";
      const realTarget = strOrNull(row.real_target) ?? toolName;
      const key = `${toolName}\0${realTarget}`;
      let tb = toolBuckets.get(key);
      if (!tb) {
        tb = { toolName, realTarget, successCount: 0, failureCount: 0, unknownCount: 0, notExecutedCount: 0 };
        toolBuckets.set(key, tb);
      }
      if (outcome === "success") tb.successCount += 1;
      else if (outcome === "failure") tb.failureCount += 1;
      else if (outcome === "not_executed") tb.notExecutedCount += 1;
      else if (outcome === "unknown") tb.unknownCount += 1;
    }
  }

  const toolHealth: ToolHealthRow[] = [];
  for (const tb of toolBuckets.values()) {
    const executedCount = tb.successCount + tb.failureCount + tb.unknownCount;
    const successRate = executedCount > 0 ? tb.successCount / executedCount : null;
    const lowSample = executedCount > 0 && executedCount < 5;
    const alert = executedCount > 0 && successRate !== null && successRate < 0.95;
    toolHealth.push({
      toolName: tb.toolName,
      realTarget: tb.realTarget,
      executedCount,
      successCount: tb.successCount,
      failureCount: tb.failureCount,
      unknownCount: tb.unknownCount,
      notExecutedCount: tb.notExecutedCount,
      successRate,
      lowSample,
      alert,
    });
  }
  toolHealth.sort((a, b) => {
    if (a.alert !== b.alert) return a.alert ? -1 : 1;
    if (a.executedCount === 0 && b.executedCount === 0) return b.notExecutedCount - a.notExecutedCount;
    if (a.executedCount === 0) return 1;
    if (b.executedCount === 0) return -1;
    if ((a.successRate ?? 1) !== (b.successRate ?? 1)) return (a.successRate ?? 1) - (b.successRate ?? 1);
    return b.executedCount - a.executedCount;
  });

  const primitiveUsage: PrimitiveUsageRow[] = PRIMITIVES.map((p) => {
    const b = primitiveBuckets.get(p)!;
    const costUsd = b.hasLlm && b.costComplete ? Number(b.costSum.toPrecision(10)) : null;
    return {
      primitive: p,
      spanCount: b.spanCount,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      cacheReadTokens: b.cacheReadTokens,
      cacheCreationTokens: b.cacheCreationTokens,
      usageComplete: b.usageComplete,
      totalTokens: b.inputTokens + b.outputTokens,
      costUsd,
      costComplete: b.hasLlm ? b.costComplete : true,
    };
  });

  const latency: LatencyStageStats[] = LATENCY_STAGES.map((stage) => {
    const list = stageDurations.get(stage)!;
    list.sort((a, b) => a - b);
    return {
      stage,
      count: list.length,
      p50Ms: percentile(list, 50),
      p95Ms: percentile(list, 95),
    };
  });

  const cacheHitRate = cacheTotalInputTokens > 0 ? cacheReadTokens / cacheTotalInputTokens : null;
  const totalCostUsd = anyLlmWithCostCheck && totalCostComplete ? Number(totalCostSum.toPrecision(10)) : null;

  return {
    days: params.days,
    generatedAt: Date.now(),
    cacheHitRate,
    cacheReadTokens,
    cacheTotalInputTokens,
    toolHealth,
    primitiveUsage,
    latency,
    totalCostUsd,
    costComplete: anyLlmWithCostCheck ? totalCostComplete : true,
    retainedSpans: getRetainedCount(params.accountScope),
  };
}

function listTraces(params: {
  page: number;
  pageSize: number;
  failedOnly?: boolean;
  runId?: string;
  sessionId?: string;
  accountScope: string;
}): TelemetryTracePage {
  const page = Math.max(1, Math.floor(params.page || 1));
  const pageSize = Math.max(1, Math.min(100, Math.floor(params.pageSize || 20)));
  const where: string[] = ["account_scope = ?"];
  const args: Array<string | number> = [params.accountScope];
  if (params.runId) {
    where.push("run_id = ?");
    args.push(params.runId);
  }
  if (params.sessionId) {
    where.push("session_id = ?");
    args.push(params.sessionId);
  }

  const filter = where.join(" AND ");
  // Apply the failure predicate to whole traces, retaining successful siblings.
  const qualifying = `
    FROM telemetry_spans WHERE ${filter}
    GROUP BY trace_id
    ${params.failedOnly ? "HAVING MAX(status = 'error') = 1" : ""}
  `;
  const count = db.prepare(`SELECT COUNT(*) AS total FROM (SELECT trace_id ${qualifying})`).get(...args);
  const total = Number(count?.total ?? 0);
  const offset = (page - 1) * pageSize;
  if (offset >= total) return { items: [], total, page, pageSize };

  const sql = `
    WITH selected AS (
      SELECT trace_id, COALESCE(MIN(started_at_ms) FILTER (WHERE parent_span_id IS NULL), MIN(started_at_ms)) AS start
      ${qualifying}
      ORDER BY start DESC, trace_id ASC
      LIMIT ? OFFSET ?
    )
    SELECT
      trace_id, span_id, parent_span_id, kind, primitive, name, status,
      started_at_ms, duration_ms, session_id, run_id,
      input_tokens, output_tokens, cost_usd, cost_complete
    FROM telemetry_spans JOIN selected USING (trace_id)
    WHERE ${filter}
    ORDER BY selected.start DESC, trace_id ASC, started_at_ms ASC, id ASC
  `;
  const rows = db.prepare(sql).iterate(...args, pageSize, offset, ...args);

  const grouped = new Map<string, {
    traceId: string;
    rootSpanId: string;
    hasRoot: boolean;
    sessionId: string | null;
    runId: string | null;
    name: string;
    status: TelemetrySpanStatus;
    startedAtMs: number;
    durationMs: number;
    spanCount: number;
    failedSpanCount: number;
    totalTokens: number;
    usageComplete: boolean;
    costSum: number;
    costComplete: boolean;
    hasLlm: boolean;
    primitive: ExecutionPrimitive;
  }>();

  for (const row of rows) {
    const traceId = strOrNull(row.trace_id);
    const spanId = strOrNull(row.span_id);
    if (!traceId || !spanId) continue;
    const parentSpanId = strOrNull(row.parent_span_id);
    const status = (strOrNull(row.status) ?? "ok") as TelemetrySpanStatus;
    const startedAtMs = numOrNull(row.started_at_ms) ?? 0;
    const durationMs = numOrNull(row.duration_ms) ?? 0;
    const kind = strOrNull(row.kind) ?? "turn";
    const primitive = (strOrNull(row.primitive) ?? "orchestrator") as ExecutionPrimitive;
    const name = strOrNull(row.name) ?? "span";
    const sessionId = strOrNull(row.session_id);
    const runId = strOrNull(row.run_id);

    let g = grouped.get(traceId);
    if (!g) {
      g = {
        traceId,
        rootSpanId: spanId,
        hasRoot: parentSpanId === null,
        sessionId,
        runId,
        name,
        status,
        startedAtMs,
        durationMs,
        spanCount: 0,
        failedSpanCount: 0,
        totalTokens: 0,
        usageComplete: true,
        costSum: 0,
        costComplete: true,
        hasLlm: false,
        primitive,
      };
      grouped.set(traceId, g);
    } else if (!g.hasRoot && parentSpanId === null) {
      g.rootSpanId = spanId;
      g.hasRoot = true;
      g.name = name;
      g.status = status;
      g.startedAtMs = startedAtMs;
      g.durationMs = durationMs;
      g.primitive = primitive;
      g.sessionId = sessionId ?? g.sessionId;
      g.runId = runId ?? g.runId;
    }

    if (startedAtMs < g.startedAtMs) g.startedAtMs = startedAtMs;
    if (!g.hasRoot && durationMs > g.durationMs) g.durationMs = durationMs;
    g.sessionId = g.sessionId ?? sessionId;
    g.runId = g.runId ?? runId;
    g.spanCount += 1;
    if (status === "error") g.failedSpanCount += 1;

    if (kind === "llm") {
      g.hasLlm = true;
      if (numOrNull(row.input_tokens) === null || numOrNull(row.output_tokens) === null) g.usageComplete = false;
      g.totalTokens += (numOrNull(row.input_tokens) ?? 0) + (numOrNull(row.output_tokens) ?? 0);
      const costUsd = numOrNull(row.cost_usd);
      if (Number(row.cost_complete) === 1 && costUsd !== null) {
        g.costSum += costUsd;
      } else {
        g.costComplete = false;
      }
    }
  }

  const items: TelemetryTraceSummary[] = [];
  for (const g of grouped.values()) {
    items.push({
      traceId: g.traceId,
      rootSpanId: g.rootSpanId,
      sessionId: g.sessionId,
      runId: g.runId,
      name: g.name,
      status: g.status,
      startedAtMs: g.startedAtMs,
      durationMs: g.durationMs,
      spanCount: g.spanCount,
      failedSpanCount: g.failedSpanCount,
      usageComplete: g.usageComplete,
      totalTokens: g.totalTokens,
      costUsd: g.hasLlm && g.costComplete ? Number(g.costSum.toPrecision(10)) : null,
      primitive: g.primitive,
    });
  }

  return { items, total, page, pageSize };
}

function getTraceSpans(params: { traceId: string; accountScope: string }): TelemetrySpanRecord[] {
  const rows = db.prepare(`
    SELECT
      trace_id, span_id, parent_span_id, kind, primitive, name, status,
      start_time_unix_nano, end_time_unix_nano, duration_ms,
      session_id, run_id, round, account_scope, attributes_json, error_type
    FROM telemetry_spans
    WHERE account_scope = ? AND trace_id = ?
    ORDER BY start_time_unix_nano ASC, id ASC
  `).all(params.accountScope, params.traceId);

  const records: TelemetrySpanRecord[] = [];
  for (const row of rows) {
    const rec = rowToSpanRecord(row);
    if (rec) records.push(rec);
  }
  return records;
}

function getTraceTree(params: { traceId: string; accountScope: string }): TelemetryTraceTreeNode[] | null {
  const records = getTraceSpans(params);
  if (records.length === 0) return null;
  const byId = new Map<string, TelemetryTraceTreeNode>();
  for (const rec of records) {
    byId.set(rec.spanId, { ...rec, children: [] });
  }
  const roots: TelemetryTraceTreeNode[] = [];
  for (const node of byId.values()) {
    const parent = node.parentSpanId ? byId.get(node.parentSpanId) : undefined;
    if (parent && parent.spanId !== node.spanId) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function clearScope(accountScope: string): { deletedSpans: number; retainedSpans: number } {
  const res = clearScopeStmt.run(accountScope);
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  } catch {
    // Non-fatal.
  }
  return { deletedSpans: Number(res.changes), retainedSpans: getRetainedCount(accountScope) };
}

port.on("message", (message: unknown) => {
  const input = message as { id?: number; type?: string; body?: unknown };
  if (!input || typeof input.id !== "number" || !Number.isSafeInteger(input.id)) return;
  if (closing) {
    port.postMessage({ id: input.id, ok: false, error: "TELEMETRY_WORKER_CLOSED" });
    return;
  }
  try {
    let result: unknown = null;
    if (["queryDashboard", "listTraces", "getTraceTree", "getTraceSpans"].includes(input.type ?? "")) {
      pruneRetention();
    }
    switch (input.type) {
      case "insertBatch":
        result = insertBatch((input.body as { spans: StoredSpanInput[] }).spans);
        break;
      case "queryDashboard":
        result = queryDashboard(input.body as { days: number; accountScope: string; sinceMs: number });
        break;
      case "listTraces":
        result = listTraces(input.body as { page: number; pageSize: number; failedOnly?: boolean; runId?: string; sessionId?: string; accountScope: string });
        break;
      case "getTraceTree":
        result = getTraceTree(input.body as { traceId: string; accountScope: string });
        break;
      case "getTraceSpans":
        result = getTraceSpans(input.body as { traceId: string; accountScope: string });
        break;
      case "clear":
        result = clearScope((input.body as { accountScope: string }).accountScope);
        break;
      case "setEnabled": {
        const body = input.body as { accountScope: string; enabled: boolean };
        result = writePersistedEnabled(body.accountScope, Boolean(body.enabled));
        break;
      }
      case "getEnabled": {
        const body = input.body as { accountScope: string };
        result = { enabled: readPersistedEnabled(body.accountScope) };
        break;
      }
      case "prune": {
        const body = (input.body ?? {}) as { nowMs?: number; maxRetainedSpans?: number; retentionDays?: number };
        result = pruneRetention(body.nowMs, body.maxRetainedSpans, body.retentionDays);
        break;
      }
      case "stats":
        result = { retainedSpans: getRetainedCount((input.body as { accountScope?: string } | null)?.accountScope) };
        break;
      case "close":
        closing = true;
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {
          // Best-effort checkpoint on close.
        }
        try {
          db.close();
        } catch {
          // Ignore close errors.
        }
        result = null;
        break;
      default:
        throw new Error(`TELEMETRY_UNKNOWN_OP:${String(input.type)}`);
    }
    port.postMessage({ id: input.id, ok: true, result });
    if (closing) port.close();
  } catch (error) {
    port.postMessage({
      id: input.id,
      ok: false,
      error: error instanceof Error ? error.message.slice(0, 128) : "TELEMETRY_WORKER_ERROR",
    });
  }
});

pruneRetention();
const retentionTimer = setInterval(() => {
  try { pruneRetention(); } catch { /* Retry on the next read or scheduled sweep. */ }
}, 60 * 60_000);
retentionTimer.unref();
port.once("close", () => clearInterval(retentionTimer));

const initialScope = typeof init.accountScope === "string" && init.accountScope.trim() ? init.accountScope.trim() : "default";
port.postMessage({
  type: "ready",
  recoveredFromCorruption: opened.recoveredFromCorruption,
  retainedSpans: getRetainedCount(),
  persistedEnabled: readPersistedEnabled(initialScope),
});
