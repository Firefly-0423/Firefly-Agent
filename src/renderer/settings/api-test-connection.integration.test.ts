// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { CUSTOM_ENDPOINT_PROVIDERS } from "../../shared/custom-endpoint-state";
import { cleanupSettingsPage, flushMicrotasks, mountSettingsPage } from "./settings-harness.test-support";

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function openCustomEndpointDraft(mode: "cloud" | "local"): void {
  byId<HTMLButtonElement>("add-profile-btn").click();
  byId<HTMLButtonElement>("provider-custom-tab").click();
  const modeBtn = document.querySelector<HTMLButtonElement>(`button[data-custom-endpoint-mode="${mode}"]`);
  if (!modeBtn) throw new Error(`Missing custom endpoint mode button ${mode}`);
  modeBtn.click();
}

describe("settings api testActiveConnection integration (T4)", () => {
  afterEach(() => {
    cleanupSettingsPage();
  });

  it("blocks timeout persistence and testConnection when endpoint validation or model/url prerequisites fail", async () => {
    const saveTimeoutSettings = vi.fn();
    const testConnection = vi.fn();
    await mountSettingsPage({
      settings: { saveTimeoutSettings, testConnection },
    });

    openCustomEndpointDraft("cloud");
    const testBtn = byId<HTMLButtonElement>("test-connection-btn");
    const status = byId<HTMLElement>("save-status");
    const baseUrlInput = byId<HTMLInputElement>("base-url");
    const modelInput = byId<HTMLInputElement>("model-input");
    const apiKeyInput = byId<HTMLInputElement>("api-key");

    baseUrlInput.value = "";
    modelInput.value = "gpt-4o";
    apiKeyInput.value = "sk-test";
    testBtn.click();
    await flushMicrotasks();

    expect(saveTimeoutSettings).not.toHaveBeenCalled();
    expect(testConnection).not.toHaveBeenCalled();
    expect(status.classList.contains("is-error")).toBe(true);
    expect(status.textContent).toBeTruthy();

    baseUrlInput.value = "https://custom.example/v1";
    modelInput.value = "gpt-4o";
    apiKeyInput.value = "";
    testBtn.click();
    await flushMicrotasks();

    expect(saveTimeoutSettings).not.toHaveBeenCalled();
    expect(testConnection).not.toHaveBeenCalled();
    expect(status.classList.contains("is-error")).toBe(true);
  });

  it("blocks timeout persistence and testConnection when built-in preset lacks baseUrl or model", async () => {
    const saveTimeoutSettings = vi.fn();
    const testConnection = vi.fn();
    await mountSettingsPage({
      settings: { saveTimeoutSettings, testConnection },
    });

    byId<HTMLButtonElement>("add-profile-btn").click();
    const testBtn = byId<HTMLButtonElement>("test-connection-btn");
    const status = byId<HTMLElement>("save-status");

    byId<HTMLInputElement>("model-input").value = "";
    testBtn.click();
    await flushMicrotasks();

    expect(saveTimeoutSettings).not.toHaveBeenCalled();
    expect(testConnection).not.toHaveBeenCalled();
    expect(status.textContent).toBe("请先选择/填写模型再测试");
    expect(status.classList.contains("is-error")).toBe(true);

    byId<HTMLInputElement>("base-url").value = "";
    byId<HTMLInputElement>("model-input").value = "deepseek-v4-pro";
    testBtn.click();
    await flushMicrotasks();

    expect(saveTimeoutSettings).not.toHaveBeenCalled();
    expect(testConnection).not.toHaveBeenCalled();
    expect(status.textContent).toBe("请先填写 API URL 再测试");
    expect(status.classList.contains("is-error")).toBe(true);
  });

  it("blocks testConnection when #timeout-test is invalid ('0')", async () => {
    const saveTimeoutSettings = vi.fn();
    const testConnection = vi.fn();
    await mountSettingsPage({
      settings: { saveTimeoutSettings, testConnection },
    });

    openCustomEndpointDraft("local");
    byId<HTMLInputElement>("base-url").value = "http://127.0.0.1:11434/v1";
    byId<HTMLInputElement>("model-input").value = "qwen2.5:7b";
    byId<HTMLInputElement>("api-key").value = "";
    byId<HTMLInputElement>("timeout-test").value = "0";

    const testBtn = byId<HTMLButtonElement>("test-connection-btn");
    const status = byId<HTMLElement>("save-status");
    testBtn.click();
    await flushMicrotasks();

    expect(saveTimeoutSettings).not.toHaveBeenCalled();
    expect(testConnection).not.toHaveBeenCalled();
    expect(status.textContent).toBe("无效输入：测试超时");
    expect(status.classList.contains("is-error")).toBe(true);
    expect(testBtn.disabled).toBe(false);
  });

  it("persists testTimeout before invoking testConnection with local auth fallback key and full payload", async () => {
    const callOrder: string[] = [];
    let resolveTest!: (value: { ok: boolean; latency: number; sample?: string; error?: string }) => void;
    let resolveSave!: () => void;

    const saveTimeoutSettings = vi.fn((patch) => {
      callOrder.push("saveTimeoutSettings");
      return new Promise((resolve) => {
        resolveSave = () => resolve({ userChoiceTimeout: 60000, testTimeout: 15000, ...patch });
      });
    });
    const testConnection = vi.fn(() => {
      callOrder.push("testConnection");
      return new Promise<{ ok: boolean; latency: number; sample?: string; error?: string }>((resolve) => {
        resolveTest = resolve;
      });
    });

    await mountSettingsPage({
      settings: { saveTimeoutSettings, testConnection },
    });

    openCustomEndpointDraft("local");
    byId<HTMLInputElement>("base-url").value = "http://127.0.0.1:11434/v1";
    byId<HTMLInputElement>("model-input").value = "qwen3:8b";
    byId<HTMLInputElement>("api-key").value = "";
    byId<HTMLInputElement>("timeout-test").value = "25";

    const anthropicTransport = document.querySelector<HTMLButtonElement>('#transport-select button[data-value="anthropic"]');
    if (!anthropicTransport) throw new Error("Missing anthropic transport card");
    anthropicTransport.click();

    const testBtn = byId<HTMLButtonElement>("test-connection-btn");
    const status = byId<HTMLElement>("save-status");
    testBtn.click();
    await flushMicrotasks();

    // The connection test starts only after the timeout write has finished.
    expect(callOrder).toEqual(["saveTimeoutSettings"]);
    expect(testConnection).not.toHaveBeenCalled();

    resolveSave();
    await flushMicrotasks();

    expect(callOrder).toEqual(["saveTimeoutSettings", "testConnection"]);
    expect(saveTimeoutSettings).toHaveBeenCalledExactlyOnceWith({ testTimeout: 25 });
    expect(testConnection).toHaveBeenCalledExactlyOnceWith({
      provider: CUSTOM_ENDPOINT_PROVIDERS.local,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen3:8b",
      apiKey: "__FIREFLY_LOCAL_NO_AUTH__",
      explicitTransport: "anthropic",
      reasoning: undefined,
    });
    expect(testBtn.disabled).toBe(true);
    expect(status.textContent).toBe("测试连接中…");

    resolveTest({ ok: true, latency: 42, sample: "hello" });
    await flushMicrotasks();

    expect(testBtn.disabled).toBe(false);
    expect(status.textContent).toBe("连接成功 42ms · hello");
    expect(status.classList.contains("is-ok")).toBe(true);
    expect(status.classList.contains("is-error")).toBe(false);
  });

  it("skips testConnection when the timeout save fails", async () => {
    const saveTimeoutSettings = vi.fn(async () => {
      throw new Error("ipc write failed");
    });
    const testConnection = vi.fn();
    await mountSettingsPage({
      settings: { saveTimeoutSettings, testConnection },
    });

    openCustomEndpointDraft("local");
    byId<HTMLInputElement>("base-url").value = "http://127.0.0.1:11434/v1";
    byId<HTMLInputElement>("model-input").value = "qwen3:8b";
    byId<HTMLInputElement>("timeout-test").value = "25";

    const testBtn = byId<HTMLButtonElement>("test-connection-btn");
    const status = byId<HTMLElement>("save-status");
    testBtn.click();
    await flushMicrotasks();

    expect(saveTimeoutSettings).toHaveBeenCalledExactlyOnceWith({ testTimeout: 25 });
    expect(testConnection).not.toHaveBeenCalled();
    expect(status.textContent).toBe("保存失败");
    expect(status.classList.contains("is-error")).toBe(true);
    expect(testBtn.disabled).toBe(false);
  });

  it("reports error details and restores button enabled state on failed response or rejection", async () => {
    const testConnection = vi.fn();
    await mountSettingsPage({
      settings: { testConnection },
    });

    openCustomEndpointDraft("local");
    byId<HTMLInputElement>("base-url").value = "http://127.0.0.1:11434/v1";
    byId<HTMLInputElement>("model-input").value = "qwen3:8b";
    byId<HTMLInputElement>("timeout-test").value = "15";

    const testBtn = byId<HTMLButtonElement>("test-connection-btn");
    const status = byId<HTMLElement>("save-status");

    testConnection.mockResolvedValueOnce({ ok: false, latency: 10, error: "401 Unauthorized" });
    testBtn.click();
    await flushMicrotasks();

    expect(status.textContent).toBe("连接失败：401 Unauthorized");
    expect(status.classList.contains("is-error")).toBe(true);
    expect(status.classList.contains("is-ok")).toBe(false);
    expect(testBtn.disabled).toBe(false);

    testConnection.mockResolvedValueOnce({ ok: false, latency: 10 });
    testBtn.click();
    await flushMicrotasks();

    expect(status.textContent).toBe("连接失败：未知错误");
    expect(status.classList.contains("is-error")).toBe(true);
    expect(testBtn.disabled).toBe(false);

    testConnection.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    testBtn.click();
    await flushMicrotasks();

    expect(status.textContent).toBe("连接失败：ECONNREFUSED");
    expect(status.classList.contains("is-error")).toBe(true);
    expect(testBtn.disabled).toBe(false);
  });

  it("fills suggestedContextWindowTokens from testConnection when empty and preserves manual user input", async () => {
    const testConnection = vi.fn().mockResolvedValue({
      ok: true,
      latency: 25,
      sample: "ok",
      suggestedContextWindowTokens: 65_536,
    });
    await mountSettingsPage({ settings: { testConnection } });

    openCustomEndpointDraft("local");
    byId<HTMLInputElement>("base-url").value = "http://127.0.0.1:11434/v1";
    byId<HTMLInputElement>("model-input").value = "qwen3:8b";
    byId<HTMLInputElement>("timeout-test").value = "15";

    const contextWindow = byId<HTMLInputElement>("context-window-input");
    const testBtn = byId<HTMLButtonElement>("test-connection-btn");
    expect(contextWindow.value).toBe("");

    testBtn.click();
    await flushMicrotasks();
    expect(contextWindow.value).toBe("65536");

    // Manual user value is never overwritten by subsequent connection tests.
    contextWindow.value = "24576";
    testConnection.mockResolvedValueOnce({
      ok: true,
      latency: 18,
      sample: "ok",
      suggestedContextWindowTokens: 131_072,
    });
    testBtn.click();
    await flushMicrotasks();
    expect(contextWindow.value).toBe("24576");
  });

  it.each([
    { name: "the model changed", change: () => { byId<HTMLInputElement>("model-input").value = "llama3:8b"; } },
    { name: "the address changed", change: () => { byId<HTMLInputElement>("base-url").value = "http://127.0.0.1:1234/v1"; } },
  ])("drops a suggested context window when $name while the test was running", async ({ change }) => {
    let resolveTest!: (value: { ok: boolean; latency: number; suggestedContextWindowTokens?: number }) => void;
    const testConnection = vi.fn(() => new Promise<{ ok: boolean; latency: number; suggestedContextWindowTokens?: number }>((resolve) => { resolveTest = resolve; }));
    await mountSettingsPage({ settings: { testConnection } });

    openCustomEndpointDraft("local");
    byId<HTMLInputElement>("base-url").value = "http://127.0.0.1:11434/v1";
    byId<HTMLInputElement>("model-input").value = "qwen3:8b";
    byId<HTMLInputElement>("timeout-test").value = "15";
    const contextWindow = byId<HTMLInputElement>("context-window-input");

    byId<HTMLButtonElement>("test-connection-btn").click();
    await flushMicrotasks();
    expect(testConnection).toHaveBeenCalledTimes(1);
    change();
    resolveTest({ ok: true, latency: 20, suggestedContextWindowTokens: 65_536 });
    await flushMicrotasks();
    expect(contextWindow.value).toBe("");
  });
});

