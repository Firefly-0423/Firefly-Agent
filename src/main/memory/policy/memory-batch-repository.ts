import { hasBatchPending } from "../core/batch-pending-cleanup";
import { withTransactionClock } from "../core/transaction-clock";
import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { executeTransaction } from "../core/command-transactions";
import { openPayload, sealPayload } from "../core/payload-codec";
import { canonicalJson, internalId } from "../core/repository-types";

export type BatchFault = (stage: "after-reconcile" | "before-apply-receipt") => void;
export type MemoryBatchPhase = "unsent" | "result-unknown" | "result-saved" | "applied" | "invalidated";
export interface BatchConsentOwner { readonly scopeKey: string; readonly actorKey: string }
export interface BatchConsentState { readonly enabled: boolean; readonly epoch: number }
class BatchApplyDenied extends Error {}
export interface BatchQueue {
  readonly scopeKey: string;
  readonly actorKey: string;
  readonly projectKey: string | null;
  readonly sessionId: string;
}
export interface BatchTurn {
  readonly userTurnId: string;
  readonly userRevision: number;
  readonly assistantEntryId: string;
  readonly settlementSeq: number;
}
export interface ActiveBatchSnapshot {
  readonly incarnation: string;
  readonly throughSeq: number;
  readonly turns: readonly BatchTurn[];
}
export interface MemoryBatchView {
  readonly id: string;
  readonly phase: MemoryBatchPhase;
  readonly turns: readonly BatchTurn[];
}
interface Cursor { epoch: number; instance_id: string; through_seq: number }
interface BatchRow {
  id: string; queue_id: string; epoch: number; instance_id: string; phase: MemoryBatchPhase;
  attempt: string | null; members: Uint8Array; result: Uint8Array | null;
}
interface TurnRow { turn_key: string; proof: Uint8Array }
const invalid = (): never => { throw new Error("MEMORY_BATCH_INPUT_INVALID"); };
const stale = (): never => { throw new Error("MEMORY_BATCH_STALE_CURSOR"); };
function seq(value: number, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) invalid();
}
// Transcript IDs (e.g. run:assistant:s-response) are not SQLite record IDs.
function transcriptId(value: unknown): void {
  if (typeof value !== "string" || !value || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value)) invalid();
}
function proofOf(turn: BatchTurn): BatchTurn {
  transcriptId(turn.userTurnId); transcriptId(turn.assistantEntryId);
  seq(turn.userRevision, 1); seq(turn.settlementSeq, 1);
  const { userTurnId, userRevision, assistantEntryId, settlementSeq } = turn;
  return { userTurnId, userRevision, assistantEntryId, settlementSeq };
}
function sameProof(a: BatchTurn, b: BatchTurn): boolean {
  return a.userTurnId === b.userTurnId && a.userRevision === b.userRevision
    && a.assistantEntryId === b.assistantEntryId && a.settlementSeq === b.settlementSeq;
}

/** Internal SQLite writer. Accepts snapshots only from the owning transcript coordinator, never IPC. */
export class MemoryBatchRepository {
  constructor(private readonly db: DatabaseSync, private readonly key: Uint8Array, private readonly fault?: BatchFault) {
    if (key.length !== 32) throw new Error("MEMORY_KEY_INVALID");
  }

  private index(domain: string, ...parts: readonly unknown[]): string {
    return createHmac("sha256", this.key).update(canonicalJson(["memory-batch-v1", domain, ...parts])).digest("hex");
  }

  private queueId(queue: BatchQueue): string {
    const { scopeKey, actorKey, projectKey, sessionId } = queue;
    internalId(scopeKey); internalId(actorKey); transcriptId(sessionId);
    if (projectKey !== null) internalId(projectKey);
    return this.index("queue", scopeKey, actorKey, projectKey, sessionId);
  }

  private instanceId(queue: string, incarnation: string): string {
    internalId(incarnation);
    return this.index("instance", queue, incarnation);
  }

