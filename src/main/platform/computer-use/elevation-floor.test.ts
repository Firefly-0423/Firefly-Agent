import { describe, expect, it, vi } from "vitest";
import {
  createElevationFloorRecheck,
  evaluateElevationFloor,
  guardObserveWithElevationFloor,
  mapWindowsIntegrityRid,
  probeWindowsElevationAndDesktop,
  type ElevationEnvironmentState,
} from "./elevation-floor";
import { ComputerUseLeaseGate, type TargetWindowIdentity } from "./lease-gate";

const TARGET_WINDOW: TargetWindowIdentity = {
  hwnd: "0x001A0B2C",
  pid: 4321,
  processStartTime: 1_700_000_000_000,
  windowsSessionId: 1,
  appId: "notepad",
  executablePath: "C:\\Windows\\System32\\notepad.exe",
};

const SAFE_ENV: ElevationEnvironmentState = {
  inputDesktop: { desktopName: "Default", isAccessible: true },
  driverIntegrity: "medium",
  targetIntegrity: "medium",
};

const IMAGE_SENTINEL = "SENSITIVE_UAC_FRAME_BYTES";
const TEXT_SENTINEL = "SENSITIVE_ELEVATED_TEXT";

describe("UAC / secure desktop / elevated target hard floor", () => {
  it.each<{ label: string; env: ElevationEnvironmentState; expectedReason: string }>([
    {
      label: "Winlogon secure desktop",
      env: { ...SAFE_ENV, inputDesktop: { desktopName: "Winlogon", isAccessible: true } },
      expectedReason: "secure-desktop-active",
    },
    {
      label: "inaccessible desktop",
      env: { ...SAFE_ENV, inputDesktop: { desktopName: null, isAccessible: false } },
      expectedReason: "desktop-unavailable",
    },
    {
      label: "UAC prompt on normal desktop",
      env: { ...SAFE_ENV, uacPromptDetected: true },
      expectedReason: "uac-prompt-detected",
    },
    {
      label: "high integrity target vs medium driver",
      env: { ...SAFE_ENV, targetIntegrity: "high" },
      expectedReason: "target-elevated",
    },
    {
      label: "system integrity target vs medium driver",
      env: { ...SAFE_ENV, targetIntegrity: "system" },
      expectedReason: "target-elevated",
    },
    {
      label: "unknown target integrity (fail-closed)",
      env: { ...SAFE_ENV, targetIntegrity: "unknown" },
      expectedReason: "target-integrity-unknown",
    },
  ])("refuses observe and revokes lease immediately for $label", async ({ env, expectedReason }) => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const acquired = gate.acquireLease({
      conversationId: "conv-uac",
      runId: "run-uac",
      source: "work",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    const initialGen = acquired.lease.generation;
    const observeSpy = vi.fn(async () => ({ text: TEXT_SENTINEL, image: IMAGE_SENTINEL }));

    const result = await guardObserveWithElevationFloor(gate, env, observeSpy);
    expect(result).toEqual({
      ok: false,
      reason: "hard-floor-blocked",
      elevationReason: expectedReason,
    });
    expect(observeSpy).toHaveBeenCalledTimes(0);
    expect(gate.getActiveLease()).toBeNull();
    expect(gate.getGeneration()).toBeGreaterThan(initialGen);
  });

  it("revokes lease when secure desktop appears mid-lease and invalidates old lease/snapshot after switching back", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    const acquired = gate.acquireLease({
      conversationId: "conv-mid",
      runId: "run-mid",
      source: "code",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    const { lease } = acquired;
    expect(gate.bindSnapshot("snap-1", lease.generation)).toBe(true);
    const permit = gate.mintPermit()!;

    let liveEnv: ElevationEnvironmentState = { ...SAFE_ENV };
    expect(evaluateElevationFloor(liveEnv).blocked).toBe(false);

    // Secure desktop appears mid-lease before delivery.
    liveEnv = { ...SAFE_ENV, inputDesktop: { desktopName: "Winlogon", isAccessible: true } };

    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const dispatchRes = await gate.dispatchAction(
      {
        conversationId: "conv-mid",
        runId: "run-mid",
        source: "code",
        windowsSessionId: 1,
        currentWindow: TARGET_WINDOW,
        snapshotId: "snap-1",
        actionKind: "click",
        approval: {
          mode: "per-step",
          approved: true,
          generation: lease.generation,
          snapshotId: "snap-1",
          actionKind: "click",
          targetWindow: TARGET_WINDOW,
        },
        permit,
        recheckBeforeDelivery: createElevationFloorRecheck({
          gate,
          getLiveEnvironment: () => liveEnv,
          getLiveWindow: () => TARGET_WINDOW,
          isRunActive: () => true,
        }),
      },
      executor,
    );

    expect(dispatchRes.ok).toBe(false);
    expect(executor).toHaveBeenCalledTimes(0);
    expect(gate.getActiveLease()).toBeNull();

    // Even after switching back to Default desktop, the old lease, permit, and snapshot remain invalid.
    liveEnv = { ...SAFE_ENV };
    const retryRes = await gate.dispatchAction(
      {
        conversationId: "conv-mid",
        runId: "run-mid",
        source: "code",
        windowsSessionId: 1,
        currentWindow: TARGET_WINDOW,
        snapshotId: "snap-1",
        actionKind: "click",
        approval: {
          mode: "per-step",
          approved: true,
          generation: lease.generation,
          snapshotId: "snap-1",
          actionKind: "click",
          targetWindow: TARGET_WINDOW,
        },
        permit,
      },
      executor,
    );
    expect(retryRes).toEqual({ ok: false, reason: "revoked" });
    expect(executor).toHaveBeenCalledTimes(0);

    const logBlob = JSON.stringify({ dispatchRes, retryRes });
    expect(logBlob).not.toContain(IMAGE_SENTINEL);
    expect(logBlob).not.toContain(TEXT_SENTINEL);
  });

  it("maps Windows integrity RIDs accurately", () => {
    expect(mapWindowsIntegrityRid(0x0000)).toBe("untrusted");
    expect(mapWindowsIntegrityRid(0x1000)).toBe("low");
    expect(mapWindowsIntegrityRid(0x2000)).toBe("medium");
    expect(mapWindowsIntegrityRid(0x2100)).toBe("medium-plus");
    expect(mapWindowsIntegrityRid(0x3000)).toBe("high");
    expect(mapWindowsIntegrityRid(0x4000)).toBe("system");
  });

  it("probes live Windows input desktop and process integrity level", async (ctx) => {
    if (process.platform !== "win32") {
      ctx.skip("Windows desktop & integrity probe is only available on win32");
      return;
    }

    const env = await probeWindowsElevationAndDesktop(process.pid);
    if (!env.inputDesktop.isAccessible) {
      ctx.skip("Input desktop inaccessible in non-interactive session");
      return;
    }

    expect(env.inputDesktop.desktopName).toBe("Default");
    expect(env.driverIntegrity).not.toBe("unknown");
    expect(env.targetIntegrity).toBe(env.driverIntegrity);
    expect(evaluateElevationFloor(env)).toEqual({ blocked: false });
  }, 15_000);
});
