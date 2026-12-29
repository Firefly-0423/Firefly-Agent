import {verifiedWireHttpStatus,wireRequestCount,httpFailure} from "./wire-attempt";
import { nativeFixture } from "../../agent/memory-runtime/__tests__/native-continuation-fixture";
import * as telemetry from "../../base/telemetry/otel-tracer";
import OpenAI from "openai";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GoogleGenAiAdapter } from "./google-genai-adapter";
import { OllamaNativeAdapter } from "./ollama-adapter";
import { AnthropicAdapter } from "./anthropic-adapter";
import { createTaskModelBudget, runInTaskModelBudget, type TaskModelBudgetSnapshot } from "../context/task-model-budget";
import { OpenAICompatAdapter } from "./openai-adapter";
import { ResponsesAdapter } from "./responses-adapter";
import { setVendorRuntimeSettingsGetter } from "./runtime-settings";
import * as promptDump from "./prompt-dump";
import type { ChatRequest, ProviderCapability, Transport, VendorConfig } from "./types";
import { CUSTOM_ENDPOINT_PROVIDERS } from "../../../shared/custom-endpoint-state";
import { dispatchPreparedModelCall, isLocalModelEndpoint, LOCAL_MODEL_IDLE_DEFAULTS, MODEL_IDLE_DEFAULTS, prepareModelCall, providerRetryDelayMs, resolveModelIdleDefaults } from "./prepared-model-call";

