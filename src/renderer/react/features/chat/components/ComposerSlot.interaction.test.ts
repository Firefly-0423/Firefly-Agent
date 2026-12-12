// @vitest-environment jsdom
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerSlot } from "./ComposerSlot";
import type { PermissionInteraction } from "./run-presentation";

vi.mock("./ChatMessageList", () => ({
  MarkdownContent: ({ content }: { content: string }) => createElement("span", null, content),
}));

const permission: PermissionInteraction = { kind: "permission", id: "p1", toolName: "write_file", summary: "写入文件" };
const next: PermissionInteraction = { ...permission, id: "p2", summary: "运行命令" };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const decide = vi.fn();
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  decide.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const show = (interaction?: PermissionInteraction) => act(() => root.render(createElement(ComposerSlot, {
  composer: createElement("textarea", { defaultValue: "draft" }), interaction, onPermissionDecision: decide,
})));
const slot = () => host.querySelector<HTMLElement>(".ff-composer-slot")!;
const card = () => host.querySelector<HTMLElement>(".ff-composer-slot__interaction")!;
const composer = () => host.querySelector<HTMLElement>(".ff-composer-slot__composer")!;
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const button = (name: string) => Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((el) => el.textContent === name || el.getAttribute("aria-label") === name)!;

describe("approval takes the composer's place", () => {
  it("offers a separate stop choice only for eligible cards", () => {
    show(permission);
    expect(button("拒绝并查看摘要")).toBeUndefined();
    show({...permission, canRejectAndStop:true});
    click(button("拒绝并查看摘要"));
    expect(decide).toHaveBeenCalledExactlyOnceWith("p1", "reject-and-stop");
  });
  it("makes the composer inert while the card is open, and restores it when the card is answered", () => {
    show();
    expect(composer().hasAttribute("inert")).toBe(false);
    show(permission);
    expect(slot().classList.contains("is-occupied")).toBe(true);
    expect(composer().hasAttribute("inert")).toBe(true);
    expect(host.querySelector("textarea")?.value).toBe("draft");
    show();
    expect(slot().classList.contains("is-occupied")).toBe(false);
    expect(composer().hasAttribute("inert")).toBe(false);
    expect(host.querySelector(".ff-composer-slot__interaction")).toBeNull();
    expect(host.querySelector("textarea")?.value).toBe("draft");
  });

  it("moves keyboard focus onto the card, not onto a decision button", () => {
    show(permission);
    expect(document.activeElement).toBe(card());
    expect(card().contains(button("允许"))).toBe(true);
    expect(decide).not.toHaveBeenCalled();
  });

  it("approves and denies through real buttons", () => {
    show(permission);
    click(button("拒绝"));
    click(button("允许"));
    expect(decide.mock.calls).toStrictEqual([["p1", false], ["p1", true]]);
  });

  it("returns focus to the composer's text box once the card is gone", () => {
    show(permission);
    show();
    expect(document.activeElement).toBe(host.querySelector("textarea"));
  });
});

describe("folding the card", () => {
  it("folds with the button, hands the composer back, and leaves a button that reopens the card unchanged", () => {
    show(permission);
    click(button("收起，稍后处理"));
    expect(slot().classList.contains("is-folded")).toBe(true);
    expect(card().hasAttribute("hidden")).toBe(true);
    expect(composer().hasAttribute("inert")).toBe(false);
    const restore = host.querySelector<HTMLButtonElement>(".ff-composer-slot__restore")!;
    expect(restore.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(restore);
    click(restore);
    expect(slot().classList.contains("is-occupied")).toBe(true);
    expect(card().hasAttribute("hidden")).toBe(false);
    expect(decide).not.toHaveBeenCalled();
  });

  it("folds on Escape without answering", () => {
    show(permission);
    act(() => { button("允许").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(slot().classList.contains("is-folded")).toBe(true);
    expect(decide).not.toHaveBeenCalled();
  });

  it("opens a new card expanded even when the previous one was folded", () => {
    show(permission);
    click(button("收起，稍后处理"));
    show(next);
    expect(slot().classList.contains("is-occupied")).toBe(true);
    expect(slot().classList.contains("is-folded")).toBe(false);
    expect(card().textContent).toContain("运行命令");
  });
});
