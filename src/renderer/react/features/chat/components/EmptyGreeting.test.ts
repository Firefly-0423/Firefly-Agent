// @vitest-environment jsdom
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayPeriod, EmptyGreeting } from "./EmptyGreeting";

const at = (hour: number, minute = 0) => new Date(2026, 0, 15, hour, minute);

describe("dayPeriod", () => {
  it.each([
    [0, 0, "evening"], [4, 59, "evening"],
    [5, 0, "morning"], [11, 59, "morning"],
    [12, 0, "afternoon"], [17, 59, "afternoon"],
    [18, 0, "evening"], [23, 59, "evening"],
  ] as const)("%i:%i is %s", (hour, minute, expected) => {
    expect(dayPeriod(at(hour, minute))).toBe(expected);
  });
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const render = (mode: string, onPick = vi.fn()) => { act(() => root.render(createElement(EmptyGreeting, { key: String(Date.now()), mode, onPick }))); return onPick; };
const title = () => host.querySelector("h2")!.textContent;

describe("EmptyGreeting", () => {
  it("greets by the time of day when the page opens", () => {
    for (const [time, expected] of [[at(8), "早上好，有什么可以帮你的吗？"], [at(13), "下午好，有什么可以帮你的吗？"], [at(21), "晚上好，有什么可以帮你的吗？"]] as const) {
      vi.setSystemTime(time);
      render("chat");
      expect(title()).toBe(expected);
    }
  });

  it("uses the task wording in Work and Code", () => {
    vi.setSystemTime(at(15));
    render("work");
    expect(title()).toBe("下午好，我们要构建什么？");
  });

  it("changes the greeting when the clock crosses a boundary while the page stays open", () => {
    vi.setSystemTime(at(11, 59));
    render("chat");
    expect(title()).toContain("早上好");
    act(() => { vi.setSystemTime(at(12, 1)); vi.advanceTimersByTime(60_000); });
    expect(title()).toContain("下午好");
  });

  it("offers three suggestions for the mode, and a click hands the text over exactly once without anything else", () => {
    vi.setSystemTime(at(9));
    const onPick = render("code");
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>(".ff-empty-suggestions__item"));
    expect(buttons.map((button) => button.textContent)).toStrictEqual([
      "读一遍这个项目，讲讲它的结构", "找出一个失败的测试并修好它", "给最近的改动写一段提交说明",
    ]);
    expect(buttons.every((button) => button.type === "button")).toBe(true);
    expect(onPick).not.toHaveBeenCalled();
    act(() => { buttons[1].dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onPick.mock.calls).toStrictEqual([["找出一个失败的测试并修好它"]]);
  });

  it("shows no illustration or image", () => {
    vi.setSystemTime(at(9));
    render("chat");
    expect(host.querySelector("img, svg, canvas")).toBeNull();
  });
});
