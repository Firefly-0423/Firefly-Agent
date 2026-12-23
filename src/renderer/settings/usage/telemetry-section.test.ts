// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelemetryDashboardSnapshot, TelemetryTracePage, TelemetryTraceTreeNode } from "../../../shared/otel-genai";

const modal = vi.hoisted(() => ({ showConfirm: vi.fn(async () => true) }));
vi.mock("../shared/modal", () => modal);

import { disposeTelemetrySection, mountTelemetrySection, type TelemetryBridge } from "./telemetry-section";

const TRACE_ID = "0123456789abcdef0123456789abcdef";

function makeDashboard(overrides: Partial<TelemetryDashboardSnapshot> = {}): TelemetryDashboardSnapshot {
  return {
    days: 7,
    generatedAt: 1_700_000_000_000,
    enabled: true,
    cacheHitRate: null,
    cacheReadTokens: 0,
    cacheTotalInputTokens: 0,
    toolHealth: [
      {
        toolName: "mcp_call",
        realTarget: "fs/read_file",
        executedCount: 0,
        successCount: 0,
        failureCount: 0,
        unknownCount: 0,
        notExecutedCount: 3,
        successRate: null,
        lowSample: false,
        alert: false,
      },
      {
        toolName: "desktop_control",
        realTarget: "desktop_control:background:click",
        executedCount: 4,
        successCount: 3,
        failureCount: 1,
        unknownCount: 0,
        notExecutedCount: 0,
        successRate: 0.75,
        lowSample: true,
        alert: true,
      },
    ],
    primitiveUsage: [
      {
        primitive: "orchestrator",
        spanCount: 2,
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 100,
        cacheCreationTokens: 0,
        totalTokens: 1200,
        costUsd: null,
        costComplete: false,
      },
    ],
    latency: [
      { stage: "turn", count: 2, p50Ms: 120, p95Ms: 450 },
      { stage: "ttft", count: 2, p50Ms: 80, p95Ms: 210 },
    ],
    totalCostUsd: null,
    costComplete: false,
    droppedSpans: 5,
    queueDepth: 2,
    retainedSpans: 42,
    ...overrides,
  };
}

function makeTraces(): TelemetryTracePage {
  return {
    items: [
      {
        traceId: TRACE_ID,
        rootSpanId: "0123456789abcdef",
        sessionId: "s-1",
        runId: "r-1",
        name: "agent.turn",
        status: "error",
        startedAtMs: 1_700_000_000_000,
        durationMs: 320,
        spanCount: 3,
        failedSpanCount: 1,
        totalTokens: 1200,
        costUsd: null,
        primitive: "orchestrator",
      },
    ],
    total: 1,
    page: 1,
    pageSize: 10,
  };
}

function makeTree(): TelemetryTraceTreeNode[] {
  return [
    {
      traceId: TRACE_ID,
      spanId: "0123456789abcdef",
      parentSpanId: null,
      kind: "turn",
      primitive: "orchestrator",
      name: "agent.turn",
      status: "error",
      startTimeUnixNano: "1000",
      endTimeUnixNano: "2000",
      durationMs: 320,
      sessionId: "s-1",
      runId: "r-1",
      round: 1,
      accountScope: "profile:test:abc",
      attributes: {},
      errorType: "tool_error",
      children: [
        {
          traceId: TRACE_ID,
          spanId: "fedcba9876543210",
          parentSpanId: "0123456789abcdef",
          kind: "tool",
          primitive: "desktop_operator",
          name: "desktop_control",
          status: "error",
          startTimeUnixNano: "1100",
          endTimeUnixNano: "1500",
          durationMs: 120,
          sessionId: "s-1",
          runId: "r-1",
          round: 2,
          accountScope: "profile:test:abc",
          attributes: {
            "firefly.tool.real_target": "desktop_control:background:click",
            "firefly.arg_summary": "action=click,sizeBucket=<=1KB",
          },
          errorType: "timeout",
          children: [],
        },
      ],
    },
  ];
}

