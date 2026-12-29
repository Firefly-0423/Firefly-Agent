// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SideChatApi, SideEvent, SideSnapshot } from "../../../../../shared/side-chat";
import type { LiveTaskView, SideSessionControls } from "../../../../../shared/side-session-controls";
import { SideChatPanel } from "./SideChatPanel";

vi.mock("../../../i18n", () => ({ t: (key: string) => key, useTranslation: () => ({ t: (key: string) => key }) }));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const empty = (id: string, generation: number): SideSnapshot => ({
  sideId: id, generation, phase: "idle", seq: 0, messages: [], nextIntentId: "side-intent-" + id,
});
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await React.act(async () => root.unmount());
  vi.unstubAllGlobals(); host.remove();
});
const tick = async () => { await React.act(async () => { await Promise.resolve(); }); };
const renderPanel = async (props: React.ComponentProps<typeof SideChatPanel>) => { await React.act(async () => root.render(React.createElement(SideChatPanel, props))); };
const render = async (sessionId = "parent") => renderPanel({ sessionId });
function apiFixture(initial = empty("side-one", 1)) {
  const order: string[] = [];
  const listeners = new Set<(event: SideEvent) => void>();
  let status = initial;
  const api = {
    configure: vi.fn<SideChatApi["configure"]>(async () => status),
    resolveApproval: vi.fn<SideChatApi["resolveApproval"]>(async () => ({ok:true})),
    taskStatus: vi.fn<SideChatApi["taskStatus"]>(async () => {throw Error("no live task");}),
    configureTask: vi.fn<SideChatApi["configureTask"]>(async () => {throw Error("no live task");}),
    open: vi.fn(async () => { order.push("open"); return status; }),
    send: vi.fn(async (request: any) => ({ sideId: request.sideId, generation: request.generation, intentId: request.intentId, runId: "side-run-1", assistantTurnId: "answer-1" })),
    status: vi.fn(async () => status), cancel: vi.fn(async () => ({ ok: true })), close: vi.fn(async () => ({ ok: true })),
    onEvent: vi.fn((listener: (event: SideEvent) => void) => { order.push("subscribe"); listeners.add(listener); return () => listeners.delete(listener); }),
  } satisfies SideChatApi;
  vi.stubGlobal("sideChat", api);
  return { api, order, status: (snap: SideSnapshot) => { status = snap; }, event: (event: SideEvent) => { for (const listener of listeners) listener(event); } };
}
async function type(text: string) {
  const textarea = host.querySelector("textarea")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await React.act(async () => { setter.call(textarea, text); textarea.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function submit() {
  await React.act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
}
async function click(name: string) {
  await React.act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click());
}
const controls:SideSessionControls = {mode:"work",modelProfileId:"p1",fileAccessLevel:"read-only",parentFileAccessLevel:"per-action",workspaceBound:true};
const task:LiveTaskView = {taskId:"t1",childRunId:"r2",agentId:"worker",description:"Inspect files",status:"running",progress:{rounds:2,tools:3,completedTodos:1,totalTodos:2},controls};
const profileOptions = () => vi.stubGlobal("settings", {listModelProfiles:async()=>({profiles:[{id:"p1",model:"Model A"},{id:"p2",model:"Model B"}]})});
const choose = async (label:string, value:string) => { const el=host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  await React.act(async()=>{el.value=value;el.dispatchEvent(new Event("change",{bubbles:true}));}); };
describe("side session settings and live tasks",()=>{
  it("renders the actual owner snapshot approval and sends only its exact current decision; hides it on settlement or revocation",async()=>{
    const run={...empty("side-one",1),phase:"running" as const,seq:4,nextIntentId:undefined,intentId:"side-intent-active",runId:"side-run-actual",assistantTurnId:"answer-actual",controls,
      pendingApprovals:[{id:"approval-issued",runId:"side-run-actual",toolId:"read_file",toolName:"Read test note",toolDescription:"Read a note",risk:"fs-read" as const,args:{path:"C:/fixture/note.txt"}}]};
    const f=apiFixture(run);
    const resolve=f.api.resolveApproval.mockImplementation(async()=>{f.status({...run,seq:5,pendingApprovals:[]});return {ok:true}});
    await render();await tick();
    expect(host.querySelector("[data-side-approval]")?.textContent).toContain("C:/fixture/note.txt");
    expect(resolve).not.toHaveBeenCalled();
    const deny=Array.from(host.querySelectorAll<HTMLButtonElement>("[data-side-approval] button")).find(b=>b.textContent==="interaction.deny");
    expect(deny).toBeDefined();await React.act(async()=>deny!.click());await tick();
    expect(resolve).toHaveBeenCalledExactlyOnceWith({sideId:run.sideId,generation:run.generation,intentId:run.intentId,runId:run.runId,approvalId:"approval-issued",allowed:false});
    expect(host.querySelector("[data-side-approval]")).toBeNull();
    f.status({...run,seq:6});
    await React.act(async()=>f.event({sideId:run.sideId,generation:run.generation,intentId:run.intentId,runId:run.runId,assistantTurnId:run.assistantTurnId,seq:6,type:"approval"} as SideEvent));
    expect(host.querySelector("[data-side-approval]")).not.toBeNull();
    await React.act(async()=>f.event({sideId:run.sideId,generation:run.generation,seq:7,type:"revoked"}));
    expect(host.querySelector("[data-side-approval]")).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("opens a blank side only for a newly selected workspace on the same main chat, never on withdrawal",async()=>{
    const first={...empty("side-a",1),messages:[{id:"old",role:"user" as const,text:"A only"}]};
    const f=apiFixture(first);
    await renderPanel({sessionId:"parent",workspaceBindingKey:"A"});
    expect(host.textContent).toContain("A only");await type("unsent A");
    f.event({type:"revoked",sideId:"side-a",generation:1,seq:1});await tick();
    await renderPanel({sessionId:"parent"});expect(f.api.open).toHaveBeenCalledTimes(1);
    f.status(empty("side-b",2));await renderPanel({sessionId:"parent",workspaceBindingKey:"B"});
    expect(f.api.open.mock.calls).toEqual([["parent","A"],["parent","B"]]);
    expect(host.textContent).not.toContain("A only");expect(host.querySelector("textarea")?.value).toBe("");
    expect(f.api.send).not.toHaveBeenCalled();
  });
  it("sends only the local patch, keeps the confirmed model on screen and labels pending changes separately",async()=>{
    const side={...empty("side-one",1),controls}; const f=apiFixture(side); profileOptions();
    f.api.configure.mockImplementation(async()=>{const next={...side,controls:{...controls,pending:{modelProfileId:"p2"}}};f.status(next);return next;});
    await render();expect(host.querySelector("[data-side-mode]")?.textContent).toContain("Work");await choose("sideChat.model","p2");
    expect(f.api.configure).toHaveBeenCalledExactlyOnceWith({sideId:side.sideId,generation:1,modelProfileId:"p2"});
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="sideChat.model"]')?.value).toBe("p1");
    expect(host.querySelector("[data-pending-model]")?.textContent).toContain("Model B");
    expect(host.querySelector<HTMLOptionElement>('option[value="full"]')?.disabled).toBe(true);
  });
  it("refreshes the active model on the real controls frame before the ongoing answer finishes",async()=>{
    const running:SideSnapshot={...empty("side-one",1),phase:"running",seq:4,nextIntentId:undefined,
      intentId:"side-intent-side-one",runId:"side-run-1",assistantTurnId:"answer-1",
      messages:[{id:"question-1",role:"user",text:"work request"},{id:"answer-1",role:"assistant",text:"old segment"}],
      controls:{...controls,pending:{modelProfileId:"p2"}}};
    const f=apiFixture(running);profileOptions();await render();
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="sideChat.model"]')?.value).toBe("p1");
    expect(host.querySelector("[data-pending-model]")?.textContent).toContain("Model B");
    f.status({...running,seq:5,controls:{...controls,modelProfileId:"p2"}});
    const notice={sideId:running.sideId,generation:running.generation,intentId:running.intentId!,runId:running.runId!,
      assistantTurnId:running.assistantTurnId!,seq:5,type:"controls" as const};
    await React.act(async()=>f.event({...notice,generation:9}));
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="sideChat.model"]')?.value).toBe("p1");
    await React.act(async()=>f.event(notice));
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="sideChat.model"]')?.value).toBe("p2");
    expect(host.querySelector("[data-pending-model]")).toBeNull();
    expect(host.querySelector('button[aria-label="sideChat.stop"]')).not.toBeNull();
    await React.act(async()=>f.event({...notice,type:"text-delta",seq:6,text:" new segment"}));
    expect(host.textContent).toContain("old segment new segment");
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="sideChat.model"]')?.value).toBe("p2");
    expect(f.api.send).not.toHaveBeenCalled();
  });
  it("inspects actual task identity, shows typed progress only, and sends edits to the child, not to the side chat",async()=>{
    const side={...empty("side-one",1),controls}; const f=apiFixture(side);profileOptions();
    f.api.taskStatus.mockResolvedValue({...task,progress:{...task.progress,stage:"tools",activeTools:["read_file"]}, privateTrace:"PRIVATE TRACE"} as LiveTaskView);
    f.api.configureTask.mockResolvedValue({...task,controls:{...controls,fileAccessLevel:"per-action"}});
    const identity={taskId:"t1",childRunId:"r2"};
    await renderPanel({sessionId:"parent",task:identity});
    expect(f.api.taskStatus).toHaveBeenCalledWith({sideId:side.sideId,generation:1,...identity});
    expect(host.querySelector("[data-live-task]")?.textContent).toContain("Inspect files");
    expect(host.querySelector("[data-task-stage]")?.textContent).toContain("read_file");
    expect(host.querySelector("[data-task-rounds]")?.textContent).toContain("2");expect(host.textContent).not.toContain("PRIVATE TRACE");
    await choose("sideChat.access","per-action");expect(f.api.configureTask).toHaveBeenCalledExactlyOnceWith({sideId:side.sideId,generation:1,...identity,fileAccessLevel:"per-action"});
    expect(f.api.configure).not.toHaveBeenCalled();expect(host.querySelector("textarea")).toBeNull();
  });
  it("caps a read-only role even under Full and disables changing a finished child",async()=>{
    const f=apiFixture({...empty("side-one",1),controls}); profileOptions();
    const researcher={...task,controls:{...controls,parentFileAccessLevel:"full" as const,roleFileAccessCeiling:"read-only" as const}};
    f.api.taskStatus.mockResolvedValueOnce(researcher);
    await renderPanel({sessionId:"parent",task:{taskId:"t1",childRunId:"r2"}});
    const opt=host.querySelector<HTMLOptionElement>('option[value="per-action"]')!;expect(opt.disabled).toBe(true);
    await choose("sideChat.access","per-action");expect(f.api.configureTask).not.toHaveBeenCalled();
    f.api.taskStatus.mockResolvedValueOnce({...researcher,childRunId:"r3",status:"completed"});
    await renderPanel({sessionId:"parent",task:{taskId:"t1",childRunId:"r3"}});
    expect(host.textContent).toContain("taskDelegation.statusCompleted");expect(host.querySelector<HTMLSelectElement>("select")!.disabled).toBe(true);
  });
  it("drops the task and all controls immediately when the host revokes the lease",async()=>{
    const f=apiFixture({...empty("side-one",1),controls});f.api.taskStatus.mockResolvedValue(task);
    await renderPanel({sessionId:"parent",task:{taskId:"t1",childRunId:"r2"}});
    await React.act(async()=>f.event({sideId:"side-one",generation:1,type:"revoked",seq:1}));
    expect(host.textContent).not.toContain("Inspect files");expect(host.querySelector("select")).toBeNull();
  });
  it("never shows stale or mismatched child replies or creates a chat substitute for a missing live task",async()=>{
    const f=apiFixture({...empty("side-one",1),controls});const delayed=deferred<LiveTaskView>();
    f.api.taskStatus.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce({...task,childRunId:"obsolete"});
    await renderPanel({sessionId:"parent",task:{taskId:"t1",childRunId:"r1"}});
    await renderPanel({sessionId:"parent",task:{taskId:"t1",childRunId:"r2"}});
    delayed.resolve({...task,childRunId:"r1"});await tick();
    expect(host.textContent).toContain("sideChat.taskUnavailable");expect(host.textContent).not.toContain("Inspect files");
    expect(host.querySelector("select,textarea")).toBeNull();expect(f.api.send).not.toHaveBeenCalled();
  });
});
describe("Side chat panel host lifecycle", () => {
  const expectOnlyAdmissionHint = (hint: string) => {
    expect(host.querySelector(".ff-side-chat__empty-hint")?.textContent).toBe(hint);
    for (const other of ["sideChat.backendPending", "sideChat.selectParent", "sideChat.connecting", "sideChat.openFailed", "sideChat.unavailable"])
      if (other !== hint) expect(host.textContent).not.toContain(other);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="sideChat.send"]')?.disabled).toBe(true);
  };

  it("admission hint reports a missing bridge only when the bridge is absent", async () => {
    vi.stubGlobal("sideChat", undefined);
    await render();
    expectOnlyAdmissionHint("sideChat.backendPending");
  });

  it("admission hint asks to create or open a main conversation when none is selected", async () => {
    const f = apiFixture();
    await renderPanel({});
    expectOnlyAdmissionHint("sideChat.selectParent");
    expect(f.api.onEvent).not.toHaveBeenCalled();
    expect(f.api.open).not.toHaveBeenCalled();
  });

  it("admission hint distinguishes an existing main conversation awaiting host admission from no selection", async () => {
    const f = apiFixture();
    await renderPanel({ hasMainSession: true, mainSessionPending: true });
    expectOnlyAdmissionHint("sideChat.connecting");
    await renderPanel({ hasMainSession: true, mainSessionPending: false });
    expectOnlyAdmissionHint("sideChat.openFailed");
    expect(f.api.onEvent).not.toHaveBeenCalled();
    expect(f.api.open).not.toHaveBeenCalled();
  });

  it("admission hint on initial open refusal is neutral and does not retry or expose the raw error", async () => {
    const f = apiFixture();
    f.api.open.mockRejectedValueOnce(Error("RAW_PRIVATE_ADMISSION_ERROR"));
    await render();
    expectOnlyAdmissionHint("sideChat.openFailed");
    expect(host.textContent).not.toContain("RAW_PRIVATE_ADMISSION_ERROR");
    expect(f.api.open).toHaveBeenCalledTimes(1);
    expect(f.api.send).not.toHaveBeenCalled();
    expect(f.api.status).not.toHaveBeenCalled();
  });

  it("admission hint reports an invalidated conversation only after a known open was ready and status fails", async () => {
    const f = apiFixture();
    await render();
    expect(host.querySelector(".ff-side-chat__empty-hint")?.textContent).toBe("sideChat.emptyHint");
    f.api.status.mockRejectedValueOnce(Error("PRIVATE_STATUS_FAILURE"));
    await React.act(async () => f.event({ sideId: "side-one", generation: 1, seq: 3, intentId: "current", runId: "current-run", assistantTurnId: "current-answer", type: "text-delta", text: "VALUE_FROM_GAP" }));
    expectOnlyAdmissionHint("sideChat.unavailable");
    expect(host.textContent).not.toContain("PRIVATE_STATUS_FAILURE");
    expect(f.api.open).toHaveBeenCalledTimes(1);
    expect(f.api.send).not.toHaveBeenCalled();
  });

  it("subscribes before open, only echoes the host intent/text, and routes ordered text to the exact side generation", async () => {
    const f = apiFixture();
    await render(); expect(f.order).toEqual(["subscribe", "open"]);
    await type("actual question");
    const pending = deferred<Awaited<ReturnType<SideChatApi["send"]>>>();
    f.api.send.mockImplementation(() => pending.promise);
    const running: SideSnapshot = { ...empty("side-one", 1), phase: "running", seq: 1, nextIntentId: undefined,
      intentId: "side-intent-side-one", runId: "side-run-1", assistantTurnId: "answer-1",
      messages: [{ id: "question-1", role: "user", text: "actual question" }, { id: "answer-1", role: "assistant", text: "" }] };
    f.status(running);
    await submit();
    expect(f.api.send).toHaveBeenCalledExactlyOnceWith({ sideId: "side-one", generation: 1, intentId: "side-intent-side-one", text: "actual question" });
    const event = { sideId: "side-one", generation: 1, intentId: running.intentId!, runId: running.runId!, assistantTurnId: running.assistantTurnId!,
      type: "text-delta" as const, seq: 2, text: "actual answer" };
    await React.act(async () => {
      f.event({ ...event, generation: 9, text: "LEAK_FROM_OLD_GENERATION" });
      f.event(event); f.event(event);
    });
    f.status({ ...running, seq: 2, messages: [running.messages[0], { ...running.messages[1], text: "actual answer" }] });
    pending.resolve({ sideId: "side-one", generation: 1, intentId: running.intentId!, runId: running.runId!, assistantTurnId: running.assistantTurnId! });
    await tick();
    expect(host.textContent).toContain("actual question");
    expect(host.textContent).toContain("actual answer");
    expect(host.textContent).not.toContain("LEAK_FROM_OLD_GENERATION");
    expect(host.querySelectorAll(".ff-side-chat__msg")).toHaveLength(2);
    await click("sideChat.stop");
    expect(f.api.cancel).toHaveBeenCalledExactlyOnceWith({ sideId: "side-one", generation: 1, intentId: running.intentId!, runId: running.runId! });
  });

  it("uses the real returned ACK run ID for Stop even while status is still waiting", async () => {
    const f = apiFixture();
    const pendingStatus = deferred<SideSnapshot>();
    const running: SideSnapshot = { ...empty("side-one", 1), phase: "running", seq: 1, nextIntentId: undefined,
      intentId: "side-intent-side-one", runId: "side-run-1", assistantTurnId: "answer-1",
      messages: [{ id: "question-1", role: "user", text: "another question" }, { id: "answer-1", role: "assistant", text: "" }] };
    f.api.status.mockImplementationOnce(() => pendingStatus.promise);
    try {
      await render();
      await type("another question");
      await submit();
      await tick(); // the actual send ACK has arrived, the status projection has not
      expect(f.api.send).toHaveBeenCalledTimes(1);
      await click("sideChat.stop");
      expect(f.api.cancel).toHaveBeenCalledExactlyOnceWith({ sideId: "side-one", generation: 1, intentId: "side-intent-side-one", runId: "side-run-1" });
    } finally {
      f.status(running); pendingStatus.resolve(running); await tick();
    }
  });

  it("a late open from a disposed mount is closed before another mount can open; no old side text appears", async () => {
    const f = apiFixture();
    const opening = deferred<SideSnapshot>(), closing = deferred<{ ok: boolean }>();
    f.api.open.mockImplementationOnce(() => opening.promise);
    f.api.close.mockImplementationOnce(() => closing.promise);
    await render("old-parent"); expect(f.api.open).toHaveBeenCalledTimes(1);
    await render("new-parent");
    expect(f.api.open).toHaveBeenCalledTimes(1);
    opening.resolve({ ...empty("side-old", 1), messages: [{ id: "old", role: "assistant", text: "OLD_PRIVATE_TEXT" }] });
    await tick();
    expect(f.api.close).toHaveBeenCalledWith({ sideId: "side-old", generation: 1 });
    expect(f.api.open).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("OLD_PRIVATE_TEXT");
    f.status(empty("side-new", 2)); closing.resolve({ ok: true }); await tick();
    expect(f.api.open).toHaveBeenLastCalledWith("new-parent");
    expect(host.textContent).not.toContain("OLD_PRIVATE_TEXT");
  });

  it("clears an idle side immediately on a matching revoked control even across a seq gap", async () => {
    const f = apiFixture({ ...empty("side-one", 1), messages: [{ id: "visible", role: "assistant", text: "IDLE_PRIVATE_CONTENT" }] });
    await render();
    expect(host.textContent).toContain("IDLE_PRIVATE_CONTENT");
    await React.act(async () => f.event({ sideId: "side-one", generation: 1, seq: 9, type: "revoked" }));
    expect(host.textContent).not.toContain("IDLE_PRIVATE_CONTENT");
    expectOnlyAdmissionHint("sideChat.unavailable");
    await React.act(async () => f.event({ sideId: "side-one", generation: 1, seq: 10, intentId: "old", runId: "old-run", assistantTurnId: "visible",
      type: "text-delta", text: "LATE_IDLE_PRIVATE_TEXT" }));
    expect(host.textContent).not.toContain("LATE_IDLE_PRIVATE_TEXT");
    expect(f.api.status).not.toHaveBeenCalled();
    expect(f.api.open).toHaveBeenCalledTimes(1);
  });

  it("clears an acknowledged side on revoked control and rejects a pending stale status reply", async () => {
    const f = apiFixture();
    await render();
    await type("private question");
    const running: SideSnapshot = { ...empty("side-one", 1), phase: "running", seq: 2, nextIntentId: undefined,
      intentId: "side-intent-side-one", runId: "side-run-1", assistantTurnId: "answer-1",
      messages: [{ id: "question-1", role: "user", text: "private question" }, { id: "answer-1", role: "assistant", text: "ACKED_PRIVATE_ANSWER" }] };
    f.status(running); await submit(); await tick();
    expect(host.textContent).toContain("ACKED_PRIVATE_ANSWER");
    const stale = deferred<SideSnapshot>();
    f.api.status.mockImplementationOnce(() => stale.promise);
    try {
      await React.act(async () => f.event({ sideId: "side-one", generation: 1, seq: 5, intentId: running.intentId!, runId: running.runId!, assistantTurnId: running.assistantTurnId!,
        type: "text-delta", text: "gap" }));
      await React.act(async () => f.event({ sideId: "side-one", generation: 1, seq: 6, type: "revoked" }));
      expect(host.textContent).not.toContain("ACKED_PRIVATE_ANSWER");
      expect(host.textContent).not.toContain("private question");
      expect(host.querySelector('button[aria-label="sideChat.stop"]')).toBeNull();
    } finally { stale.resolve({ ...running, seq: 5 }); await tick(); }
    await React.act(async () => f.event({ sideId: "side-one", generation: 1, seq: 7, intentId: running.intentId!, runId: running.runId!, assistantTurnId: running.assistantTurnId!,
      type: "text-delta", text: "LATE_ACKED_PRIVATE_TEXT" }));
    expect(host.textContent).not.toContain("ACKED_PRIVATE_ANSWER");
    expect(host.textContent).not.toContain("LATE_ACKED_PRIVATE_TEXT");
    expect(f.api.open).toHaveBeenCalledTimes(1);
  });

  it("does not install a late open ACK after matching revocation metadata was received", async () => {
    const f = apiFixture();
    const opening = deferred<SideSnapshot>();
    f.api.open.mockImplementationOnce(() => opening.promise);
    await render();
    await React.act(async () => f.event({ sideId: "side-revoked", generation: 2, seq: 1, type: "revoked" }));
    opening.resolve({ ...empty("side-revoked", 2), messages: [{ id: "late-open", role: "assistant", text: "REVOKED_OPEN_CONTENT" }] });
    await tick();
    expect(host.textContent).not.toContain("REVOKED_OPEN_CONTENT");
    expectOnlyAdmissionHint("sideChat.unavailable");
    expect(f.api.open).toHaveBeenCalledTimes(1);
  });

  it("clear revokes the exact generation and waits for close ACK before opening a fresh side", async () => {
    const first = { ...empty("side-old", 1), messages: [{ id: "visible", role: "assistant" as const, text: "prior side content" }] };
    const f = apiFixture(first);
    const closing = deferred<{ ok: boolean }>();
    f.api.close.mockImplementationOnce(() => closing.promise);
    await render();
    expect(host.textContent).toContain("prior side content");
    await click("sideChat.clear");
    expect(f.api.close).toHaveBeenCalledExactlyOnceWith({ sideId: "side-old", generation: 1 });
    expect(f.api.open).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("prior side content");
    await React.act(async () => f.event({ sideId: "side-old", generation: 1, seq: 1, type: "revoked" }));
    f.status(empty("side-new", 2));
    closing.resolve({ ok: true }); await tick();
    expect(f.api.open).toHaveBeenCalledTimes(2);
    await React.act(async () => f.event({ sideId: "side-old", generation: 1, intentId: "side-intent-old", runId: "side-run-old", assistantTurnId: "old",
      type: "text-delta", text: "OLD_LATE_PACKET", seq: 1 }));
    expect(host.textContent).not.toContain("OLD_LATE_PACKET");
  });
});
