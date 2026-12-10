import { createBatchConsentGate } from "./memory-batch-consent-gate";
import type { BatchConsentOwner, BatchConsentState, BatchQueue, MemoryBatchPhase } from "./memory-batch-repository";
import { createMemoryBatchRunner } from "./memory-batch-runner";

type MaybePromise<T> = T | Promise<T>;

interface MemoryBatchWriter<T> {
  setConsent(owner: BatchConsentOwner, expectedEpoch: number, enabled: boolean): MaybePromise<BatchConsentState>;
  claimSend(queue: BatchQueue, id: string, epoch: number, attempt: string): MaybePromise<boolean>;
  getBatchStatus(queue: BatchQueue, id: string, epoch: number): MaybePromise<{ phase: MemoryBatchPhase; attemptToken: string | null } | null>;
  saveResult(queue: BatchQueue, id: string, epoch: number, attempt: string, result: T): MaybePromise<boolean>;
  applySaved(queue: BatchQueue, id: string, epoch: number, attempt: string): MaybePromise<void>;
}

/** Isolated A+B1 composition. All Main close/send actions for this writer use the same gate.
 * A production owner must additionally bind sources and apply B2's fact/candidate guards. */
export function createMemoryBatchCoordinator<T>(writer: MemoryBatchWriter<T>) {
  const gate = createBatchConsentGate(writer);
  return {
    setConsent(owner: BatchConsentOwner, expectedEpoch: number, enabled: boolean) {
      return gate.setConsent({ scopeKey: owner.scopeKey, actorKey: owner.actorKey }, expectedEpoch, enabled);
    },
    runBatch(queue: BatchQueue, epoch: number, batchId: string, startTransport: (signal: AbortSignal) => Promise<T>) {
      const owner = Object.freeze({ ...queue });
      return createMemoryBatchRunner<T>({
        get: id => writer.getBatchStatus(owner, id, epoch),
        dispatch: (id, attempt) => gate.dispatch(owner, id, epoch, attempt, startTransport),
        saveResult: (id, attempt, result) => writer.saveResult(owner, id, epoch, attempt, result),
        applySaved: (id, attempt) => writer.applySaved(owner, id, epoch, attempt),
      }).run(batchId);
    },
  };
}
