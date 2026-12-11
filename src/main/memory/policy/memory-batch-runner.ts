import { randomUUID } from "node:crypto";
import type { BatchDispatch } from "./memory-batch-consent-gate";
import type { MemoryBatchPhase } from "./memory-batch-repository";

export type BatchPhase = MemoryBatchPhase;
type MaybePromise<T> = T | Promise<T>;

export interface MemoryBatchRunnerOps<T> {
  get(batchId: string): MaybePromise<{ readonly phase: BatchPhase; readonly attemptToken: string | null } | null>;
  /** Bind Main's consent gate to the queue, captured epoch, and synchronously started transport. */
  dispatch(batchId: string, attempt: string): MaybePromise<BatchDispatch<T> | null>;
  /** Persist only for the still-current attempt. A false return means the response must be discarded. */
  saveResult(batchId: string, attempt: string, result: T): MaybePromise<boolean>;
  /** Commit the saved result's local effects and applied marker in one writer transaction. */
  applySaved(batchId: string, attempt: string): MaybePromise<void>;
}

/** No in-process lease is authoritative; another runner may have acted after get(). */
export function createMemoryBatchRunner<T>(ops: MemoryBatchRunnerOps<T>): { run(batchId: string): Promise<void> } {
  return {
    async run(batchId) {
      const row = await ops.get(batchId);
      if (row?.phase === "result-saved") {
        if (row.attemptToken) await ops.applySaved(batchId, row.attemptToken);
        return; // Local recovery never calls the transport, even if the token is missing.
      }
      if (row?.phase !== "unsent" || row.attemptToken !== null) return;
      const attempt = randomUUID();
      const launched = await ops.dispatch(batchId, attempt);
      if (!launched) return;
      // A rejected or lost response stays unknown. The writer checks ownership and live consent on each write.
      const result = await launched.response;
      if (await ops.saveResult(batchId, attempt, result)) await ops.applySaved(batchId, attempt);
    },
  };
}
