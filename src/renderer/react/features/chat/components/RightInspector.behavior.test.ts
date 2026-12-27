// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RightInspector, type InspectorTab } from "./RightInspector";
import { moveId, reconcileOrder } from "./reorder-list";

let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addListener() {}, removeListener() {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const tabs: InspectorTab[] = [
  { id: "files", label: "Files", kind: "files", content: React.createElement("p", null, "Tree") },
  { id: "file:a/notes.md", label: "notes.md", kind: "file", title: "a/notes.md", content: React.createElement("textarea", { defaultValue: "saved draft" }) },
  { id: "diff:notes.md", label: "notes.md", kind: "diff", title: "Diff · b/notes.md", content: React.createElement("p", null, "Diff") },
];

const tabTrigger = (id: string) => host.querySelector<HTMLButtonElement>(`[data-inspector-tab="${id}"] [role="tab"]`)!;
const tabClose = (id: string) => host.querySelector<HTMLButtonElement>(`[data-inspector-tab="${id}"] .ff-right-inspector__close`)!;
const pane = (id: string) => host.querySelector<HTMLElement>(`[data-inspector-pane="${id}"]`)!;
const splitBtn = () => host.querySelector<HTMLButtonElement>(".ff-inspector-tabbar__split")!;
const keys = (element: Element, key: string, extra?: KeyboardEventInit) =>
  act(() => element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })));
const mouse = (element: Element, type: string, x: number, y: number, extra?: MouseEventInit) =>
  act(() => { element.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons: 1, clientX: x, clientY: y, ...extra })); });
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;

function renderStateful(initial = "files", list = tabs, onCloseTab: (id: string) => void = () => {}) {
  function Harness() {
    const [active, setActive] = useState(initial);
    return React.createElement(RightInspector, { tabs: list, activeTabId: active, onTabChange: setActive, onCloseTab });
  }
  return act(async () => root.render(React.createElement(Harness)));
}

it("defaults to a single tabbed column where only the active pane is visible and others stay mounted", async () => {
  await renderStateful("files");
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(3);
  expect(host.querySelectorAll('[role="separator"]')).toHaveLength(0);
  expect(pane("files").hidden).toBe(false);
  expect(pane("file:a/notes.md").hidden).toBe(true);
  expect(pane("diff:notes.md").hidden).toBe(true);
  // Keep full context tooltip for identical filenames and keep mounted textarea alive across switches.
  expect(tabTrigger("file:a/notes.md").title).toBe("a/notes.md");
  expect(tabTrigger("diff:notes.md").title).toBe("Diff · b/notes.md");
  const textarea = host.querySelector("textarea")!;
  await act(async () => tabTrigger("file:a/notes.md").click());
  expect(pane("file:a/notes.md").hidden).toBe(false);
  expect(pane("files").hidden).toBe(true);
  expect(host.querySelector("textarea")).toBe(textarea);
});

it("toggles on-demand split view without remounting panes, supports orientation switch, swap, and keyboard resize", async () => {
  await renderStateful("files");
  const filesBefore = pane("files");
  const textareaBefore = host.querySelector("textarea")!;

  await act(async () => splitBtn().click());
  expect(splitBtn().getAttribute("aria-pressed")).toBe("true");
  expect(pane("files").hidden).toBe(false);
  expect(pane("file:a/notes.md").hidden).toBe(false);
  expect(pane("diff:notes.md").hidden).toBe(true);
  expect(pane("files")).toBe(filesBefore);
  expect(host.querySelector("textarea")).toBe(textareaBefore);

  const separator = host.querySelector<HTMLElement>('[role="separator"]')!;
  expect(separator.getAttribute("aria-orientation")).toBe("vertical");
  const grid = host.querySelector<HTMLElement>(".ff-inspector-grid")!;
  keys(separator, "ArrowRight");
  expect(grid.style.gridTemplateColumns).toContain("54fr");

  // Switch horizontal -> vertical split.
  const dirBtn = host.querySelector<HTMLButtonElement>(".ff-inspector-tabbar__actions button")!;
  await act(async () => dirBtn.click());
  expect(host.querySelector('[role="separator"]')?.getAttribute("aria-orientation")).toBe("horizontal");

  // Merge back to single column.
  await act(async () => splitBtn().click());
  expect(host.querySelectorAll('[role="separator"]')).toHaveLength(0);
  expect(pane("files")).toBe(filesBefore);
  expect(host.querySelector("textarea")).toBe(textareaBefore);
});