let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  modal.showConfirm.mockClear();
  modal.showConfirm.mockResolvedValue(true);
});
afterEach(() => {
  disposeTelemetrySection(host);
  host.remove();
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("telemetry debug section", () => {
  it("renders health, dropped badge, null cache/cost dashes, tool alerts, lowSample, and not_executed separately", async () => {
    const bridge: TelemetryBridge = {
      getDashboard: vi.fn(async () => makeDashboard()),
      listTraces: vi.fn(async () => makeTraces()),
      getTraceTree: vi.fn(async () => makeTree()),
      setEnabled: vi.fn(async (enabled) => ({ enabled })),
      exportOtlp: vi.fn(async () => ({ exported: true })),
      clear: vi.fn(async () => ({ deletedSpans: 42 })),
    };

    await mountTelemetrySection(host, bridge);

    expect(host.textContent).toContain("保留 42 spans · 队列 2");
    expect(host.textContent).toContain("丢弃 5");
    expect(host.textContent).toContain("Prompt Cache 命中率 —");
    expect(host.textContent).toContain("总费用 —");
    expect(host.textContent).toContain("拦截/未执行");
    expect(host.textContent).toContain("fs/read_file");
    expect(host.textContent).toContain("告警 (<95%)");
    expect(host.textContent).toContain("样本不足");
    expect(host.querySelector(".telemetry-row--alert")?.textContent).toContain("desktop_control:background:click");
    // 0 executed samples MUST show —, never 100%
    const zeroSampleRow = [...host.querySelectorAll("tbody tr")].find((tr) => tr.textContent?.includes("fs/read_file"));
    expect(zeroSampleRow?.textContent).not.toContain("100%");
    expect(zeroSampleRow?.children[4]?.textContent).toBe("—");
    // Latency stages
    expect(host.textContent).toContain("ttft");
    expect(host.textContent).toContain("210ms");
    // All 6 primitives shown
    for (const primitive of ["orchestrator", "researcher", "coder", "desktop_operator", "independent_reviewer", "compaction"]) {
      expect(host.textContent).toContain(primitive);
    }
  });

  it("expands nested trace tree with round, primitive, real target, arg summary, errorType, and exports OTLP", async () => {
    const getTraceTree = vi.fn(async () => makeTree());
    const exportOtlp = vi.fn(async () => ({ exported: true }));
    await mountTelemetrySection(host, {
      getDashboard: async () => makeDashboard({ droppedSpans: 0 }),
      listTraces: async () => makeTraces(),
      getTraceTree,
      exportOtlp,
    });

    expect(host.textContent).not.toContain("丢弃");
    host.querySelector<HTMLButtonElement>('[data-telemetry-action="toggle-tree"]')!.click();
    await flush();
    expect(getTraceTree).toHaveBeenCalledWith(TRACE_ID);
    expect(host.textContent).toContain("round=2");
    expect(host.textContent).toContain("desktop_operator");
    expect(host.textContent).toContain("target=desktop_control:background:click");
    expect(host.textContent).toContain("args=action=click,sizeBucket=<=1KB");
    expect(host.textContent).toContain("error=timeout");

    host.querySelector<HTMLButtonElement>('[data-telemetry-action="export-otlp"]')!.click();
    await flush();
    expect(exportOtlp).toHaveBeenCalledWith(TRACE_ID);
    expect(host.textContent).toContain("已导出 OTLP JSON");
  });

  it("filters failed-only traces, toggles enabled, and gates clear behind showConfirm", async () => {
    const listTraces = vi.fn(async () => makeTraces());
    const setEnabled = vi.fn(async (enabled: boolean) => ({ enabled }));
    const clear = vi.fn(async () => ({ deletedSpans: 10 }));
    await mountTelemetrySection(host, {
      getDashboard: async () => makeDashboard(),
      listTraces,
      setEnabled,
      clear,
    });

    const failedCheckbox = host.querySelector<HTMLInputElement>('[data-telemetry-action="toggle-failed"]')!;
    failedCheckbox.checked = true;
    failedCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(listTraces).toHaveBeenLastCalledWith({ page: 1, pageSize: 10, failedOnly: true });

    const toggleCheckbox = host.querySelector<HTMLInputElement>('[data-telemetry-action="toggle-enabled"]')!;
    toggleCheckbox.checked = false;
    toggleCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(setEnabled).toHaveBeenCalledWith(false);

    modal.showConfirm.mockResolvedValueOnce(false);
    host.querySelector<HTMLButtonElement>('[data-telemetry-action="clear"]')!.click();
    await flush();
    expect(clear).not.toHaveBeenCalled();

    host.querySelector<HTMLButtonElement>('[data-telemetry-action="clear"]')!.click();
    await flush();
    await flush();
    expect(modal.showConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ dangerous: true }));
    expect(clear).toHaveBeenCalledWith(true);
  });

  it("shows a visible role=alert error without wiping traces when clear or toggle fails", async () => {
    const setEnabled = vi.fn(async () => { throw new Error("TELEMETRY_UNAVAILABLE"); });
    const clear = vi.fn(async () => { throw new Error("TELEMETRY_CLEAR_FAILED"); });
    await mountTelemetrySection(host, {
      getDashboard: async () => makeDashboard(),
      listTraces: async () => makeTraces(),
      getTraceTree: async () => makeTree(),
      setEnabled,
      clear,
    });

    // Clear failure keeps trace list visible and renders role=alert error
    host.querySelector<HTMLButtonElement>('[data-telemetry-action="clear"]')!.click();
    await flush();
    await flush();
    const clearAlert = host.querySelector<HTMLElement>('[role="alert"]');
    expect(clearAlert?.textContent).toContain("清空观测数据失败，数据未被清除，请重试");
    expect(host.textContent).toContain("agent.turn");

    // Toggle failure reverts checkbox and renders role=alert error
    const toggle = host.querySelector<HTMLInputElement>('[data-telemetry-action="toggle-enabled"]')!;
    toggle.checked = false;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    const toggleAfter = host.querySelector<HTMLInputElement>('[data-telemetry-action="toggle-enabled"]')!;
    expect(toggleAfter.checked).toBe(true);
    expect(host.querySelector<HTMLElement>('[role="alert"]')?.textContent).toContain("切换观测开关失败");
  });

  it("shows capture as stopped when saving opt-out fails after the host disables it", async () => {
    let enabled = true;
    await mountTelemetrySection(host, {
      getDashboard: async () => ({ ...makeDashboard(), enabled }),
      listTraces: async () => makeTraces(),
      setEnabled: async () => { enabled = false; throw Error("TELEMETRY_PREFS_WRITE_FAILED"); },
    });
    host.querySelector<HTMLInputElement>('[data-telemetry-action="toggle-enabled"]')!.click();
    await flush();
    expect(host.querySelector<HTMLInputElement>('[data-telemetry-action="toggle-enabled"]')!.checked).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("关闭偏好未保存");
  });

  it("reports an unavailable worker separately from an empty dashboard", async () => {
    await mountTelemetrySection(host, {
      getDashboard: async () => ({ ...makeDashboard(), enabled: false, unavailable: true, droppedSpans: 0 }),
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("观测服务不可用");
    expect(host.textContent).not.toContain("写入正常");
  });

  it("shows a visible role=alert message when OTLP export is invalidated by clear", async () => {
    await mountTelemetrySection(host, {
      getDashboard: async () => makeDashboard(),
      listTraces: async () => makeTraces(),
      exportOtlp: vi.fn(async () => ({ exported: false, reason: "TELEMETRY_DATA_CLEARED" })),
    });
    host.querySelector<HTMLButtonElement>('[data-telemetry-action="export-otlp"]')!.click();
    await flush();
    expect(host.querySelector<HTMLElement>('[role="alert"]')?.textContent).toContain("数据已清空，导出已失效");
  });

  it("cleans up DOM and listeners on disposeTelemetrySection", async () => {
    const setEnabled = vi.fn(async (enabled: boolean) => ({ enabled }));
    const dispose = await mountTelemetrySection(host, {
      getDashboard: async () => makeDashboard(),
      listTraces: async () => makeTraces(),
      setEnabled,
    });
    dispose();
    expect(host.children).toHaveLength(0);
  });
});
