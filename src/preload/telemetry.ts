import type {} from "electron";
import { IPC } from "../shared/ipc-channels";
import type {
  TelemetryDashboardSnapshot,
  TelemetryTracePage,
  TelemetryTraceTreeNode,
} from "../shared/otel-genai";

export interface TelemetryIpcRenderer {
  invoke: (channel: string, ...args: unknown[]) => Promise<any>;
}

export interface TelemetryTraceListQuery {
  page?: number;
  pageSize?: number;
  failedOnly?: boolean;
  runId?: string;
  sessionId?: string;
}

export interface TelemetryExportResult {
  exported: boolean;
  canceled?: boolean;
  reason?: string;
}

export interface TelemetryToggleResult {
  enabled: boolean;
}

export interface TelemetryClearResult {
  deletedSpans: number;
}

export function createTelemetryApi(ipcRenderer: TelemetryIpcRenderer) {
  return {
    getDashboard: (days?: number): Promise<TelemetryDashboardSnapshot> => {
      const payload = days === undefined ? {} : { days };
      return ipcRenderer.invoke(IPC.TELEMETRY_GET_DASHBOARD, payload);
    },
    listTraces: (query?: TelemetryTraceListQuery): Promise<TelemetryTracePage> => {
      const payload: TelemetryTraceListQuery = {};
      if (query && typeof query === "object") {
        if (query.page !== undefined) payload.page = query.page;
        if (query.pageSize !== undefined) payload.pageSize = query.pageSize;
        if (query.failedOnly !== undefined) payload.failedOnly = query.failedOnly;
        if (query.runId !== undefined) payload.runId = query.runId;
        if (query.sessionId !== undefined) payload.sessionId = query.sessionId;
      }
      return ipcRenderer.invoke(IPC.TELEMETRY_LIST_TRACES, payload);
    },
    getTraceTree: (traceId: string): Promise<TelemetryTraceTreeNode[] | null> => {
      return ipcRenderer.invoke(IPC.TELEMETRY_GET_TRACE_TREE, { traceId });
    },
    setEnabled: (enabled: boolean): Promise<TelemetryToggleResult> => {
      return ipcRenderer.invoke(IPC.TELEMETRY_SET_ENABLED, { enabled });
    },
    exportOtlp: (traceId: string): Promise<TelemetryExportResult> => {
      return ipcRenderer.invoke(IPC.TELEMETRY_EXPORT_OTLP, { traceId });
    },
    clear: (confirmed: boolean): Promise<TelemetryClearResult> => {
      return ipcRenderer.invoke(IPC.TELEMETRY_CLEAR, { confirmed });
    },
  };
}
