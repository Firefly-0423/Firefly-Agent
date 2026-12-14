import { execFile } from "node:child_process";
import { buildMinimalHelperEnv } from "../../base/security/child-process-env";
import { promisify } from "node:util";
import type { ComputerUseLeaseGate, TargetWindowIdentity } from "./lease-gate";

const execFileAsync = promisify(execFile);

export type IntegrityLevel = "untrusted" | "low" | "medium" | "medium-plus" | "high" | "system" | "unknown";

const INTEGRITY_RANK: Record<IntegrityLevel, number> = {
  untrusted: 0,
  low: 1,
  medium: 2,
  "medium-plus": 3,
  high: 4,
  system: 5,
  unknown: Number.POSITIVE_INFINITY,
};

export interface InputDesktopState {
  desktopName: string | null;
  isAccessible: boolean;
}

export interface ElevationEnvironmentState {
  inputDesktop: InputDesktopState;
  driverIntegrity: IntegrityLevel;
  targetIntegrity: IntegrityLevel;
  uacPromptDetected?: boolean;
}

export type ElevationFloorReason =
  | "secure-desktop-active"
  | "desktop-unavailable"
  | "uac-prompt-detected"
  | "driver-integrity-unknown"
  | "target-integrity-unknown"
  | "target-elevated";

export interface ElevationFloorDecision {
  blocked: boolean;
  reason?: ElevationFloorReason;
}

/**
 * Evaluates whether the current input desktop or target integrity level violates the UAC/elevation hard floor (§4.2).
 * Fail-closed: any inaccessible/non-Default desktop, UAC prompt, unknown integrity, or target integrity > driver integrity is blocked.
 */
export function evaluateElevationFloor(env: ElevationEnvironmentState): ElevationFloorDecision {
  if (!env.inputDesktop.isAccessible || !env.inputDesktop.desktopName) {
    return { blocked: true, reason: "desktop-unavailable" };
  }
  if (env.inputDesktop.desktopName.toLowerCase() !== "default") {
    return { blocked: true, reason: "secure-desktop-active" };
  }
  if (env.uacPromptDetected) {
    return { blocked: true, reason: "uac-prompt-detected" };
  }
  if (env.driverIntegrity === "unknown") {
    return { blocked: true, reason: "driver-integrity-unknown" };
  }
  if (env.targetIntegrity === "unknown") {
    return { blocked: true, reason: "target-integrity-unknown" };
  }
  if (INTEGRITY_RANK[env.targetIntegrity] > INTEGRITY_RANK[env.driverIntegrity]) {
    return { blocked: true, reason: "target-elevated" };
  }
  return { blocked: false };
}

/**
 * Guards an `observe` call against UAC / secure desktop / elevated targets.
 * When blocked, revokes the active lease immediately so old lease & snapshots cannot be reused.
 */
export async function guardObserveWithElevationFloor<T>(
  gate: ComputerUseLeaseGate,
  env: ElevationEnvironmentState,
  observeFn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; reason: "hard-floor-blocked"; elevationReason: ElevationFloorReason }> {
  const decision = evaluateElevationFloor(env);
  if (decision.blocked) {
    gate.revoke("session-switch");
    return {
      ok: false,
      reason: "hard-floor-blocked",
      elevationReason: decision.reason!,
    };
  }
  const value = await observeFn();
  return { ok: true, value };
}

/**
 * Creates a `recheckBeforeDelivery` callback for `ComputerUseLeaseGate.dispatchAction`.
 * If a secure desktop or elevated target appears mid-lease, revokes the lease immediately and blocks delivery.
 */
export function createElevationFloorRecheck(params: {
  gate: ComputerUseLeaseGate;
  getLiveEnvironment: () => ElevationEnvironmentState;
  getLiveWindow: () => TargetWindowIdentity | null;
  isRunActive: () => boolean;
}): () => { currentWindow: TargetWindowIdentity | null; isRunActive: boolean; hardFloorBlocked: boolean } {
  return () => {
    const decision = evaluateElevationFloor(params.getLiveEnvironment());
    if (decision.blocked) {
      params.gate.revoke("session-switch");
    }
    return {
      currentWindow: params.getLiveWindow(),
      isRunActive: params.isRunActive(),
      hardFloorBlocked: decision.blocked,
    };
  };
}

