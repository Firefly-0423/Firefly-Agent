// @vitest-environment jsdom
import * as React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessageChannelSource } from "../../../../../shared/chat-types";

const bubbleListCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@ant-design/x", () => ({
  Bubble: { List: (props: Record<string, unknown>) => { bubbleListCalls.push(props); return null; } }, CodeHighlighter: () => null,
  ThoughtChain: ({ items }: { items: { key: string; title: React.ReactNode; description?: React.ReactNode }[] }) =>
    items.map((item) => React.createElement("div", { key: item.key, "data-chain-item": item.key }, item.title, " ", item.description)),
  Think: ({ icon, title, children }: { icon: React.ReactNode; title: React.ReactNode; children: React.ReactNode }) =>
    React.createElement("section", null, icon, title, children),
}));
vi.mock("../../../../../shared/renderer-base", () => ({ resolveAsset: (asset: string) => asset }));
vi.mock("./MermaidBlock", () => ({ MermaidBlock: () => null }));
vi.mock("./SvgCardBlock", () => ({ SvgCardBlock: () => null }));
import { ChatMessageList, assembleMessageItems, createMessageItems, formatChannelSourceLabel, MarkdownContent, resolveChannelConversationLabel,
  MemoryUseDetails, RunActivityContent, RunActivityDetail, finishedRunFacts, type ChatMessageItem, type EnabledSticker } from "./ChatMessageList";
import { RUN_AVATAR_URLS } from "../../../run-avatar";
import { createRoot } from "react-dom/client";
import { extractMessageStickerId, stripMessageStickerMarkers } from "./message-sticker";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => { vi.unstubAllGlobals(); document.head.replaceChildren(); document.body.replaceChildren(); });
const reply = (patch: Partial<ChatMessageItem> = {}): ChatMessageItem =>
  ({ id: "reply-review", role: "assistant", content: "Review complete", ...patch });
const items = (message: ChatMessageItem) => createMessageItems([message], []);
const roles = (message: ChatMessageItem) => items(message).map(item => item.role);
const activity = { startedAt: 100, completedAt: 200, reasoningMs: 0 };
test("the actual message list renders the neutral end row without START, text, tools or reasoning",()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const m=reply({content:"",runActivity:{...activity,observedCode:{work:"unknown",verification:"unavailable"}}});
  const materialized=createMessageItems([m],[],"code");
  expect(materialized.map(x=>x.role)).toEqual(["activity"]);
  for(const mode of ["chat","work"] as const)expect(createMessageItems([reply({content:"",runActivity:activity})],[],mode).map(x=>x.role)).not.toContain("activity");
  const host=document.body.appendChild(document.createElement("main")),root=createRoot(host);
  try {
    React.act(()=>root.render(React.createElement(RunActivityContent,{activityId:"no-start",activity:m.runActivity!,
      reasoningBlocks:[],processMessages:[],agentRounds:[],taskDelegations:[],tools:[],expanded:false,onExpand:()=>{}})));
    const caption=host.querySelector(".ff-run-activity__title")?.textContent;
    expect(caption).toContain("本轮已结束");expect(caption).toContain("改动待核对");expect(caption).toContain("验证状态不可确认");
  }finally{React.act(()=>root.unmount())}
});
const narration = [{ id: "inspection-note", content: "Inspecting the guide", afterToolCount: 0 }];
const draw = (props: Partial<React.ComponentProps<typeof RunActivityDetail>> = {}) =>
  renderToStaticMarkup(React.createElement(RunActivityDetail, { tools: [], reasoningBlocks: [], processMessages: [], ...props }));
function style(selector: string) {
  const tag = document.createElement("style");
  tag.textContent = readFileSync("src/renderer/react/features/chat/components/ChatMessageList.css", "utf8");
  document.head.append(tag);
  const rule = Array.from(tag.sheet!.cssRules).find(rule => (rule as CSSStyleRule).selectorText === selector) as CSSStyleRule | undefined;
  expect(rule).toBeDefined();
  return rule!.style;
}

