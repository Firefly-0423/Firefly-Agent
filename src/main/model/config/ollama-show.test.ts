import { describe, expect, it, vi } from "vitest";
import { parseOllamaContextLength, probeOllamaContextWindow, resolveOllamaShowUrl } from "./ollama-show";

describe("ollama /api/show probe", () => {
  it("resolves /api/show only for loopback HTTP(S) URLs", () => {
    expect(resolveOllamaShowUrl("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434/api/show");
    expect(resolveOllamaShowUrl("http://localhost:11434/v1/chat/completions")).toBe("http://localhost:11434/api/show");
    expect(resolveOllamaShowUrl("http://[::1]:11434/api/tags")).toBe("http://[::1]:11434/api/show");
    expect(resolveOllamaShowUrl("https://api.openai.com/v1")).toBeUndefined();
    expect(resolveOllamaShowUrl("not-a-url")).toBeUndefined();
  });

  it("parses parameters num_ctx and model_info.*.context_length, preferring num_ctx", () => {
    expect(parseOllamaContextLength({
      model_info: { "general.architecture": "qwen2", "qwen2.context_length": 131_072 },
    })).toBe(131_072);

    expect(parseOllamaContextLength({
      parameters: "num_ctx                        16384\ntemperature 0.7",
      model_info: { "llama.context_length": 131_072 },
    })).toBe(16_384);

    expect(parseOllamaContextLength({
      parameters: "num_ctx 2048",
      model_info: { "llama.context_length": 32_768 },
    })).toBe(32_768);

    expect(parseOllamaContextLength({})).toBeUndefined();
    expect(parseOllamaContextLength(null)).toBeUndefined();
  });

  it("probes /api/show on loopback and returns undefined on failure without throwing", async () => {
    const fetchOk = vi.fn(async () => new Response(JSON.stringify({
      model_info: { "qwen3.context_length": 40_960 },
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
