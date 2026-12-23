/**
 * Main-thread bounded async client for the dedicated SQLite telemetry worker.
 *
 * Guarantees non-blocking ingestion: when the in-memory queue is full, new spans
 * are dropped and counted in `droppedSpans`. Failures never throw to callers.
 */

import { projectSpanName, sanitizeSpanAttributes, sanitizeToolName, sanitizeRealTarget, sanitizeErrorType } from "./allowlist-summary";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { computeToolHealthMetrics } from "../../../shared/otel-genai";
import type {
  ToolHealthRow,
  ExecutionPrimitive,
  TelemetryAttributeValue,
  TelemetryDashboardSnapshot,
  TelemetryHealthSnapshot,
  TelemetrySpanKind,
  TelemetrySpanRecord,
  TelemetrySpanStatus,
  TelemetryTracePage,
  TelemetryTraceTreeNode,
} from "../../../shared/otel-genai";

export interface StoredSpanPayload {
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
  captureEpoch?: number;
}

export interface TelemetryInitOptions {
  dbPath?: string;
  accountScope?: string;
  enabled?: boolean;
  maxQueueSize?: number;
  maxRetainedSpans?: number;
  retentionDays?: number;
  pruneEveryWrites?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_MAX_QUEUE_SIZE = 2048;
const DEFAULT_MAX_RETAINED_SPANS = 50_000;
const DEFAULT_RETENTION_DAYS = 14;
const DEFAULT_PRUNE_EVERY_WRITES = 100;
const FLUSH_BATCH_SIZE = 64;
const FLUSH_INTERVAL_MS = 20;
const REQUEST_TIMEOUT_MS = 5000;

let worker: Worker | null = null;
let readyPromise: Promise<void> | null = null;
let workerFailed = false;
let initialized = false;
let enabled = false;
let explicitEnabledOverride: boolean | undefined;
let prefsForcedState: boolean | undefined;
let activeDbPath: string | null = null;
let defaultAccountScope = "default";
let maxQueueSize = DEFAULT_MAX_QUEUE_SIZE;
let queue: StoredSpanPayload[] = [];
let droppedSpans = 0;
let retainedSpans = 0;
let lastError: string | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
let shuttingDown = false;
let requestSeq = 0;
const pending = new Map<number, PendingRequest>();
const clearEpochByScope = new Map<string, number>();
const captureEpochByScope = new Map<string, number>();
const clearedAtMsByScope = new Map<string, number>();

interface PrefsFileShape {
  scopes: Record<string, { enabled: boolean; updatedAtMs: number }>;
}

function prefsFilePath(dbPath: string): string {
  return `${dbPath}.prefs.json`;
}

function readPrefsFile(
  dbPath: string,
): { status: "missing" } | { status: "corrupt" } | { status: "ok"; scopes: PrefsFileShape["scopes"] } {
  const file = prefsFilePath(dbPath);
  if (!fs.existsSync(file)) return { status: "missing" };
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: "corrupt" };
    const scopesRaw = (parsed as { scopes?: unknown }).scopes;
    if (!scopesRaw || typeof scopesRaw !== "object" || Array.isArray(scopesRaw)) return { status: "corrupt" };
    const scopes: PrefsFileShape["scopes"] = {};
    for (const [scopeKey, entry] of Object.entries(scopesRaw as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { status: "corrupt" };
      const e = entry as { enabled?: unknown; updatedAtMs?: unknown };
      if (typeof e.enabled !== "boolean") return { status: "corrupt" };
      scopes[scopeKey] = {
        enabled: e.enabled,
        updatedAtMs: typeof e.updatedAtMs === "number" && Number.isFinite(e.updatedAtMs) ? e.updatedAtMs : 0,
      };
    }
    return { status: "ok", scopes };
  } catch {
    return { status: "corrupt" };
  }
}

function writePrefsEnabledAtomic(dbPath: string, scope: string, nextEnabled: boolean): void {
  const file = prefsFilePath(dbPath);
  const existing = readPrefsFile(dbPath);
  const scopes: PrefsFileShape["scopes"] = existing.status === "ok" ? { ...existing.scopes } : {};
  scopes[scope] = { enabled: nextEnabled, updatedAtMs: Date.now() };
  const tmpFile = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmpFile, JSON.stringify({ scopes }, null, 2), "utf8");
    fs.renameSync(tmpFile, file);
  } catch {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // Ignore cleanup error.
    }
    lastError = "TELEMETRY_PREFS_WRITE_FAILED";
    throw new Error("TELEMETRY_PREFS_WRITE_FAILED");
  }
}

