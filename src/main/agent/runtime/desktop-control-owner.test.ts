import { createInteractiveExecutionExclusion } from "../../base/lifecycle/interactive-execution-exclusion";
import { expect, it, vi } from "vitest";
import { createDesktopControlTool, registeredDesktopControl } from "./desktop-control-tool";
import { dispatchToolCall } from "../loop/tool-dispatcher";
import { createDesktopControlOwner } from "./desktop-control-owner";
import { logger, LogTag } from "../../base/logging/logger";

vi.mock("../../platform/permission/permission", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../platform/permission/permission")>();
  return { ...actual, getCurrentLevel: () => "per-action" };
});
vi.mock("electron", () => ({ app: undefined, nativeImage: { createFromBuffer: (encoded: Buffer) => {
  const pixels = Buffer.alloc(80 * 30 * 4, 9);
  pixels[pixels.length - 1] = encoded.at(-1) ?? 0;
  return { isEmpty: () => false, getSize: () => ({width:80,height:30}), toBitmap: () => pixels };
} } }));

function fixture(mode: "foreground" | "background" = "foreground", needsApproval = false, approvePrivateClick?: Parameters<typeof createDesktopControlOwner>[0]["approvePrivateClick"], tryAcquireExclusive?: () => {release():void}|null) {
  const grant = { mode, grantedAt: 1, expiresAt: 2 };
  const readonly = { mode: "readonly" as const, grantedAt: 0, expiresAt: 0 };
  let current: typeof grant | typeof readonly = needsApproval ? readonly : grant;
  const approve = vi.fn(async () => { current = grant; return grant; });
  const authorization = new AbortController();
  const window = { hwnd: 12, pid: 89, processStart: "111", title: "test draft", app: "draft.exe", windowClass: "TestDraft" };
  const makeFrame = (id: string) => ({ snapshotId: id, nodes: [], image: { png: Buffer.from([1, 2]), width: 80, height: 30 } });
  const act = vi.fn().mockResolvedValue({ state: "delivered" });
  const observe = vi.fn().mockResolvedValueOnce(makeFrame("first")).mockResolvedValue(makeFrame("second"));
  const close = vi.fn().mockResolvedValue(undefined);
  const release = vi.fn();
  const acting = vi.fn();
  const receiveImage = vi.fn();
  const valid = vi.fn(() => true);
  const pick = vi.fn().mockResolvedValue(window);
  const display = { left: -80, top: 0, width: 80, height: 30 };
  const screenExecutor = vi.fn(() => ({ act, observe, close }));
  const owner = createDesktopControlOwner({
    getGrant: () => current, getSelectedMode: () => mode, authorize: approve,
    grantSignal: () => authorization.signal, isGrantCurrent: g => g === current,
    getForegroundDisplay: () => display, screenExecutor,
    pick, executor: () => ({ act, observe, close }), beginForeground: () => ({ acting, release }),
    approvePrivateClick, tryAcquireExclusive: tryAcquireExclusive ?? createInteractiveExecutionExclusion().tryAcquire.bind(undefined, "cua"),
  });
  const access = { runId: "run", scope: "work:one", signal: new AbortController().signal, valid, receiveImage };
  return { owner, access, act, receiveImage, observe, release, close, authorization, pick, approve, screenExecutor, display };
}

it("records why an authorized whole-display observation uses foreground vision", async () => {
  const f = fixture();
  const log = vi.spyOn(logger, "info");
  try {
    expect(await f.owner.execute(f.access, { kind: "observe" })).toMatchObject({ state: "observed", mode: "foreground" });
    expect(log).toHaveBeenCalledWith(LogTag.Runtime, "desktop-control.route", {
      tier: "L4_FOREGROUND_VISION", reasonCode: "selected_l4_foreground_vision", necessity: "full_display_observation",
      rejectedTiers: [
        { tier: "L1_STRUCTURED", code: "target_mismatch" },
        { tier: "L2_BROWSER_CDP", code: "target_mismatch" },
        { tier: "L3_BACKGROUND_UIA", code: "target_mismatch" },
      ],
    });
    expect(f.screenExecutor).toHaveBeenCalledOnce();
    expect(f.pick).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    await f.owner.stopRun(f.access);
  }
});

it("binds delayed release checks to the stopped run even after its finalizer closes it", async () => {
  const f = fixture();
  const idle = f.owner.captureStopTarget();
  const interrupt = vi.fn();
  const first = { ...f.access, interrupt };
  await f.owner.execute(first, { kind: "observe" });
  const handle = f.owner.captureStopTarget();
  f.close.mockRejectedValueOnce(Error("desktop_release_unconfirmed"));
  await expect(handle.stop("interrupted")).rejects.toThrow("desktop_release_unconfirmed");
  expect(handle.isCurrent()).toBe(true);
  await f.owner.stopRun(first);
  expect(interrupt).toHaveBeenCalledOnce();
  const next = { ...f.access, runId: "next", interrupt: vi.fn() };
  expect(await f.owner.execute(next, { kind: "observe" })).toMatchObject({ state: "observed" });
  expect(handle.isCurrent()).toBe(false);
  await idle.stop("interrupted");
  await handle.stop("interrupted");
  expect(next.interrupt).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledTimes(2);
  expect(f.release).toHaveBeenCalledTimes(2);
  expect(await f.owner.execute(next, { kind: "observe" })).toMatchObject({ state: "observed" });
  await f.owner.stopRun(next);
});