  private encode(kind: string, id: string, value: unknown): Buffer {
    const plain = Buffer.from(canonicalJson(value));
    try { return sealPayload(this.key, { recordType: kind, id, schemaVersion: 1, keyVersion: 1 }, plain); }
    finally { plain.fill(0); }
  }

  private decode<T>(kind: string, id: string, value: Uint8Array): T {
    const plain = openPayload(this.key, { recordType: kind, id, schemaVersion: 1, keyVersion: 1 }, value);
    try { return JSON.parse(plain.toString("utf8")) as T; }
    finally { plain.fill(0); }
  }

  private transaction<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = withTransactionClock(this.db, Date.now, body);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private ownerId(owner: BatchConsentOwner): string {
    internalId(owner.scopeKey); internalId(owner.actorKey);
    return this.index("consent-owner", owner.scopeKey, owner.actorKey);
  }

  getConsent(owner: BatchConsentOwner): BatchConsentState {
    const id = this.ownerId(owner);
    const row = this.db.prepare("SELECT payload FROM memory_batch_consent WHERE owner_id=?").get(id) as { payload: Uint8Array } | undefined;
    if (!row) return { enabled: false, epoch: 0 };
    const value = this.decode<BatchConsentState>("batch-consent", id, row.payload);
    if (typeof value.enabled !== "boolean") return invalid();
    seq(value.epoch, 1);
    return { enabled: value.enabled, epoch: value.epoch };
  }

  setConsent(owner: BatchConsentOwner, expectedEpoch: number, enabled: boolean): BatchConsentState {
    const id = this.ownerId(owner);
    seq(expectedEpoch, 0);
    if (typeof enabled !== "boolean") return invalid();
    return this.transaction(() => {
      const previous = this.getConsent(owner);
      if (previous.epoch !== expectedEpoch) throw new Error("MEMORY_BATCH_CONSENT_CONFLICT");
      if (previous.enabled === enabled) return previous;
      const next = { enabled, epoch: previous.epoch + 1 };
      seq(next.epoch, 1);
      this.db.prepare("INSERT INTO memory_batch_consent VALUES (?,?) ON CONFLICT(owner_id) DO UPDATE SET payload=excluded.payload")
        .run(id, this.encode("batch-consent", id, next));
      if (!enabled) {
        // Every previous epoch for this owner is permanently unreachable. Confirmed facts are separate.
        if (hasBatchPending(this.db)) this.db.prepare(`
          DELETE FROM batch_pending_v1 WHERE scope_key=? AND batch_id IN
          (SELECT b.id FROM memory_batches b JOIN memory_batch_cursors c ON c.queue_id=b.queue_id WHERE c.owner_id=?)
        `).run(owner.scopeKey,id);
        this.db.prepare(`
          UPDATE memory_batches SET phase='invalidated', result=NULL
          WHERE queue_id IN (SELECT queue_id FROM memory_batch_cursors WHERE owner_id=?)
          AND phase IN ('unsent','result-unknown','result-saved')
        `).run(id);
        this.db.prepare(`
          DELETE FROM memory_batch_turns WHERE batch_id IS NULL
          AND queue_id IN (SELECT queue_id FROM memory_batch_cursors WHERE owner_id=?)
        `).run(id);
      }
      return next;
    });
  }

  private consentMatches(owner: BatchConsentOwner, epoch: number): boolean {
    const consent = this.getConsent(owner);
    return consent.enabled && consent.epoch === epoch;
  }


  private cursor(queue: string): Cursor | undefined {
    return this.db.prepare("SELECT epoch, instance_id, through_seq FROM memory_batch_cursors WHERE queue_id=?").get(queue) as Cursor | undefined;
  }

