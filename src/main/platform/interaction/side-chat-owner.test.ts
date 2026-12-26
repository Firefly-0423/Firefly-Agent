import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { WebContents, WebFrameMain } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createActiveChatTargetRegistry } from "./active-chat-target";
import { createSideChatOwner, isPrivateSideSession } from "./side-chat-owner";

class Page extends EventEmitter {
  readonly mainFrame = {} as WebFrameMain;
  destroyed = false;
  constructor(readonly id: number) { super(); }
  isDestroyed() { return this.destroyed; }
  contents() { return this as unknown as WebContents; }
  invocation(frame = this.mainFrame) { return { sender: this.contents(), senderFrame: frame }; }
  destroy() { this.destroyed = true; this.emit("destroyed"); }
  navigate(main = true) { this.emit("did-start-navigation", {}, "app://chat", false, main, 1, 1); }
}
function fixture(cleanup?: () => Promise<void>) {
  const page = new Page(7), other = new Page(8);
  const targets = createActiveChatTargetRegistry();
  const select = (sessionId = "parent", mode: "chat" | "work" | "code" = "code", rendererTargetId = "parent-page") =>
    targets.setActive({ sender: page.contents(), sessionId, mode, rendererTargetId });
  select();
  let parent = { id: "parent", mode: "code" as "chat" | "work" | "code",
    modelProfileId: "saved-profile", scope: {}, selectionRevision: 1 };
  let window: { webContents: WebContents; isDestroyed: () => boolean } | null =
    { webContents: page.contents(), isDestroyed: () => page.isDestroyed() };
  const profile = new AbortController();
  const modelRelease = vi.fn();
  const createTemporary = vi.fn((modelProfileId: string) => ({ id: randomUUID(), mode: "chat" as const, temporary: true as const, modelProfileId }));
  const readParent = vi.fn((id: string) => id === parent.id ? parent : null);
  const acquireModelLease = vi.fn(() => ({ signal: profile.signal, release: modelRelease }));
  const revoked = vi.fn(async () => { await cleanup?.(); });
  const changes = new Set<() => void>();
  const onParentAuthorityChanged = (callback: () => void) => { changes.add(callback); return () => changes.delete(callback); };
  const owner = createSideChatOwner({ targets, getChatWindow: () => window, readParent,
    acquireModelLease, createTemporary, onRevoked: revoked, onParentAuthorityChanged });
  return { owner, page, other, targets, select, createTemporary, readParent, acquireModelLease, modelRelease, revoked,
    profile, mutateParent: (patch: Partial<typeof parent>) => { parent = { ...parent, ...patch }; },
    notifyParentChange: () => { for (const change of [...changes]) change(); },
    replaceWindow: () => { window = { webContents: other.contents(), isDestroyed: () => false }; } };
}
describe("independent side-chat identity", () => {
  it("creates one private temporary session for the real active parent without changing foreground scope", () => {
    const f = fixture(), originalTarget = f.targets.getActive(), foreground = f.targets.captureActiveSignal();
    const lease = f.owner.open(f.page.invocation(), "parent");
    expect(lease.key).toEqual({ sideId: expect.any(String), generation: 1 });
    expect(lease.key.sideId).not.toBe(lease.sessionId);
    expect(lease.sessionId).not.toBe("parent");
    expect(lease.parentSessionId).toBe("parent");
    expect(lease.parentMode).toBe("code");
    expect(lease.modelProfileId).toBe("saved-profile");
    expect(isPrivateSideSession(lease.sessionId)).toBe(true);
    expect(isPrivateSideSession("parent")).toBe(false);
    expect(f.owner.open(f.page.invocation(), "parent")).toBe(lease);
    expect(f.createTemporary).toHaveBeenCalledExactlyOnceWith("saved-profile");
    expect(f.targets.getActive()).toEqual(originalTarget);
    expect(foreground?.aborted).toBe(false);
    expect(f.owner.require(f.page.invocation(), lease.key)).toBe(lease);
    expect(lease.current()).toBe(true);
    f.owner.dispose();
  });
  it.each(["subframe", "window", "wrong-parent", "wrong-mode", "missing-profile", "unavailable-window"] as const)
    ("denies %s before creating or granting a temporary conversation", failure => {
      const f = fixture();
      let caller = f.page.invocation(), id = "parent";
      if (failure === "subframe") caller = f.page.invocation({} as WebFrameMain);
      if (failure === "window") caller = f.other.invocation();
      if (failure === "wrong-parent") id = "another";
      if (failure === "wrong-mode") f.mutateParent({ mode: "work" });
      if (failure === "missing-profile") f.mutateParent({ modelProfileId: "" });
      if (failure === "unavailable-window") f.replaceWindow();
      expect(() => f.owner.open(caller, id)).toThrow("SIDE_CHAT_UNAVAILABLE");
      expect(f.createTemporary).not.toHaveBeenCalled();
      expect(f.acquireModelLease).not.toHaveBeenCalled();
      if (["subframe", "window", "wrong-parent", "unavailable-window"].includes(failure))
        expect(f.readParent).not.toHaveBeenCalled();
      f.owner.dispose();
    });
  it("rejects forged side IDs, generations and frames without revoking an authentic live conversation", () => {
    const f = fixture(), lease = f.owner.open(f.page.invocation(), "parent");
    for (const [caller, key] of [
      [f.page.invocation(), { ...lease.key, sideId: lease.sessionId }],
      [f.page.invocation(), { ...lease.key, generation: lease.key.generation + 1 }],
      [f.page.invocation({} as WebFrameMain), lease.key],
      [f.other.invocation(), lease.key],
    ] as const) expect(() => f.owner.require(caller, key)).toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(f.owner.require(f.page.invocation(), lease.key)).toBe(lease);
    expect(f.revoked).not.toHaveBeenCalled();
    f.owner.dispose();
  });
  it.each(["selection", "mode", "target-generation", "navigation", "destroyed", "parent-deleted", "profile", "model-selection", "storage", "window"] as const)
    ("permanently revokes on %s, even when the previous observable state returns", async cause => {
      const f = fixture(), lease = f.owner.open(f.page.invocation(), "parent");
      if (cause === "selection") { f.select("other"); f.select(); }
      if (cause === "mode") { f.select("parent", "work"); f.select(); }
      if (cause === "target-generation") { f.select("parent", "code", "new"); f.select(); }
      if (cause === "navigation") { f.page.navigate(); f.select(); }
      if (cause === "destroyed") f.page.destroy();
      if (cause === "parent-deleted") { f.targets.notifySessionDeleted("parent"); f.select(); }
      if (cause === "profile") f.profile.abort();
      if (cause === "model-selection") {
        f.mutateParent({ selectionRevision: 2 }); f.notifyParentChange();
        f.mutateParent({ selectionRevision: 1 }); f.notifyParentChange();
      }
      if (cause === "storage") { f.mutateParent({ scope: {} }); f.notifyParentChange(); }
      if (cause === "window") { f.replaceWindow(); f.notifyParentChange(); }
      expect(lease.current()).toBe(false);
      expect(lease.signal.aborted).toBe(true);
      expect(f.modelRelease).toHaveBeenCalledTimes(1);
      expect(f.revoked).toHaveBeenCalledExactlyOnceWith(lease);
      expect(() => f.owner.require(f.page.invocation(), lease.key)).toThrow("SIDE_CHAT_UNAVAILABLE");
      expect(isPrivateSideSession(lease.sessionId)).toBe(true);
      await Promise.resolve();
      f.owner.dispose();
    });
  it("ignores subframe navigation and deletion of a different conversation", () => {
    const f = fixture(), lease = f.owner.open(f.page.invocation(), "parent");
    f.page.navigate(false); f.targets.notifySessionDeleted("other");
    expect(lease.current()).toBe(true);
    expect(lease.signal.aborted).toBe(false);
    f.owner.dispose();
  });
  it("close marks lease revoked before cleanup and blocks reopening until that settlement is confirmed", async () => {
    let finish!: () => void;
    const f = fixture(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = f.owner.open(f.page.invocation(), "parent");
    const closing = f.owner.close(f.page.invocation(), first.key);
    expect(first.signal.aborted).toBe(true);
    expect(first.current()).toBe(false);
    expect(f.targets.captureActiveSignal()?.aborted).toBe(false);
    expect(() => f.owner.open(f.page.invocation(), "parent")).toThrow("SIDE_CHAT_UNAVAILABLE");
    finish();
    expect(await closing).toBe(true);
    const next = f.owner.open(f.page.invocation(), "parent");
    expect(next.key.generation).toBe(2);
    expect(next.sessionId).not.toBe(first.sessionId);
    expect(next.key.sideId).not.toBe(first.key.sideId);
    expect(await f.owner.close(f.page.invocation(), first.key)).toBe(false);
    expect(next.current()).toBe(true);
    expect(isPrivateSideSession(first.sessionId)).toBe(true);
    f.owner.dispose();
  });
  it("failed cleanup stays fail-closed and never starts a replacement side session", async () => {
    const f = fixture(async () => { throw new Error("test teardown failure"); });
    const lease = f.owner.open(f.page.invocation(), "parent");
    expect(await f.owner.close(f.page.invocation(), lease.key)).toBe(false);
    expect(() => f.owner.open(f.page.invocation(), "parent")).toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(f.createTemporary).toHaveBeenCalledTimes(1);
    expect(isPrivateSideSession(lease.sessionId)).toBe(true);
    f.owner.dispose();
  });
  it("does not create a private session when the selected saved profile cannot mint a live lease", () => {
    const f = fixture();
    f.acquireModelLease.mockImplementationOnce(() => undefined as never);
    expect(() => f.owner.open(f.page.invocation(), "parent")).toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(f.createTemporary).not.toHaveBeenCalled();
    f.owner.dispose();
  });
  it("fails closed if the foreground changes during temporary creation and retires that empty private session", () => {
    const f = fixture();
    const id = randomUUID();
    f.createTemporary.mockImplementationOnce(modelProfileId => {
      f.select("other");
      return { id, mode: "chat", temporary: true, modelProfileId };
    });
    expect(() => f.owner.open(f.page.invocation(), "parent")).toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(isPrivateSideSession(id)).toBe(true);
    expect(f.revoked).toHaveBeenCalledTimes(1);
    expect(f.modelRelease).toHaveBeenCalledTimes(1);
    f.owner.dispose();
  });

});