export function getTelemetryClearEpoch(accountScope?: string): number {
  const scope = accountScope?.trim() || defaultAccountScope;
  return clearEpochByScope.get(scope) ?? 0;
}

export function getTelemetryCaptureEpoch(accountScope?: string): number {
  const scope = accountScope?.trim() || defaultAccountScope;
  return captureEpochByScope.get(scope) ?? 0;
}

export function getTelemetryClearedAtMs(accountScope?: string): number {
  const scope = accountScope?.trim() || defaultAccountScope;
  return clearedAtMsByScope.get(scope) ?? 0;
}

function resolveWorkerEntry(): string {
  const jsPath = path.join(__dirname, "telemetry-worker.js");
  if (fs.existsSync(jsPath)) return jsPath;
  return path.join(__dirname, "telemetry-worker.ts");
}

function rejectAllPending(reason: string): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
  }
  pending.clear();
}

function handleWorkerMessage(message: unknown): void {
  if (!message || typeof message !== "object") return;
  const msg = message as { type?: string; id?: number; ok?: boolean; result?: unknown; error?: string; retainedSpans?: number };
  if (msg.type === "ready") {
    if (typeof msg.retainedSpans === "number" && Number.isFinite(msg.retainedSpans)) {
      retainedSpans = msg.retainedSpans;
    }
    return;
  }
  if (typeof msg.id !== "number") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  clearTimeout(entry.timer);
  if (msg.ok) {
    entry.resolve(msg.result);
  } else {
    entry.reject(new Error(msg.error ?? "TELEMETRY_WORKER_ERROR"));
  }
}

function markWorkerFailed(code: string): void {
  workerFailed = true;
  enabled = false;
  lastError = code;
  clearFlushTimer();
  droppedSpans += queue.length;
  queue = [];
  rejectAllPending(code);
}

function sendRequest<T>(type: string, body: unknown, allowDuringShutdown = false): Promise<T> {
  if (!worker || workerFailed) return Promise.reject(new Error("TELEMETRY_WORKER_UNAVAILABLE"));
  if (shuttingDown && !allowDuringShutdown) return Promise.reject(new Error("TELEMETRY_SHUTTING_DOWN"));
  const id = ++requestSeq;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      markWorkerFailed("TELEMETRY_WORKER_TIMEOUT");
      reject(new Error("TELEMETRY_WORKER_TIMEOUT"));
    }, REQUEST_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    pending.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
      timer,
    });
    try {
      worker!.postMessage({ id, type, body });
    } catch {
      pending.delete(id);
      clearTimeout(timer);
      markWorkerFailed("TELEMETRY_POST_FAILED");
      reject(new Error("TELEMETRY_POST_FAILED"));
    }
  });
}

function clearFlushTimer(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

function scheduleFlush(): void {
  if (flushTimer || flushing || !worker || workerFailed) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void drainQueue();
  }, FLUSH_INTERVAL_MS);
  if (typeof flushTimer.unref === "function") flushTimer.unref();
}

async function drainQueue(allowDuringShutdown = false): Promise<void> {
  if (flushing || !worker || workerFailed) return;
  if (readyPromise) {
    try {
      await readyPromise;
    } catch {
      return;
    }
  }
  flushing = true;
  try {
    while (queue.length > 0 && worker && !workerFailed) {
      if (!enabled) {
        queue = [];
        break;
      }
      const batch = queue.splice(0, FLUSH_BATCH_SIZE);
      try {
        const res = await sendRequest<{ inserted: number; retainedSpans: number }>(
          "insertBatch",
          { spans: batch },
          allowDuringShutdown,
        );
        if (typeof res?.retainedSpans === "number") retainedSpans = res.retainedSpans;
      } catch (error) {
        lastError = error instanceof Error ? error.message : "TELEMETRY_WRITE_FAILED";
        // Count failed batch as dropped so health surfaces write failures transparently.
        droppedSpans += batch.length;
        break;
      }
    }
  } finally {
    flushing = false;
    if (queue.length > 0 && !shuttingDown && !workerFailed) scheduleFlush();
  }
}

