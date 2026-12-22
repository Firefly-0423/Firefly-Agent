import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
import type { TelemetryDashboardSnapshot, TelemetryTracePage, TelemetryTraceTreeNode } from "../../../shared/otel-genai";
import { createTelemetryIpc, registerTelemetryIpc, type TelemetryIpcHost, type TelemetrySettingsWindow } from "./telemetry-ipc";

const VALID_TRACE_ID = "0123456789abcdef0123456789abcdef";

function createDashboard(days = 7): TelemetryDashboardSnapshot {
  return {
    days,
    generatedAt: 1_700_000_000_000,
    enabled: true,
    cacheHitRate: 0.5,
    cacheReadTokens: 500,
    cacheTotalInputTokens: 1000,
    toolHealth: [],
    primitiveUsage: [],
    latency: [],
    totalCostUsd: null,
    costComplete: false,
    droppedSpans: 0,
    queueDepth: 0,
    retainedSpans: 12,
  };
}

function createTracePage(): TelemetryTracePage {
  return { items: [], total: 0, page: 1, pageSize: 20 };
}

function createTree(): TelemetryTraceTreeNode[] {
  return [{
    traceId: VALID_TRACE_ID,
    spanId: "0123456789abcdef",
    parentSpanId: null,
    kind: "turn",
    primitive: "orchestrator",
    name: "turn",
    status: "ok",
    startTimeUnixNano: "1000",
    endTimeUnixNano: "2000",
    durationMs: 1,
    sessionId: "s-1",
    runId: "r-1",
    round: 1,
    accountScope: "profile:test:abc",
    attributes: {},
    errorType: null,
    children: [],
  }];
}

function setup(overrides: { host?: TelemetryIpcHost | null; accountScope?: string; destroyed?: boolean } = {}) {
  const mainFrame = { name: "mainFrame" };
  const webContents = {
    isDestroyed: vi.fn(() => Boolean(overrides.destroyed)),
    mainFrame,
  };
  const win: TelemetrySettingsWindow = {
    isDestroyed: vi.fn(() => Boolean(overrides.destroyed)),
    webContents,
  };
  const event = { sender: webContents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const host: TelemetryIpcHost = overrides.host === undefined ? {
    queryDashboard: vi.fn(async ({ days }) => createDashboard(days)),
    listTraces: vi.fn(async () => createTracePage()),
    getTraceTree: vi.fn(async () => createTree()),
    setEnabled: vi.fn(),
    exportTraceToOtlpJson: vi.fn(async () => '{"resourceSpans":[]}'),
    clearData: vi.fn(async () => ({ deletedSpans: 7 })),
  } : overrides.host!;
  const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: "C:/exports/trace.otlp.json" }));
  const writeFile = vi.fn(async () => undefined);
  const handlers = createTelemetryIpc({
    getSettingsWindow: () => win,
    getAccountScope: () => overrides.accountScope ?? "profile:test:scope1",
    host: overrides.host === null ? null : host,
    showSaveDialog,
    writeFile,
  });
  return { handlers, host, win, event, mainFrame, showSaveDialog, writeFile };
}

