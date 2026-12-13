import { describe, expect, it, vi } from "vitest";
import { createShutdownCoordinator } from "../../base/lifecycle/shutdown";
import { createStartupReadiness } from "../../base/lifecycle/readiness";
import type { ComputerUseDriver, StopReport } from "./driver";
import { ComputerUseEmergencyStopController, type BannerStopHandle } from "./emergency-stop";
import { ComputerUseLeaseGate, type TargetWindowIdentity } from "./lease-gate";

const TARGET: TargetWindowIdentity = {
  hwnd: "0x1234",
  pid: 999,
  processStartTime: 1_700_000_000_000,
  windowsSessionId: 1,
};

function makeFakeDriver(onStop?: () => void): ComputerUseDriver {
  let gen = 1;
  return {
    probe: vi.fn(async () => ({ state: "confirmed" as const, value: { capabilities: ["observe"], limitations: [] } })),
    listApplications: vi.fn(async () => ({ state: "confirmed" as const, value: [] })),
    listWindows: vi.fn(async () => ({ state: "confirmed" as const, value: [] })),
    open: vi.fn(async () => ({ state: "confirmed" as const, value: { sessionRef: "s1", generation: gen } })),
    observe: vi.fn(async () => ({ state: "confirmed" as const, value: { snapshotId: "snap-1", nodes: [] } })),
    captureWindow: vi.fn(async () => ({ state: "rejected-not-delivered" as const, reason: "unsupported" as const })),
    click: vi.fn(async () => ({ state: "delivered" as const })),
    typeText: vi.fn(async () => ({ state: "delivered" as const })),
    pressKey: vi.fn(async () => ({ state: "delivered" as const })),
    scroll: vi.fn(async () => ({ state: "delivered" as const })),
    cancel: vi.fn(async () => { gen++; }),
    close: vi.fn(async (): Promise<StopReport> => ({ generation: gen, processExited: true, processTreeReaped: true })),
    emergencyStop: vi.fn(async (): Promise<StopReport> => {
      onStop?.();
      return { generation: gen, processExited: true, processTreeReaped: true };
    }),
  };
}

