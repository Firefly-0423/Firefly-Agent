import type { BrowserWindow } from "electron";
import { IPC } from "../../../shared/ipc-channels";
import {
  COMPUTER_USE_BANNER_STATUS_LABELS,
  type ComputerUseBannerSnapshot,
  type ComputerUseBannerStatus,
} from "../../../shared/computer-use-banner-types";
import type { IpcScope } from "../../base/ipc/ipc-scope";
import type { StopReport } from "./driver";
import type { BannerStopHandle } from "./emergency-stop";

export interface ComputerUseBannerControllerDeps {
  createWindow(): BrowserWindow;
  positionWindow?(window: BrowserWindow, detailed: boolean): void;
  onTriggerStop: () => void | Promise<unknown>;
  operatingEdge?: { preload?(): void; setVisible(visible: boolean): void; dispose(): void };
  accelerator?: string;
  autoHideDelayMs?: number;
}

export interface ComputerUseBannerController extends BannerStopHandle {
  preload(): void;
  show(status: ComputerUseBannerStatus, appName?: string): void;
  setStatus(status: ComputerUseBannerStatus, appName?: string): void;
  hide(): void;
  getSnapshot(): ComputerUseBannerSnapshot;
  registerIpc(ipc: IpcScope): void;
  dispose(): void;
}

const DEFAULT_AUTO_HIDE_DELAY_MS = 1800;

export function createComputerUseBannerController(
  deps: ComputerUseBannerControllerDeps,
): ComputerUseBannerController {
  const autoHideDelayMs = deps.autoHideDelayMs ?? DEFAULT_AUTO_HIDE_DELAY_MS;
  let win: BrowserWindow | null = null;
  let autoHideTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  let snapshot: ComputerUseBannerSnapshot = {
    visible: false,
    status: "observing",
    label: COMPUTER_USE_BANNER_STATUS_LABELS.observing,
    stopPending: false,
    accelerator: deps.accelerator,
  };

  function clearAutoHideTimer(): void {
    if (autoHideTimer !== null) {
      clearTimeout(autoHideTimer);
      autoHideTimer = null;
    }
  }

  function ensureWindow(): BrowserWindow | null {
    if (disposed) return null;
    if (!win || win.isDestroyed()) {
      win = deps.createWindow();
      try { deps.operatingEdge?.preload?.(); } catch { /* Decoration cannot block stopping. */ }
    }
    return win;
  }

  function pushState(): void {
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send(IPC.COMPUTER_USE_BANNER_STATE, snapshot);
    } catch {
      // Window may be tearing down; Main state remains authoritative.
    }
  }

  function syncVisibility(): void {
    try {
      deps.operatingEdge?.setVisible(snapshot.visible && !snapshot.stopPending
        && (snapshot.status === "observing" || snapshot.status === "acting"));
    } catch {
      // A decoration failure must not prevent the stop banner or revoke path.
    }
    if (snapshot.visible) {
      const target = ensureWindow();
      if (!target) return;
      try {
        deps.positionWindow?.(target, snapshot.status === "stop-unconfirmed" && !snapshot.stopPending);
      } catch { /* Layout failure must not disable stopping. */ }
      if (!target.isVisible()) {
        target.showInactive();
      }
      try {
        target.moveTop();
      } catch {
        // Ignore if window is being destroyed.
      }
      pushState();
      return;
    }
    if (win && !win.isDestroyed() && win.isVisible()) {
      win.hide();
    }
    pushState();
  }

  function updateSnapshot(next: Partial<ComputerUseBannerSnapshot>): void {
    const status = next.status ?? snapshot.status;
    snapshot = {
      ...snapshot,
      ...next,
      status,
      label: COMPUTER_USE_BANNER_STATUS_LABELS[status],
    };
    syncVisibility();
  }

  function markStopping(): void {
    clearAutoHideTimer();
    if (!snapshot.visible) return;
    updateSnapshot({
      stopPending: true,
    });
  }

  return {
    preload(): void {
      ensureWindow();
    },

    isAlive(): boolean {
      if (disposed) return false;
      const target = ensureWindow();
      return Boolean(target && !target.isDestroyed());
    },

    show(status: ComputerUseBannerStatus, appName?: string): void {
      clearAutoHideTimer();
      updateSnapshot({
        visible: true,
        status,
        appName,
        stopPending: false,
        remainingProcessName: undefined,
        manualStopHint: undefined,
      });
    },

    setStatus(status: ComputerUseBannerStatus, appName?: string): void {
      clearAutoHideTimer();
      updateSnapshot({
        visible: true,
        status,
        appName: appName ?? snapshot.appName,
        stopPending: false,
        remainingProcessName: undefined,
        manualStopHint: undefined,
      });
    },

    setStopping: markStopping,

    setStoppedConfirmed(report: StopReport): void {
      clearAutoHideTimer();
      if (!report.processExited || !report.processTreeReaped) {
        // Dispatch is already revoked, but the user must not be told the driver is gone: keep it on screen.
        updateSnapshot({
          visible: true,
          status: "stop-unconfirmed",
          stopPending: false,
          remainingProcessName: report.remainingProcessName,
          manualStopHint: undefined,
        });
        return;
      }
      if (!snapshot.visible) {
        snapshot = {
          ...snapshot,
          status: "stopped",
          label: COMPUTER_USE_BANNER_STATUS_LABELS.stopped,
          stopPending: false,
          remainingProcessName: undefined,
          manualStopHint: undefined,
        };
        return;
      }
      updateSnapshot({
        visible: true,
        status: "stopped",
        stopPending: false,
        remainingProcessName: undefined,
        manualStopHint: undefined,
      });
      autoHideTimer = setTimeout(() => {
        autoHideTimer = null;
        if (!disposed) {
          updateSnapshot({ visible: false });
        }
      }, autoHideDelayMs);
    },

    setStopManualRequired(processName: string): void {
      clearAutoHideTimer();
      const targetName = processName.trim() || "cua-driver.exe";
      updateSnapshot({
        visible: true,
        status: "stop-unconfirmed",
        stopPending: false,
        remainingProcessName: targetName,
        manualStopHint: `进程 ${targetName} 仍在运行，可手动结束`,
      });
    },

    hide(): void {
      clearAutoHideTimer();
      updateSnapshot({ visible: false, stopPending: false });
    },

    getSnapshot(): ComputerUseBannerSnapshot {
      return { ...snapshot };
    },

    registerIpc(ipc: IpcScope): void {
      ipc.handle(IPC.COMPUTER_USE_BANNER_GET_STATE, () => ({ ...snapshot }));
      ipc.on(IPC.COMPUTER_USE_BANNER_STOP, () => {
        if (disposed) return;
        // Revoke first via Main emergency stop path; do NOT mark 已停止 until driver confirms.
        markStopping();
        void Promise.resolve(deps.onTriggerStop()).catch(() => undefined);
      });
    },

    dispose(): void {
      disposed = true;
      try {
        deps.operatingEdge?.dispose();
      } catch {
        // Continue to close the stop banner during shutdown.
      }
      clearAutoHideTimer();
      if (win && !win.isDestroyed()) {
        try {
          win.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
      win = null;
    },
  };
}