export function getTelemetryAccountScope(): string {
  return defaultAccountScope;
}

export function isTelemetryEnabled(): boolean {
  return enabled && !!worker && !workerFailed && !shuttingDown;
}

export async function setTelemetryEnabled(
  next: boolean,
  accountScope?: string,
): Promise<{ enabled: boolean }> {
  const value = Boolean(next);
  const scope = accountScope?.trim() || defaultAccountScope;
  // Stop before touching the filesystem. A failed preference write must
  // never let an old task resume capture, even if the worker is still starting.
  if (!value) {
    enabled = false;
    explicitEnabledOverride = false;
    prefsForcedState = false;
    captureEpochByScope.set(scope, getTelemetryCaptureEpoch(scope) + 1);
    queue = queue.filter(span => span.accountScope !== scope);
  } else if (!worker || workerFailed || shuttingDown) {
    throw new Error("TELEMETRY_UNAVAILABLE");
  }
  if (activeDbPath) writePrefsEnabledAtomic(activeDbPath, scope, value);
  if (value) {
    enabled = true;
    explicitEnabledOverride = true;
    prefsForcedState = true;
  }
  if (!worker || workerFailed) {
    // Always allow turning telemetry OFF during worker failure once .prefs.json is durably written.
    if (!value && activeDbPath) return { enabled: false };
    if (workerFailed) throw new Error("TELEMETRY_UNAVAILABLE");
    return { enabled: value };
  }
  if (readyPromise) {
    try {
      await readyPromise;
    } catch {
      if (!value && activeDbPath) return { enabled: false };
      throw new Error("TELEMETRY_UNAVAILABLE");
    }
  }
  try {
    const res = await sendRequest<{ enabled: boolean }>("setEnabled", { accountScope: scope, enabled: value });
    return { enabled: Boolean(res?.enabled ?? value) };
  } catch {
    if (!value && activeDbPath) return { enabled: false };
    throw new Error("TELEMETRY_UNAVAILABLE");
  }
}

export function getTelemetryHealth(): TelemetryHealthSnapshot {
  return {
    enabled: isTelemetryEnabled(),
    initialized: initialized && !workerFailed && !!worker,
    droppedSpans,
    queueDepth: queue.length,
    retainedSpans,
    lastError,
  };
}

/**
 * Initializes the dedicated SQLite telemetry worker.
 * Safe to call once per lifecycle; if already initialized, updates config flags without leaking workers.
 */
