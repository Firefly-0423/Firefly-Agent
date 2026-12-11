import type { BatchConsentOwner, BatchConsentState, BatchQueue } from "./memory-batch-repository";

type MaybePromise<T> = T | Promise<T>;
export interface BatchDispatch<T> { readonly response: Promise<T> }

export interface BatchConsentWriter {
  getConsent?(owner: BatchConsentOwner): MaybePromise<BatchConsentState>;
  setConsent(owner: BatchConsentOwner, expectedEpoch: number, enabled: boolean): MaybePromise<BatchConsentState>;
  /** Fresh writer CAS only. Replaying a receipt is not permission for another launch. */
  claimSend(queue: BatchQueue, id: string, epoch: number, attempt: string): MaybePromise<boolean>;
}

export interface BatchConsentGate {
  getConsent?(owner: BatchConsentOwner): Promise<BatchConsentState>;
  setConsent(owner: BatchConsentOwner, expectedEpoch: number, enabled: boolean): Promise<BatchConsentState>;
  /** startTransport starts the operation synchronously and returns its separately awaited response. */
  dispatch<T>(queue: BatchQueue, id: string, epoch: number, attempt: string,
    startTransport: (signal: AbortSignal) => Promise<T>): Promise<BatchDispatch<T> | null>;
}

// Main owns one stable writer/port. All settings and dispatch clients for it share the same barriers.
const gates = new WeakMap<BatchConsentWriter, BatchConsentGate>();
const ownerKey = (owner: BatchConsentOwner) => JSON.stringify([owner.scopeKey, owner.actorKey]);
const copyOwner = ({ scopeKey, actorKey }: BatchConsentOwner): BatchConsentOwner => ({ scopeKey, actorKey });

export function createBatchConsentGate(writer: BatchConsentWriter): BatchConsentGate {
  const existing = gates.get(writer);
  if (existing) return existing;
  const tails = new Map<string, Promise<void>>();
  const active = new Map<string, Set<AbortController>>();

  function serialize<T>(key: string, step: () => MaybePromise<T>): Promise<T> {
    const run = (tails.get(key) ?? Promise.resolve()).then(step);
    const tail = run.then(() => {}, () => {});
    tails.set(key, tail);
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  }

  const gate: BatchConsentGate = {
    ...(writer.getConsent ? { getConsent(owner: BatchConsentOwner) {
      const who = copyOwner(owner);
      return serialize(ownerKey(who), () => writer.getConsent!(who));
    } } : {}),
    setConsent(owner, expectedEpoch, enabled) {
      const who = copyOwner(owner), key = ownerKey(who);
      return serialize(key, async () => {
        const state = await writer.setConsent(who, expectedEpoch, enabled);
        if (!state.enabled) {
          const controllers = active.get(key);
          active.delete(key);
          if (controllers) for (const controller of controllers) controller.abort();
        }
        return state;
      });
    },
    dispatch(queue, id, epoch, attempt, startTransport) {
      const bound: BatchQueue = { ...copyOwner(queue), sessionId: queue.sessionId, projectKey: queue.projectKey };
      const key = ownerKey(bound);
      return serialize(key, async () => {
        if (await writer.claimSend(bound, id, epoch, attempt) !== true) return null;
        const controller = new AbortController();
        const controllers = active.get(key) ?? new Set<AbortController>();
        active.set(key, controllers); controllers.add(controller);
        const detach = () => {
          controllers.delete(controller);
          if (!controllers.size && active.get(key) === controllers) active.delete(key);
        };
        try {
          // No await between the successful claim and transport start. Do not hold the gate for the reply.
          const response = startTransport(controller.signal);
          void response.then(detach, detach);
          return { response };
        } catch (error) { detach(); throw error; }
      });
    },
  };
  gates.set(writer, gate);
  return gate;
}
