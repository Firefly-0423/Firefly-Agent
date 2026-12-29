import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ ipcMain: {} }));
import { createIpcScope } from "../../base/ipc/ipc-scope";
import { MANUAL_BROWSER_WORKSPACE_IPC } from "../../../shared/manual-browser";
import { getOfflineBrowserAvailability } from "./browser-availability-ipc";
import { createManualBrowserWorkspace } from "./manual-browser-workspace";
import { createBrowserService } from "./browser-service";
import { registerManualBrowserWorkspaceIpc } from "./browser-service-ipc";

describe("closed browser availability transport", () => {
  it("returns only an immutable unavailable DTO without granting browser authority", () => {
    const value = getOfflineBrowserAvailability();
    expect(value).toEqual({ available: false, reason: "network_unavailable" });
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.keys(value).sort()).toEqual(["available", "reason"]);
  });
  it("uses the actual shared scope, ignores forged open inputs, and unregisters on disposal", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const scope = createIpcScope({ handle: (channel, listener) => handlers.set(channel, listener), on: () => {}, removeHandler: (channel) => handlers.delete(channel), removeListener: () => {} });
    const manual = createManualBrowserWorkspace({ createService: () => createBrowserService({ profile: {}, createSession: () => { throw Error("not allocated"); }, createView: () => { throw Error("not allocated"); } }), onChanged() {} });
    registerManualBrowserWorkspaceIpc(scope, manual);
    expect(handlers.size).toBe(3);
    expect(handlers.has("browser:availability")).toBe(false);
    const query = handlers.get(MANUAL_BROWSER_WORKSPACE_IPC.availability);
    expect(query).toBeTypeOf("function");
    expect(query?.({}, { gateOpen: true, url: "https://example.com", owner: {} })).toEqual({ available: false, reason: "network_unavailable" });
    scope.dispose(); expect(handlers.size).toBe(0); await manual.dispose();
  });
});