export function initializeTelemetry(options?: TelemetryInitOptions): void {
  if (options?.accountScope && options.accountScope.trim()) {
    defaultAccountScope = options.accountScope.trim();
  }
  if (typeof options?.enabled === "boolean") {
    explicitEnabledOverride = options.enabled;
    enabled = options.enabled;
  } else if (!initialized) {
    explicitEnabledOverride = undefined;
    // Stay disabled until worker reads persisted toggle to avoid capturing before knowing user opt-out.
    enabled = false;
  }
  if (typeof options?.maxQueueSize === "number" && Number.isFinite(options.maxQueueSize) && options.maxQueueSize > 0) {
    maxQueueSize = Math.floor(options.maxQueueSize);
  } else if (!initialized) {
    maxQueueSize = DEFAULT_MAX_QUEUE_SIZE;
  }

  if (initialized && worker && !workerFailed) return;

  const dbPath = options?.dbPath;
  if (!dbPath) {
    // Allow in-memory/no-op mode when dbPath is not yet provided.
    activeDbPath = null;
    lastError = null;
    initialized = false;
    return;
  }
  activeDbPath = dbPath;

  const retentionDays = options?.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const maxRetainedSpans = options?.maxRetainedSpans ?? DEFAULT_MAX_RETAINED_SPANS;
  const pruneEveryWrites = options?.pruneEveryWrites ?? DEFAULT_PRUNE_EVERY_WRITES;

  shuttingDown = false;
  workerFailed = false;
  lastError = null;
  droppedSpans = 0;
  retainedSpans = 0;
  queue = [];
  prefsForcedState = undefined;

  if (explicitEnabledOverride === undefined) {
    const prefs = readPrefsFile(dbPath);
    if (prefs.status === "corrupt") {
      // Fail-closed: corrupt prefs file must never silently re-enable collection.
      enabled = false;
      prefsForcedState = false;
      lastError = "TELEMETRY_PREFS_CORRUPT";
    } else if (prefs.status === "ok" && Object.prototype.hasOwnProperty.call(prefs.scopes, defaultAccountScope)) {
      const saved = prefs.scopes[defaultAccountScope]!.enabled;
      enabled = saved;
      prefsForcedState = saved;
    }
  }

  try {
    const entry = resolveWorkerEntry();
    const w = new Worker(entry, {
      workerData: { dbPath, accountScope: defaultAccountScope, retentionDays, maxRetainedSpans, pruneEveryWrites },
      execArgv: [],
    });
    worker = w;
    initialized = true;
    readyPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (worker === w) markWorkerFailed("TELEMETRY_WORKER_READY_TIMEOUT");
        reject(new Error("TELEMETRY_WORKER_READY_TIMEOUT"));
      }, REQUEST_TIMEOUT_MS);
      if (typeof timer.unref === "function") timer.unref();
      const onReady = (msg: unknown) => {
        if (msg && typeof msg === "object" && (msg as { type?: string }).type === "ready") {
          clearTimeout(timer);
          w.off("message", onReady);
          if (worker !== w || workerFailed) return;
          const r = msg as { retainedSpans?: number; persistedEnabled?: boolean | null };
          if (typeof r.retainedSpans === "number") retainedSpans = r.retainedSpans;
          if (explicitEnabledOverride === undefined && prefsForcedState === undefined) {
            enabled = r.persistedEnabled === true;
          }
          resolve();
        }
      };
      w.on("message", onReady);
      w.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("TELEMETRY_WORKER_EXITED"));
      });
      w.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    void readyPromise.catch(() => {});

    w.on("message", msg => { if (worker === w) handleWorkerMessage(msg); });
    w.on("error", () => {
      if (worker === w) markWorkerFailed("TELEMETRY_WORKER_ERROR");
    });
    w.on("exit", code => {
      if (worker !== w) return;
      if (!shuttingDown) markWorkerFailed(`TELEMETRY_WORKER_EXIT_${code}`);
      else rejectAllPending("TELEMETRY_WORKER_EXITED");
      worker = null;
    });
    if (typeof w.unref === "function") w.unref();
  } catch (error) {
    worker = null;
    workerFailed = true;
    initialized = false;
    lastError = error instanceof Error ? error.message : "TELEMETRY_INIT_FAILED";
  }
}

/** Non-blocking bounded enqueue. Never throws. Drops new spans when queue is full. */
export function enqueueTelemetrySpan(span: StoredSpanPayload): boolean {
  try {
    if (!enabled || !initialized || !worker || workerFailed || shuttingDown) return false;
    if (span.captureEpoch !== undefined) {
      if (span.captureEpoch !== getTelemetryCaptureEpoch(span.accountScope)) return false;
    } else {
      const clearedAt = getTelemetryClearedAtMs(span.accountScope);
      if (clearedAt > 0 && span.startedAtMs < clearedAt) return false;
    }
    if (queue.length >= maxQueueSize) {
      droppedSpans += 1;
      return false;
    }
    queue.push(span);
    if (queue.length >= FLUSH_BATCH_SIZE) {
      clearFlushTimer();
      void drainQueue();
    } else {
      scheduleFlush();
    }
    return true;
  } catch {
    droppedSpans += 1;
    return false;
  }
}

export async function flushTelemetryQueue(): Promise<void> {
  clearFlushTimer();
  if (readyPromise) {
    try {
      await readyPromise;
    } catch {
      return;
    }
  }
  while (flushing) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await drainQueue(shuttingDown);
}

export async function shutdownTelemetry(): Promise<void> {
  if (!worker) {
    clearFlushTimer();
    queue = [];
    initialized = false;
    readyPromise = null;
    shuttingDown = false;
    return;
  }
  shuttingDown = true;
  clearFlushTimer();
  const activeWorker = worker;
  try {
    if (readyPromise) {
      await readyPromise.catch(() => {});
    }
    while (flushing) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await drainQueue(true);
    if (activeWorker && !workerFailed) {
      const exitPromise = new Promise<void>((resolve) => {
        activeWorker.once("exit", () => resolve());
      });
      await sendRequest("close", null, true).catch(() => {});
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => setTimeout(resolve, REQUEST_TIMEOUT_MS).unref?.()),
      ]);
    }
  } finally {
    try {
      await activeWorker.terminate();
    } catch {
      // Ignore termination errors.
    }
    rejectAllPending("TELEMETRY_SHUTDOWN");
    worker = null;
    readyPromise = null;
    initialized = false;
    shuttingDown = false;
    workerFailed = false;
    flushing = false;
    queue = [];
    maxQueueSize = DEFAULT_MAX_QUEUE_SIZE;
    explicitEnabledOverride = undefined;
    prefsForcedState = undefined;
    activeDbPath = null;
    clearEpochByScope.clear();
    captureEpochByScope.clear();
    clearedAtMsByScope.clear();
  }
}

