/**
 * Main-thread bounded async client for the dedicated SQLite telemetry worker.
 *
 * Guarantees non-blocking ingestion: when the in-memory queue is full, new spans
 * are dropped and counted in `droppedSpans`. Failures never throw to callers.
 */

import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type {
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
  clearEpoch?: number;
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
const clearedAtMsByScope = new Map<string, number>();

export function getTelemetryClearEpoch(accountScope?: string): number {
  const scope = accountScope?.trim() || defaultAccountScope;
  return clearEpochByScope.get(scope) ?? 0;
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

function sendRequest<T>(type: string, body: unknown, allowDuringShutdown = false): Promise<T> {
  if (!worker || workerFailed) return Promise.reject(new Error("TELEMETRY_WORKER_UNAVAILABLE"));
  if (shuttingDown && !allowDuringShutdown) return Promise.reject(new Error("TELEMETRY_SHUTTING_DOWN"));
  const id = ++requestSeq;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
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
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error("TELEMETRY_POST_FAILED"));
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
  return enabled;
}

export async function setTelemetryEnabled(
  next: boolean,
  accountScope?: string,
): Promise<{ enabled: boolean }> {
  const value = Boolean(next);
  enabled = value;
  explicitEnabledOverride = value;
  const scope = accountScope?.trim() || defaultAccountScope;
  if (!value) {
    queue = queue.filter((span) => span.accountScope !== scope);
  }
  if (!worker || workerFailed) {
    if (workerFailed) throw new Error("TELEMETRY_UNAVAILABLE");
    return { enabled: value };
  }
  if (readyPromise) {
    await readyPromise;
  }
  const res = await sendRequest<{ enabled: boolean }>("setEnabled", { accountScope: scope, enabled: value });
  return { enabled: Boolean(res?.enabled ?? value) };
}

export function getTelemetryHealth(): TelemetryHealthSnapshot {
  return {
    enabled,
    initialized,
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
    lastError = null;
    initialized = false;
    return;
  }

  const retentionDays = options?.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const maxRetainedSpans = options?.maxRetainedSpans ?? DEFAULT_MAX_RETAINED_SPANS;
  const pruneEveryWrites = options?.pruneEveryWrites ?? DEFAULT_PRUNE_EVERY_WRITES;

  shuttingDown = false;
  workerFailed = false;
  lastError = null;
  droppedSpans = 0;
  retainedSpans = 0;
  queue = [];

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
        workerFailed = true;
        lastError = "TELEMETRY_WORKER_READY_TIMEOUT";
        reject(new Error(lastError));
      }, REQUEST_TIMEOUT_MS);
      if (typeof timer.unref === "function") timer.unref();
      const onReady = (msg: unknown) => {
        if (msg && typeof msg === "object" && (msg as { type?: string }).type === "ready") {
          clearTimeout(timer);
          w.off("message", onReady);
          const r = msg as { retainedSpans?: number; persistedEnabled?: boolean | null };
          if (typeof r.retainedSpans === "number") retainedSpans = r.retainedSpans;
          if (explicitEnabledOverride === undefined) {
            enabled = typeof r.persistedEnabled === "boolean" ? r.persistedEnabled : true;
          }
          resolve();
        }
      };
      w.on("message", onReady);
      w.once("error", (err) => {
        clearTimeout(timer);
        workerFailed = true;
        lastError = err.message;
        reject(err);
      });
    });
    void readyPromise.catch(() => {});

    w.on("message", handleWorkerMessage);
    w.on("error", (err) => {
      workerFailed = true;
      lastError = err.message;
      rejectAllPending("TELEMETRY_WORKER_ERROR");
    });
    w.on("exit", (code) => {
      if (!shuttingDown && code !== 0) {
        workerFailed = true;
        lastError = `TELEMETRY_WORKER_EXIT_${code}`;
      }
      rejectAllPending("TELEMETRY_WORKER_EXITED");
      if (worker === w) worker = null;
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
    if (span.clearEpoch !== undefined && span.clearEpoch !== getTelemetryClearEpoch(span.accountScope)) {
      return false;
    }
    const clearedAt = getTelemetryClearedAtMs(span.accountScope);
    if (clearedAt > 0 && span.startedAtMs < clearedAt) {
      return false;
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
    clearEpochByScope.clear();
    clearedAtMsByScope.clear();
  }
}

function emptyDashboard(days: number): TelemetryDashboardSnapshot {
  return {
    days,
    generatedAt: Date.now(),
    enabled,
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
    return {
      ...raw,
      enabled,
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
    return await sendRequest<TelemetryTracePage>("listTraces", {
      page,
      pageSize,
      failedOnly: input.failedOnly,
      runId: input.runId,
      sessionId: input.sessionId,
      accountScope,
    });
  } catch (error) {
    lastError = error instanceof Error ? error.message : "TELEMETRY_QUERY_FAILED";
    return { items: [], total: 0, page, pageSize };
  }
}

export async function getTelemetryTraceTree(
  traceId: string,
  accountScope?: string,
): Promise<TelemetryTraceTreeNode[] | null> {
  if (!worker || workerFailed) return null;
  await flushTelemetryQueue();
  const scope = accountScope?.trim() || defaultAccountScope;
  try {
    return await sendRequest<TelemetryTraceTreeNode[] | null>("getTraceTree", { traceId, accountScope: scope });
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
    return await sendRequest<TelemetrySpanRecord[]>("getTraceSpans", { traceId, accountScope: scope });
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
  // Advance epoch & watermark immediately so any in-flight spans started before clear cannot write back.
  clearEpochByScope.set(scope, (clearEpochByScope.get(scope) ?? 0) + 1);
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
  queue = queue.filter((span) => span.accountScope !== scope || (span.startedAtMs >= getTelemetryClearedAtMs(scope) && (span.clearEpoch === undefined || span.clearEpoch === getTelemetryClearEpoch(scope))));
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
