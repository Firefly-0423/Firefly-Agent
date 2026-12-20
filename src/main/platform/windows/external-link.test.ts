import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ app: new (class { listeners = new Map<string, Function>(); on(name: string, callback: Function) { this.listeners.set(name, callback); } })(), open: vi.fn() }));
vi.mock("electron", () => ({ app: mocks.app, shell: { openExternal: mocks.open } }));
vi.mock("../../base/identity/env", () => ({ isDev: false }));
import { installGlobalNavigationGuard, suppressExternalNavigation } from "./external-link";
import { registerBrowserGuestRouting } from "../browser/browser-guest-routing";
describe("global navigation with exact native browser guest", () => {
  it("keeps allowed guest navigation in place, denies retired guests, and never opens them externally", () => {
    installGlobalNavigationGuard();
    const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
    mocks.app.listeners.get("web-contents-created")!({}, contents);
    const off = registerBrowserGuestRouting(contents, url => url === "https://example.com/allowed");
    const event = { preventDefault: vi.fn(), url: "https://example.com/allowed" };
    contents.emit("will-navigate", event, event.url);
    expect(event.preventDefault).not.toHaveBeenCalled(); expect(mocks.open).not.toHaveBeenCalled();
    off(); contents.emit("will-navigate", event, event.url);
    expect(event.preventDefault).toHaveBeenCalledTimes(1); expect(mocks.open).not.toHaveBeenCalled();
    contents.setWindowOpenHandler.mock.calls[0][0]({ url: event.url });
    expect(mocks.open).not.toHaveBeenCalled();
    const other = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
    mocks.app.listeners.get("web-contents-created")!({}, other);
    other.emit("will-navigate", { preventDefault: vi.fn() }, "https://example.com/external");
    expect(mocks.open).toHaveBeenCalledWith("https://example.com/external");

    mocks.open.mockClear();
    const internal = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
    suppressExternalNavigation(internal);
    mocks.app.listeners.get("web-contents-created")!({}, internal);
    const internalNav = { preventDefault: vi.fn() };
    internal.emit("will-navigate", internalNav, "https://desktop-choice.invalid/test?decision=choose");
    expect(internalNav.preventDefault).toHaveBeenCalledOnce();
    internal.setWindowOpenHandler.mock.calls[0][0]({ url: "https://example.com/nope" });
    other.emit("will-navigate", { preventDefault: vi.fn() }, "https://desktop-choice.invalid/test?decision=choose");
    expect(mocks.open).not.toHaveBeenCalled();
  });
});