function emptyDashboard(days: number): TelemetryDashboardSnapshot {
  return {
    days,
    generatedAt: Date.now(),
    enabled: false,
    unavailable: true,
    cacheHitRate: null,
    cacheReadTokens: 0,
    cacheTotalInputTokens: 0,
    toolHealth: [],
    primitiveUsage: [],
    latency: [],
    totalCostUsd: null,
    costComplete: true,
    droppedSpans,
    queueDepth: queue.length,
    retainedSpans,
  };
}

export async function queryTelemetryDashboard(input: { days?: number; accountScope?: string } = {}): Promise<TelemetryDashboardSnapshot> {
  const days = Math.max(1, Math.min(90, Math.floor(input.days ?? 7)));
  const accountScope = input.accountScope?.trim() || defaultAccountScope;
  if (!worker || workerFailed) return emptyDashboard(days);
  await flushTelemetryQueue();
  const sinceMs = Date.now() - days * 86_400_000;
  try {
    const raw = await sendRequest<Omit<TelemetryDashboardSnapshot, "enabled" | "droppedSpans" | "queueDepth">>(
      "queryDashboard",
      { days, accountScope, sinceMs },
    );
    retainedSpans = raw.retainedSpans;
    const buckets = new Map<string, Omit<ToolHealthRow, keyof ReturnType<typeof computeToolHealthMetrics>>>();
    for (const item of raw.toolHealth) {
      const toolName = sanitizeToolName(item.toolName);
      const realTarget = sanitizeRealTarget(item.realTarget, toolName);
      const key = JSON.stringify([toolName, realTarget]);
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.successCount += item.successCount;
        bucket.failureCount += item.failureCount;
        bucket.unknownCount += item.unknownCount;
        bucket.notExecutedCount += item.notExecutedCount;
      } else {
        const { successCount, failureCount, unknownCount, notExecutedCount } = item;
        buckets.set(key, { toolName, realTarget, successCount, failureCount, unknownCount, notExecutedCount });
      }
    }
    const toolHealth = [...buckets.values()].map(counts => ({ ...counts, ...computeToolHealthMetrics(counts) }));
    toolHealth.sort((a, b) => Number(b.alert) - Number(a.alert)
      || Number(b.executedCount > 0) - Number(a.executedCount > 0)
      || (a.successRate ?? 1) - (b.successRate ?? 1)
      || b.executedCount - a.executedCount
      || b.notExecutedCount - a.notExecutedCount);
    return {
      ...raw,
      toolHealth,
      enabled: isTelemetryEnabled(),
      droppedSpans,
      queueDepth: queue.length,
    };
  } catch (error) {
    lastError = error instanceof Error ? error.message : "TELEMETRY_QUERY_FAILED";
    return emptyDashboard(days);
  }
}

export async function listTelemetryTraces(input: {
  page?: number;
  pageSize?: number;
  failedOnly?: boolean;
  runId?: string;
  sessionId?: string;
  accountScope?: string;
} = {}): Promise<TelemetryTracePage> {
  const page = Math.max(1, Math.floor(input.page ?? 1));
  const pageSize = Math.max(1, Math.min(100, Math.floor(input.pageSize ?? 20)));
  const accountScope = input.accountScope?.trim() || defaultAccountScope;
  if (!worker || workerFailed) return { items: [], total: 0, page, pageSize };
  await flushTelemetryQueue();
  try {
    const result = await sendRequest<TelemetryTracePage>("listTraces", {
      page,
      pageSize,
      failedOnly: input.failedOnly,
      runId: input.runId,
      sessionId: input.sessionId,
      accountScope,
    });
    for (const item of result.items) item.name = projectSpanName(item.name);
    return result;
  } catch (error) {
    lastError = error instanceof Error ? error.message : "TELEMETRY_QUERY_FAILED";
    return { items: [], total: 0, page, pageSize };
  }
}