it("splits directly when Shift+clicking another tab or dragging a tab onto a pane edge", async () => {
  await renderStateful("files");
  // Shift+click opens diff:notes.md alongside files.
  await act(async () => {
    tabTrigger("diff:notes.md").dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
  });
  expect(pane("files").hidden).toBe(false);
  expect(pane("diff:notes.md").hidden).toBe(false);
  expect(pane("file:a/notes.md").hidden).toBe(true);

  // Merge back, then test drag-to-split onto bottom edge.
  await act(async () => splitBtn().click());
  const aside = host.querySelector<HTMLElement>(".ff-right-inspector")!;
  const tabbar = host.querySelector<HTMLElement>(".ff-inspector-tabbar")!;
  const grid = host.querySelector<HTMLElement>(".ff-inspector-grid")!;
  aside.getBoundingClientRect = () => rect(0, 0, 400, 446);
  tabbar.getBoundingClientRect = () => rect(0, 0, 400, 46);
  grid.getBoundingClientRect = () => rect(0, 46, 400, 400);

  const guide = host.querySelector<HTMLElement>(".ff-inspector-drop-guide")!;
  expect(guide.hidden).toBe(true);
  mouse(tabTrigger("file:a/notes.md"), "pointerdown", 120, 20);
  mouse(document.body, "pointermove", 200, 380);
  expect(guide.hidden).toBe(false);
  expect(guide.dataset.edge).toBe("bottom");
  expect(aside.hasAttribute("data-shielded")).toBe(true);
  mouse(document.body, "pointerup", 200, 380);
  expect(guide.hidden).toBe(true);
  expect(aside.dataset.split).toBe("vertical");
  expect(pane("file:a/notes.md").hidden).toBe(false);
});

it("reorders tabs with Alt+Arrow keys without re-parenting mounted panes", async () => {
  await renderStateful("files");
  const before = pane("files");
  keys(tabTrigger("files"), "ArrowRight", { altKey: true });
  const labels = [...host.querySelectorAll<HTMLElement>("[data-inspector-tab]")].map(el => el.dataset.inspectorTab);
  expect(labels).toEqual(["file:a/notes.md", "files", "diff:notes.md"]);
  expect(pane("files")).toBe(before);
});

it("Delete on a focused tab closes it and never consumes editor or nested browser deletion", async () => {
  const close = vi.fn();
  const nested: InspectorTab[] = [
    { id: "browser", label: "Browser", kind: "browser", content: React.createElement("button", { role: "tab", "data-inner-browser-tab": true }, "Tab 1") },
    ...tabs,
  ];
  await renderStateful("file:a/notes.md", nested, close);
  keys(host.querySelector("textarea")!, "Delete");
  expect(close).not.toHaveBeenCalled();
  keys(tabTrigger("file:a/notes.md"), "Delete");
  expect(close).toHaveBeenCalledExactlyOnceWith("file:a/notes.md");

  close.mockClear();
  await renderStateful("browser", nested, close);
  keys(host.querySelector("[data-inner-browser-tab]")!, "Delete");
  expect(close).not.toHaveBeenCalled();
});

it("closes any tab from its close button", async () => {
  const close = vi.fn();
  await renderStateful("files", tabs, close);
  await act(async () => tabClose("files").click());
  expect(close).toHaveBeenLastCalledWith("files");
  await act(async () => tabClose("diff:notes.md").click());
  expect(close).toHaveBeenLastCalledWith("diff:notes.md");
});

it("reorders ids and keeps the saved order for ids still present", () => {
  expect(reconcileOrder(["c", "a", "x"], ["a", "b", "c"])).toEqual(["c", "a", "b"]);
  expect(moveId(["a", "b", "c"], "a", 2)).toEqual(["b", "c", "a"]);
  expect(moveId(["a", "b", "c"], "c", -3)).toEqual(["c", "a", "b"]);
});
