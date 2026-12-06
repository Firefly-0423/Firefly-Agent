import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatAdapter } from "./openai-adapter";
import * as timeoutManager from "../../platform/settings/timeout-manager";
import { DEFAULT_TIMEOUT_SETTINGS } from "../../../shared/timeout-types";
import { getCapabilityOrOpenAI } from "./capabilities";
import { CUSTOM_ENDPOINT_PROVIDERS } from "../../../shared/custom-endpoint-state";

function createAdapter(provider: string): OpenAICompatAdapter {
  return new OpenAICompatAdapter(provider, getCapabilityOrOpenAI(provider));
}

function stubAbortableFetch(resolveAfterMs?: number): typeof fetch {
  return ((_url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal;
    const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (resolveAfterMs !== undefined) {
      setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }));
      }, resolveAfterMs);
    }
  })) as typeof fetch;
}

describe("connection test timeout boundaries (fake timers)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("succeeds just before 60s (59,999ms) and times out at 60s for local endpoints with model-loading hint", async () => {
    vi.useFakeTimers();
    vi.spyOn(timeoutManager, "getTimeoutSettings").mockReturnValue({ ...DEFAULT_TIMEOUT_SETTINGS });

    const localCfg = {
      provider: CUSTOM_ENDPOINT_PROVIDERS.local,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen3:32b",
      apiKey: "",
    };

    // Before 60s boundary (59,999ms): still succeeds
    vi.stubGlobal("fetch", stubAbortableFetch(59_999));
    const beforePromise = createAdapter(localCfg.provider).testConnection(localCfg);
    await vi.advanceTimersByTimeAsync(59_998);
    let settled = false;
    void beforePromise.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const okResult = await beforePromise;
    expect(okResult).toMatchObject({ ok: true, sample: "ok" });

    // At 60s boundary (60,000ms): times out with 「模型可能还在加载」
    vi.stubGlobal("fetch", stubAbortableFetch());
    const timeoutPromise = createAdapter(localCfg.provider).testConnection(localCfg);
    await vi.advanceTimersByTimeAsync(59_999);
    let timedOutSettled = false;
    void timeoutPromise.then(() => { timedOutSettled = true; });
    await Promise.resolve();
    expect(timedOutSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const timeoutResult = await timeoutPromise;
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.error).toContain("60s");
    expect(timeoutResult.error).toContain("模型可能还在加载");
  });

  it("keeps cloud endpoint connection test timeout at 15s", async () => {
    vi.useFakeTimers();
    vi.spyOn(timeoutManager, "getTimeoutSettings").mockReturnValue({ ...DEFAULT_TIMEOUT_SETTINGS });

    const cloudCfg = {
      provider: CUSTOM_ENDPOINT_PROVIDERS.cloud,
      baseUrl: "https://api.example.com/v1",
      model: "gpt-5",
      apiKey: "sk-cloud",
    };

    vi.stubGlobal("fetch", stubAbortableFetch());
    const promise = createAdapter(cloudCfg.provider).testConnection(cloudCfg);
    await vi.advanceTimersByTimeAsync(14_999);
    let settled = false;
    void promise.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result.ok).toBe(false);
    expect(result.error).toBe("连接超时（15s）");
  });
});
