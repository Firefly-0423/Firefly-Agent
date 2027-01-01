// @vitest-environment jsdom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { ConfigProvider } from "antd";
import { afterEach, expect, test, vi } from "vitest";
import type { ReasoningPreference } from "../../../../../shared/reasoning";
import { ModelEffortControl, type ModelPickerHandle } from "./ModelEffortControl";

afterEach(() => { vi.unstubAllGlobals(); document.body.replaceChildren(); });

test("unmounts the effort bar when the panel closes, so its spark loop stops", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "chat", { configurable: true, value: {
    getReasoningState: vi.fn().mockResolvedValue({ providerKey: "deepseek", providerId: "deepseek", model: "deepseek-reasoner" }),
    setReasoning: vi.fn().mockResolvedValue(undefined),
  } });
  Object.defineProperty(window, "settings", { configurable: true, value: {
    listModelProfiles: vi.fn().mockResolvedValue({ profiles: [{ id: "ds", provider: "DeepSeek", model: "deepseek-reasoner" }] }),
  } });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(
      // jsdom runs no CSS animations, so the popover's leave motion is switched off.
      React.createElement(ConfigProvider, { theme: { token: { motion: false } } },
        React.createElement(ModelEffortControl, { activeProfileId: "ds" }))));
    const trigger = host.querySelector<HTMLButtonElement>(".ff-model-effort")!;
    await React.act(async () => trigger.click());
    expect(document.querySelector(".ff-effort")).not.toBeNull();
    await React.act(async () => trigger.click());
    await vi.waitFor(() => expect(document.querySelector(".ff-effort")).toBeNull());
  } finally {
    await React.act(async () => root.unmount());
  }
});

