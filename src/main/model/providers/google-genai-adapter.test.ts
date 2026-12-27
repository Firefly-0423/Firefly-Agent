import { nativeFixture } from "../../agent/memory-runtime/__tests__/native-continuation-fixture";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapterForConfig } from "./index";
import { prepareModelCall, dispatchPreparedModelCall } from "./prepared-model-call";
import { resolveModelsUrl, fetchVendorModels } from "../config/fetch-vendor-models";
import type { ChatMessage, ChatRequest, VendorConfig } from "./types";

const config = {
  provider: "Gemini（Google）", baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  model: "gemini-fixture", apiKey: "synthetic-fixture-key", explicitTransport: "google-genai",
} as const satisfies VendorConfig;
const request: ChatRequest = {
  model: config.model, messages: [{ role: "user", content: "weather for Paris?" }],
  tools: [{ name: "weather", description: "Look up weather", parameters: { type: "object", properties: { city: { type: "string" } } } }],
};
const identity = { transport: "google-genai", framingVersion: "fixture-v1", model: config.model, providerId: "gemini" };
const frame = (parts: object[], details: object = {}) => ({ candidates: [{ index: 0, content: { role: "model", parts }, ...details }] });
const sse = (...frames: object[]) => new Response(frames.map(value => "data: " + JSON.stringify(value) + "\r\n\r\n").join(""),
  { headers: { "content-type": "text/event-stream" } });
afterEach(() => vi.restoreAllMocks());

