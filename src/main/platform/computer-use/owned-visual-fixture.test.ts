import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runOwnedVisualFixture } from "./owned-visual-fixture";

const state = vi.hoisted(() => ({ create: vi.fn(), kind: "smoke", dpi: 1, approve: vi.fn() }));
vi.mock("../permission/permission", () => ({ requestApproval: state.approve, getCurrentLevel: () => "per-action" }));
vi.mock("electron", () => ({
  BrowserWindow: class { constructor() { return state.create(); } },
  screen: { getDisplayMatching: () => ({ id: 1, scaleFactor: state.dpi }) },
}));
vi.mock("../../base/storage/storage-context", () => ({ getStorageContext: () => ({ profile: { kind: state.kind } }) }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("process", { ...process, platform: "win32", argv: ["--firefly-cua-direct-preview", "--firefly-cua-visual-fixture"] });
  state.approve.mockResolvedValue(true); state.kind = "smoke"; state.dpi = 1;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

function fixture() {
  const stop = new AbortController(), parent = new AbortController();
  const bytes = Buffer.from(Array(64).fill([0, 255, 0, 255]).flat());
  const image = { isEmpty: () => false, getSize: () => ({ width: 8, height: 8 }), toBitmap: () => bytes };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: {}, getURL: () => url, isDestroyed: () => false, isCrashed: () => false,
    isLoading: () => false, isFocused: () => true, getZoomFactor: () => 1,
    executeJavaScriptInIsolatedWorld: vi.fn(async () => "unsupported"),
    sendInputEvent: vi.fn(), capturePage: vi.fn(async () => image), setWindowOpenHandler: vi.fn(),
  });
  let url = "";
  const win = Object.assign(new EventEmitter(), {
    webContents: contents, loadURL: vi.fn(async (u: string) => { url = u; }), showInactive: vi.fn(),
    isDestroyed: () => false, isVisible: () => true, isFocused: () => true, isMinimized: () => false,
    getNativeWindowHandle: () => Buffer.from([1,0,0,0]),
    getContentBounds: () => ({ x: 10, y: 10, width: 160, height: 120 }), destroy: vi.fn(),
  });
  state.create.mockReturnValue(win);
  const current = vi.fn(() => true);
  const input = {
    run: { conversationId: "test", runId: "run", signal: parent.signal, isCurrent: vi.fn(() => true) },
    signal: stop.signal, isStopReady: vi.fn(() => true),
    source: "work" as const, gate: { isInputEnabled: () => true, isEnabled: current, getGeneration: () => 7 },
  };
  return { input, parent, stop, contents, win, image, bytes, current };
}
it("only observes the exact fixture crop once, returns a label and clears the buffer", async () => {
  const { input, contents, win, bytes } = fixture();
  expect(await runOwnedVisualFixture(input)).toEqual({ state: "confirmed", marker: "green" });
  expect(contents.capturePage.mock.calls).toEqual([[{ x: 16, y: 16, width: 8, height: 8 }]]);
  expect(bytes.equals(Buffer.alloc(256))).toBe(true);
  expect(win.destroy).toHaveBeenCalledOnce();
});
it.each(["denied", "unknown", "available", "error"])("does not fall back on %s", async value => {
  const { input, contents } = fixture();
  if (value === "error") contents.executeJavaScriptInIsolatedWorld.mockRejectedValue(new Error("private"));
  else contents.executeJavaScriptInIsolatedWorld.mockResolvedValue(value);
  expect(await runOwnedVisualFixture(input)).toEqual({ state: "blocked" });
  expect(contents.capturePage).not.toHaveBeenCalled();
});
it.each(["frame", "window", "layout", "dpi", "revoke", "stop", "cancel", "expiry", "blur", "unsafe", "marker"])(
  "discards a stale or unsafe result: %s", async kind => {
    const { input, contents, win, image, bytes, stop, parent, current } = fixture();
    contents.capturePage.mockImplementation(async () => {
      if (kind === "frame") contents.mainFrame = {};
      if (kind === "window") win.getNativeWindowHandle = () => Buffer.from([2,0,0,0]);
      if (kind === "layout") win.emit("resize");
      if (kind === "dpi") state.dpi = 2;
      if (kind === "revoke") current.mockReturnValue(false);
      if (kind === "stop") stop.abort();
      if (kind === "cancel") parent.abort();
      if (kind === "expiry") vi.setSystemTime(Date.now() + 5000);
      if (kind === "blur") win.emit("blur");
      if (kind === "unsafe") input.isStopReady.mockReturnValue(false);
      if (kind === "marker") bytes[1] = 0;
      return image;
    });
    expect(await runOwnedVisualFixture(input)).toEqual({ state: "blocked" });
    expect(contents.capturePage).toHaveBeenCalledOnce();
    expect(win.destroy).toHaveBeenCalledOnce();
  });