function projectStoredSpan(span: TelemetrySpanRecord): void {
  span.attributes = sanitizeSpanAttributes(span.attributes);
  span.name = projectSpanName(span.name);
  if (span.errorType) span.errorType = sanitizeErrorType(span.errorType);
}

export async function getTelemetryTraceTree(
  traceId: string,
  accountScope?: string,
): Promise<TelemetryTraceTreeNode[] | null> {
  if (!worker || workerFailed) return null;
  await flushTelemetryQueue();
  const scope = accountScope?.trim() || defaultAccountScope;
  try {
    const tree = await sendRequest<TelemetryTraceTreeNode[] | null>("getTraceTree", { traceId, accountScope: scope });
    const pendingNodes = [...(tree ?? [])];
    while (pendingNodes.length) {
      const node = pendingNodes.pop()!;
      projectStoredSpan(node);
      pendingNodes.push(...node.children);
    }
    return tree;
  } catch (error) {
    lastError = error instanceof Error ? error.message : "TELEMETRY_QUERY_FAILED";
    return null;
  }
}

export async function getTelemetryTraceSpans(
  traceId: string,
  accountScope?: string,
): Promise<TelemetrySpanRecord[]> {
  if (!worker || workerFailed) return [];
  await flushTelemetryQueue();
  const scope = accountScope?.trim() || defaultAccountScope;
  try {
    const spans = await sendRequest<TelemetrySpanRecord[]>("getTraceSpans", { traceId, accountScope: scope });
    spans.forEach(projectStoredSpan);
    return spans;
  } catch (error) {
    lastError = error instanceof Error ? error.message : "TELEMETRY_QUERY_FAILED";
    return [];
  }
}

export async function clearTelemetryData(accountScope?: string): Promise<{ deletedSpans: number }> {
  if (!worker || workerFailed) {
    lastError = "TELEMETRY_UNAVAILABLE";
    throw new Error("TELEMETRY_UNAVAILABLE");
  }
  const scope = accountScope?.trim() || defaultAccountScope;
  // Advance clear & capture epochs and watermark immediately so in-flight spans and pending exports are invalidated.
  clearEpochByScope.set(scope, (clearEpochByScope.get(scope) ?? 0) + 1);
  captureEpochByScope.set(scope, (captureEpochByScope.get(scope) ?? 0) + 1);
  const prevWatermark = clearedAtMsByScope.get(scope) ?? 0;
  clearedAtMsByScope.set(scope, Math.max(Date.now(), prevWatermark + 1));
  queue = queue.filter((span) => span.accountScope !== scope);

  if (readyPromise) {
    try {
      await readyPromise;
    } catch {
      lastError = "TELEMETRY_UNAVAILABLE";
      throw new Error("TELEMETRY_UNAVAILABLE");
    }
  }
  while (flushing) {
    await new Promise((r) => setTimeout(r, 5));
  }
  // Drop anything enqueued for this scope before clear finished (safety check).
  queue = queue.filter((span) => span.accountScope !== scope || (
    span.captureEpoch !== undefined
      ? span.captureEpoch === getTelemetryCaptureEpoch(scope)
      : span.startedAtMs >= getTelemetryClearedAtMs(scope)
  ));
  try {
    const res = await sendRequest<{ deletedSpans: number; retainedSpans: number }>("clear", { accountScope: scope });
    retainedSpans = res.retainedSpans;
    return { deletedSpans: res.deletedSpans };
  } catch (error) {
    lastError = error instanceof Error ? error.message : "TELEMETRY_CLEAR_FAILED";
    throw new Error("TELEMETRY_CLEAR_FAILED");
  }
}

export async function pruneTelemetryNow(options?: {
  nowMs?: number;
  maxRetainedSpans?: number;
  retentionDays?: number;
}): Promise<{ deleted: number; retainedSpans: number }> {
  if (!worker || workerFailed) return { deleted: 0, retainedSpans };
  await flushTelemetryQueue();
  const res = await sendRequest<{ deleted: number; retainedSpans: number }>("prune", options ?? {});
  retainedSpans = res.retainedSpans;
  return res;
}
