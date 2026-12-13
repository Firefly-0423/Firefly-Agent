import { expect, it, vi } from "vitest";
import { createDesktopControlTool, registeredDesktopControl } from "./desktop-control-tool";
import { dispatchToolCall } from "../loop/tool-dispatcher";
import { createDesktopControlOwner } from "./desktop-control-owner";

function fixture(mode: "foreground" | "background" = "foreground", needsApproval = false) {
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
  });
  const access = { runId: "run", scope: "work:one", signal: new AbortController().signal, valid, receiveImage };
  return { owner, access, act, receiveImage, observe, release, close, authorization, pick, approve, screenExecutor, display };
}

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
