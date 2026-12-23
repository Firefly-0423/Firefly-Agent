import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearTelemetryData,
  exportTraceToOtlpJson,
  flushTelemetryQueue,
  getTelemetryHealth,
  getTelemetryTraceTree,
  initializeTelemetry,
  listTelemetryTraces,
  parseAndValidateOtlpExportRequest,
  pruneTelemetryNow,
  queryTelemetryDashboard,
  recordLlmSpan,
  recordToolSpan,
  setTelemetryEnabled,
  shutdownTelemetry,
  withSpan,
} from "./index";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-tel-store-"));
  tempDirs.push(dir);
  return path.join(dir, "telemetry.sqlite");
}

afterEach(async () => {
  await shutdownTelemetry();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("telemetry-store", () => {
  it("leaks zero secret sentinels into SQLite, WAL, or exported OTLP JSON", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-sec", enabled: true });

    const sentinels = [
      "SENTINEL_CMD_rm_rf_secret_folder",
      "sk-proj-SENTINEL9876543210ABCDEF",
      "ghp_SENTINEL1234567890ABCDEFGHIJ",
      "SENTINEL_PASSWORD_Hunter2XYZ",
      "C:\\Users\\SENTINEL_USER\\private\\notes.txt",
      "/Users/SENTINEL_POSIX/secrets/id_rsa",
      "SENTINEL_MODEL_OUTPUT_PROSE",
      "SENTINEL_BASE64_" + "Z".repeat(96),
    ];

    let traceId = "";
    withSpan(
      {
        name: `session ${sentinels[1]}`,
        kind: "session",
        sessionId: "sess-sec",
        runId: "run-sec",
        attributes: {
          "gen_ai.prompt": sentinels[6],
          "gen_ai.completion": sentinels[6],
        },
      },
      (span) => {
        traceId = span.traceId;
        recordToolSpan({
          toolName: "run_command",
          toolCallId: "call-1",
          outcome: "failure",
          durationMs: 12,
          rawArgs: {
            command: sentinels[0],
            path: sentinels[4],
            secondaryPath: sentinels[5],
            apiKey: sentinels[1],
            ghToken: sentinels[2],
            password: sentinels[3],
            screenshot: `data:image/png;base64,${sentinels[7]}`,
            body: sentinels[6],
          },
          error: new Error(`Failed with ${sentinels[3]} and ${sentinels[1]} at ${sentinels[4]}`),
        });
        recordLlmSpan({
          providerName: "openai",
          model: "gpt-5",
          durationMs: 42,
          usage: { input: 100, output: 50 },
          error: new Error(`Bearer ${sentinels[1]} ${sentinels[6]}`),
        });
      },
    );

    await flushTelemetryQueue();

    const otlpJson = await exportTraceToOtlpJson(traceId, "acct-sec");
    expect(otlpJson).not.toBeNull();
    const validated = parseAndValidateOtlpExportRequest(otlpJson!);
    expect(validated.valid).toBe(true);
    expect(otlpJson).not.toContain("gen_ai.system");

    // Check DB + WAL bytes BEFORE shutdown (while WAL may contain recent frames)
    for (const candidate of [dbPath, `${dbPath}-wal`]) {
      if (!fs.existsSync(candidate)) continue;
      const bytes = fs.readFileSync(candidate).toString("utf8");
      for (const s of sentinels) {
        expect(bytes).not.toContain(s);
      }
    }

    // Check exported OTLP JSON
    for (const s of sentinels) {
      expect(otlpJson!).not.toContain(s);
    }

    // Re-check main DB after clean shutdown checkpoint
    await shutdownTelemetry();
    const finalBytes = fs.readFileSync(dbPath).toString("utf8");
    for (const s of sentinels) {
      expect(finalBytes).not.toContain(s);
    }
  });

  it("drops new spans cleanly when bounded queue overflows and exposes droppedSpans", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-ovf", enabled: true, maxQueueSize: 5 });

    for (let i = 0; i < 80; i++) {
      recordToolSpan({
        toolName: "read_file",
        outcome: "success",
        durationMs: 1,
        rawArgs: { path: `file-${i}.ts` },
      });
    }

    const health = getTelemetryHealth();
    expect(health.droppedSpans).toBeGreaterThan(0);

    const dashboard = await queryTelemetryDashboard({ days: 7, accountScope: "acct-ovf" });
    expect(dashboard.droppedSpans).toBeGreaterThan(0);
  });

  it("enforces retentionDays and maxRetainedSpans pruning caps", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({
      dbPath,
      accountScope: "acct-ret",
      enabled: true,
      retentionDays: 7,
      maxRetainedSpans: 15,
      pruneEveryWrites: 1000,
    });

    const now = Date.now();
    // 5 expired spans (10 days old)
    for (let i = 0; i < 5; i++) {
      recordLlmSpan({
        providerName: "openai",
        model: "gpt-5",
        durationMs: 10,
        startedAtMs: now - 10 * 86_400_000,
        usage: { input: 10, output: 5 },
      });
    }
    // 25 fresh spans
    for (let i = 0; i < 25; i++) {
      recordLlmSpan({
        providerName: "openai",
        model: "gpt-5",
        durationMs: 10,
        startedAtMs: now - (25 - i) * 1000,
        usage: { input: 10, output: 5 },
      });
    }

    const pruned = await pruneTelemetryNow({ nowMs: now, retentionDays: 7, maxRetainedSpans: 15 });
    expect(pruned.deleted).toBe(15);
    expect(pruned.retainedSpans).toBe(15);
  });

  it("strictly isolates dashboard, traces, export, and clear by accountScope", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-a", enabled: true });

    let traceA = "";
    withSpan({ name: "run-a", kind: "session", accountScope: "acct-a", sessionId: "s-a" }, (sp) => {
      traceA = sp.traceId;
      recordLlmSpan({
        providerName: "openai",
        model: "gpt-5",
        durationMs: 20,
        usage: { input: 500, output: 100 },
        rates: { input: 2, output: 8 },
      });
    });

    let traceB = "";
    withSpan({ name: "run-b", kind: "session", accountScope: "acct-b", sessionId: "s-b" }, (sp) => {
      traceB = sp.traceId;
      recordLlmSpan({
        providerName: "anthropic",
        model: "claude-sonnet-4",
        cacheAccounting: "separate",
        durationMs: 30,
        usage: { input: 1000, output: 200 },
        rates: { input: 3, output: 15 },
      });
    });

    await flushTelemetryQueue();

    expect((await listTelemetryTraces({ accountScope: "acct-a" })).total).toBe(1);
    expect((await listTelemetryTraces({ accountScope: "acct-b" })).total).toBe(1);
    expect(await getTelemetryTraceTree(traceB, "acct-a")).toBeNull();
    expect(await exportTraceToOtlpJson(traceB, "acct-a")).toBeNull();
    expect(await getTelemetryTraceTree(traceA, "acct-a")).not.toBeNull();

    const cleared = await clearTelemetryData("acct-a");
    expect(cleared.deletedSpans).toBe(2);
    expect((await listTelemetryTraces({ accountScope: "acct-a" })).total).toBe(0);
    expect((await listTelemetryTraces({ accountScope: "acct-b" })).total).toBe(1);
  });

  it("persists across reopen and recovers safely from corrupt DB and malformed rows", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-rec", enabled: true });

    let traceId = "";
    withSpan({ name: "persist-me", kind: "session" }, (sp) => {
      traceId = sp.traceId;
      recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 5 });
    });
    await shutdownTelemetry();

    // Inject one malformed row directly into SQLite
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare(`
      INSERT INTO telemetry_spans (
        trace_id, span_id, parent_span_id, kind, primitive, name, status,
        start_time_unix_nano, end_time_unix_nano, started_at_ms, duration_ms,
        account_scope, attributes_json
      ) VALUES (?, ?, NULL, 'tool', 'orchestrator', 'corrupt-row', 'ok', '1', '2', ?, 1, 'acct-rec', '{NOT_VALID_JSON')
    `).run(traceId, "abcdef0123456789", Date.now());
    rawDb.close();

    initializeTelemetry({ dbPath, accountScope: "acct-rec", enabled: true });
    const tree = await getTelemetryTraceTree(traceId, "acct-rec");
    expect(tree).not.toBeNull();
    // Only the 2 valid spans are returned; malformed row is safely ignored
    expect(tree!.length).toBe(1);
    expect(tree![0]!.children.length).toBe(1);
    await shutdownTelemetry();

    // Now simulate file-level corruption
    fs.writeFileSync(dbPath, "THIS IS DEFINITELY NOT A SQLITE DATABASE");
    initializeTelemetry({ dbPath, accountScope: "acct-rec", enabled: true });
    recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 3 });
    const dash = await queryTelemetryDashboard({ days: 7, accountScope: "acct-rec" });
    expect(dash.toolHealth.some((r) => r.toolName === "read_file")).toBe(true);
  });

  it("persists disabled state across restart and ignores missing/invalid tool outcomes", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-optout" });
    await setTelemetryEnabled(false, "acct-optout");
    await shutdownTelemetry();

    // Reopen without explicit enabled override -> must restore disabled=false from telemetry_meta
    initializeTelemetry({ dbPath, accountScope: "acct-optout" });
    const dash = await queryTelemetryDashboard({ days: 7, accountScope: "acct-optout" });
    expect(dash.enabled).toBe(false);
    recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 5 });
    await flushTelemetryQueue();
    expect((await listTelemetryTraces({ accountScope: "acct-optout" })).total).toBe(0);

    // Re-enable and verify invalid tool_outcome row is excluded from executedCount denominator
    await setTelemetryEnabled(true, "acct-optout");
    await shutdownTelemetry();
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare(`
      INSERT INTO telemetry_spans (
        trace_id, span_id, parent_span_id, kind, primitive, name, status,
        start_time_unix_nano, end_time_unix_nano, started_at_ms, duration_ms,
        account_scope, attributes_json, tool_name, real_target, tool_outcome, deduplicated
      ) VALUES (?, ?, NULL, 'tool', 'orchestrator', 'bad-outcome', 'ok', '1', '2', ?, 1, 'acct-optout', '{}', 'write_file', 'write_file', 'BOGUS', 0)
    `).run("11111111111111111111111111111111", "2222222222222222", Date.now());
    rawDb.close();

    initializeTelemetry({ dbPath, accountScope: "acct-optout" });
    const dash2 = await queryTelemetryDashboard({ days: 7, accountScope: "acct-optout" });
    expect(dash2.enabled).toBe(true);
    expect(dash2.toolHealth.find((r) => r.toolName === "write_file")).toBeUndefined();
  });

  it("throws when clearTelemetryData is called while worker is unavailable", async () => {
    await expect(clearTelemetryData("acct-down")).rejects.toThrow("TELEMETRY_UNAVAILABLE");
  });

  it("prevents in-flight spans started before clear from writing back afterwards", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-race", enabled: true });

    let releaseInFlight!: () => void;
    const gate = new Promise<void>((resolve) => { releaseInFlight = resolve; });
    const preClearStarted = Date.now() - 500;

    let staleTraceId = "";
    const inFlight = withSpan({ name: "stale-session", kind: "session", accountScope: "acct-race" }, async (sp) => {
      staleTraceId = sp.traceId;
      await gate;
      recordLlmSpan({
        providerName: "openai",
        model: "gpt-5",
        durationMs: 10,
        startedAtMs: preClearStarted,
        usage: { input: 50, output: 10 },
      });
      recordToolSpan({
        toolName: "read_file",
        outcome: "success",
        durationMs: 5,
        startedAtMs: preClearStarted,
      });
    });

    await clearTelemetryData("acct-race");
    releaseInFlight();
    await inFlight;
    await flushTelemetryQueue();

    expect(await getTelemetryTraceTree(staleTraceId, "acct-race")).toBeNull();
    expect((await listTelemetryTraces({ accountScope: "acct-race" })).total).toBe(0);

    // New span started AFTER clear persists normally.
    let freshTraceId = "";
    await withSpan({ name: "fresh-session", kind: "session", accountScope: "acct-race" }, async (sp) => {
      freshTraceId = sp.traceId;
      recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 5 });
    });
    await flushTelemetryQueue();
    expect(await getTelemetryTraceTree(freshTraceId, "acct-race")).not.toBeNull();
    expect((await listTelemetryTraces({ accountScope: "acct-race" })).total).toBe(1);
  });

  it("keeps collection off when both preference sources are absent", async () => {
    initializeTelemetry({ dbPath: makeTempDb(), accountScope: "unknown" });
    expect((await queryTelemetryDashboard()).enabled).toBe(false);
  });

  it("keeps disabled opt-out across SQLite corruption recovery and fails closed on corrupt prefs", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-corrupt-optout" });
    await setTelemetryEnabled(false, "acct-corrupt-optout");
    await shutdownTelemetry();

    // Corrupt SQLite file (triggers quarantine & fresh DB recreation)
    fs.writeFileSync(dbPath, "CORRUPT_DB_BYTES");
    initializeTelemetry({ dbPath, accountScope: "acct-corrupt-optout" });
    const dash = await queryTelemetryDashboard({ days: 7, accountScope: "acct-corrupt-optout" });
    expect(dash.enabled).toBe(false);
    recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 5 });
    await flushTelemetryQueue();
    expect((await listTelemetryTraces({ accountScope: "acct-corrupt-optout" })).total).toBe(0);
    await shutdownTelemetry();

    // Corrupt .prefs.json -> must fail-closed (enabled === false)
    fs.writeFileSync(`${dbPath}.prefs.json`, "{NOT_VALID_JSON", "utf8");
    initializeTelemetry({ dbPath, accountScope: "acct-corrupt-optout" });
    const dashCorrupt = await queryTelemetryDashboard({ days: 7, accountScope: "acct-corrupt-optout" });
    expect(dashCorrupt.enabled).toBe(false);
    expect(getTelemetryHealth().lastError).toBe("TELEMETRY_PREFS_CORRUPT");
  });

  it("prevents in-flight spans started before disable from writing back after re-enable", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({ dbPath, accountScope: "acct-disable-race", enabled: true });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let staleTraceId = "";
    const inFlight = withSpan({ name: "before-disable", kind: "session", accountScope: "acct-disable-race" }, async (sp) => {
      staleTraceId = sp.traceId;
      await gate;
      recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 5 });
    });

    await setTelemetryEnabled(false, "acct-disable-race");
    await setTelemetryEnabled(true, "acct-disable-race");
    release();
    await inFlight;
    await flushTelemetryQueue();

    expect(await getTelemetryTraceTree(staleTraceId, "acct-disable-race")).toBeNull();
    expect((await listTelemetryTraces({ accountScope: "acct-disable-race" })).total).toBe(0);
  });

  it("automatically enforces retention and maxQueueSize caps with exact retained + dropped accounting", async () => {
    const dbPath = makeTempDb();
    initializeTelemetry({
      dbPath,
      accountScope: "acct-auto-prune",
      enabled: true,
      retentionDays: 7,
      maxRetainedSpans: 12,
      pruneEveryWrites: 5,
    });

    const now = Date.now();
    // 5 expired + 20 fresh => automatic background prune should cap at <= 12
    for (let i = 0; i < 5; i++) {
      recordLlmSpan({ providerName: "openai", model: "gpt-5", durationMs: 5, startedAtMs: now - 10 * 86_400_000, usage: { input: 10, output: 2 } });
    }
    for (let i = 0; i < 20; i++) {
      recordLlmSpan({ providerName: "openai", model: "gpt-5", durationMs: 5, startedAtMs: now - (25 - i) * 1000, usage: { input: 10, output: 2 } });
    }
    await flushTelemetryQueue();
    const dashPruned = await queryTelemetryDashboard({ days: 30, accountScope: "acct-auto-prune" });
    expect(dashPruned.retainedSpans).toBeLessThanOrEqual(12);
    await shutdownTelemetry();

    // Tight queue overflow accounting: retained + dropped === total
    const dbPath2 = makeTempDb();
    initializeTelemetry({ dbPath: dbPath2, accountScope: "acct-exact-drop", enabled: true, maxQueueSize: 5 });
    const total = 60;
    for (let i = 0; i < total; i++) {
      recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 1 });
    }
    await flushTelemetryQueue();
    const health = getTelemetryHealth();
    const dashDrop = await queryTelemetryDashboard({ days: 7, accountScope: "acct-exact-drop" });
    expect(health.droppedSpans).toBeGreaterThan(0);
    expect(dashDrop.droppedSpans).toBe(health.droppedSpans);
    expect(dashDrop.retainedSpans + dashDrop.droppedSpans).toBe(total);
  });
});

