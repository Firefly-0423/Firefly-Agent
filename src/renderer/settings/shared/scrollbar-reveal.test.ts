// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { revealScrollbarOnHover, SCROLLBAR_ACTIVE_ATTR, SCROLL_LINGER_MS } from "./scrollbar-reveal";

let list: HTMLElement;
const active = () => list.hasAttribute(SCROLLBAR_ACTIVE_ATTR);
beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<nav id="list"><button id="a">A</button></nav><button id="outside">out</button>';
  list = document.getElementById("list")!;
  revealScrollbarOnHover(list);
});
afterEach(() => vi.useRealTimers());

it("marks the list while the pointer is over it and clears the mark when the pointer leaves", () => {
  expect(active()).toBe(false);
  list.dispatchEvent(new MouseEvent("pointerenter"));
  expect(active()).toBe(true);
  list.dispatchEvent(new MouseEvent("pointerleave"));
  expect(active()).toBe(false);
});

it("keeps the mark while keyboard focus is inside and drops it when focus moves outside", () => {
  document.getElementById("a")!.focus();
  expect(active()).toBe(true);
  document.getElementById("outside")!.focus();
  expect(active()).toBe(false);
});

it("shows the line while scrolling and hides it SCROLL_LINGER_MS after the last scroll event, at the boundary", () => {
  list.dispatchEvent(new Event("scroll"));
  expect(active()).toBe(true);
  vi.advanceTimersByTime(SCROLL_LINGER_MS - 1);
  list.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(SCROLL_LINGER_MS - 1);
  expect(active()).toBe(true);
  vi.advanceTimersByTime(1);
  expect(active()).toBe(false);
});

it("stays marked after scrolling ends while the pointer is still over the list", () => {
  list.dispatchEvent(new MouseEvent("pointerenter"));
  list.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(SCROLL_LINGER_MS);
  expect(active()).toBe(true);
});