it("propagates an unknown foreground write through dispatch and flags the interrupted task", async () => {
  const f = fixture();
  const recoverable = vi.fn();
  const access = { ...f.access, recoverable };
  await f.owner.execute(access, { kind: "observe" });
  f.act.mockResolvedValueOnce({ state: "unknown" });
  const tool = createDesktopControlTool(f.owner, () => true);
  const state = { todoItems: [], uncertainEffects: [] };
  const outcome = await dispatchToolCall({ name: tool.id, id: "click", arguments: JSON.stringify({ kind: "click", snapshotId: "first", x: 20, y: 5 }) }, {
    tools: [tool], state, toolContext: { caller: "firefly", userQuery: "qa", runId: "run", conversationId: "one", revalidateToolPermission: () => true },
    checkPermission: async (_, args) => { registeredDesktopControl(tool)!.pending.set(args, access); return true; },
  });
  expect(outcome.outcome).toBe("unknown");
  expect(state.uncertainEffects).toHaveLength(1);
  expect(recoverable).toHaveBeenCalledOnce();
});

it("binds a trusted display without choosing a window and observes fresh state after real input", async () => {
  const f = fixture();
  const start = await f.owner.execute(f.access, { kind: "observe" });
  expect(start).toMatchObject({ snapshotId: "first" });
  expect(f.receiveImage).toHaveBeenCalledOnce();
  const result = await f.owner.execute(f.access, { kind: "click", snapshotId: "first", x: 10, y: 11 });
  expect(result).toMatchObject({ state: "delivered", snapshotId: "second" });
  expect(f.act).toHaveBeenCalledOnce();
  expect(f.observe).toHaveBeenCalledTimes(2);
  expect(f.pick).not.toHaveBeenCalled();
  expect(f.act.mock.calls[0]![1]).toMatchObject({display: f.display});
  const rejected = await f.owner.execute(f.access, { kind: "click", snapshotId: "first", x: 10, y: 11 });
  expect(rejected).toMatchObject({ state: "rejected" });
  expect(f.act).toHaveBeenCalledOnce();
  await f.owner.stop();
  expect(f.release).toHaveBeenCalledOnce();
});

it("an independent desktop role can perform a sequence of actions with fresh observations after the original native approval", async () => {
  const f = fixture("foreground", true);
  const make = (id: string) => ({ snapshotId: id, nodes: [], image: { png: Buffer.from(id), width: 80, height: 30 } });
  f.observe.mockReset().mockResolvedValueOnce(make("open"))
    .mockResolvedValueOnce(make("typed")).mockResolvedValueOnce(make("keyed"))
    .mockResolvedValueOnce(make("scrolled")).mockResolvedValueOnce(make("moved"));
  const receive = vi.fn(() => true);
  const action = vi.fn<NonNullable<Parameters<typeof f.owner.execute>[0]["independentModel"]>["action"]>((_, action) => action);
  const end = vi.fn();
  const access = { ...f.access, independentModel: { receive, action, end } };
  expect(await f.owner.execute(access, { kind: "observe" })).toMatchObject({ state: "observed", snapshotId: "open" });
  const steps = [
    { kind: "type", text: "fixture text", snapshotId: "open" },
    { kind: "key", key: "enter", snapshotId: "typed" },
    { kind: "wheel", x: 5, y: 8, delta: -120, snapshotId: "keyed" },
    { kind: "drag", x: 5, y: 8, toX: 15, toY: 18, snapshotId: "scrolled" },
  ] as const;
  for (const step of steps) expect(await f.owner.execute(access, step)).toMatchObject({ state: "delivered" });
  expect(await f.owner.execute(access, { kind: "key", key: "enter", snapshotId: "open" })).toMatchObject({ state: "rejected" });
  expect(f.act).toHaveBeenCalledTimes(4);
  expect(action.mock.calls.map(([id, command]) => [id, command.kind]))
    .toEqual([["open", "type"], ["typed", "key"], ["keyed", "wheel"], ["scrolled", "drag"]]);
  expect(receive.mock.calls).toHaveLength(5);
  expect(f.receiveImage).not.toHaveBeenCalled();
  expect(f.pick).not.toHaveBeenCalled();
  expect(f.approve).toHaveBeenCalledOnce();
  expect(await f.owner.execute(access, { kind: "finish" })).toEqual({ state: "closed" });
  expect(end).toHaveBeenCalledExactlyOnceWith(true);
});