  /** Called only as part of a trusted enable or transcript-incarnation transition, not on a mismatched replay. */
  begin(queue: BatchQueue, input: { epoch: number; incarnation: string; afterSeq: number }): void {
    const id = this.queueId(queue), instance = this.instanceId(id, input.incarnation);
    const { epoch, afterSeq } = input;
    seq(epoch, 1); seq(afterSeq, 0);
    this.transaction(() => {
      if (!this.consentMatches(queue, epoch)) stale();
      const previous = this.cursor(id);
      if (previous && epoch < previous.epoch) stale();
      if (previous?.epoch === epoch && previous.instance_id === instance) return;
      if (previous?.instance_id !== instance) {
        if (this.db.prepare("SELECT 1 FROM memory_batch_instances WHERE queue_id=? AND instance_id=?").get(id, instance)) stale();
        this.db.prepare("INSERT INTO memory_batch_instances VALUES (?,?)").run(id, instance);
      }
      if (hasBatchPending(this.db)) this.db.prepare("DELETE FROM batch_pending_v1 WHERE scope_key=? AND batch_id IN (SELECT id FROM memory_batches WHERE queue_id=?)").run(queue.scopeKey,id);
      this.db.prepare("UPDATE memory_batches SET phase='invalidated', result=NULL WHERE queue_id=? AND phase IN ('unsent','result-unknown','result-saved')").run(id);
      this.db.prepare("DELETE FROM memory_batch_turns WHERE queue_id=? AND batch_id IS NULL").run(id);
      this.db.prepare("INSERT INTO memory_batch_cursors (queue_id, owner_id, epoch, instance_id, through_seq) VALUES (?,?,?,?,?) ON CONFLICT(queue_id) DO UPDATE SET epoch=excluded.epoch, instance_id=excluded.instance_id, through_seq=excluded.through_seq").run(id, this.ownerId(queue), epoch, instance, afterSeq);
    });
  }