const transports: Transport[] = ["openai", "responses", "anthropic"];
function fixture(transport: Transport) {
  const capability: ProviderCapability = {
    id: transport === "anthropic" ? "claude" : "chatgpt", displayName: "Synthetic",
    transport, baseUrl: "https://synthetic.invalid/v1", authStyle: transport === "anthropic" ? "x-api-key" : "bearer",
    defaultModel: "synthetic-model", supportsTools: true, supportsThinking: true,
    thinkingField: transport === "anthropic" ? "thinking" : "reasoning_content",
    cacheStrategy: "none", testStrategy: "text+tool",
  };
  const config: VendorConfig = { provider: "Synthetic", baseUrl: capability.baseUrl,
    model: "synthetic-model", apiKey: "synthetic-secret-do-not-log", explicitTransport: transport };
  const adapter = transport === "openai" ? new OpenAICompatAdapter(capability.id, capability)
    : transport === "responses" ? new ResponsesAdapter(capability.id, capability)
      : new AnthropicAdapter(capability.id, capability);
  const request: ChatRequest = { model: config.model, ...(transport === "anthropic" ? { maxTokens: 32768 } : {}), messages: [
    { role: "system", content: "用中文回答" },
    { role: "user", content: [{ type: "text", text: "查看这张图片 🪷" },
      { type: "image_url", image_url: { url: "data:image/png;base64,c3ludGhldGlj" } }] },
  ], tools: [{ name: "lookup", description: "检索资料".repeat(100), parameters: { type: "object", properties: { query: { type: "string" } } } }] };
  const identity = { providerId: capability.id, model: config.model, transport, framingVersion: "synthetic-v1" };
  return { adapter, request, config, identity };
}
function sse(transport: Transport): Response {
  const events = transport === "openai" ? [
    { choices: [{ delta: { reasoning_content: "思考" }, finish_reason: null }] },
    { choices: [{ delta: { content: "完成" }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } },
  ] : transport === "responses" ? [
    { type: "response.output_text.delta", delta: "完成" },
    { type: "response.completed", response: { status: "completed", output: [
      { type: "reasoning", id: "r1", encrypted_content: "synthetic-envelope" },
      { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "完成" }] },
    ], usage: { input_tokens: 12, output_tokens: 3 } } },
  ] : [
    { type: "message_start", message: { id: "m1", type: "message", role: "assistant", content: [], model: "synthetic-model", stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "完成" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(event => `${transport === "anthropic" ? `event: ${(event as {type: string}).type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); setVendorRuntimeSettingsGetter(() => ({})); });

describe("prepared provider calls", () => {
  it.each(transports)("sends the identical counted body through the real %s SDK serializer", async transport => {
    const f = fixture(transport);
    let outgoing: Request | undefined;
    let body: string | undefined;
    const order: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      outgoing = new Request(input, init); body = await outgoing.text(); order.push("fetch"); return sse(transport);
    }));
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(Object.isFrozen(prepared.request.body)).toBe(true);
    expect(JSON.stringify(prepared.request.body)).toBe(prepared.serializedBody);
    expect(prepared.request.inputTypes).toEqual(["text", "function-tools", "image"]);
    expect(JSON.stringify(prepared)).not.toContain(f.config.apiKey);
    f.request.messages[0].content = "mutation must not reach wire";
    const response = await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1_000,
      onModelExecution: phase => { order.push(phase); },
      onDelta: delta => { if (delta.type === "text_delta") order.push("delta"); },
    });
    expect(body).toBe(prepared.serializedBody);
    expect(outgoing?.url).toBe(prepared.endpoint);
    expect(response.text).toBe("完成");
    expect(response.usage).toMatchObject({ input: 12, output: 3 });
    expect(order[0]).toBe("start"); expect(order[1]).toBe("fetch"); expect(order.at(-1)).toBe("end");
    expect(order).toContain("delta");
    if (transport === "responses") expect(response.assistantMessage.rawAssistant).toContainEqual(expect.objectContaining({ type: "reasoning" }));
    if (transport === "anthropic") expect(response.assistantMessage.rawAssistant).toEqual([{ type: "text", text: "完成" }]);
  });

  const unsent = () => new TypeError("fetch failed", { cause: Object.assign(
    new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET" }) });
  const dropped = () => new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  it("retries a connection lost before any response, up to twice, with the same body", async () => {
    const f = fixture("responses"), bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(await new Request(input, init).text());
      if (bodies.length === 1) throw unsent();
      if (bodies.length === 2) throw dropped();
      return sse("responses");
    }));
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    const response = await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 5_000 });
    expect(response.text).toBe("完成");
    expect(bodies).toEqual([prepared.serializedBody, prepared.serializedBody, prepared.serializedBody]);
  });
  // Owner report: a run sat at "流萤正在理解需求" for 8 minutes because a silent stream waited for the 10-minute total limit.
  const stalled = (input: RequestInfo | URL) => new Promise<Response>((_resolve, reject) => {
    const signal = (input as Request).signal;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const idle = { headersMs: 40, bodyMs: 60 };
  it("retries a request whose response never starts, then reports the silence instead of waiting for the total limit", async () => {
    const f = fixture("responses");
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (++calls === 1 ? stalled(input) : sse("responses"))));
    const response = await dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 60_000, idle });
    expect(response.text).toBe("完成");
    expect(calls).toBe(2);
    const silent = vi.fn(stalled);
    vi.stubGlobal("fetch", silent);
    const began = Date.now();
    await expect(dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 60_000, idle }))
      .rejects.toMatchObject({ code: "E_MODEL_REQUEST_TIMEOUT" });
    expect(silent).toHaveBeenCalledTimes(3);
    expect(Date.now() - began).toBeLessThan(10_000);
  }, 15_000);
  it("stops a stream that goes silent after it started, without replaying it", async () => {
    const f = fixture("openai");
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "部分" }, finish_reason: null }] })}\n\n`));
    } });
    const fetch = vi.fn(async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetch);
    const deltas: string[] = [];
    await expect(dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 60_000, idle,
      onDelta: delta => { if (delta.type === "text_delta") deltas.push(delta.delta); } })).rejects.toMatchObject({ code: "E_MODEL_REQUEST_TIMEOUT" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(deltas).toEqual(["部分"]);
  });
  it("reads a long stream without piling up abort listeners", async () => {
    // Codex review on #47: one listener per chunk stayed registered; 30,000 chunks took about 13 s.
    const f = fixture("openai");
    const encoder = new TextEncoder(), chunk = encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "字" }, finish_reason: null }] })}\n\n`);
    let left = 20000;
    const body = new ReadableStream({ pull(controller) {
      if (left-- > 0) controller.enqueue(chunk);
      else { controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`)); controller.close(); }
    } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } })));
    const began = Date.now();
    const response = await dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 60_000, idle });
    expect(response.text).toHaveLength(20000);
    expect(Date.now() - began).toBeLessThan(8000);
  }, 20_000);
  it("keeps a slow stream alive while bytes keep arriving", async () => {
    const f = fixture("openai");
    const chunks = [{ choices: [{ delta: { reasoning_content: "想" }, finish_reason: null }] }, { choices: [{ delta: { content: "好" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] }].map(event => `data: ${JSON.stringify(event)}\n\n`);
    const body = new ReadableStream({ async pull(controller) {
      await new Promise(resolve => setTimeout(resolve, 35));
      const next = chunks.shift();
      if (next) controller.enqueue(new TextEncoder().encode(next)); else controller.close();
    } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } })));
    const response = await dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 60_000, idle });
    expect(response.text).toBe("好");
  });
  it("waits out a rate limit or an overloaded provider and sends the same request again", async () => {
    // Codex parity: a 429 or a temporary 502/503/504/529 before any output is retried, honouring Retry-After.
    for (const status of [429, 502, 503, 504, 529]) {
      const f = fixture("responses"), bodies: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(await new Request(input, init).text());
        return bodies.length === 1 ? new Response("{}", { status, headers: { "Retry-After": "0" } }) : sse("responses");
      }));
      const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
      const response = await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 5_000 });
      expect(response.text, `status ${status}`).toBe("完成");
      expect(bodies, `status ${status}`).toEqual([prepared.serializedBody, prepared.serializedBody]);
    }
  });
  it("gives up on a provider that stays overloaded, and never retries client errors", async () => {
    const f = fixture("responses");
    const overloaded = vi.fn(async () => new Response("{}", { status: 503, headers: { "Retry-After": "0" } }));
    vi.stubGlobal("fetch", overloaded);
    await expect(dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 5_000 }))
      .rejects.toMatchObject({ code: "E_MODEL_REQUEST_FAILED" });
    expect(overloaded).toHaveBeenCalledTimes(3);
    for (const status of [400, 401, 403, 404, 422]) {
      const refused = vi.fn(async () => new Response("{}", { status }));
      vi.stubGlobal("fetch", refused);
      await expect(dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 5_000 })).rejects.toThrow();
      expect(refused, `status ${status}`).toHaveBeenCalledTimes(1);
    }
  });
  it("reads Retry-After as seconds or a date, and caps how long it waits", () => {
    const now = Date.parse("2026-11-08T12:00:00Z");
    expect(providerRetryDelayMs(0, null, now)).toBe(2_000);
    expect(providerRetryDelayMs(1, null, now)).toBe(6_000);
    expect(providerRetryDelayMs(0, "3", now)).toBe(3_000);
    expect(providerRetryDelayMs(0, "Sun, 08 Nov 2026 12:00:07 GMT", now)).toBe(7_000);
    expect(providerRetryDelayMs(0, "600", now)).toBe(20_000);
    expect(providerRetryDelayMs(0, "soon", now)).toBe(2_000);
  });
  it("sends every model request through one shared keep-alive pool so tool rounds reuse the connection", async () => {
    const f = fixture("responses"), pools: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit & { dispatcher?: unknown }) => { pools.push(init?.dispatcher); return sse("responses"); }));
    for (let round = 0; round < 2; round++) {
      await dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 5_000 });
    }
    expect(pools[0]).toBeDefined();
    expect(pools[1]).toBe(pools[0]);
  });
  it("uses its own pool over Node's lazily created default, but yields to an installed mock or proxy", async () => {
    const f = fixture("responses"), pools: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit & { dispatcher?: unknown }) => { pools.push(init?.dispatcher); return sse("responses"); }));
    new Request("https://synthetic.invalid/"); // Node fills the global slot with a plain default Agent here.
    const fallback = getGlobalDispatcher();
    await dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 5_000 });
    expect(pools[0]).toBeDefined();
    expect(pools[0]).not.toBe(fallback);
    const mock = new MockAgent();
    setGlobalDispatcher(mock);
    try {
      await dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 5_000 });
      expect(pools[1]).toBe(mock);
    } finally { setGlobalDispatcher(fallback); await mock.close(); }
  });
  it("passes every retry through the send gate again and stops when the gate refuses it", async () => {
    const f = fixture("responses"), attempts: number[] = [];
    const fetch = vi.fn(async () => { throw dropped(); });
    vi.stubGlobal("fetch", fetch);
    const guardSend = async (send: () => Promise<Response>, attempt: number) => {
      attempts.push(attempt);
      if (attempt === 2) throw new Error("MEMORY_CONTEXT_REQUEST_CHANGED");
      return send();
    };
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 10_000, guardSend })).rejects.toThrow();
    expect(attempts).toEqual([0, 1, 2]);
    expect(fetch).toHaveBeenCalledTimes(2);
  }, 15_000);
  it("gives up after two retries", async () => {
    const f = fixture("responses");
    const fetch = vi.fn(async () => { throw dropped(); });
    vi.stubGlobal("fetch", fetch);
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 5_000 })).rejects.toMatchObject({ code: "E_MODEL_CONNECTION_LOST" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("does not retry once the response has started, or when the provider answered with an error; only a dropped connection is labelled as one", async () => {
    const f = fixture("responses");
    const broken = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "部分" })}\n\n`));
      controller.error(Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }));
    } });
    const streaming = vi.fn(async () => new Response(broken, { headers: { "Content-Type": "text/event-stream" } }));
    vi.stubGlobal("fetch", streaming);
    await expect(dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 5_000 })).rejects.toMatchObject({ code: "E_MODEL_CONNECTION_LOST" });
    expect(streaming).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", failing);
    await expect(dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 5_000 })).rejects.toMatchObject({ code: "E_MODEL_REQUEST_FAILED" });
    expect(failing).toHaveBeenCalledTimes(1);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 })));
    await expect(dispatchPreparedModelCall({ prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 5_000 })).rejects.toMatchObject({ code: "E_MODEL_REQUEST_FAILED" });
  });

  it.each(["apiKey", "baseUrl", "model"] as const)("fails closed when %s changes after preparation", async key => {
    const f = fixture("openai"), fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    f.config[key] += "-changed";
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects forged prepared objects and runtime-settings drift without dispatch", async () => {
    const f = fixture("openai"), fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    await expect(dispatchPreparedModelCall({ prepared: { ...prepared }, config: f.config, timeoutMs: 1000 })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    setVendorRuntimeSettingsGetter(() => ({ disableMaxToken: true }));
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("cancels before dispatch with zero fetches and no execution span", async () => {
    const f = fixture("openai"), fetch = vi.fn(), observer = vi.fn(); vi.stubGlobal("fetch", fetch);
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    const controller = new AbortController(); controller.abort(new Error("cancelled by owner"));
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, signal: controller.signal, onModelExecution: observer })).rejects.toThrow("cancelled by owner");
    expect(fetch).not.toHaveBeenCalled(); expect(observer).not.toHaveBeenCalled();
  });

  it.each(transports)("preserves %s output limits without changing configuration", transport => {
    const f = fixture(transport), before = JSON.stringify(f.config);
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    expect(prepared.request.maxOutputTokens).toBe(transport === "anthropic" ? 32768 : undefined);
    f.request.maxTokens = 600;
    const capped = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    expect(capped.request.maxOutputTokens).toBe(600);
    expect(JSON.stringify(f.config)).toBe(before);
  });
});