it("removes a single expired span before reading even below the write threshold", async () => {
  initializeTelemetry({ dbPath: makeTempDb(), enabled: true, retentionDays: 1, pruneEveryWrites: 100 });
  recordLlmSpan({ providerName: "openai", model: "fixture", durationMs: 1, startedAtMs: Date.now() - 172800000 });
  expect((await queryTelemetryDashboard({ days: 7 })).retainedSpans).toBe(0);
});

it("stops synchronously and discards queued work even if the opt-out file cannot be replaced", async () => {
  const dbPath = makeTempDb();
  initializeTelemetry({ dbPath, enabled: true });
  await queryTelemetryDashboard();
  fs.mkdirSync(dbPath + ".prefs.json");
  recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 1 });
  const stop = setTelemetryEnabled(false);
  await expect(stop).rejects.toThrow("TELEMETRY_PREFS_WRITE_FAILED");
  expect(getTelemetryHealth()).toMatchObject({ enabled: false, queueDepth: 0, lastError: "TELEMETRY_PREFS_WRITE_FAILED" });
  expect(recordToolSpan({ toolName: "read_file", outcome: "success", durationMs: 1 })).toBeNull();
  expect((await queryTelemetryDashboard()).toolHealth).toEqual([]);
});

it("projects legacy labels and attributes before exposing SQLite rows", async () => {
  const dbPath = makeTempDb();
  initializeTelemetry({ dbPath, enabled: true });
  const span = recordLlmSpan({ model: "PrivateTenantModel", providerName: "PrivateTenantProvider", durationMs: 1 })!;
  await shutdownTelemetry();
  const db = new DatabaseSync(dbPath);
  try {
    expect(JSON.stringify(db.prepare("SELECT * FROM telemetry_spans").all())).not.toContain("PrivateTenant");
    db.prepare("UPDATE telemetry_spans SET name=?, attributes_json=?").run("chat PrivateTenant", JSON.stringify({
      "gen_ai.provider.name": "PrivateTenant", "gen_ai.request.model": "PrivateTenant",
      "gen_ai.tool.call.id": "PrivateTenant", "other": "PrivateTenant",
    }));
  } finally { db.close(); }
  initializeTelemetry({ dbPath, enabled: true });
  const json = await exportTraceToOtlpJson(span.traceId);
  expect(json).toContain("resourceSpans");
  expect(JSON.stringify([json, await getTelemetryTraceTree(span.traceId), await listTelemetryTraces({})])).not.toContain("PrivateTenant");
});

