import { randomUUID } from "node:crypto";
import type { DispatchPermit, DriverReason, DriverResult } from "./driver";

export type TrustedRunSource = "work" | "code";
export type ForbiddenRunSource = "scheduler" | "plugin-background" | "channels" | "chat" | "partner-subrun";
export type RunSourceKind = TrustedRunSource | ForbiddenRunSource;

export type ComputerUseActionKind = "click" | "typeText" | "pressKey" | "scroll" | "launch" | "focus";
export type ApprovalMode = "per-step" | "task" | "allowlist-auto";

export interface TargetWindowIdentity {
  hwnd: string;
  pid: number;
  processStartTime: number;
  windowsSessionId: number;
  appId?: string;
  executablePath?: string;
  packageFamilyName?: string;
}

export interface LeaseBinding {
  leaseId: string;
  conversationId: string;
  runId: string;
  source: TrustedRunSource;
  windowsSessionId: number;
  target: TargetWindowIdentity;
  generation: number;
  issuedAt: number;
  expiresAt: number;
}

export interface ApprovalCoverage {
  mode: ApprovalMode;
  approved: boolean;
  generation: number;
  snapshotId: string;
  actionKind: ComputerUseActionKind;
  targetWindow: TargetWindowIdentity;
  expiresAt?: number;
}

export type GateRevocationReason =
  | "run-cancelled"
  | "owner-window-gone"
  | "lock-screen"
  | "session-switch"
  | "driver-error"
  | "app-quit"
  | "settings-tightened"
  | "emergency-stop"
  | "expired"
  | "target-changed";

export type GateRefusalReason =
  | "feature-disabled"
  | "input-disabled"
  | "untrusted-source"
  | "lease-already-active"
  | "no-active-lease"
  | "run-inactive"
  | "lease-expired"
  | "stale-generation"
  | "session-mismatch"
  | "window-mismatch"
  | "pid-start-time-mismatch"
  | "snapshot-mismatch"
  | "hard-floor-blocked"
  | "approval-required"
  | "approval-mismatch"
  | "permit-invalid"
  | "permit-already-used"
  | "driver-busy"
  | "revoked";

export interface AcquireLeaseInput {
  conversationId: string;
  runId: string;
  source: RunSourceKind;
  windowsSessionId: number;
  target: TargetWindowIdentity;
  ttlMs?: number;
}

export type AcquireLeaseResult =
  | { ok: true; lease: LeaseBinding }
  | { ok: false; reason: GateRefusalReason };

export interface DispatchGateRequest {
  conversationId: string;
  runId: string;
  source: RunSourceKind;
  windowsSessionId: number;
  currentWindow: TargetWindowIdentity | null;
  snapshotId: string;
  actionKind: ComputerUseActionKind;
  approval: ApprovalCoverage | null;
  permit: DispatchPermit;
  hardFloorBlocked?: boolean;
  isRunActive?: () => boolean;
  recheckBeforeDelivery?: () => {
    currentWindow: TargetWindowIdentity | null;
    isRunActive: boolean;
    hardFloorBlocked?: boolean;
  };
}

export type GateDispatchResult<T = void> =
  | { ok: true; result: DriverResult<T> }
  | { ok: false; reason: GateRefusalReason; discardedLateResult?: boolean; driverReason?: DriverReason };

export interface LeaseGateOptions {
  /** Master switch for computer-use; defaults to false. */
  enabled?: boolean;
  /** C1 keeps input disabled by default until C2 UIA detectors & takeover listener are ready. */
  inputEnabled?: boolean;
  /** Default lease TTL in ms (defaults to 5 minutes). */
  defaultTtlMs?: number;
  now?: () => number;
  /** Stop shortcut registered, stop banner alive, driver under process-tree supervision; false keeps input closed. */
  inputPreconditions?: () => boolean;
  onRevoked?: (reason: GateRevocationReason, generation: number) => void;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const TRUSTED_SOURCES = new Set<RunSourceKind>(["work", "code"]);

export function isTrustedRunSource(source: RunSourceKind): source is TrustedRunSource {
  return TRUSTED_SOURCES.has(source);
}

function sameWindowIdentity(a: TargetWindowIdentity, b: TargetWindowIdentity): GateRefusalReason | null {
  if (a.windowsSessionId !== b.windowsSessionId) return "session-mismatch";
  if (a.hwnd !== b.hwnd) return "window-mismatch";
  if (a.pid !== b.pid || a.processStartTime !== b.processStartTime) return "pid-start-time-mismatch";
  return null;
}

/**
 * Main-process lease and dispatch gate enforcing §4.1 and §5.2.
 * One active lease per Windows session; single-use permits; synchronous revocation.
 */
export class ComputerUseLeaseGate {
  private enabled: boolean;
  private inputEnabled: boolean;
  private readonly defaultTtlMs: number;
  private readonly now: () => number;
  private readonly inputPreconditions: () => boolean;
  private readonly onRevoked?: (reason: GateRevocationReason, generation: number) => void;