it("approves on the first command only and keeps the selected window for the same conversation", async () => {
  const f = fixture("background", true);
  expect(f.approve).not.toHaveBeenCalled();
  expect(await f.owner.execute(f.access, { kind: "observe" })).toMatchObject({ state: "observed" });
  await f.owner.stopRun(f.access);
  const next = { ...f.access, runId: "run2" };
  expect(await f.owner.execute(next, { kind: "observe" })).toMatchObject({ state: "observed" });
  expect(f.approve).toHaveBeenCalledOnce();
  expect(f.pick).toHaveBeenCalledOnce();
  await f.owner.stopRun(next);
  const other = { ...f.access, runId: "other", scope: "work:two" };
  expect(await f.owner.execute(other, { kind: "observe" })).toMatchObject({ state: "observed" });
  expect(f.approve).toHaveBeenCalledOnce();
  expect(f.pick).toHaveBeenCalledTimes(2);
  await f.owner.stopRun(other);
});

it("never publishes an image in background; an unknown action closes the entire session", async () => {
  const f = fixture("background");
  f.act.mockResolvedValueOnce({ state: "unknown" });
  await f.owner.execute(f.access, { kind: "observe" });
  expect(f.receiveImage).not.toHaveBeenCalled();
  expect(await f.owner.execute(f.access, { kind: "click", snapshotId: "first", elementRef: "fixture" })).toMatchObject({ state: "unknown" });
  expect(f.close).toHaveBeenCalledOnce();
  await f.owner.execute(f.access, { kind: "observe" });
  expect(f.pick).toHaveBeenCalledOnce();
});

it("operates across the entire screen without binding a software window or looking up focused controls", async () => {
  const f = fixture("foreground", true);
  const tool = createDesktopControlTool(f.owner, () => true);
  expect(tool.modes).toEqual(expect.arrayContaining(["work", "code", "chat"]));
  expect(tool.chatBuiltin).toBe(true);
  expect(await f.owner.execute(f.access, { kind: "observe" })).toMatchObject({ snapshotId: "first", mode: "foreground" });
  const oldImageValid = f.receiveImage.mock.calls[0]![1] as () => boolean;
  const key = { kind: "key", snapshotId: "first", key: "win" };
  expect(tool.validateArgs!(key)).toMatchObject({ valid: true });
  expect(await f.owner.execute(f.access, key)).toMatchObject({ state: "delivered", snapshotId: "second" });
  expect(oldImageValid()).toBe(false);
  expect(await f.owner.execute(f.access, { kind: "click", snapshotId: "first", x: 1, y: 1 })).toMatchObject({ reason: "fresh_snapshot_required" });
  expect(f.act).toHaveBeenCalledOnce();
  expect(await f.owner.execute(f.access, { kind: "type", snapshotId: "second", text: "输入 Input" })).toMatchObject({ state: "delivered" });
  expect(f.act.mock.calls.map(call => call[3])).toEqual([{kind:"key",key:"win"}, {kind:"type",text:"输入 Input"}]);
  expect(f.approve).toHaveBeenCalledOnce();
  expect(f.screenExecutor).toHaveBeenCalledOnce();
  expect(f.pick).not.toHaveBeenCalled();
  expect(f.receiveImage).toHaveBeenCalledTimes(3);
  await f.owner.stop();
  expect(f.close).toHaveBeenCalledOnce();
});

it("rejects attempts to mix foreground screen and background element ownership", async () => {
  for (const mode of ["foreground", "background"] as const) {
    const f = fixture(mode);
    await f.owner.execute(f.access, { kind: "observe" });
    const args = mode === "foreground" ? { elementRef: "oops" } : {};
    expect(await f.owner.execute(f.access, { kind: "type", snapshotId: "first", text: "hello", ...args })).toMatchObject({state:"rejected"});
    expect(f.act).not.toHaveBeenCalled();
    if (mode === "background") expect(f.screenExecutor).not.toHaveBeenCalled();
    await f.owner.stop();
  }
});

it.each(["capture", "release", "transport"])("retains uncertain delivery when %s fails", async failure => {
  const f = fixture();
  const recoverable = vi.fn();
  const access = { ...f.access, recoverable };
  await f.owner.execute(access, { kind: "observe" });
  if (failure === "transport") f.act.mockRejectedValueOnce(new Error("executor disconnected"));
  else f.observe.mockRejectedValueOnce(new Error("capture unavailable"));
  if (failure === "release") f.close.mockRejectedValueOnce(new Error("cannot release"));
  expect(await f.owner.execute(access, { kind: "click", snapshotId: "first", x: 5, y: 9 })).toMatchObject({ state: "unknown" });
  expect(recoverable).toHaveBeenCalled();
  expect(f.act).toHaveBeenCalledOnce();
});