it("discloses and explicitly requests the saved classifier test, but not for an edited model draft", async () => {
  const primary = {id:"primary", provider:CUSTOM_ENDPOINT_PROVIDERS.cloud, model:"primary-model", baseUrl:"https://primary.invalid/v1",
    apiKey:"********", hasApiKey:true, explicitTransport:"openai", classifierProfileId:"small"};
  const small = {...primary, id:"small", model:"small-model", classifierProfileId:undefined};
  const testConnection = vi.fn(async (_request: unknown) => ({ok:true, latency:1, classifierProbe:"passed"}));
  await mountSettingsPage({settings:{testConnection, listModelProfiles: vi.fn(async () => ({
    profiles:[primary,small], defaultModelProfileId:"primary",
  }))}});
  try {
    document.querySelector<HTMLButtonElement>('[data-profile-id="primary"] [data-profile-action="edit"]')!.click();
    await flushMicrotasks();
    expect(byId("classifier-connection-probe-hint").hidden).toBe(false);
    byId<HTMLButtonElement>("test-connection-btn").click();
    await vi.waitFor(() => expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({profileId:"primary",classifierProbeProfileId:"small",apiKey:""})));
    await flushMicrotasks();
    const model = byId<HTMLInputElement>("model-input");
    model.value = "unsaved";
    model.dispatchEvent(new Event("input", {bubbles:true}));
    expect(byId("classifier-connection-probe-hint").hidden).toBe(true);
    byId<HTMLButtonElement>("test-connection-btn").click();
    await vi.waitFor(() => expect(testConnection).toHaveBeenCalledTimes(2));
    expect(testConnection.mock.calls[1]?.[0]).not.toHaveProperty("classifierProbeProfileId");
  } finally { cleanupSettingsPage(); }
});

