// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserToolRequest } from "../../../../../shared/browser-tools";
import type { ManualBrowserCommand } from "../../../../../shared/manual-browser";
vi.mock("../../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { ManualBrowserTab } from "./ManualBrowserTab";

const WEB = { mode: "manual", web: true, hosts: [], resourceHosts: [], actions: ["navigate"] };
const LIMITED = { mode: "manual", hosts: ["example.com"], resourceHosts: [], actions: ["navigate"] };
const livePage = { browserId: "b", conversationId: null, workspaceId: "w", tabId: "t", requestId: 1, closed: false, loading: false, url: "https://example.com/", pendingUrl: null, canGoBack: false, canGoForward: false, error: null };
let host: HTMLDivElement, root: ReturnType<typeof createRoot>, layouts: Array<unknown>, toolCalls: BrowserToolRequest[];

function install(scope: unknown, withTools = true) {
  layouts = []; toolCalls = [];
  (window as unknown as { manualBrowserWorkspace: unknown }).manualBrowserWorkspace = {
    getAvailability: async () => ({ available: true }),
    getPermission: async () => ({ ok: true, value: { conversationId: null, workspaceId: "w", tabId: "t", status: "granted", scope, requestId: null } }),
    requestPermission: vi.fn(async () => ({ ok: true, value: null })), revokePermission: vi.fn(async () => ({ ok: true, value: null })),
    execute: vi.fn(async (command: ManualBrowserCommand) => {
      if (command.kind === "layout") { layouts.push(command.bounds); return { ok: true, value: livePage }; }
      return { ok: true, value: command.kind === "get" ? livePage : null };
    }),
    onChanged: () => () => {},
    ...(withTools ? {
      tool: vi.fn(async (request: BrowserToolRequest) => {
        toolCalls.push(request);
        if (request.tool === "cookies") return { ok: true, value: { domains: [] } };
        if (request.tool === "download") return { ok: true, value: { downloads: [] } };
        if (request.tool === "settings") return { ok: true, value: { settings: { askWhereToSave: false, downloadFolderName: null } } };
        if (request.tool === "snapshot") return { ok: true, value: { image: "data:image/jpeg;base64,AA==" } };
        return { ok: true, value: { zoomPercent: 100, device: "off", find: null } };
      }),
      onToolsChanged: () => () => {},
    } : {}),
  };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ x: 300, y: 80, left: 300, top: 80, width: 400, height: 300, right: 700, bottom: 380, toJSON() {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); delete (window as unknown as { manualBrowserWorkspace?: unknown }).manualBrowserWorkspace; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const render = async (active = true) => { await act(async () => root.render(createElement(ManualBrowserTab, { workspaceId: "w", tabId: "t", active, onClose: vi.fn() }))); await act(async () => { await Promise.resolve(); }); };
const click = (element: Element | null) => act(async () => { (element as HTMLElement).click(); });
const q = (selector: string) => host.querySelector<HTMLElement>(selector);
const lastLayout = () => layouts.at(-1);

it("shows the tools on an ordinary-browsing window tab and keeps the native page detached while a surface covers it", async () => {
  install(WEB); await render();
  expect(q("[data-browser-more-button]")).not.toBeNull(); expect(q("[data-browser-downloads-button]")).not.toBeNull();
  expect(lastLayout()).toMatchObject({ width: 400, height: 300 }); // page attached
  await click(q("[data-browser-more-button]")); await act(async () => { await Promise.resolve(); });
  expect(q('[role="menu"]')).not.toBeNull(); expect(lastLayout()).toBeNull(); // detached under the menu
  expect(q(".ff-browser-workspace__snapshot")).not.toBeNull(); // with its picture standing in
  await act(async () => { q("[data-browser-backdrop]")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  expect(q('[role="menu"]')).toBeNull(); expect(q(".ff-browser-workspace__snapshot")).toBeNull();
  expect(lastLayout()).toMatchObject({ width: 400, height: 300 }); // back in place
});

it("offers no tools for a host-limited grant, without the bridge, or while the tab is hidden", async () => {
  install(LIMITED); await render(); expect(q("[data-browser-more-button]")).toBeNull();
  install(WEB, false); await render(); expect(q("[data-browser-more-button]")).toBeNull();
  install(WEB); await render(false); expect(q("[data-browser-more-button]")).toBeNull();
});

it("a surface closes and the page comes back when the tab is hidden", async () => {
  install(WEB); await render();
  await click(q("[data-browser-more-button]")); await act(async () => { await Promise.resolve(); });
  expect(lastLayout()).toBeNull();
  await render(false);
  expect(q('[role="menu"]')).toBeNull();
});

const enginePreference = "firefly.manual-browser.search-engine.v1";
async function submitAddress(value: string) {
  const field = host.querySelector<HTMLInputElement>("form input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { field.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}
const pageCommands = () => vi.mocked(window.manualBrowserWorkspace!.execute).mock.calls
  .map(([c]) => c).filter(c => c.kind === "navigate" || c.kind === "open");
it("makes no outbound request before a choice, including cancellation or a stale preference", async () => {
  localStorage.setItem(enginePreference, "duckduckgo");
  try {
    install(WEB); await render(); await submitAddress("sensitive terms");
    expect(pageCommands()).toEqual([]);
    expect(window.manualBrowserWorkspace!.requestPermission).not.toHaveBeenCalled();
    expect(q("[data-search-engine-picker]")).not.toBeNull();
    expect(lastLayout()).toBeNull();
    await click(q("[data-search-engine-cancel]"));
    expect(q("[data-search-engine-picker]")).toBeNull();
    expect(pageCommands()).toEqual([]);
    await submitAddress("docs.example.org/path?q=two");
    expect(pageCommands()).toEqual([{ kind: "navigate", browserId: "b", url: "https://docs.example.org/path?q=two" }]);
  } finally { localStorage.removeItem(enginePreference); }
});
it("navigates this page in this tab after choosing, stores only an engine ID and reuses it on remount", async () => {
  localStorage.removeItem(enginePreference);
  try {
    install(WEB); await render(); const words = "流萤 +&/#?🍚";
    await submitAddress(words);
    expect(q("[data-search-engine-picker]")).not.toBeNull();
    expect([...host.querySelectorAll("[data-search-engine]")].map(el => el.getAttribute("data-search-engine")).sort()).toEqual(["bing","custom","google"]);
    await click(q('[data-search-engine="google"]'));
    const expected = new URL("https://www.google.com/search"); expected.searchParams.set("q", words);
    expect(window.manualBrowserWorkspace!.execute).toHaveBeenCalledWith({ kind: "navigate", browserId: "b", url: expected.href }, "t");
    expect(localStorage.getItem(enginePreference)).toBe("google");
    await act(async () => root.unmount()); root = createRoot(host); install(WEB); await render();
    await submitAddress("another term");
    expect(q("[data-search-engine-picker]")).toBeNull();
    expect(pageCommands()).toEqual([{ kind: "navigate", browserId: "b", url: "https://www.google.com/search?q=another+term" }]);
  } finally { localStorage.removeItem(enginePreference); }
});
it("abandons a pending search when its tab goes inactive", async () => {
  localStorage.removeItem(enginePreference); install(WEB); await render(); await submitAddress("private draft");
  expect(q("[data-search-engine-picker]")).not.toBeNull();
  await render(false); await render(true);
  expect(q("[data-search-engine-picker]")).toBeNull();
  expect(pageCommands()).toEqual([]);
});

it("changes engine in the existing browser settings without an agent provider or a search request", async () => {
  localStorage.setItem(enginePreference, "google");
  try {
    install(WEB); await render(); await click(q("[data-browser-more-button]"));
    const item = [...host.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("browserWorkspace.tools.settings"));
    expect(item).toBeDefined(); await click(item!);
    const select = host.querySelector<HTMLSelectElement>("[data-search-engine-setting]")!;
    expect(select.value).toBe("google");
    await act(async () => { select.value = "bing"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(localStorage.getItem(enginePreference)).toBe("bing"); expect(pageCommands()).toEqual([]);
    await click(q("[data-settings-close]")); await submitAddress("explicit choice");
    expect(pageCommands()).toEqual([{ kind: "navigate", browserId: "b", url: "https://www.bing.com/search?q=explicit+choice" }]);
  } finally { localStorage.removeItem(enginePreference); }
});
it("does not submit if storing the selected provider failed", async () => {
  localStorage.removeItem(enginePreference); install(WEB); await render(); await submitAddress("not yet");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  await click(q('[data-search-engine="google"]'));
  expect(q("[data-search-engine-picker] [role=alert]")).not.toBeNull(); expect(pageCommands()).toEqual([]);
});

async function fillTemplate(template: string) {
  const field = host.querySelector<HTMLInputElement>("[data-search-engine-custom-template]")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, template);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("requires a valid custom template, sends only after saving it, and remembers the template not query", async () => {
  localStorage.removeItem(enginePreference); try {
    install(WEB); await render(); await submitAddress("流萤 &+/?#");
    await click(q('[data-search-engine="custom"]')); expect(pageCommands()).toEqual([]);
    await fillTemplate("https://search.example/%s"); await click(q("[data-search-engine-custom-save]"));
    expect(pageCommands()).toEqual([]); expect(localStorage.getItem(enginePreference)).toBeNull();
    expect(q("[data-search-engine-picker] [role=alert]")).not.toBeNull();
    await fillTemplate("https://search.example/?lang=zh&q=%s"); await click(q("[data-search-engine-custom-save]"));
    const url = "https://search.example/?lang=zh&q=%E6%B5%81%E8%90%A4+%26%2B%2F%3F%23";
    expect(pageCommands()).toEqual([{kind:"navigate",browserId:"b",url}]);
    expect(JSON.parse(localStorage.getItem(enginePreference)!)).toEqual({engine:"custom",template:"https://search.example/?lang=zh&q=%s"});
    await act(async () => root.unmount()); root = createRoot(host); install(WEB); await render();
    await submitAddress("restart test");
    expect(pageCommands()).toEqual([{kind:"navigate",browserId:"b",url:"https://search.example/?lang=zh&q=restart+test"}]);
  } finally { localStorage.removeItem(enginePreference); }
});
it("does not send or reserve custom choice when canceled", async () => {
  localStorage.removeItem(enginePreference); install(WEB); await render(); await submitAddress("test");
  await click(q('[data-search-engine="custom"]')); await fillTemplate("https://search.example/?q=%s");
  await click(q("[data-search-engine-cancel]")); expect(pageCommands()).toEqual([]); expect(localStorage.getItem(enginePreference)).toBeNull();
});
it("changes the saved custom template in browser settings without navigating", async () => {
  localStorage.setItem(enginePreference, "bing");
  try {
    install(WEB); await render(); await click(q("[data-browser-more-button]"));
    await click([...host.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes("browserWorkspace.tools.settings"))!);
    const select = host.querySelector<HTMLSelectElement>("[data-search-engine-setting]")!;
    await act(async () => { select.value = "custom"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await fillTemplate("https://search.example/?q=%s&lang=zh"); await click(q("[data-search-engine-custom-save]"));
    expect(JSON.parse(localStorage.getItem(enginePreference)!)).toEqual({engine:"custom",template:"https://search.example/?q=%s&lang=zh"});
    expect(pageCommands()).toEqual([]);
    await click(q("[data-settings-close]")); await submitAddress("test");
    expect(pageCommands()).toEqual([{kind:"navigate",browserId:"b",url:"https://search.example/?q=test&lang=zh"}]);
  } finally { localStorage.removeItem(enginePreference); }
});

it.each(["baidu", JSON.stringify({engine:"custom",template:"http://public.example/?q=%s"}), JSON.stringify({engine:"custom",template:"https://user:pw@public.example/?q=%s"})])("treats unusable stored choice as first use (%s)", async stale => {
  localStorage.setItem(enginePreference, stale);
  try {
    install(WEB); await render(); await submitAddress("new query");
    expect(q("[data-search-engine-picker]")).not.toBeNull(); expect(pageCommands()).toEqual([]);
    expect(window.manualBrowserWorkspace!.requestPermission).not.toHaveBeenCalled();
  } finally { localStorage.removeItem(enginePreference); }
});
it("does not deliver a valid custom query if saving the preference fails", async () => {
  localStorage.removeItem(enginePreference); install(WEB); await render(); await submitAddress("not yet");
  await click(q('[data-search-engine="custom"]')); await fillTemplate("https://search.example/?q=%s");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  await click(q("[data-search-engine-custom-save]"));
  expect(q("[data-search-engine-picker] [role=alert]")).not.toBeNull(); expect(pageCommands()).toEqual([]);
});