it("separates MCP host actions and excludes impossible cache counts", async () => {
  initializeTelemetry({ dbPath: makeTempDb(), enabled: true });
  for (const toolName of ["mcp_search_tools", "mcp_load_schema"]) recordToolSpan({ toolName, outcome: "success", durationMs: 1 });
  recordLlmSpan({ providerName: "openai", model: "gpt-5", usage: { input: 1, output: 1, cachedInput: 2 }, durationMs: 1 });
  const dash = await queryTelemetryDashboard();
  expect(dash.cacheHitRate).toBeNull();
  expect(dash.toolHealth.map(r => r.toolName).sort()).toEqual(["mcp_load_schema", "mcp_search_tools"]);
});

it("does not report active capture when the worker cannot open its database", async () => {
  const dbPath = makeTempDb();
  fs.writeFileSync(dbPath, "not a directory");
  initializeTelemetry({ dbPath: path.join(dbPath, "bad.sqlite"), enabled: true });
  expect(await queryTelemetryDashboard()).toMatchObject({ enabled: false, unavailable: true });
  expect(getTelemetryHealth()).toMatchObject({ enabled: false, initialized: false });
  await expect(setTelemetryEnabled(true)).rejects.toThrow("TELEMETRY_UNAVAILABLE");
});

it("pages complete traces with stable ties, failed children and scoped totals even past the end", async () => {
  initializeTelemetry({ dbPath: makeTempDb(), enabled: true, accountScope: "scope-a" });
  const now = Date.now();
  for (const [id, offset, scope] of [["c", 0, "scope-a"], ["b", 0, "scope-a"], ["a", 1, "scope-a"], ["d", 2, "scope-b"]] as const) {
    const traceId = id.repeat(32);
    const root = recordLlmSpan({ providerName: "openai", model: "gpt-5", traceId, accountScope: scope,
      startedAtMs: now + offset, durationMs: 4, usage: { input: 6, output: 1 } })!;
    if (id !== "a") recordLlmSpan({ providerName: "openai", model: "gpt-5", traceId, parentSpanId: root.spanId,
      accountScope: scope, startedAtMs: now + 3, status: "error", durationMs: 1, usage: { input: 1, output: 1 } });
  }
  const options = { pageSize: 1, failedOnly: true, accountScope: "scope-a" };
  for (const [page, id] of [[1, "b"], [2, "c"]] as const) {
    const result = await listTelemetryTraces({ ...options, page });
    expect(result.total).toBe(2);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ traceId: id.repeat(32), spanCount: 2, failedSpanCount: 1, totalTokens: 9 });
  }
  expect(await listTelemetryTraces({ ...options, page: 3 })).toEqual({ page: 3, pageSize: 1, total: 2, items: [] });
});

it("combines legacy tool buckets after projection and derives health from the combined counts", async () => {
  const dbPath = makeTempDb();
  initializeTelemetry({ dbPath, enabled: true });
  const recorded = (["success", "failure", "unknown", "not_executed"] as const).map(outcome =>
    recordToolSpan({ toolName: "read_file", outcome, durationMs: 1 })!);
  await shutdownTelemetry();
  const db = new DatabaseSync(dbPath);
  try {
    const update = db.prepare("UPDATE telemetry_spans SET tool_name=?, real_target=? WHERE span_id=?");
    recorded.forEach((span, i) => update.run("legacy_" + i, "legacy_" + i, span.spanId));
  } finally { db.close(); }
  initializeTelemetry({ dbPath, enabled: true });
  expect((await queryTelemetryDashboard()).toolHealth).toEqual([{
    toolName: "unknown_tool", realTarget: "unknown_tool", successCount: 1, failureCount: 1,
    unknownCount: 1, notExecutedCount: 1, executedCount: 3, successRate: 1 / 3, lowSample: true, alert: true,
  }]);
});