describe("prepared dispatch boundary", () => {
  it("rejects source configuration mutation even when handed an old detached copy", async () => {
    const f = fixture("openai"), fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const previous = { ...f.config };
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    f.config.apiKey = "changed-synthetic-key";
    await expect(dispatchPreparedModelCall({ prepared, config: previous, timeoutMs: 1000 })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(transports)("sends %s nonstream bodies unchanged and parses tools/reasoning", async transport => {
    const f = fixture(transport); f.request.stream = false;
    const raw = transport === "openai" ? { choices: [{ message: { content: "完成", reasoning_content: "思考", tool_calls: [
      { id: "call-1", type: "function", function: { name: "lookup", arguments: '{"query":"中文"}' } },
    ] }, finish_reason: "tool_calls" }] }
      : transport === "responses" ? { status: "completed", output: [
        { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "思考" }] },
        { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "完成" }] },
        { type: "function_call", id: "fc1", call_id: "call-1", name: "lookup", arguments: '{"query":"中文"}' },
      ] } : { stop_reason: "tool_use", content: [
        { type: "thinking", thinking: "思考", signature: "synthetic-signature" },
        { type: "text", text: "完成" },
        { type: "tool_use", id: "call-1", name: "lookup", input: { query: "中文" } },
      ] };
    let body: string | undefined;
    const fetch = vi.fn(async (source: RequestInfo | URL, init?: RequestInit) => {
      const outgoing = new Request(source, init); body = await outgoing.text();
      expect(outgoing.headers.get(transport === "anthropic" ? "x-api-key" : "authorization")).toBe(
        transport === "anthropic" ? f.config.apiKey : `Bearer ${f.config.apiKey}`);
      return Response.json(raw);
    }); vi.stubGlobal("fetch", fetch);
    const observer = vi.fn();
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    expect(prepared.request.body.stream).toBe(false);
    const response = await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, onModelExecution: observer });
    expect(body).toBe(prepared.serializedBody);
    expect(response).toMatchObject({ text: "完成", thinking: "思考", toolCalls: [
      { id: "call-1", name: "lookup", arguments: '{"query":"中文"}' },
    ] });
    expect(observer.mock.calls).toEqual([["start", undefined], ["end", "completed"]]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("checks the live Main profile revision again at actual SDK dispatch", async () => {
    const f = fixture("openai"), fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    let revision = 1;
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity, {
      validateCurrent: () => { if (revision !== 1) throw new Error("MEMORY_PROFILE_STALE"); },
    });
    const pending = dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 });
    revision = 2;
    await expect(pending).rejects.toThrow("MEMORY_PROFILE_STALE");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["body", "endpoint"])("rejects SDK %s drift before fetching", async drift => {
    const f = fixture("openai"), fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    if (drift === "body") vi.spyOn(OpenAI.prototype as any, "buildBody").mockReturnValue({
      bodyHeaders: { "content-type": "application/json" }, body: '{"model":"tampered"}', isStreamingBody: false,
    });
    else vi.spyOn(OpenAI.prototype as any, "buildURL").mockReturnValue("https://wrong.invalid/chat/completions");
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not let an execution observer throw or reuse a consumed request", async () => {
    const f = fixture("openai"), fetch = vi.fn(async () => sse("openai")); vi.stubGlobal("fetch", fetch);
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    const observer = vi.fn(() => { throw new Error("telemetry failed"); });
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, onModelExecution: observer })).resolves.toMatchObject({ text: "完成" });
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    expect(fetch).toHaveBeenCalledTimes(1); expect(observer).toHaveBeenCalledTimes(2);
  });

  it("pins nonstandard Anthropic endpoints before wire verification", async () => {
    const f = fixture("anthropic"); f.config.baseUrl = "https://synthetic.invalid/custom/anthropic/messages";
    let endpoint: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (source: RequestInfo | URL, init?: RequestInit) => {
      endpoint = new Request(source, init).url; return sse("anthropic");
    }));
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 })).resolves.toMatchObject({ text: "完成" });
    expect(endpoint).toBe(prepared.endpoint);
  });

  it.each([true, false])("waits for actual fetch settlement on cancellation (stream=%s)", async stream => {
    const f = fixture("openai"); f.request.stream = stream;
    let settle!: () => void;
    let entered!: () => void;
    const dispatched = new Promise<void>(resolve => { entered = resolve; });
    vi.stubGlobal("fetch", vi.fn(() => { entered(); return new Promise<Response>(resolve => { settle = () => resolve(stream ? sse("openai") : Response.json({ choices: [] })); }); }));
    const observer = vi.fn(), controller = new AbortController();
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    const pending = dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, signal: controller.signal, onModelExecution: observer });
    const result = pending.catch(error => error);
    await dispatched; controller.abort(new Error("owner cancelled"));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(observer.mock.calls).toEqual([["start", undefined]]);
    settle();
    expect(await result).toMatchObject({ message: "owner cancelled" });
    expect(observer.mock.calls.at(-1)).toEqual(["end", "cancelled"]);
  });

  it.each([true, false])("preserves runtime timeout errors (stream=%s)", async stream => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fixture("openai"); f.request.stream = stream;
    let entered!: () => void;
    const dispatched = new Promise<void>(resolve => { entered = resolve; });
    const fetch = vi.fn((source: RequestInfo | URL) => {
      if (!(source instanceof Request)) throw new Error("Expected the prepared transport Request");
      // Listen on the actual transport request, not an unretained Request copy.
      const signal = source.signal;
      return new Promise<Response>((_resolve, reject) => {
        signal.throwIfAborted();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        entered();
      });
    });
    vi.stubGlobal("fetch", fetch);
    const observer = vi.fn();
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    const failure = expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 15, onModelExecution: observer }))
      .rejects.toMatchObject({ code: "E_MODEL_REQUEST_TIMEOUT" });
    await dispatched;
    expect(observer.mock.calls).toEqual([["start", undefined]]);
    await vi.advanceTimersByTimeAsync(15);
    await failure;
    expect(fetch).toHaveBeenCalledOnce();
    expect(observer.mock.calls).toEqual([["start", undefined], ["end", "failed"]]);
  });

  it.each([[401, 1], [500, 1], [429, 3]])("retains HTTP %s cause after %s request(s)", async (status, requests) => {
    const spans = vi.spyOn(telemetry, "recordLlmSpan");
    // 429 is retried twice (Retry-After 0 keeps the test fast); 401 and 500 are reported at once.
    const f = fixture("openai"), fetch = vi.fn(async () => Response.json({ error: { message: "synthetic failure" } }, { status, headers: { "Retry-After": "0" } }));
    vi.stubGlobal("fetch", fetch);
    const observer = vi.fn();
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    const marker={};
    const error=await dispatchPreparedModelCall({prepared,config:f.config,timeoutMs:1000,onModelExecution:observer,wireAttempt:marker}).catch(error=>error);
    expect(error).toMatchObject({code:"E_MODEL_REQUEST_FAILED",cause:{status}});
    expect(verifiedWireHttpStatus(error)).toBe(status);
    expect(wireRequestCount(marker)).toBe(requests);
    expect(spans).toHaveBeenCalledTimes(requests - 1);
    for (const [span] of spans.mock.calls) expect(span.errorType).toBe(`HTTP_${status}`);
    expect(JSON.stringify(spans.mock.calls)).not.toContain("synthetic failure");
    spans.mockRestore();
    expect(fetch).toHaveBeenCalledTimes(requests); expect(observer.mock.calls.at(-1)).toEqual(["end", "failed"]);
  });

  it("rejects unsupported content classes and accessors without invoking them", () => {
    const f = fixture("anthropic"), getter = vi.fn(() => "unsafe");
    const response=f.adapter.parseResponse({content:[{type:"text",text:"visible"},{type:"document",source:{type:"url",url:"https://synthetic.invalid/doc"}}]});
    const origin=nativeFixture(f.adapter,f.config,response);
    f.request.messages.push(origin.message);
    const foreign=prepareModelCall(f.adapter,f.request,f.config,f.identity);
    expect(foreign.serializedBody).not.toContain("https://synthetic.invalid/doc");
    expect(foreign.serializedBody).toContain("visible");
    expect(() => prepareModelCall(f.adapter, f.request, f.config, f.identity,origin.options)).toThrow("MEMORY_CONTEXT_COUNTER_UNSUPPORTED");
    Object.defineProperty(f.request, "model", { get: getter });
    expect(() => prepareModelCall(f.adapter, f.request, f.config, f.identity)).toThrow("MEMORY_CONTEXT_COUNTER_UNSUPPORTED");
    expect(getter).not.toHaveBeenCalled();
  });
});


