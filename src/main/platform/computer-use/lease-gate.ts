import { randomUUID } from "node:crypto";
import type { DispatchPermit, DriverReason, DriverResult } from "./driver";

export type TrustedRunSource = "work" | "code";
export type ForbiddenRunSource = "scheduler" | "plugin-background" | "channels" | "chat" | "partner-subrun";
export type RunSourceKind = TrustedRunSource | ForbiddenRunSource;

export type ComputerUseActionKind = "click" | "typeText" | "pressKey" | "scroll" | "launch" | "focus";

export const CONVERSATION_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

export interface ConversationGrant {
  grantId: string;
  conversationId: string;
  source: TrustedRunSource;
  grantedAt: number;
  expiresAt: number;
  targetApp?: string;
  approvedWindow?: TargetWindowIdentity;
  approvedRunId?: string;
}

export interface RecordConversationGrantInput {
  conversationId: string;
  runId: string;
  source: RunSourceKind;
  /** Must be true and originate from Main's user-approval flow. */
  approvedByUser: boolean;
  targetApp?: string;
  /** Direct control: validated foreground window observed by Main at approval. */
  approvedWindow?: TargetWindowIdentity;
  ttlMs?: number;
  /** Only "user-prompt" can create a grant; model params and allow_all/full tool modes are rejected. */
  grantOrigin?: "user-prompt" | "allow_all" | "full" | "model-param";
}

export interface TargetWindowIdentity {
  readonly calculatorChild?: Readonly<{ hwnd: string; pid: number; processStartTime: number; windowsSessionId: number }>;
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
  grantId: string;
  conversationId: string;
  runId: string;
  source: TrustedRunSource;
  windowsSessionId: number;
  target: TargetWindowIdentity;
  generation: number;
  issuedAt: number;
  expiresAt: number;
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
  grantId?: string;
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
  grantId?: string;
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
  onLeaseAcquired?: (lease: LeaseBinding) => void;
  onLeaseEnded?: (reason: GateRevocationReason | "released", generation: number) => void;
  onRevoked?: (reason: GateRevocationReason, generation: number) => void;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const TRUSTED_SOURCES = new Set<RunSourceKind>(["work", "code"]);
const GRANT_REVOKING_REASONS = new Set<GateRevocationReason>([
  "emergency-stop",
  "settings-tightened",
  "app-quit",
  "lock-screen",
  "session-switch",
]);

export function isTrustedRunSource(source: RunSourceKind): source is TrustedRunSource {
  return TRUSTED_SOURCES.has(source);
}

export function sameWindowIdentity(a: TargetWindowIdentity, b: TargetWindowIdentity): GateRefusalReason | null {
  const child = a.calculatorChild, other = b.calculatorChild;
  if (child || other) {
    if (!child || !other || child.hwnd !== other.hwnd) return "window-mismatch";
    if (child.windowsSessionId !== other.windowsSessionId || child.windowsSessionId !== a.windowsSessionId) return "session-mismatch";
    if (child.pid !== other.pid || child.processStartTime !== other.processStartTime) return "pid-start-time-mismatch";
  }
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
  private readonly onLeaseAcquired?: (lease: LeaseBinding) => void;
  private readonly onLeaseEnded?: (reason: GateRevocationReason | "released", generation: number) => void;
  private readonly onRevoked?: (reason: GateRevocationReason, generation: number) => void;

  private generation = 1;
  private activeLease: LeaseBinding | null = null;
  private activeSnapshotId: string | null = null;
  private readonly conversationGrants = new Map<string, ConversationGrant>();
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
    this.onLeaseAcquired = options.onLeaseAcquired;
    this.onLeaseEnded = options.onLeaseEnded;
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

  /**
   * Records a 24h conversation grant inside Main after explicit user approval.
   * Model parameters, allow_all/full modes, and forbidden sources can never create a grant.
   */
  recordUserApprovalGrant(
    input: RecordConversationGrantInput,
  ): { ok: true; grant: ConversationGrant } | { ok: false; reason: GateRefusalReason } {
    if (!this.enabled) {
      return { ok: false, reason: "feature-disabled" };
    }
    if (!isTrustedRunSource(input.source)) {
      return { ok: false, reason: "untrusted-source" };
    }
    if (!input.conversationId.trim() || !input.runId.trim()) {
      return { ok: false, reason: "run-inactive" };
    }
    if (!input.approvedByUser || (input.grantOrigin !== undefined && input.grantOrigin !== "user-prompt")) {
      return { ok: false, reason: "approval-required" };
    }
    const ts = this.now();
    const ttlMs = input.approvedWindow
      ? Math.min(input.ttlMs ?? DEFAULT_TTL_MS, DEFAULT_TTL_MS)
      : input.ttlMs ?? CONVERSATION_GRANT_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return { ok: false, reason: "approval-required" };
    }
    const grant: ConversationGrant = {
      grantId: randomUUID(),
      conversationId: input.conversationId,
      source: input.source,
      grantedAt: ts,
      expiresAt: ts + ttlMs,
      ...(input.targetApp ? { targetApp: input.targetApp } : {}),
      ...(input.approvedWindow ? { approvedWindow: structuredClone(input.approvedWindow), approvedRunId: input.runId } : {}),
    };
    this.conversationGrants.set(input.conversationId, grant);
    return { ok: true, grant: structuredClone(grant) };
  }

