import { expect, it, vi } from "vitest";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import { IPC } from "../../../shared/ipc-channels";
import { registerCodeWritePilotIpc } from "./code-write-pilot-ipc";
import { getCodeWritePilotIsolationRoot, type CodeWritePilot } from "./code-write-pilot";

const setup = () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const ipc: IpcScope = { handle: (id, fn) => { handlers.set(id, fn); }, on: vi.fn(), removeHandler: vi.fn(), dispose: vi.fn() };
  const contents = { id: 5, isDestroyed: () => false, mainFrame: {} };
  const target = { sessionId: "code-a", mode: "code" as const, rendererTargetId: "visible", webContentsId: contents.id };
  const window = { webContents: contents, isDestroyed: () => false };
  const disabled = vi.fn(() => false), stop = vi.fn(), pick = vi.fn(), confirm = vi.fn(), enable = vi.fn();
  const pilot = { status: () => ({ state: "off" }), stop, enable } as unknown as CodeWritePilot;
  const bindings = new Map([["code-a", { workspaceRoot: "C:/fiction/left", boundAt: 8 }], ["code-b", { workspaceRoot: "C:/fiction/right", boundAt: 9 }]]);
  registerCodeWritePilotIpc({ ipc, pilot, available: disabled, getWindow: () => window, getTarget: () => target,
    getCodeBinding: id => bindings.get(id), pickDirectory: pick, confirm });
  const request = (payload: unknown, sender = contents, senderFrame = contents.mainFrame) =>
    handlers.get(IPC.CODE_WRITE_PILOT)!({ sender, senderFrame }, payload);
  return { request, contents, target, disabled, stop, pick, confirm, enable, bindings };
};
const enable = { action: "enable", sessionId: "code-a", otherSessionId: "code-b" };

it("defaults to unavailable for ordinary deployments; cannot select or issue a pilot there", async () => {
  const h = setup();
  expect(await h.request(enable)).toEqual({ state: "unavailable" });
  expect(h.pick).not.toHaveBeenCalled();
  expect(h.enable).not.toHaveBeenCalled();
});

it("takes the two directories only from the owner's native pickers and asks for a separate review of both", async () => {
  const h = setup();
  h.disabled.mockReturnValue(true);
  h.pick.mockResolvedValueOnce("C:/fiction/left/src").mockResolvedValueOnce("C:/fiction/right/docs");
  h.confirm.mockResolvedValue(false);
  h.enable.mockImplementation(async (selections, review) => {
    expect(selections).toEqual([
      { sessionId: "code-a", expectedBoundAt: 8, relativeDirectory: "src" },
      { sessionId: "code-b", expectedBoundAt: 9, relativeDirectory: "docs" },
    ]);
    const accepted = await review([
      { sessionId: "code-a", root: "C:/fiction/left", relativeDirectory: "src" },
      { sessionId: "code-b", root: "C:/fiction/right", relativeDirectory: "docs" },
    ]);
    return accepted ? { state: "on", relativeDirectory: "src" } : { state: "blocked", reason: "not_confirmed" };
  });
  expect(await h.request(enable)).toEqual({ state: "blocked", reason: "not_confirmed" });
  expect(h.pick.mock.calls.map(call => call.slice(1))).toEqual([["C:/fiction/left", 0], ["C:/fiction/right", 1]]);
  expect(h.confirm.mock.calls[0][1]).toEqual([
    { sessionId: "code-a", root: "C:/fiction/left", relativeDirectory: "src" },
    { sessionId: "code-b", root: "C:/fiction/right", relativeDirectory: "docs" },
  ]);
});

it("does not open pickers from a nonactive Code task or use a changed binding from an earlier picker", async () => {
  const h = setup();
  h.disabled.mockReturnValue(true);
  expect(await h.request({ ...enable, sessionId: "code-b", otherSessionId: "code-a" })).toEqual({ state: "unavailable" });
  expect(h.pick).not.toHaveBeenCalled();
  h.pick.mockImplementationOnce(async () => {
    h.bindings.set("code-a", { workspaceRoot: "C:/fiction/rebound", boundAt: 10 });
    return "C:/fiction/left/src";
  });
  expect(await h.request(enable)).toEqual({ state: "blocked", reason: "binding_changed" });
  expect(h.pick).toHaveBeenCalledTimes(1);
  expect(h.enable).not.toHaveBeenCalled();
});

it("does not accept a directory outside the selected owner's checkout or fall back to the worktree root", async () => {
  const h = setup();
  h.disabled.mockReturnValue(true);
  h.pick.mockResolvedValueOnce("C:/fiction/left").mockResolvedValueOnce("C:/fiction/right/src");
  expect(await h.request(enable)).toEqual({ state: "blocked", reason: "invalid_directories" });
  expect(h.enable).not.toHaveBeenCalled();
});

it("keeps the parallel file-writing trial in unpackaged test profiles, including when a package asks for a test profile", () => {
  const isolated = { kind: "test" as const, isolationRoot: "C:/synthetic-only" };
  expect(getCodeWritePilotIsolationRoot(isolated, true)).toBeUndefined();
  expect(getCodeWritePilotIsolationRoot({kind:"development", isolationRoot:isolated.isolationRoot}, false)).toBeUndefined();
  expect(getCodeWritePilotIsolationRoot({kind:"production"}, false)).toBeUndefined();
  expect(getCodeWritePilotIsolationRoot({kind:"test"}, false)).toBeUndefined();
  expect(getCodeWritePilotIsolationRoot(isolated, false)).toBe(isolated.isolationRoot);
});