describe("ComputerUseEmergencyStopController", () => {
  it("routes globalShortcut and banner stop through the exact same Main path and leaves 0 dispatches after revoke", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    const acquired = gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      windowsSessionId: 1,
      target: TARGET,
    });
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;
    gate.bindSnapshot("snap-1", acquired.lease.generation);
    const permit = gate.mintPermit()!;

    const events: string[] = [];
    const driver = makeFakeDriver(() => events.push("driver-stopped"));
    let shortcutCb: (() => void) | undefined;
    const banner: BannerStopHandle = {
      isAlive: () => true,
      setStopping: () => events.push("banner-stopping"),
      setStoppedConfirmed: () => events.push("banner-stopped-confirmed"),
    };

    const controller = new ComputerUseEmergencyStopController({
      gate,
      getDriver: () => driver,
      shortcut: {
        register: (_acc, cb) => {
          shortcutCb = cb;
          return true;
        },
        unregister: vi.fn(),
      },
      banner,
    });

    expect(controller.registerShortcut("Alt+Shift+X")).toBe(true);
    expect(controller.isInputAvailable()).toBe(true);

    // Trigger via globalShortcut
    shortcutCb?.();
    await vi.waitFor(() => {
      expect(events).toEqual(["banner-stopping", "driver-stopped", "banner-stopped-confirmed"]);
    });

    expect(gate.getActiveLease()).toBeNull();
    expect(driver.cancel).toHaveBeenCalledTimes(1);
    expect(driver.emergencyStop).toHaveBeenCalledTimes(1);

    // Subsequent dispatch must fail with 0 dispatches
    const executor = vi.fn(async () => ({ state: "delivered" as const }));
    const afterRevoke = await gate.dispatchAction(
      {
        conversationId: "conv-1",
        runId: "run-1",
        source: "work",
        windowsSessionId: 1,
        currentWindow: TARGET,
        snapshotId: "snap-1",
        actionKind: "click",
        permit,
      },
      executor,
    );
    expect(afterRevoke).toEqual({ ok: false, reason: "revoked" });
    expect(executor).toHaveBeenCalledTimes(0);

    // Trigger via banner uses the exact same path (emergency stop revoked the grant, so re-grant first)
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-2",
      source: "code",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    const acquired2 = gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-2",
      source: "code",
      windowsSessionId: 1,
      target: TARGET,
    });
    expect(acquired2.ok).toBe(true);
    const bannerStop = await controller.trigger("banner");
    expect(bannerStop.source).toBe("banner");
    expect(gate.getActiveLease()).toBeNull();
    expect(driver.cancel).toHaveBeenCalledTimes(2);
    expect(driver.emergencyStop).toHaveBeenCalledTimes(2);
  });

  it("revokes and reports an unconfirmed stop to the banner when driver cleanup throws", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true, defaultTtlMs: 60_000 });
    gate.recordUserApprovalGrant({ conversationId: "c", runId: "r", source: "work", approvedByUser: true, grantOrigin: "user-prompt" });
    gate.acquireLease({ conversationId: "c", runId: "r", source: "work", windowsSessionId: 1, target: TARGET });
    const driver = makeFakeDriver();
    driver.emergencyStop = vi.fn(async () => { throw new Error("job handle lost"); });
    const banner: BannerStopHandle = { isAlive: () => true, setStoppedConfirmed: vi.fn(), setStopping: vi.fn() };
    const controller = new ComputerUseEmergencyStopController({
      gate, getDriver: () => driver, shortcut: { register: () => true, unregister: vi.fn() }, banner,
    });
    const result = await controller.trigger("banner");
    expect(gate.getActiveLease()).toBeNull();
    expect(result.report).toEqual({ generation: result.generation, processExited: false, processTreeReaped: false });
    expect(banner.setStoppedConfirmed).toHaveBeenCalledExactlyOnceWith(result.report);
  });

  it("marks input unavailable when globalShortcut registration fails or banner is not alive", () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    let bannerAlive = true;
    const controller = new ComputerUseEmergencyStopController({
      gate,
      getDriver: () => null,
      shortcut: {
        register: () => false,
        unregister: vi.fn(),
      },
      banner: {
        isAlive: () => bannerAlive,
        setStoppedConfirmed: vi.fn(),
      },
    });

    expect(controller.registerShortcut("Alt+Shift+X")).toBe(false);
    expect(controller.isInputAvailable()).toBe(false);

    // Even if shortcut succeeds, dead banner blocks input
    const controller2 = new ComputerUseEmergencyStopController({
      gate,
      getDriver: () => null,
      shortcut: {
        register: () => true,
        unregister: vi.fn(),
      },
      banner: {
        isAlive: () => bannerAlive,
        setStoppedConfirmed: vi.fn(),
      },
    });
    expect(controller2.registerShortcut("Alt+Shift+X")).toBe(true);
    expect(controller2.isInputAvailable()).toBe(true);
    bannerAlive = false;
    expect(controller2.isInputAvailable()).toBe(false);
  });

  it("wires into shutdown coordinator and triggers the same emergency stop path on app quit", async () => {
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      windowsSessionId: 1,
      target: TARGET,
    });
    const driver = makeFakeDriver();
    const unregister = vi.fn();
    const controller = new ComputerUseEmergencyStopController({
      gate,
      getDriver: () => driver,
      shortcut: { register: () => true, unregister },
    });
    controller.registerShortcut("Alt+Shift+X");

    const readiness = createStartupReadiness();
    readiness.transition("shell-ready");
    readiness.transition("core-ready");
    readiness.transition("background-starting");
    readiness.transition("ready");
    const shutdown = createShutdownCoordinator({ readiness, timeoutMs: 2000 });
    shutdown.register({
      id: "computer-use-emergency-stop",
      phase: "stopActiveWork",
      dispose: () => controller.dispose(),
    });

    const ok = await shutdown.requestControlledShutdown({
      reason: "app-quit",
      finalAction: vi.fn(),
    });
    expect(ok).toBe(true);
    expect(unregister).toHaveBeenCalledWith("Alt+Shift+X");
    expect(gate.getActiveLease()).toBeNull();
    expect(gate.getLastRevocationReason()).toBe("app-quit");
    expect(driver.cancel).toHaveBeenCalledTimes(1);
    expect(driver.emergencyStop).toHaveBeenCalledTimes(1);
  });

  it("recovers from unconfirmed stop: keeps terminating until exit is confirmed, then switches banner to 已停止 and hides", async () => {
    vi.useFakeTimers();
    const { createComputerUseBannerController } = await import("./stop-banner");
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    gate.acquireLease({ conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, target: TARGET });

    let attempts = 0;
    const driver = makeFakeDriver();
    driver.emergencyStop = vi.fn(async (): Promise<StopReport> => {
      attempts += 1;
      if (attempts < 3) {
        return { generation: 1, processExited: false, processTreeReaped: false, remainingProcessName: "cua-driver.exe" };
      }
      return { generation: 1, processExited: true, processTreeReaped: true };
    });

    const win = {
      isDestroyed: () => false,
      isVisible: () => true,
      showInactive: vi.fn(),
      moveTop: vi.fn(),
      hide: vi.fn(),
      close: vi.fn(),
      webContents: { send: vi.fn() },
    } as unknown as import("electron").BrowserWindow;
    const banner = createComputerUseBannerController({
      createWindow: () => win,
      onTriggerStop: vi.fn(),
      autoHideDelayMs: 1500,
    });
    banner.show("acting");

    const controller = new ComputerUseEmergencyStopController({
      gate,
      getDriver: () => driver,
      shortcut: { register: () => true, unregister: vi.fn() },
      banner,
      now: () => Date.now(),
      recoveryPollIntervalMs: 250,
      recoveryTimeoutMs: 10_000,
    });

    await controller.trigger("banner");
    expect(banner.getSnapshot()).toMatchObject({
      visible: true,
      status: "stop-unconfirmed",
      label: "已撤权 · 未确认退出",
    });

    await vi.advanceTimersByTimeAsync(250);
    expect(banner.getSnapshot().status).toBe("stop-unconfirmed");

    await vi.advanceTimersByTimeAsync(250);
    expect(banner.getSnapshot()).toMatchObject({
      visible: true,
      status: "stopped",
      label: "已停止",
    });

    await vi.advanceTimersByTimeAsync(1500);
    expect(banner.getSnapshot().visible).toBe(false);
    vi.useRealTimers();
  });

  it("retains the original worker when checking delayed release, and names it on timeout", async () => {
    vi.useFakeTimers();
    const driver = makeFakeDriver();
    driver.emergencyStop = vi.fn(async () => { throw Error("desktop_release_unconfirmed"); });
    const banner = { isAlive: () => true, setStoppedConfirmed: vi.fn(), setStopManualRequired: vi.fn() };
    const onRecovered = vi.fn();
    const getDriver = vi.fn().mockReturnValueOnce(driver).mockReturnValue(null);
    const controller = new ComputerUseEmergencyStopController({
      gate: new ComputerUseLeaseGate({ enabled: true, inputEnabled: true }),
      getDriver, shortcut: { register: () => true, unregister: vi.fn() }, banner,
      recoveryTimeoutMs: 500, recoveryPollIntervalMs: 250, now: () => Date.now(), onRecovered,
    });
    try {
      expect((await controller.trigger("banner")).report).toMatchObject({
        processExited: false, processTreeReaped: false, remainingProcessName: "firefly-desktop-input.exe",
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(onRecovered).not.toHaveBeenCalled();
      expect(banner.setStopManualRequired).toHaveBeenCalledWith("firefly-desktop-input.exe");
      expect(driver.emergencyStop).toHaveBeenCalledTimes(3);
    } finally { await controller.dispose(); vi.useRealTimers(); }
  });

  it("does not probe a superseded desktop target or alter the new run's banner", async () => {
    vi.useFakeTimers();
    let current = true;
    const driver = { ...makeFakeDriver(), isCurrent: () => current };
    driver.emergencyStop = vi.fn().mockRejectedValueOnce(Error("desktop_release_unconfirmed"))
      .mockResolvedValue({ generation: 1, processExited: true, processTreeReaped: true });
    const banner = { isAlive: () => true, setStoppedConfirmed: vi.fn(), setStopManualRequired: vi.fn() };
    const controller = new ComputerUseEmergencyStopController({
      gate: new ComputerUseLeaseGate({ enabled: true, inputEnabled: true }),
      getDriver: () => driver, shortcut: { register: () => true, unregister: vi.fn() }, banner,
    });
    try {
      await controller.trigger("banner");
      current = false;
      await vi.advanceTimersByTimeAsync(500);
      expect(driver.emergencyStop).toHaveBeenCalledOnce();
      expect(banner.setStoppedConfirmed).toHaveBeenCalledOnce();
      expect(banner.setStopManualRequired).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])("ignores superseded in-flight recovery proof (reaped=%s)", async reaped => {
    vi.useFakeTimers();
    let current = true;
    let finish!: (report: StopReport) => void;
    const driver = { ...makeFakeDriver(), isCurrent: () => current };
    driver.emergencyStop = vi.fn().mockRejectedValueOnce(Error("desktop_release_unconfirmed"))
      .mockImplementationOnce(() => new Promise<StopReport>(resolve => { finish = resolve; }));
    const banner = { isAlive: () => true, setStoppedConfirmed: vi.fn(), setStopManualRequired: vi.fn() };
    const onRecovered = vi.fn();
    const controller = new ComputerUseEmergencyStopController({
      gate: new ComputerUseLeaseGate({ enabled: true, inputEnabled: true }),
      getDriver: () => driver, shortcut: { register: () => true, unregister: vi.fn() }, banner,
      recoveryTimeoutMs: 250, recoveryPollIntervalMs: 250, now: () => Date.now(), onRecovered,
    });
    try {
      await controller.trigger("banner");
      await vi.advanceTimersByTimeAsync(250);
      current = false;
      finish({ generation: 1, processExited: reaped, processTreeReaped: reaped });
      await vi.advanceTimersByTimeAsync(500);
      expect(driver.emergencyStop).toHaveBeenCalledTimes(2);
      expect(banner.setStoppedConfirmed).toHaveBeenCalledOnce();
      expect(banner.setStopManualRequired).not.toHaveBeenCalled();
      expect(onRecovered).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("drops late stop reports without swallowing the next run's emergency shortcut", async () => {
    let current = true;
    const oldDriver = { ...makeFakeDriver(), isCurrent: () => current };
    const nextDriver = makeFakeDriver();
    let finish!: (report: StopReport) => void;
    oldDriver.emergencyStop = vi.fn(() => new Promise<StopReport>(resolve => { finish = resolve; }));
    const banner = { isAlive: () => true, setStoppedConfirmed: vi.fn() };
    const controller = new ComputerUseEmergencyStopController({
      gate: new ComputerUseLeaseGate({ enabled: true, inputEnabled: true }),
      getDriver: () => current ? oldDriver : nextDriver,
      shortcut: { register: () => true, unregister: vi.fn() }, banner,
    });
    const old = controller.trigger("banner");
    current = false;
    const next = controller.trigger("shortcut");
    finish({ generation: 1, processExited: true, processTreeReaped: true });
    await Promise.all([old, next]);
    expect(nextDriver.emergencyStop).toHaveBeenCalledOnce();
    expect(banner.setStoppedConfirmed).toHaveBeenCalledOnce();
  });

  it("shows manual-stop hint naming the still-running process after recovery timeout", async () => {
    vi.useFakeTimers();
    const { createComputerUseBannerController } = await import("./stop-banner");
    const gate = new ComputerUseLeaseGate({ enabled: true, inputEnabled: true });
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    gate.acquireLease({ conversationId: "conv-1", runId: "run-1", source: "work", windowsSessionId: 1, target: TARGET });

    const driver = makeFakeDriver();
    driver.emergencyStop = vi.fn(async (): Promise<StopReport> => ({
      generation: 1,
      processExited: false,
      processTreeReaped: false,
      remainingProcessName: "cua-driver.exe",
    }));

    const win = {
      isDestroyed: () => false,
      isVisible: () => true,
      showInactive: vi.fn(),
      moveTop: vi.fn(),
      hide: vi.fn(),
      close: vi.fn(),
      webContents: { send: vi.fn() },
    } as unknown as import("electron").BrowserWindow;
    const banner = createComputerUseBannerController({
      createWindow: () => win,
      onTriggerStop: vi.fn(),
    });
    banner.show("acting");

    const controller = new ComputerUseEmergencyStopController({
      gate,
      getDriver: () => driver,
      shortcut: { register: () => true, unregister: vi.fn() },
      banner,
      now: () => Date.now(),
      recoveryPollIntervalMs: 250,
      recoveryTimeoutMs: 10_000,
    });

    await controller.trigger("banner");
    expect(banner.getSnapshot().status).toBe("stop-unconfirmed");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(banner.getSnapshot()).toMatchObject({
      visible: true,
      status: "stop-unconfirmed",
      remainingProcessName: "cua-driver.exe",
    });
    expect(banner.getSnapshot().manualStopHint).toContain("cua-driver.exe");
    expect(banner.getSnapshot().manualStopHint).toContain("手动结束");
    vi.useRealTimers();
  });

  it("registers stop shortcut only while a lease is active and consumes it without passing it on", async () => {
    const registeredHandlers = new Map<string, () => void>();
    const registerSpy = vi.fn((acc: string, cb: () => void) => {
      registeredHandlers.set(acc, cb);
      return true;
    });
    const unregisterSpy = vi.fn((acc: string) => {
      registeredHandlers.delete(acc);
    });
    const downstreamKeyListener = vi.fn();

    // Models Electron globalShortcut consumption: if an accelerator is registered, it consumes
    // the key event and does not propagate it to focused window / downstream listeners.
    const dispatchOsKey = (acc: string) => {
      const handler = registeredHandlers.get(acc);
      if (handler) {
        handler();
        return;
      }
      downstreamKeyListener(acc);
    };

    let controller!: ComputerUseEmergencyStopController;
    const gate = new ComputerUseLeaseGate({
      enabled: true,
      inputEnabled: true,
      onLeaseAcquired: () => controller.registerShortcut(),
      onLeaseEnded: () => controller.unregisterShortcut(),
    });
    const driver = makeFakeDriver();
    controller = new ComputerUseEmergencyStopController({
      gate,
      getDriver: () => driver,
      shortcut: { register: registerSpy, unregister: unregisterSpy },
    });

    // Before lease starts: shortcut is NOT registered; key passes through.
    expect(controller.isShortcutRegistered()).toBe(false);
    expect(registerSpy).not.toHaveBeenCalled();
    dispatchOsKey("Alt+Shift+X");
    expect(downstreamKeyListener).toHaveBeenCalledTimes(1);

    // Grant & acquire lease -> shortcut IS registered and consumes the keystroke.
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    const lease1 = gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-1",
      source: "work",
      windowsSessionId: 1,
      target: TARGET,
    });
    expect(lease1.ok).toBe(true);
    expect(controller.isShortcutRegistered()).toBe(true);
    expect(registerSpy).toHaveBeenCalledTimes(1);

    dispatchOsKey("Alt+Shift+X");
    // Consumed by globalShortcut -> downstream listener NOT called, emergency stop triggered, lease ended & shortcut unregistered.
    expect(downstreamKeyListener).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(driver.emergencyStop).toHaveBeenCalledTimes(1);
    });
    expect(controller.isShortcutRegistered()).toBe(false);
    expect(unregisterSpy).toHaveBeenCalledTimes(1);

    // Re-grant & acquire lease 2, then releaseLease normally -> shortcut unregistered on lease end.
    gate.recordUserApprovalGrant({
      conversationId: "conv-1",
      runId: "run-2",
      source: "code",
      approvedByUser: true,
      grantOrigin: "user-prompt",
    });
    const lease2 = gate.acquireLease({
      conversationId: "conv-1",
      runId: "run-2",
      source: "code",
      windowsSessionId: 1,
      target: TARGET,
    });
    expect(lease2.ok).toBe(true);
    expect(controller.isShortcutRegistered()).toBe(true);
    gate.releaseLease();
    expect(controller.isShortcutRegistered()).toBe(false);
    expect(unregisterSpy).toHaveBeenCalledTimes(2);

    // After lease ends, shortcut is no longer intercepted.
    dispatchOsKey("Alt+Shift+X");
    expect(downstreamKeyListener).toHaveBeenCalledTimes(2);
  });
});
