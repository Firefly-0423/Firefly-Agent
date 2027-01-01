// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("./DesktopAsrButton", () => ({ DesktopAsrButton: () => null }));
vi.mock("./PermissionControl", () => ({ PermissionControl: () => null }));
vi.mock("../../../../../shared/renderer-base", () => ({ resolveAsset: (asset: string) => asset }));
import { ChatComposer } from "./ChatComposer";
import { t } from "../../../i18n";

let root: Root, host: HTMLElement;
type Props = React.ComponentProps<typeof ChatComposer>;
let settings: Partial<Props>;
const actions = {
  send: vi.fn(), queue: vi.fn(), stop: vi.fn(), remove: vi.fn(),
  edit: vi.fn().mockResolvedValue(true), adjust: vi.fn().mockResolvedValue(true),
};
beforeEach(() => {
  Object.values(actions).forEach(mock => mock.mockClear());
  vi.stubGlobal("React", React);
  vi.stubGlobal("chat", { getEnabledStickers: vi.fn().mockResolvedValue([]) });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("main"));
  root = createRoot(host);
  settings = {};
});
afterEach(async () => { await React.act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

function Controlled() {
  const [draft, change] = React.useState(settings.value ?? "");
  return React.createElement(ChatComposer, {
    mode: "chat", docked: true, attachments: [], modelBusy: false, ...settings,
    value: draft, onChange: change, onSubmit: actions.send, onQueueMessage: actions.queue, onCancel: actions.stop,
    onRemoveQueuedMessage: actions.remove, onEditQueuedMessage: actions.edit, onAdjustQueuedMessage: actions.adjust,
    onChooseWorkspace: vi.fn(), onChooseFiles: vi.fn(), onRemoveAttachment: vi.fn(), onScreenshot: vi.fn(), onChooseSticker: vi.fn(),
  });
}
async function update(patch: Partial<Props> = {}) {
  Object.assign(settings, patch);
  await React.act(async () => root.render(React.createElement(Controlled)));
}
const editor = () => host.querySelector("textarea")!;
const labelled = (label: string, scope: ParentNode = host) =>
  Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(button => button.getAttribute("aria-label") === label);
async function type(node: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(node, text);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function enter(extra: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...extra });
  await React.act(async () => editor().dispatchEvent(event));
  return event;
}

test.each([false, true])("routes plain Enter according to busy=%s with an editable draft", async (busy) => {
  await update({ modelBusy: busy });
  expect(editor().disabled).toBe(false);
  // The Firefly prompt stays while a run is busy; Enter queues instead of sending.
  if (busy) expect(editor().placeholder).not.toContain("Enter");
  await type(editor(), "Inspect release notes");
  expect(editor().value).toBe("Inspect release notes");
  await enter();
  expect((busy ? actions.queue : actions.send).mock.calls).toStrictEqual([["Inspect release notes"]]);
  expect(busy ? actions.send : actions.queue).not.toHaveBeenCalled();
  expect(actions.stop).not.toHaveBeenCalled();
});

test("sends from the built-in idle send button", async () => {
  await update();
  await type(editor(), "Publish the summary");
  const send = Array.from(host.querySelectorAll("button")).find(button => button.querySelector(".anticon-arrow-up"));
  expect(send).toBeTruthy();
  await React.act(async () => send!.click());
  expect(actions.send.mock.calls).toStrictEqual([["Publish the summary"]]);
});

test("does not submit a sticker-only Work draft before the workspace is selected", async () => {
  const marker = "[sticker:firefly-peek]";
  vi.stubGlobal("chat", { getEnabledStickers: async () => [{ id: "firefly-peek", src: "peek.png" }] });
  await update({ mode: "work", value: marker });
  expect(editor().disabled).toBe(true);
  expect(editor().value).toBe("");
  expect(host.querySelector(".ff-composer__attachment--sticker")).not.toBeNull();
  const send = () => host.querySelector<HTMLButtonElement>(".ff-composer__send-sticker button")!;
  await React.act(async () => send().click());
  expect(actions.send).not.toHaveBeenCalled();
  expect(send().disabled).toBe(true);

  // Selecting the existing workspace enables the same draft without removing its marker.
  await update({ workspaceName: "Selected workspace" });
  expect(editor().disabled).toBe(false);
  expect(send().disabled).toBe(false);
  await React.act(async () => send().click());
  expect(actions.send).toHaveBeenCalledExactlyOnceWith(marker);
});

test("still sends a sticker-only draft in ordinary Chat without a workspace", async () => {
  const marker = "[sticker:firefly-peek]";
  vi.stubGlobal("chat", { getEnabledStickers: async () => [{ id: "firefly-peek", src: "peek.png" }] });
  await update({ mode: "chat", value: marker });
  expect(editor().value).toBe("");
  const send = host.querySelector<HTMLButtonElement>(".ff-composer__send-sticker button")!;
  expect(send.disabled).toBe(false);
  await React.act(async () => send.click());
  expect(actions.send).toHaveBeenCalledExactlyOnceWith(marker);
});

test("keeps stop enabled and has no separate queue-send button during a run", async () => {
  await update({ modelBusy: true });
  await type(editor(), "Pending followup");
  expect(labelled(t("composer.queueSend"))).toBeUndefined();
  const stop = labelled(t("composer.stopRun"));
  expect(stop).toBeTruthy();
  expect(stop!.disabled).toBe(false);
  expect(actions.queue).not.toHaveBeenCalled();
  expect(actions.send).not.toHaveBeenCalled();
  await React.act(async () => stop!.click());
  expect(actions.stop).toHaveBeenCalledTimes(1);
  expect(actions.queue).not.toHaveBeenCalled();
});

test.each([false, true])("allows Shift+Enter without sending, queueing or cancellation; busy=%s", async (modelBusy) => {
  await update({ modelBusy });
  await type(editor(), "Multiline draft");
  const event = await enter({ shiftKey: true });
  expect(event.defaultPrevented).toBe(false);
  for (const mock of [actions.send, actions.queue, actions.stop]) expect(mock).not.toHaveBeenCalled();
});

test("ignores Ctrl+Enter, empty drafts and IME confirmation until composition ends", async () => {
  await update();
  await enter();
  expect(actions.send).not.toHaveBeenCalled();
  await type(editor(), "Modified shortcut");
  await enter({ ctrlKey: true });
  expect(actions.send).not.toHaveBeenCalled();
  await update({ modelBusy: true });
  await type(editor(), "pinyin");
  await React.act(async () => editor().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  await enter();
  expect(actions.queue).not.toHaveBeenCalled();
  await React.act(async () => editor().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await enter();
  expect(actions.queue.mock.calls).toStrictEqual([["pinyin"]]);
});

test("returns a finished Work run to idle without replacing the editor", async () => {
  await update({ mode: "work", workspaceName: "Report workspace", modelBusy: true });
  const original = editor();
  expect(original.placeholder).toBe(t("composer.placeholderTask"));
  expect(labelled(t("composer.stopRun"))).toBeTruthy();
  await update({ modelBusy: false });
  expect(editor()).toBe(original);
  expect(original.placeholder).toBe(t("composer.placeholderTask"));
  expect(original.disabled).toBe(false);
  expect(labelled(t("composer.stopRun"))).toBeUndefined();
  await type(original, "Review another section");
  await enter();
  expect(actions.send).toHaveBeenCalledExactlyOnceWith("Review another section");
  expect(actions.queue).not.toHaveBeenCalled();
});

test("retains a long Work draft and keyboard access to stop as a run starts", async () => {
  await update({ mode: "work", workspaceName: "Report workspace" });
  const original = editor(), draft = "Review another paragraph\n".repeat(14);
  await type(original, draft);
  await update({ modelBusy: true });
  expect(editor()).toBe(original);
  expect(editor().value).toBe(draft);
  const stop = labelled(t("composer.stopRun"))!;
  expect(stop.disabled).toBe(false);
  stop.focus();
  expect(document.activeElement).toBe(stop);
  await React.act(async () => stop.click());
  expect(actions.stop).toHaveBeenCalledTimes(1);
  expect(actions.send).not.toHaveBeenCalled();
});

test("lists queued messages above the composer in order and removes by identity", async () => {
  await update({ modelBusy: true, pendingQueue: [
    { id: "queued-review", content: "Review the guide" }, { id: "queued-export", content: "Export the result" },
  ] });
  const dock = host.querySelector(".ff-queue-dock")!, shell = host.querySelector(".ff-composer-shell")!;
  expect(dock.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await React.act(async () => (dock.querySelector(".ff-queue-dock__header") as HTMLButtonElement).click());
  const rows = Array.from(host.querySelectorAll(".ff-queue-dock__row"));
  expect(rows).toHaveLength(2);
  expect(rows.map(row => row.textContent)).toEqual([
    expect.stringContaining("Review the guide"), expect.stringContaining("Export the result"),
  ]);
  await React.act(async () => labelled(t("composer.removeQueuedMessage"))!.click());
  expect(actions.remove.mock.calls).toStrictEqual([["queued-review"]]);
});

test("edits and adjusts queued content while attachments and upload remain available", async () => {
  await update({ modelBusy: true, pendingQueue: [{ id: "queued-draft", content: "Draft notes", attachmentCount: 2 }],
    attachments: [{ kind: "document", name: "notes.md" }] });
  await React.act(async () => labelled(t("composer.queueEdit"))!.click());
  await type(host.querySelector<HTMLInputElement>(".ff-queue-dock__editor")!, "Revised notes");
  await React.act(async () => labelled(t("composer.queueSave"))!.click());
  expect(actions.edit.mock.calls).toStrictEqual([["queued-draft", "Revised notes"]]);
  await React.act(async () => labelled(t("composer.queueAdjust"))!.click());
  expect(actions.adjust.mock.calls).toStrictEqual([["queued-draft"]]);
  expect(host.querySelector(".ff-composer__attachment")?.textContent).toContain("notes.md");
  const add = labelled(t("composer.addMenuTitle"))!;
  expect(add.disabled).toBe(false);
  await React.act(async () => add.click());
  const upload = labelled(t("composer.uploadFile"), document.body);
  expect(upload).toBeTruthy();
  expect(upload!.disabled).toBe(false);
});

test("shows inserted queue status and withdraws without removing", async () => {
  const withdraw = vi.fn().mockResolvedValue(true);
  await update({ modelBusy: true, pendingQueue: [{ id: "marked", content: "Keep this", adjustRunId: "run" }], onUnmarkQueuedMessage: withdraw } as any);
  expect(host.textContent).toContain(t("composer.queueInserted"));
  expect(host.querySelector(`[title="${t("composer.queueInsertedHint")}"]`)).not.toBeNull();
  await React.act(async () => labelled(t("composer.queueWithdraw"))!.click());
  expect(withdraw).toHaveBeenCalledWith("marked");
  expect(actions.remove).not.toHaveBeenCalled();
});

test.each(["work", "code", "chat"] as const)("shows document requirement in %s mode", async mode => {
  const change = vi.fn();
  await update({ mode, attachments: [{ kind: "document", name: "notes.md" }], onRequireDocumentReadChange: change });
  const checkbox = host.querySelector<HTMLInputElement>(".ff-composer__read-requirement input");
  if (mode === "chat") expect(checkbox).toBeNull();
  else {
    expect(checkbox).not.toBeNull();
    await React.act(async () => checkbox!.click());
    expect(change).toHaveBeenCalledWith(true);
  }
});

test("omits the redundant context usage ring from the Sender suffix (shown in the overview panel instead)", async () => {
  await update({conversationId:"s",contextUsage:{totalTokens:1000,contextWindowTokens:10000,phase:"terminal",categories:[],messageCount:1,updatedAt:1}});
  expect(host.querySelector(".ff-composer__suffix .ff-context-usage-ring")).toBeNull();
});

test("the first input cancels pending compaction once without sending the draft",async () => {
  const compactConversation = vi.fn(async () => ({ok:true,checkpoint:null}));
  vi.stubGlobal("chatStore",{compactConversation});
  await update({conversationId:"a"});
  await type(editor(),"private first draft");
  await type(editor(),"private changed draft");
  expect(compactConversation.mock.calls).toEqual([["a",{type:"cancel"}]]);
  await update({conversationId:"b"});
  await type(editor(),"other private draft");
  expect(compactConversation.mock.calls).toEqual([["a",{type:"cancel"}],["b",{type:"cancel"}]]);
});

test.each(["enter","button","menu"])("routes the planning command through one real action (%s)",async path=>{
  const onPlan=vi.fn().mockResolvedValue(true);
  await update({mode:"code",workspaceName:"project",conversationId:"s1",onPlan});
  await type(editor(),path==="menu"?"/plan":"/plan check tests");
  if(path==="enter")await enter();
  else if(path==="button")await React.act(async()=>host.querySelector<HTMLButtonElement>("button:has(.anticon-arrow-up)")!.click());
  else await React.act(async()=>host.querySelector<HTMLElement>('[role="option"]')!.dispatchEvent(new MouseEvent("mousedown",{bubbles:true})));
  expect(onPlan.mock.calls).toEqual(path==="menu"?[[undefined]]:[["check tests"]]);
  expect(actions.send).not.toHaveBeenCalled();expect(actions.queue).not.toHaveBeenCalled();
});
test.each([false,true])("never submits an unavailable /plan as ordinary text (busy=%s)",async busy=>{
  await update({modelBusy:busy});await type(editor(),"/plan review");
  await enter();expect(editor().value).toBe("/plan review");expect(actions.queue).not.toHaveBeenCalled();expect(actions.send).not.toHaveBeenCalled();
  await type(editor(),"/unlisted review");await enter();expect((busy?actions.queue:actions.send)).toHaveBeenCalledWith("/unlisted review");
});
test("preserves a replacement draft and prevents double dispatch while entering plan",async()=>{
  let finish!:(ok:boolean)=>void;
  const onPlan=vi.fn(()=>new Promise<boolean>(res=>{finish=res}));
  await update({mode:"code",workspaceName:"project",conversationId:"s1",onPlan});
  await type(editor(),"/plan initial");await enter();await enter();
  await type(editor(),"a new draft");
  await React.act(async()=>finish(true));
  expect(onPlan).toHaveBeenCalledOnce();expect(editor().value).toBe("a new draft");
});

test("submitting /model opens the same rendered picker without switching profiles or sending",async()=>{
  const listModelProfiles=vi.fn(async()=>({profiles:[{id:"p",provider:"OpenAI",model:"fixture-model"}]}));
  const getReasoningState=vi.fn(async()=>({providerKey:"openai",providerId:"chatgpt",model:"fixture-model"}));
  const onSelectModelProfile=vi.fn();
  vi.stubGlobal("chat",{getEnabledStickers:async()=>[],getReasoningState});vi.stubGlobal("settings",{listModelProfiles});
  await update({mode:"work",workspaceName:"selected",conversationId:"s",onSelectModelProfile});
  listModelProfiles.mockClear();await type(editor(),"/model");await enter();
  expect(document.querySelectorAll(".ff-model-list__item")).toHaveLength(1);
  expect(listModelProfiles).toHaveBeenCalledOnce();expect(onSelectModelProfile).not.toHaveBeenCalled();
  expect(actions.send).not.toHaveBeenCalled();expect(actions.queue).not.toHaveBeenCalled();
});
test.each(["work","code"])("/diff opens receipt view once in %s instead of sending",async mode=>{
  const onOpenChanges=vi.fn(()=>true);
  await update({mode,workspaceName:"selected",conversationId:"s",onOpenChanges});
  await type(editor(),"/diff");await React.act(async()=>host.querySelector<HTMLButtonElement>("button:has(.anticon-arrow-up)")!.click());
  expect(onOpenChanges).toHaveBeenCalledOnce();expect(editor().value).toBe("");expect(actions.send).not.toHaveBeenCalled();
});

test("Enter on an unknown slash word never auto-runs a substring match",async()=>{
  const onPlan=vi.fn().mockResolvedValue(true);await update({mode:"code",workspaceName:"x",conversationId:"s",onPlan});
  await type(editor(),"/lan");await enter();expect(onPlan).not.toHaveBeenCalled();
  expect(actions.send).toHaveBeenCalledExactlyOnceWith("/lan");
});
