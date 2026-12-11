import type { DatabaseSync } from "node:sqlite";
import type { SourceRef } from "../../../shared/memory-contracts";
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
      const {ref} = codec.open<{ref:SourceRef}>("batch-pending-v1",scope,after,row.payload);
      if (ref.revision <= (revisions.get(ref.sourceId) ?? 0)) remove.run(scope,after);
    }
    if (rows.length < 100) return;
  }
}
