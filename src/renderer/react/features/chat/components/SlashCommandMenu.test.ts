// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { filterSlashItems, slashQuery, useSlashCommands, type SlashItem } from "./SlashCommandMenu";

vi.mock("../../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe("slash parsing", () => {
  it("opens only for a single word that starts with a slash", () => {
    expect(slashQuery("/")).toBe("");
    expect(slashQuery("/Comp")).toBe("comp");
    expect(slashQuery("/compact now")).toBeNull();
    expect(slashQuery("hello /compact")).toBeNull();
    expect(slashQuery("")).toBeNull();
  });
  it("ranks matching command prefixes before substrings", () => {
    const items: SlashItem[] = [
      { name: "code-review", description: "审查代码" },
      { name: "compact", description: "压缩" },
      { name: "clear", description: "清空" },
      { name: "recode", description: "x" },
    ];
    expect(filterSlashItems(items, "c").map(item => item.name)).toEqual(["clear", "code-review", "compact", "recode"]);
    expect(filterSlashItems(items, "审查").map(item => item.name)).toEqual(["code-review"]);
  });
});

describe("slash menu", () => {
  let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
  let api: ReturnType<typeof useSlashCommands>;
  const onChange = vi.fn(), onNewTask = vi.fn(), onNotice = vi.fn();
  const compactConversation = vi.fn(async () => ({ ok: true }));
  const legacyCatalog = vi.fn(async () => [{ id: "orphan", name: "Legacy", description: "", enabled: true }]);
  function Probe({ value }: { value: string }) {
    api = useSlashCommands({ value, conversationId: "s1", onChange, onNewTask, onNotice });
    return api.menu;
  }
  const show = async (value: string) => { await act(async () => { root.render(React.createElement(Probe, { value })); }); };
  const key = (name: string) => {
    let handled = false;
    act(() => { handled = api.onKeyDown({ key: name, shiftKey: false, preventDefault() {}, nativeEvent: { isComposing: false } } as never); });
    return handled;
  };
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    onChange.mockClear(); onNewTask.mockClear(); onNotice.mockClear(); compactConversation.mockClear();
    (window as never as { settings: unknown }).settings = { getSkillCatalog: legacyCatalog };
    (window as never as { chatStore: unknown }).chatStore = { compactConversation };
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  it("keeps ordinary commands without reading a legacy catalog", async () => {
    await show("/");
    const names = [...host.querySelectorAll(".ff-slash-menu__name")].map(node => node.textContent);
    expect(names).toEqual(["/clear", "/compact", "/new"]);
    expect(legacyCatalog).not.toHaveBeenCalled();
  });

  it("runs /compact on the conversation and reports the result", async () => {
    await show("/comp");
    expect(key("Enter")).toBe(true);
    expect(onChange).toHaveBeenCalledWith("");
    await act(async () => { await Promise.resolve(); });
    expect(compactConversation).toHaveBeenCalledWith("s1",{type:"compact"});
    expect(onNotice).toHaveBeenCalledWith("slash.compactDone", "success");
  });

  it("runs a command selected by keyboard", async () => {
    await show("/");
    key("ArrowUp");
    expect(key("Tab")).toBe(true);
    expect(onNewTask).toHaveBeenCalledOnce();
  });

  it("starts a new task with /new and closes on Escape without running anything", async () => {
    await show("/new");
    key("Enter");
    expect(onNewTask).toHaveBeenCalledOnce();
    await show("/cl");
    expect(key("Escape")).toBe(true);
    await show("/cl");
    expect(host.querySelector(".ff-slash-menu")).toBeNull();
    expect(key("Enter")).toBe(false);
  });

  it("stays closed for ordinary text", async () => {
    await show("hello");
    expect(host.querySelector(".ff-slash-menu")).toBeNull();
    expect(key("Enter")).toBe(false);
  });

  it("withholds /compact while a run is in flight", async () => {
    function Busy({ value }: { value: string }) {
      api = useSlashCommands({ value, conversationId: "s1", busy: true, onChange, onNewTask, onNotice });
      return api.menu;
    }
    await act(async () => { root.render(React.createElement(Busy, { value: "/comp" })); });
    expect(host.textContent).not.toContain("/compact");
    expect(compactConversation).not.toHaveBeenCalled();
  });
});
