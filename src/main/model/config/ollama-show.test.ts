import { describe, expect, it, vi } from "vitest";
import { parseOllamaContextLength, parseOllamaRunningContextLength, probeOllamaContextWindow, resolveOllamaShowUrl, resolveRunContextWindow } from "./ollama-show";

describe("ollama /api/show probe", () => {
  it("resolves /api/show only for loopback HTTP(S) URLs", () => {
    expect(resolveOllamaShowUrl("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434/api/show");
    expect(resolveOllamaShowUrl("http://localhost:11434/v1/chat/completions")).toBe("http://localhost:11434/api/show");
    expect(resolveOllamaShowUrl("http://[::1]:11434/api/tags")).toBe("http://[::1]:11434/api/show");
    expect(resolveOllamaShowUrl("https://api.openai.com/v1")).toBeUndefined();
    expect(resolveOllamaShowUrl("not-a-url")).toBeUndefined();
  });

  it.each([
    { name: "explicit num_ctx", body: { parameters: "num_ctx                        16384\ntemperature 0.7", model_info: { "llama.context_length": 131_072 } }, expected: 16_384 },
    { name: "architecture limit only", body: { model_info: { "qwen2.context_length": 131_072 } }, expected: undefined },
    { name: "explicit small num_ctx", body: { parameters: "num_ctx 2048", model_info: { "llama.context_length": 32_768 } }, expected: 2_048 },
    { name: "empty body", body: {}, expected: undefined },
    { name: "null body", body: null, expected: undefined },
  ])("reads only an explicit num_ctx from /api/show: $name", ({ body, expected }) => {
    expect(parseOllamaContextLength(body)).toBe(expected);
  });

  it("reads the allocated context_length of the matching loaded model from /api/ps", () => {
    const body = { models: [
      { name: "llama3:8b", model: "llama3:8b", context_length: 8_192 },
      { name: "qwen3:8b", model: "qwen3:8b", context_length: 4_096 },
    ] };
    expect(parseOllamaRunningContextLength(body, "qwen3:8b")).toBe(4_096);
    expect(parseOllamaRunningContextLength(body, "gemma3:4b")).toBeUndefined();
    expect(parseOllamaRunningContextLength({ models: [{ name: "qwen3:8b" }] }, "qwen3:8b")).toBeUndefined();
    expect(parseOllamaRunningContextLength(null, "qwen3:8b")).toBeUndefined();
  });

  it("prefers the matching model's live 2K window over a conflicting 32K configuration", async () => {
    const request = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/api/ps")
      ? { models: [{ name: "other", context_length: 65_536 }, { name: "qwen3:8b", context_length: 2_048 }] }
      : { parameters: "num_ctx 32768" })));
    await expect(probeOllamaContextWindow({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" },
      { fetchImpl: request as unknown as typeof fetch })).resolves.toBe(2_048);
    expect(request.mock.calls.map(([url]) => url)).toEqual(["http://127.0.0.1:11434/api/ps"]);
  });

  it("reads the running window first and leaves architecture metadata unknown", async () => {
    const routes = (ps: unknown) => vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/api/show")
      ? { model_info: { "qwen3.context_length": 131_072 } }
      : ps), { status: 200 }));
    const loaded = routes({ models: [{ name: "qwen3:8b", model: "qwen3:8b", context_length: 8_192 }] });
    await expect(probeOllamaContextWindow({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" }, { fetchImpl: loaded as unknown as typeof fetch })).resolves.toBe(8_192);
    expect(loaded.mock.calls.map(([url, init]) => [url, (init as RequestInit).method])).toStrictEqual([
      ["http://127.0.0.1:11434/api/ps", "GET"],
    ]);

    const notLoaded = routes({ models: [] });
    await expect(probeOllamaContextWindow({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" }, { fetchImpl: notLoaded as unknown as typeof fetch })).resolves.toBeUndefined();
  });

  it("probes /api/show on loopback and returns undefined on failure without throwing", async () => {
    const fetchOk = vi.fn(async () => new Response(JSON.stringify({
      parameters: "num_ctx 40960",
    }), { status: 200 }));
    await expect(probeOllamaContextWindow(
      { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" },
      { fetchImpl: fetchOk as unknown as typeof fetch },
    )).resolves.toBe(40_960);
    expect(fetchOk).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/show",
      expect.objectContaining({ method: "POST" }),
    );

    const fetchCloud = vi.fn();
    await expect(probeOllamaContextWindow(
      { baseUrl: "https://api.openai.com/v1", model: "gpt-5" },
      { fetchImpl: fetchCloud as unknown as typeof fetch },
    )).resolves.toBeUndefined();
    expect(fetchCloud).not.toHaveBeenCalled();

    const fetchFail = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
    await expect(probeOllamaContextWindow(
      { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" },
      { fetchImpl: fetchFail as unknown as typeof fetch },
    )).resolves.toBeUndefined();

    const fetch404 = vi.fn(async () => new Response("Not Found", { status: 404 }));
    await expect(probeOllamaContextWindow(
      { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" },
      { fetchImpl: fetch404 as unknown as typeof fetch },
    )).resolves.toBeUndefined();
  });
});

describe("local run budget", () => {
  const model = { provider: "自定义端点（本地）", baseUrl: "http://127.0.0.1:11434/v1", model: "test:latest" };
  it("honors the lower of the observed allocation and the manual limit", async () => {
    await expect(resolveRunContextWindow({ ...model, contextWindowTokens: 32_768 }, vi.fn().mockResolvedValue(2_048))).resolves.toBe(2_048);
    await expect(resolveRunContextWindow({ ...model, contextWindowTokens: 2_048 }, vi.fn().mockResolvedValue(32_768))).resolves.toBe(2_048);
  });
  it("requires a verified or explicit window rather than inventing 32K", async () => {
    const unknown = vi.fn().mockResolvedValue(undefined);
    await expect(resolveRunContextWindow(model, unknown)).rejects.toThrow("本地模型上下文容量未知");
    await expect(resolveRunContextWindow({ ...model, contextWindowTokens: 65_536 }, unknown)).resolves.toBe(65_536);
  });
});
it("does not admit a cold native model from its generic cap or /api/show metadata", async () => {
  const model = { provider: "Ollama", baseUrl: "http://127.0.0.1:11434", model: "qwen3:8b", explicitTransport: "ollama-native" as const, contextWindowTokens: 32768 };
  const fetchImpl = vi.fn(async (url: string, _init: RequestInit) => new Response(JSON.stringify(url.endsWith("/api/ps") ? { models: [] } : { parameters: "num_ctx 32768" })));
  const probe = (input: Parameters<typeof probeOllamaContextWindow>[0]) => probeOllamaContextWindow(input, { fetchImpl: fetchImpl as unknown as typeof fetch });
  await expect(resolveRunContextWindow(model, probe)).rejects.toThrow();
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["http://127.0.0.1:11434/api/ps"]);
});
it("distinguishes explicitly requested context from live allocated context and clamps both", async () => {
  const { resolveRunContextCapacity } = await import("./ollama-show");
  const model = { provider: "Ollama", baseUrl: "http://127.0.0.1:11434", model: "qwen3:8b", explicitTransport: "ollama-native" as const, contextWindowTokens: 4096 };
  const probe = vi.fn(async () => 2048);
  await expect(resolveRunContextCapacity({ ...model, ollamaNative: { numCtx: 8192 } }, probe)).resolves.toEqual({ tokens: 4096, source: "ollama-configured" });
  expect(probe).not.toHaveBeenCalled();
  await expect(resolveRunContextCapacity(model, probe)).resolves.toEqual({ tokens: 2048, source: "ollama-running" });
});
it("accepts only the selected native model's verifiable running context length", async () => {
  const model = { provider: "Ollama", baseUrl: "http://localhost:11434", model: "qwen3:8b", explicitTransport: "ollama-native" as const };
  const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ models: [
    { name: "other-model", context_length: 32768 },
    { name: "qwen3:8b", model_info: { context_length: 65536 }, context_length: 2048 },
  ] })));
  const { resolveRunContextCapacity } = await import("./ollama-show");
  await expect(resolveRunContextCapacity(model, input => probeOllamaContextWindow(input, { fetchImpl: fetchImpl as unknown as typeof fetch })))
    .resolves.toEqual({ tokens: 2048, source: "ollama-running" });
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(["http://127.0.0.1:11434/api/ps"]);
  expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", credentials: "omit", dispatcher: expect.anything() });
});
