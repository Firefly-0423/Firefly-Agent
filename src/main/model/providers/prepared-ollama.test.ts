import { afterEach, expect, it, vi } from "vitest";
import { CUSTOM_ENDPOINT_PROVIDERS } from "../../../shared/custom-endpoint-state";
import { getAdapterForConfig } from "./index";
import { dispatchPreparedModelCall, prepareModelCall } from "./prepared-model-call";
import { getOllamaDirectDispatcher } from "./ollama-native-guard";
import { OllamaNativeAdapter } from "./ollama-adapter";
import type { ChatRequest, VendorConfig } from "./types";

const cfg = {
  provider: CUSTOM_ENDPOINT_PROVIDERS.local, profileId: "synthetic-ollama-native", model: "synth-ollama:latest", apiKey: "synthetic-not-a-local-header",
  baseUrl: "http://127.0.0.1:11434", explicitTransport: "ollama-native",
} as const satisfies VendorConfig;
const prompt: ChatRequest = {
  model: cfg.model, messages: [{ role: "user", content: "synthetic local request" }],
  maxTokens: 133, tools: [{ name: "echo", description: "Fixture", parameters: { type: "object" } }],
};
const envelope = (config: VendorConfig = cfg) => {
  const adapter = getAdapterForConfig(config);
  return prepareModelCall(adapter, prompt, config, {
    providerId: adapter.id, model: config.model, transport: adapter.transport, framingVersion: "native-ollama-v1",
  });
};
const visible = { message: { role: "assistant", content: "local fixture " }, done: false };
const tool = { message: { role: "assistant", content: "", tool_calls: [{ function: { index: 0, name: "echo", arguments: { a: 1 } } }] }, done: false };
const final = { message: { role: "assistant", content: "done" }, done: true, done_reason: "stop", prompt_eval_count: 8, eval_count: 4 };
function ndjson(...frames: object[]): Response {
  return new Response(frames.map(frame => JSON.stringify(frame) + "\n").join(""), {
    headers: { "Content-Type": "application/x-ndjson" },
  });
}
const localMetadata = { capabilities: ["completion"], model_info: { "general.architecture": "llama", "llama.context_length": 4096 } };
const fixtureFetch = (chat: () => Response, metadata: object = localMetadata) => vi.spyOn(globalThis, "fetch")
  .mockImplementation(async input => new URL((input as Request).url).pathname === "/api/show" ? Response.json(metadata) : chat());
afterEach(() => vi.restoreAllMocks());

it("dispatches Ollama through the existing pinned prepared host gate and counts its native output limit", async () => {
  const prepared = envelope();
  expect(prepared.endpoint).toBe("http://127.0.0.1:11434/api/chat");
  expect(prepared.request.body).toMatchObject({ model: cfg.model, stream: true, options: { num_predict: 133 } });
  expect(prepared.request.maxOutputTokens).toBe(133);
  expect(prepared.request.inputTypes).toEqual(["text", "function-tools"]);
  expect(JSON.stringify(prepared)).not.toContain(cfg.apiKey);
  const send = fixtureFetch(() => ndjson(visible, tool, final));
  const guard = vi.fn((send: () => Promise<Response>) => send());
  const onDelta = vi.fn();
  const result = await dispatchPreparedModelCall({ prepared, config: cfg, guardSend: guard, timeoutMs: 2000, onDelta });
  const metadata = send.mock.calls[0][0] as Request;
  expect(metadata.url).toBe("http://127.0.0.1:11434/api/show");
  expect(metadata.redirect).toBe("error");
  expect(await metadata.json()).toEqual({ model: cfg.model });
  const outbound = send.mock.calls[1][0] as Request;
  expect(outbound.url).toBe(prepared.endpoint);
  expect(outbound.redirect).toBe("error");
  for (const call of send.mock.calls) expect(call[1]).toMatchObject({ dispatcher: getOllamaDirectDispatcher() });
  expect(await outbound.text()).toBe(prepared.serializedBody);
  for (const key of ["authorization", "cookie", "x-api-key", "x-goog-api-key", "proxy-authorization"]) {
    expect(outbound.headers.has(key)).toBe(false);
  }
  expect(guard).toHaveBeenCalledOnce();
  expect(result.text).toBe("local fixture done");
  expect(result.usage).toEqual({ input: 8, output: 4 });
  expect(result.toolCalls).toMatchObject([{ name: "echo", arguments: '{"a":1}' }]);
  expect(onDelta.mock.calls.map(([event]) => event.type)).toContain("tool_call_end");
});

it("revalidates the content claim after metadata and never repeats a native chat request", async () => {
  const network=fixtureFetch(() => Response.json({}, {status:503,headers:{"retry-after":"0"}}));
  const fence=vi.fn(async ()=>{ throw Error("Synthetic claim revoked while metadata was checked"); });
  await expect(dispatchPreparedModelCall({prepared:envelope(),config:cfg,timeoutMs:2000,guardSend:fence})).rejects.toThrow();
  expect(fence).toHaveBeenCalledOnce();
  expect(network).toHaveBeenCalledOnce();
  expect(new URL((network.mock.calls[0][0] as Request).url).pathname).toBe("/api/show");
  network.mockClear();
  await expect(dispatchPreparedModelCall({prepared:envelope(),config:cfg,timeoutMs:2000})).rejects.toThrow();
  expect(network.mock.calls.map(([req])=>new URL((req as Request).url).pathname)).toEqual(["/api/show","/api/chat"]);
});