  getConversationGrant(conversationId: string): ConversationGrant | null {
    if (!this.enabled || !conversationId.trim()) return null;
    const grant = this.conversationGrants.get(conversationId);
    if (!grant) return null;
    if (this.now() >= grant.expiresAt) {
      this.conversationGrants.delete(conversationId);
      return null;
    }
    return structuredClone(grant);
  }

  hasConversationGrant(conversationId: string): boolean {
    return this.getConversationGrant(conversationId) !== null;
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
    const grant = this.getConversationGrant(input.conversationId);
    if (!grant) {
      return { ok: false, reason: "approval-required" };
    }
    if (input.grantId !== undefined && input.grantId !== grant.grantId) {
      return { ok: false, reason: "approval-mismatch" };
    }
    if (grant.approvedWindow && (grant.source !== input.source || grant.approvedRunId !== input.runId
      || grant.approvedWindow.appId !== input.target.appId
      || sameWindowIdentity(input.target, grant.approvedWindow))) {
      return { ok: false, reason: "approval-mismatch" };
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
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return { ok: false, reason: "lease-expired" };
    }

    this.generation += 1;
    this.lastRevocationReason = null;
    this.activeSnapshotId = null;
    this.usedPermits.clear();
    this.issuedPermits.clear();

    const lease: LeaseBinding = {
      leaseId: randomUUID(),
      grantId: grant.grantId,
      conversationId: input.conversationId,
      runId: input.runId,
      source: input.source,
      windowsSessionId: input.windowsSessionId,
      target: structuredClone(input.target),
      generation: this.generation,
      issuedAt: ts,
      expiresAt: grant.approvedWindow ? Math.min(ts + ttlMs, grant.expiresAt) : ts + ttlMs,
    };
    this.activeLease = lease;
    this.onLeaseAcquired?.(structuredClone(lease));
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
    if (GRANT_REVOKING_REASONS.has(reason)) {
      this.conversationGrants.clear();
    } else {
      for (const [conversationId, grant] of this.conversationGrants) {
        if (grant.approvedWindow) this.conversationGrants.delete(conversationId);
      }
    }
    this.lastRevocationReason = reason;
    this.onRevoked?.(reason, this.generation);
    this.onLeaseEnded?.(reason, this.generation);
    return this.generation;
  }

  /** Ends the current lease normally (e.g. task finished) without revoking the 24h conversation grant. */
  releaseLease(): number {
    const hadLease = this.activeLease !== null;
    this.generation += 1;
    this.activeLease = null;
    this.activeSnapshotId = null;
    this.usedPermits.clear();
    this.issuedPermits.clear();
    if (hadLease) {
      this.onLeaseEnded?.("released", this.generation);
    }
    return this.generation;
  }

  /** Revalidate after async adapter preparation. Does not mint or replace a dispatch permit. */
  canDeliverScopedInput(conversationId: string, runId: string, grantId: string): boolean {
    if (!this.enabled || !this.inputEnabled || !this.inputPreconditions()) return false;
    const lease = this.activeLease;
    const grant = this.getConversationGrant(conversationId);
    return !!lease && !!grant?.approvedWindow && grant.approvedRunId === runId
      && lease.runId === runId && lease.conversationId === conversationId
      && lease.grantId === grantId && grant.grantId === grantId && lease.source === grant.source
      && lease.generation === this.generation && this.now() < lease.expiresAt
      && lease.target.appId === grant.approvedWindow.appId
      && sameWindowIdentity(lease.target, grant.approvedWindow) === null;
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
    // Approval is recorded inside Main only; any caller-supplied approval object is ignored.
    const grant = this.getConversationGrant(lease.conversationId);
    if (!grant) {
      return "approval-required";
    }
    if (grant.approvedWindow) {
      const app = grant.approvedWindow.appId;
      const permitted = app === "calculator" ? request.actionKind === "click"
        : app === "notepad" && (request.actionKind === "click" || request.actionKind === "typeText");
      if (!permitted || request.currentWindow?.appId !== app || request.source !== grant.source
          || grant.approvedRunId !== request.runId || (grant.targetApp && grant.targetApp !== app)) {
        return "approval-mismatch";
      }
    }
    if (grant.grantId !== lease.grantId) {
      return "approval-mismatch";
    }
    if (request.grantId !== undefined && request.grantId !== grant.grantId) {
      return "approval-mismatch";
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