  private generation = 1;
  private activeLease: LeaseBinding | null = null;
  private activeSnapshotId: string | null = null;
  private readonly usedPermits = new Set<string>();
  /** Only permits this gate minted can be consumed; a caller cannot make one up from the readable generation. */
  private readonly issuedPermits = new Set<string>();
  private inFlight = false;
  private lastRevocationReason: GateRevocationReason | null = null;

  constructor(options: LeaseGateOptions = {}) {
    this.enabled = options.enabled ?? false;
    this.inputEnabled = options.inputEnabled ?? false;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.inputPreconditions = options.inputPreconditions ?? (() => true);
    this.onRevoked = options.onRevoked;
  }

  getGeneration(): number {
    return this.generation;
  }

  getActiveLease(): LeaseBinding | null {
    return this.activeLease ? structuredClone(this.activeLease) : null;
  }

  getLastRevocationReason(): GateRevocationReason | null {
    return this.lastRevocationReason;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isInputEnabled(): boolean {
    return this.inputEnabled;
  }

  /**
   * Tightening settings (disabling feature or input) immediately revokes any active lease.
   */
  updateSettings(next: { enabled?: boolean; inputEnabled?: boolean }): void {
    const tightened =
      (next.enabled === false && this.enabled) ||
      (next.inputEnabled === false && this.inputEnabled);
    if (next.enabled !== undefined) this.enabled = next.enabled;
    if (next.inputEnabled !== undefined) this.inputEnabled = next.inputEnabled;
    if (tightened) {
      this.revoke("settings-tightened");
    }
  }

  acquireLease(input: AcquireLeaseInput): AcquireLeaseResult {
    if (!this.enabled) {
      return { ok: false, reason: "feature-disabled" };
    }
    if (!isTrustedRunSource(input.source)) {
      return { ok: false, reason: "untrusted-source" };
    }
    if (!input.conversationId.trim() || !input.runId.trim()) {
      return { ok: false, reason: "run-inactive" };
    }
    if (!input.target.hwnd.trim() || input.target.pid <= 0 || input.target.processStartTime <= 0) {
      return { ok: false, reason: "window-mismatch" };
    }
    if (input.target.windowsSessionId !== input.windowsSessionId) {
      return { ok: false, reason: "session-mismatch" };
    }
    const ts = this.now();
    if (this.activeLease) {
      if (ts >= this.activeLease.expiresAt) {
        this.revoke("expired");
      } else {
        return { ok: false, reason: "lease-already-active" };
      }
    }

    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    if (ttlMs <= 0) {
      return { ok: false, reason: "lease-expired" };
    }

    this.generation += 1;
    this.lastRevocationReason = null;
    this.activeSnapshotId = null;
    this.usedPermits.clear();
    this.issuedPermits.clear();

    const lease: LeaseBinding = {
      leaseId: randomUUID(),
      conversationId: input.conversationId,
      runId: input.runId,
      source: input.source,
      windowsSessionId: input.windowsSessionId,
      target: structuredClone(input.target),
      generation: this.generation,
      issuedAt: ts,
      expiresAt: ts + ttlMs,
    };
    this.activeLease = lease;
    return { ok: true, lease: structuredClone(lease) };
  }

  bindSnapshot(snapshotId: string, generation: number): boolean {
    if (!this.activeLease || generation !== this.generation || !snapshotId.trim()) {
      return false;
    }
    this.activeSnapshotId = snapshotId;
    return true;
  }

  mintPermit(): DispatchPermit | null {
    if (!this.activeLease) return null;
    const permit = { id: randomUUID(), generation: this.generation };
    this.issuedPermits.add(permit.id);
    return permit;
  }

  revoke(reason: GateRevocationReason): number {
    this.generation += 1;
    this.activeLease = null;
    this.activeSnapshotId = null;
    this.usedPermits.clear();
    this.issuedPermits.clear();
    this.lastRevocationReason = reason;
    this.onRevoked?.(reason, this.generation);
    return this.generation;
  }

  private checkRunAndLease(request: DispatchGateRequest): GateRefusalReason | null {
    if (!this.enabled) return "feature-disabled";
    if (!isTrustedRunSource(request.source)) return "untrusted-source";
    if (!this.inputEnabled || !this.inputPreconditions()) return "input-disabled";

    const lease = this.activeLease;
    if (!lease) {
      return this.lastRevocationReason ? "revoked" : "no-active-lease";
    }
    if (request.permit.generation !== this.generation || request.permit.generation !== lease.generation) {
      return "stale-generation";
    }
    if (request.windowsSessionId !== lease.windowsSessionId) {
      return "session-mismatch";
    }
    if (request.conversationId !== lease.conversationId || request.runId !== lease.runId) {
      return "run-inactive";
    }
    if (request.isRunActive && !request.isRunActive()) {
      this.revoke("run-cancelled");
      return "run-inactive";
    }
    if (this.now() >= lease.expiresAt) {
      this.revoke("expired");
      return "lease-expired";
    }
    return null;
  }

  private checkWindowAndSnapshot(request: DispatchGateRequest): GateRefusalReason | null {
    const lease = this.activeLease;
    if (!lease) return "no-active-lease";
    if (!request.currentWindow) {
      return "window-mismatch";
    }
    const windowDiff = sameWindowIdentity(request.currentWindow, lease.target);
    if (windowDiff) return windowDiff;

    if (!this.activeSnapshotId || request.snapshotId !== this.activeSnapshotId) {
      return "snapshot-mismatch";
    }
    if (request.hardFloorBlocked) {
      return "hard-floor-blocked";
    }
    return null;
  }

  private checkApprovalCoverage(request: DispatchGateRequest): GateRefusalReason | null {
    const lease = this.activeLease;
    if (!lease) return "no-active-lease";
    const approval = request.approval;
    if (!approval || !approval.approved) {
      return "approval-required";
    }
    if (approval.generation !== lease.generation) {
      return "stale-generation";
    }
    if (approval.snapshotId !== request.snapshotId || approval.actionKind !== request.actionKind) {
      return "approval-mismatch";
    }
    const approvalWindowDiff = sameWindowIdentity(approval.targetWindow, lease.target);
    if (approvalWindowDiff) {
      return "approval-mismatch";
    }
    if (approval.expiresAt !== undefined && this.now() >= approval.expiresAt) {
      return "approval-required";
    }
    return null;
  }

  /**
   * §4.1 dispatch order:
   * 1. check run & lease
   * 2. verify window & snapshot (and hard-floor status)
   * 3. approval coverage
   * 4. re-check before delivery
   * 5. consume single-use dispatch permit
   */
  async dispatchAction<T = void>(
    request: DispatchGateRequest,
    executor: (permit: DispatchPermit) => Promise<DriverResult<T>>,
  ): Promise<GateDispatchResult<T>> {
    if (this.inFlight) {
      return { ok: false, reason: "driver-busy" };
    }

    // 1. Check run & lease
    const step1 = this.checkRunAndLease(request);
    if (step1) return { ok: false, reason: step1 };

    // 2. Verify window & snapshot
    const step2 = this.checkWindowAndSnapshot(request);
    if (step2) return { ok: false, reason: step2 };

    // 3. Approval coverage
    const step3 = this.checkApprovalCoverage(request);
    if (step3) return { ok: false, reason: step3 };

    // 4. Re-check before delivery
    if (request.recheckBeforeDelivery) {
      const live = request.recheckBeforeDelivery();
      if (!live.isRunActive) {
        this.revoke("run-cancelled");
        return { ok: false, reason: "run-inactive" };
      }
      if (!this.activeLease || request.permit.generation !== this.generation) {
        return { ok: false, reason: "stale-generation" };
      }
      if (!live.currentWindow) {
        return { ok: false, reason: "window-mismatch" };
      }
      const liveDiff = sameWindowIdentity(live.currentWindow, this.activeLease.target);
      if (liveDiff) return { ok: false, reason: liveDiff };
      if (live.hardFloorBlocked) return { ok: false, reason: "hard-floor-blocked" };
    } else {
      const recheck1 = this.checkRunAndLease(request);
      if (recheck1) return { ok: false, reason: recheck1 };
    }

    // 5. Consume single-use dispatch permit
    if (!request.permit.id.trim()) {
      return { ok: false, reason: "permit-invalid" };
    }
    if (this.usedPermits.has(request.permit.id)) {
      return { ok: false, reason: "permit-already-used" };
    }
    if (!this.issuedPermits.has(request.permit.id)) {
      return { ok: false, reason: "permit-invalid" };
    }
    this.issuedPermits.delete(request.permit.id);
    this.usedPermits.add(request.permit.id);

    const dispatchGeneration = this.generation;
    this.inFlight = true;
    try {
      const result = await executor({ ...request.permit });
      // If revoked while in-flight, discard late result.
      if (this.generation !== dispatchGeneration || !this.activeLease) {
        return { ok: false, reason: "revoked", discardedLateResult: true, driverReason: "cancelled" };
      }
      return { ok: true, result };
    } catch {
      if (this.generation !== dispatchGeneration || !this.activeLease) {
        return { ok: false, reason: "revoked", discardedLateResult: true, driverReason: "cancelled" };
      }
      this.revoke("driver-error");
      return { ok: false, reason: "revoked", driverReason: "disconnected" };
    } finally {
      this.inFlight = false;
    }
  }
}
