import { expect, it, vi } from "vitest";
import {
  acquireCliHostSingleInstanceLock,
  CLI_HOST_LOCK_DATA,
  installSingleInstanceGuard,
  isCliHostSecondInstance,
} from "./single-instance";

it("registers activation only for the process that owns the instance lock", () => {
  for (const ownsLock of [true, false]) {
    const activate = vi.fn();
    const application = { on: vi.fn(), quit: vi.fn(), requestSingleInstanceLock: vi.fn(() => ownsLock) };
    expect(installSingleInstanceGuard(application, activate)).toBe(ownsLock);
    expect(application.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    if (ownsLock) {
      expect(application.quit).not.toHaveBeenCalled();
      expect(application.on).toHaveBeenCalledExactlyOnceWith("second-instance", activate);
      application.on.mock.calls[0][1]();
      expect(activate).toHaveBeenCalledTimes(1);
    } else {
      expect(application.quit).toHaveBeenCalledTimes(1);
      expect(application.on).not.toHaveBeenCalled();
    }
  }
});

it("acquires the CLI host single-instance lock with suppressFocus metadata", () => {
  const requestSingleInstanceLock = vi.fn(() => false);
  expect(acquireCliHostSingleInstanceLock({ requestSingleInstanceLock })).toBe(false);
  expect(requestSingleInstanceLock).toHaveBeenCalledExactlyOnceWith(CLI_HOST_LOCK_DATA);
});

it("identifies CLI host second-instance events from additionalData or argv while keeping ordinary desktop focus", () => {
  expect(isCliHostSecondInstance(["firefly.exe", "--firefly-cli-host"], undefined)).toBe(true);
  expect(isCliHostSecondInstance(["firefly.exe"], { fireflySurface: "cli-host" })).toBe(true);
  expect(isCliHostSecondInstance(["firefly.exe"], { suppressFocus: true })).toBe(true);
  expect(isCliHostSecondInstance(["firefly.exe"], {})).toBe(false);
  expect(isCliHostSecondInstance(undefined, undefined)).toBe(false);
});