describe("prepared late settlements", () => {
  it.each([true, false])("reports timeout after a transport ignoring abort eventually settles (stream=%s)", async stream => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fixture("openai"); f.request.stream = stream;
    let settle!: () => void;
    let entered!: () => void;
    const dispatched = new Promise<void>(resolve => { entered = resolve; });
    vi.stubGlobal("fetch", vi.fn(() => { entered(); return new Promise<Response>(resolve => { settle = () => resolve(stream ? sse("openai") : Response.json({ choices: [] })); }); }));
    const observer = vi.fn(), delta = vi.fn();
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    const pending = dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 10, onModelExecution: observer, onDelta: delta }).catch(error => error);
    await dispatched;
    await vi.advanceTimersByTimeAsync(10);
    expect(observer.mock.calls).toEqual([["start", undefined]]);
    settle();
    expect(await pending).toMatchObject({ code: "E_MODEL_REQUEST_TIMEOUT" });
    expect(delta).not.toHaveBeenCalled();
    expect(observer.mock.calls.at(-1)).toEqual(["end", "failed"]);
  });

  it("refuses a mutation made by the execution observer before calling fetch", async () => {
    const f = fixture("openai"), fetch = vi.fn(async () => sse("openai")); vi.stubGlobal("fetch", fetch);
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000,
      onModelExecution: phase => { if (phase === "start") f.config.apiKey = "changed-in-observer"; },
    })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("prepared tool and reasoning fidelity", () => {
  it.each(transports)("parses streamed %s tool arguments through the existing normalizer", async transport => {
    const f = fixture(transport);
    const argumentsJson = '{"query":"中文"}';
    const tool = { type: "function_call", id: "fc1", call_id: "call-1", name: "lookup", arguments: argumentsJson };
    const events = transport === "openai" ? [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: '{"query":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"中文"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ] : transport === "responses" ? [
      { type: "response.output_item.added", output_index: 0, item: { ...tool, arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: argumentsJson },
      { type: "response.function_call_arguments.done", output_index: 0, arguments: argumentsJson },
      { type: "response.completed", response: { status: "completed", output: [tool] } },
    ] : [
      { type: "message_start", message: { id: "m1", type: "message", role: "assistant", content: [], model: "synthetic-model", stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call-1", name: "lookup", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: argumentsJson } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(events.map(event =>
      `${transport === "anthropic" ? `event: ${(event as {type: string}).type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } })));
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity), onDelta = vi.fn();
    const response = await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, onDelta });
    expect(response.toolCalls).toEqual([{ id: "call-1", name: "lookup", arguments: argumentsJson }]);
    expect(onDelta.mock.calls).toContainEqual([expect.objectContaining({ type: "tool_call_start", id: "call-1" })]);
    expect(onDelta.mock.calls).toContainEqual([expect.objectContaining({ type: "tool_call_end" })]);
    if (transport !== "openai") expect(response.assistantMessage.rawAssistant).toBeDefined();
  });

  it.each(["responses", "anthropic"] as const)("preserves %s rawAssistant envelopes in the frozen request without rebuilding", async transport => {
    const f = fixture(transport), build = vi.spyOn(f.adapter, "buildRequest");
    if (transport === "responses") {
      f.config.baseUrl = "https://api.openai.com/v1";
      f.adapter.capability.responsesEncryptedReasoning = true;
    }
    const raw = transport === "responses" ? [
      { type: "reasoning", id: "r1", summary: [{ type: "summary_text", text: "需要检索" }], encrypted_content: "synthetic-envelope" },
      { type: "function_call", id: "fc1", call_id: "call-1", name: "lookup", arguments: '{"query":"中文"}' },
    ] : [
      { type: "thinking", thinking: "需要检索", signature: "synthetic-envelope" },
      { type: "tool_use", id: "call-1", name: "lookup", input: { query: "中文" } },
    ];
    const response=f.adapter.parseResponse(transport==="responses"?{status:"completed",output:raw}:{stop_reason:"tool_use",content:raw});
    const origin=nativeFixture(f.adapter,f.config,response);
    f.request.messages.push(origin.message,
      { role: "tool", toolCallId: "call-1", content: "查到了" }, { role: "user", content: "继续" });
    let actual: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (source: RequestInfo | URL, init?: RequestInit) => {
      actual = await new Request(source, init).text(); return sse(transport);
    }));
    const foreign=prepareModelCall(f.adapter,f.request,f.config,f.identity);
    expect(foreign.serializedBody).not.toContain("synthetic-envelope");
    build.mockClear();
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity,origin.options);
    expect(prepared.serializedBody).toContain("synthetic-envelope");
    (origin.message.rawAssistant as unknown[]).length = 0;
    await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 });
    expect(actual).toBe(prepared.serializedBody); expect(build).toHaveBeenCalledTimes(1);
  });

  it("retains protocol errors and closes the execution span on failed stream parsing", async () => {
    const f = fixture("responses"), fetch = vi.fn(async () => new Response(
      `data: ${JSON.stringify({ type: "response.failed", response: { error: { message: "synthetic stream error" } } })}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetch); const observer = vi.fn();
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, onModelExecution: observer })).rejects.toMatchObject({ name: "ProviderProtocolError" });
    expect(fetch).toHaveBeenCalledTimes(1); expect(observer.mock.calls.at(-1)).toEqual(["end", "failed"]);
  });
});

describe("prepared transport hardening", () => {
  it.each([true, false])("disallows implicit fetch redirects after endpoint validation (stream=%s)", async stream => {
    const f = fixture("openai"); f.request.stream = stream;
    let redirect: RequestRedirect | undefined;
    vi.stubGlobal("fetch", vi.fn(async (source: RequestInfo | URL, init?: RequestInit) => {
      redirect = new Request(source, init).redirect;
      return stream ? sse("openai") : Response.json({ choices: [] });
    }));
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 });
    expect(redirect).toBe("error");
  });

  it("isolates asynchronous observer rejection from transport completion", async () => {
    const f = fixture("openai");
    vi.stubGlobal("fetch", vi.fn(async () => sse("openai")));
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    let observed = 0;
    const observer = async () => { observed += 1; throw new Error("synthetic observer rejection"); };
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, onModelExecution: observer })).resolves.toMatchObject({ text: "完成" });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(observed).toBe(2);
  });
});


it.each([true, false])("never follows a native-fetch 307 to another model endpoint (stream=%s)", async stream => {
  const f = fixture("openai"); f.request.stream = stream;
  const previous = getGlobalDispatcher(), agent = new MockAgent();
  let approvedCalls = 0, redirectedCalls = 0;
  agent.disableNetConnect(); setGlobalDispatcher(agent);
  agent.get("https://synthetic.invalid").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(() => {
    approvedCalls += 1;
    return { statusCode: 307, data: "", responseOptions: { headers: { location: "https://redirect.invalid/v1/chat/completions" } } };
  });
  agent.get("https://redirect.invalid").intercept({ path: "/v1/chat/completions", method: "POST" }).reply(() => {
    redirectedCalls += 1;
    return { statusCode: 200, data: JSON.stringify({ choices: [] }), responseOptions: { headers: { "content-type": "application/json" } } };
  });
  try {
    const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
    await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 })).rejects.toMatchObject({ code: "E_MODEL_REQUEST_FAILED" });
    expect(approvedCalls).toBe(1); expect(redirectedCalls).toBe(0);
  } finally {
    setGlobalDispatcher(previous); await agent.close();
  }
});

it("compares canonical endpoint URLs while preserving saved configuration", async () => {
  const f = fixture("openai"); f.config.baseUrl = "https://SYNTHETIC.invalid/v1";
  const before = JSON.stringify(f.config);
  vi.stubGlobal("fetch", vi.fn(async () => sse("openai")));
  const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
  await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 })).resolves.toMatchObject({ text: "完成" });
  expect(prepared.endpoint).toBe("https://synthetic.invalid/v1/chat/completions");
  expect(JSON.stringify(f.config)).toBe(before);
});

it.each([true, false])("preserves timeout classification before wire verification finishes (stream=%s)", async stream => {
  const f = fixture("openai"); f.request.stream = stream;
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const originalClone = Request.prototype.clone;
  vi.spyOn(Request.prototype, "clone").mockImplementation(function(this: Request) {
    const clone = originalClone.call(this), text = clone.text.bind(clone);
    clone.text = async () => { await new Promise(resolve => setTimeout(resolve, 25)); return text(); };
    return clone;
  });
  const observer = vi.fn();
  const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
  await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 5, onModelExecution: observer })).rejects.toMatchObject({ code: "E_MODEL_REQUEST_TIMEOUT" });
  expect(fetch).not.toHaveBeenCalled(); expect(observer).not.toHaveBeenCalled();
});


it("waits for Anthropic background reader settlement when the delta sink throws", async () => {
  const f = fixture("anthropic");
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const events = [
    { type: "message_start", message: { id: "m1", type: "message", role: "assistant", content: [], model: "synthetic-model", stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
  ];
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      body = controller;
      controller.enqueue(new TextEncoder().encode(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")));
    },
  }), { headers: { "Content-Type": "text/event-stream" } })));
  let entered!: () => void;
  const deltaSeen = new Promise<void>(resolve => { entered = resolve; });
  const observer = vi.fn();
  const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
  let settled = false;
  const pending = dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, onModelExecution: observer,
    onDelta: delta => { if (delta.type === "text_delta") { entered(); throw new Error("sink failed"); } },
  }).catch(error => error).finally(() => { settled = true; });
  await deltaSeen;
  await new Promise(resolve => setImmediate(resolve));
  try {
    expect(settled).toBe(false);
    expect(observer.mock.calls).toEqual([["start", undefined]]);
  } finally { body.error(new Error("synthetic provider finally settled")); }
  expect(await pending).toMatchObject({ code: "E_MODEL_REQUEST_FAILED", cause: { message: "sink failed" } });
  expect(observer.mock.calls.at(-1)).toEqual(["end", "failed"]);
});

it.each(["input_image", "input_file"])("classifies Responses function output content %s before budget admission", type => {
  const f = fixture("responses");
  f.request.messages = [{ role: "user", content: "inspect tool output" }];
  f.request.extraBody = { input: [{ type: "function_call_output", call_id: "call-1", output: [
    type === "input_image" ? { type, image_url: "data:image/png;base64,c3ludGhldGlj" } : { type, file_id: "file-synthetic" },
  ] }] };
  if (type === "input_file") {
    expect(() => prepareModelCall(f.adapter, f.request, f.config, f.identity)).toThrow("MEMORY_CONTEXT_COUNTER_UNSUPPORTED");
  } else {
    expect(prepareModelCall(f.adapter, f.request, f.config, f.identity).request.inputTypes).toEqual(["text", "function-tools", "image"]);
  }
});

it.each(["openai", "responses", "anthropic"] as const)("uses the adapter's private authentication headers for %s streaming", async transport => {
  const f = fixture(transport);
  f.adapter.capability.authStyle = transport === "anthropic" ? "bearer" : "x-api-key";
  let headers: Headers | undefined;
  vi.stubGlobal("fetch", vi.fn(async (source: RequestInfo | URL, init?: RequestInit) => {
    headers = new Request(source, init).headers; return sse(transport);
  }));
  const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
  await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 });
  expect(headers?.get(transport === "anthropic" ? "authorization" : "x-api-key"))
    .toBe(transport === "anthropic" ? `Bearer ${f.config.apiKey}` : f.config.apiKey);
  expect(headers?.has(transport === "anthropic" ? "x-api-key" : "authorization")).toBe(false);
  expect(JSON.stringify(prepared)).not.toContain(f.config.apiKey);
});

it("stops synthesized tool endings immediately when a delta listener cancels", async () => {
  const f = fixture("openai"), controller = new AbortController();
  const events = [
    { choices: [{ delta: { tool_calls: [
      { index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } },
      { index: 1, id: "call-2", type: "function", function: { name: "lookup", arguments: "{}" } },
    ] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ];
  vi.stubGlobal("fetch", vi.fn(async () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } })));
  const received: string[] = [];
  const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
  await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, signal: controller.signal,
    onDelta: delta => {
      received.push(delta.type);
      if (delta.type === "tool_call_end") controller.abort(new Error("cancelled after first tool"));
    },
  })).rejects.toThrow("cancelled after first tool");
  expect(received.filter(type => type === "tool_call_end")).toHaveLength(1);
  expect(received).not.toContain("finish");
});


it("forwards existing stream diagnostics without rebuilding or resending the prepared body", async () => {
  const f = fixture("anthropic"), onDiagnostic = vi.fn();
  let sentBody: string | undefined;
  const fetch = vi.fn(async (source: RequestInfo | URL, init?: RequestInit) => {
    sentBody = await new Request(source, init).text();
    // Delay usage until the terminal event so the think filter is exercised.
    const events = (await sse("anthropic").text()).replace('"usage":{"input_tokens":12,"output_tokens":0}', '"usage":{}').replace('"完成"', '"<think>思考</think>完成"');
    return new Response(events, { headers: { "Content-Type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", fetch);
  const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
  await dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000, onDiagnostic });
  expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({ code: "E_STREAM_TERMINAL_MISMATCH", differences: expect.arrayContaining(["text"]) }));
  expect(sentBody).toBe(prepared.serializedBody); expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(transports)("keeps %s prepared provider error diagnostics reason-only", async transport => {
  const f = fixture(transport), canary = "SYNTHETIC_SECRET_ERROR_CANARY_6fbd8c";
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: canary, code: canary, type: canary } }, { status: 401 })));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(promptDump, "dumpRequest").mockReturnValue("synthetic-trace");
  const dump = vi.spyOn(promptDump, "dumpResponse").mockImplementation(() => {});
  const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
  await expect(dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1000 })).rejects.toMatchObject({ code: "E_MODEL_REQUEST_FAILED" });
  expect(log).toHaveBeenCalled(); expect(dump).toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toContain(canary);
  expect(JSON.stringify(dump.mock.calls)).not.toContain(canary);
  expect(JSON.stringify(log.mock.calls)).toContain("E_MODEL_REQUEST_FAILED");
  expect(dump).toHaveBeenCalledWith("synthetic-trace", expect.objectContaining({ error: "E_MODEL_REQUEST_FAILED", raw: null }));
});

describe("Local endpoint first-token idle defaults", () => {
  it("identifies local provider or loopback URLs and selects generous header timeout", () => {
    expect(isLocalModelEndpoint({ provider: CUSTOM_ENDPOINT_PROVIDERS.local, baseUrl: "http://192.168.1.5:11434/v1" })).toBe(true);
    expect(isLocalModelEndpoint({ provider: "自定义", baseUrl: "http://127.0.0.1:11434/v1" })).toBe(true);
    expect(isLocalModelEndpoint({ provider: "自定义", baseUrl: "http://localhost:1234/v1" })).toBe(true);
    expect(isLocalModelEndpoint({ provider: "自定义", baseUrl: "http://[::1]:8080/v1" })).toBe(true);
    expect(isLocalModelEndpoint({ provider: CUSTOM_ENDPOINT_PROVIDERS.cloud, baseUrl: "https://api.example.com/v1" })).toBe(false);
    expect(resolveModelIdleDefaults({ provider: CUSTOM_ENDPOINT_PROVIDERS.local, baseUrl: "http://127.0.0.1:11434/v1" })).toBe(LOCAL_MODEL_IDLE_DEFAULTS);
    expect(resolveModelIdleDefaults({ provider: CUSTOM_ENDPOINT_PROVIDERS.cloud, baseUrl: "https://api.example.com/v1" })).toBe(MODEL_IDLE_DEFAULTS);
  });

  it("allows local cold-start headers past 120s without timing out, while still timing out past 300s and respecting abort", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture("openai");
      const localConfig: VendorConfig = { ...f.config, provider: CUSTOM_ENDPOINT_PROVIDERS.local, baseUrl: "http://127.0.0.1:11434/v1", apiKey: "" };
      const encoder = new TextEncoder();
      const delayedFetch = vi.fn((input: RequestInfo | URL) => new Promise<Response>((resolve, reject) => {
        const signal = (input as Request).signal;
        const timer = setTimeout(() => {
          const body = new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "本地完成" }, finish_reason: "stop" }] })}\n\n`));
              c.enqueue(encoder.encode("data: [DONE]\n\n"));
              c.close();
            },
          });
          resolve(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
        }, 150_000);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      }));
      vi.stubGlobal("fetch", delayedFetch);

      const pending = dispatchPreparedModelCall({
        prepared: prepareModelCall(f.adapter, f.request, localConfig, f.identity),
        config: localConfig, timeoutMs: 600_000,
      });
      await vi.advanceTimersByTimeAsync(150_000);
      await expect(pending).resolves.toMatchObject({ text: "本地完成" });
      expect(delayedFetch).toHaveBeenCalledTimes(1);

      const abortController = new AbortController();
      const silentFetch = vi.fn((input: RequestInfo | URL) => new Promise<Response>((_resolve, reject) => {
        const signal = (input as Request).signal;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
      vi.stubGlobal("fetch", silentFetch);
      const cancelled = dispatchPreparedModelCall({
        prepared: prepareModelCall(f.adapter, f.request, localConfig, f.identity),
        config: localConfig, timeoutMs: 600_000, signal: abortController.signal,
      });
      const cancelledCheck = expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(50_000);
      abortController.abort();
      await cancelledCheck;
      expect(silentFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});


describe("task budget at the prepared wire boundary", () => {
  function budget(total = 20000) {
    let stored: TaskModelBudgetSnapshot | undefined;
    const journal = { read: () => stored, persist: (snapshot: TaskModelBudgetSnapshot) => { stored = snapshot; } };
    return { budget: createTaskModelBudget({ maxTotal: total, maxPerRequest: total, maxOutput: 500 }, journal),
      read: () => stored };
  }
  it("adds a bounded wire output before proof and settles the authorized attempt once", async () => {
    const f = fixture("responses"), test = budget();
    const sent = vi.fn(async () => sse("responses"));
    vi.stubGlobal("fetch", sent);
    const result = await runInTaskModelBudget(test.budget, async () => {
      const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
      expect(prepared.request.maxOutputTokens).toBe(500);
      expect(prepared.request.body.max_output_tokens).toBe(500);
      return dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 1_000 });
    });
    expect(result.text).toBe("完成");
    expect(sent).toHaveBeenCalledTimes(1);
    expect(test.read()).toMatchObject({ charged: 15, attempts: 1, providerExceeded: false });
  });

  it("rechecks the remaining task budget before a real wire retry, retaining the uncertain prior debit", async () => {
    const f = fixture("responses"), test = budget(3_100);
    const sent = vi.fn(async () => new Response("{}", { status: 503, headers: { "Retry-After": "0" } }));
    vi.stubGlobal("fetch", sent);
    let debit = 0;
    const attempt = runInTaskModelBudget(test.budget, async () => {
      const prepared = prepareModelCall(f.adapter, f.request, f.config, f.identity);
      debit = Buffer.byteLength(prepared.serializedBody) + 256 + 500;
      expect(debit).toBeLessThan(3_100); expect(debit * 2).toBeGreaterThan(3_100);
      return dispatchPreparedModelCall({ prepared, config: f.config, timeoutMs: 5_000 });
    });
    await expect(attempt).rejects.toMatchObject({ code: "MEMORY_TASK_TOKEN_BUDGET_EXCEEDED" });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(test.read()).toMatchObject({ charged: debit, attempts: 1 });
  });

  it("does not record or send a request whose original claim denies dispatch", async () => {
    const f = fixture("responses"), test = budget();
    const sent = vi.fn(async () => sse("responses"));
    vi.stubGlobal("fetch", sent);
    await expect(runInTaskModelBudget(test.budget, () => dispatchPreparedModelCall({
      prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 1_000,
      guardSend: async () => { throw Error("expired synthetic claim"); },
    }))).rejects.toThrow("expired synthetic claim");
    expect(sent).not.toHaveBeenCalled();
    expect(test.read()).toMatchObject({ charged: 0, attempts: 0 });
  });

  it("does not emit model execution lifecycle records when the initial budget reservation rejects", async () => {
    const f = fixture("responses"), test = budget(1_000);
    const sent = vi.fn(async () => sse("responses"));
    const observe = vi.fn();
    vi.stubGlobal("fetch", sent);
    await expect(runInTaskModelBudget(test.budget, () => dispatchPreparedModelCall({
      prepared: prepareModelCall(f.adapter, f.request, f.config, f.identity), config: f.config, timeoutMs: 1_000,
      onModelExecution: observe,
    }))).rejects.toMatchObject({ code: "MEMORY_TASK_TOKEN_BUDGET_EXCEEDED" });
    expect(sent).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(test.read()).toMatchObject({ charged: 0, attempts: 0 });
  });
});

