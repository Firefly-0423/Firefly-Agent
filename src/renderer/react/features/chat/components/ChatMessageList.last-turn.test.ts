// @vitest-environment jsdom
import { act, createElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("@ant-design/x", () => ({ Bubble: { List: ({ items, role }: {
  items: Array<{ key: string; role: string; content: string }>;
  role: Record<string, { contentRender?: (content: string, item: unknown) => ReactNode; footer?: (content: string, item: unknown) => ReactNode }>;
}) => items.map(item => createElement("section", { key: item.key },
  role[item.role]?.contentRender?.(item.content, item), role[item.role]?.footer?.(item.content, item))) },
CodeHighlighter: () => null, Think: () => null, ThoughtChain: () => null }));
vi.mock("../../../../../shared/renderer-base", () => ({ resolveAsset: (asset: string) => asset }));
vi.mock("./MermaidBlock", () => ({ MermaidBlock: () => null }));
vi.mock("./SvgCardBlock", () => ({ SvgCardBlock: () => null }));
import { AssistantMessageFooter, ChatMessageList, LastTurnEditAction, LastTurnIdsContext, type LastTurnIds } from "./ChatMessageList";

let root: Root, container: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("section"));
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const settled: LastTurnIds = { userMessageId: "question-latest", assistantMessageId: "reply-latest" };
const inProgress: LastTurnIds = { userMessageId: null, assistantMessageId: null };
const draw = async (ids: LastTurnIds, child: ReactElement) => {
  await act(async () => root.render(createElement(LastTurnIdsContext.Provider, { value: ids }, child)));
};
const footer = (callback: ReturnType<typeof vi.fn>, messageId = "reply-latest", streaming = false) =>
  createElement(AssistantMessageFooter, { messageId, streaming, content: streaming ? "Live reply" : "",
    mode: "chat", preferredAddress: "", revisionBusy: false, onRegenerateLastResponse: callback });
const action = (kind: string) => container.querySelector<HTMLButtonElement>(".ff-last-turn-action--" + kind);

test("targets the settled reply even in the reasoning-to-text gap and removes it during streaming", async () => {
  const regenerate = vi.fn().mockResolvedValue(true);
  await draw(settled, footer(regenerate));
  expect(action("regenerate")).not.toBeNull();
  await act(async () => action("regenerate")!.click());
  expect(regenerate.mock.calls).toStrictEqual([["question-latest", "reply-latest"]]);
  await draw(inProgress, footer(regenerate, "reply-latest", true));
  expect(action("regenerate")).toBeNull();
});

test("retargets footer controls when the next turn becomes revisable", async () => {
  const regenerate = vi.fn().mockResolvedValue(true);
  await draw(settled, footer(regenerate));
  expect(action("regenerate")).not.toBeNull();
  const next = { userMessageId: "question-next", assistantMessageId: "reply-next" };
  await draw(next, footer(regenerate));
  expect(action("regenerate")).toBeNull();
  await draw(next, footer(regenerate, "reply-next"));
  expect(action("regenerate")).not.toBeNull();
  await act(async () => action("regenerate")!.click());
  expect(regenerate.mock.calls).toStrictEqual([["question-next", "reply-next"]]);
});

test("edits the original user content and hides stale or streaming edit controls", async () => {
  const edit = vi.fn();
  const element = createElement(LastTurnEditAction, { messageId: "question-latest",
    content: "Please inspect the guide", disabled: false, onBeginEdit: edit });
  await draw(settled, element);
  expect(action("edit")).not.toBeNull();
  await act(async () => action("edit")!.click());
  expect(edit.mock.calls).toStrictEqual([["question-latest", "Please inspect the guide"]]);
  await draw(inProgress, element);
  expect(action("edit")).toBeNull();
  await draw({ userMessageId: "question-next", assistantMessageId: "reply-next" }, element);
  expect(action("edit")).toBeNull();
});

