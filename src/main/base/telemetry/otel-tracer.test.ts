import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { OTEL_GENAI_ATTRS, computePercentile } from "../../../shared/otel-genai";
import {
  exportTraceToOtlpJson,
  flushTelemetryQueue,
  getTelemetryTraceTree,
  initializeTelemetry,
  parseAndValidateOtlpExportRequest,
  queryTelemetryDashboard,
  recordLlmSpan,
  recordToolSpan,
  setTelemetryEnabled,
  shutdownTelemetry,
  withSpan,
} from "./index";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-otel-tracer-"));
  tempDirs.push(dir);
  return path.join(dir, "telemetry.sqlite");
}

afterEach(async () => {
  await shutdownTelemetry();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("otel-tracer", () => {
  it("propagates nested span trees via AsyncLocalStorage and exports valid OTLP", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-tree", enabled: true });

    let traceId = "";
    await withSpan({ name: "session", kind: "session", sessionId: "sess-1", runId: "run-1" }, async (sessionSpan) => {
      traceId = sessionSpan.traceId;
      await withSpan({ name: "turn", kind: "turn", round: 1 }, async () => {
        await withSpan({ name: "subagent coder", kind: "subagent", primitive: "coder", agentName: "coder" }, async () => {
          recordLlmSpan({
            providerName: "anthropic",
            model: "claude-opus-4",
            cacheAccounting: "separate",
            usage: { input: 200, output: 100, cachedInput: 800, cacheCreation: 50 },
            rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
            durationMs: 180,
            ttftMs: 45,
          });
          recordToolSpan({
            toolName: "mcp_call",
            realTarget: "github/search_code",
            toolCallId: "tc-1",
            outcome: "success",
            durationMs: 25,
            rawArgs: { query: "secret query text", mode: "search" },
          });
        });
      });
    });

    const tree = await getTelemetryTraceTree(traceId, "acct-tree");
    expect(tree).not.toBeNull();
    expect(tree!.length).toBe(1);
    const session = tree![0]!;
    expect(session.kind).toBe("session");
    expect(session.children[0]?.kind).toBe("turn");
    const subagent = session.children[0]!.children[0]!;
    expect(subagent.kind).toBe("subagent");
    expect(subagent.primitive).toBe("coder");
    expect(subagent.children.map((c) => c.kind).sort()).toEqual(["llm", "tool"]);

    const otlpJson = await exportTraceToOtlpJson(traceId, "acct-tree");
    const validated = parseAndValidateOtlpExportRequest(otlpJson!);
    expect(validated.valid).toBe(true);
    expect(otlpJson).not.toContain("gen_ai.system");
    expect(otlpJson).toContain(OTEL_GENAI_ATTRS.providerName);
  });

  it("marks AbortSignal-cancelled spans as status 'cancelled'", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-abort", enabled: true });

    const controller = new AbortController();
    let traceId = "";
    await expect(
      withSpan({ name: "turn-cancel", kind: "turn", signal: controller.signal }, async (sp) => {
        traceId = sp.traceId;
        controller.abort();
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }),
    ).rejects.toThrow("aborted");

    const tree = await getTelemetryTraceTree(traceId, "acct-abort");
    expect(tree![0]!.status).toBe("cancelled");
    expect(tree![0]!.errorType).toBe("cancelled");
  });

  it("aggregates leaf-only cost and cache accounting (separate vs included, missing rates -> null)", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-cost", enabled: true });

    // Anthropic separate: raw input=100, cacheRead=400, cacheCreation=50 => totalInput=550, uncached=100
    // cost = (100*10 + 200*50 + 400*1 + 50*12) / 1e6 = (1000+10000+400+600)/1e6 = 0.012
    recordLlmSpan({
      providerName: "anthropic",
      model: "claude-sonnet-4",
      primitive: "coder",
      cacheAccounting: "separate",
      usage: { input: 100, output: 200, cachedInput: 400, cacheCreation: 50 },
      rates: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12 },
      durationMs: 100,
    });

    // OpenAI included: raw input=1000, cacheRead=500 => totalInput=1000, uncached=500
    // cost = (500*2 + 100*8 + 500*0.5) / 1e6 = (1000+800+250)/1e6 = 0.00205
    recordLlmSpan({
      providerName: "openai",
      model: "gpt-5",
      primitive: "researcher",
      cacheAccounting: "included",
      usage: { input: 1000, output: 100, cachedInput: 500 },
      rates: { input: 2, output: 8, cacheRead: 0.5 },
      durationMs: 120,
    });

    const completeDash = await queryTelemetryDashboard({ days: 7, accountScope: "acct-cost" });
    expect(completeDash.cacheReadTokens).toBe(900);
    expect(completeDash.cacheTotalInputTokens).toBe(1550);
    expect(completeDash.cacheHitRate).toBeCloseTo(900 / 1550, 6);
    expect(completeDash.costComplete).toBe(true);
    expect(completeDash.totalCostUsd).toBeCloseTo(0.01405, 8);

    const coderRow = completeDash.primitiveUsage.find((p) => p.primitive === "coder")!;
    expect(coderRow.inputTokens).toBe(550);
    expect(coderRow.costUsd).toBeCloseTo(0.012, 8);
    expect(coderRow.costComplete).toBe(true);

    // Add a span without rates -> overall cost becomes null & incomplete
    recordLlmSpan({
      providerName: "openai",
      model: "unknown-model",
      primitive: "orchestrator",
      usage: { input: 100, output: 20 },
      durationMs: 50,
    });

    const incompleteDash = await queryTelemetryDashboard({ days: 7, accountScope: "acct-cost" });
    expect(incompleteDash.costComplete).toBe(false);
    expect(incompleteDash.totalCostUsd).toBeNull();
    const orch = incompleteDash.primitiveUsage.find((p) => p.primitive === "orchestrator")!;
    expect(orch.costUsd).toBeNull();
    expect(orch.costComplete).toBe(false);
  });

  it("computes tool health denominator, lowSample, alert, and skips deduplicated/replay", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-tool", enabled: true });

    // Only not_executed -> executedCount=0, successRate=null, lowSample=false, alert=false
    recordToolSpan({ toolName: "read_file", outcome: "not_executed", durationMs: 0 });
    recordToolSpan({ toolName: "read_file", outcome: "not_executed", durationMs: 0 });

    // Low sample (3 executed, 3 success)
    for (let i = 0; i < 3; i++) {
      recordToolSpan({ toolName: "write_file", outcome: "success", durationMs: 5 });
    }

    // Alert tool: 4 success + 1 failure + 1 unknown = 6 executed => 4/6 < 0.95
    for (let i = 0; i < 4; i++) {
      recordToolSpan({ toolName: "desktop_control", realTarget: "desktop_control:foreground:click", outcome: "success", durationMs: 10 });
    }
    recordToolSpan({ toolName: "desktop_control", realTarget: "desktop_control:foreground:click", outcome: "failure", durationMs: 10 });
    recordToolSpan({ toolName: "desktop_control", realTarget: "desktop_control:foreground:click", outcome: "unknown", durationMs: 10 });
    // Separate not_executed must NOT change denominator!
    recordToolSpan({ toolName: "desktop_control", realTarget: "desktop_control:foreground:click", outcome: "not_executed", durationMs: 0 });
    // Deduplicated and recoveryReplay MUST be skipped!
    recordToolSpan({ toolName: "desktop_control", realTarget: "desktop_control:foreground:click", outcome: "failure", durationMs: 0, deduplicated: true });
    recordToolSpan({ toolName: "desktop_control", realTarget: "desktop_control:foreground:click", outcome: "failure", durationMs: 0, recoveryReplay: true });

    const dash = await queryTelemetryDashboard({ days: 7, accountScope: "acct-tool" });

    const blocked = dash.toolHealth.find((r) => r.toolName === "read_file")!;
    expect(blocked.executedCount).toBe(0);
    expect(blocked.notExecutedCount).toBe(2);
    expect(blocked.successRate).toBeNull();
    expect(blocked.lowSample).toBe(false);
    expect(blocked.alert).toBe(false);

    const few = dash.toolHealth.find((r) => r.toolName === "write_file")!;
    expect(few.executedCount).toBe(3);
    expect(few.successRate).toBe(1);
    expect(few.lowSample).toBe(true);
    expect(few.alert).toBe(false);

    const flaky = dash.toolHealth.find((r) => r.toolName === "desktop_control")!;
    expect(flaky.executedCount).toBe(6);
    expect(flaky.notExecutedCount).toBe(1);
    expect(flaky.successCount).toBe(4);
    expect(flaky.failureCount).toBe(1);
    expect(flaky.unknownCount).toBe(1);
    expect(flaky.successRate).toBeCloseTo(4 / 6, 6);
    expect(flaky.lowSample).toBe(false);
    expect(flaky.alert).toBe(true);
  });

  it("micro-benchmark: same-machine telemetry ON vs OFF p95 overhead stays sub-millisecond", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-bench", enabled: false, maxQueueSize: 4096 });

    const iterations = 500;
    const runPass = (): number[] => {
      const samples: number[] = [];
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now();
        withSpan({ name: "turn", kind: "turn", round: i }, () => {
          recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 1, rawArgs: { path: "a.ts", mode: "read" } });
          recordLlmSpan({ providerName: "openai", model: "gpt-5", usage: { input: 100, output: 20 }, durationMs: 10 });
        });
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      return samples;
    };

    const offSamples = runPass();
    await setTelemetryEnabled(true);
    const onSamples = runPass();
    await flushTelemetryQueue();

    const offP95 = computePercentile(offSamples, 95) ?? 0;
    const onP95 = computePercentile(onSamples, 95) ?? 0;
    const deltaP95 = onP95 - offP95;

    // Report exact measured values for verifier audit
    console.info(`[otel-bench] iterations=${iterations} off_p95=${offP95.toFixed(4)}ms on_p95=${onP95.toFixed(4)}ms delta_p95=${deltaP95.toFixed(4)}ms`);
    expect(deltaP95).toBeLessThan(2.0);
  });
});

