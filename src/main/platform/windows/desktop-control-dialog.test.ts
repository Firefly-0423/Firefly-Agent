// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const fake = vi.hoisted(() => ({ windows: [] as any[], beforeRequest: vi.fn() }));
vi.mock("electron", () => ({
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      url: "", getURL() { return this.url; }, setWindowOpenHandler: vi.fn(),
    });
    shown = false;
    dead = false;
    constructor(readonly options: unknown) { super(); fake.windows.push(this); }
    isDestroyed() { return this.dead; }
    isVisible() { return this.shown; }
    show() { this.shown = true; }
    destroy() { this.dead = true; this.emit("closed"); }
    async loadURL(url: string) { this.webContents.url = url; }
  },
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) },
  session: { fromPartition: () => ({ webRequest: { onBeforeRequest: fake.beforeRequest } }) },
}));
import { desktopDialogHtml, desktopDialogResponse, openDesktopControlDialog } from "./desktop-control-dialog";

const title = 'Calendar & reminders <img src=x onerror=alert(1)> 😀 ' + "long title ".repeat(30);
const icon = "data:image/png;base64,abcd";
const endpoint = "https://desktop-choice.invalid/47ef3678-b6d0-42d2-8d81-917380e2a234";
const picker = {
  kind: "picker" as const, actor: "三月七" as const,
  rows: [{ id: "synthetic-1", title, app: "editor.exe", position: "左上 (4, 8)", icon },
    { id: "synthetic-2", title, app: "editor.exe", position: "左上 (104, 208)", icon: "https://outside.invalid/icon" }],
};
const parse = (text: string) => new DOMParser().parseFromString(text, "text/html");
afterEach(() => { fake.windows.length = 0; });