export function mapWindowsIntegrityRid(rid: number): IntegrityLevel {
  if (rid < 0x1000) return "untrusted";
  if (rid < 0x2000) return "low";
  if (rid < 0x2100) return "medium";
  if (rid < 0x3000) return "medium-plus";
  if (rid < 0x4000) return "high";
  return "system";
}

/**
 * Probes the live Windows input desktop name (`Default` vs `Winlogon` / inaccessible)
 * and the current process integrity level (plus optional target PID integrity level).
 * Fail-closed on non-Windows or query failure.
 */
export async function probeWindowsElevationAndDesktop(targetPid?: number): Promise<ElevationEnvironmentState> {
  if (process.platform !== "win32") {
    return {
      inputDesktop: { desktopName: null, isAccessible: false },
      driverIntegrity: "unknown",
      targetIntegrity: "unknown",
    };
  }

  const cs = `
using System;
using System.Runtime.InteropServices;
public static class FireflyWinCheck {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, byte[] pvInfo, int nLength, out int lpnLengthNeeded);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")]
  public static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int len, out int retLen);
  [DllImport("advapi32.dll")]
  public static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
  [DllImport("advapi32.dll")]
  public static extern IntPtr GetSidSubAuthority(IntPtr sid, uint subAuth);

  public static string GetInputDesktopName() {
    IntPtr hDesk = OpenInputDesktop(0, false, 0x0001);
    if (hDesk == IntPtr.Zero) return "INACCESSIBLE";
    try {
      byte[] buf = new byte[256];
      int needed;
      if (!GetUserObjectInformationW(hDesk, 2, buf, buf.Length, out needed)) return "INACCESSIBLE";
      return System.Text.Encoding.Unicode.GetString(buf, 0, Math.Max(0, needed - 2));
    } finally {
      CloseDesktop(hDesk);
    }
  }

  public static int GetIntegrityRid(int pid) {
    IntPtr proc = pid <= 0 ? GetCurrentProcess() : OpenProcess(0x1000, false, pid);
    if (proc == IntPtr.Zero) return -1;
    IntPtr tok = IntPtr.Zero;
    try {
      if (!OpenProcessToken(proc, 0x0008, out tok)) return -1;
      int len = 0;
      GetTokenInformation(tok, 25, IntPtr.Zero, 0, out len);
      if (len <= 0) return -1;
      IntPtr buf = Marshal.AllocHGlobal(len);
      try {
        if (!GetTokenInformation(tok, 25, buf, len, out len)) return -1;
        IntPtr sid = Marshal.ReadIntPtr(buf);
        byte count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
        if (count == 0) return -1;
        return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    } finally {
      if (tok != IntPtr.Zero) CloseHandle(tok);
      if (pid > 0) CloseHandle(proc);
    }
  }
}
`;

  const pidArg = targetPid && targetPid > 0 ? targetPid : 0;
  const script = [
    `Add-Type -TypeDefinition @'\n${cs}\n'@;`,
    "$d = [FireflyWinCheck]::GetInputDesktopName();",
    "$drv = [FireflyWinCheck]::GetIntegrityRid(0);",
    `$tgt = [FireflyWinCheck]::GetIntegrityRid(${pidArg});`,
    "Write-Output (\"$d|$drv|$tgt\")",
  ].join(" ");

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 5_000, windowsHide: true, env: buildMinimalHelperEnv() },
    );
    const [deskRaw, drvRaw, tgtRaw] = stdout.trim().split("|");
    const isAccessible = Boolean(deskRaw && deskRaw !== "INACCESSIBLE");
    const drvNum = Number(drvRaw);
    const tgtNum = Number(tgtRaw);
    return {
      inputDesktop: {
        desktopName: isAccessible ? deskRaw : null,
        isAccessible,
      },
      driverIntegrity: Number.isFinite(drvNum) && drvNum >= 0 ? mapWindowsIntegrityRid(drvNum) : "unknown",
      targetIntegrity: Number.isFinite(tgtNum) && tgtNum >= 0 ? mapWindowsIntegrityRid(tgtNum) : "unknown",
    };
  } catch {
    return {
      inputDesktop: { desktopName: null, isAccessible: false },
      driverIntegrity: "unknown",
      targetIntegrity: "unknown",
    };
  }
}