it("does not create a window in a daily profile", async () => {
  state.kind = "daily";
  expect(await runOwnedVisualFixture(fixture().input)).toEqual({ state: "blocked" });
  expect(state.create).not.toHaveBeenCalled();
});
it("does not capture after a denied approval", async () => {
  const { input, contents } = fixture();
  state.approve.mockResolvedValue(false);
  expect(await runOwnedVisualFixture(input)).toEqual({ state: "blocked" });
  expect(contents.capturePage).not.toHaveBeenCalled();
});
it("cancels a stalled approval and releases the owned window", async () => {
  const { input, win, contents } = fixture();
  state.approve.mockImplementation(() => new Promise(() => {}));
  const pending = runOwnedVisualFixture(input);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await pending).toEqual({ state: "blocked" });
  expect(win.destroy).toHaveBeenCalledOnce();
  expect(contents.capturePage).not.toHaveBeenCalled();
});
it.each(["disabled", "worker", "unarmed", "revoked", "flag"])("rejects %s before creating fixture or requesting approval", async kind => {
  const { input, current } = fixture();
  if (kind === "disabled") current.mockReturnValue(false);
  if (kind === "unarmed") input.isStopReady.mockReturnValue(false);
  if (kind === "revoked") input.run.isCurrent.mockReturnValue(false);
  if (kind === "flag") vi.stubGlobal("process", { ...process, argv: ["--firefly-cua-direct-preview"] });
  expect(await runOwnedVisualFixture({ ...input, source: kind === "worker" ? "partner-subrun" : "work" })).toEqual({ state: "blocked" });
  expect(state.create).not.toHaveBeenCalled();
  expect(state.approve).not.toHaveBeenCalled();
});
it("rejects a fresh lease generation while approval was pending", async () => {
  const { input, contents } = fixture();
  state.approve.mockImplementation(async () => { input.gate.getGeneration = () => 8; return true; });
  expect(await runOwnedVisualFixture(input)).toEqual({ state: "blocked" });
  expect(contents.capturePage).not.toHaveBeenCalled();
});
it("does not refresh observation TTL by late refocus", async () => {
  const { input, contents, win } = fixture();
  win.isFocused = () => false;
  const result = runOwnedVisualFixture(input);
  await vi.advanceTimersByTimeAsync(5000);
  win.isFocused = () => true;
  win.emit("focus");
  expect(await result).toEqual({ state: "blocked" });
  expect(contents.capturePage).not.toHaveBeenCalled();
});

function clickFixture() {
  const f = fixture();
  vi.stubGlobal("process", { ...process, argv: [...process.argv, "--firefly-cua-visual-action"] });
  f.contents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce("unsupported").mockResolvedValueOnce("armed")
    .mockResolvedValueOnce("changed");
  const result = Buffer.from(Array(64).fill([0, 0, 0, 255]).flat());
  f.contents.capturePage.mockResolvedValueOnce(f.image).mockResolvedValueOnce({ ...f.image, toBitmap: () => result });
  return { ...f, action: { ...f.input, action: "click-marker" as const }, result };
}