test.each([
  ["follow the model", "deepseek", "deepseek-reasoner", undefined, "思考：自动"],
])("labels the trigger's reasoning level as thinking effort (%s), apart from the model name", async (_name, providerKey, model, preference, expected) => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "chat", { configurable: true, value: {
    getReasoningState: vi.fn().mockResolvedValue({ providerKey, providerId: providerKey, model, preference }),
    setReasoning: vi.fn().mockResolvedValue(undefined),
  } });
  Object.defineProperty(window, "settings", { configurable: true, value: {
    listModelProfiles: vi.fn().mockResolvedValue({ profiles: [{ id: "ds", provider: "DeepSeek", model }] }),
  } });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(ModelEffortControl, { activeProfileId: "ds" })));
    await vi.waitFor(() => expect(host.querySelector(".ff-model-effort__effort")).not.toBeNull());
    const effort = host.querySelector(".ff-model-effort__effort")!;
    expect(host.querySelector(".ff-model-effort__model")?.textContent).toBe(model);
    expect(effort.textContent).toBe(expected);
    expect(effort.getAttribute("title")).toBe("思考强度：跟随模型（点击调整）");
    expect(effort.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("when no profile is saved, shows an add-model CTA that opens model settings and renders no slider", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const openSettings = vi.fn();
  Object.defineProperty(window, "sidebar", { configurable: true, value: { openSettings } });
  Object.defineProperty(window, "chat", { configurable: true, value: {
    getReasoningState: vi.fn().mockResolvedValue({ providerKey: "", providerId: "", model: "" }),
    setReasoning: vi.fn().mockResolvedValue(undefined),
  } });
  Object.defineProperty(window, "settings", { configurable: true, value: {
    listModelProfiles: vi.fn().mockResolvedValue({ profiles: [] }),
  } });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const pickerRef = React.createRef<ModelPickerHandle>();
    await React.act(async () => root.render(React.createElement(ModelEffortControl, { pickerRef })));
    expect(pickerRef.current).not.toBeNull();
    await React.act(async () => pickerRef.current!.openForSession(undefined));
    expect(openSettings).not.toHaveBeenCalled();
    expect(document.querySelector(".ff-effort")).toBeNull();
    const cta = await vi.waitFor(() => host.querySelector<HTMLButtonElement>(".ff-model-effort--empty")!);
    expect(cta).not.toBeNull();
    expect(document.activeElement).toBe(cta);
    expect(cta.textContent).toContain("添加模型");
    await React.act(async () => cta.click());
    expect(openSettings).toHaveBeenCalledWith("api");
    expect(document.querySelector('[role="slider"]')).toBeNull();
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("after a model is saved in the settings window, returning to the chat window replaces the add-model CTA with that model", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const getReasoningState = vi.fn().mockResolvedValue({ providerKey: "", providerId: "", model: "" });
  Object.defineProperty(window, "chat", { configurable: true, value: { getReasoningState, setReasoning: vi.fn() } });
  const listModelProfiles = vi.fn()
    .mockResolvedValueOnce({ profiles: [] })
    .mockResolvedValue({ profiles: [{ id: "ds", provider: "DeepSeek", model: "deepseek-chat" }], defaultModelProfileId: "ds" });
  Object.defineProperty(window, "settings", { configurable: true, value: { listModelProfiles } });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(ModelEffortControl, {})));
    await vi.waitFor(() => expect(host.querySelector(".ff-model-effort--empty")).not.toBeNull());
    const reasoningCallsBefore = getReasoningState.mock.calls.length;

    await React.act(async () => { window.dispatchEvent(new Event("focus")); });

    await vi.waitFor(() => expect(host.querySelector(".ff-model-effort__model")?.textContent).toBe("deepseek-chat"));
    expect(host.querySelector(".ff-model-effort--empty")).toBeNull();
    expect(listModelProfiles).toHaveBeenCalledTimes(2);
    expect(getReasoningState.mock.calls.length).toBeGreaterThan(reasoningCallsBefore);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("when profile has reasoning levels, renders slider; when all levels are unchecked (on/off only), renders no slider", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const getReasoningState = vi.fn()
    .mockResolvedValueOnce({ providerKey: "openai", providerId: "chatgpt", model: "gpt-5", reasoningLevels: { efforts: ["low", "high"], allowOff: true } })
    .mockResolvedValueOnce({ providerKey: "openai", providerId: "chatgpt", model: "gpt-5", reasoningLevels: { efforts: ["low", "high"], allowOff: true } })
    .mockResolvedValueOnce({ providerKey: "openai", providerId: "chatgpt", model: "gpt-5", reasoningLevels: { efforts: [], allowOff: true } })
    .mockResolvedValueOnce({ providerKey: "openai", providerId: "chatgpt", model: "gpt-5", reasoningLevels: { efforts: [], allowOff: true } });
  Object.defineProperty(window, "chat", { configurable: true, value: {
    getReasoningState,
    setReasoning: vi.fn().mockResolvedValue(undefined),
  } });
  Object.defineProperty(window, "settings", { configurable: true, value: {
    listModelProfiles: vi.fn().mockResolvedValue({ profiles: [{ id: "p1", provider: "OpenAI", model: "gpt-5" }] }),
  } });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(
      React.createElement(ConfigProvider, { theme: { token: { motion: false } } },
        React.createElement(ModelEffortControl, { activeProfileId: "p1" }))));
    const trigger = host.querySelector<HTMLButtonElement>(".ff-model-effort")!;
    await React.act(async () => trigger.click());
    expect(document.querySelector('[role="slider"]')).not.toBeNull();
    await React.act(async () => trigger.click());
    await vi.waitFor(() => expect(document.querySelector(".ff-effort")).toBeNull());

    await React.act(async () => root.render(
      React.createElement(ConfigProvider, { theme: { token: { motion: false } } },
        React.createElement(ModelEffortControl, { activeProfileId: "p1", sessionId: "s2" }))));
    await React.act(async () => host.querySelector<HTMLButtonElement>(".ff-model-effort")!.click());
    expect(document.querySelector('[role="slider"]')).toBeNull();
    expect(document.querySelector(".ff-effort__toggle")).not.toBeNull();
    expect(document.querySelector(".ff-effort__meaning")?.textContent).toBe("由模型自动决定是否思考及深度");
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("unified panel shows models on top and effort controls below, and Escape closes popover", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "chat", { configurable: true, value: {
    getReasoningState: vi.fn().mockResolvedValue({ providerKey: "openai", providerId: "chatgpt", model: "gpt-5", reasoningLevels: { efforts: ["low", "high"], allowOff: true } }),
    setReasoning: vi.fn().mockResolvedValue(undefined),
  } });
  Object.defineProperty(window, "settings", { configurable: true, value: {
    listModelProfiles: vi.fn().mockResolvedValue({ profiles: [{ id: "p1", provider: "OpenAI", model: "gpt-5" }] }),
  } });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(
      React.createElement(ConfigProvider, { theme: { token: { motion: false } } },
        React.createElement(ModelEffortControl, { activeProfileId: "p1" }))));
    await React.act(async () => host.querySelector<HTMLButtonElement>(".ff-model-effort")!.click());
    const panel = document.querySelector<HTMLDivElement>(".ff-effort")!;
    expect(panel.firstElementChild?.classList.contains("ff-effort__models")).toBe(true);
    expect(panel.querySelector(".ff-model-list__item")?.textContent).toContain("gpt-5");
    expect(panel.querySelector(".ff-model-list__item img")?.getAttribute("src")).toBe("../icons/providers/openai.svg");
    expect(host.querySelector(".ff-model-effort img")?.getAttribute("src")).toBe("../icons/providers/openai.svg");
    expect(panel.querySelector(".ff-effort__auto-btn")?.getAttribute("aria-pressed")).toBe("true");
    expect(panel.querySelector('[role="slider"]')?.getAttribute("aria-valuemax")).toBe("2");
    expect(panel.querySelector(".ff-effort__meaning")?.textContent).toBe("由模型自动决定是否思考及深度");
    await React.act(async () => {
      panel.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    });
    await vi.waitFor(() => expect(document.querySelector(".ff-effort")).toBeNull());
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("moves focus to the keyboard-selected reasoning option so Space does not restore the previous option", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  let preference: ReasoningPreference = { mode: "auto" };
  const setReasoning = vi.fn(async ({ preference: next }: { preference: ReasoningPreference }) => { preference = next; });
  Object.defineProperty(window, "chat", { configurable: true, value: {
    getReasoningState: vi.fn(async () => ({
      providerKey: "openai",
      providerId: "chatgpt",
      model: "gpt-5",
      preference,
      reasoningLevels: { efforts: [], allowOff: true },
    })),
    setReasoning,
  } });
  Object.defineProperty(window, "settings", { configurable: true, value: {
    listModelProfiles: vi.fn().mockResolvedValue({ profiles: [{ id: "p1", provider: "OpenAI", model: "gpt-5" }] }),
  } });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(
      React.createElement(ConfigProvider, { theme: { token: { motion: false } } },
        React.createElement(ModelEffortControl, { activeProfileId: "p1" }))));
    await vi.waitFor(() => expect(host.querySelector(".ff-model-effort__effort")).not.toBeNull());
    await React.act(async () => host.querySelector<HTMLButtonElement>(".ff-model-effort")!.click());
    const radios = await vi.waitFor(() => {
      const found = Array.from(document.querySelectorAll<HTMLButtonElement>(".ff-effort__toggle [role='radio']"));
      expect(found).toHaveLength(3);
      return found;
    });
    const [off, automatic] = radios;
    automatic.focus();

    await React.act(async () => {
      automatic.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(off);
    expect(off.getAttribute("aria-checked")).toBe("true");

    await React.act(async () => {
      const focused = document.activeElement as HTMLButtonElement;
      focused.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      focused.click();
    });
    expect(setReasoning).toHaveBeenLastCalledWith(expect.objectContaining({ preference: { mode: "off" } }));
    expect(preference).toEqual({ mode: "off" });
  } finally {
    await React.act(async () => root.unmount());
  }
});

