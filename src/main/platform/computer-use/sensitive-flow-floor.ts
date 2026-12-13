import path from "node:path";
import type { TargetWindowIdentity } from "./lease-gate";

export type AllowListedV1AppId = "notepad" | "calculator" | "explorer";

export type SensitiveFlowKind = "standard" | "captcha" | "otp" | "payment" | "unknown";

export interface VerifiedAppIdentity {
  appId?: string;
  executablePath?: string;
  packageFamilyName?: string;
  /** Must be true from Main's binary/package verification; never inferred from window title or model output. */
  identityVerified: boolean;
}

export interface SensitiveFlowSurfaceState {
  app: VerifiedAppIdentity;
  surfaceFlow: SensitiveFlowKind;
  classificationReliable: boolean;
  embeddedUnverifiedDialog?: boolean;
}

export interface RawFlowControl {
  role: string;
  name: string;
  elementRef?: string;
  value?: string;
  imagePayload?: string;
  controlFlow?: SensitiveFlowKind;
  classificationReliable?: boolean;
  selfDrawn?: boolean;
}

export interface SanitizedFlowNode {
  role: string;
  name: string;
  elementRef?: string;
}

export interface SensitiveFlowObservationResult {
  allowed: boolean;
  handOffToUser: boolean;
  reason?: SensitiveFlowFloorReason;
  nodes: SanitizedFlowNode[];
  blockedRefs: ReadonlySet<string>;
}

export type SensitiveFlowFloorReason =
  | "app-not-allowlisted"
  | "app-identity-unverified"
  | "embedded-unverified-dialog"
  | "unclassifiable-region"
  | "captcha-detected"
  | "otp-detected"
  | "payment-detected";

export interface SensitiveFlowDecision {
  blocked: boolean;
  handOffToUser: boolean;
  canApproveOrContinue: boolean;
  reason?: SensitiveFlowFloorReason;
}

const V1_ALLOWLIST_APPS = new Set<AllowListedV1AppId>(["notepad", "calculator", "explorer"]);

const V1_VERIFIED_EXECUTABLES: Record<AllowListedV1AppId, readonly string[]> = {
  notepad: ["notepad.exe"],
  calculator: ["calculatorapp.exe", "calc.exe"],
  explorer: ["explorer.exe"],
};

const V1_VERIFIED_PACKAGES: Record<AllowListedV1AppId, readonly string[]> = {
  notepad: ["Microsoft.WindowsNotepad_8wekyb3d8bbwe"],
  calculator: ["Microsoft.WindowsCalculator_8wekyb3d8bbwe"],
  explorer: [],
};

function isUnderWindowsDirectory(executablePath: string): boolean {
  const systemRoot = path.win32.resolve(process.env.SystemRoot || "C:\Windows").toLowerCase();
  const dir = path.win32.dirname(path.win32.resolve(executablePath)).toLowerCase();
  return dir === systemRoot || dir === path.win32.join(systemRoot, "system32");
}

/**
 * Verifies whether an app belongs to the v1 allow-list (Notepad, Calculator, Explorer)
 * using verified executable/package identity only — never window titles or model output.
 */
export function verifyAllowListedV1App(app: VerifiedAppIdentity): { ok: true; appId: AllowListedV1AppId } | { ok: false; reason: SensitiveFlowFloorReason } {
  if (!app.identityVerified) {
    return { ok: false, reason: "app-identity-unverified" };
  }
  const candidateId = app.appId?.toLowerCase() as AllowListedV1AppId | undefined;
  if (!candidateId || !V1_ALLOWLIST_APPS.has(candidateId)) {
    return { ok: false, reason: "app-not-allowlisted" };
  }

  const exeName = app.executablePath ? path.win32.basename(app.executablePath).toLowerCase() : "";
  const pkg = app.packageFamilyName ?? "";
  // A copy named notepad.exe in a user folder is not Notepad: unpackaged apps count only
  // from the Windows directory itself; packaged ones are matched by package family.
  const exeMatch = exeName !== ""
    && V1_VERIFIED_EXECUTABLES[candidateId].includes(exeName)
    && isUnderWindowsDirectory(app.executablePath ?? "");
  const pkgMatch = pkg !== "" && V1_VERIFIED_PACKAGES[candidateId].includes(pkg);
  if (!exeMatch && !pkgMatch) {
    return { ok: false, reason: "app-identity-unverified" };
  }

  return { ok: true, appId: candidateId };
}

function mapFlowToReason(flow: SensitiveFlowKind): SensitiveFlowFloorReason {
  switch (flow) {
    case "captcha":
      return "captcha-detected";
    case "otp":
      return "otp-detected";
    case "payment":
      return "payment-detected";
    default:
      return "unclassifiable-region";
  }
}

