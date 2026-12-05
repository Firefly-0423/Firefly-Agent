// @vitest-environment jsdom
import React, { act, createElement, useContext } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FloatingComposer, FloatingComposerControls } from "./FloatingComposer";

function Composer() { return createElement("div", null, createElement("textarea"), useContext(FloatingComposerControls)); }

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const store = new Map<string, string>();
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  store.clear();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(FloatingComposer, { floating: true, children: createElement(Composer) })));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const more = () => host.querySelector<HTMLButtonElement>(".ff-floating-composer__more")!;
const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

describe("composer options menu", () => {
  it("is closed until opened, and lists fold and reset", () => {
    expect(more().getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("[role=menu]")).toBeNull();
    click(more());
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect(items().map((item) => item.textContent)).toStrictEqual(["折叠输入框", "还原到默认位置"]);
  });

  it("draws the menu on the page rather than inside the clipped card", () => {
    click(more());
    const menu = document.querySelector("[role=menu]")!;
    expect(host.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(more().getAttribute("aria-controls")).toBe(menu.id);
  });

  it("closes when the pointer goes down elsewhere, but not on the menu itself", () => {
    click(more());
    act(() => { items()[0].dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(document.querySelector("[role=menu]")).not.toBeNull();
    act(() => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(document.querySelector("[role=menu]")).toBeNull();
    expect(store.has("ff.floatingComposer")).toBe(false);
  });

  it("folds the composer from the menu, keeps it mounted and remembers the choice", () => {
    click(more());
    click(items()[0]);
    expect(document.querySelector("[role=menu]")).toBeNull();
    expect(host.querySelector(".ff-floating-composer.is-collapsed")).not.toBeNull();
    expect(host.querySelector(".ff-floating-composer__body")?.hasAttribute("hidden")).toBe(true);
    expect(host.querySelector("textarea")).not.toBeNull();
    expect(JSON.parse(store.get("ff.floatingComposer")!)).toStrictEqual({ x: 0, y: 0, collapsed: true });
  });

  it("closes on Escape and returns focus to the button", () => {
    click(more());
    act(() => { items()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(document.querySelector("[role=menu]")).toBeNull();
    expect(document.activeElement).toBe(more());
    expect(store.has("ff.floatingComposer")).toBe(false);
  });

  it("moves focus one item per arrow key pressed inside the menu", () => {
    click(more());
    const key = (el: Element, name: string) => act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });
    items()[0].focus();
    key(items()[0], "ArrowDown");
    expect(document.activeElement).toBe(items()[1]);
    key(items()[1], "ArrowUp");
    expect(document.activeElement).toBe(items()[0]);
  });

  it("keeps a move handle on the card that can be reached by keyboard", () => {
    const handle = host.querySelector<HTMLButtonElement>(".ff-floating-composer__handle")!;
    expect(handle.tagName).toBe("BUTTON");
    expect(handle.getAttribute("aria-label")).toContain("移动输入框");
  });
});
