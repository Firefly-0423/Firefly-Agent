import { execFile } from "node:child_process";
import { buildMinimalHelperEnv } from "../../base/security/child-process-env";
import { promisify } from "node:util";
import type { ComputerUseActionKind, TargetWindowIdentity } from "./lease-gate";

const execFileAsync = promisify(execFile);

export type PasswordActionVariant = ComputerUseActionKind | "paste" | "doubleClick" | "rightClick";

export interface RawObservedControl {
  role: string;
  name: string;
  elementRef?: string;
  value?: string;
  isPassword?: boolean | "unknown";
  selfDrawn?: boolean;
}

export interface SanitizedObservedNode {
  role: string;
  name: string;
  elementRef?: string;
}

export interface PasswordObservationResult {
  nodes: SanitizedObservedNode[];
  /** Internal platform-only set of refs whose controls are password or unclassifiable. */
  blockedRefs: ReadonlySet<string>;
  redactedCount: number;
}

export interface FocusedControlState {
  isPassword: boolean | "unknown";
  role?: string;
  hwnd?: string;
}

export type FocusedControlProbe = (hwnd?: string) => FocusedControlState | Promise<FocusedControlState>;

export type PasswordFloorReason =
  | "password-control"
  | "unclassifiable-control"
  | "focused-password-control"
  | "focused-password-unknown";

export interface PasswordFloorDecision {
  blocked: boolean;
  reason?: PasswordFloorReason;
}

const INPUT_OR_ACTIVATION_ACTIONS = new Set<PasswordActionVariant>([
  "click",
  "doubleClick",
  "rightClick",
  "typeText",
  "paste",
  "pressKey",
  "scroll",
]);

function isControlSensitiveOrUnclassifiable(control: RawObservedControl): PasswordFloorReason | null {
  if (control.isPassword === true) {
    return "password-control";
  }
  if (control.selfDrawn === true) {
    return "unclassifiable-control";
  }
  if (control.isPassword === "unknown" || control.isPassword === undefined) {
    // Text/edit/input controls without an explicit IsPassword === false cannot be trusted.
    if (control.role === "Edit" || control.role === "Document" || control.role === "ComboBox" || control.selfDrawn !== false && control.role === "Custom") {
      return "unclassifiable-control";
    }
    if (control.isPassword === "unknown") {
      return "unclassifiable-control";
    }
  }
  return null;
}

/**
 * Sanitizes observed UI controls for the password hard floor (§4.2).
 * Strips values from all controls and strips elementRefs + sensitive names from password/unclassifiable controls.
 */
export function sanitizeObservationForPasswordFloor(controls: readonly RawObservedControl[]): PasswordObservationResult {
  const blockedRefs = new Set<string>();
  const nodes: SanitizedObservedNode[] = [];
  let redactedCount = 0;

  for (const control of controls) {
    const blockReason = isControlSensitiveOrUnclassifiable(control);
    if (blockReason) {
      redactedCount += 1;
      if (control.elementRef) {
        blockedRefs.add(control.elementRef);
      }
      nodes.push({
        role: blockReason === "password-control" ? "PasswordBox" : control.role,
        name: blockReason === "password-control" ? "" : control.name,
        // Never emit elementRef or value for password/unclassifiable controls.
      });
      continue;
    }

    // Never forward raw control `value` to observations.
    nodes.push({
      role: control.role,
      name: control.name,
      ...(control.elementRef !== undefined ? { elementRef: control.elementRef } : {}),
    });
  }

  return { nodes, blockedRefs, redactedCount };
}

/**
 * Evaluates whether an action targeting a control (or delivered to the focused control)
 * must be blocked by the password-box hard floor.
 */
export function evaluatePasswordFloor(params: {
  actionKind: PasswordActionVariant;
  targetElementRef?: string;
  observedControl?: RawObservedControl;
  blockedRefs?: ReadonlySet<string>;
  focusedControl: FocusedControlState;
}): PasswordFloorDecision {
  if (!INPUT_OR_ACTIVATION_ACTIONS.has(params.actionKind)) {
    return { blocked: false };
  }

  if (params.targetElementRef && params.blockedRefs?.has(params.targetElementRef)) {
    return { blocked: true, reason: "password-control" };
  }

  if (params.observedControl) {
    const observedReason = isControlSensitiveOrUnclassifiable(params.observedControl);
    if (observedReason) {
      return { blocked: true, reason: observedReason };
    }
  }

  if (params.focusedControl.isPassword === true) {
    return { blocked: true, reason: "focused-password-control" };
  }
  if (params.focusedControl.isPassword === "unknown") {
    return { blocked: true, reason: "focused-password-unknown" };
  }

  return { blocked: false };
}

/**
 * Creates a `recheckBeforeDelivery` callback compatible with `ComputerUseLeaseGate.dispatchAction`.
 * If a normal field turns into a password field after approval, the delivery-time check blocks dispatch.
 */
export function createPasswordFloorRecheck(params: {
  actionKind: PasswordActionVariant;
  targetElementRef?: string;
  observedControl?: RawObservedControl;
  blockedRefs?: ReadonlySet<string>;
  getLiveWindow: () => TargetWindowIdentity | null;
  isRunActive: () => boolean;
  getLiveFocusedControl: () => FocusedControlState;
}): () => { currentWindow: TargetWindowIdentity | null; isRunActive: boolean; hardFloorBlocked: boolean } {
  return () => {
    const decision = evaluatePasswordFloor({
      actionKind: params.actionKind,
      targetElementRef: params.targetElementRef,
      observedControl: params.observedControl,
      blockedRefs: params.blockedRefs,
      focusedControl: params.getLiveFocusedControl(),
    });
    return {
      currentWindow: params.getLiveWindow(),
      isRunActive: params.isRunActive(),
      hardFloorBlocked: decision.blocked,
    };
  };
}

/**
 * Queries Windows UI Automation `AutomationElement.FocusedElement.Current.IsPassword`.
 * Fail-closed: returns `{ isPassword: "unknown" }` on non-Windows or if UIA cannot classify the element.
 */
export async function probeFocusedControlWindows(): Promise<FocusedControlState> {
  if (process.platform !== "win32") {
    return { isPassword: "unknown" };
  }
  const script = [
    "Add-Type -AssemblyName UIAutomationClient;",
    "$el = [System.Windows.Automation.AutomationElement]::FocusedElement;",
    "if ($null -eq $el) { Write-Output 'UNKNOWN'; exit 0 }",
    "$c = $el.Current;",
    "$pw = $c.IsPassword;",
    "$ct = $c.ControlType.ProgrammaticName;",
    "Write-Output (\"$pw|$ct\")",
  ].join(" ");

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 3_000, windowsHide: true, env: buildMinimalHelperEnv() },
    );
    const line = stdout.trim();
    if (!line || line === "UNKNOWN") {
      return { isPassword: "unknown" };
    }
    const [pwRaw, role] = line.split("|");
    if (pwRaw === "True") return { isPassword: true, role };
    if (pwRaw === "False") return { isPassword: false, role };
    return { isPassword: "unknown", role };
  } catch {
    return { isPassword: "unknown" };
  }
}