test.each([false, true])("同名连接的 Flash / Pro 各显示一次；明确点击始终固定具体型号（默认已切换：%s）", async promoted => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const profiles = ["flash", "pro"].map(id => ({ id: id === (promoted ? "pro" : "flash") ? "connection" : id, bindingId: id, provider: "DeepSeek", displayName: "DeepSeek", model: "deepseek-" + id }));
  Object.defineProperty(window, "settings", { configurable: true, value: { listModelProfiles: async () => ({ profiles }) } });
  Object.defineProperty(window, "chat", { configurable: true, value: {} });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const onSelectModelProfile = vi.fn();
  try {
    await React.act(async () => root.render(React.createElement(ModelEffortControl, { activeProfileId: "flash", onSelectModelProfile })));
    const trigger = host.querySelector<HTMLButtonElement>(".ff-model-effort")!;
    expect(trigger.textContent).toContain("deepseek-flash");
    await React.act(async () => trigger.click());
    const items = [...document.querySelectorAll<HTMLButtonElement>(".ff-model-list__item")];
    expect(items.map(item => item.querySelector("small")?.textContent)).toEqual(["deepseek-flash", "deepseek-pro"]);
    await React.act(async () => items[1].click());
    expect(onSelectModelProfile).toHaveBeenCalledExactlyOnceWith("pro");
  } finally { await React.act(async () => root.unmount()); }
});