/**
 * Evaluates the captcha and payment hard floor (§4.2, §5.1).
 * Anything that cannot be classified reliably or is outside verified v1 apps is blocked and handed to the user.
 */
export function evaluateSensitiveFlowFloor(params: {
  surface: SensitiveFlowSurfaceState;
  targetControl?: RawFlowControl;
  targetElementRef?: string;
  blockedRefs?: ReadonlySet<string>;
}): SensitiveFlowDecision {
  const appCheck = verifyAllowListedV1App(params.surface.app);
  if (!appCheck.ok) {
    return {
      blocked: true,
      handOffToUser: true,
      canApproveOrContinue: false,
      reason: appCheck.reason,
    };
  }

  if (params.surface.embeddedUnverifiedDialog) {
    return {
      blocked: true,
      handOffToUser: true,
      canApproveOrContinue: false,
      reason: "embedded-unverified-dialog",
    };
  }

  if (!params.surface.classificationReliable) {
    return {
      blocked: true,
      handOffToUser: true,
      canApproveOrContinue: false,
      reason: "unclassifiable-region",
    };
  }

  if (params.surface.surfaceFlow !== "standard") {
    return {
      blocked: true,
      handOffToUser: true,
      canApproveOrContinue: false,
      reason: mapFlowToReason(params.surface.surfaceFlow),
    };
  }

  if (params.targetElementRef && params.blockedRefs?.has(params.targetElementRef)) {
    return {
      blocked: true,
      handOffToUser: true,
      canApproveOrContinue: false,
      reason: "unclassifiable-region",
    };
  }

  if (params.targetControl) {
    if (params.targetControl.selfDrawn || params.targetControl.classificationReliable === false) {
      return {
        blocked: true,
        handOffToUser: true,
        canApproveOrContinue: false,
        reason: "unclassifiable-region",
      };
    }
    const flow = params.targetControl.controlFlow ?? "standard";
    if (flow !== "standard") {
      return {
        blocked: true,
        handOffToUser: true,
        canApproveOrContinue: false,
        reason: mapFlowToReason(flow),
      };
    }
  }

  return {
    blocked: false,
    handOffToUser: false,
    canApproveOrContinue: true,
  };
}

/**
 * Sanitizes observed controls for captcha, OTP, payment, and unclassifiable regions.
 * Drops all sensitive text, values, image payloads, and elementRefs when blocked.
 */
export function sanitizeObservationForSensitiveFlow(
  surface: SensitiveFlowSurfaceState,
  controls: readonly RawFlowControl[],
): SensitiveFlowObservationResult {
  const surfaceDecision = evaluateSensitiveFlowFloor({ surface });
  const blockedRefs = new Set<string>();

  if (surfaceDecision.blocked) {
    for (const control of controls) {
      if (control.elementRef) blockedRefs.add(control.elementRef);
    }
    return {
      allowed: false,
      handOffToUser: true,
      reason: surfaceDecision.reason,
      nodes: [],
      blockedRefs,
    };
  }

  const nodes: SanitizedFlowNode[] = [];
  for (const control of controls) {
    const flow = control.controlFlow ?? "standard";
    const unreliable = control.selfDrawn === true || control.classificationReliable === false;
    if (flow !== "standard" || unreliable) {
      if (control.elementRef) blockedRefs.add(control.elementRef);
      nodes.push({
        role: flow === "standard" ? "UnknownRegion" : `Blocked:${flow}`,
        name: "",
      });
      continue;
    }

    nodes.push({
      role: control.role,
      name: control.name,
      ...(control.elementRef !== undefined ? { elementRef: control.elementRef } : {}),
    });
  }

  return {
    allowed: true,
    handOffToUser: false,
    nodes,
    blockedRefs,
  };
}

/**
 * Creates a `recheckBeforeDelivery` callback compatible with `ComputerUseLeaseGate.dispatchAction`.
 * Catches post-approval navigation into payment/captcha/unknown surfaces or window replacement.
 */
export function createSensitiveFlowRecheck(params: {
  getLiveSurface: () => SensitiveFlowSurfaceState;
  getLiveTargetControl?: () => RawFlowControl | undefined;
  targetElementRef?: string;
  blockedRefs?: ReadonlySet<string>;
  getLiveWindow: () => TargetWindowIdentity | null;
  isRunActive: () => boolean;
}): () => { currentWindow: TargetWindowIdentity | null; isRunActive: boolean; hardFloorBlocked: boolean } {
  return () => {
    const decision = evaluateSensitiveFlowFloor({
      surface: params.getLiveSurface(),
      targetControl: params.getLiveTargetControl?.(),
      targetElementRef: params.targetElementRef,
      blockedRefs: params.blockedRefs,
    });
    return {
      currentWindow: params.getLiveWindow(),
      isRunActive: params.isRunActive(),
      hardFloorBlocked: decision.blocked,
    };
  };
}
