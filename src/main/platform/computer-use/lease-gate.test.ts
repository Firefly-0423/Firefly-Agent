import { describe, expect, it, vi } from "vitest";
import {
  ComputerUseLeaseGate,
  type ApprovalCoverage,
  type DispatchGateRequest,
  type ForbiddenRunSource,
  type GateRevocationReason,
  type TargetWindowIdentity,
} from "./lease-gate";

const TARGET_WINDOW: TargetWindowIdentity = {
  hwnd: "0x001A0B2C",
  pid: 4321,
  processStartTime: 1_700_000_000_000,
  windowsSessionId: 1,
  appId: "notepad",
  executablePath: "C:\\Windows\\System32\\notepad.exe",
};

function setupActiveGate(options: { now?: () => number; inputEnabled?: boolean } = {}) {
  const gate = new ComputerUseLeaseGate({
    enabled: true,
    inputEnabled: options.inputEnabled ?? true,
    defaultTtlMs: 60_000,
    now: options.now,
  });
  const acquired = gate.acquireLease({
    conversationId: "conv-1",
    runId: "run-1",
    source: "work",
    windowsSessionId: 1,
    target: TARGET_WINDOW,
  });
  if (!acquired.ok) throw new Error(`unexpected acquire failure: ${acquired.reason}`);
  const { lease } = acquired;
  expect(gate.bindSnapshot("snap-1", lease.generation)).toBe(true);
  const permit = gate.mintPermit()!;
  const approval: ApprovalCoverage = {
    mode: "per-step",
    approved: true,
    generation: lease.generation,
    snapshotId: "snap-1",
    actionKind: "click",
    targetWindow: TARGET_WINDOW,
  };
  const request: DispatchGateRequest = {
    conversationId: "conv-1",
    runId: "run-1",
    source: "work",
    windowsSessionId: 1,
    currentWindow: TARGET_WINDOW,
    snapshotId: "snap-1",
    actionKind: "click",
    approval,
    permit,
  };
  return { gate, lease, request };
}

