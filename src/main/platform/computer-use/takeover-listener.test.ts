import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { ComputerUseLeaseGate, type TargetWindowIdentity } from "./lease-gate";
import {
  classifyTakeoverSignal,
  resolveTakeoverListenerPath,
  TakeoverMonitor,
} from "./takeover-listener";

const TARGET_HWND = "0x001A0B2C";
const OTHER_HWND = "0x00998877";

const TARGET_WINDOW: TargetWindowIdentity = {
  hwnd: TARGET_HWND,
  pid: 4321,
  processStartTime: 1_700_000_000_000,
  windowsSessionId: 1,
  appId: "notepad",
  executablePath: "C:\\Windows\\System32\\notepad.exe",
};

function createFakeChildProcess(): {
  child: ChildProcessWithoutNullStreams;
  emitStdout: (line: string) => void;
  crash: (code?: number) => void;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();

  const child = Object.assign(emitter, {
    stdout,
    stderr,
    stdin,
    kill: vi.fn(() => {
      emitter.emit("exit", 0, null);
      return true;
    }),
  }) as unknown as ChildProcessWithoutNullStreams;

  return {
    child,
    emitStdout: (line: string) => {
      stdout.write(`${line}\n`);
    },
    crash: (code = 1) => {
      emitter.emit("exit", code, null);
    },
  };
}