it("allows resumption on timeout but not on revocation", async () => {
  for (const expired of [false, true]) {
    const timeout = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    try {
      const f = fixture();
      const recoverable = vi.fn();
      await f.owner.execute({ ...f.access, recoverable }, { kind: "observe" });
      (expired ? timeout : f.authorization).abort();
      expect(recoverable).toHaveBeenCalledTimes(expired ? 1 : 0);
      await f.owner.stop();
    } finally { spy.mockRestore(); }
  }
});

it("reports desktop interruption to the owning run only and requires a fresh observation on explicit re-entry", async () => {
  const f = fixture("foreground", true);
  const interrupt = vi.fn();
  const first = { ...f.access, interrupt };
  await f.owner.execute(first, { kind: "observe" });
  await f.owner.stop("interrupted");
  expect(interrupt).toHaveBeenCalledOnce();
  expect(await f.owner.execute(first, { kind: "observe" })).toMatchObject({ state: "rejected" });
  const next = { ...f.access, runId: "resumed", interrupt: vi.fn() };
  expect(await f.owner.execute(next, { kind: "click", snapshotId: "first", x: 10, y: 11 })).toMatchObject({ state: "rejected" });
  expect(f.act).not.toHaveBeenCalled();
  expect(await f.owner.execute(next, { kind: "observe" })).toMatchObject({ snapshotId: "second" });
  expect(f.approve).toHaveBeenCalledOnce();
  await f.owner.stop();
  expect(next.interrupt).not.toHaveBeenCalled();
});

