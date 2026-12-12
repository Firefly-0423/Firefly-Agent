import { describe, expect, it, vi } from "vitest";
import { ComputerUseLeaseGate, type TargetWindowIdentity } from "./lease-gate";
import { dispatchDirectControlAction } from "./direct-control-dispatch";

const app = {
  appId: "calculator", identityVerified: true,
  packageFamilyName: "Microsoft.WindowsCalculator_8wekyb3d8bbwe",
};
const window: TargetWindowIdentity = {
  hwnd: "123", pid: 42, processStartTime: 1_800_000_000_000_000, windowsSessionId: 1,
  appId: "calculator",
};

function setup(scoped = true, options: { now?: () => number; grantTtlMs?: number; leaseTtlMs?: number } = {}) {
  const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, now: options.now });
  const run = { conversationId: "conv", runId: "run", source: "work" as const };
  gate.recordUserApprovalGrant({
    ...run, approvedByUser: true, grantOrigin: "user-prompt", ttlMs: options.grantTtlMs,
    ...(scoped ? { approvedWindow: window } : {}),
  });
  const acquired = gate.acquireLease({ ...run, windowsSessionId: 1, target: window, ttlMs: options.leaseTtlMs });
  if (!acquired.ok) throw new Error(acquired.reason);
  gate.bindSnapshot("fresh", acquired.lease.generation);
  const invoke = vi.fn(async () => ({ state: "delivered" as const }));
  const close = vi.fn(async () => {});
  const prepare = vi.fn(async () => ({ invoke, close }));
  const live = vi.fn(() => ({ window, app, isRunActive: true, hardFloorBlocked: false }));
  const host = { gate, prepare, live };
  const request = { ...run, snapshotId: "fresh", input: { app: "calculator", kind: "press", key: "2" } };
  return { gate, host, request, live, prepare, invoke, close };
}

describe("shared direct-control dispatch", () => {
  it("prepares and invokes once inside the Main lease gate", async () => {
    const { host, request, invoke, close } = setup();
    expect(await dispatchDirectControlAction(host, request)).toEqual({ ok: true, result: { state: "delivered" } });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not prepare if only an unbound legacy grant exists", async () => {
    const { host, request, prepare } = setup(false);
    expect(await dispatchDirectControlAction(host, request)).toEqual({ ok: false, reason: "approval-required" });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("does not invoke a prepared helper after a target change", async () => {
    const { host, request, live, invoke, close, gate } = setup();
    const initial = live();
    live.mockReset().mockReturnValueOnce(initial)
      .mockReturnValue({ ...initial, window: { ...window, hwnd: "124" } });
    expect(await dispatchDirectControlAction(host, request)).toMatchObject({ ok: false, reason: "revoked" });
    expect(invoke).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(gate.getConversationGrant(request.conversationId)).toBeNull();
  });

  it("does not deliver a late result after emergency stop", async () => {
    const { host, request, gate, invoke } = setup();
    invoke.mockImplementation(async () => {
      gate.revoke("emergency-stop");
      return { state: "delivered" };
    });
    expect(await dispatchDirectControlAction(host, request)).toMatchObject({
      ok: false, reason: "revoked", discardedLateResult: true,
    });
  });
  it("blocks dispatch when window approval expires while the native helper prepares", async () => {
    let tick = 1_000;
    const { host, request, prepare, invoke, close } = setup(true, { now: () => tick, grantTtlMs: 20 });
    prepare.mockImplementation(async () => { tick += 21; return { invoke, close }; });
    expect(await dispatchDirectControlAction(host, request)).toMatchObject({
      ok: true, result: { state: "rejected-not-delivered" },
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("blocks dispatch when the shorter active lease expires during preparation", async () => {
    let tick = 1_000;
    const { host, request, prepare, invoke, close } = setup(true, { now: () => tick, leaseTtlMs: 20 });
    prepare.mockImplementation(async () => { tick += 21; return { invoke, close }; });
    expect(await dispatchDirectControlAction(host, request)).toMatchObject({
      ok: true, result: { state: "rejected-not-delivered" },
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
});