test.each([false, true])("removed pinned default/explicit selection leaves remaining item unselected and hides stale effort (explicit=%s)", async explicit => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const flash = { id: "connection", bindingId: "variant-flash", provider: "OpenAI", model: "gpt-5-flash" };
  const pro = { id: "variant-pro", bindingId: "variant-pro", provider: "OpenAI", model: "gpt-5-pro" };
  let profiles = [flash, pro];
  const setReasoning = vi.fn();
  // Simulate an in-flight stale response left behind as the saved catalogue changes.
  const getReasoningState = vi.fn().mockResolvedValue({
    providerKey: "openai", providerId: "chatgpt", model: pro.model, modelProfileId: pro.id,
    reasoningLevels: { efforts: ["low", "high"], allowOff: true },
  });
  Object.defineProperty(window, "chat", { configurable: true, value: { getReasoningState, setReasoning } });
  Object.defineProperty(window, "settings", { configurable: true, value: {
    listModelProfiles: vi.fn(async () => ({ profiles, defaultModelProfileId: explicit ? flash.id : pro.id })),
  } });
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const onSelectModelProfile = vi.fn();
  try {
    await React.act(async () => root.render(
      React.createElement(ConfigProvider, { theme: { token: { motion: false } } },
        React.createElement(ModelEffortControl, { activeProfileId: explicit ? pro.id : undefined, onSelectModelProfile }))));
    expect(host.querySelector(".ff-model-effort__model")?.textContent).toBe(pro.model);
    expect(host.querySelector(".ff-model-effort__effort")).not.toBeNull();
    profiles = [flash];
    await React.act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(host.querySelector(".ff-model-effort__model")?.textContent).not.toBe(flash.model);
    expect(host.querySelector(".ff-model-effort__model")?.textContent).not.toBe(pro.model);
    expect(host.querySelector(".ff-model-effort__effort")).toBeNull();
    await React.act(async () => host.querySelector<HTMLButtonElement>(".ff-model-effort")!.click());
    const items = [...document.querySelectorAll<HTMLButtonElement>(".ff-model-list__item")];
    expect(items).toHaveLength(1);
    expect(items[0].getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector('[role="slider"]')).toBeNull();
    expect(document.querySelector('[role="radiogroup"]')).toBeNull();
    expect(document.querySelector(".ff-effort__auto-btn")).toBeNull();
    expect(setReasoning).not.toHaveBeenCalled();
    await React.act(async () => items[0].click());
    expect(onSelectModelProfile).toHaveBeenCalledExactlyOnceWith(flash.bindingId);
  } finally { await React.act(async () => root.unmount()); }
});

test("slash model opens the same picker, refreshes live data and never selects or saves", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const listModelProfiles = vi.fn(async () => ({ profiles: [{ id: "p", provider: "OpenAI", model: "gpt-5" }] }));
  const getReasoningState = vi.fn(async () => ({ providerKey: "openai", providerId: "chatgpt", model: "gpt-5" }));
  const onSelectModelProfile = vi.fn(), setReasoning = vi.fn();
  Object.defineProperty(window, "settings", { configurable: true, value: { listModelProfiles } });
  Object.defineProperty(window, "chat", { configurable: true, value: { getReasoningState, setReasoning } });
  const pickerRef = React.createRef<ModelPickerHandle>();
  const host = document.createElement("main");
  document.body.append(host);
  const root = createRoot(host);
  const render = (sessionId?: string) => React.act(async () => root.render(
    React.createElement(ConfigProvider, { theme: { token: { motion: false } } },
      React.createElement(ModelEffortControl, { sessionId, pickerRef, onSelectModelProfile }))));
  try {
    await render(); // welcome composer has no conversation id
    expect(pickerRef.current).not.toBeNull();
    const welcomeHandle = pickerRef.current!;
    listModelProfiles.mockClear(); getReasoningState.mockClear();
    await React.act(async () => welcomeHandle.openForSession(undefined));
    expect(document.querySelector(".ff-model-list__item")?.textContent).toContain("gpt-5");
    expect(listModelProfiles).toHaveBeenCalledTimes(1);
    expect(getReasoningState).toHaveBeenCalledTimes(1);

    // Manual dismissal and another command must work without a second picker or a latch.
    await React.act(async () => host.querySelector<HTMLButtonElement>(".ff-model-effort")!.click());
    await vi.waitFor(() => expect(document.querySelector(".ff-effort")).toBeNull());
    await React.act(async () => pickerRef.current!.openForSession(undefined));
    expect(document.querySelectorAll(".ff-effort")).toHaveLength(1);

    await render("next");
    await vi.waitFor(() => expect(document.querySelector(".ff-effort")).toBeNull());
    listModelProfiles.mockClear(); getReasoningState.mockClear();
    await React.act(async () => welcomeHandle.openForSession(undefined));
    expect(document.querySelector(".ff-effort")).toBeNull();
    expect(listModelProfiles).not.toHaveBeenCalled();
    expect(getReasoningState).not.toHaveBeenCalled();
    await React.act(async () => pickerRef.current!.openForSession("next"));
    expect(document.querySelectorAll(".ff-effort")).toHaveLength(1);
    expect(getReasoningState).toHaveBeenCalledWith({ sessionId: "next", modelProfileId: undefined });
    expect(onSelectModelProfile).not.toHaveBeenCalled();
    expect(setReasoning).not.toHaveBeenCalled();
  } finally { await React.act(async () => root.unmount()); }
});