describe("desktop consent and target selection", () => {
  it("shows untruncated, escaped Unicode titles, app identity and position; never preselects a window", () => {
    const page = parse(desktopDialogHtml(picker, endpoint));
    expect([...page.querySelectorAll(".window-title")].map(node => node.textContent)).toEqual([title, title]);
    expect([...page.querySelectorAll('label img')].map(img => img.getAttribute("src"))).toEqual([icon]);
    expect([...page.querySelectorAll("label")].map(node => node.textContent)).toEqual([
      expect.stringContaining("同名 1/2 · 左上 (4, 8)"), expect.stringContaining("同名 2/2 · 左上 (104, 208)"),
    ]);
    expect(page.body.textContent).toContain("editor.exe");
    const radios = [...page.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    expect(radios).toHaveLength(2);
    expect(radios.every(radio => !radio.checked && radio.required)).toBe(true);
    expect(page.querySelector("[onerror], script, iframe")).toBeNull();
    expect(page.querySelector("button[autofocus]")?.textContent).toContain("取消");
  });

  it.each([
    { actor: "流萤", mode: "foreground", duration: "day", detail: "整屏截图", button: "允许 24 小时" },
    { actor: "流萤", mode: "background", duration: "day", detail: "下一步由你选择窗口", button: "允许 24 小时" },
    { actor: "三月七", mode: "background", duration: "task", detail: "不改变流萤的前台设置", button: "仅允许本次" },
  ] as const)("describes the grant scope without choosing a target: $actor $mode", ({ actor, mode, duration, detail, button }) => {
    const page = parse(desktopDialogHtml({ kind: "consent", actor, mode, duration }, endpoint));
    expect(page.body.textContent).toContain(detail);
    expect(page.querySelector('button[value="allow"]')?.textContent).toBe(button);
    expect(page.querySelector('button[autofocus]')?.getAttribute("value")).toBe("cancel");
    expect(page.querySelector('[name="target"]')).toBeNull();
  });

  it("uses one compact heading and the Firefly approval palette without putting focus on Allow", async () => {
    const dialog = { kind: "consent", actor: "三月七", mode: "background", duration: "task" } as const;
    const page = parse(desktopDialogHtml(dialog, endpoint, { uiTheme: "firefly-white", uiFontSize: 16 }));
    expect(page.documentElement.getAttribute("data-ui-theme")).toBe("firefly-white");
    expect(page.querySelectorAll("h1")).toHaveLength(1);
    expect(page.querySelector("h1")?.textContent).toBe("允许后台操作？");
    expect(page.querySelector("h1")?.textContent).not.toBe(page.title);
    expect(page.querySelector("style")?.textContent).toMatch(/--ff-action:\s*#2d7a5f/u);
    expect(page.querySelector('[aria-label="关闭授权窗口"]')?.getAttribute("value")).toBe("cancel");
    expect(page.querySelector('[value="allow"]')?.hasAttribute("autofocus")).toBe(false);

    const host = Object.assign(new EventEmitter(), { getBounds: () => ({ x: 100, y: 100, width: 800, height: 600 }), isDestroyed: () => false });
    const stop = new AbortController();
    const response = openDesktopControlDialog(host as never, dialog, stop.signal, () => true, { uiTheme: "firefly-dark" });
    await Promise.resolve();
    const [win] = fake.windows;
    expect(win.options).toMatchObject({ frame: false, width: 488, height: 272, x: 256, y: 264 });
    const doc = parse(Buffer.from(win.webContents.getURL().split(",")[1], "base64").toString("utf8"));
    expect(doc.documentElement.getAttribute("data-ui-theme")).toBe("firefly-dark");
    expect(doc.querySelector("style")?.textContent).toMatch(/--ff-action:\s*#10b981/u);
    expect(doc.querySelector("header .avatar")).not.toBeNull();
    expect(doc.querySelector("header .actor-badge")?.textContent).toContain("三月七 · 后台控制");
    stop.abort();
    await expect(response).resolves.toBeNull();
  });

  it("honors the app's validated custom colors without embedding untrusted CSS", () => {
    const doc = parse(desktopDialogHtml(picker, endpoint, { uiTheme: "firefly-white",
      uiColors: { enabled: true, accent: "#336698", background: "#fcfdff", foreground: "#101010" }, uiFontSize: 18 }));
    expect(doc.documentElement.getAttribute("style")).toContain("--ff-action:#336698");
    expect(doc.documentElement.getAttribute("style")).toContain("--ff-ui-font-size:18px");
    const malformed = '";color:red><script>onerror</script>';
    const safe = parse(desktopDialogHtml(picker, endpoint, {
      uiTheme: malformed, uiColors: { enabled: true, accent: malformed }, uiFontSize: malformed,
    }));
    expect(safe.documentElement.getAttribute("data-ui-theme")).toBe("firefly-white");
    expect(safe.querySelector("script")).toBeNull();
    expect(safe.documentElement.getAttribute("style")).not.toContain("onerror");
  });

  it("accepts only an explicit decision for the exact document and a listed opaque target", () => {
    expect(desktopDialogResponse(picker, endpoint, endpoint + "?target=synthetic-2&decision=choose"))
      .toEqual({ kind: "choose", id: "synthetic-2" });
    expect(desktopDialogResponse(picker, endpoint, endpoint + "?target=synthetic-1&decision=cancel"))
      .toEqual({ kind: "cancel" });
    for (const url of [
      endpoint + "?decision=allow", endpoint + "?decision=choose",
      endpoint + "?target=12345&decision=choose", endpoint + "?target=synthetic-1&decision=choose&decision=cancel",
      endpoint + "?target=synthetic-1&decision=choose&hwnd=1", endpoint + "?target=synthetic-1&decision=choose#x",
      endpoint.replace("desktop-choice.invalid", "private.invalid") + "?target=synthetic-1&decision=choose",
    ]) expect(desktopDialogResponse(picker, endpoint, url)).toBeUndefined();
  });

  it("blocks navigation, does not auto-approve, and closes on abort", async () => {
    const host = Object.assign(new EventEmitter(), { getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }), isDestroyed: () => false });
    const abort = new AbortController();
    const result = openDesktopControlDialog(host as never, picker, abort.signal, () => true);
    await Promise.resolve();
    const [win] = fake.windows;
    expect(win.options).toMatchObject({ parent: host, modal: true, frame: false, show: false, x: 92, width: 616, webPreferences: { sandbox: true, nodeIntegration: false, javascript: false } });
    const navigation = { url: "https://outside.invalid", preventDefault: vi.fn() };
    win.webContents.emit("will-navigate", navigation);
    expect(navigation.preventDefault).toHaveBeenCalledOnce();
    expect(win.dead).toBe(false);
    abort.abort();
    await expect(result).resolves.toBeNull();
    expect(win.dead).toBe(true);
    expect(host.listenerCount("closed")).toBe(0);
  });

  it("requires a visible original document, accepts exactly one listed choice and dismisses with Esc", async () => {
    const host = Object.assign(new EventEmitter(), { getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }), isDestroyed: () => false });
    const signal = new AbortController().signal;
    const reply = openDesktopControlDialog(host as never, picker, signal, () => true);
    await Promise.resolve();
    const first = fake.windows[0];
    const page = parse(Buffer.from(first.webContents.getURL().split(",")[1], "base64").toString("utf8"));
    const route = page.querySelector("form")!.getAttribute("action");
    const visit = { url: route + "?target=synthetic-2&decision=choose", preventDefault: vi.fn() };
    first.webContents.emit("will-navigate", visit);
    first.webContents.emit("will-navigate", visit);
    await expect(reply).resolves.toEqual({ kind: "choose", id: "synthetic-2" });
    const pending = openDesktopControlDialog(host as never, picker, signal, () => true);
    await Promise.resolve();
    const next = fake.windows[1];
    next.webContents.emit("before-input-event", { preventDefault: vi.fn() }, { type: "keyDown", key: "Escape" });
    await expect(pending).resolves.toBeNull();
  });

  it("reports focus loss only when the dialog blurs after gaining focus", async () => {
    const host = Object.assign(new EventEmitter(), { getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }), isDestroyed: () => false });
    const signal = new AbortController().signal;
    const onFocusLostA = vi.fn();
    const intact = openDesktopControlDialog(host as never, picker, signal, () => true, {}, { onFocusLost: onFocusLostA });
    await Promise.resolve();
    const winA = fake.windows[0];
    const routeA = parse(Buffer.from(winA.webContents.getURL().split(",")[1], "base64").toString("utf8")).querySelector("form")!.getAttribute("action");
    winA.emit("focus");
    winA.webContents.emit("will-navigate", { url: routeA + "?target=synthetic-1&decision=choose", preventDefault: vi.fn() });
    await expect(intact).resolves.toEqual({ kind: "choose", id: "synthetic-1" });
    expect(onFocusLostA).not.toHaveBeenCalled();

    const onFocusLostB = vi.fn();
    const switched = openDesktopControlDialog(host as never, picker, signal, () => true, {}, { onFocusLost: onFocusLostB });
    await Promise.resolve();
    const winB = fake.windows[1];
    const routeB = parse(Buffer.from(winB.webContents.getURL().split(",")[1], "base64").toString("utf8")).querySelector("form")!.getAttribute("action");
    winB.emit("focus");
    winB.emit("blur");
    winB.webContents.emit("will-navigate", { url: routeB + "?target=synthetic-2&decision=choose", preventDefault: vi.fn() });
    await expect(switched).resolves.toEqual({ kind: "choose", id: "synthetic-2" });
    expect(onFocusLostB).toHaveBeenCalledOnce();
  });

  it("reports focus loss when the dialog never takes initial focus and only gains focus later on click", async () => {
    vi.useFakeTimers();
    try {
      const host = Object.assign(new EventEmitter(), { getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }), isDestroyed: () => false });
      const signal = new AbortController().signal;
      const onFocusLost = vi.fn();
      const delayed = openDesktopControlDialog(host as never, picker, signal, () => true, {}, { onFocusLost });
      await Promise.resolve();
      const win = fake.windows[0];
      const route = parse(Buffer.from(win.webContents.getURL().split(",")[1], "base64").toString("utf8")).querySelector("form")!.getAttribute("action");
      await vi.advanceTimersByTimeAsync(200);
      win.emit("focus");
      win.webContents.emit("will-navigate", { url: route + "?target=synthetic-1&decision=choose", preventDefault: vi.fn() });
      await expect(delayed).resolves.toEqual({ kind: "choose", id: "synthetic-1" });
      expect(onFocusLost).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports focus loss on webContents blur and when OS foreground verification fails", async () => {
    vi.useFakeTimers();
    try {
      const host = Object.assign(new EventEmitter(), { getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }), isDestroyed: () => false });
      const signal = new AbortController().signal;
      const onFocusLostWc = vi.fn();
      const wcDialog = openDesktopControlDialog(host as never, picker, signal, () => true, {}, { onFocusLost: onFocusLostWc });
      await Promise.resolve();
      const winA = fake.windows[0];
      winA.emit("focus");
      winA.webContents.emit("blur");
      const routeA = parse(Buffer.from(winA.webContents.getURL().split(",")[1], "base64").toString("utf8")).querySelector("form")!.getAttribute("action");
      winA.webContents.emit("will-navigate", { url: routeA + "?target=synthetic-1&decision=choose", preventDefault: vi.fn() });
      await expect(wcDialog).resolves.toEqual({ kind: "choose", id: "synthetic-1" });
      expect(onFocusLostWc).toHaveBeenCalledWith("webcontents_blur");

      const onFocusLostOs = vi.fn();
      const osDialog = openDesktopControlDialog(host as never, picker, signal, () => true, {}, {
        onFocusLost: onFocusLostOs,
        verifyOsForeground: async () => false,
      });
      await Promise.resolve();
      const winB = fake.windows[1];
      winB.emit("focus");
      await vi.advanceTimersByTimeAsync(100);
      await Promise.resolve();
      const routeB = parse(Buffer.from(winB.webContents.getURL().split(",")[1], "base64").toString("utf8")).querySelector("form")!.getAttribute("action");
      winB.webContents.emit("will-navigate", { url: routeB + "?target=synthetic-2&decision=choose", preventDefault: vi.fn() });
      await expect(osDialog).resolves.toEqual({ kind: "choose", id: "synthetic-2" });
      expect(onFocusLostOs).toHaveBeenCalledWith("os_foreground_not_borrowed");
    } finally {
      vi.useRealTimers();
    }
  });
});
