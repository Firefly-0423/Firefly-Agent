import { sameWindowIdentity } from "../../../platform/computer-use/lease-gate";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DesktopDirectControlAuthority } from "./desktop-direct-control-authority";
import type { DirectControlToolRequest } from "../../tools/computer-use-direct-tool";
import { ensureDirectControlGrant } from "../../../platform/computer-use/direct-control-grant";
import { dispatchDirectControlAction } from "../../../platform/computer-use/direct-control-dispatch";
import type { createPackagedDirectControlBackend } from "../../../platform/computer-use/direct-control-backend";
import type { ComputerUseLeaseGate } from "../../../platform/computer-use/lease-gate";
import type { VerifiedForegroundTarget } from "../../../platform/computer-use/observe-target";

type Backend = ReturnType<typeof createPackagedDirectControlBackend>;
export interface DirectControlSafetySession {
  isHealthy(): boolean;
  stop(): void;
}

interface Dependencies {
  gate: ComputerUseLeaseGate;
  backend: Backend;
  readTarget(): Promise<VerifiedForegroundTarget | null>;
  readTargetAfterApproval?(target: VerifiedForegroundTarget, request: DirectControlToolRequest, isCurrent: () => boolean):
    Promise<VerifiedForegroundTarget | null>;
  isInputReady(): boolean;
  startSafety(target: VerifiedForegroundTarget, signal: AbortSignal): Promise<DirectControlSafetySession | null>;
}

interface Claim {
  request: DirectControlToolRequest;
  current: () => boolean;
  target: VerifiedForegroundTarget;
  grantId: string;
  consumed: boolean;
}

interface Session {
  request: DirectControlToolRequest;
  target: VerifiedForegroundTarget;
  controller: AbortController;
  monitor?: DirectControlSafetySession;
  generation: number;
  end(): void;
}
function sameTarget(a: VerifiedForegroundTarget | null | undefined, b: VerifiedForegroundTarget): boolean {
  return !!a && sameWindowIdentity(a, b) === null && a.verifiedAppId === b.verifiedAppId;
}

