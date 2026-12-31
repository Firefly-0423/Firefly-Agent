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
  let document = new AbortController(), documentKey = "current-page-key";
  const modelRelease = vi.fn();
  const createTemporary = vi.fn((modelProfileId: string) => ({ id: randomUUID(), mode: "chat" as const, temporary: true as const, modelProfileId }));
  const readParent = vi.fn((id: string) => id === parent.id ? parent : null);
  const acquireModelLease = vi.fn(() => ({ signal: profile.signal, release: modelRelease }));
  const revoked = vi.fn(async () => { await cleanup?.(); });
  const changes = new Set<() => void>();
  const onParentAuthorityChanged = (callback: () => void) => { changes.add(callback); return () => changes.delete(callback); };
  let ceiling: "read-only" | "per-action" | "full" = "per-action";
  const saveSideModel = vi.fn(() => true);
  let workspaceBound=false, workspaceAlive=true, bindingId="A";
  const listeners=new Set<(sessionId:string)=>void>();
  const rawOwner = createSideChatOwner({ targets, getChatWindow: () => window, readParent,
    getDocumentSignal: (_caller, key) => key === documentKey ? document.signal : undefined,
    acquireModelLease, createTemporary, onRevoked: revoked, onParentAuthorityChanged,
    readParentWorkspace:()=>workspaceBound?{bindingId,root:bindingId==="A"?"fixture":"fixture-"+bindingId,current:()=>workspaceAlive}:undefined,
    onParentWorkspaceChanged:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},
    parentFileAccessLevel: () => ceiling, isSelectableProfile: id => id !== "incomplete", saveSideModel });
  const owner = { ...rawOwner,
    open: (caller: Parameters<typeof rawOwner.open>[0], parentId: string) => rawOwner.open(caller, parentId, documentKey),
    require: (caller: Parameters<typeof rawOwner.require>[0], key: Parameters<typeof rawOwner.require>[1]) => rawOwner.require(caller, key, documentKey),
    close: (caller: Parameters<typeof rawOwner.close>[0], key: Parameters<typeof rawOwner.close>[1]) => rawOwner.close(caller, key, documentKey),
  };
  return { owner, rawOwner, saveSideModel, selectBinding(id:string){workspaceBound=true;workspaceAlive=true;bindingId=id;for(const fn of listeners)fn("parent")}, bindWorkspace(){workspaceBound=true}, revokeWorkspace(){workspaceAlive=false;for(const fn of listeners)fn("parent")}, setCeiling: (level: typeof ceiling) => { ceiling = level; }, page, other, targets, select, createTemporary, readParent, acquireModelLease, modelRelease, revoked,
    documentAbort: () => document.abort(), replaceDocument: () => { document = new AbortController(); documentKey = "next-page-key"; },
    profile, mutateParent: (patch: Partial<typeof parent>) => { parent = { ...parent, ...patch }; },
    notifyParentChange: () => { for (const change of [...changes]) change(); },
    replaceWindow: () => { window = { webContents: other.contents(), isDestroyed: () => false }; } };
}
it("settles an old side before admitting only the newly selected workspace on the same main session", async()=>{
  const gate=Promise.withResolvers<void>(), f=fixture(()=>gate.promise);
  f.bindWorkspace();
  const old=f.owner.open(f.page.invocation(),"parent");
  f.selectBinding("B");expect(old.signal.aborted).toBe(true);
  const next=f.rawOwner.openForWorkspace(f.page.invocation(),"parent","current-page-key","B");
  expect(f.createTemporary).toHaveBeenCalledTimes(1);
  gate.resolve();const fresh=await next;
  expect(fresh.key).not.toEqual(old.key);expect(fresh.sessionId).not.toBe(old.sessionId);
  expect(fresh.workspaceBindingId).toBe("B");expect(fresh.current()).toBe(true);
  await expect(f.rawOwner.openForWorkspace(f.page.invocation(),"parent","current-page-key","A")).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
  f.revokeWorkspace();
  await expect(f.rawOwner.openForWorkspace(f.page.invocation(),"parent","current-page-key","B")).rejects.toThrow("SIDE_CHAT_UNAVAILABLE");
  expect(f.createTemporary).toHaveBeenCalledTimes(2);await f.rawOwner.dispose();
});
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
  it("inherits the original selected Work/Code workspace but retires on replacement", async ()=>{
    const f=fixture();
    f.bindWorkspace();
    const lease=f.owner.open(f.page.invocation(),"parent");
    expect(lease.mode).toBe("code");expect(lease.workspaceBindingId).toBe("A");expect(lease.workspaceCurrent()).toBe(true);
    f.revokeWorkspace();
    expect(lease.current()).toBe(false);expect(lease.workspaceCurrent()).toBe(false);expect(lease.signal.aborted).toBe(true);
    await f.owner.dispose();
  });
  it("changes only the live private profile; parent scope is a ceiling, not a grant", () => {
    const f = fixture(), lease = f.owner.open(f.page.invocation(), "parent");
    const replacement = new AbortController(), releaseReplacement = vi.fn();
    f.acquireModelLease.mockReturnValueOnce({ signal: replacement.signal, release: releaseReplacement });
    expect(() => f.owner.configure(lease, { fileAccessLevel: "full" })).toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(() => f.owner.configure(lease, {modelProfileId:"incomplete"})).toThrow("SIDE_CHAT_UNAVAILABLE");
    f.owner.configure(lease, { modelProfileId: "chosen", fileAccessLevel: "read-only" });
    expect(f.saveSideModel).toHaveBeenCalledExactlyOnceWith(lease.sessionId, "chosen");
    expect(lease.modelProfileId).toBe("chosen");
    expect(lease.fileAccessLevel).toBe("read-only");
    expect(f.modelRelease).toHaveBeenCalledTimes(1);
    f.profile.abort();
    expect(lease.current()).toBe(true);
    f.owner.configure(lease, { fileAccessLevel: "per-action" });
    f.setCeiling("read-only");
    expect(lease.fileAccessLevel).toBe("read-only");
    f.setCeiling("full");
    expect(lease.fileAccessLevel).toBe("read-only");
    replacement.abort();
    expect(lease.current()).toBe(false);
    expect(() => f.owner.configure(lease, {modelProfileId: "new"})).toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(releaseReplacement).toHaveBeenCalledTimes(1);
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

describe("Main document side authority", () => {
  it("requires the same live trusted document and rejects a stale transport key before creating a session", () => {
    const f = fixture();
    try {
      expect(() => f.rawOwner.open(f.page.invocation(), "parent", "old-page-key")).toThrow("SIDE_CHAT_UNAVAILABLE");
      expect(f.createTemporary).not.toHaveBeenCalled();
      const lease = f.owner.open(f.page.invocation(), "parent");
      expect(() => f.rawOwner.require(f.page.invocation(), lease.key, "old-page-key")).toThrow("SIDE_CHAT_UNAVAILABLE");
      expect(lease.current()).toBe(true);
      expect(f.targets.getActive()?.sessionId).toBe("parent");
    } finally { f.owner.dispose(); }
  });
  it("document process loss revokes immediately while the foreground target and frame object still look the same", async () => {
    const f = fixture();
    const initialTarget = f.targets.getActive();
    const lease = f.owner.open(f.page.invocation(), "parent");
    f.documentAbort();
    expect(f.targets.getActive()).toEqual(initialTarget);
    expect(lease.signal.aborted).toBe(true);
    expect(lease.current()).toBe(false);
    expect(f.revoked).toHaveBeenCalledExactlyOnceWith(lease);
    expect(() => f.owner.require(f.page.invocation(), lease.key)).toThrow("SIDE_CHAT_UNAVAILABLE");
    expect(() => f.owner.open(f.page.invocation(), "parent")).toThrow("SIDE_CHAT_UNAVAILABLE");
    await f.rawOwner.close(f.page.invocation(), lease.key, "current-page-key");
    f.replaceDocument();
    expect(() => f.rawOwner.open(f.page.invocation(), "parent", "current-page-key")).toThrow("SIDE_CHAT_UNAVAILABLE");
    const next = f.owner.open(f.page.invocation(), "parent");
    expect(next.sessionId).not.toBe(lease.sessionId);
    expect(lease.current()).toBe(false);
    f.owner.dispose();
  });
  it("an apparently current structural lease is not Main authority even with the actual side ID", async () => {
    const f = fixture();
    const lease = f.owner.open(f.page.invocation(), "parent");
    const module = await import("./side-chat-owner");
    const pretend = { ...lease, signal: new AbortController().signal, current: () => true };
    expect(module.isLiveSideChatLease(lease)).toBe(true);
    expect(module.isLiveSideChatLease(pretend)).toBe(false);
    expect(module.isLiveSideChatLease(lease, f.other.invocation(), "current-page-key")).toBe(false);
    expect(module.isLiveSideChatLease(lease, f.page.invocation(), "old-page-key")).toBe(false);
    expect(module.isLiveSideChatLease(lease, f.page.invocation(), "current-page-key")).toBe(true);
    await f.owner.close(f.page.invocation(), lease.key);
    expect(module.isLiveSideChatLease(lease)).toBe(false);
    f.owner.dispose();
  });
});
