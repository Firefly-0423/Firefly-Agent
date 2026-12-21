import type { DesktopWindow } from "./desktop-action";

export interface ApprovalFocusRestoreResult {
  restored: boolean;
  reason:
    | "restored"
    | "no_snapshot"
    | "signal_aborted"
    | "invalidated"
    | "focus_lost_during_dialog"
    | "capture_failed"
    | "restore_failed"
    | "skipped";
}

export interface ApprovalFocusRestoreOptions {
  focusIntact?: boolean;
}

export interface ApprovalFocusSnapshot {
  readonly target: DesktopWindow;
  restore(
    expectedCurrentPid: number,
    signal: AbortSignal,
    isValid: () => boolean,
    options?: ApprovalFocusRestoreOptions,
  ): Promise<ApprovalFocusRestoreResult>;
}

export interface ApprovalFocusPorts {
  capture: (signal: AbortSignal) => Promise<DesktopWindow | null>;
  restore: (
    expectedCurrentPid: number,
    target: DesktopWindow,
    signal: AbortSignal,
  ) => Promise<boolean>;
}

export async function captureApprovalFocusSnapshot(
  ports: ApprovalFocusPorts,
  signal: AbortSignal,
  isValid: () => boolean,
): Promise<ApprovalFocusSnapshot | null> {
  if (signal.aborted || !isValid()) return null;
  let target: DesktopWindow | null;
  try {
    target = await ports.capture(signal);
  } catch {
    return null;
  }
  if (!target || signal.aborted || !isValid()) return null;
  const frozen = Object.freeze({ ...target });
  return {
    target: frozen,
    async restore(expectedCurrentPid, restoreSignal, stillValid, options) {
      if (restoreSignal.aborted) return { restored: false, reason: "signal_aborted" };
      if (!stillValid()) return { restored: false, reason: "invalidated" };
      if (options?.focusIntact === false) return { restored: false, reason: "focus_lost_during_dialog" };
      if (!Number.isSafeInteger(expectedCurrentPid) || expectedCurrentPid <= 0) {
        return { restored: false, reason: "skipped" };
      }
      try {
        const ok = await ports.restore(expectedCurrentPid, frozen, restoreSignal);
        if (!ok) return { restored: false, reason: "skipped" };
        return { restored: true, reason: "restored" };
      } catch {
        return { restored: false, reason: "restore_failed" };
      }
    },
  };
}

export async function restoreApprovalFocus(
  snapshot: ApprovalFocusSnapshot | null,
  expectedCurrentPid: number,
  signal: AbortSignal,
  isValid: () => boolean,
  options?: ApprovalFocusRestoreOptions,
): Promise<ApprovalFocusRestoreResult> {
  if (!snapshot) return { restored: false, reason: "no_snapshot" };
  return snapshot.restore(expectedCurrentPid, signal, isValid, options);
}