it("runs the already granted foreground owner through private observation without ever releasing an image to the parent", async () => {
  const f = fixture("foreground", true);
  const frames: string[] = [];
  const closeObservation = vi.fn();
  const openPrivateObservation = vi.fn((_, valid: () => boolean) => {
    expect(f.approve).toHaveBeenCalledOnce();
    expect(valid()).toBe(true);
    return { close: closeObservation, async observe(frame: { snapshotId: string; valid(): boolean }) {
      expect(frame.valid()).toBe(true);
      frames.push(frame.snapshotId);
      return { state: "observed" as const, matched: true };
    } };
  });
  const access = { ...f.access, openPrivateObservation };
  expect(await f.owner.execute(access, { kind: "observe" })).toEqual({
    state: "observed", mode: "foreground", snapshotId: "first", privateObservation: { state: "observed", matched: true },
  });
  expect(await f.owner.execute(access, { kind: "observe" })).toMatchObject({ snapshotId: "second", privateObservation: { matched: true } });
  expect(frames).toEqual(["first", "second"]);
  expect(openPrivateObservation).toHaveBeenCalledOnce();
  expect(f.receiveImage).not.toHaveBeenCalled();
  expect(await f.owner.execute(access, { kind: "click", snapshotId: "second", x: 4, y: 8 })).toMatchObject({ state: "rejected", reason: "private_observation_only" });
  expect(f.act).not.toHaveBeenCalled();
  await f.owner.stopRun(access);
  expect(closeObservation).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it("never falls back to a parent screenshot after private model or scope failure", async () => {
  const f = fixture("foreground", true);
  const neverSendPrivateData = vi.fn(async () => { throw Error("fixture"); });
  const closeObservation = vi.fn();
  const access = { ...f.access, openPrivateObservation: () => ({ close: closeObservation, observe: neverSendPrivateData }) };
  expect(await f.owner.execute(access, { kind: "observe" })).toMatchObject({ state: "rejected", reason: "private_observation_unavailable" });
  expect(neverSendPrivateData).toHaveBeenCalledOnce();
  expect(closeObservation).toHaveBeenCalledOnce();
  expect(f.receiveImage).not.toHaveBeenCalled();
});

it.each([
  ["capture", "HOSTILE_NATIVE_DETAIL_771", "unexpected"],
  ["observation_wire", "DESKTOP_OPERATOR_WINDOW_EXCEEDED", "window_limit"],
  ["observation_wire", "HOSTILE_PROVIDER_DETAIL_551", "unexpected"],
] as const)("records only allowlisted private diagnostic %s/%s", async (stage, message, reason) => {
  const f = fixture("foreground", true);
  const log = vi.spyOn(logger, "warn").mockImplementation(() => {});
  try {
    if (stage === "capture") f.observe.mockReset().mockRejectedValueOnce(Error(message));
    const lane = { close: vi.fn(), observe: vi.fn(async () => { throw Error(message); }) };
    const access = { ...f.access, openPrivateObservation: () => lane };
    expect(await f.owner.execute(access, { kind: "observe" })).toEqual({ state: "rejected", reason: "private_observation_unavailable" });
    expect(log.mock.calls).toEqual([[LogTag.Runtime, "private-desktop.failure", { stage, reason }]]);
    expect(f.receiveImage).not.toHaveBeenCalled();
    expect(f.act).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});

it("reports the wire phase after the revoked owner has already cleaned up", async () => {
  const f = fixture("foreground", true);
  const log = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const access = { ...f.access, openPrivateObservation: () => ({ close() {}, async observe() {
    f.authorization.abort();
    await f.owner.stopRun(access);
    throw Error("SYNTHETIC_STALE_PROVIDER_DETAIL");
  } }) };
  try {
    expect(await f.owner.execute(access, { kind: "observe" })).toEqual({ state: "rejected", reason: "private_observation_unavailable" });
    expect(log.mock.calls).toEqual([[LogTag.Runtime, "private-desktop.failure", { stage: "observation_wire", reason: "scope_ended" }]]);
    expect(f.receiveImage).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
  } finally { log.mockRestore(); }
});

it.each(["allow", "deny", "changed", "revoked"] as const)("binds the only trial input to the approved snapshot (%s)", async result => {
  let answer!: (allowed: boolean) => void;
  const approval = vi.fn(() => new Promise<boolean>(resolve => { answer = resolve; }));
  const f = fixture("foreground", true, approval);
  if (result === "changed") f.observe.mockResolvedValueOnce({snapshotId:"new-screen",nodes:[],image:{png:Buffer.from([3]),width:80,height:30}});
  const window = {
    observe: vi.fn(async (_frame, allowClick: boolean) => allowClick
      ? { state: "proposed-click" as const, x: 10, y: 11 }
      : { state: "observed" as const, matched: true }),
    close: vi.fn(),
  };
  const access = { ...f.access, openPrivateObservation: () => window, privateClickObjective: "Click the fixture toggle" };
  expect(await f.owner.execute(access, {kind:"observe"})).toEqual({
    state:"observed",mode:"foreground",snapshotId:"first",privateObservation:{state:"proposed-click"},
  });
  expect(approval).not.toHaveBeenCalled();
  expect(f.act).not.toHaveBeenCalled();
  expect(await f.owner.execute(access, {kind:"click",snapshotId:"first",x:1,y:2})).toMatchObject({state:"rejected"});
  expect(await f.owner.execute(access, {kind:"apply_private_click",snapshotId:"other"})).toMatchObject({state:"rejected"});
  const pending = f.owner.execute(access, {kind:"apply_private_click",snapshotId:"first"});
  await vi.waitFor(() => expect(approval).toHaveBeenCalledOnce());
  expect(f.act).not.toHaveBeenCalled();
  if (result === "revoked") f.authorization.abort();
  answer(result !== "deny");
  const outcome = await pending;
  if (result === "allow") {
    expect(f.act).toHaveBeenCalledOnce();
    const inputs = f.act.mock.calls[0];
    expect(inputs[2]).toMatchObject({snapshotId:"second"});
    expect(inputs[3]).toEqual({kind:"click",x:10,y:11});
    expect(outcome).toMatchObject({state:"delivered",privateObservation:{matched:true}});
  } else {
    expect(f.act).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({state:"rejected"});
  }
  expect(await f.owner.execute(access, {kind:"apply_private_click",snapshotId:"first"})).toMatchObject({state:"rejected"});
  expect(approval).toHaveBeenCalledOnce();
  expect(f.receiveImage).not.toHaveBeenCalled();
  await f.owner.stopRun(access);
});

it.each([2,3])("rechecks the entire decoded image, including its last byte (%s)", async tail => {
  const f = fixture("foreground", true, async () => true);
  const frame = (snapshotId: string, png: Buffer) => ({ snapshotId, nodes: [], image: { png, width:80, height:30 } });
  f.observe.mockReset()
    .mockResolvedValueOnce(frame("before",Buffer.from([1,2])))
    .mockResolvedValue(frame("after",Buffer.from([7,tail])));
  const access = { ...f.access, privateClickObjective: "Click the fixture", openPrivateObservation: () => ({ close() {},
    async observe(_frame: unknown, click: boolean) {
      return click ? {state:"proposed-click" as const,x:4,y:3} : {state:"observed" as const,matched:true};
    },
  }) };
  expect(await f.owner.execute(access,{kind:"observe"})).toMatchObject({snapshotId:"before"});
  const done = await f.owner.execute(access,{kind:"apply_private_click",snapshotId:"before"});
  if (tail === 2) {
    expect(done).toMatchObject({state:"delivered",privateObservation:{matched:true}});
    expect(f.act).toHaveBeenCalledTimes(1);
  } else {
    expect(done).toEqual({state:"rejected",reason:"fresh_snapshot_required"});
    expect(f.act).not.toHaveBeenCalled();
  }
  await f.owner.stop();
});

it("requires a separate background confirmation and window for each March 7 task without changing the live Firefly foreground", async () => {
  const foreground = { mode: "foreground" as const, surface: "display" as const, grantedAt: 1, expiresAt: 2 };
  const scoped = { mode: "background" as const, grantedAt: 1, expiresAt: 2 };
  const signal = new AbortController().signal;
  const window = { hwnd: 5, pid: 12, processStart: "1", title: "Synthetic", app: "fixture.exe", windowClass: "Fixture" };
  const approve = vi.fn(async () => scoped);
  const pick = vi.fn(async () => window);
  const scopedCapture = vi.fn(async () => ({ snapshotId: "bg", nodes: [] }));
  const foregroundCapture = vi.fn(async () => ({ snapshotId: "fg", nodes: [], image: { png: Buffer.from("fixture"), width: 80, height: 30 } }));
  const act = vi.fn(async () => ({ state: "confirmed" as const }));
  const close = async () => {};
  const receiveImage = vi.fn();
  const owner = createDesktopControlOwner({
    tryAcquireExclusive: createInteractiveExecutionExclusion().tryAcquire.bind(undefined, "cua"),
    getGrant: () => foreground, getSelectedMode: () => "foreground", authorize: approve,
    grantSignal: () => signal, isGrantCurrent: g => g === foreground || g === scoped,
    pick, executor: () => ({ observe: scopedCapture, act, close }),
    screenExecutor: () => ({ observe: foregroundCapture, act, close }),
    getForegroundDisplay: () => ({ left: 0, top: 0, width: 80, height: 30 }),
    beginForeground: () => ({ acting() {}, release() {} }),
  });
  const makeAccess = (runId: string) => ({ runId, scope: "work:one", signal, valid: () => true, receiveImage });
  const first = { ...makeAccess("march-1"), lane: "march7" as const };
  expect(await owner.execute(first, { kind: "observe" })).toMatchObject({ state: "observed", mode: "background", snapshotId: "bg" });
  expect(approve).toHaveBeenCalledExactlyOnceWith("background", first);
  expect(pick).toHaveBeenCalledOnce();
  expect(foregroundCapture).not.toHaveBeenCalled();
  expect(receiveImage).not.toHaveBeenCalled();
  const regular = makeAccess("regular");
  expect(await owner.execute(regular, { kind: "observe" })).toMatchObject({ state: "rejected" });
  expect(await owner.execute(first, { kind: "click", snapshotId: "bg", x: 1, y: 2 })).toMatchObject({ reason: "background_action_required" });
  expect(act).not.toHaveBeenCalled();
  await owner.execute(first, { kind: "finish" });
  expect(await owner.execute(regular, { kind: "observe" })).toMatchObject({ state: "observed", mode: "foreground", snapshotId: "fg" });
  expect(pick).toHaveBeenCalledOnce();
  expect(receiveImage).toHaveBeenCalledOnce();
  await owner.execute(regular, { kind: "finish" });
  const later = { ...makeAccess("march-2"), lane: "march7" as const };
  expect(await owner.execute(later, { kind: "observe" })).toMatchObject({ state: "observed", mode: "background" });
  expect(approve).toHaveBeenCalledTimes(2);
  expect(pick).toHaveBeenCalledTimes(2);
  expect(foregroundCapture).toHaveBeenCalledOnce();
  await owner.stopRun(later);
});

it("emits non-sensitive trail summaries and swallows callback failures without retrying input", async () => {
  const f = fixture("foreground");
  const recordTrail = vi.fn(() => { throw new Error("trail sink down"); });
  const access = { ...f.access, recordTrail };
  expect(await f.owner.execute(access, { kind: "observe" })).toMatchObject({ state: "observed" });
  expect(await f.owner.execute(access, { kind: "type", snapshotId: "first", text: "sensitive-input-xyz" })).toMatchObject({ state: "delivered" });
  expect(f.act).toHaveBeenCalledOnce();
  expect(recordTrail).toHaveBeenCalledTimes(2);
  const lastSummary = recordTrail.mock.calls[1]![0] as { totalSteps: number; lastStep: { actionKind: string; outcomeState: string } };
  expect(lastSummary.totalSteps).toBe(2);
  expect(lastSummary.lastStep).toMatchObject({ actionKind: "type", outcomeState: "delivered" });
  expect(JSON.stringify(lastSummary)).not.toContain("sensitive-input-xyz");
  await f.owner.stopRun(access);
});

it("reports stalled after 3 consecutive unchanged background observations on the same target", async () => {
  const f = fixture("background");
  const nodes = [{ role: "button", name: "Unresponsive", elementRef: "btn-same", x: 10, y: 10 }];
  f.observe.mockReset()
    .mockResolvedValueOnce({ snapshotId: "s0", nodes })
    .mockResolvedValueOnce({ snapshotId: "s1", nodes })
    .mockResolvedValueOnce({ snapshotId: "s2", nodes })
    .mockResolvedValueOnce({ snapshotId: "s3", nodes });
  const summaries: unknown[] = [];
  const access = { ...f.access, recordTrail: (s: unknown) => { summaries.push(s); } };
  expect(await f.owner.execute(access, { kind: "observe" })).toMatchObject({ snapshotId: "s0" });
  expect(await f.owner.execute(access, { kind: "click", snapshotId: "s0", elementRef: "btn-same" })).not.toHaveProperty("stalled");
  expect(await f.owner.execute(access, { kind: "click", snapshotId: "s1", elementRef: "btn-same" })).not.toHaveProperty("stalled");
  expect(await f.owner.execute(access, { kind: "click", snapshotId: "s2", elementRef: "btn-same" })).toMatchObject({
    state: "delivered",
    stalled: true,
    stallReason: "repeated_no_change",
    consecutiveNoChange: 3,
  });
  expect(f.act).toHaveBeenCalledTimes(3);
  expect(summaries.at(-1)).toMatchObject({ stalled: true, lastStep: { targetRole: "button", stalled: true } });
  await f.owner.stopRun(access);
});

it("keeps foreground session alive and re-observes when mouse movement yields to user", async () => {
  const f = fixture("foreground");
  f.act
    .mockResolvedValueOnce({ state: "foreground_unavailable", reason: "native_guard_rejected" })
    .mockResolvedValueOnce({ state: "delivered" });
  const initial = await f.owner.execute(f.access, { kind: "observe" });
  expect(initial).toMatchObject({ state: "observed", mode: "foreground" });
  const yielded = await f.owner.execute(f.access, {
    kind: "click",
    snapshotId: (initial as { snapshotId: string }).snapshotId,
    x: 10,
    y: 12,
  });
  expect(yielded).toMatchObject({
    state: "foreground_unavailable",
    reason: "native_guard_rejected",
    hint: expect.stringContaining("继续当前任务"),
  });
  expect(f.close).not.toHaveBeenCalled();
  expect(f.release).not.toHaveBeenCalled();
  const nextSnapshot = (yielded as { snapshotId: string }).snapshotId;
  const continued = await f.owner.execute(f.access, { kind: "click", snapshotId: nextSnapshot, x: 20, y: 24 });
  expect(continued).toMatchObject({ state: "delivered" });
  expect(await f.owner.execute(f.access, { kind: "finish" })).toEqual({ state: "closed" });
});

it("accumulates background stall across rotating per-frame elementRefs and records routeTier", async () => {
  const f = fixture("background");
  f.observe.mockReset()
    .mockResolvedValueOnce({ snapshotId: "s0", nodes: [{ role: "button", name: "Apply", elementRef: "ref-0", x: 10, y: 10 }] })
    .mockResolvedValueOnce({ snapshotId: "s1", nodes: [{ role: "button", name: "Apply", elementRef: "ref-1", x: 10, y: 10 }] })
    .mockResolvedValueOnce({ snapshotId: "s2", nodes: [{ role: "button", name: "Apply", elementRef: "ref-2", x: 10, y: 10 }] })
    .mockResolvedValueOnce({ snapshotId: "s3", nodes: [{ role: "button", name: "Apply", elementRef: "ref-3", x: 10, y: 10 }] });
  const summaries: unknown[] = [];
  const access = { ...f.access, recordTrail: (s: unknown) => { summaries.push(s); } };
  expect(await f.owner.execute(access, { kind: "observe" })).toMatchObject({ snapshotId: "s0" });
  expect(await f.owner.execute(access, { kind: "click", snapshotId: "s0", elementRef: "ref-0" })).not.toHaveProperty("stalled");
  expect(await f.owner.execute(access, { kind: "click", snapshotId: "s1", elementRef: "ref-1" })).not.toHaveProperty("stalled");
  expect(await f.owner.execute(access, { kind: "click", snapshotId: "s2", elementRef: "ref-2" })).toMatchObject({
    state: "delivered",
    stalled: true,
    stallReason: "repeated_no_change",
    consecutiveNoChange: 3,
  });
  expect(summaries.at(-1)).toMatchObject({ routeTier: "L3_BACKGROUND_UIA", stalled: true });
  await f.owner.stopRun(access);
});

it("does not conflate two same-named background buttons into a false stall", async () => {
  const f = fixture("background");
  const makeNodes = (suffix: string) => [
    { role: "Button", name: "Apply", elementRef: `first-${suffix}` },
    { role: "Button", name: "Apply", elementRef: `second-${suffix}` },
  ];
  f.observe.mockReset()
    .mockResolvedValueOnce({ snapshotId: "s0", nodes: makeNodes("0") })
    .mockResolvedValueOnce({ snapshotId: "s1", nodes: makeNodes("1") })
    .mockResolvedValueOnce({ snapshotId: "s2", nodes: makeNodes("2") })
    .mockResolvedValueOnce({ snapshotId: "s3", nodes: makeNodes("3") });
  expect(await f.owner.execute(f.access, { kind: "observe" })).toMatchObject({ snapshotId: "s0" });
  expect(await f.owner.execute(f.access, { kind: "click", snapshotId: "s0", elementRef: "first-0" })).not.toHaveProperty("stalled");
  expect(await f.owner.execute(f.access, { kind: "click", snapshotId: "s1", elementRef: "second-1" })).not.toHaveProperty("stalled");
  expect(await f.owner.execute(f.access, { kind: "click", snapshotId: "s2", elementRef: "first-2" })).not.toHaveProperty("stalled");
  await f.owner.stopRun(f.access);
});

function executionSlot() {
  let current: object | undefined;
  const acquire = () => {
    if (current) return null;
    const lease = {};
    current = lease;
    return { release() { if (current === lease) current = undefined; } };
  };
  return { acquire };
}

it.each(["foreground", "background"] as const)("does not authorize, observe or act via %s desktop while a user terminal holds the shared slot", async mode => {
  const slot = executionSlot();
  const terminal = slot.acquire()!;
  const f = fixture(mode, true, undefined, slot.acquire);
  try {
    expect(await f.owner.execute(f.access, { kind: "observe" })).toMatchObject({ state: "rejected" });
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.pick).not.toHaveBeenCalled();
    expect(f.screenExecutor).not.toHaveBeenCalled();
    expect(f.observe).not.toHaveBeenCalled();
    expect(f.act).not.toHaveBeenCalled();
    expect(f.receiveImage).not.toHaveBeenCalled();
  } finally {
    await f.owner.stop().catch(() => {});
    terminal.release();
  }
});

it("keeps the shared slot through desktop authorization and returns it on cancellation without a native session", async () => {
  const slot = executionSlot();
  const f = fixture("foreground", true, undefined, slot.acquire);
  let unblock!: () => void;
  const pending = new Promise<void>(resolve => { unblock = resolve; });
  f.approve.mockImplementationOnce(async () => {
    await pending;
    return { mode: "foreground", grantedAt: 1, expiresAt: 2 };
  });
  const run = f.owner.execute(f.access, { kind: "observe" });
  try {
    await vi.waitFor(() => expect(f.approve).toHaveBeenCalledOnce());
    expect(slot.acquire()).toBeNull();
    unblock();
    expect(await run).toMatchObject({ state: "cancelled" });
    const terminal = slot.acquire();
    expect(terminal).not.toBeNull();
    terminal?.release();
    expect(f.screenExecutor).not.toHaveBeenCalled();
  } finally {
    unblock();
    await run.catch(() => {});
    await f.owner.stop().catch(() => {});
  }
});

it("retains exclusivity after failed executor close and cannot release a later terminal via an old stop handle", async () => {
  const slot = executionSlot();
  const f = fixture("foreground", false, undefined, slot.acquire);
  expect(await f.owner.execute(f.access, { kind: "observe" })).toMatchObject({ state: "observed" });
  const old = f.owner.captureStopTarget();
  expect(slot.acquire()).toBeNull();
  f.close.mockRejectedValueOnce(new Error("unreaped"));
  await expect(old.stop()).rejects.toThrow("unreaped");
  expect(slot.acquire()).toBeNull();
  await f.owner.stop();
  const terminal = slot.acquire();
  expect(terminal).not.toBeNull();
  await old.stop();
  expect(slot.acquire()).toBeNull();
  terminal?.release();
});

it("keeps exclusivity after executor close while an outstanding desktop observation is unresolved", async () => {
  const slot = executionSlot();
  const f = fixture("foreground", false, undefined, slot.acquire);
  let deliver!: (frame: {snapshotId: string; nodes: never[]; image: {png: Buffer; width: number; height: number}}) => void;
  const pending = new Promise<Parameters<typeof deliver>[0]>(resolve => { deliver = resolve; });
  f.observe.mockReset().mockImplementationOnce(() => pending);
  const run = f.owner.execute(f.access, { kind: "observe" });
  try {
    await vi.waitFor(() => expect(f.observe).toHaveBeenCalledOnce());
    await f.owner.stop();
    expect(f.close).toHaveBeenCalledOnce();
    expect(slot.acquire()).toBeNull();
    deliver({snapshotId:"late",nodes:[],image:{png:Buffer.alloc(3),width:80,height:30}});
    await run;
    const terminal = slot.acquire();
    expect(terminal).not.toBeNull();
    terminal?.release();
    expect(f.receiveImage).not.toHaveBeenCalled();
  } finally {
    deliver({snapshotId:"late",nodes:[],image:{png:Buffer.alloc(3),width:80,height:30}});
    await run.catch(() => {});
    await f.owner.stop().catch(() => {});
  }
});
