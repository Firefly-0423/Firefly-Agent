import { execFile } from "node:child_process";
import path from "node:path";
import type { TargetWindowIdentity } from "./lease-gate";
import type { AllowListedV1AppId, VerifiedAppIdentity } from "./sensitive-flow-floor";
import { resolveTakeoverListenerPath } from "./takeover-listener";

export type VerifiedForegroundTarget = TargetWindowIdentity & {
  appId: AllowListedV1AppId;
  verifiedAppId: AllowListedV1AppId;
  verifiedApp: VerifiedAppIdentity;
};

function positiveDword(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

function localPath(value: unknown): value is string {
  return typeof value === "string" && /^[a-z]:\\[^:\x00-\x1f/]+$/i.test(value)
    && !value.includes("\ufffd") && path.win32.normalize(value) === value;
}

// Private: evidence must come directly from the fixed native probe, never tool arguments.
// Compare against GetSystemWindowsDirectoryW, not SystemRoot or a guessed installation path.
function decode(data: unknown): VerifiedForegroundTarget | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { hwnd, pid, processStartTime, windowsSessionId, executablePath, windowsDirectory, packageFamilyName } =
    data as Record<string, unknown>;
  if (typeof hwnd !== "string" || !/^[1-9]\d{0,9}$/.test(hwnd) || !positiveDword(Number(hwnd))
    || !positiveDword(pid) || !positiveDword(windowsSessionId)
    || typeof processStartTime !== "number" || !Number.isSafeInteger(processStartTime) || processStartTime <= 0
    || !localPath(executablePath) || !localPath(windowsDirectory)) return null;

  const { calculatorChild: raw, calculatorImage } = data as Record<string, unknown>;
  if (Object.keys(data).length === 9 && raw && typeof raw === "object" && !Array.isArray(raw)) {
    const child = raw as Record<string, unknown>;
    const appId = "calculator" as const;
    const family = "Microsoft.WindowsCalculator_8wekyb3d8bbwe";
    if (Object.keys(child).length !== 4 || typeof child.hwnd !== "string" || !/^[1-9]\d{0,9}$/.test(child.hwnd)
      || !positiveDword(Number(child.hwnd)) || child.hwnd === hwnd || !positiveDword(child.pid) || child.pid === pid
      || typeof child.processStartTime !== "number" || !Number.isSafeInteger(child.processStartTime)
      || child.processStartTime <= 0 || child.windowsSessionId !== windowsSessionId || packageFamilyName !== null
      || executablePath.toLowerCase() !== path.win32.join(windowsDirectory, "system32", "applicationframehost.exe").toLowerCase()
      || !localPath(calculatorImage) || path.win32.basename(calculatorImage).toLowerCase() !== "calculatorapp.exe"
      || path.win32.basename(path.win32.dirname(calculatorImage)) !== "Microsoft.WindowsCalculator_11.2607.0.0_x64__8wekyb3d8bbwe") return null;
    const calculatorChild = Object.freeze({ hwnd: child.hwnd, pid: child.pid, processStartTime: child.processStartTime, windowsSessionId });
    const verifiedApp = Object.freeze({ appId, executablePath: calculatorImage, packageFamilyName: family, identityVerified: true });
    return Object.freeze({ hwnd, pid, processStartTime, windowsSessionId, appId, verifiedAppId: appId, verifiedApp, calculatorChild });
  }
  if (Object.keys(data).length !== 7) return null;
  const name = path.win32.basename(executablePath).toLowerCase();
  let appId: AllowListedV1AppId;
  if (name === "notepad.exe") appId = "notepad";
  else if (name === "calculatorapp.exe" || name === "calc.exe") appId = "calculator";
  else return null;

  if (packageFamilyName === null) {
    const dir = path.win32.dirname(executablePath).toLowerCase();
    const root = windowsDirectory.toLowerCase();
    if (dir !== root && dir !== path.win32.join(root, "system32")) return null;
  } else {
    const family = appId === "notepad" ? "Microsoft.WindowsNotepad_8wekyb3d8bbwe" : "Microsoft.WindowsCalculator_8wekyb3d8bbwe";
    if (packageFamilyName !== family) return null;
  }
  const verifiedApp = Object.freeze({
    appId, executablePath, identityVerified: true,
    ...(typeof packageFamilyName === "string" ? { packageFamilyName } : {}),
  });
  return Object.freeze({ hwnd, pid, processStartTime, windowsSessionId, appId, verifiedAppId: appId, verifiedApp });
}

// This is only a transient window-manager observation. It cannot attest the UI surface
// or be used as a grant. The caller must not synthesize sensitive-flow proof from it.
export interface ForegroundWindowEvidence {
  readonly kind: "window-state-only-v1";
  readonly target: VerifiedForegroundTarget;
}

type ProbeCommand = "--foreground-identity" | "--foreground-window-evidence";

async function readNativeForeground(command: ProbeCommand): Promise<unknown> {
  try {
    const root = process.resourcesPath;
    if (process.platform !== "win32" || !localPath(root)) return null;
    const helper = resolveTakeoverListenerPath({ resourcesDirectory: root });
    if (!helper) return null;
    const raw = await new Promise<string>((resolve) => {
      execFile(helper, [command], {
        windowsHide: true, shell: false, timeout: 2500, maxBuffer: 256 * 1024, encoding: "utf8",
        cwd: path.win32.dirname(helper),
      }, (error, stdout, stderr) => resolve(error || stderr ? "" : stdout));
    });
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// Main only. Point-in-time evidence, not a grant. Re-sample after approval and before delivery.
// Do not log helper output or forward native identities into tool results.
export async function readForegroundTarget(): Promise<VerifiedForegroundTarget | null> {
  return decode(await readNativeForeground("--foreground-identity"));
}

export async function readForegroundWindowEvidence(): Promise<ForegroundWindowEvidence | null> {
  const data = await readNativeForeground("--foreground-window-evidence");
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { windowEvidence, ...identity } = data as Record<string, unknown>;
  if (windowEvidence !== "window-state-only-v1") return null;
  const target = decode(identity);
  return target ? Object.freeze({ kind: "window-state-only-v1", target }) : null;
}
