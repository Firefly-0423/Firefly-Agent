import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONVERSATION_GRANT_TTL_MS,
  ComputerUseLeaseGate,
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
  const granted = gate.recordUserApprovalGrant({
    conversationId: "conv-1",
    runId: "run-1",
    source: "work",
    targetApp: "Notepad",
    approvedByUser: true,
    grantOrigin: "user-prompt",
  });
  if (!granted.ok) throw new Error(`unexpected grant failure: ${granted.reason}`);
  const acquired = gate.acquireLease({
    conversationId: "conv-1",
    runId: "run-1",
    source: "work",
    windowsSessionId: 1,
    target: TARGET_WINDOW,
    grantId: granted.grant.grantId,
  });
  if (!acquired.ok) throw new Error(`unexpected acquire failure: ${acquired.reason}`);
  const { lease } = acquired;
  expect(gate.bindSnapshot("snap-1", lease.generation)).toBe(true);
  const permit = gate.mintPermit()!;
  const request: DispatchGateRequest = {
    conversationId: "conv-1",
    runId: "run-1",
    source: "work",
    windowsSessionId: 1,
    currentWindow: TARGET_WINDOW,
    snapshotId: "snap-1",
    actionKind: "click",
    grantId: granted.grant.grantId,
    permit,
  };
  return { gate, lease, grant: granted.grant, request };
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
    const c1Grant = c1Gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-1",
      source: "code",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    expect(c1Grant.ok).toBe(true);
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
    gate.recordUserApprovalGrant({
      conversationId: "conv-2",
      runId: "run-2",
      source: "code",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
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

    expect(await gate.dispatchAction({ ...request, grantId: "forged-grant" }, executor)).toEqual({
      ok: false,
      reason: "approval-mismatch",
    });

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
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    const lease = gate.acquireLease({ conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, target: TARGET_WINDOW });
    expect(lease.ok).toBe(true);
    gate.bindSnapshot("snap-1", gate.getGeneration());
    const permit = gate.mintPermit()!;
    const request: DispatchGateRequest = { conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, currentWindow: TARGET_WINDOW, snapshotId: "snap-1", actionKind: "click", permit };
    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    expect(await gate.dispatchAction(request, executor)).toEqual({ ok: false, reason: "input-disabled" });
    expect(executor).not.toHaveBeenCalled();
    ready = true;
    expect((await gate.dispatchAction(request, executor)).ok).toBe(true);
    expect(executor).toHaveBeenCalledTimes(1);
  });
});

describe("Main-recorded conversation grants (C2a)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses acquireLease when no Main grant exists and ignores any caller-supplied approval object", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, defaultTtlMs: 60_000 });
    expect(
      gate.acquireLease({
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        windowsSessionId: 1,
        target: TARGET_WINDOW,
      }),
    ).toEqual({ ok: false, reason: "approval-required" });

    // Even if a caller smuggles a legacy C1 approval object onto dispatchAction, it is ignored.
    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const smuggled = {
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      windowsSessionId: 1,
      currentWindow: TARGET_WINDOW,
      snapshotId: "snap-1",
      actionKind: "click",
      permit: { id: "fake", generation: gate.getGeneration() },
      approval: {
        mode: "task",
        approved: true,
        generation: gate.getGeneration(),
        snapshotId: "snap-1",
        actionKind: "click",
        targetWindow: TARGET_WINDOW,
      },
    } as unknown as DispatchGateRequest;
    expect(await gate.dispatchAction(smuggled, executor)).toEqual({ ok: false, reason: "no-active-lease" });
    expect(executor).toHaveBeenCalledTimes(0);
  });

  it("rejects grants from allow_all, full, model-param, unapproved, and forbidden sources", () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });

    expect(
      gate.recordUserApprovalGrant({
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        approvedByUser: false,
      }),
    ).toEqual({ ok: false, reason: "approval-required" });

    for (const origin of ["allow_all", "full", "model-param"] as const) {
      expect(
        gate.recordUserApprovalGrant({
          conversationId: "conv-1",
          runId: "run-1",
          source: "work",
          approvedByUser: true,
          grantOrigin: origin,
        }),
      ).toEqual({ ok: false, reason: "approval-required" });
    }

    for (const source of ["scheduler", "plugin-background", "channels", "chat", "partner-subrun"] as const) {
      expect(
        gate.recordUserApprovalGrant({
          conversationId: "conv-1",
          runId: "run-1",
          source,
          approvedByUser: true,
          grantOrigin: "user-prompt",
        }),
      ).toEqual({ ok: false, reason: "untrusted-source" });
    }

    expect(gate.hasConversationGrant("conv-1")).toBe(false);
  });

  it("reuses grant across tasks in the same conversation, revokes on new conv / stop / restart, and expires at 24h", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));

    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, now: () => Date.now() });
    const granted = gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      targetApp: "Notepad",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    expect(granted.ok).toBe(true);
    if (!granted.ok) return;

    // Task 1 in conv-1 acquires and finishes normally (releaseLease).
    const lease1 = gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(lease1.ok).toBe(true);
    gate.releaseLease();

    // Task 2 in same conversation reuses the grant without re-granting.
    const lease2 = gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-2",
      source: "code",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(lease2.ok).toBe(true);
    gate.releaseLease();

    // New conversation has no grant.
    expect(
      gate.acquireLease({
        conversationId: "conv-2",
        runId: "run-3",
        source: "work",
        windowsSessionId: 1,
        target: TARGET_WINDOW,
      }),
    ).toEqual({ ok: false, reason: "approval-required" });

    // 24h - 1ms is still valid.
    vi.advanceTimersByTime(CONVERSATION_GRANT_TTL_MS - 1);
    expect(gate.hasConversationGrant("conv-1")).toBe(true);
    const beforeBoundary = gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-4",
      source: "work",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(beforeBoundary.ok).toBe(true);
    gate.releaseLease();

    // At 24h boundary, grant expires and acquireLease refuses with 0 dispatches.
    vi.advanceTimersByTime(1);
    expect(gate.hasConversationGrant("conv-1")).toBe(false);
    expect(
      gate.acquireLease({
        conversationId: "conv-1",
        runId: "run-5",
        source: "work",
        windowsSessionId: 1,
        target: TARGET_WINDOW,
      }),
    ).toEqual({ ok: false, reason: "approval-required" });

    // Re-grant then emergency-stop revokes the grant.
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-6",
      source: "work",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    expect(gate.hasConversationGrant("conv-1")).toBe(true);
    gate.revoke("emergency-stop");
    expect(gate.hasConversationGrant("conv-1")).toBe(false);

    // App restart (fresh gate instance) has no grant.
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-7",
      source: "work",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    const restartedGate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, now: () => Date.now() });
    expect(restartedGate.hasConversationGrant("conv-1")).toBe(false);
  });
});