export function createDirectControlAuthority(deps: Dependencies): DesktopDirectControlAuthority & {
  stop(): void; releaseRun(conversationId: string, runId: string): void;
} {
  const { gate, backend } = deps;
  const uncertain = new WeakSet<object>();
  const claims = new WeakMap<object, Claim>();
  let active: Session | null = null;
  let authorizing = false;
  let executing = false;

  function stop() { active?.end(); }
  function stopUncertainRun(request: DirectControlToolRequest) {
    uncertain.add(request.runScope);
    const claim = claims.get(request.callScope);
    if (!claim || claim.request.runScope !== request.runScope || (active && active.request.runScope !== request.runScope)) return;
    try {
      if (gate.getConversationGrant(request.conversationId)?.grantId === claim.grantId) gate.revoke("driver-error");
    } finally {
      if (active?.request.runScope === request.runScope) stop();
    }
  }
  function isAvailable() { return gate.isEnabled() && gate.isInputEnabled() && backend.isAvailable(); }
  function canReuse(session: Session, request: DirectControlToolRequest, target: VerifiedForegroundTarget): boolean {
    return session.request.runScope === request.runScope && sameTarget(session.target, target)
      && session.generation === gate.getGeneration() && session.monitor?.isHealthy() === true;
  }
  function trusted(input: DirectControlToolRequest): boolean {
    const claim = claims.get(input.callScope);
    return !uncertain.has(input.runScope) && !!claim && claim.request.runScope === input.runScope && claim.request.runId === input.runId
      && claim.request.conversationId === input.conversationId && claim.request.mode === input.mode
      && claim.request.signal === input.signal && isDeepStrictEqual(claim.request.action, input.action)
      && !input.signal.aborted && claim.current() && isAvailable();
  }

  return {
    isAvailable, isTrustedRun: trusted, stop, stopUncertainRun,
    releaseRun(conversationId, runId) {
      if (active?.request.conversationId === conversationId && active.request.runId === runId) stop();
    },
    async authorize(request, current) {
      if (uncertain.has(request.runScope) || authorizing || executing || claims.has(request.callScope) || !current() || !isAvailable() || request.signal.aborted) return false;
      authorizing = true;
      try {
        const target = await deps.readTarget();
        if (!target || target.verifiedAppId !== request.action.app || !current()) return false;
        if (request.previousStep) {
          const previous = claims.get(request.previousStep);
          if (request.mode !== "work" || !previous?.consumed || !previous.current() || !active
            || !canReuse(active, request, target) || !sameTarget(target, previous.target)
            || previous.request.runId !== request.runId || previous.request.conversationId !== request.conversationId
            || previous.request.signal !== request.signal || previous.request.runScope !== request.runScope
            || !gate.canDeliverScopedInput(request.conversationId, request.runId, previous.grantId)) return false;
        }
        if (active && !canReuse(active, request, target)) stop();
        const result = await ensureDirectControlGrant({
          gate, conversationId: request.conversationId, runId: request.runId, source: request.mode,
          targetApp: request.action.app, target, readCurrentWindow: deps.readTarget, isRunActive: current, signal: request.signal,
          ...(deps.readTargetAfterApproval ? {
            readTargetAfterApproval: () => {
              const generation = gate.getGeneration();
              return deps.readTargetAfterApproval!(target, request, () =>
                current() && isAvailable() && !request.signal.aborted && generation === gate.getGeneration());
            },
          } : {}),
        });
        if (!result.ok || !current()) return false;
        claims.set(request.callScope, { request, current, target, grantId: result.grant.grantId, consumed: false });
        return true;
      } finally { authorizing = false; }
    },
    async execute(request) {
      if (executing || !trusted(request)) return "not-delivered";
      const claim = claims.get(request.callScope)!;
      if (claim.consumed) return "not-delivered";
      claim.consumed = true;
      const live = () => claim.current() && !request.signal.aborted && isAvailable();
      executing = true;
      try {
        let current = await deps.readTarget();
        if (!sameTarget(current, claim.target) || !live()) {
          if (active) gate.revoke("target-changed");
          return "not-delivered";
        }
        if (active && !canReuse(active, request, claim.target)) stop();
        if (!active) {
          const lease = gate.acquireLease({
            conversationId: request.conversationId, runId: request.runId,
            source: request.mode, windowsSessionId: claim.target.windowsSessionId,
            target: claim.target, grantId: claim.grantId,
          });
          if (!lease.ok) return "not-delivered";
          const controller = new AbortController();
          const session: Session = { request, target: claim.target,
            generation: lease.lease.generation, controller, end: () => {
              request.signal.removeEventListener("abort", session.end);
              controller.abort();
              session.monitor?.stop();
              if (active === session) active = null;
              if (gate.getGeneration() === session.generation) gate.releaseLease();
            } };
          active = session;
          request.signal.addEventListener("abort", session.end, { once: true });
          const monitor = await deps.startSafety(claim.target, controller.signal);
          if (!monitor || active !== session || !live() || !deps.isInputReady()) {
            monitor?.stop();
            session.end();
            return "not-delivered";
          }
          session.monitor = monitor;
        }
        const session = active;
        if (!session || !canReuse(session, request, claim.target)) return "not-delivered";
        const signal = AbortSignal.any([request.signal, session.controller.signal]);
        const snapshotId = randomUUID();
        if (!gate.bindSnapshot(snapshotId, session.generation)) return "not-delivered";
        const outcome = await dispatchDirectControlAction({
          gate,
          live: () => ({
            window: current, app: current?.verifiedApp ?? null, isRunActive: live(),
            hardFloorBlocked: !session.monitor?.isHealthy() || !deps.isInputReady(),
          }),
          prepare: async (action, target) => {
            const prepared = await backend.prepare(action, target, signal);
            if (!prepared) return null;
            try { current = await deps.readTarget(); }
            catch (error) { await prepared.close(); throw error; }
            return prepared;
          },
        }, { ...request, source: request.mode, signal, snapshotId, input: request.action });
        // A helper may disconnect after it has delivered input. Never classify a
        // lost acknowledgement as permission to repeat this run's side effects.
        if ((!outcome.ok && (outcome.discardedLateResult || outcome.driverReason === "disconnected"))
          || (outcome.ok && outcome.result.state === "unknown")) {
          stopUncertainRun(request);
          return "unknown";
        }
        if (!outcome.ok) return "not-delivered";
        return outcome.result.state === "delivered" || outcome.result.state === "confirmed" ? "delivered"
          : "not-delivered";
      } finally { executing = false; }
    },
  };
}
