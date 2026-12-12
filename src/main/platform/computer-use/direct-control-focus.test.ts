import { afterEach, expect, it, vi } from "vitest";
import type { VerifiedForegroundTarget } from "./observe-target";
import { waitForApprovedForeground, withLive2DHidden } from "./direct-control-focus";

const target: VerifiedForegroundTarget = {
  hwnd: "123", pid: 17, processStartTime: 111, windowsSessionId: 1, appId: "notepad", verifiedAppId: "notepad",
  verifiedApp: { identityVerified: true, appId: "notepad", executablePath: "C:\\Windows\\notepad.exe" },
};
function setup() {
  const controller = new AbortController();
  return {
    target, controller, signal: controller.signal, isCurrent: vi.fn(() => true),
    readTarget: vi.fn<() => Promise<VerifiedForegroundTarget | null>>().mockResolvedValue(null),
    isApprovalForeground: vi.fn(() => true),
  };
}
afterEach(() => vi.useRealTimers());

it("waits only for our approval host then returns a fresh identical target", async () => {
  vi.useFakeTimers();
  const input = setup();
  const fresh = { ...target };
  const result = waitForApprovedForeground(input);
  await vi.advanceTimersByTimeAsync(49);
  expect(input.readTarget).toHaveBeenCalledTimes(1);
  input.isApprovalForeground.mockReturnValue(false);
  input.readTarget.mockResolvedValue(fresh);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toBe(fresh);
  expect(vi.getTimerCount()).toBe(0);
});
it.each([{ hwnd: "124" }, { pid: 18 }, { processStartTime: 112 }, { windowsSessionId: 2 },
  { verifiedApp: { ...target.verifiedApp, identityVerified: false } },
  { verifiedApp: { ...target.verifiedApp, executablePath: "D:\\notepad.exe" } },
])("refuses changed identity without polling again: %o", async (change) => {
  const input = setup();
  input.readTarget.mockResolvedValueOnce({ ...target, ...change }).mockResolvedValue(target);
  expect(await waitForApprovedForeground(input)).toBeNull();
  expect(input.readTarget).toHaveBeenCalledTimes(1);
});
it("does not wait on ambiguous evidence", async () => {
  const input = setup();
  input.isApprovalForeground.mockReturnValue(false);
  expect(await waitForApprovedForeground(input)).toBeNull();
  expect(input.readTarget).toHaveBeenCalledTimes(1);
});
it.each(["abort", "timeout", "takeover"])("stops a pending probe on %s", async kind => {
  vi.useFakeTimers();
  const input = setup();
  input.readTarget.mockImplementation(() => new Promise(() => {}));
  const result = waitForApprovedForeground(input);
  if (kind === "abort") input.controller.abort();
  if (kind === "takeover") input.isCurrent.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(kind === "timeout" ? 1500 : 50);
  expect(await result).toBeNull();
  expect(input.readTarget).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
it.each(["visible", "hidden", "destroyed", "user-hidden"])("restores only the original visible overlay on failure: %s", async kind => {
  let visible = kind !== "hidden";
  let destroyed = false;
  const win = {
    isDestroyed: () => destroyed, isVisible: () => visible, hide: vi.fn(() => { visible = false; }),
    showInactive: vi.fn(() => { visible = true; }),
  };
  await expect(withLive2DHidden(win, async () => {
    expect(visible).toBe(false);
    destroyed = kind === "destroyed";
    throw new Error("cancelled");
  }, () => kind !== "user-hidden")).rejects.toThrow("cancelled");
  expect(win.showInactive).toHaveBeenCalledTimes(kind === "visible" ? 1 : 0);
});
