/**
 * Official OTLP/JSON ExportTraceServiceRequest builder and strict offline validator.
 *
 * Strictly zero HTTP/gRPC network exporters — export is in-memory JSON only,
 * handed to authorized local save-dialog writers by higher layers.
 */

import { projectSpanName, sanitizeSpanAttributes } from "./allowlist-summary";
import {
  isValidSpanId,
  isValidTraceId,
  OTEL_GENAI_SCHEMA_URL,
  OTEL_GENAI_SCOPE_NAME,
  OTEL_GENAI_SCOPE_VERSION,
  type TelemetrySpanRecord,
} from "../../../shared/otel-genai";

export type OtlpAnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpSpanStatus {
  code: 0 | 1 | 2;
  message?: string;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status: OtlpSpanStatus;
}

export interface OtlpScopeSpans {
  scope: { name: string; version?: string };
  spans: OtlpSpan[];
  schemaUrl?: string;
}

export interface OtlpResourceSpans {
  resource: { attributes: OtlpKeyValue[] };
  scopeSpans: OtlpScopeSpans[];
  schemaUrl: string;
}

export interface OtlpExportTraceServiceRequest {
  resourceSpans: OtlpResourceSpans[];
}

const DECIMAL_NANO_RE = /^[0-9]+$/;

function encodeAnyValue(value: string | number | boolean): OtlpAnyValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return { intValue: String(value) };
    }
    return { doubleValue: value };
  }
  return { stringValue: value };
}

function otlpSpanKindFor(kind: TelemetrySpanRecord["kind"]): number {
  // OTel SpanKind: INTERNAL = 1, CLIENT = 3
  return kind === "llm" ? 3 : 1;
}

function otlpStatusFor(span: TelemetrySpanRecord): OtlpSpanStatus {
  if (span.status === "ok") return { code: 1 };
  if (span.status === "cancelled") return { code: 2, message: "cancelled" };
  return { code: 2, message: span.errorType ?? "error" };
}

/** Converts normalized TelemetrySpanRecords to an OTLP/JSON ExportTraceServiceRequest (GenAI v1.37.0). */
export function buildOtlpExportRequest(
  spans: readonly TelemetrySpanRecord[],
  options?: { serviceName?: string; serviceVersion?: string },
): OtlpExportTraceServiceRequest {
  const serviceName = options?.serviceName ?? "firefly-agent";
  const serviceVersion = options?.serviceVersion ?? "0.0.0";

  const otlpSpans: OtlpSpan[] = spans.map((span) => {
    const attributes: OtlpKeyValue[] = [];
    for (const [key, value] of Object.entries(sanitizeSpanAttributes(span.attributes))) {
      // Strictly never emit deprecated gen_ai.system
      if (key === "gen_ai.system") continue;
      if (value === undefined || value === null) continue;
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      attributes.push({ key, value: encodeAnyValue(value) });
    }
    const otlpSpan: OtlpSpan = {
      traceId: span.traceId,
      spanId: span.spanId,
      ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
      name: projectSpanName(span.name),
      kind: otlpSpanKindFor(span.kind),
      startTimeUnixNano: span.startTimeUnixNano,
      endTimeUnixNano: span.endTimeUnixNano,
      attributes,
      status: otlpStatusFor(span),
    };
    return otlpSpan;
  });

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: serviceName } },
            { key: "service.version", value: { stringValue: serviceVersion } },
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: OTEL_GENAI_SCOPE_NAME,
              version: OTEL_GENAI_SCOPE_VERSION,
            },
            schemaUrl: OTEL_GENAI_SCHEMA_URL,
            spans: otlpSpans,
          },
        ],
        schemaUrl: OTEL_GENAI_SCHEMA_URL,
      },
    ],
  };
}