describe("ComputerUseLeaseGate", () => {
  it("keeps computer-use and input disabled by default and dispatches zero times", async () => {
    const gate = new ComputerUseLeaseGate();
    expect(gate.isEnabled()).toBe(false);
    expect(gate.isInputEnabled()).toBe(false);

    expect(
      gate.acquireLease({
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        windowsSessionId: 1,
        target: TARGET_WINDOW,
      }),
    ).toEqual({ ok: false, reason: "feature-disabled" });

    // Even when master switch is enabled, C1 default keeps input disabled.
    const c1Gate = new ComputerUseLeaseGate({ enabled: true });
    const acquired = c1Gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-1",
      source: "code",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;
    c1Gate.bindSnapshot("snap-1", acquired.lease.generation);
    const permit = c1Gate.mintPermit()!;
    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const res = await c1Gate.dispatchAction(
      {
        conversationId: "conv-1",
        runId: "run-1",
        source: "code",
        windowsSessionId: 1,
        currentWindow: TARGET_WINDOW,
        snapshotId: "snap-1",
        actionKind: "click",
        approval: {
          mode: "per-step",
          approved: true,
          generation: acquired.lease.generation,
          snapshotId: "snap-1",
          actionKind: "click",
          targetWindow: TARGET_WINDOW,
        },
        permit,
      },
      executor,
    );
    expect(res).toEqual({ ok: false, reason: "input-disabled" });
    expect(executor).toHaveBeenCalledTimes(0);
  });

  it.each<ForbiddenRunSource>([
    "scheduler",
    "plugin-background",
    "channels",
    "chat",
    "partner-subrun",
  ])("refuses §5.2 forbidden source %s at both acquire and dispatch with 0 dispatches", async (source) => {
    const { gate, request } = setupActiveGate();
    expect(
      gate.acquireLease({
        conversationId: "conv-2",
        runId: "run-2",
        source,
        windowsSessionId: 1,
        target: TARGET_WINDOW,
      }),
    ).toEqual({ ok: false, reason: "untrusted-source" });

    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const result = await gate.dispatchAction({ ...request, source }, executor);
    expect(result).toEqual({ ok: false, reason: "untrusted-source" });
    expect(executor).toHaveBeenCalledTimes(0);
  });

  it("enforces one active lease per Windows session", () => {
    const { gate } = setupActiveGate();
    const second = gate.acquireLease({
      conversationId: "conv-2",
      runId: "run-2",
      source: "code",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(second).toEqual({ ok: false, reason: "lease-already-active" });
  });

  it("refuses stale generation, reused HWND, different PID start time, and session mismatch with 0 dispatches", async () => {
    const { gate, request } = setupActiveGate();
    const executor = vi.fn(async () => ({ state: "delivered" as const }));

    const staleGen = await gate.dispatchAction(
      { ...request, permit: { ...request.permit, generation: request.permit.generation - 1 } },
      executor,
    );
    expect(staleGen).toEqual({ ok: false, reason: "stale-generation" });

    const reusedHwnd = await gate.dispatchAction(
      { ...request, currentWindow: { ...TARGET_WINDOW, hwnd: "0x99999999" } },
      executor,
    );
    expect(reusedHwnd).toEqual({ ok: false, reason: "window-mismatch" });

    const diffPidStart = await gate.dispatchAction(
      { ...request, currentWindow: { ...TARGET_WINDOW, processStartTime: TARGET_WINDOW.processStartTime + 500 } },
      executor,
    );
    expect(diffPidStart).toEqual({ ok: false, reason: "pid-start-time-mismatch" });

    const diffSession = await gate.dispatchAction(
      { ...request, windowsSessionId: 2 },
      executor,
    );
    expect(diffSession).toEqual({ ok: false, reason: "session-mismatch" });

    expect(executor).toHaveBeenCalledTimes(0);
  });

  it("refuses snapshot mismatch, hard floor, missing/mismatched approval, and pre-delivery recheck failure with 0 dispatches", async () => {
    const { gate, request } = setupActiveGate();
    const executor = vi.fn(async () => ({ state: "delivered" as const }));

    expect(await gate.dispatchAction({ ...request, snapshotId: "snap-stale" }, executor)).toEqual({
      ok: false,
      reason: "snapshot-mismatch",
    });

    expect(await gate.dispatchAction({ ...request, hardFloorBlocked: true }, executor)).toEqual({
      ok: false,
      reason: "hard-floor-blocked",
    });

    expect(await gate.dispatchAction({ ...request, approval: null }, executor)).toEqual({
      ok: false,
      reason: "approval-required",
    });

    expect(
      await gate.dispatchAction(
        { ...request, approval: { ...request.approval!, actionKind: "typeText" } },
        executor,
      ),
    ).toEqual({ ok: false, reason: "approval-mismatch" });

    expect(
      await gate.dispatchAction(
        {
          ...request,
          recheckBeforeDelivery: () => ({ currentWindow: null, isRunActive: true }),
        },
        executor,
      ),
    ).toEqual({ ok: false, reason: "window-mismatch" });

    expect(executor).toHaveBeenCalledTimes(0);
  });

  it("consumes single-use dispatch permit and refuses reuse with 0 additional dispatches", async () => {
    const { gate, request } = setupActiveGate();
    const executor = vi.fn(async () => ({ state: "delivered" as const }));

    const first = await gate.dispatchAction(request, executor);
    expect(first).toEqual({ ok: true, result: { state: "delivered" } });
    expect(executor).toHaveBeenCalledTimes(1);

    const second = await gate.dispatchAction(request, executor);
    expect(second).toEqual({ ok: false, reason: "permit-already-used" });
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("discards late result when revoked during an in-flight dispatch", async () => {
    const { gate, request } = setupActiveGate();
    let resolveInFlight!: (val: { state: "confirmed"; value: void }) => void;
    const executor = vi.fn(
      () =>
        new Promise<{ state: "confirmed"; value: void }>((resolve) => {
          resolveInFlight = resolve;
        }),
    );

    const pending = gate.dispatchAction(request, executor);
    expect(executor).toHaveBeenCalledTimes(1);

    gate.revoke("emergency-stop");
    resolveInFlight({ state: "confirmed", value: undefined });

    const outcome = await pending;
    expect(outcome).toEqual({
      ok: false,
      reason: "revoked",
      discardedLateResult: true,
      driverReason: "cancelled",
    });
  });

  it.each<GateRevocationReason>([
    "run-cancelled",
    "owner-window-gone",
    "lock-screen",
    "session-switch",
    "driver-error",
    "app-quit",
    "settings-tightened",
  ])("revokes lease on %s and refuses subsequent dispatch with 0 dispatches", async (reason) => {
    const { gate, request } = setupActiveGate();
    const executor = vi.fn(async () => ({ state: "delivered" as const }));

    if (reason === "settings-tightened") {
      gate.updateSettings({ enabled: false });
      expect(gate.getLastRevocationReason()).toBe("settings-tightened");
      const res = await gate.dispatchAction(request, executor);
      expect(res).toEqual({ ok: false, reason: "feature-disabled" });
    } else {
      gate.revoke(reason);
      expect(gate.getActiveLease()).toBeNull();
      expect(gate.getLastRevocationReason()).toBe(reason);
      const res = await gate.dispatchAction(request, executor);
      expect(res).toEqual({ ok: false, reason: "revoked" });
    }
    expect(executor).toHaveBeenCalledTimes(0);
  });

  it("revokes expired lease on dispatch and dispatches zero times", async () => {
    let nowMs = 10_000;
    const { gate, request } = setupActiveGate({ now: () => nowMs });
    nowMs += 60_001;
    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const res = await gate.dispatchAction(request, executor);
    expect(res).toEqual({ ok: false, reason: "lease-expired" });
    expect(executor).toHaveBeenCalledTimes(0);
  });
});

describe("permits and input preconditions (review)", () => {
  it("refuses a permit the gate never minted even when its generation is current, and dispatches nothing", async () => {
    const { gate, request } = setupForgedPermitCase();
    const executor = vi.fn();
    const forged = { id: "made-up", generation: gate.getGeneration() };
    const result = await gate.dispatchAction({ ...request, permit: forged }, executor);
    expect(result).toEqual({ ok: false, reason: "permit-invalid" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("keeps input closed while the stop shortcut, banner or supervisor precondition is not met", async () => {
    let ready = false;
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, defaultTtlMs: 60_000, inputPreconditions: () => ready });
    const lease = gate.acquireLease({ conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, target: TARGET_WINDOW });
    expect(lease.ok).toBe(true);
    gate.bindSnapshot("snap-1", gate.getGeneration());
    const permit = gate.mintPermit()!;
    const approval: ApprovalCoverage = { mode: "per-step", approved: true, generation: gate.getGeneration(), snapshotId: "snap-1", actionKind: "click", targetWindow: TARGET_WINDOW };
    const request: DispatchGateRequest = { conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, currentWindow: TARGET_WINDOW, snapshotId: "snap-1", actionKind: "click", approval, permit };
    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    expect(await gate.dispatchAction(request, executor)).toEqual({ ok: false, reason: "input-disabled" });
    expect(executor).not.toHaveBeenCalled();
    ready = true;
    expect((await gate.dispatchAction(request, executor)).ok).toBe(true);
    expect(executor).toHaveBeenCalledTimes(1);
  });
});

function setupForgedPermitCase() {
  const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, defaultTtlMs: 60_000 });
  gate.acquireLease({ conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, target: TARGET_WINDOW });
  gate.bindSnapshot("snap-1", gate.getGeneration());
  const approval: ApprovalCoverage = { mode: "per-step", approved: true, generation: gate.getGeneration(), snapshotId: "snap-1", actionKind: "click", targetWindow: TARGET_WINDOW };
  const request: DispatchGateRequest = { conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, currentWindow: TARGET_WINDOW, snapshotId: "snap-1", actionKind: "click", approval, permit: { id: "", generation: 0 } };
  return { gate, request };
}