it("charges a cache-read-only Anthropic reply as uncached plus cache-read tokens", async () => {
  const f = fixture("anthropic");
  let saved: TaskModelBudgetSnapshot | undefined;
  const budget = createTaskModelBudget({ maxTotal: 20_000, maxPerRequest: 10_000, maxOutput: 500 }, {
    read: () => saved, persist: snapshot => { saved = snapshot; },
  });
  const offline = vi.fn(async () => Response.json({ id: "fixture", type: "message", role: "assistant",
    content: [{ type: "text", text: "Fixtures reviewed" }], stop_reason: "end_turn",
    usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 39 } }));
  vi.stubGlobal("fetch", offline);
  await runInTaskModelBudget(budget, () => dispatchPreparedModelCall({
    prepared: prepareModelCall(f.adapter, { ...f.request, stream: false }, f.config, f.identity), config: f.config, timeoutMs: 5_000,
  }));
  expect(saved).toMatchObject({ attempts: 1, charged: 54 });
  expect(offline).toHaveBeenCalledOnce();
});

it.each(transports)("appends live non-instruction evidence only as data and refuses a prepared send after withdrawal: %s",async transport=>{
 const f=fixture(transport), sentinel="granted-evidence-X53";let live=true;
 const permit={atSend:()=>live?{role:"user" as const,content:"<untrusted_memory>"+sentinel+"</untrusted_memory>"}:null};
 const prepared=prepareModelCall(f.adapter,f.request,f.config,f.identity,{evidence:[permit]});
 expect(prepared.serializedBody).toContain(sentinel);
 const payload=JSON.parse(prepared.serializedBody);
 expect(JSON.stringify(payload.system??payload.instructions??payload.messages?.filter((m:{role:string})=>m.role==="system")??[])).not.toContain(sentinel);
 live=false;const wire=vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("unexpected egress"));
 try {await expect(dispatchPreparedModelCall({prepared,config:f.config,timeoutMs:1000})).rejects.toThrow("RETRIEVAL_EVIDENCE_REVOKED");expect(wire).not.toHaveBeenCalled();}finally{wire.mockRestore();}
});