  reconcile(queue: BatchQueue, epoch: number, snapshot: ActiveBatchSnapshot): { throughSeq: number; pending: number; batches: MemoryBatchView[] } {
    const queueId = this.queueId(queue), instance = this.instanceId(queueId, snapshot.incarnation);
    seq(epoch, 1); seq(snapshot.throughSeq, 0);
    const proofs = new Map<string, BatchTurn>(), sequences = new Set<number>();
    for (const item of snapshot.turns) {
      const proof = proofOf(item);
      if (proof.settlementSeq > snapshot.throughSeq || sequences.has(proof.settlementSeq)) invalid();
      sequences.add(proof.settlementSeq);
      const id = this.index("turn", queueId, epoch, instance, proof.userTurnId);
      if (proofs.has(id)) invalid();
      proofs.set(id, proof);
    }
    return this.transaction(() => {
      if (!this.consentMatches(queue, epoch)) return stale();
      const cursor = this.cursor(queueId);
      if (!cursor || cursor.epoch !== epoch || cursor.instance_id !== instance || snapshot.throughSeq < cursor.through_seq) return stale();
      const args = [queueId, epoch, instance] as const;
      const pending = this.db.prepare("SELECT turn_key, proof FROM memory_batch_turns WHERE queue_id=? AND epoch=? AND instance_id=? AND batch_id IS NULL").all(...args) as unknown as TurnRow[];
      for (const row of pending) {
        const next = proofs.get(row.turn_key);
        const old = this.decode<BatchTurn>("batch-turn", row.turn_key, row.proof);
        if (!next || !sameProof(next, old)) {
          this.db.prepare("DELETE FROM memory_batch_turns WHERE queue_id=? AND epoch=? AND instance_id=? AND turn_key=?").run(...args, row.turn_key);
        }
      }
      const pendingInstalled=hasBatchPending(this.db);
      const appliedPending=pendingInstalled?" OR (phase='applied' AND EXISTS(SELECT 1 FROM batch_pending_v1 WHERE batch_id=memory_batches.id))":"";
      const rows = this.db.prepare("SELECT * FROM memory_batches WHERE queue_id=? AND epoch=? AND instance_id=? AND (phase IN ('unsent','result-unknown','result-saved')"+appliedPending+")").all(...args) as unknown as BatchRow[];
      for (const batch of rows) {
        const members = this.decode<BatchTurn[]>("batch-members", batch.id, batch.members);
        if (members.some(old => {
          const next = proofs.get(this.index("turn", queueId, epoch, instance, old.userTurnId));
          return !next || !sameProof(old, next);
        })) {
          if(pendingInstalled)this.db.prepare("DELETE FROM batch_pending_v1 WHERE scope_key=? AND batch_id=?").run(queue.scopeKey,batch.id);
          this.db.prepare("UPDATE memory_batches SET phase='invalidated', result=NULL WHERE id=?").run(batch.id);
        }
      }
      const insert = this.db.prepare("INSERT OR IGNORE INTO memory_batch_turns VALUES (?,?,?,?,?,?,NULL)");
      for (const [id, proof] of proofs) {
        if (proof.settlementSeq > cursor.through_seq) {
          insert.run(...args, id, proof.settlementSeq, this.encode("batch-turn", id, proof));
        }
      }
      const eligible = this.db.prepare("SELECT turn_key, proof FROM memory_batch_turns WHERE queue_id=? AND epoch=? AND instance_id=? AND batch_id IS NULL ORDER BY settlement_seq, turn_key").all(...args) as unknown as TurnRow[];
      const insertBatch = this.db.prepare("INSERT INTO memory_batches VALUES (?,?,?,?,'unsent',NULL,?,NULL)");
      const assign = this.db.prepare("UPDATE memory_batch_turns SET batch_id=? WHERE queue_id=? AND epoch=? AND instance_id=? AND turn_key=? AND batch_id IS NULL");
      for (let i = 0; i + 4 <= eligible.length; i += 4) {
        const group = eligible.slice(i, i + 4);
        const batchId = this.index("batch", queueId, epoch, instance, group.map(t => t.turn_key));
        insertBatch.run(batchId, ...args, this.encode("batch-members", batchId, group.map(t => this.decode<BatchTurn>("batch-turn", t.turn_key, t.proof))));
        for (const turn of group) assign.run(batchId, ...args, turn.turn_key);
      }
      this.db.prepare("UPDATE memory_batch_cursors SET through_seq=? WHERE queue_id=?").run(snapshot.throughSeq, queueId);
      this.fault?.("after-reconcile");
      const all = this.db.prepare("SELECT * FROM memory_batches WHERE queue_id=? AND epoch=? AND instance_id=? ORDER BY rowid").all(...args) as unknown as BatchRow[];
      return { throughSeq: snapshot.throughSeq, pending: eligible.length % 4,
        batches: all.map(row => ({ id: row.id, phase: row.phase, turns: this.decode<BatchTurn[]>("batch-members", row.id, row.members) })) };
    });
  }

  /** Call after reconciling the current transcript under its read lease. Unknown attempts are never resumed. */
  recoverable(queue: BatchQueue): string[] {
    const queueId = this.queueId(queue);
    return this.transaction(() => {
      const { enabled, epoch } = this.getConsent(queue);
      if (!enabled) return [];
      const rows = this.db.prepare(`
        SELECT batch.id FROM memory_batches AS batch
        JOIN memory_batch_cursors AS cursor USING (queue_id, epoch, instance_id)
        WHERE batch.queue_id=? AND batch.epoch=? AND batch.phase IN ('unsent','result-saved')
        ORDER BY CASE batch.phase WHEN 'result-saved' THEN 0 ELSE 1 END, batch.rowid
      `).all(queueId, epoch) as { id: string }[];
      return rows.map(row => row.id);
    });
  }


  private batch(id: string): BatchRow | undefined {
    internalId(id);
    return this.db.prepare("SELECT * FROM memory_batches WHERE id=?").get(id) as BatchRow | undefined;
  }

  /** Test/maintenance observation only; it does not grant a sending or writing permit. */
  phase(id: string): MemoryBatchPhase | null { return this.batch(id)?.phase ?? null; }