describe("target-window takeover listener", () => {
  it("ignores mouse passing over target, input on other windows, and driver's own events", () => {
    expect(classifyTakeoverSignal({ kind: "mouse-move", landingHwnd: TARGET_HWND }, TARGET_HWND)).toEqual({
      takeover: false,
    });
    expect(classifyTakeoverSignal({ kind: "click", landingHwnd: OTHER_HWND }, TARGET_HWND)).toEqual({
      takeover: false,
    });
    expect(classifyTakeoverSignal({ kind: "wheel", landingHwnd: OTHER_HWND }, TARGET_HWND)).toEqual({
      takeover: false,
    });
    expect(classifyTakeoverSignal({ kind: "key", focusedHwnd: OTHER_HWND }, TARGET_HWND)).toEqual({
      takeover: false,
    });
    expect(classifyTakeoverSignal({ kind: "foreground", hwnd: OTHER_HWND }, TARGET_HWND)).toEqual({
      takeover: false,
    });
    expect(
      classifyTakeoverSignal(
        { kind: "click", landingHwnd: TARGET_HWND, injected: true, isDriverEvent: true },
        TARGET_HWND,
      ),
    ).toEqual({ takeover: false });
    expect(
      classifyTakeoverSignal(
        { kind: "key", focusedHwnd: TARGET_HWND, injected: true, isDriverEvent: true },
        TARGET_HWND,
      ),
    ).toEqual({ takeover: false });
  });

  it("treats target-window input, state changes, unknown landing/source, and listener-down as takeover", () => {
    expect(classifyTakeoverSignal({ kind: "click", landingHwnd: TARGET_HWND }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "target-click",
    });
    expect(classifyTakeoverSignal({ kind: "wheel", landingHwnd: TARGET_HWND }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "target-wheel",
    });
    expect(classifyTakeoverSignal({ kind: "key", focusedHwnd: TARGET_HWND }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "target-key",
    });
    expect(classifyTakeoverSignal({ kind: "foreground", hwnd: TARGET_HWND }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "target-foreground",
    });
    expect(classifyTakeoverSignal({ kind: "moved", hwnd: TARGET_HWND }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "target-moved",
    });
    expect(classifyTakeoverSignal({ kind: "minimized", hwnd: TARGET_HWND }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "target-minimized",
    });
    expect(classifyTakeoverSignal({ kind: "closed", hwnd: TARGET_HWND }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "target-closed",
    });
    expect(classifyTakeoverSignal({ kind: "click", landingHwnd: null }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "unknown-landing-point",
    });
    expect(
      classifyTakeoverSignal(
        { kind: "click", landingHwnd: TARGET_HWND, injected: true, isDriverEvent: false },
        TARGET_HWND,
      ),
    ).toEqual({ takeover: true, reason: "unknown-source" });
    expect(classifyTakeoverSignal({ kind: "listener-down" }, TARGET_HWND)).toEqual({
      takeover: true,
      reason: "listener-down",
    });
  });

  it("revokes lease, invalidates snapshot, and blocks old snapshot dispatch on takeover or listener crash", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    gate.recordUserApprovalGrant({ conversationId: "conv-takeover", runId: "run-takeover", source: "work", approvedByUser: true, grantOrigin: "user-prompt" });
    const acquired = gate.acquireLease({
      conversationId: "conv-takeover",
      runId: "run-takeover",
      source: "work",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    gate.bindSnapshot("snap-1", acquired.lease.generation);
    const permit = gate.mintPermit()!;

    const fake = createFakeChildProcess();
    let snapshotValid = true;
    const onTakeover = vi.fn();

    const monitor = new TakeoverMonitor({
      gate,
      binaryPath: process.execPath, // exists as a usable file for spawnProcess stub
      targetHwnd: TARGET_HWND,
      onInvalidateSnapshot: () => {
        snapshotValid = false;
      },
      onTakeover,
      spawnProcess: () => fake.child,
    });

    const startPromise = monitor.start();
    fake.emitStdout(JSON.stringify({ type: "ready", targetHwnd: TARGET_HWND }));
    expect(await startPromise).toEqual({ ok: true });
    expect(monitor.isHealthy()).toBe(true);

    // Listener crashes mid-lease -> must be treated as takeover.
    fake.crash(137);
    expect(monitor.isPaused()).toBe(true);
    expect(monitor.needsFreshObservation()).toBe(true);
    expect(monitor.getLastReason()).toBe("listener-down");
    expect(snapshotValid).toBe(false);
    expect(gate.getActiveLease()).toBeNull();
    expect(onTakeover).toHaveBeenCalledWith("listener-down");

    // Old snapshot/permit cannot dispatch.
    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const dispatchRes = await gate.dispatchAction(
      {
        conversationId: "conv-takeover",
        runId: "run-takeover",
        source: "work",
        windowsSessionId: 1,
        currentWindow: TARGET_WINDOW,
        snapshotId: "snap-1",
        actionKind: "click",
        permit,
        recheckBeforeDelivery: monitor.createRecheck({
          getLiveWindow: () => TARGET_WINDOW,
          isRunActive: () => true,
        }),
      },
      executor,
    );
    expect(dispatchRes.ok).toBe(false);
    expect(executor).toHaveBeenCalledTimes(0);

    // Resuming without a healthy listener & fresh observation is refused.
    expect(monitor.markFreshObservationCompleted()).toBe(false);
  });

  it("starts real firefly-cua-takeover.exe on Windows and treats missing desktop/exit as takeover", async (ctx) => {
    if (process.platform !== "win32") {
      ctx.skip("firefly-cua-takeover.exe is only built and run on win32");
      return;
    }

    const appPath = path.resolve(__dirname, "../../../..");
    const binaryPath = resolveTakeoverListenerPath({ appPath });
    if (!binaryPath) {
      ctx.skip("firefly-cua-takeover.exe not built; run cargo build --bin firefly-cua-takeover in native/");
      return;
    }

    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    gate.recordUserApprovalGrant({ conversationId: "conv-real-takeover", runId: "run-real-takeover", source: "code", approvedByUser: true, grantOrigin: "user-prompt" });
    const acquired = gate.acquireLease({
      conversationId: "conv-real-takeover",
      runId: "run-real-takeover",
      source: "code",
      windowsSessionId: 1,
      target: TARGET_WINDOW,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    const monitor = new TakeoverMonitor({
      gate,
      binaryPath,
      targetHwnd: TARGET_HWND,
    });

    const started = await monitor.start(3_000);
    if (started.ok) {
      expect(monitor.isHealthy()).toBe(true);
      monitor.stop();
    } else {
      // In a non-interactive desktop session or when target HWND is absent, listener fails closed as takeover.
      expect(monitor.isPaused()).toBe(true);
      expect(gate.getActiveLease()).toBeNull();
    }
  }, 10_000);
});
