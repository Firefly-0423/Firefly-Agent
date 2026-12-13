import type { DatabaseSync } from "node:sqlite";
import type { SourceRef } from "../../../shared/memory-contracts";
import { parseSourceRef } from "./command-validation";
import type { RecordCodec } from "./record-codec";

/** Optional preview table: ordinary storage must not create it during a source update. */
export function hasBatchPending(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='batch_pending_v1'").get();
}

/** Use the authoritative source/forget transaction, never a UI read or a temporary reservation.
 * Existing encrypted rows have no source index. Walk bounded keyset pages, deleting only matching revisions. */
export function purgeBatchPendingSources(db: DatabaseSync, codec: RecordCodec, scope: string, refs: readonly SourceRef[]): void {
  if (!db.isTransaction) throw Error("MEMORY_TRANSACTION_REQUIRED");
  if (!refs.length || !hasBatchPending(db)) return;
  const revisions = new Map<string, number>();
  for (const ref of refs) revisions.set(ref.sourceId, Math.max(ref.revision, revisions.get(ref.sourceId) ?? 0));
  const page = db.prepare("SELECT id,payload FROM batch_pending_v1 WHERE scope_key=? AND id>? ORDER BY id LIMIT 100");
  const remove = db.prepare("DELETE FROM batch_pending_v1 WHERE scope_key=? AND id=?");
  let after = "";
  while (true) {
    const rows = page.all(scope, after);
    for (const row of rows) {
      after = row.id as string;
      let ref: SourceRef;
      try {
        const pending = codec.open<{ref?: unknown} | null>("batch-pending-v1", scope, after, row.payload);
        ref = parseSourceRef(pending?.ref);
      } catch (error) {
        // As in candidate listing, isolate unreadable rows in place. Without a verified
        // source we cannot attribute them to this deletion. Key and SQL errors must abort.
        if (error instanceof SyntaxError || (error instanceof Error && [
          "MEMORY_AUTH_FAILED", "MEMORY_ENVELOPE_INVALID", "MEMORY_DATA_INVALID",
          "MEMORY_AAD_INVALID", "MEMORY_INPUT_INVALID",
        ].includes(error.message))) continue;
        throw error;
      }
      if (ref.revision <= (revisions.get(ref.sourceId) ?? 0)) remove.run(scope,after);
    }
    if (rows.length < 100) return;
  }
}
