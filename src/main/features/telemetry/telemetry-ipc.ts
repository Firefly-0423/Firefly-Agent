import * as fs from "node:fs";
import type { IpcMainInvokeEvent, SaveDialogOptions, SaveDialogReturnValue } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import {
  isValidTraceId,
  type TelemetryDashboardSnapshot,
  type TelemetryTracePage,
  type TelemetryTraceTreeNode,
} from "../../../shared/otel-genai";

export interface TelemetrySettingsWindow {
  isDestroyed(): boolean;
  webContents: { isDestroyed(): boolean; readonly mainFrame: unknown };
}

export interface TelemetryIpcHost {
  queryDashboard(input: { days: 1 | 7 | 30; accountScope: string }): Promise<TelemetryDashboardSnapshot>;
  listTraces(input: {
    page: number;
    pageSize: number;
    failedOnly?: boolean;
    runId?: string;
    sessionId?: string;
    accountScope: string;
  }): Promise<TelemetryTracePage>;
  getTraceTree(traceId: string, accountScope: string): Promise<TelemetryTraceTreeNode[] | null>;
  setEnabled(enabled: boolean): Promise<{ enabled: boolean }> | { enabled: boolean } | void;
  exportTraceToOtlpJson(traceId: string, accountScope: string): Promise<string | null>;
  clearData(accountScope: string): Promise<{ deletedSpans: number }>;
  getClearEpoch?(accountScope: string): number;
}

export interface TelemetryIpcOptions {
  getSettingsWindow(): TelemetrySettingsWindow | null | undefined;
  getAccountScope(): string;
  host: TelemetryIpcHost | null;
  showSaveDialog: (win: TelemetrySettingsWindow, options: SaveDialogOptions) => Promise<SaveDialogReturnValue>;
  writeFile?: (filePath: string, content: string) => Promise<void>;
}

export interface TelemetryExportResponse {
  exported: boolean;
  canceled?: boolean;
  reason?: string;
}

const ALLOWED_DAYS = new Set([1, 7, 30]);
const DEFAULT_PAGE_SIZE = 20;
const MIN_PAGE_SIZE = 1;
const MAX_PAGE_SIZE = 50;
const MAX_PAGE = 10_000;
const MAX_FILTER_ID_LENGTH = 128;

const SAFE_ERROR_CODES = new Set([
  "TELEMETRY_FORBIDDEN",
  "TELEMETRY_INPUT_INVALID",
  "TELEMETRY_CONFIRMATION_REQUIRED",
  "TELEMETRY_UNAVAILABLE",
  "TELEMETRY_PREFS_WRITE_FAILED",
  "TELEMETRY_CLEAR_FAILED",
  "TELEMETRY_EXPORT_FAILED",
  "TELEMETRY_FAILED",
]);

function safeErrorCode(error: unknown, fallback = "TELEMETRY_FAILED"): string {
  const message = error instanceof Error ? error.message : "";
  return SAFE_ERROR_CODES.has(message) ? message : fallback;
}

function assertPlainObject(
  value: unknown,
  allowedKeys: readonly string[],
  allowUndefined = false,
): Record<string, unknown> {
  if (value === undefined && allowUndefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("TELEMETRY_INPUT_INVALID");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("TELEMETRY_INPUT_INVALID");
  }
  const allowed = new Set(allowedKeys);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error("TELEMETRY_INPUT_INVALID");
    }
  }
  return record;
}

function parseDays(value: unknown): 1 | 7 | 30 {
  const input = assertPlainObject(value, ["days"], true);
  if (input.days === undefined) return 7;
  if (typeof input.days !== "number" || !Number.isInteger(input.days) || !ALLOWED_DAYS.has(input.days)) {
    throw new Error("TELEMETRY_INPUT_INVALID");
  }
  return input.days as 1 | 7 | 30;
}

function parseOptionalFilterId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("TELEMETRY_INPUT_INVALID");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_FILTER_ID_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("TELEMETRY_INPUT_INVALID");
  }
  return trimmed;
}

