// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModeMenu } from "./ModeMenu";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const group = () => host.querySelector<HTMLDivElement>('[role="radiogroup"]')!;
const radios = () => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')];

async function render(value: string, onChange: (mode: string) => void) {
  await act(async () => root.render(React.createElement(ModeMenu, { value, onChange })));
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("ModeMenu", () => {
  it("renders a radiogroup with Work / Chat / Code icon radios and marks the active mode", async () => {
    await render("chat", () => undefined);
    expect(group().getAttribute("aria-label")).toBe("会话模式");
    const items = radios();
    expect(items.map(node => node.dataset.mode)).toEqual(["work", "chat", "code"]);
    expect(items.map(node => node.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(items.map(node => node.tabIndex)).toEqual([-1, 0, -1]);
    expect(items[1].classList.contains("is-active")).toBe(true);
    for (const node of items) {
      expect(node.getAttribute("aria-label")).toMatch(/^(Work|Chat|Code) — .+/);
    }
  });

  it("picks another mode on click and does not report the already-selected mode", async () => {
    const onChange = vi.fn();
    await render("chat", onChange);
    await act(async () => radios()[1].click());
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => radios()[0].click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith("work");
  });

  it("moves focus with arrow keys / Home / End and selects with Enter or Space", async () => {
    const onChange = vi.fn();
    await render("work", onChange);
    const items = radios();
    act(() => items[0].focus());
    act(() => { items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(document.activeElement).toBe(items[1]);
    expect(onChange).not.toHaveBeenCalled();
    act(() => { items[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(document.activeElement).toBe(items[2]);
    act(() => { items[2].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(document.activeElement).toBe(items[0]);
    act(() => { items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    expect(document.activeElement).toBe(items[2]);
    act(() => { items[2].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    expect(document.activeElement).toBe(items[0]);
    act(() => { items[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    expect(document.activeElement).toBe(items[2]);
    act(() => { items[2].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onChange).toHaveBeenCalledExactlyOnceWith("code");
    act(() => { items[1].focus(); items[1].dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    expect(onChange).toHaveBeenLastCalledWith("chat");
  });
});