  private currentBatch(queue: BatchQueue, id: string, epoch: number): BatchRow | undefined {
    const batch = this.batch(id);
    if (!batch || batch.queue_id !== this.queueId(queue) || batch.epoch !== epoch || !this.consentMatches(queue, epoch)) return;
    const cursor = this.cursor(batch.queue_id);
    return cursor?.epoch === epoch && cursor.instance_id === batch.instance_id ? batch : undefined;
  }

  getBatchStatus(queue: BatchQueue, id: string, epoch: number): { phase: MemoryBatchPhase; attemptToken: string | null } | null {
    return this.transaction(() => {
      const batch = this.currentBatch(queue, id, epoch);
      return batch ? { phase: batch.phase, attemptToken: batch.attempt } : null;
    });
  }

  /** Caller owns the writer; reads do not confer consent or recover an unknown attempt. */
  reviewablePending(queue:BatchQueue,id:string,epoch:number):boolean {
    return this.currentBatch(queue,id,epoch)?.phase==="applied";
  }

  /** The return value is an ephemeral grant for this CAS, never a replayable command receipt. */
  claimSend(queue: BatchQueue, id: string, epoch: number, attempt: string, capture?: (members: readonly BatchTurn[]) => unknown): boolean {
    internalId(attempt);
    return this.transaction(() => {
      const batch = this.currentBatch(queue, id, epoch);
      if (!batch || batch.phase !== "unsent") return false;
      const prepared = capture ? this.encode("batch-result", id, capture(this.decode<BatchTurn[]>("batch-members",id,batch.members))) : null;
      return this.db.prepare("UPDATE memory_batches SET phase='result-unknown', attempt=?, result=? WHERE id=? AND phase='unsent'").run(attempt, prepared, id).changes === 1;
    });
  }

  saveResult(queue: BatchQueue, id: string, epoch: number, attempt: string, result: unknown, prepare?: (plan: unknown, members: readonly BatchTurn[]) => unknown): boolean {
    internalId(attempt);
    return this.transaction(() => {
      const batch = this.currentBatch(queue, id, epoch);
      if (!batch || batch.phase !== "result-unknown" || batch.attempt !== attempt) return false;
      if (Boolean(batch.result) !== Boolean(prepare)) return false;
      const value = prepare ? prepare(this.decode("batch-result", id, batch.result!),this.decode<BatchTurn[]>("batch-members",id,batch.members)) : result;
      return this.db.prepare("UPDATE memory_batches SET phase='result-saved', result=? WHERE id=?").run(this.encode("batch-result", id, value), id).changes === 1;
    });
  }

  /** Only the isolated test sink is wired. The same writer owns the effect, phase and receipt. */
  applySaved<T>(queue: BatchQueue, id: string, epoch: number, attempt: string, effect: (writer: DatabaseSync, result: T, members: readonly BatchTurn[]) => void, purpose="apply-batch"): boolean {
    internalId(id); internalId(attempt); seq(epoch, 1);
    let admitted: BatchRow | undefined;
    try {
      return executeTransaction({
        db: this.db, key: this.key, scope: queue.scopeKey, commandId: "mb-" + id,
        request: { operation: purpose, id, epoch, attempt },
        fault: stage => { if (stage === "before-receipt") this.fault?.("before-apply-receipt"); },
        admit: () => {
          const batch = this.currentBatch(queue, id, epoch);
          if (!batch || batch.attempt !== attempt || !["result-saved", "applied"].includes(batch.phase)) throw new BatchApplyDenied();
          admitted = batch;
        },
        apply: () => {
          if (admitted?.phase !== "result-saved" || !admitted.result) throw new BatchApplyDenied();
          const result = this.decode<T>("batch-result", id, admitted.result);
          effect(this.db, result, this.decode<BatchTurn[]>("batch-members",id,admitted.members));
          this.db.prepare("UPDATE memory_batches SET phase='applied', result=NULL WHERE id=?").run(id);
          return true;
        },
      });
    } catch (error) {
      if (error instanceof BatchApplyDenied) return false;
      throw error;
    }
  }
}