test.each(["work", "code"] as const)("shows committed insertions once between adjacent rounds after opening %s history", mode => {
  const owner = reply({ runId: "run-1", runActivity: activity, agentRounds: [
    { id: "round-0", status: "completed", startedAt: 101, completedAt: 120 },
    { id: "round-1", status: "completed", startedAt: 121, completedAt: 140 },
  ], processMessages: [
    { id: "before", content: "Before supplement", roundId: "round-0", seq: 2 },
    { id: "after", content: "After supplement", roundId: "round-1", seq: 3 },
  ] });
  const markers = [2, 1].map(order => ({
    id: "supplement-" + order, role: "user" as const, content: "User supplement " + order,
    runInsertion: { version: 1 as const, runId: "run-1", assistantTurnId: owner.id, revision: 1, sequence: order,
      delivery: { round: 1, order } },
  }));
  const prior = { id: "original", role: "user" as const, content: "Original question" };
  const committedOnly = { ...markers[0], id: "committed-only", runInsertion: { ...markers[0].runInsertion, delivery: undefined } };
  const wrongRun = { ...markers[0], id: "wrong-run", runInsertion: { ...markers[0].runInsertion, runId: "run-2" } };
  const missingRound = { ...markers[0], id: "missing-round", runInsertion: { ...markers[0].runInsertion, delivery: { round: 5, order: 3 } } };
  const source = [prior, owner, ...markers, { ...markers[1] }, committedOnly, wrongRun, missingRound];
  const projected = createMessageItems(source, [], mode);
  expect(projected.filter(item => item.role === "user").map(item => item.key))
    .toEqual(["original", "committed-only", "wrong-run", "missing-round"]);
  const props = projected.find(item => item.role === "activity")?.extraInfo as Partial<React.ComponentProps<typeof RunActivityDetail>>;
  const html = draw(props);
  const order = ["Before supplement", "User supplement 1", "User supplement 2", "After supplement"].map(text => html.indexOf(text));
  expect(order.every(index => index >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(html.match(/User supplement 1/g)).toHaveLength(1);
  expect(createMessageItems(source, [], "chat").filter(item => item.role === "user").map(item => item.key))
    .toEqual(["original", "supplement-2", "supplement-1", "supplement-1", "committed-only", "wrong-run", "missing-round"]);
});

test("a sticker-only Work insertion keeps its sticker inside the owning activity", () => {
  const owner = reply({ runId: "run-1", runActivity: activity,
    agentRounds: [{ id: "round-0", status: "completed", startedAt: 100, completedAt: 150 }] });
  const supplement: ChatMessageItem = { id: "sticker", role: "user", content: "[sticker:test-harness]", sticker: "test-harness",
    runInsertion: { version: 1, runId: "run-1", assistantTurnId: owner.id, revision: 1, sequence: 1, delivery: { round: 1, order: 1 } } };
  const projected = createMessageItems([owner, supplement], [{ id: "test-harness", src: "/fixture-sticker.png" }], "work");
  expect(projected.some(item => item.role === "user")).toBe(false);
  const info = projected.find(item => item.role === "activity")?.extraInfo as Partial<React.ComponentProps<typeof RunActivityDetail>>;
  expect(draw(info)).toContain('src="/fixture-sticker.png"');
});

test("removes transport sticker markers while retaining the stored message and retired notice", () => {
  const stored: ChatMessageItem = { id: "archived-greeting", role: "user", content: "Greetings [sticker:calm]" };
  const [bubble] = items(stored);
  expect(bubble.content).toBe("Greetings");
  expect(bubble.extraInfo).toMatchObject({ stickerUnavailable: "表情包已下架" });
  expect(stored.content).toBe("Greetings [sticker:calm]");
  expect(extractMessageStickerId("[sticker:calm]")).toBe("calm");
  expect(stripMessageStickerMarkers("[sticker:calm]")).toBe("");
  expect(stripMessageStickerMarkers("Greetings [sticker:calm]")).toBe("Greetings");
});

test.each(["pending", "unknown", "interrupted"] as const)("keeps %s settlement text diagnostic without a formal assistant role", (state) => {
  const bubbles = items(reply({ content: "Cached response", responseStarted: true, ttsCacheKey: "unsafe-speech",
    sSettlement: { state, runId: "review-run", assistantEntryId: "canonical-entry", originalText: "Uncommitted response" } }));
  expect(bubbles.some(item => item.role === "assistant")).toBe(false);
  expect(bubbles.find(item => item.role === "sAudit")).toMatchObject({ content: "Uncommitted response", extraInfo: { state } });
});

test("adds the authoritative file read report separately from the model claim", () => {
  const message = reply({ content: "All pages were read", responseStarted: true, workReadReport: {
    status: "partial", files: [{ name: "guide.txt", status: "partial", coveredLines: 3, requiredLines: 6, totalLines: 6 }],
  } });
  const bubbles = items(message);
  expect(bubbles.map(item => item.role)).toStrictEqual(["assistant", "system"]);
  expect(String(bubbles[1].content)).toContain("3/6");
  expect(message.content).toBe("All pages were read");
});

test("uses transient display text without modifying persisted content", () => {
  const message = reply({ content: "", transientText: "Draft preview", responseStarted: true, streaming: true });
  expect(items(message)[0]).toMatchObject({ role: "assistant", content: "Draft preview", extraInfo: { streaming: true } });
  expect(message.content).toBe("");
});

test.each([true, false])("renders Markdown for streaming=%s without live-tail decorations", (streaming) => {
  const html = renderToStaticMarkup(React.createElement(MarkdownContent, { content: "Visible response", streaming }));
  expect(html.replace(/<[^>]+>/g, "")).toContain("Visible response");
  expect(html).not.toContain("data-sd-animate");
  expect(html).toContain("ff-streamdown-message");
  for (const forbidden of ["ff-live-answer", "流萤正在生成…"]) expect(html).not.toContain(forbidden);
});

test("keeps heading spacing and underline independent from following paragraphs", () => {
  const first = style(".ff-message--assistant .ff-message-markdown h1");
  expect(first.getPropertyValue("padding-bottom")).toBe("8px");
  expect(first.getPropertyValue("border-bottom")).toMatch(/^1px solid/);
  expect(first.getPropertyValue("margin")).toBe("26px 0px 16px");
  expect(style(".ff-message--assistant .ff-message-markdown h2").getPropertyValue("margin")).toBe("24px 0px 10px");
  expect(style(".ff-message--assistant .ff-message-markdown h3").getPropertyValue("margin")).toBe("20px 0px 8px");
  const css = readFileSync("src/renderer/react/features/chat/components/ChatMessageList.css", "utf8");
  expect(css).not.toContain("ff-live-answer");
  expect(css).not.toContain("ff-live-answer-breathe");
});

test("shows activity only for a live run or a terminal run containing process content", () => {
  expect(roles(reply({ content: "", runActivity: { ...activity, keepExpanded: true }, responseStarted: false, processMessages: narration })))
    .toStrictEqual(["activity"]);
  expect(roles(reply({ runActivity: activity, responseStarted: true }))).toStrictEqual(["assistant"]);
  expect(roles(reply({ content: "", runActivity: { startedAt: 100, reasoningMs: 0 } }))).toStrictEqual(["activity"]);
  expect(roles(reply({ runActivity: activity, responseStarted: true, processMessages: narration }))).toStrictEqual(["activity", "assistant"]);
});

test("retains exactly one visible avatar for activity replies and normal avatars for plain replies", () => {
  const bubbles = items(reply({ runActivity: activity, processMessages: narration }));
  expect(bubbles.find(item => item.role === "activity")?.avatar).toBeTruthy();
  expect(bubbles.find(item => item.role === "assistant")?.rootClassName).toContain("ff-message--assistant-run");
  expect(style(".ff-message--assistant-run .ant-bubble-avatar").getPropertyValue("visibility")).toBe("hidden");
  const css = readFileSync("src/renderer/react/features/chat/components/ChatMessageList.css", "utf8");
  expect(css).not.toMatch(/\.ff-message--activity \.ant-bubble-avatar \{\s*display: none/);
  expect(items(reply({ runActivity: activity }))[0].rootClassName ?? "").not.toContain("ff-message--assistant-run");
});

test("attaches review to a settled answer, or creates an aligned standalone review without formal text", () => {
  const answered = items(reply({ streaming: false, runId: "review-run" }));
  expect(answered.map(item => item.role)).toStrictEqual(["assistant"]);
  expect(answered[0].extraInfo?.reviewRunId).toBe("review-run");
  const noAnswer = items(reply({ content: "", streaming: false, runId: "review-run",
    sSettlement: { state: "unknown", runId: "review-run", assistantEntryId: "entry-review", originalText: "Unsettled" } }));
  const review = noAnswer.find(item => item.role === "review");
  expect(review?.extraInfo?.runId).toBe("review-run");
  expect(review?.avatar).toBeTruthy();
  expect(review?.rootClassName).toContain("ff-message--review-run");
  const avatar = style(".ff-message--review-run .ant-bubble-avatar");
  expect(avatar.getPropertyValue("display")).toBe("block");
  expect(avatar.getPropertyValue("visibility")).toBe("hidden");
  expect(style(".ff-message--review-run .ant-bubble-body").getPropertyValue("width"))
    .toBe("calc(100% - 38px - var(--ff-avatar-gap))");
  expect(roles(reply({ streaming: true, runId: "stream-run" }))).not.toContain("review");
  expect(roles(reply({ streaming: false }))).not.toContain("review");
});

test("adds only group sender names to incoming bubbles and preserves source metadata", () => {
  const source: ChatMessageChannelSource = { channel: "wechat", chatType: "group", senderName: "Guide author" };
  expect(formatChannelSourceLabel(source, "incoming")).toBe("Guide author");
  for (const candidate of [{ ...source, chatType: "private" }, { channel: "qq", senderName: "Legacy author" }, { channel: "unknown" }]) {
    expect(formatChannelSourceLabel(candidate as ChatMessageChannelSource, "incoming")).toBe("");
  }
  expect(formatChannelSourceLabel({ channel: "qq" }, "outgoing")).toBe("");
  const [bubble] = items({ id: "channel-question", role: "user", content: "Review tomorrow", channelSource: source });
  expect(bubble.content).toBe("Review tomorrow");
  expect(bubble.extraInfo?.channelSource).toStrictEqual(source);
  expect(resolveChannelConversationLabel([{ channelSource: source }, { channelSource: source }])).toBe("微信 · 同一对话");
  expect(resolveChannelConversationLabel([{ channelSource: source }, { channelSource: { channel: "qq" } }])).toBe("微信、QQ · 同一对话");
  expect(resolveChannelConversationLabel([{}])).toBeNull();
});

const rounds = [
  { id: "inspection", status: "completed" as const, startedAt: 100, completedAt: 200 },
  { id: "verification", status: "running" as const, startedAt: 300 },
];
test("keeps the live event timeline flat and in sequence across model rounds", () => {
  const html = draw({ live: true, agentRounds: rounds,
    reasoningBlocks: [{ id: "plan", roundId: "inspection", content: "Plan the inspection", seq: 0 },
      { id: "evaluate", roundId: "verification", content: "Evaluate the result", seq: 3 }],
    processMessages: [{ id: "announce", roundId: "inspection", content: "Inspect the workspace", seq: 1 }],
    tools: [{ id: "scan", roundId: "inspection", name: "list_dir", status: "success", seq: 2 }],
  });
  expect(html).not.toContain("ff-agent-round");
  for (const text of ["Plan the inspection", "Inspect the workspace"]) expect(html).toContain(text);
  expect(html.indexOf("Plan the inspection")).toBeLessThan(html.indexOf("Inspect the workspace"));
  // The finished thought after the listing folds into that step's row.
  expect(html).toContain('data-chain-item="group-scan"');
  expect(html).not.toContain("Evaluate the result");
});

test("folds a live stretch of reads and searches into one line of counts and keeps a command on its own", () => {
  const html = draw({ live: true, agentRounds: [rounds[1]], reasoningBlocks: [], processMessages: [],
    tools: [{ id: "r1", roundId: "verification", name: "read_file", status: "success", seq: 1, argsText: JSON.stringify({ path: "src/main.rs" }) },
      { id: "s1", roundId: "verification", name: "search_code", status: "success", seq: 2 },
      { id: "r2", roundId: "verification", name: "read_file", status: "success", seq: 3, argsText: JSON.stringify({ path: "notes/todo.md" }) },
      { id: "x1", roundId: "verification", name: "run_shell", status: "running", seq: 4, argsText: JSON.stringify({ command: "cargo test" }) }],
  });
  const text = html.replace(/<[^>]+>/g, "");
  expect(text).toContain("读取 2 个文件 · 搜索 1 次");
  expect(text).toContain("main.rs, todo.md");
  expect(text).toContain("cargo test");
  expect(html.match(/ff-tool-executions"/g)).toHaveLength(2);
});
test("a finished run reads as one timeline: narration, thinking and steps, without per-round headers", () => {
  const html = draw({ agentRounds: rounds,
    reasoningBlocks: [{ id: "cached-thought", roundId: "verification", content: "Inspection understood", streaming: false, seq: 3 }],
    processMessages: [{ id: "intro", roundId: "inspection", content: "Inspecting directories", seq: 0 },
      { id: "followup", roundId: "verification", content: "Verifying cancellation", seq: 2 }],
    tools: [{ id: "scan", roundId: "inspection", name: "list_dir", status: "success", seq: 1 },
      { id: "read", roundId: "verification", name: "read_file", status: "success", seq: 4 }],
  });
  expect(html).not.toContain("ff-agent-round");
  const text = html.replace(/<[^>]+>/g, "");
  for (const visible of ["Inspecting directories", "Verifying cancellation"]) expect(text).toContain(visible);
  // The finished thought and the read after it fold into one row of counts.
  expect(html).toContain('data-chain-item="group-cached-thought"');
  expect(text).not.toContain("Inspection understood");
  expect(text).not.toContain("流萤已完成");
  expect(text.indexOf("Inspecting directories")).toBeLessThan(text.indexOf("Verifying cancellation"));
});

test("a finished run that recovered from a failed step still says so in its collapsed caption", () => {
  expect(finishedRunFacts([{ id: "x1", roundId: "inspection", name: "run_shell", status: "error", seq: 1 },
    { id: "read", roundId: "verification", name: "read_file", status: "success", seq: 2 }] as never)).toEqual(["读取 1 个文件", "1 项失败"]);
  expect(finishedRunFacts([{ id: "read", roundId: "verification", name: "read_file", status: "success", seq: 2 }] as never)).toEqual(["读取 1 个文件"]);
});

test("labels interrupted generated text and keeps a finished edit as its own step", () => {
  const interrupted = draw({ agentRounds: [rounds[1]], interrupted: true,
    processMessages: [{ id: "unfinished", roundId: "verification", content: "Partial inspection", interrupted: true }] });
  expect(interrupted).toContain("未完成的生成内容");
  expect(interrupted).toContain("Partial inspection");
  const changed = draw({ agentRounds: [rounds[0]], tools: [{ id: "patch", roundId: "inspection", name: "str_replace", status: "success",
    changes: [{ file: "lib/guide.ts", kind: "modified", insertions: 6, deletions: 2 }] }] });
  expect(changed).toContain('data-chain-item="patch"');
  expect(changed).not.toContain("流萤已完成");
  expect(draw({ agentRounds: [rounds[0]], processMessages: [{ id: "visible-narration", roundId: "inspection", content: "Inspection commentary" }],
    tools: [{ id: "scan", roundId: "inspection", name: "list_dir", status: "success" }] })).toContain("Inspection commentary");
});

test("renders delegated task attribution in its owning round", () => {
  const html = draw({ agentRounds: [rounds[1]], taskDelegations: [{
    invocationId: "delegated-check", taskId: "check-guide", roundId: "verification", description: "Check the guide",
    nickname: "银狼", assetFileName: "银狼.png", status: "running",
  }] });
  for (const text of ["流萤委托了", "银狼", "Check the guide"]) expect(html).toContain(text);
});

test("reuses derived bubbles for unchanged messages and invalidates only replaced messages", () => {
  const user: ChatMessageItem = { id: "question-review", role: "user", content: "Inspect the guide" }, assistant = reply({ content: "Partial" });
  const stickers: EnabledSticker[] = [];
  const first = assembleMessageItems([user, assistant], stickers, null);
  const repeated = assembleMessageItems([user, assistant], stickers, first.cache);
  expect(repeated.items).not.toBe(first.items);
  expect(repeated.items[0]).toBe(first.items[0]);
  expect(repeated.items[1]).toBe(first.items[1]);
  const updated = assembleMessageItems([user, { ...assistant, content: "Complete response" }], stickers, repeated.cache);
  expect(updated.items[0]).toBe(first.items[0]);
  expect(updated.items[1]).not.toBe(first.items[1]);
  expect(updated.items[1].content).toBe("Complete response");
});

test("refreshes sticker addresses when the catalog identity changes", () => {
  const user: ChatMessageItem = { id: "sticker-request", role: "user", content: "[sticker:custom-wave]" };
  const catalog = [{ id: "custom-wave", src: "https://assets.invalid/wave-first.png" }];
  const first = assembleMessageItems([user], catalog, null);
  const unchanged = assembleMessageItems([user], catalog, first.cache);
  expect(unchanged.items[0]).toBe(first.items[0]);
  const next = assembleMessageItems([user], [{ id: "custom-wave", src: "https://assets.invalid/wave-next.png" }], unchanged.cache);
  expect(next.items[0]).not.toBe(first.items[0]);
  expect(next.items[0].extraInfo?.stickerUrl).toBe("https://assets.invalid/wave-next.png");
});

test("preserves reasoning/answer item order and identities on cache hits", () => {
  const message = reply({ runId: "review-run", reasoningBlocks: [{ id: "thought-review", content: "Inspect carefully", streaming: false }] });
  const catalog: EnabledSticker[] = [];
  const first = assembleMessageItems([message], catalog, null);
  expect(first.items.map(item => item.key)).toStrictEqual(["reply-review-reasoning-thought-review", "reply-review"]);
  const second = assembleMessageItems([message], catalog, first.cache);
  expect(second.items.map(item => item.key)).toStrictEqual(first.items.map(item => item.key));
  expect(second.items.every((item, index) => item === first.items[index])).toBe(true);
});

test("displays live tool progress message on running tool card", () => {
  const html = draw({
    live: true,
    agentRounds: [rounds[1]],
    tools: [{
      id: "plugin-step",
      roundId: "verification",
      name: "demo_sync",
      displayName: "同步数据",
      status: "running",
      progress: { message: "上传分片", percent: 60 },
    }],
  });
  const text = html.replace(/<[^>]+>/g, "");
  expect(text).toContain("同步数据");
  expect(text).toContain("上传分片 (60%)");
});

test("gives scroll ownership solely to outer useScrollPinning without Bubble.List autoScroll or 100ms jump timer", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  bubbleListCalls.length = 0;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const scrollToSpy = vi.fn();
  try {
    React.act(() => {
      root.render(React.createElement(ChatMessageList, {
        messages: [{ id: "m1", role: "user", content: "Hello" }],
        conversationId: "session-a",
        mode: "chat",
        preferredAddress: "",
      }));
    });
    expect(bubbleListCalls.at(-1)?.autoScroll).toBe(false);
    const scroller = host.querySelector(".ff-message-list") as HTMLDivElement;
    scroller.scrollTo = scrollToSpy;
    React.act(() => {
      root.render(React.createElement(ChatMessageList, {
        messages: [{ id: "m2", role: "user", content: "Switched" }],
        conversationId: "session-b",
        mode: "chat",
        preferredAddress: "",
      }));
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(200);
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    const css = readFileSync("src/renderer/react/features/chat/components/ChatMessageList.css", "utf8");
    expect(css).toMatch(/\.ff-message-list \.ant-bubble-list-scroll-box\s*\{[^}]*overflow-y:\s*visible/);
  } finally {
    vi.useRealTimers();
    React.act(() => root.unmount());
    host.remove();
  }
});

test("renders Firefly run avatar in both processing and complete headers and swaps on completion", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(13_000);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const baseProps = {
    activityId: "act-1",
    reasoningBlocks: [],
    processMessages: [],
    agentRounds: [],
    taskDelegations: [],
    tools: [],
    expanded: false,
    onExpand: () => {},
  };
  try {
    React.act(() => {
      root.render(React.createElement(RunActivityContent, {
        ...baseProps,
        activity: { startedAt: 1000, reasoningMs: 0 },
      }));
    });
    const header = host.querySelector(".ff-run-activity__header");
    expect(header).not.toBeNull();
    const processingImgs = header!.querySelectorAll("img");
    expect(processingImgs).toHaveLength(1);
    expect(processingImgs[0].getAttribute("src")).toBe(RUN_AVATAR_URLS.working);
    expect(processingImgs[0].getAttribute("alt")).toBe("");
    expect(processingImgs[0].getAttribute("aria-hidden")).toBe("true");
    expect(header!.querySelector(".ff-dot-spinner, [role='status']")).toBeNull();
    const processingCaption = header!.querySelector(".ff-run-activity__title")?.textContent ?? "";
    expect(processingCaption).toContain("流萤正在处理中");

    React.act(() => {
      root.render(React.createElement(RunActivityContent, {
        ...baseProps,
        activity: { startedAt: 1000, completedAt: 13_000, reasoningMs: 0 },
      }));
    });
    const completeImgs = header!.querySelectorAll("img");
    expect(completeImgs).toHaveLength(1);
    expect(completeImgs[0].getAttribute("src")).toBe(RUN_AVATAR_URLS.done);
    expect(completeImgs[0].getAttribute("alt")).toBe("");
    expect(completeImgs[0].getAttribute("aria-hidden")).toBe("true");
    expect(header!.querySelector(".ff-dot-spinner, [role='status']")).toBeNull();
    const completeCaption = header!.querySelector(".ff-run-activity__title")?.textContent ?? "";
    expect(completeCaption).toContain("流萤已处理");

    React.act(() => {
      root.render(React.createElement(RunActivityContent, {
        ...baseProps,
        activity: { startedAt: 1000, reasoningMs: 0 },
        runStatusNotice: "流萤已停止",
      }));
    });
    const noticeImgs = header!.querySelectorAll("img");
    expect(noticeImgs).toHaveLength(1);
    expect(noticeImgs[0].getAttribute("src")).toBe(RUN_AVATAR_URLS.done);
    expect(header!.querySelector(".ff-run-activity__title")?.textContent).toBe("流萤已停止");

    const css = readFileSync("src/renderer/react/features/chat/components/ChatMessageList.css", "utf8");
    expect(style(".ff-run-activity.is-complete .ff-run-activity__header").getPropertyValue("min-height")).toBe("28px");
    expect(style(".ff-run-activity__art-img").getPropertyValue("object-fit")).toBe("contain");
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.ff-run-activity\.is-processing \.ff-run-activity__art-img\s*\{\s*animation:\s*none;/);
  } finally {
    vi.useRealTimers();
    React.act(() => root.unmount());
    host.remove();
  }
});

test("shows the memory-use disclosure only for a safe actual receipt", () => {
  const receipt = { facts: 1, historyMatches: 2, historyCoverage: "partial" };
  const drawReceipt = (value: unknown) => renderToStaticMarkup(React.createElement(MemoryUseDetails, { receipt: value }));
  expect(drawReceipt(receipt)).toContain("<details");
  const excerpt = drawReceipt({ ...receipt, historyCoverage: "complete", historyExcerpted: true });
  const excerptWarning = "有些旧对话只带入了片段，不是完整内容。";
  const coverageWarning = "本轮历史检索未完整覆盖";
  expect(excerpt).toContain("带入的记忆：1 条");
  expect(excerpt).toContain(excerptWarning);
  expect(excerpt).not.toContain(coverageWarning);
  expect(drawReceipt(receipt)).toContain(coverageWarning);
  expect(drawReceipt(receipt)).not.toContain(excerptWarning);
  const both = drawReceipt({ ...receipt, historyExcerpted: true });
  expect(both).toContain(coverageWarning);
  expect(both).toContain(excerptWarning);
  expect(drawReceipt(undefined)).toBe("");
  expect(drawReceipt({ ...receipt, title: "private title" })).toBe("");
  const contextUsage = { phase: "terminal" as const, totalTokens: 1, contextWindowTokens: 1000, updatedAt: 1, messageCount: 1, categories: [], memoryUse: receipt as {facts:number;historyMatches:number;historyCoverage:"partial"} };
  expect(items(reply({ contextUsage }))[0].extraInfo).toMatchObject({ memoryUse: receipt });
  expect(items(reply({ contextUsage: { ...contextUsage, phase: "preRequest" } }))[0].extraInfo).not.toHaveProperty("memoryUse");
});

test.each([
  ["model output", "assistant", undefined],
  ["typed user text", "user", undefined],
  ["mirrored channel text", "user", { channel: "wechat", chatType: "private" }],
] as const)("does not render an automatic image from %s, but preserves the description and manual link", (_source, role, channelSource) => {
  const content = "![Fixture illustration](https://images.example.invalid/fixture.png)\n\n[Open manually](https://docs.example.invalid/guide)";
  renderToStaticMarkup(React.createElement(ChatMessageList, {
    messages: [{ id: "image-fixture", role, content, channelSource }],
    conversationId: "image-policy", mode: "chat", preferredAddress: "",
  }));
  const roles = bubbleListCalls.at(-1)?.role as Record<string, {
    contentRender: (markdown: string, info: { extraInfo: { channelSource?: ChatMessageChannelSource } }) => React.ReactNode;
  }>;
  const html = renderToStaticMarkup(roles[role].contentRender(content, { extraInfo: { channelSource } }));
  expect(html).not.toMatch(/<img\b|rel="preload"[^>]*as="image"/);
  expect(html).not.toContain("images.example.invalid");
  expect(html).toContain("Fixture illustration");
  expect(html).toContain('href="https://docs.example.invalid/guide"');
});


test("the Chat question panel keeps Markdown alternative text without emitting an image request", async () => {
  const { AskUserPanel } = await import("./InteractionPanel");
  const content = "![Question illustration](https://images.example.invalid/question.png)";
  const markup = renderToStaticMarkup(React.createElement(AskUserPanel, { interaction: {
    kind: "ask", id: "image-question", runId: "fixture-run", revision: 1, responseKind: "submission",
    question: content, options: [{ id: "safe", label: "Continue normally" }],
  } }));
  expect(markup).toContain("Question illustration");
  expect(markup).not.toMatch(/<img\b|rel="preload"[^>]*as="image"/);
  expect(markup).not.toMatch(/(?:src|srcset|href)="[^"]*images[.]example[.]invalid/);
});