function parseListQuery(value: unknown): {
  page: number;
  pageSize: number;
  failedOnly?: boolean;
  runId?: string;
  sessionId?: string;
} {
  const input = assertPlainObject(value, ["page", "pageSize", "failedOnly", "runId", "sessionId"], true);
  let page = 1;
  if (input.page !== undefined) {
    if (typeof input.page !== "number" || !Number.isFinite(input.page) || !Number.isInteger(input.page) || input.page < 1) {
      throw new Error("TELEMETRY_INPUT_INVALID");
    }
    page = Math.min(input.page, MAX_PAGE);
  }
  let pageSize = DEFAULT_PAGE_SIZE;
  if (input.pageSize !== undefined) {
    if (typeof input.pageSize !== "number" || !Number.isFinite(input.pageSize) || !Number.isInteger(input.pageSize)) {
      throw new Error("TELEMETRY_INPUT_INVALID");
    }
    pageSize = Math.max(MIN_PAGE_SIZE, Math.min(MAX_PAGE_SIZE, input.pageSize));
  }
  let failedOnly: boolean | undefined;
  if (input.failedOnly !== undefined) {
    if (typeof input.failedOnly !== "boolean") throw new Error("TELEMETRY_INPUT_INVALID");
    failedOnly = input.failedOnly;
  }
  const runId = parseOptionalFilterId(input.runId);
  const sessionId = parseOptionalFilterId(input.sessionId);
  return {
    page,
    pageSize,
    ...(failedOnly !== undefined ? { failedOnly } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

function parseTraceIdPayload(value: unknown): string {
  const input = assertPlainObject(value, ["traceId"], false);
  if (!isValidTraceId(input.traceId)) {
    throw new Error("TELEMETRY_INPUT_INVALID");
  }
  return input.traceId;
}

function parseSetEnabledPayload(value: unknown): boolean {
  const input = assertPlainObject(value, ["enabled"], false);
  if (typeof input.enabled !== "boolean") {
    throw new Error("TELEMETRY_INPUT_INVALID");
  }
  return input.enabled;
}

function parseClearPayload(value: unknown): true {
  const input = assertPlainObject(value, ["confirmed"], false);
  if (input.confirmed !== true) {
    throw new Error("TELEMETRY_CONFIRMATION_REQUIRED");
  }
  return true;
}

export function createTelemetryIpc(options: TelemetryIpcOptions) {
  const pendingClears = new Map<string, number>();
  const writeFile = options.writeFile ?? ((filePath: string, content: string) => fs.promises.writeFile(filePath, content, "utf8"));

  function authorize(event: IpcMainInvokeEvent): TelemetrySettingsWindow {
    const win = options.getSettingsWindow();
    if (
      !win ||
      win.isDestroyed() ||
      win.webContents.isDestroyed() ||
      event.sender !== win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame
    ) {
      throw new Error("TELEMETRY_FORBIDDEN");
    }
    return win;
  }

  function requireHost(): TelemetryIpcHost {
    if (!options.host) throw new Error("TELEMETRY_UNAVAILABLE");
    return options.host;
  }

  async function getDashboard(event: IpcMainInvokeEvent, value?: unknown): Promise<TelemetryDashboardSnapshot> {
    try {
      authorize(event);
      const days = parseDays(value);
      const host = requireHost();
      const result = await host.queryDashboard({ days, accountScope: options.getAccountScope() });
      authorize(event);
      return result;
    } catch (error) {
      throw new Error(safeErrorCode(error));
    }
  }

  async function listTraces(event: IpcMainInvokeEvent, value?: unknown): Promise<TelemetryTracePage> {
    try {
      authorize(event);
      const query = parseListQuery(value);
      const host = requireHost();
      const result = await host.listTraces({ ...query, accountScope: options.getAccountScope() });
      authorize(event);
      return result;
    } catch (error) {
      throw new Error(safeErrorCode(error));
    }
  }

  async function getTraceTree(event: IpcMainInvokeEvent, value?: unknown): Promise<TelemetryTraceTreeNode[] | null> {
    try {
      authorize(event);
      const traceId = parseTraceIdPayload(value);
      const host = requireHost();
      const result = await host.getTraceTree(traceId, options.getAccountScope());
      authorize(event);
      return result;
    } catch (error) {
      throw new Error(safeErrorCode(error));
    }
  }

  async function setEnabled(event: IpcMainInvokeEvent, value?: unknown): Promise<{ enabled: boolean }> {
    try {
      authorize(event);
      const enabled = parseSetEnabledPayload(value);
      const host = requireHost();
      const res = await host.setEnabled(enabled);
      return { enabled: typeof res?.enabled === "boolean" ? res.enabled : enabled };
    } catch (error) {
      throw new Error(safeErrorCode(error));
    }
  }

  async function exportOtlp(event: IpcMainInvokeEvent, value?: unknown): Promise<TelemetryExportResponse> {
    try {
      const win = authorize(event);
      const traceId = parseTraceIdPayload(value);
      const host = requireHost();
      const scope = options.getAccountScope();
      if (pendingClears.has(scope)) return { exported: false, reason: "TELEMETRY_DATA_CLEARED" };
      const exportEpoch = host.getClearEpoch?.(scope) ?? 0;
      const otlpJson = await host.exportTraceToOtlpJson(traceId, scope);
      authorize(event);
      if ((host.getClearEpoch?.(scope) ?? 0) !== exportEpoch) {
        return { exported: false, reason: "TELEMETRY_DATA_CLEARED" };
      }
      if (otlpJson === null) {
        return { exported: false, reason: "TELEMETRY_TRACE_NOT_FOUND" };
      }
      const picked = await options.showSaveDialog(win, {
        title: "导出 OTLP Trace (JSON)",
        defaultPath: `firefly-trace-${traceId.slice(0, 12)}.otlp.json`,
        filters: [{ name: "OTLP JSON", extensions: ["json"] }],
      });
      authorize(event);
      if ((host.getClearEpoch?.(scope) ?? 0) !== exportEpoch) {
        return { exported: false, reason: "TELEMETRY_DATA_CLEARED" };
      }
      if (picked.canceled || !picked.filePath) {
        return { exported: false, canceled: true };
      }
      try {
        await writeFile(picked.filePath, otlpJson);
      } catch {
        throw new Error("TELEMETRY_EXPORT_FAILED");
      }
      return { exported: true };
    } catch (error) {
      throw new Error(safeErrorCode(error));
    }
  }

  async function clear(event: IpcMainInvokeEvent, value?: unknown): Promise<{ deletedSpans: number }> {
    try {
      authorize(event);
      parseClearPayload(value);
      const host = requireHost();
      const scope = options.getAccountScope();
      pendingClears.set(scope, (pendingClears.get(scope) ?? 0) + 1);
      try {
        const result = await host.clearData(scope);
        authorize(event);
        return { deletedSpans: result.deletedSpans };
      } finally {
        const remaining = pendingClears.get(scope)! - 1;
        if (remaining) pendingClears.set(scope, remaining);
        else pendingClears.delete(scope);
      }
    } catch (error) {
      throw new Error(safeErrorCode(error));
    }
  }

  return {
    getDashboard,
    listTraces,
    getTraceTree,
    setEnabled,
    exportOtlp,
    clear,
  };
}

export function registerTelemetryIpc(
  options: TelemetryIpcOptions & {
    ipc: { handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void };
  },
) {
  const handlers = createTelemetryIpc(options);
  options.ipc.handle(IPC.TELEMETRY_GET_DASHBOARD, handlers.getDashboard);
  options.ipc.handle(IPC.TELEMETRY_LIST_TRACES, handlers.listTraces);
  options.ipc.handle(IPC.TELEMETRY_GET_TRACE_TREE, handlers.getTraceTree);
  options.ipc.handle(IPC.TELEMETRY_SET_ENABLED, handlers.setEnabled);
  options.ipc.handle(IPC.TELEMETRY_EXPORT_OTLP, handlers.exportOtlp);
  options.ipc.handle(IPC.TELEMETRY_CLEAR, handlers.clear);
  return handlers;
}