it("clear and replacement are mutually exclusive and pending clear never tests a stored credential", async () => {
  const testConnection = vi.fn(), fetchModels = vi.fn();
  await mountSettingsPage({settings:{testConnection, fetchModels, listModelProfiles: vi.fn(async () => ({
    profiles: [{ id:"credential-fixture", provider:CUSTOM_ENDPOINT_PROVIDERS.cloud, model:"fixture", baseUrl:"https://fixture.invalid/v1", apiKey:"********",hasApiKey:true }],
    defaultModelProfileId: "credential-fixture",
  }))}});
  try {
    document.querySelector<HTMLButtonElement>('[data-profile-id="credential-fixture"] [data-profile-action="edit"]')!.click();
    const clear = byId<HTMLInputElement>("api-key-clear"), key = byId<HTMLInputElement>("api-key");
    const test = byId<HTMLButtonElement>("test-connection-btn"), fetch = byId<HTMLButtonElement>("fetch-models-btn");
    clear.click();
    expect(key.disabled).toBe(true);
    expect(test.disabled).toBe(true);
    expect(fetch.disabled).toBe(true);
    test.dispatchEvent(new Event("click")); fetch.dispatchEvent(new Event("click"));
    await flushMicrotasks();
    expect(testConnection).not.toHaveBeenCalled(); expect(fetchModels).not.toHaveBeenCalled();
    clear.click();
    key.value = "replacement-fixture"; key.dispatchEvent(new Event("input"));
    expect(clear.disabled).toBe(true);
    expect(clear.checked).toBe(false);
  } finally { cleanupSettingsPage(); }
});