describe("telemetry IPC authorization and validation", () => {
  it("registers all 6 telemetry IPC channels", () => {
    const registered: string[] = [];
    const { win } = setup();
    registerTelemetryIpc({
      ipc: { handle: (channel) => { registered.push(channel); } },
      getSettingsWindow: () => win,
      getAccountScope: () => "profile:test:scope1",
      host: null,
      showSaveDialog: async () => ({ canceled: true }),
    });
    expect(registered).toEqual([
      IPC.TELEMETRY_GET_DASHBOARD,
      IPC.TELEMETRY_LIST_TRACES,
      IPC.TELEMETRY_GET_TRACE_TREE,
      IPC.TELEMETRY_SET_ENABLED,
      IPC.TELEMETRY_EXPORT_OTLP,
      IPC.TELEMETRY_CLEAR,
    ]);
  });

  it("rejects calls from a wrong sender, subframe, or destroyed settings window with TELEMETRY_FORBIDDEN", async () => {
    const { handlers, host, event, mainFrame } = setup();
    const wrongSender = { sender: {}, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
    const subframe = { sender: event.sender, senderFrame: { name: "iframe" } } as unknown as IpcMainInvokeEvent;
    const missingFrame = { sender: event.sender, senderFrame: null } as unknown as IpcMainInvokeEvent;

    for (const bad of [wrongSender, subframe, missingFrame]) {
      await expect(handlers.getDashboard(bad, { days: 7 })).rejects.toThrow("TELEMETRY_FORBIDDEN");
      await expect(handlers.listTraces(bad, {})).rejects.toThrow("TELEMETRY_FORBIDDEN");
      await expect(handlers.getTraceTree(bad, { traceId: VALID_TRACE_ID })).rejects.toThrow("TELEMETRY_FORBIDDEN");
      await expect(handlers.setEnabled(bad, { enabled: false })).rejects.toThrow("TELEMETRY_FORBIDDEN");
      await expect(handlers.exportOtlp(bad, { traceId: VALID_TRACE_ID })).rejects.toThrow("TELEMETRY_FORBIDDEN");
      await expect(handlers.clear(bad, { confirmed: true })).rejects.toThrow("TELEMETRY_FORBIDDEN");
    }

    const destroyed = setup({ destroyed: true });
    await expect(destroyed.handlers.getDashboard(destroyed.event, { days: 7 })).rejects.toThrow("TELEMETRY_FORBIDDEN");
    expect(host.queryDashboard).not.toHaveBeenCalled();
    expect(host.clearData).not.toHaveBeenCalled();
  });

  it("validates dashboard days and injects Main-owned accountScope while rejecting accountScope overrides", async () => {
    const { handlers, host, event } = setup({ accountScope: "profile:dev:owned" });
    await expect(handlers.getDashboard(event, { days: 1 })).resolves.toMatchObject({ days: 1 });
    await expect(handlers.getDashboard(event)).resolves.toMatchObject({ days: 7 });
    await expect(handlers.getDashboard(event, { days: 30 })).resolves.toMatchObject({ days: 30 });
    expect(host.queryDashboard).toHaveBeenLastCalledWith({ days: 30, accountScope: "profile:dev:owned" });

    await expect(handlers.getDashboard(event, { days: 14 })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
    await expect(handlers.getDashboard(event, { days: 7, accountScope: "other" })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
  });

  it("clamps pageSize to 1..50, validates filters, and scopes trace listing in Main", async () => {
    const { handlers, host, event } = setup({ accountScope: "profile:dev:s1" });
    await handlers.listTraces(event, { page: 2, pageSize: 200, failedOnly: true, runId: "r-1", sessionId: "s-1" });
    expect(host.listTraces).toHaveBeenLastCalledWith({
      page: 2,
      pageSize: 50,
      failedOnly: true,
      runId: "r-1",
      sessionId: "s-1",
      accountScope: "profile:dev:s1",
    });

    await handlers.listTraces(event, { page: 1, pageSize: 0 });
    expect(host.listTraces).toHaveBeenLastCalledWith({
      page: 1,
      pageSize: 1,
      accountScope: "profile:dev:s1",
    });

    await expect(handlers.listTraces(event, { page: 0 })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
    await expect(handlers.listTraces(event, { page: 1, accountScope: "evil" })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
    await expect(handlers.listTraces(event, { runId: "bad\u0000id" })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
  });

  it("validates traceId as lowercase 32-hex for tree lookup and export", async () => {
    const { handlers, host, event, showSaveDialog } = setup();
    await expect(handlers.getTraceTree(event, { traceId: VALID_TRACE_ID })).resolves.toHaveLength(1);
    expect(host.getTraceTree).toHaveBeenCalledWith(VALID_TRACE_ID, "profile:test:scope1");

    for (const badId of ["short", "0".repeat(32), VALID_TRACE_ID.toUpperCase(), `${VALID_TRACE_ID}a`, "../etc/passwd"]) {
      await expect(handlers.getTraceTree(event, { traceId: badId })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
      await expect(handlers.exportOtlp(event, { traceId: badId })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
    }
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it("toggles telemetry enabled strictly with boolean input and awaits async persistence", async () => {
    const { handlers, host, event } = setup();
    let persisted = false;
    vi.mocked(host.setEnabled).mockImplementationOnce(async (next: boolean) => {
      await Promise.resolve();
      persisted = true;
      return { enabled: next };
    });
    await expect(handlers.setEnabled(event, { enabled: false })).resolves.toEqual({ enabled: false });
    expect(persisted).toBe(true);
    expect(host.setEnabled).toHaveBeenCalledWith(false);
    await expect(handlers.setEnabled(event, { enabled: "false" })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
  });

  it("exports OTLP/JSON only through dialog.showSaveDialog and rejects renderer-supplied file paths", async () => {
    const { handlers, host, event, win, showSaveDialog, writeFile } = setup();
    await expect(handlers.exportOtlp(event, { traceId: VALID_TRACE_ID, filePath: "C:/evil.json" })).rejects.toThrow("TELEMETRY_INPUT_INVALID");
    expect(writeFile).not.toHaveBeenCalled();

    const exported = await handlers.exportOtlp(event, { traceId: VALID_TRACE_ID });
    expect(exported).toEqual({ exported: true });
    expect(host.exportTraceToOtlpJson).toHaveBeenCalledWith(VALID_TRACE_ID, "profile:test:scope1");
    expect(showSaveDialog).toHaveBeenCalledWith(win, expect.objectContaining({
      defaultPath: `firefly-trace-${VALID_TRACE_ID.slice(0, 12)}.otlp.json`,
      filters: [{ name: "OTLP JSON", extensions: ["json"] }],
    }));
    expect(writeFile).toHaveBeenCalledWith("C:/exports/trace.otlp.json", '{"resourceSpans":[]}');

    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: "" });
    writeFile.mockClear();
    await expect(handlers.exportOtlp(event, { traceId: VALID_TRACE_ID })).resolves.toEqual({ exported: false, canceled: true });
    expect(writeFile).not.toHaveBeenCalled();

    vi.mocked(host.exportTraceToOtlpJson).mockResolvedValueOnce(null);
    await expect(handlers.exportOtlp(event, { traceId: VALID_TRACE_ID })).resolves.toEqual({
      exported: false,
      reason: "TELEMETRY_TRACE_NOT_FOUND",
    });
  });

  it("invalidates an in-flight OTLP export when clear runs while the save dialog is open", async () => {
    let epoch = 1;
    const { handlers, host, event, showSaveDialog, writeFile } = setup();
    host.getClearEpoch = () => epoch;
    showSaveDialog.mockImplementationOnce(async () => {
      // Simulate clearData running concurrently while user is picking a file path.
      epoch += 1;
      return { canceled: false, filePath: "C:/exports/stale.otlp.json" };
    });

    await expect(handlers.exportOtlp(event, { traceId: VALID_TRACE_ID })).resolves.toEqual({
      exported: false,
      reason: "TELEMETRY_DATA_CLEARED",
    });
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("requires explicit confirmed: true for clear and sanitizes unexpected host errors", async () => {
    const { handlers, host, event } = setup();
    await expect(handlers.clear(event, {})).rejects.toThrow("TELEMETRY_CONFIRMATION_REQUIRED");
    await expect(handlers.clear(event, { confirmed: false })).rejects.toThrow("TELEMETRY_CONFIRMATION_REQUIRED");
    await expect(handlers.clear(event, { confirmed: "true" })).rejects.toThrow("TELEMETRY_CONFIRMATION_REQUIRED");
    expect(host.clearData).not.toHaveBeenCalled();

    await expect(handlers.clear(event, { confirmed: true })).resolves.toEqual({ deletedSpans: 7 });
    expect(host.clearData).toHaveBeenCalledWith("profile:test:scope1");

    vi.mocked(host.clearData).mockRejectedValueOnce(new Error("TELEMETRY_CLEAR_FAILED"));
    await expect(handlers.clear(event, { confirmed: true })).rejects.toThrow("TELEMETRY_CLEAR_FAILED");

    vi.mocked(host.queryDashboard).mockRejectedValueOnce(new Error("secret internal SQLITE_PATH=C:/secret"));
    await expect(handlers.getDashboard(event, { days: 7 })).rejects.toThrow("TELEMETRY_FAILED");
  });

  it("rejects with TELEMETRY_UNAVAILABLE when host is null", async () => {
    const { handlers, event } = setup({ host: null });
    await expect(handlers.getDashboard(event, { days: 7 })).rejects.toThrow("TELEMETRY_UNAVAILABLE");
  });
});

it("rejects export before reading a snapshot while clear is pending", async () => {
  const { handlers, host, event, writeFile } = setup();
  const clearing = handlers.clear(event, { confirmed: true });
  const exporting = handlers.exportOtlp(event, { traceId: VALID_TRACE_ID });
  await clearing;
  expect(await exporting).toEqual({ exported: false, reason: "TELEMETRY_DATA_CLEARED" });
  expect(host.exportTraceToOtlpJson).not.toHaveBeenCalled();
  expect(writeFile).not.toHaveBeenCalled();
});
