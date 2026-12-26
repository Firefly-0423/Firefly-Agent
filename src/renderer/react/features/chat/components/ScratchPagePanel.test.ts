// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./ChatMessageList", () => ({
  MarkdownContent: ({ content }: { content: string }) => React.createElement("div", { "data-md-preview": "true" }, content),
}));
vi.mock("../../../i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { ScratchPagePanel } from "./ScratchPagePanel";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("ScratchPagePanel", () => {
  it("renders untitled header, four template pills, and populates structured markdown when a template is chosen", () => {
    act(() => root.render(React.createElement(ScratchPagePanel, { sessionId: "s-page" })));
    const title = host.querySelector<HTMLInputElement>(".ff-scratch-page__title")!;
    expect(title.placeholder).toBe("scratchPage.untitled");
    expect(host.querySelectorAll(".ff-scratch-page__tpl")).toHaveLength(4);

    act(() => host.querySelector<HTMLButtonElement>('[data-template="todo"]')!.click());
    expect(title.value).toBe("待办事项清单");
    expect(host.querySelector<HTMLTextAreaElement>(".ff-scratch-page__body")!.value).toContain("- [ ]");
    expect(host.querySelectorAll(".ff-scratch-page__tpl")).toHaveLength(0);
    expect(localStorage.getItem("ff.scratchPage.v1.s-page")).toContain("待办事项清单");
  });

  it("toggles between edit mode and rendered markdown preview", () => {
    act(() => root.render(React.createElement(ScratchPagePanel, { sessionId: "s-prev" })));
    act(() => host.querySelector<HTMLButtonElement>('[data-template="weekly"]')!.click());
    const previewBtn = host.querySelector<HTMLButtonElement>('[aria-label="scratchPage.previewMode"]')!;
    act(() => previewBtn.click());
    expect(host.querySelector('[data-md-preview="true"]')?.textContent).toContain("本周完成");
  });
});