describe("Google GenAI protocol", () => {
  it("does not silently move legacy Gemini off OpenAI compatibility", () => {
    expect(getAdapterForConfig({ ...config, explicitTransport: undefined }).transport).toBe("openai");
  });

  it("dispatches exact native SSE bytes through the bound Main gate, replays original thoughtParts and function results", async () => {
    const adapter = getAdapterForConfig(config);
    const prepared = prepareModelCall(adapter, { ...request, maxTokens: 35 }, config, identity);
    const functionPart = { functionCall: { name: "weather", args: { city: "Paris" } }, thoughtSignature: "opaque-fixture" };
    const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(
      frame([{ text: "Checking " }]), frame([functionPart], { finishReason: "STOP" }),
      { usageMetadata: { promptTokenCount: 26, candidatesTokenCount: 3, cachedContentTokenCount: 11 } },
    ));
    const gate = vi.fn((handler: () => Promise<Response>) => handler());
    const response = await dispatchPreparedModelCall({ prepared, config, guardSend: gate, timeoutMs: 1000 });
    expect(gate).toHaveBeenCalledTimes(1);
    expect(prepared.request.maxOutputTokens).toBe(35);
    const outgoing = send.mock.calls[0][0] as Request;
    expect(outgoing.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-fixture:streamGenerateContent?alt=sse");
    expect(outgoing.headers.get("x-goog-api-key")).toBe(config.apiKey);
    expect(outgoing.headers.get("authorization")).toBeNull();
    expect(outgoing.redirect).toBe("error");
    expect(await outgoing.text()).toBe(prepared.serializedBody);
    expect(JSON.stringify(prepared)).not.toContain(config.apiKey);
    expect(response.text).toBe("Checking ");
    expect(response.usage?.cachedInput).toBe(11);
    expect(response.toolCalls[0]).toMatchObject({ name: "weather", arguments: '{"city":"Paris"}' });
    const origin=nativeFixture(adapter,config,response);
    const messages = adapter.appendToolResults([...request.messages, origin.message],
      [{ toolCall: response.toolCalls[0], output: '{"temperature":18}' }]);
    const next = JSON.parse(prepareModelCall(adapter,{...request,messages},config,identity,origin.options).serializedBody);
    expect(next.contents[1].parts).toEqual([{ text: "Checking " }, functionPart]);
    expect(next.contents[2]).toEqual({ role: "user", parts: [{ functionResponse: { name: "weather", response: { temperature: 18 } } }] });
    const other = JSON.parse(adapter.buildStreamRequest({
      ...request, messages, model: "gemini-other-fixture",
    }, { ...config, model: "gemini-other-fixture" }).body);
    expect(JSON.stringify(other)).not.toContain("opaque-fixture");
  });

  it("replays signed Gemini parts after request copying reorders nested argument keys", () => {
    const adapter = getAdapterForConfig(config);
    const part = { functionCall: { name: "weather", args: { z: { y: 1, b: 2 }, a: [1, 2] } }, thoughtSignature: "signed" };
    const reply = adapter.parseResponse(frame([part], { finishReason: "STOP" }), config);
    const call = reply.toolCalls[0];
    const origin=nativeFixture(adapter,config,reply);
    const messages = adapter.appendToolResults([...request.messages, origin.message], [{ toolCall: call, output: "ok" }]);
    const next = prepareModelCall(adapter, { ...request, messages }, config, identity,origin.options);
    expect(JSON.parse(next.serializedBody).contents[1]).toEqual({ role: "model", parts: [part] });

    for (const args of ['{"a":[2,1],"z":{"b":2,"y":1}}', '{"a":[1,2],"z":{"b":3,"y":1}}', '{']) {
      const changed = messages.map(message => message.role === "assistant"
        ? { ...message, toolCalls: [{ ...call, arguments: args }] } : message);
      const prepare=()=>prepareModelCall(adapter,{...request,messages:changed},config,identity,origin.options);
      if(args==="{") expect(prepare).toThrow();
      else {
        const contents=JSON.parse(prepare().serializedBody).contents;
        expect(contents[1]).toEqual({role:"model",parts:[{functionCall:{name:call.name,args:JSON.parse(args)}}]});
        expect(contents[2]).toEqual({role:"user",parts:[{functionResponse:{name:call.name,response:{output:"ok"}}}]});
      }
    }
  });

  it("does not return executable tools or replay data after a late provider safety block", async () => {
    const adapter = getAdapterForConfig(config);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(sse(
      frame([{ text: "unconfirmed visible text" }, { thought: true, text: "unconfirmed thought" },
        { functionCall: { name: "weather", args: { city: "Paris" } } }]),
      frame([], { finishReason: "SAFETY", safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", blocked: true }] }),
    ));
    const deltas: string[] = [];
    const response = await dispatchPreparedModelCall({ prepared: prepareModelCall(adapter, request, config, identity),
      config, timeoutMs: 1000, onDelta: delta => deltas.push(delta.type) });
    expect(response.refusal).toBe("SAFETY");
    expect(response.toolCalls).toEqual([]);
    expect(response.assistantMessage.rawAssistant).toBeUndefined();
    expect(deltas.filter(type => type.startsWith("tool_call") || type === "text_delta" || type === "reasoning_delta")).toEqual([]);
    expect(response.safety?.ratings).toEqual([{ category: "HARM_CATEGORY_HARASSMENT", blocked: true }]);
  });

  it("rejects caller-supplied cache references even when no extra instructions or tools are present", () => {
    const adapter = getAdapterForConfig(config);
    expect(() => adapter.buildRequest({ ...request, tools: undefined,
      googleCachedContent: "cachedContents/fixture-cache",
    }, config)).toThrow(/cache/i);
  });

  it("lists native models on the same pin and never adds the key to the URL", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [
      { name: "models/gemini-fixture", displayName: "Fixture", supportedGenerationMethods: ["generateContent"] },
      { name: "models/embed-fixture", supportedGenerationMethods: ["embedContent"] },
    ] }));
    expect(resolveModelsUrl(config.baseUrl, "google-genai")).toBe(config.baseUrl + "/models");
    expect(await fetchVendorModels(config, { fetchImpl })).toEqual({ ok: true, models: [{ id: "gemini-fixture", name: "Fixture" }] });
    expect(fetchImpl).toHaveBeenCalledWith(config.baseUrl + "/models", expect.objectContaining({
      redirect: "error", headers: expect.objectContaining({ "x-goog-api-key": config.apiKey }),
    }));
  });

  it("refuses malformed model/credential URLs before I/O", () => {
    const adapter = getAdapterForConfig(config);
    expect(() => adapter.buildStreamRequest(request, { ...config, baseUrl: config.baseUrl + "?key=do-not-log" })).toThrow();
    const bad = { ...config, model: "../bad" };
    expect(() => adapter.buildStreamRequest({ ...request, model: bad.model }, bad)).toThrow();
  });
});

it.each([["STOP", "stop"], ["MAX_TOKENS", "length"], ["SAFETY", "content_filter"]])("normalizes Gemini %s", (finishReason, expected) => {
  expect(getAdapterForConfig(config).parseResponse(frame([{ text: "answer" }], { finishReason })).finishReason).toBe(expected);
});