test.each(["chat", "work", "code"] as const)("renders only editing controls in the real %s message editor and retains a rejected edit", async (mode) => {
  const onEdit = vi.fn(async () => false);
  const regenerate = vi.fn(async () => true);
  const now = 111;
  await act(async () => root.render(createElement(ChatMessageList, { mode, conversationId: "editor-contract", preferredAddress: "Tester",
    onEditLastUserMessage: onEdit, onRegenerateLastResponse: mode === "chat" ? regenerate : undefined,
    messages: [
      { id: "earlier", role: "user", content: "Older request" },
      { id: "q", role: "user", content: "Read the fixture" },
      { id: "a", role: "assistant", content: "Read complete", answersUserMessageId: "q",
        runSnapshot: { status: "terminal", terminalStatus: "success", updatedAt: now } },
    ],
  })));
  expect(container.querySelectorAll(".ff-last-turn-action--edit")).toHaveLength(1);
  expect(Boolean(action("regenerate"))).toBe(mode === "chat");
  await act(async () => action("edit")!.click());
  const editor = () => container.querySelector<HTMLElement>(".ff-last-message-editor")!;
  expect(Array.from(editor().children, child => child.tagName)).toEqual(["TEXTAREA", "DIV"]);
  const input = editor().querySelector("textarea")!;
  expect(input.value).toBe("Read the fixture");
  expect(input.getAttribute("aria-label")).toBeTruthy();
  const controls = editor().querySelectorAll<HTMLButtonElement>("button");
  expect(controls).toHaveLength(2);
  expect(controls[1].matches(".is-primary")).toBe(true);
  expect([...controls].every(button => button.textContent?.trim() && !button.disabled)).toBe(true);
  await act(async () => controls[0].click());
  expect(container.querySelector(".ff-last-message-editor")).toBeNull();
  expect(onEdit).not.toHaveBeenCalled();
  await act(async () => action("edit")!.click());
  await act(async () => editor().querySelector<HTMLButtonElement>("button.is-primary")!.click());
  expect(onEdit.mock.calls).toStrictEqual(mode === "chat" ? [["q", "Read the fixture"]] : [["q", "Read the fixture", "a"]]);
  expect(regenerate).not.toHaveBeenCalled();
  expect(container.querySelector("textarea")?.value).toBe("Read the fixture");
});

test.each(["work", "code"] as const)("does not submit a stale %s anchor; its draft can be copied only in the original session", async (mode) => {
  const edit = vi.fn(async () => false);
  const question = { id: "q", role: "user" as const, content: "A draft to keep" };
  const reply = { id: "a", role: "assistant" as const, content: "Read complete", answersUserMessageId: "q",
    runSnapshot: { status: "terminal" as const, terminalStatus: "success" as const, updatedAt: 2 } };
  const next = { id: "next", role: "user" as const, content: "The new message" };
  const drawMode = async (conversationId: string, later = false) => act(async () => root.render(createElement(ChatMessageList, {
    conversationId, mode, preferredAddress: "Tester", onEditLastUserMessage: edit,
    messages: later ? [question, reply, next] : [question, reply],
  })));
  await drawMode("first");
  await act(async () => action("edit")!.click());
  expect(container.querySelector("textarea")?.readOnly).toBe(false);
  await drawMode("first", true);
  expect(container.querySelector<HTMLButtonElement>(".ff-last-message-editor button.is-primary")).toBeNull();
  const saved = () => container.querySelector<HTMLTextAreaElement>("textarea[readonly]")?.value;
  expect(saved()).toBe("A draft to keep");
  expect(edit).not.toHaveBeenCalled();
  await drawMode("second", true);
  expect(saved()).toBeUndefined();
  await drawMode("first", true);
  expect(saved()).toBe("A draft to keep");
});

test.each(["work", "code"] as const)("keeps the %s draft attached to the original assistant even when the user ID survives a revision", async (mode) => {
  const edit = vi.fn(async () => false);
  const question = { id: "same-user", role: "user" as const, content: "Original draft" };
  const reply = { id: "old-answer", role: "assistant" as const, content: "Completed", answersUserMessageId: question.id,
    runSnapshot: { status: "terminal" as const, terminalStatus: "success" as const, updatedAt: 2 } };
  const render = async (id: string) => act(async () => root.render(createElement(ChatMessageList, {
    conversationId: "same-session", preferredAddress: "Tester", mode, onEditLastUserMessage: edit,
    messages: [question, { ...reply, id }],
  })));
  await render(reply.id);
  await act(async () => action("edit")!.click());
  await render("new-answer");
  expect(container.querySelector<HTMLTextAreaElement>("textarea[readonly]")?.value).toBe("Original draft");
  expect(container.querySelector(".ff-last-message-editor button.is-primary")).toBeNull();
  expect(edit).not.toHaveBeenCalled();
});