function setupForgedPermitCase() {
  const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, defaultTtlMs: 60_000 });
  gate.recordUserApprovalGrant({
    conversationId: "conv-1",
    runId: "run-1",
    source: "work",
    approvedByUser: true,
    grantOrigin: "user-prompt",
  });
  gate.acquireLease({ conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, target: TARGET_WINDOW });
  gate.bindSnapshot("snap-1", gate.getGeneration());
  const request: DispatchGateRequest = { conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, currentWindow: TARGET_WINDOW, snapshotId: "snap-1", actionKind: "click", permit: { id: "", generation: 0 } };
  return { gate, request };
}


describe("window-bound direct-control grant", () => {
  it("reuses an approved window but requires new approval after a window or mode change", () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const grant = gate.recordUserApprovalGrant({
      conversationId: "conv", runId: "run", source: "work",
      approvedByUser: true, grantOrigin: "user-prompt", approvedWindow: TARGET_WINDOW,
    });
    expect(grant.ok).toBe(true);
    const scoped = {
      conversationId: "conv", runId: "run", source: "work" as const,
      windowsSessionId: 1, target: TARGET_WINDOW,
    };
    expect(gate.acquireLease(scoped).ok).toBe(true);
    gate.releaseLease();
    expect(gate.acquireLease(scoped).ok).toBe(true);
    gate.releaseLease();
    expect(gate.acquireLease({ ...scoped, target: { ...TARGET_WINDOW, hwnd: "0xFFF" } }))
      .toEqual({ ok: false, reason: "approval-mismatch" });
    expect(gate.acquireLease({ ...scoped, target: { ...TARGET_WINDOW, processStartTime: 42 } }))
      .toEqual({ ok: false, reason: "approval-mismatch" });
    expect(gate.acquireLease({ ...scoped, runId: "next" }))
      .toEqual({ ok: false, reason: "approval-mismatch" });
    expect(gate.acquireLease({ ...scoped, source: "code" }))
      .toEqual({ ok: false, reason: "approval-mismatch" });
  });
});

it("rechecks the live owner, input preconditions and scoped expiration before actual input", () => {
  let time = 10;
  let healthy = true;
  const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, now: () => time, inputPreconditions: () => healthy });
  const run = { conversationId: "c", runId: "r", source: "work" as const };
  const result = gate.recordUserApprovalGrant({ ...run, approvedByUser: true, approvedWindow: TARGET_WINDOW, ttlMs: 10 });
  if (!result.ok) throw new Error(result.reason);
  const id = result.grant.grantId;
  expect(gate.acquireLease({ ...run, target: TARGET_WINDOW, windowsSessionId: 1 }).ok).toBe(true);
  expect(gate.canDeliverScopedInput("c", "r", id)).toBe(true);
  expect(gate.canDeliverScopedInput("c", "other", id)).toBe(false);
  expect(gate.canDeliverScopedInput("c", "r", "unknown")).toBe(false);
  healthy = false;
  expect(gate.canDeliverScopedInput("c", "r", id)).toBe(false);
  healthy = true;
  time = 20;
  expect(gate.canDeliverScopedInput("c", "r", id)).toBe(false);
});