function validateAnyValue(value: unknown, pathLabel: string, errors: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${pathLabel}: value must be an object`);
    return;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    errors.push(`${pathLabel}: AnyValue must contain exactly one typed field`);
    return;
  }
  const key = keys[0]!;
  const inner = obj[key];
  switch (key) {
    case "stringValue":
      if (typeof inner !== "string") errors.push(`${pathLabel}.stringValue must be a string`);
      break;
    case "boolValue":
      if (typeof inner !== "boolean") errors.push(`${pathLabel}.boolValue must be a boolean`);
      break;
    case "intValue":
      if (typeof inner !== "string" || !/^-?[0-9]+$/.test(inner)) {
        errors.push(`${pathLabel}.intValue must be a decimal integer string`);
      }
      break;
    case "doubleValue":
      if (typeof inner !== "number" || !Number.isFinite(inner)) {
        errors.push(`${pathLabel}.doubleValue must be a finite number`);
      }
      break;
    default:
      errors.push(`${pathLabel}: unsupported AnyValue field "${key}"`);
  }
}

function validateKeyValues(list: unknown, pathLabel: string, errors: string[]): void {
  if (!Array.isArray(list)) {
    errors.push(`${pathLabel}: must be an array`);
    return;
  }
  for (let i = 0; i < list.length; i++) {
    const item = list[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object" || typeof item.key !== "string" || !item.key) {
      errors.push(`${pathLabel}[${i}]: must have a non-empty string key`);
      continue;
    }
    if (item.key === "gen_ai.system") {
      errors.push(`${pathLabel}[${i}]: deprecated attribute "gen_ai.system" is forbidden`);
    }
    validateAnyValue(item.value, `${pathLabel}[${i}].value`, errors);
  }
}

/**
 * Offline structural validator proving an OTLP/JSON ExportTraceServiceRequest
 * conforms to OpenTelemetry OTLP/JSON + GenAI v1.37.0 conventions.
 */
export function parseAndValidateOtlpExportRequest(
  input: string | unknown,
): { valid: true; request: OtlpExportTraceServiceRequest; spanCount: number } | { valid: false; errors: string[] } {
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch {
      return { valid: false, errors: ["Invalid JSON payload"] };
    }
  }
  const errors: string[] = [];
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, errors: ["Root must be an object"] };
  }
  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.resourceSpans) || root.resourceSpans.length === 0) {
    return { valid: false, errors: ["resourceSpans must be a non-empty array"] };
  }

  let spanCount = 0;
  for (let r = 0; r < root.resourceSpans.length; r++) {
    const rs = root.resourceSpans[r] as Record<string, unknown> | null;
    const rLabel = `resourceSpans[${r}]`;
    if (!rs || typeof rs !== "object") {
      errors.push(`${rLabel}: must be an object`);
      continue;
    }
    if (rs.schemaUrl !== OTEL_GENAI_SCHEMA_URL) {
      errors.push(`${rLabel}.schemaUrl must equal "${OTEL_GENAI_SCHEMA_URL}"`);
    }
    const resource = rs.resource as Record<string, unknown> | undefined;
    if (!resource || typeof resource !== "object") {
      errors.push(`${rLabel}.resource must be an object`);
    } else {
      validateKeyValues(resource.attributes, `${rLabel}.resource.attributes`, errors);
    }
    if (!Array.isArray(rs.scopeSpans)) {
      errors.push(`${rLabel}.scopeSpans must be an array`);
      continue;
    }
    for (let s = 0; s < rs.scopeSpans.length; s++) {
      const ss = rs.scopeSpans[s] as Record<string, unknown> | null;
      const sLabel = `${rLabel}.scopeSpans[${s}]`;
      if (!ss || typeof ss !== "object") {
        errors.push(`${sLabel}: must be an object`);
        continue;
      }
      const scope = ss.scope as Record<string, unknown> | undefined;
      if (!scope || typeof scope !== "object" || typeof scope.name !== "string" || !scope.name) {
        errors.push(`${sLabel}.scope.name must be a non-empty string`);
      }
      if (ss.schemaUrl !== OTEL_GENAI_SCHEMA_URL || scope?.name !== OTEL_GENAI_SCOPE_NAME || scope?.version !== OTEL_GENAI_SCOPE_VERSION) {
        errors.push(`${sLabel}: unexpected scope or schema`);
      }
      if (!Array.isArray(ss.spans)) {
        errors.push(`${sLabel}.spans must be an array`);
        continue;
      }
      for (let i = 0; i < ss.spans.length; i++) {
        const sp = ss.spans[i] as Record<string, unknown> | null;
        const pLabel = `${sLabel}.spans[${i}]`;
        if (!sp || typeof sp !== "object") {
          errors.push(`${pLabel}: must be an object`);
          continue;
        }
        spanCount++;
        if (!isValidTraceId(sp.traceId)) errors.push(`${pLabel}.traceId must be 32 non-zero lowercase hex chars`);
        if (!isValidSpanId(sp.spanId)) errors.push(`${pLabel}.spanId must be 16 non-zero lowercase hex chars`);
        if (sp.parentSpanId !== undefined && !isValidSpanId(sp.parentSpanId)) {
          errors.push(`${pLabel}.parentSpanId must be 16 non-zero lowercase hex chars`);
        }
        if (typeof sp.name !== "string" || !sp.name) errors.push(`${pLabel}.name must be a non-empty string`);
        if (typeof sp.kind !== "number" || !Number.isInteger(sp.kind) || sp.kind < 0 || sp.kind > 5) {
          errors.push(`${pLabel}.kind must be an integer in 0..5`);
        }
        const startOk = typeof sp.startTimeUnixNano === "string" && DECIMAL_NANO_RE.test(sp.startTimeUnixNano);
        const endOk = typeof sp.endTimeUnixNano === "string" && DECIMAL_NANO_RE.test(sp.endTimeUnixNano);
        if (!startOk) errors.push(`${pLabel}.startTimeUnixNano must be a decimal string`);
        if (!endOk) errors.push(`${pLabel}.endTimeUnixNano must be a decimal string`);
        if (startOk && endOk && BigInt(sp.endTimeUnixNano as string) < BigInt(sp.startTimeUnixNano as string)) {
          errors.push(`${pLabel}: endTimeUnixNano must be >= startTimeUnixNano`);
        }
        validateKeyValues(sp.attributes, `${pLabel}.attributes`, errors);
        const status = sp.status as Record<string, unknown> | undefined;
        if (!status || typeof status !== "object" || (status.code !== 0 && status.code !== 1 && status.code !== 2)) {
          errors.push(`${pLabel}.status.code must be 0, 1, or 2`);
        }
      }
    }
  }

  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, request: root as unknown as OtlpExportTraceServiceRequest, spanCount };
}
