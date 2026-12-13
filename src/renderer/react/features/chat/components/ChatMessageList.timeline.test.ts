// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolExecutionRecord } from "../../../../../shared/chat-types";
import { RunActivityDetail } from "./ChatMessageList";
import { FileLinkContext } from "./message-contexts";

vi.mock("../../../../../shared/renderer-base", () => ({ resolveAsset: (path: string) => path }));
vi.mock("./MermaidBlock", () => ({ MermaidBlock: () => null }));
vi.mock("./SvgCardBlock", () => ({ SvgCardBlock: () => null }));

let container: HTMLDivElement, root: Root;
const openFile = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  openFile.mockClear();
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

function render(tools: ToolExecutionRecord[], workspaceRoot: string | undefined = "E:/project") {
  act(() => root.render(createElement(FileLinkContext.Provider, { value: { workspaceRoot, openFile } },
    createElement(RunActivityDetail, { tools, reasoningBlocks: [], processMessages: [] }))));
}
const tool: ToolExecutionRecord = {
  id: "edit", name: "edit_file", status: "success", argsText: '{"path":"src/说明.ts"}', result: "saved",
  changes: [{ file: "src/说明.ts", kind: "modified", insertions: 12, deletions: 3 }],
};

it("shows file links and change counts before opening arguments and output, then collapses again", () => {
  render([tool]);
  expect(container.querySelector(".ff-tool-executions__counts")?.textContent).toBe("+12 −3");
  const target = container.querySelector<HTMLButtonElement>(".ff-tool-executions__file")!;
  expect(target.textContent).toBe("说明.ts");
  expect(target.title).toBe("src/说明.ts");
  act(() => target.click());
  expect(openFile).toHaveBeenCalledExactlyOnceWith("src/说明.ts");
  const toggle = container.querySelector<HTMLButtonElement>(".ff-tool-executions__toggle")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector(".ff-tool-executions__expanded")).toBeNull();
  act(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect([...container.querySelectorAll(".ff-tool-executions__result")].map(node => node.textContent)).toEqual([tool.argsText]);
  expect(container.querySelector(".ff-file-change-card__base")?.textContent).toBe("说明.ts");
  act(() => toggle.click());
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it.each(["../secret.txt", "E:/elsewhere/secret.txt", "https://example.com/secret.txt", "src/../../secret.txt"])(
  "keeps an unsafe file target %s as text without calling the workspace opener", (file) => {
    render([{ ...tool, changes: [{ ...tool.changes![0], file }] }]);
    expect(container.querySelector(".ff-tool-executions__file")).toBeNull();
    expect(openFile).not.toHaveBeenCalled();
  },
);

it("keeps file names readable without a bound workspace", () => {
  render([tool], "");
  expect(container.querySelector(".ff-tool-executions__file")).toBeNull();
  expect(container.querySelector(".ff-tool-executions__detail")?.textContent).toBe("说明.ts");
  expect(openFile).not.toHaveBeenCalled();
});

it("keeps an expanded running step open as progress, failure and output arrive", () => {
  const pending: ToolExecutionRecord = { id: "shell", name: "run_shell", argsText: '{"command":"check"}', status: "running" };
  render([pending]);
  const toggle = container.querySelector<HTMLButtonElement>(".ff-tool-executions__toggle")!;
  act(() => toggle.click());
  render([{ ...pending, progress: { message: "检查中", percent: 50 } }]);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector(".ff-tool-executions__status")?.textContent).toBe("检查中 (50%)");
  render([{ ...pending, status: "error", result: "check failed" }]);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector(".ant-thought-chain-status-error")).not.toBeNull();
  expect(container.querySelector(".ff-tool-executions__expanded")?.textContent).toContain("check failed");
});
