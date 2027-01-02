import { CLI_HOST_FLAG } from "../../../shared/cli-host-protocol";

export type SecondInstanceListener = (
  event?: unknown,
  commandLine?: readonly string[],
  workingDirectory?: string,
  additionalData?: unknown,
) => void;

export type SingleInstanceApp = {
  on(event: "second-instance", listener: SecondInstanceListener): void;
  quit(): void;
  requestSingleInstanceLock(additionalData?: Record<string, unknown>): boolean;
};

export const CLI_HOST_LOCK_DATA: Readonly<{ fireflySurface: "cli-host"; suppressFocus: true }> = Object.freeze({
  fireflySurface: "cli-host",
  suppressFocus: true,
});

/**
 * 判断二次启动事件是否来自无窗口 CLI 宿主。
 * 桌面主实例收到该事件时必须静默忽略，绝不把桌面窗口弹到前台。
 */
export function isCliHostSecondInstance(
  commandLine?: readonly string[],
  additionalData?: unknown,
): boolean {
  if (additionalData && typeof additionalData === "object") {
    const record = additionalData as { fireflySurface?: unknown; suppressFocus?: unknown };
    if (record.suppressFocus === true || record.fireflySurface === "cli-host") return true;
  }
  if (Array.isArray(commandLine)) {
    return commandLine.some((arg) => arg === CLI_HOST_FLAG || (typeof arg === "string" && arg.startsWith(`${CLI_HOST_FLAG}=`)));
  }
  return false;
}

/**
 * 重复启动时唤醒已在运行的实例，避免多开 Electron 进程；
 * 具体聚焦哪个窗口由调用方决定。拿到锁返回 true。
 */
export const installSingleInstanceGuard = (
  app: SingleInstanceApp,
  focusExistingWindow: SecondInstanceListener,
): boolean => {
  if (app.requestSingleInstanceLock()) {
    app.on("second-instance", focusExistingWindow);
    return true;
  }
  app.quit();
  return false;
};

/**
 * CLI 宿主抢占同一 profile 的单写者锁。
 * 附带 suppressFocus 标记，避免桌面实例已在运行时将其唤醒到前台；
 * 拿不到锁返回 false，由调用方明确向协议输出 CLI_HOST_PROFILE_BUSY 并退出。
 */
export const acquireCliHostSingleInstanceLock = (
  app: Pick<SingleInstanceApp, "requestSingleInstanceLock">,
): boolean => app.requestSingleInstanceLock({ ...CLI_HOST_LOCK_DATA });
