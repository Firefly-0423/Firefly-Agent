import { sameWindowIdentity } from "./lease-gate";
import type { DriverResult } from "./driver";
import { parseDirectControlAction, type DirectControlAction } from "./direct-control-action";
import type {
  ComputerUseLeaseGate, GateDispatchResult, RunSourceKind, TargetWindowIdentity,
} from "./lease-gate";
import { verifyAllowListedV1App, type VerifiedAppIdentity } from "./sensitive-flow-floor";

interface LiveDirectTarget {
  window: TargetWindowIdentity | null;
  app: VerifiedAppIdentity | null;
  isRunActive: boolean;
  hardFloorBlocked: boolean;
}

interface PreparedDirectControl {
  /** Start exactly once; the adapter verifies the native target again at delivery. */
  invoke(): Promise<DriverResult<void>>;
  close(): Promise<void>;
}

interface DirectControlHost {
  gate: ComputerUseLeaseGate;
  /** Main-owned state; never set by a model, renderer, or target application. */
  live(): LiveDirectTarget;
  /** Must be side-effect free until invoke, with a bounded, revocable lifetime. */
  prepare(action: DirectControlAction, target: TargetWindowIdentity, signal?: AbortSignal):
    Promise<PreparedDirectControl | null>;
}

interface DirectControlRequest {
  conversationId: string;
  runId: string;
  source: RunSourceKind;
  snapshotId: string;
  input: unknown;
  signal?: AbortSignal;
}

export async function dispatchDirectControlAction(host: DirectControlHost, request: DirectControlRequest):
Promise<GateDispatchResult> {
  const { gate } = host;
  const action = parseDirectControlAction(request.input);
  if (!action) return { ok: true, result: { state: "rejected-not-delivered", reason: "invalid-input" } };

  const lease = gate.getActiveLease();
  const grant = gate.getConversationGrant(request.conversationId);
  if (!grant?.approvedWindow || !lease || lease.grantId !== grant.grantId) {
    return { ok: false, reason: "approval-required" };
  }
  if (lease.source !== request.source || grant.source !== request.source
      || lease.conversationId !== request.conversationId || lease.runId !== request.runId) {
    return { ok: false, reason: "run-inactive" };
  }

  function sample() {
    const current = host.live();
    const verified = current.app && verifyAllowListedV1App(current.app);
    return {
      currentWindow: current.window,
      isRunActive: current.isRunActive && !request.signal?.aborted,
      hardFloorBlocked: current.hardFloorBlocked !== false || !verified?.ok || verified.appId !== action?.app,
    };
  }

  const initial = sample();
  if (!initial.isRunActive) return { ok: false, reason: "run-inactive" };
  if (!initial.currentWindow) {
    gate.revoke("target-changed");
    return { ok: false, reason: "window-mismatch" };
  }
  if (initial.hardFloorBlocked) return { ok: false, reason: "hard-floor-blocked" };
  if (sameWindowIdentity(initial.currentWindow, lease.target) !== null) {
    gate.revoke("target-changed");
    return { ok: false, reason: "window-mismatch" };
  }
  const permit = gate.mintPermit();
  if (!permit) return { ok: false, reason: "no-active-lease" };

  return gate.dispatchAction({
    conversationId: request.conversationId,
    runId: request.runId,
    source: request.source,
    windowsSessionId: lease.windowsSessionId,
    snapshotId: request.snapshotId,
    grantId: lease.grantId,
    currentWindow: initial.currentWindow,
    actionKind: action.kind === "type" ? "typeText" : "click",
    permit,
    isRunActive: () => !request.signal?.aborted,
  }, async () => {
    const prepared = await host.prepare(action, lease.target, request.signal);
    if (!prepared) return { state: "rejected-not-delivered", reason: "unavailable" };
    try {
      const live = sample();
      if (gate.getGeneration() !== lease.generation || !live.isRunActive) {
        return { state: "rejected-not-delivered", reason: "cancelled" };
      }
      if (!live.currentWindow || sameWindowIdentity(live.currentWindow, lease.target) !== null) {
        gate.revoke("target-changed");
        return { state: "rejected-not-delivered", reason: "stale-reference" };
      }
      if (live.hardFloorBlocked || !gate.canDeliverScopedInput(request.conversationId, request.runId, lease.grantId)) {
        return { state: "rejected-not-delivered", reason: "safety-not-validated" };
      }
      return await prepared.invoke();
    } finally {
      await prepared.close();
    }
  });
}
