import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { projectBatchTurnSnapshot } from "../../conversation/transcript/conversation-transcript-settlement";
import type { ActiveBatchSnapshot } from "./memory-batch-repository";

/** The trusted coordinator must await the writer acknowledgement under this lease. No network calls here. */
export function reconcileBatchTurnsUnderLease<T>(
  store: ConversationTranscriptStore,
  sessionId: string,
  apply: (snapshot: ActiveBatchSnapshot) => T | Promise<T>,
): Promise<T> {
  return store.withDurableBatchReadLease(sessionId, (snapshot, incarnation) =>
    Promise.resolve(apply(projectBatchTurnSnapshot(snapshot, incarnation))));
}