it("refuses nonloopback URLs and a truncated native stream does not publish tool deltas", async () => {
  const send = fixtureFetch(() => ndjson(visible, tool));
  expect(() => envelope({ ...cfg, baseUrl: "http://ollama.attacker.invalid:11434" })).toThrow();
  expect(send).not.toHaveBeenCalled();
  const emitted = vi.fn();
  await expect(dispatchPreparedModelCall({ prepared: envelope(), config: cfg, timeoutMs: 2000, onDelta: emitted })).rejects.toThrow();
  expect(emitted.mock.calls.map(([event]) => event.type).filter(type => type.startsWith("tool_call"))).toEqual([]);
  expect(send).toHaveBeenCalledTimes(2);
});

it("discards pending tools when caller cancels after a visible frame", async () => {
  const cancel = new AbortController();
  const emitted: string[] = [];
  const send = fixtureFetch(() => ndjson(tool, visible, final));
  await expect(dispatchPreparedModelCall({ prepared: envelope(), config: cfg, signal: cancel.signal, timeoutMs: 2000,
    onDelta: event => { emitted.push(event.type); if (event.type === "text_delta") cancel.abort(); },
  })).rejects.toThrow();
  expect(emitted.filter(type => type.startsWith("tool_call"))).toEqual([]);
  expect(send).toHaveBeenCalledTimes(2);
});

it("rejects adapter drift to another port or auth header and pins non-streaming calls as well", async () => {
  const adapter = getAdapterForConfig(cfg);
  expect(adapter).toBeInstanceOf(OllamaNativeAdapter);
  const native = adapter as OllamaNativeAdapter;
  const build = native.buildNativeRequest.bind(native);
  const network = fixtureFetch(() => Response.json(final));
  const spy = vi.spyOn(native, "buildNativeRequest")
    .mockImplementationOnce((request, config) => ({ ...build(request, config), url: "http://127.0.0.1:6359/api/chat" }))
    .mockImplementationOnce((request, config) => ({ ...build(request, config), headers: { Authorization: "synthetic-forbidden" } }))
    .mockImplementationOnce((request, config) => {
      const wire = build(request, config), body = JSON.parse(wire.body);
      body.options.num_predict = -1;
      return { ...wire, body: JSON.stringify(body) };
    });
  expect(() => envelope()).toThrow();
  expect(() => envelope()).toThrow();
  expect(() => envelope()).toThrow();
  expect(network).not.toHaveBeenCalled();
  spy.mockRestore();
  const prepared = prepareModelCall(adapter, { ...prompt, stream: false }, cfg, {
    providerId: adapter.id, model: cfg.model, transport: adapter.transport, framingVersion: "native-ollama-v1",
  });
  const result = await dispatchPreparedModelCall({ prepared, config: cfg, timeoutMs: 2000 });
  expect(result.text).toBe("done");
  expect(prepared.request.body.stream).toBe(false);
  expect(network.mock.calls[0][1]).toMatchObject({ dispatcher: getOllamaDirectDispatcher() });
  expect((network.mock.calls[1][0] as Request).redirect).toBe("error");
});

it.each([
  { name: "guaranteed training bound", info: { "general.architecture":"llama", "llama.context_length":2048, "another.context_length":65_536 },
    error:"MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE" },
  { name: "matching architecture bound is missing", info: { "general.architecture":"llama", "another.context_length":65_536 },
    error:"MEMORY_CONTEXT_OLLAMA_WINDOW_UNVERIFIED" },
])("blocks prompt and claim before $name can cause a false budget", async ({ info, error }) => {
  const config = { ...cfg, ollamaNative:{numCtx:4096} };
  const prepared = envelope(config);
  const network = fixtureFetch(() => ndjson(final), { capabilities:["completion"], model_info:info });
  const claim = vi.fn((send: () => Promise<Response>) => send());
  await expect(dispatchPreparedModelCall({ prepared, config, timeoutMs:2000, guardSend:claim })).rejects.toThrow(error);
  expect(claim).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledOnce();
  expect(await (network.mock.calls[0][0] as Request).json()).toEqual({model:config.model});
  expect(prepared.request.body.options).toMatchObject({num_ctx:4096});
});

it("rejects a saved explicit size over the training bound even when this run has a lower generic cap", async () => {
  const config = { ...cfg, ollamaNative:{numCtx:8192} }, adapter=getAdapterForConfig(config);
  const prepared = prepareModelCall(adapter,prompt,config,{providerId:adapter.id,model:config.model,transport:adapter.transport,framingVersion:"native-ollama-v1"},{ollamaContextTokens:2048});
  const network = fixtureFetch(() => ndjson(final));
  await expect(dispatchPreparedModelCall({ prepared, config, timeoutMs:2000 })).rejects.toThrow("MEMORY_CONTEXT_OLLAMA_WINDOW_TOO_LARGE");
  expect(network).toHaveBeenCalledOnce();
});

it.each([ { remote_model: "cloud:latest", remote_host: "https://ollama.com" }, { model_info: null }, { capabilities: ["embedding"] } ])
("protects chat content when /api/show cannot prove a local completion model (%j)", async forbidden => {
  const network = fixtureFetch(() => ndjson(final), { ...localMetadata, ...forbidden });
  const emitted = vi.fn();
  await expect(dispatchPreparedModelCall({ prepared: envelope(), config: cfg, timeoutMs: 3000, onDelta: emitted })).rejects.toThrow();
  expect(network).toHaveBeenCalledOnce();
  expect(emitted).not.toHaveBeenCalled();
  const proof = network.mock.calls[0][0] as Request;
  expect(new URL(proof.url).pathname).toBe("/api/show");
  expect(await proof.json()).toEqual({ model: cfg.model });
  expect(proof.headers.has("authorization")).toBe(false);
});