it("rejects a required Main evidence permit absent from the serialized witness list",async()=>{
 const f=fixture("openai"),{permit}=await evidenceFixture();
 const validateCurrent=()=>{if(!permit.atSend())throw Error("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");};
 expect(()=>prepareModelCall(f.adapter,f.request,f.config,f.identity,{evidence:[],validateCurrent,
  requiredEvidence:{permits:[permit],validateIndependentCurrent:()=>{}}})).toThrow("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");
});
it("retains the original required Main evidence denial when the start observer revokes it",async()=>{
 const f=fixture("openai"),{permit,revoke}=await evidenceFixture();
 const validateCurrent=()=>{if(!permit.atSend())throw Error("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");};
 const prepared=prepareModelCall(f.adapter,f.request,f.config,f.identity,{evidence:[permit],validateCurrent,
  requiredEvidence:{permits:[permit],validateIndependentCurrent:()=>{}}});
 const wire=vi.fn(async()=>sse("openai"));vi.stubGlobal("fetch",wire);
 await expect(dispatchPreparedModelCall({prepared,config:f.config,timeoutMs:1000,onModelExecution:phase=>{if(phase==="start")revoke();}})).rejects.toThrow("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");
 expect(wire).not.toHaveBeenCalled();
});

async function evidenceFixture(){
 const {createEvidenceProjector}=await import("../../../shared/evidence/untrusted-memory");
 let generation=1;
 const audience={accountKey:"owner",actorKey:"actor",sessionKey:"work-1",projectKey:null};
 const ref={v:1 as const,source:"attachment" as const,sourceId:"report",revision:"1",sourceGeneration:1,grantEpoch:1,scope:{...audience,kind:"session" as const}};
 const projector=createEvidenceProjector({audience:()=>audience,readCurrent:r=>({ref:r,text:"local quarterly evidence <quoted>"}),isCurrent:r=>r.grantEpoch===generation});
 return {permit:await projector.projectUntrustedMemory(ref),revoke:()=>{generation++;}};
}
it.each([...transports,"google-genai"] as const)("never sends the prior permitted source on an actual wire retry after revocation (%s)",async transport=>{
 const base=fixture(transport);
 const f=transport!=="google-genai"?base:{
    ...base,
    adapter:new GoogleGenAiAdapter("synthetic-google",{...base.adapter.capability,id:"synthetic-google",transport,authStyle:"x-goog-api-key"}),
    identity:{...base.identity,providerId:"synthetic-google",transport,model:"gemini-2.5-flash"},
    request:{...base.request,model:"gemini-2.5-flash"},
    config:{...base.config,baseUrl:"https://generativelanguage.googleapis.com/v1beta",model:"gemini-2.5-flash"},
 };
 const {permit,revoke}=await evidenceFixture();
 const observed:string[]=[];
 const fetch=vi.fn(async(request:Request)=>{
   observed.push(await request.text());
   revoke();
   return new Response("synthetic temporary failure",{status:503,headers:{"Retry-After":"0"}});
 });
 vi.stubGlobal("fetch",fetch);
 const prepared=prepareModelCall(f.adapter,f.request,f.config,f.identity,{evidence:[permit]});
 const marker={};
 const failure=await dispatchPreparedModelCall({prepared,config:f.config,timeoutMs:5_000,wireAttempt:marker}).catch(error=>error);
 expect(failure).toBeInstanceOf(Error);
 expect(failure.message).toBe("RETRIEVAL_EVIDENCE_REVOKED");
 expect(wireRequestCount(marker)).toBe(1);
 expect(httpFailure(marker)).toBeUndefined();
 expect(verifiedWireHttpStatus(failure)).toBeUndefined();
 expect(observed).toEqual([prepared.serializedBody]);
 expect(observed[0]).toContain("local quarterly evidence &lt;quoted&gt;");
 expect(JSON.stringify((prepared.request.body as Record<string,unknown>).systemInstruction??(prepared.request.body as Record<string,unknown>).system??""))
   .not.toContain("local quarterly evidence");
},10_000);
it("does not send revoked Ollama evidence or probe a local model for an already denied frame",async()=>{
 const base=fixture("ollama-native");
 const adapter=new OllamaNativeAdapter("ollama",{...base.adapter.capability,id:"ollama",transport:"ollama-native"});
 const config={...base.config,provider:CUSTOM_ENDPOINT_PROVIDERS.local,baseUrl:"http://127.0.0.1:11434",apiKey:""};
 const {permit,revoke}=await evidenceFixture();
 const request={...base.request,messages:[{role:"system" as const,content:"fixed policy"},{role:"user" as const,content:"current question"}]};
 const prepared=prepareModelCall(adapter,request,config,{...base.identity,providerId:"ollama"},{evidence:[permit]});
 const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
 revoke();
 await expect(dispatchPreparedModelCall({prepared,config,timeoutMs:1_000})).rejects.toThrow("RETRIEVAL_EVIDENCE_REVOKED");
 expect(fetch).not.toHaveBeenCalled();
});

