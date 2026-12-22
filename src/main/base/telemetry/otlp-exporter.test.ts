import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import {
  OTEL_GENAI_ATTRS,
  OTEL_GENAI_SCHEMA_URL,
  type TelemetrySpanRecord,
} from "../../../shared/otel-genai";
import { exportTraceToOtlpJson, initializeTelemetry, recordLlmSpan, recordToolSpan, shutdownTelemetry, withSpan } from "./index";
import {
  buildOtlpExportRequest,
  parseAndValidateOtlpExportRequest,
} from "./otlp-exporter";

function sampleSpan(overrides: Partial<TelemetrySpanRecord> = {}): TelemetrySpanRecord {
  return {
    traceId: "0123456789abcdef0123456789abcdef",
    spanId: "0123456789abcdef",
    parentSpanId: null,
    kind: "llm",
    primitive: "orchestrator",
    name: "chat gpt-5",
    status: "ok",
    startTimeUnixNano: "1734770000000000000",
    endTimeUnixNano: "1734770000250000000",
    durationMs: 250,
    sessionId: "sess-1",
    runId: "run-1",
    round: 1,
    accountScope: "acct-default",
    attributes: {
      [OTEL_GENAI_ATTRS.providerName]: "openai",
      [OTEL_GENAI_ATTRS.operationName]: "chat",
      [OTEL_GENAI_ATTRS.requestModel]: "gpt-5",
      [OTEL_GENAI_ATTRS.usageInputTokens]: 1000,
      [OTEL_GENAI_ATTRS.usageOutputTokens]: 250,
      [OTEL_GENAI_ATTRS.costUsd]: 0.0125,
      [OTEL_GENAI_ATTRS.primitive]: "orchestrator",
    },
    errorType: null,
    ...overrides,
  };
}

