// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_RAIL_PINS, SidebarNavActions } from "./SidebarNavActions";
import { SidebarUserRow } from "./SidebarUserRow";
import type { ChatPagePanel } from "./ChatPageNavigation";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function render(activePanel: ChatPagePanel | null = null, onTogglePanel = vi.fn(), onOpenSettings = vi.fn()) {
  const onNewTask = vi.fn();
  const onOpenSearch = vi.fn();
  act(() => root.render(createElement("div", null,
    createElement(SidebarNavActions, { mode: "chat", activePanel, onNewTask, onOpenSearch, onTogglePanel }),
    createElement(SidebarUserRow, { onOpenSettings }),
  )));
  return { onTogglePanel, onOpenSettings, onNewTask, onOpenSearch };
}

const rail = () => [...host.querySelectorAll<HTMLButtonElement>("[data-rail-item]")].map(button => button.dataset.railItem);
const item = (id: string) => host.querySelector<HTMLButtonElement>(`[data-rail-item="${id}"]`)!;
const openMore = async () => { await act(async () => item("more").click()); };
const menuItem = (id: string) => document.querySelector<HTMLButtonElement>(`[data-rail-menu-item="${id}"]`)!;
const pinOf = (id: string) => menuItem(id).parentElement!.querySelector<HTMLButtonElement>(".ff-sidebar-nav__menu-pin")!;

it("shows the pinned panels and ··· in the action list, with accessible names", () => {
  render();
  expect(rail()).toEqual([...DEFAULT_RAIL_PINS, "more"]);
  expect(item("plugin").getAttribute("aria-label")).toBe("插件");
  expect(host.querySelector<HTMLButtonElement>('button[aria-label="搜索"]')?.textContent).toBe("搜索");
});

it("opens and toggles a panel from the action list", () => {
  const { onTogglePanel } = render();
  act(() => item("plugin").click());
  expect(onTogglePanel).toHaveBeenLastCalledWith("plugin");
  const second = render("plugin");
  expect(item("plugin").getAttribute("aria-current")).toBe("page");
  act(() => item("plugin").click());
  expect(second.onTogglePanel).toHaveBeenCalledExactlyOnceWith("plugin");
});

it("lists every panel by name under ··· and opens the chosen one", async () => {
  const { onTogglePanel } = render();
  await openMore();
  expect([...document.querySelectorAll(".ff-sidebar-nav__menu-open span")].map(node => node.textContent)).toEqual(["插件", "模型", "定时任务"]);
  await act(async () => menuItem("scheduled").click());
  expect(onTogglePanel).toHaveBeenCalledExactlyOnceWith("scheduled");
});

it("mounts the ··· menu inside the sidebar so a folded sidebar stays open while the pointer is on it", async () => {
  act(() => root.render(createElement("aside", { id: "firefly-context-sidebar" },
    createElement(SidebarNavActions, { mode: "chat", activePanel: null, onNewTask: vi.fn(), onOpenSearch: vi.fn(), onTogglePanel: vi.fn() }))));
  await openMore();
  const sidebar = host.querySelector("#firefly-context-sidebar")!;
  expect(sidebar.contains(menuItem("plugin"))).toBe(true);
  expect(document.body.querySelector(":scope > .ff-sidebar-nav__popover, :scope > div > .ff-sidebar-nav__popover")).toBeNull();
});

it("lights ··· for an open panel that is not pinned", () => {
  render("model");
  expect(item("more").getAttribute("aria-current")).toBe("page");
});

it("pins and unpins panels and remembers the choice", async () => {
  render();
  await openMore();
  expect(pinOf("plugin").getAttribute("aria-pressed")).toBe("true");
  await act(async () => pinOf("model").click());
  await act(async () => pinOf("plugin").click());
  expect(rail()).toEqual(["model", "more"]);
  expect(JSON.parse(localStorage.getItem("ff.activityRail.pinned")!)).toEqual(["model"]);
});

it("moves focus along the action rows with the arrow keys", () => {
  render();
  const search = host.querySelector<HTMLButtonElement>('button[aria-label="搜索"]')!;
  act(() => search.focus());
  act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(document.activeElement).toBe(item("plugin"));
  act(() => { item("plugin").dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
  expect(document.activeElement).toBe(item("more"));
});

it("opens settings from the bottom user row with avatar, name, and chevron", () => {
  const { onOpenSettings } = render();
  const userBtn = host.querySelector<HTMLButtonElement>(".ff-sidebar-user__who")!;
  act(() => userBtn.click());
  expect(onOpenSettings).toHaveBeenCalledTimes(1);
  expect(userBtn.querySelector(".is-placeholder")?.textContent).toBe("U");
  expect(userBtn.querySelector(".ff-sidebar-user__name")?.textContent).toBe("本地用户");
  expect(userBtn.querySelector(".ff-sidebar-user__chevron")).not.toBeNull();
});

it("ignores retired pins and never offers its page under More", async () => {
  const original = JSON.stringify(["scheduled", "tool", "skill", "model"]);
  localStorage.setItem("ff.activityRail.pinned", original);
  render();
  expect(rail()).toEqual(["model", "scheduled", "more"]);
  expect(localStorage.getItem("ff.activityRail.pinned")).toBe(original);
  await openMore();
  expect(menuItem("tool")).toBeNull();
  expect(menuItem("skill")).toBeNull();
  for (const id of ["plugin", "model", "scheduled"]) expect(menuItem(id)).not.toBeNull();
});

it.each(["chat", "work", "code"] as const)("retains one ordinary New action in %s", mode => {
  const onNewTask = vi.fn(), onNewTemporaryChat = vi.fn();
  const staleProps = { mode, activePanel: null, onNewTask, onOpenSearch: vi.fn(), onTogglePanel: vi.fn(), onNewTemporaryChat };
  act(() => root.render(createElement(SidebarNavActions, staleProps)));
  const row = host.querySelector(".ff-page-newtask")!;
  const buttons = row.querySelectorAll<HTMLButtonElement>("button");
  expect(buttons).toHaveLength(1);
  act(() => buttons[0].click());
  expect(onNewTask).toHaveBeenCalledTimes(1);
  expect(onNewTemporaryChat).not.toHaveBeenCalled();
});