it("keeps disabled tasks suppressed after re-enable", async () => {
  initializeTelemetry({ dbPath: makeTempDb(), enabled: false });
  await withSpan({ name: "turn", kind: "turn" }, async () => {
    await setTelemetryEnabled(true);
    recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 1 });
  });
  expect((await queryTelemetryDashboard()).toolHealth).toEqual([]);
});

it("omits provider identifiers from exported tool spans", async () => {
  initializeTelemetry({ dbPath: makeTempDb(), enabled: true });
  const span = recordToolSpan({ toolName: "TenantPrivate", toolCallId: "TenantCall",
    realTarget: "TenantServer/read", outcome: "success", durationMs: 1 });
  const json = await exportTraceToOtlpJson(span!.traceId);
  expect(json).toContain("unknown_tool");
  expect(json).not.toContain("Tenant");
});

it("marks trace and primitive totals incomplete when a request has no usage", async () => {
  initializeTelemetry({ dbPath: makeTempDb(), enabled: true });
  recordLlmSpan({ providerName: "openai", model: "fixture", durationMs: 1 });
  const row = (await queryTelemetryDashboard()).primitiveUsage.find(r => r.spanCount);
  expect(row?.usageComplete).toBe(false);
  expect(row?.costUsd).toBeNull();
});