describe("otlp-exporter", () => {
  it("builds a valid OTLP/JSON v1.37.0 ExportTraceServiceRequest with gen_ai.provider.name", () => {
    const req = buildOtlpExportRequest([
      sampleSpan(),
      sampleSpan({
        spanId: "fedcba9876543210",
        parentSpanId: "0123456789abcdef",
        kind: "tool",
        name: "execute_tool read_file",
        status: "error",
        errorType: "ENOENT",
        attributes: {
          [OTEL_GENAI_ATTRS.operationName]: "execute_tool",
          [OTEL_GENAI_ATTRS.toolName]: "read_file",
          [OTEL_GENAI_ATTRS.errorType]: "ENOENT",
        },
      }),
    ]);

    const json = JSON.stringify(req);
    expect(json).not.toContain("gen_ai.system");
    expect(json).toContain(OTEL_GENAI_SCHEMA_URL);
    expect(json).toContain(OTEL_GENAI_ATTRS.providerName);

    const parsed = parseAndValidateOtlpExportRequest(json);
    expect(parsed.valid).toBe(true);
    if (!parsed.valid) return;
    expect(parsed.spanCount).toBe(2);
    expect(parsed.request.resourceSpans[0]?.schemaUrl).toBe("https://opentelemetry.io/schemas/1.37.0");

    const llmSpan = parsed.request.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    expect(llmSpan.kind).toBe(3); // CLIENT
    expect(llmSpan.status).toEqual({ code: 1 });
    expect(llmSpan.attributes).toContainEqual({
      key: OTEL_GENAI_ATTRS.usageInputTokens,
      value: { intValue: "1000" },
    });
    expect(llmSpan.attributes).toContainEqual({
      key: OTEL_GENAI_ATTRS.costUsd,
      value: { doubleValue: 0.0125 },
    });

    const toolSpan = parsed.request.resourceSpans[0]!.scopeSpans[0]!.spans[1]!;
    expect(toolSpan.kind).toBe(1);
    expect(parsed.request.resourceSpans[0]!.scopeSpans[0]!.schemaUrl).toBe("https://opentelemetry.io/schemas/1.37.0");
    expect(toolSpan.parentSpanId).toBe("0123456789abcdef");
    expect(toolSpan.status).toEqual({ code: 2, message: "ENOENT" });
  });

  it("strips deprecated gen_ai.system on build and rejects it on validate", () => {
    const req = buildOtlpExportRequest([
      sampleSpan({
        attributes: {
          "gen_ai.system": "openai",
          [OTEL_GENAI_ATTRS.providerName]: "openai",
        },
      }),
    ]);
    const serialized = JSON.stringify(req);
    expect(serialized).not.toContain("gen_ai.system");
    expect(parseAndValidateOtlpExportRequest(serialized).valid).toBe(true);

    // Inject deprecated attribute manually and confirm validator rejects it
    const poisoned = JSON.parse(serialized);
    poisoned.resourceSpans[0].scopeSpans[0].spans[0].attributes.push({
      key: "gen_ai.system",
      value: { stringValue: "openai" },
    });
    const res = parseAndValidateOtlpExportRequest(poisoned);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.errors.some((e) => e.includes("gen_ai.system"))).toBe(true);
  });

  it("rejects malformed schemaUrl, traceId, timestamps, and AnyValue", () => {
    const bad = {
      resourceSpans: [
        {
          schemaUrl: "https://opentelemetry.io/schemas/1.20.0",
          resource: { attributes: [] },
          scopeSpans: [
            {
              scope: { name: "test" },
              spans: [
                {
                  traceId: "not-hex",
                  spanId: "0000000000000000",
                  name: "x",
                  kind: 1,
                  startTimeUnixNano: "200",
                  endTimeUnixNano: "100",
                  attributes: [{ key: "k", value: { stringValue: "a", intValue: "1" } }],
                  status: { code: 9 },
                },
              ],
            },
          ],
        },
      ],
    };
    const res = parseAndValidateOtlpExportRequest(bad);
    expect(res.valid).toBe(false);
    if (res.valid) return;
    expect(res.errors.length).toBeGreaterThanOrEqual(5);
  });

  it("decodes exported OTLP/JSON via an independent Protobuf-JSON wire decoder (GenAI v1.37.0)", () => {
    const req = buildOtlpExportRequest([
      sampleSpan(),
      sampleSpan({
        spanId: "fedcba9876543210",
        parentSpanId: "0123456789abcdef",
        kind: "tool",
        name: "execute_tool read_file",
        status: "ok",
        attributes: {
          [OTEL_GENAI_ATTRS.operationName]: "execute_tool",
          [OTEL_GENAI_ATTRS.toolName]: "read_file",
          [OTEL_GENAI_ATTRS.toolOutcome]: "success",
        },
      }),
    ]);

    // Independent offline decoder (does not import anything from otlp-exporter.ts).
    const wire = JSON.parse(JSON.stringify(req)) as Record<string, unknown>;
    const decodeAttr = (kv: unknown): [string, string | number | boolean] => {
      expect(kv).toBeTypeOf("object");
      const { key, value } = kv as { key: string; value: Record<string, unknown> };
      expect(key).toBeTypeOf("string");
      expect(key).not.toBe("gen_ai.system");
      const valueKeys = Object.keys(value);
      expect(valueKeys).toHaveLength(1);
      const vk = valueKeys[0]!;
      if (vk === "stringValue") return [key, String(value.stringValue)];
      if (vk === "boolValue") return [key, Boolean(value.boolValue)];
      if (vk === "intValue") {
        expect(String(value.intValue)).toMatch(/^-?[0-9]+$/);
        return [key, Number(value.intValue)];
      }
      if (vk === "doubleValue") {
        expect(Number.isFinite(value.doubleValue)).toBe(true);
        return [key, Number(value.doubleValue)];
      }
      throw new Error(`Unexpected AnyValue variant: ${vk}`);
    };

    expect(Array.isArray(wire.resourceSpans)).toBe(true);
    const rsList = wire.resourceSpans as Array<Record<string, unknown>>;
    expect(rsList.length).toBeGreaterThan(0);

    const decodedSpans: Array<{ name: string; traceId: string; spanId: string; parentSpanId?: string; kind: number; statusCode: number; attrs: Record<string, string | number | boolean> }> = [];
    for (const rs of rsList) {
      expect(rs.schemaUrl).toBe("https://opentelemetry.io/schemas/1.37.0");
      const resource = rs.resource as { attributes: unknown[] };
      expect(Object.fromEntries(resource.attributes.map(decodeAttr))["service.name"]).toBe("firefly-agent");
      for (const ss of rs.scopeSpans as Array<Record<string, unknown>>) {
        const scope = ss.scope as { name: string; version: string };
        expect(scope.name).toBeTruthy();
        for (const sp of ss.spans as Array<Record<string, unknown>>) {
          expect(sp.traceId).toMatch(/^[0-9a-f]{32}$/);
          expect(sp.traceId).not.toBe("0".repeat(32));
          expect(sp.spanId).toMatch(/^[0-9a-f]{16}$/);
          expect(sp.spanId).not.toBe("0".repeat(16));
          if (sp.parentSpanId !== undefined) {
            expect(sp.parentSpanId).toMatch(/^[0-9a-f]{16}$/);
          }
          expect(sp.startTimeUnixNano).toMatch(/^[0-9]+$/);
          expect(sp.endTimeUnixNano).toMatch(/^[0-9]+$/);
          expect(BigInt(sp.endTimeUnixNano as string) >= BigInt(sp.startTimeUnixNano as string)).toBe(true);
          const status = sp.status as { code: number };
          expect([0, 1, 2]).toContain(status.code);
          const attrs = Object.fromEntries((sp.attributes as unknown[]).map(decodeAttr));
          if (attrs["gen_ai.operation.name"] === "chat") {
            expect(attrs["gen_ai.provider.name"]).toBeTruthy();
          }
          decodedSpans.push({
            name: String(sp.name),
            traceId: String(sp.traceId),
            spanId: String(sp.spanId),
            ...(sp.parentSpanId ? { parentSpanId: String(sp.parentSpanId) } : {}),
            kind: Number(sp.kind),
            statusCode: status.code,
            attrs,
          });
        }
      }
    }

    expect(decodedSpans).toHaveLength(2);
    expect(decodedSpans[0]!.attrs["gen_ai.provider.name"]).toBe("openai");
    expect(decodedSpans[0]!.attrs["gen_ai.usage.input_tokens"]).toBe(1000);
    expect(decodedSpans[1]!.parentSpanId).toBe(decodedSpans[0]!.spanId);
  });

  it("validates end-to-end exportTraceToOtlpJson() output against an independent Ajv OTLP/JSON v1.37.0 schema", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "firefly-otlp-ajv-"));
    const dbPath = path.join(dir, "telemetry.sqlite");
    try {
      initializeTelemetry({ dbPath, accountScope: "acct-ajv", enabled: true });
      let traceId = "";
      await withSpan({ name: "session", kind: "session", sessionId: "sess-ajv", runId: "run-ajv" }, async (sp) => {
        traceId = sp.traceId;
        recordLlmSpan({
          providerName: "openai",
          model: "gpt-5",
          durationMs: 40,
          usage: { input: 200, output: 50, cachedInput: 40 },
          rates: { input: 2, output: 8, cacheRead: 0.5 },
        });
        recordToolSpan({
          toolName: "read_file",
          outcome: "success",
          durationMs: 5,
          rawArgs: { path: "C:\\secret\\file.ts", mode: "read" },
        });
      });

      const exported = await exportTraceToOtlpJson(traceId, "acct-ajv");
      expect(exported).not.toBeNull();
      const doc = JSON.parse(exported!) as unknown;

      const ajv = new Ajv({ allErrors: true, strict: false });
      const keyValueSchema = {
        type: "object",
        required: ["key", "value"],
        additionalProperties: false,
        properties: {
          key: { type: "string", minLength: 1, not: { const: "gen_ai.system" } },
          value: {
            oneOf: [
              { type: "object", required: ["stringValue"], additionalProperties: false, properties: { stringValue: { type: "string" } } },
              { type: "object", required: ["boolValue"], additionalProperties: false, properties: { boolValue: { type: "boolean" } } },
              { type: "object", required: ["intValue"], additionalProperties: false, properties: { intValue: { type: "string", pattern: "^-?[0-9]+$" } } },
              { type: "object", required: ["doubleValue"], additionalProperties: false, properties: { doubleValue: { type: "number" } } },
            ],
          },
        },
      };
      const validate = ajv.compile({
        type: "object",
        required: ["resourceSpans"],
        additionalProperties: false,
        properties: {
          resourceSpans: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              required: ["resource", "scopeSpans", "schemaUrl"],
              additionalProperties: false,
              properties: {
                schemaUrl: { const: "https://opentelemetry.io/schemas/1.37.0" },
                resource: {
                  type: "object",
                  required: ["attributes"],
                  additionalProperties: false,
                  properties: { attributes: { type: "array", items: keyValueSchema } },
                },
                scopeSpans: {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    required: ["scope", "spans"],
                    additionalProperties: false,
                    properties: {
                      scope: {
                        type: "object",
                        required: ["name"],
                        additionalProperties: false,
                        properties: { name: { type: "string", minLength: 1 }, version: { type: "string" } },
                      },
                      schemaUrl: { type: "string" },
                      spans: {
                        type: "array",
                        minItems: 1,
                        items: {
                          type: "object",
                          required: ["traceId", "spanId", "name", "kind", "startTimeUnixNano", "endTimeUnixNano", "attributes", "status"],
                          additionalProperties: false,
                          properties: {
                            traceId: { type: "string", pattern: "^[0-9a-f]{32}$", not: { const: "0".repeat(32) } },
                            spanId: { type: "string", pattern: "^[0-9a-f]{16}$", not: { const: "0".repeat(16) } },
                            parentSpanId: { type: "string", pattern: "^[0-9a-f]{16}$", not: { const: "0".repeat(16) } },
                            name: { type: "string", minLength: 1 },
                            kind: { type: "integer", minimum: 0, maximum: 5 },
                            startTimeUnixNano: { type: "string", pattern: "^[0-9]+$" },
                            endTimeUnixNano: { type: "string", pattern: "^[0-9]+$" },
                            attributes: { type: "array", items: keyValueSchema },
                            status: {
                              type: "object",
                              required: ["code"],
                              additionalProperties: false,
                              properties: { code: { enum: [0, 1, 2] }, message: { type: "string" } },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      const ok = validate(doc);
      expect(ok, JSON.stringify(validate.errors)).toBe(true);
      expect(exported!).not.toContain("C:\\secret\\file.ts");
    } finally {
      await shutdownTelemetry();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
