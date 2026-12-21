import { describe, expect, it, vi } from "vitest";
import {
  captureApprovalFocusSnapshot,
  restoreApprovalFocus,
  type ApprovalFocusPorts,
} from "./approval-focus-restore";
import type { DesktopWindow } from "./desktop-action";

const sampleWindow: DesktopWindow = {
  pid: 4120,
  hwnd: 98304,
  processStart: "133800000000000000",
  title: "Notes",
  app: "notepad.exe",
  windowClass: "Notepad",
};

function makePorts(overrides?: Partial<ApprovalFocusPorts>): ApprovalFocusPorts {
  return {
    capture: vi.fn(async () => ({ ...sampleWindow })),
    restore: vi.fn(async () => true),
    ...overrides,
  };
}

describe("approval-focus-restore", () => {
  it("captures a frozen snapshot and restores when current pid and validity hold", async () => {
    const ports = makePorts();
    const controller = new AbortController();
    const snapshot = await captureApprovalFocusSnapshot(ports, controller.signal, () => true);
    expect(snapshot?.target).toEqual(sampleWindow);
    expect(Object.isFrozen(snapshot?.target)).toBe(true);

    const result = await restoreApprovalFocus(snapshot, 1234, controller.signal, () => true);
    expect(result).toEqual({ restored: true, reason: "restored" });
    expect(ports.restore).toHaveBeenCalledWith(1234, sampleWindow, controller.signal);
  });

  it("skips capture when already aborted, invalidated, empty, or throwing", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const ports = makePorts();
    expect(await captureApprovalFocusSnapshot(ports, aborted.signal, () => true)).toBeNull();
    expect(await captureApprovalFocusSnapshot(ports, new AbortController().signal, () => false)).toBeNull();
    expect(ports.capture).not.toHaveBeenCalled();

    const emptyPorts = makePorts({ capture: vi.fn(async () => null) });
    expect(await captureApprovalFocusSnapshot(emptyPorts, new AbortController().signal, () => true)).toBeNull();

    const failPorts = makePorts({ capture: vi.fn(async () => { throw new Error("boom"); }) });
    expect(await captureApprovalFocusSnapshot(failPorts, new AbortController().signal, () => true)).toBeNull();
  });

  it("refuses to restore when signal aborts, grant/epoch invalidates, or native skips", async () => {
    const ports = makePorts();
    const controller = new AbortController();
    const snapshot = await captureApprovalFocusSnapshot(ports, controller.signal, () => true);

    expect(await restoreApprovalFocus(null, 1234, controller.signal, () => true))
      .toEqual({ restored: false, reason: "no_snapshot" });

    expect(await restoreApprovalFocus(snapshot, 1234, controller.signal, () => false))
      .toEqual({ restored: false, reason: "invalidated" });

    controller.abort();
    expect(await restoreApprovalFocus(snapshot, 1234, controller.signal, () => true))
      .toEqual({ restored: false, reason: "signal_aborted" });
    expect(ports.restore).not.toHaveBeenCalled();

    const skippedPorts = makePorts({ restore: vi.fn(async () => false) });
    const nextController = new AbortController();
    const nextSnapshot = await captureApprovalFocusSnapshot(skippedPorts, nextController.signal, () => true);
    expect(await restoreApprovalFocus(nextSnapshot, 1234, nextController.signal, () => true))
      .toEqual({ restored: false, reason: "skipped" });

    const errorPorts = makePorts({ restore: vi.fn(async () => { throw new Error("native"); }) });
    const errSnapshot = await captureApprovalFocusSnapshot(errorPorts, nextController.signal, () => true);
    expect(await restoreApprovalFocus(errSnapshot, 1234, nextController.signal, () => true))
      .toEqual({ restored: false, reason: "restore_failed" });
  });

  it("refuses to restore when the dialog lost focus during user window switching", async () => {
    const ports = makePorts();
    const controller = new AbortController();
    const snapshot = await captureApprovalFocusSnapshot(ports, controller.signal, () => true);

    expect(await restoreApprovalFocus(snapshot, 1234, controller.signal, () => true, { focusIntact: false }))
      .toEqual({ restored: false, reason: "focus_lost_during_dialog" });
    expect(ports.restore).not.toHaveBeenCalled();
  });
});