it("asks explicitly before clicking the center of the owned crop and requires a verified color change", async () => {
  const { action, contents, result } = clickFixture();
  expect(await runOwnedVisualFixture(action)).toEqual({ state: "confirmed", marker: "black" });
  expect(state.approve).toHaveBeenCalledOnce();
  expect(state.approve.mock.calls[0][0].toolDescription).toContain("点击一次");
  expect(contents.sendInputEvent.mock.calls).toEqual(["mouseDown", "mouseUp"].map(type =>
    [{ type, button: "left", clickCount: 1, x: 20, y: 20 }]));
  expect(contents.capturePage).toHaveBeenCalledTimes(2);
  expect(result.equals(Buffer.alloc(256))).toBe(true);
});
it.each(["no-flag", "input-disabled", "denied", "stale", "unsafe", "new-frame", "stop"])(
  "blocks %s without sending any mouse input", async kind => {
    const { contents, action, stop } = clickFixture();
    if (kind === "no-flag") vi.stubGlobal("process", { ...process, argv: process.argv.slice(0, -1) });
    if (kind === "input-disabled") action.gate.isInputEnabled = () => false;
    if (kind === "denied") state.approve.mockResolvedValue(false);
    contents.executeJavaScriptInIsolatedWorld.mockReset().mockResolvedValueOnce("unsupported").mockImplementationOnce(async () => {
      if (kind === "stale") await vi.advanceTimersByTimeAsync(500);
      if (kind === "new-frame") contents.mainFrame = {};
      if (kind === "stop") stop.abort();
      return kind === "unsafe" ? "unknown" : "armed";
    });
    expect(await runOwnedVisualFixture(action)).toEqual({ state: "blocked" });
    expect(contents.sendInputEvent).not.toHaveBeenCalled();
  });
it.each(["throw", "cancel", "unchanged", "no-receipt"])("reports unknown after %s, never retries a click", async kind => {
  const { contents, action, stop, result } = clickFixture();
  if (kind === "throw") contents.sendInputEvent.mockImplementationOnce(() => { throw new Error("lost"); });
  if (kind === "cancel") contents.sendInputEvent.mockImplementationOnce(() => stop.abort());
  if (kind === "unchanged") result[1] = 255;
  if (kind === "no-receipt") contents.executeJavaScriptInIsolatedWorld.mockReset().mockResolvedValueOnce("unsupported")
    .mockResolvedValueOnce("armed").mockResolvedValueOnce("unknown");
  expect(await runOwnedVisualFixture(action)).toEqual({ state: "unknown" });
  expect(contents.sendInputEvent).toHaveBeenCalledTimes(kind === "throw" || kind === "cancel" ? 1 : 2);
});

it("waits for did-stop-loading after loadURL before asking, without relaxing navigation checks", async () => {
  const { input, contents } = fixture();
  contents.isLoading = () => true;
  const pending = runOwnedVisualFixture(input);
  await vi.advanceTimersByTimeAsync(5);
  expect(state.approve).not.toHaveBeenCalled();
  contents.isLoading = () => false;
  contents.emit("did-stop-loading");
  expect(await pending).toEqual({ state: "confirmed", marker: "green" });
});
it("never replays a lost receipt for the same run on the same gate", async () => {
  const f = clickFixture();
  f.contents.sendInputEvent.mockImplementationOnce(() => { throw new Error("lost"); });
  expect(await runOwnedVisualFixture(f.action)).toEqual({ state: "unknown" });
  const other = clickFixture();
  expect(await runOwnedVisualFixture({ ...other.action, gate: f.action.gate })).toEqual({ state: "blocked" });
  expect(other.contents.sendInputEvent).not.toHaveBeenCalled();
  expect(state.approve).toHaveBeenCalledOnce();
});

it.each([[253, "confirmed"], [252, "blocked"]])("allows only a 2-level capture conversion error: green=%d", async (g, state) => {
  const { input, bytes } = fixture();
  bytes[1] = g as number;
  expect((await runOwnedVisualFixture(input)).state).toBe(state);
});
