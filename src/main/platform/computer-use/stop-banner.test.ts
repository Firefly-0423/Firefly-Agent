import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../../shared/ipc-channels";
import { createComputerUseBannerController } from "./stop-banner";

function createFakeBannerWindow() {
  let visible = false;
  let destroyed = false;
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const win = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    showInactive: vi.fn(() => {
      visible = true;
    }),
    hide: vi.fn(() => {
      visible = false;
    }),
    moveTop: vi.fn(),
    close: vi.fn(() => {
      destroyed = true;
      visible = false;
    }),
    webContents: {
      send: vi.fn((channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      }),
    },
  };
  return { win: win as unknown as Electron.BrowserWindow, sent, destroy: () => { destroyed = true; } };
}

function createFakeIpcScope() {
  const handles = new Map<string, (...args: unknown[]) => unknown>();
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    scope: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => handles.set(channel, fn),
      on: (channel: string, fn: (...args: unknown[]) => void) => listeners.set(channel, fn),
    },
    handles,
    listeners,
  };
}

describe("createComputerUseBannerController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["observing", "观察中"],
    ["waiting-approval", "等待审批"],
    ["acting", "正在操作"],
    ["paused", "已暂停"],
    ["unknown-result", "结果未知"],
  ] as const)("transitions to %s (%s) and shows window via showInactive", (status, expectedLabel) => {
    const { win, sent } = createFakeBannerWindow();
    const banner = createComputerUseBannerController({
      createWindow: () => win,
      onTriggerStop: vi.fn(),
    });

    banner.show(status, "记事本");
    expect(banner.isAlive()).toBe(true);
    expect(banner.getSnapshot()).toMatchObject({
      visible: true,
      status,
      label: expectedLabel,
      appName: "记事本",
      stopPending: false,
    });
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.moveTop).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toEqual({
      channel: IPC.COMPUTER_USE_BANNER_STATE,
      payload: expect.objectContaining({ status, label: expectedLabel, visible: true }),
    });
  });

  it("shows the operating edge only for observation and input, including instant hide on stop", () => {
    const { win } = createFakeBannerWindow();
    const operatingEdge = { preload: vi.fn(), setVisible: vi.fn(), dispose: vi.fn() };
    const banner = createComputerUseBannerController({
      createWindow: () => win,
      onTriggerStop: vi.fn(),
      operatingEdge,
    });

    banner.show("waiting-approval");
    expect(operatingEdge.preload).toHaveBeenCalledOnce();
    expect(operatingEdge.setVisible).toHaveBeenLastCalledWith(false);
    banner.setStatus("observing");
    expect(operatingEdge.setVisible).toHaveBeenLastCalledWith(true);
    banner.setStatus("acting");
    expect(operatingEdge.setVisible).toHaveBeenLastCalledWith(true);
    banner.setStopping();
    expect(operatingEdge.setVisible).toHaveBeenLastCalledWith(false);
    banner.setStatus("paused");
    expect(operatingEdge.setVisible).toHaveBeenLastCalledWith(false);
    banner.setStatus("unknown-result");
    expect(operatingEdge.setVisible).toHaveBeenLastCalledWith(false);
    banner.show("acting");
    banner.hide();
    expect(operatingEdge.setVisible).toHaveBeenLastCalledWith(false);
    banner.dispose();
    expect(operatingEdge.dispose).toHaveBeenCalledTimes(1);
  });

  it("revokes first on stop click, shows 已停止 only after driver confirms, and auto-hides", async () => {
    vi.useFakeTimers();
    const { win } = createFakeBannerWindow();
    let resolveStop!: () => void;
    const onTriggerStop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = resolve;
        }),
    );

    const banner = createComputerUseBannerController({
      createWindow: () => win,
      onTriggerStop,
      autoHideDelayMs: 1500,
    });
    const ipc = createFakeIpcScope();
    banner.registerIpc(ipc.scope as unknown as Parameters<typeof banner.registerIpc>[0]);

    banner.show("acting");

    // User clicks 停止 via IPC
    ipc.listeners.get(IPC.COMPUTER_USE_BANNER_STOP)?.();
    expect(onTriggerStop).toHaveBeenCalledTimes(1);

    // Before driver confirms stop, status MUST NOT be 已停止 yet
    expect(banner.getSnapshot().status).toBe("acting");
    expect(banner.getSnapshot().stopPending).toBe(true);
    expect(banner.getSnapshot().visible).toBe(true);

    // Driver confirms no further dispatch
    banner.setStoppedConfirmed({ generation: 2, processExited: true, processTreeReaped: true });
    resolveStop();

    expect(banner.getSnapshot()).toMatchObject({
      visible: true,
      status: "stopped",
      label: "已停止",
      stopPending: false,
    });

    // Auto-hides after delay
    vi.advanceTimersByTime(1499);
    expect(banner.getSnapshot().visible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(banner.getSnapshot().visible).toBe(false);
    expect(win.hide).toHaveBeenCalledTimes(1);
  });

  it.each([
    { processExited: false, processTreeReaped: false },
    { processExited: true, processTreeReaped: false },
  ])("keeps the banner up as revoked-but-unconfirmed when the stop report is %o", (partial) => {
    vi.useFakeTimers();
    const { win } = createFakeBannerWindow();
    const banner = createComputerUseBannerController({ createWindow: () => win, onTriggerStop: vi.fn(), autoHideDelayMs: 1500 });
    banner.show("acting");
    banner.setStoppedConfirmed({ generation: 2, ...partial });
    expect(banner.getSnapshot()).toMatchObject({ visible: true, status: "stop-unconfirmed", label: "已撤权 · 未确认退出", stopPending: false });
    vi.advanceTimersByTime(10_000);
    expect(banner.getSnapshot().visible).toBe(true);
    expect(win.hide).not.toHaveBeenCalled();
  });

  it("reserves a taller window for unconfirmed exit without changing stop authority", () => {
    const { win } = createFakeBannerWindow();
    const positionWindow = vi.fn();
    const banner = createComputerUseBannerController({ createWindow: () => win, positionWindow, onTriggerStop: vi.fn() });
    banner.show("acting");
    expect(positionWindow).toHaveBeenLastCalledWith(win, false);
    banner.setStoppedConfirmed({ generation: 4, processExited: false, processTreeReaped: false });
    expect(positionWindow).toHaveBeenLastCalledWith(win, true);
    banner.setStopping();
    expect(positionWindow).toHaveBeenLastCalledWith(win, false);
    banner.setStoppedConfirmed({ generation: 4, processExited: true, processTreeReaped: true });
    expect(positionWindow).toHaveBeenLastCalledWith(win, false);
    banner.dispose();
  });

  it("returns current snapshot via IPC get-state", () => {
    const { win } = createFakeBannerWindow();
    const banner = createComputerUseBannerController({
      createWindow: () => win,
      onTriggerStop: vi.fn(),
    });
    const ipc = createFakeIpcScope();
    banner.registerIpc(ipc.scope as unknown as Parameters<typeof banner.registerIpc>[0]);

    banner.show("waiting-approval");
    const state = ipc.handles.get(IPC.COMPUTER_USE_BANNER_GET_STATE)?.();
    expect(state).toMatchObject({
      visible: true,
      status: "waiting-approval",
      label: "等待审批",
    });
  });

  it("displays manual stop hint naming the process and recovers to 已停止 + hide once confirmed", () => {
    vi.useFakeTimers();
    const { win } = createFakeBannerWindow();
    const banner = createComputerUseBannerController({
      createWindow: () => win,
      onTriggerStop: vi.fn(),
      autoHideDelayMs: 1500,
    });

    banner.show("acting");
    banner.setStoppedConfirmed({
      generation: 1,
      processExited: false,
      processTreeReaped: false,
      remainingProcessName: "cua-driver.exe",
    });
    expect(banner.getSnapshot()).toMatchObject({
      visible: true,
      status: "stop-unconfirmed",
      label: "已撤权 · 未确认退出",
      remainingProcessName: "cua-driver.exe",
    });

    banner.setStopManualRequired("cua-driver.exe");
    expect(banner.getSnapshot().manualStopHint).toContain("cua-driver.exe");

    banner.setStoppedConfirmed({ generation: 1, processExited: true, processTreeReaped: true });
    expect(banner.getSnapshot()).toMatchObject({
      visible: true,
      status: "stopped",
      label: "已停止",
    });
    expect(banner.getSnapshot().manualStopHint).toBeUndefined();

    vi.advanceTimersByTime(1500);
    expect(banner.getSnapshot().visible).toBe(false);
  });
});