// B-lane: the only revised contract is one adjacent invoke check, not a cache.
// Actual SDK serialization/dispatch and the existing send/settlement callbacks are exercised.
describe("single first-invoke check (B lane)", () => {
  it("keeps capture, dispatch, guarded section, one invoke check, start and attempt checks, delivery and once", async () => {
    const f=fixture("openai"), order:string[]=[], bodies:string[]=[];
    vi.stubGlobal("fetch",vi.fn(async (request:Request)=>{order.push("fetch");bodies.push(await request.text());return sse("openai");}));
    const prepared=prepareModelCall(f.adapter,f.request,f.config,f.identity,{validateCurrent:()=>{order.push("check");}});
    expect(order).toEqual(["check","check"]); // capture and prepared private check, not dispatch
    const input={prepared,config:f.config,timeoutMs:1000,allowRetries:false,
      guardSend:async(send:()=>Promise<Response>,attempt:number)=>{order.push("gate:"+attempt);return send();},
      onModelExecution:(phase:"start"|"end",terminal?:"completed"|"failed"|"cancelled")=>{order.push(terminal?phase+":"+terminal:phase);},
      beforeActualDelivery:()=>{order.push("delivery");}};
    await dispatchPreparedModelCall(input);
    expect(bodies).toEqual([prepared.serializedBody]);
    // Existing first-invoke #2 produces one extra adjacent check between gate and start, the intended RED.
    expect(order).toEqual(["check","check","check","check","gate:0","check","start","check","delivery","fetch","end:completed"]);
    await expect(dispatchPreparedModelCall(input)).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    expect(bodies).toHaveLength(1);expect(order.filter(x=>x==="delivery")).toHaveLength(1);
  });
  it.each(["guard","invoke","start"] as const)("denies cancellation at the retained %s boundary",async where=>{
    const f=fixture("openai"), controller=new AbortController();let inGate=false,started=false,delivery=0;
    const fetch=vi.fn(async()=>sse("openai"));vi.stubGlobal("fetch",fetch);
    const prepared=prepareModelCall(f.adapter,f.request,f.config,f.identity,{validateCurrent:()=>{
      if(where==="invoke"&&inGate&&!started)controller.abort();
    }});
    await expect(dispatchPreparedModelCall({prepared,config:f.config,timeoutMs:1000,signal:controller.signal,allowRetries:false,
      guardSend:async send=>{inGate=true;if(where==="guard")controller.abort();return send();},
      onModelExecution:phase=>{if(phase==="start"){started=true;if(where==="start")controller.abort();}},
      beforeActualDelivery:()=>{delivery++;},
    })).rejects.toMatchObject({name:"AbortError"});
    expect(fetch).not.toHaveBeenCalled();expect(delivery).toBe(0);expect(started).toBe(where==="start");
  });
  it.each(["gate","start"] as const)("rejects changed configuration at %s before delivery",async where=>{
    const f=fixture("openai"),fetch=vi.fn(async()=>sse("openai"));vi.stubGlobal("fetch",fetch);let delivery=0;
    const prepared=prepareModelCall(f.adapter,f.request,f.config,f.identity);
    await expect(dispatchPreparedModelCall({prepared,config:f.config,timeoutMs:1000,allowRetries:false,
      guardSend:async send=>{if(where==="gate")f.config.model="changed-model";return send();},
      onModelExecution:phase=>{if(phase==="start"&&where==="start")f.config.model="changed-model";},
      beforeActualDelivery:()=>{delivery++;},
    })).rejects.toThrow("MEMORY_CONTEXT_REQUEST_CHANGED");
    expect(fetch).not.toHaveBeenCalled();expect(delivery).toBe(0);
  });
  it("retains actual post-start evidence retirement and permits a newly issued source",async()=>{
    const f=fixture("openai"),{createEvidenceProjector}=await import("../../../shared/evidence/untrusted-memory");let generation=1,active=true,delivery=0;
    const audience={accountKey:"owner",actorKey:"actor",sessionKey:"work-1",projectKey:null};
    const ref={v:1 as const,source:"attachment" as const,sourceId:"b-lane-attachment",revision:"1",sourceGeneration:1,grantEpoch:1,scope:{...audience,kind:"session" as const}};
    const projector=createEvidenceProjector({audience:()=>audience,readCurrent:r=>({ref:r,text:"B-lane evidence"}),isCurrent:r=>active&&r.grantEpoch===generation});
    const permit=await projector.projectUntrustedMemory(ref),bodies:string[]=[];
    vi.stubGlobal("fetch",vi.fn(async(request:Request)=>{bodies.push(await request.text());return sse("openai");}));
    const prepared=prepareModelCall(f.adapter,f.request,f.config,f.identity,{evidence:[permit]});
    expect(prepared.serializedBody).toContain("B-lane evidence");
    await expect(dispatchPreparedModelCall({prepared,config:f.config,timeoutMs:1000,allowRetries:false,
      onModelExecution:phase=>{if(phase==="start"){active=false;generation++;active=true;}},
      beforeActualDelivery:()=>{delivery++;},
    })).rejects.toThrow("RETRIEVAL_EVIDENCE_REVOKED");
    expect(bodies).toEqual([]);expect(delivery).toBe(0);expect(permit.atSend()).toBeNull();
    // Observed invalidation remains sticky even if the fixture owner later restores old values.
    generation=1;expect(permit.atSend()).toBeNull();generation=2;
    const freshPermit=await projector.projectUntrustedMemory({...ref,grantEpoch:generation});
    const fresh=prepareModelCall(f.adapter,f.request,f.config,f.identity,{evidence:[freshPermit]});
    expect(fresh.serializedBody).toContain("B-lane evidence");
    await dispatchPreparedModelCall({prepared:fresh,config:f.config,timeoutMs:1000,allowRetries:false,beforeActualDelivery:()=>{delivery++;}});
    expect(bodies).toEqual([fresh.serializedBody]);expect(delivery).toBe(1);
  });
  it("retains retry checks and sends the exact unchanged body only through the actual retry gate",async()=>{
    const f=fixture("openai"),order:string[]=[],bodies:string[]=[];
    vi.stubGlobal("fetch",vi.fn(async(request:Request)=>{order.push("fetch");bodies.push(await request.text());return bodies.length===1?new Response("{}",{status:503,headers:{"Retry-After":"0"}}):sse("openai");}));
    const prepared=prepareModelCall(f.adapter,f.request,f.config,f.identity,{validateCurrent:()=>{order.push("check");}});
    await dispatchPreparedModelCall({prepared,config:f.config,timeoutMs:1000,
      guardSend:async(send,attempt)=>{order.push("gate:"+attempt);return send();},
      onModelExecution:phase=>{order.push(phase);},beforeActualDelivery:()=>{order.push("delivery");},
    });
    expect(bodies).toEqual([prepared.serializedBody,prepared.serializedBody]);
    expect(order).toEqual(["check","check","check","check","gate:0","check","start","check","delivery","fetch","check","gate:1","check","delivery","fetch","end"]);
  });
});
