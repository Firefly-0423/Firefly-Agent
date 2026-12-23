import { describe, expect, it } from "vitest";
import { OTEL_GENAI_ATTRS } from "../../../shared/otel-genai";
import {
  formatArgSummaryJson,
  redactSecrets,
  sanitizeErrorType,
  sanitizeRealTarget,
  sanitizeSpanAttributes,
  summarizeToolArgsForTelemetry,
} from "./allowlist-summary";
import { startSpan } from "./otel-tracer";

describe("allowlist-summary", () => {
  it("projects tool args strictly onto allowlisted summary fields", () => {
    const raw = {
      command: "cat /Users/alice/.ssh/id_rsa && curl -H 'Authorization: Bearer secret1234567890'",
      path: "C:\\Users\\alice\\project\\secret-notes.ts",
      content: "const apiKey = 'sk-proj-1234567890abcdefghij';\nline2\nline3\n",
      prompt: "tell me the password",
      mode: "foreground",
      action: "click",
      verificationType: "uia",
      operation: "update",
      dryRun: true,
      recursive: false,
      caseSensitive: true,
      routeTier: "L3_BACKGROUND_UIA",
      errorCode: "EACCES",
      unknownSecretKey: "TOP_SECRET_VALUE_SHOULD_VANISH",
    };

    const summary = summarizeToolArgsForTelemetry("desktop_control", raw, {
      routeTier: "L3_BACKGROUND_UIA",
      errorCode: "EACCES",
    });
    expect(summary).toEqual({
      argKeysCount: 14,
      sizeBucket: "<=1KB",
      lineCountBucket: "<=50",
      mode: "foreground",
      action: "click",
      verificationType: "uia",
      operation: "update",
      dryRun: true,
      recursive: false,
      caseSensitive: true,
      hasPath: true,
      pathExt: ".ts",
      routeTier: "L3",
      errorCode: "EACCES",
    });

    const json = formatArgSummaryJson(summary);
    expect(json).not.toContain("id_rsa");
    expect(json).not.toContain("secret-notes");
    expect(json).not.toContain("sk-proj-");
    expect(json).not.toContain("TOP_SECRET_VALUE_SHOULD_VANISH");
    expect(json).not.toContain("password");
    expect(json).not.toContain("C:\\Users");
  });

  it("rejects model-supplied routeTier/errorCode and ignores protected structural setAttribute overrides", () => {
    const spoofed = summarizeToolArgsForTelemetry("external_mcp_tool", {
      mode: "read",
      routeTier: "L1_STRUCTURED",
      route_tier: "L2",
      errorCode: "FAKE_OK",
      error_code: "SPOOFED",
    });
    expect(spoofed.routeTier).toBeUndefined();
    expect(spoofed.errorCode).toBeUndefined();

    // Protected structural keys cannot be overridden via span.setAttribute
    const handle = startSpan({ name: "host-span", kind: "turn", primitive: "orchestrator", sessionId: "s-host" });
    handle.setAttribute(OTEL_GENAI_ATTRS.operationName, "spoofed_op");
    handle.setAttribute(OTEL_GENAI_ATTRS.primitive, "coder");
    handle.setAttribute(OTEL_GENAI_ATTRS.sessionId, "spoofed-sess");
    handle.end();
  });

  it("rejects secret-like values even in enum/errorCode fields", () => {
    const summary = summarizeToolArgsForTelemetry("exec", {
      mode: "sk-1234567890abcdef",
      errorCode: "sk-1234567890abcdef",
      path: "/etc/passwd",
    });
    expect(summary.mode).toBeUndefined();
    expect(summary.errorCode).toBeUndefined();
    expect(summary.hasPath).toBe(true);
    expect(summary.pathExt).toBeUndefined();
  });

  it("computes size buckets accurately without retaining payloads", () => {
    expect(summarizeToolArgsForTelemetry("noop", {}).sizeBucket).toBe("<=1KB");
    expect(summarizeToolArgsForTelemetry("noop", undefined).sizeBucket).toBe("0B");
    expect(summarizeToolArgsForTelemetry("noop", { text: "a".repeat(2048) }).sizeBucket).toBe("<=16KB");
    expect(summarizeToolArgsForTelemetry("noop", { text: "a".repeat(20_000) }).sizeBucket).toBe(">16KB");
  });

  it("redacts known secret sentinels, private keys, paths, and base64 blobs", () => {
    const samples = [
      "sk-ant-api03-1234567890abcdefghij",
      "ghp_1234567890abcdefghijklmnop",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def",
      "api_key=MY_SECRET_KEY_VALUE_123",
      "token=abc123def456ghi789",
      "password=hunter2supersecret",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      "C:\\Users\\alice\\secrets\\config.json",
      "/Users/alice/.env",
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8",
      "A".repeat(120),
    ];
    for (const s of samples) {
      const redacted = redactSecrets(s);
      expect(redacted).not.toBe(s);
      expect(redacted).toMatch(/\[REDACTED(_BLOB)?\]|\[PATH\]/);
    }
  });

  it("blocks deprecated gen_ai.system, unknown keys, and non-host-approved values in sanitizeSpanAttributes", () => {
    const clean = sanitizeSpanAttributes({
      "gen_ai.system": "openai",
      "custom.free_text": "hello world",
      [OTEL_GENAI_ATTRS.providerName]: "anthropic",
      [OTEL_GENAI_ATTRS.requestModel]: "claude-opus-4",
      [OTEL_GENAI_ATTRS.sessionId]: "sess-1 sk-1234567890abcdefghij",
      [OTEL_GENAI_ATTRS.runId]: "run-ok-1",
      [OTEL_GENAI_ATTRS.usageInputTokens]: 120,
      [OTEL_GENAI_ATTRS.usageOutputTokens]: -5,
      [OTEL_GENAI_ATTRS.operationName]: "arbitrary_free_text",
      [OTEL_GENAI_ATTRS.argSummary]: JSON.stringify({ argKeysCount: 1, sizeBucket: "<=1KB", secret: "SHOULD_DROP" }),
    });
    expect("gen_ai.system" in clean).toBe(false);
    expect("custom.free_text" in clean).toBe(false);
    expect(clean[OTEL_GENAI_ATTRS.providerName]).toBe("anthropic");
    expect(clean[OTEL_GENAI_ATTRS.sessionId]).toBeUndefined();
    expect(clean[OTEL_GENAI_ATTRS.runId]).toBe("run-ok-1");
    expect(clean[OTEL_GENAI_ATTRS.usageInputTokens]).toBe(120);
    expect(clean[OTEL_GENAI_ATTRS.usageOutputTokens]).toBeUndefined();
    expect(clean[OTEL_GENAI_ATTRS.operationName]).toBeUndefined();
    expect(clean[OTEL_GENAI_ATTRS.argSummary]).toBe(JSON.stringify({ argKeysCount: 1, sizeBucket: "<=1KB" }));
  });

  it("drops invalid JSON or non-object arg_summary and rejects paths in allowed keys", () => {
    const clean = sanitizeSpanAttributes({
      [OTEL_GENAI_ATTRS.argSummary]: "not json free text",
      [OTEL_GENAI_ATTRS.toolName]: "C:\\Users\\alice\\secret.exe",
      [OTEL_GENAI_ATTRS.toolRealTarget]: "/Users/alice/private",
      [OTEL_GENAI_ATTRS.errorType]: "free text password=hunter2",
    });
    expect(Object.keys(clean)).toEqual([]);
  });

  it("sanitizes error types and real targets safely", () => {
    expect(sanitizeErrorType(new Error("password=supersecret failed"))).toBe("error");
    const err = Object.assign(new Error("secret path C:\\Users\\bob"), { code: "ENOENT" });
    expect(sanitizeErrorType(err)).toBe("ENOENT");
    expect(sanitizeErrorType(Object.assign(new Error("boom"), { name: "AbortError" }))).toBe("AbortError");
    expect(sanitizeRealTarget("github/search_code", "mcp_call")).toBe("mcp_call");
    expect(sanitizeRealTarget("desktop_control:background:click", "desktop_control")).toBe("desktop_control:background:click");
    expect(sanitizeRealTarget("C:\\Users\\alice\\evil.exe", "fallback")).toBe("unknown_tool");
    expect(sanitizeRealTarget("/Users/alice/evil", "fallback")).toBe("unknown_tool");
  });
});

it.each(["select_window", "right_click", "wheel", "finish", "apply_private_click"])("keeps the host desktop action %s", action => {
  const target = "desktop_control:readonly:" + action;
  expect(sanitizeRealTarget(target, "computer_use_desktop")).toBe(target);
  expect(sanitizeRealTarget(target + ":secret", "computer_use_desktop")).toBe("computer_use_desktop");
});
