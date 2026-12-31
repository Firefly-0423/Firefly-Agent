import { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import { reconcileBatchTurnsUnderLease } from "./batch-turn-reconciler";
import { createBatchConsentGate } from "./memory-batch-consent-gate";
import { createMemoryBatchRunner } from "./memory-batch-runner";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { initializeSchema } from "../database/schema";
import { initializeBatchWorkerJournal } from "../core/memory-batch-schema";
import { MemoryBatchRepository, type BatchFault } from "./memory-batch-repository";

const KEY = Buffer.alloc(32, 11);
const queue = { scopeKey: "scope-a", actorKey: "actor-a", projectKey: null, sessionId: "session-a" };
const turn = (id: string, settlementSeq: number, userRevision = 1) => ({
  userTurnId: id, userRevision, assistantEntryId: `assistant-${id}-${userRevision}`, settlementSeq,
});
const a = turn("a", 3), b = turn("b", 6), c = turn("c", 9), d = turn("d", 13), e = turn("e", 16);
const snapshot = (turns: ReturnType<typeof turn>[], throughSeq: number, incarnation = "instance-a") => ({
  incarnation, throughSeq, turns,
});
const cleanup: Array<() => void> = [];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "firefly-batch-"));
  const path = join(dir, "memory.sqlite");
  let db: DatabaseSync, repo: MemoryBatchRepository;
  let fault: BatchFault | undefined;
  const open = () => {
    db = new DatabaseSync(path);
    initializeSchema(db, "fixture");
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_batch_worker_format'").get()) initializeBatchWorkerJournal(db);
    db.exec("CREATE TABLE IF NOT EXISTS fixture_batch_effects(batch_id TEXT PRIMARY KEY, candidate TEXT NOT NULL) STRICT");
    repo = new MemoryBatchRepository(db, KEY, point => fault?.(point));
  };
  open();
  cleanup.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get db() { return db; }, get repo() { return repo; },
    reopen() { db.close(); open(); },
    fault(next?: BatchFault) { fault = next; },
    begin(incarnation = "instance-a", epoch = 1, afterSeq = 0) {
      if (repo.getConsent(queue).epoch === 0) repo.setConsent(queue, 0, true);
      repo.begin(queue, { epoch, incarnation, afterSeq });
    },
    reconcile(turns: ReturnType<typeof turn>[], throughSeq: number, incarnation = "instance-a", epoch = 1) {
      return repo.reconcile(queue, epoch, snapshot(turns, throughSeq, incarnation));
    },
  };
}
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

describe("batch reconciliation", () => {
  it("creates one stable batch on duplicate terminal delivery and keeps the fifth for the next batch", () => {
    const f = fixture(); f.begin();
    expect(f.reconcile([a, b, c], 9)).toMatchObject({ pending: 3, batches: [] });
    const first = f.reconcile([a, b, c, d], 13);
    expect(first).toMatchObject({ pending: 0, batches: [{ phase: "unsent", turns: [a, b, c, d] }] });
    f.reopen();
    expect(f.reconcile([a, b, c, d], 13)).toEqual(first);
    expect(f.reconcile([a, b, c, d, e], 16)).toMatchObject({ pending: 1, batches: first.batches });
  });

  it("drops a rewound pending turn even if it predates the cursor; only four active rounds seal", () => {
    const f = fixture(); f.begin();
    f.reconcile([a, b, c], 9);
    expect(f.reconcile([a, b, d], 13)).toMatchObject({ throughSeq: 13, pending: 3, batches: [] });
    expect(f.reconcile([a, b, d, e], 16)).toMatchObject({ pending: 0, batches: [{ turns: [a, b, d, e] }] });
  });

  it("keeps the original count after regeneration, recording the replacement proof once", () => {
    const f = fixture(); f.begin();
    f.reconcile([a, b, c], 9);
    const regenerated = turn("c", 10, 2);
    expect(f.reconcile([a, b, regenerated], 10)).toMatchObject({ pending: 3, batches: [] });
    expect(f.reconcile([a, b, regenerated, d], 13)).toMatchObject({ batches: [{ turns: [a, b, regenerated, d] }] });
  });

  it("restarts at the new incarnation and rejects a late snapshot from the old instance", () => {
    const f = fixture(); f.begin();
    const previous = f.reconcile([a, b, c, d], 130).batches[0]!;
    f.begin("instance-b"); f.reopen();
    expect(() => f.reconcile([a, b, c, d], 130)).toThrow("MEMORY_BATCH_STALE_CURSOR");
    expect(() => f.begin("instance-a")).toThrow("MEMORY_BATCH_STALE_CURSOR");
    expect(f.repo.phase(previous.id)).toBe("invalidated");
    const next = f.reconcile([a, b, c, d], 13, "instance-b");
    expect(next.batches).toHaveLength(1);
    expect(next.batches[0]!.id).not.toBe(previous.id);
    expect(next.throughSeq).toBe(13);
  });

  it("does not backfill pre-enable rounds, mix sessions, or accept old epochs", () => {
    const f = fixture(); f.repo.setConsent(queue, 0, true); f.repo.setConsent(queue, 1, false);
    f.repo.setConsent(queue, 2, true); f.begin("instance-a", 3, 6);
    expect(() => f.reconcile([a, b, c, d], 13)).toThrow("MEMORY_BATCH_STALE_CURSOR");
    expect(f.reconcile([a, b, c, d], 13, "instance-a", 3)).toMatchObject({ pending: 2, batches: [] });
    const other = { ...queue, sessionId: "session-b" };
    f.repo.begin(other, { epoch: 3, incarnation: "instance-a", afterSeq: 0 });
    expect(f.repo.reconcile(other, 3, snapshot([a, b], 6))).toMatchObject({ pending: 2, batches: [] });
  });

  it("rolls back member claims, batch and cursor together when the writer fails before commit", () => {
    const f = fixture(); f.begin();
    f.reconcile([a, b, c], 9);
    f.fault(point => { if (point === "after-reconcile") throw new Error("INJECTED"); });
    expect(() => f.reconcile([a, b, c, d], 13)).toThrow("INJECTED");
    f.fault(); f.reopen();
    expect(f.reconcile([a, b, c], 9)).toMatchObject({ throughSeq: 9, pending: 3, batches: [] });
    expect(f.reconcile([a, b, c, d], 13).batches).toHaveLength(1);
  });
});

describe("batch recovery with a real SQLite effect table", () => {
  it("rolls back effect, applied state and receipt in one transaction, then applies saved result once after restart", () => {
    const f = fixture(); f.begin();
    const id = f.reconcile([a, b, c, d], 13).batches[0]!.id;
    expect(f.repo.claimSend(queue, id, 1, "attempt-one")).toBe(true);
    expect(f.repo.claimSend(queue, id, 1, "attempt-one")).toBe(false);
    expect(f.repo.saveResult(queue, id, 1, "stale-attempt", ["stale"])).toBe(false);
    expect(f.repo.saveResult(queue, id, 1, "attempt-one", ["synthetic-candidate"])).toBe(true);
    f.reopen();
    const effect = (writer: DatabaseSync, result: string[]) => {
      expect(writer).toBe(f.db);
      expect(writer.isTransaction).toBe(true);
      writer.prepare("INSERT INTO fixture_batch_effects VALUES (?,?)").run(id, result[0]!);
    };
    const effects = () => f.db.prepare("SELECT batch_id, candidate FROM fixture_batch_effects").all();
    const receipts = () => f.db.prepare("SELECT command_id FROM command_receipts WHERE command_id=?").all("mb-" + id);
    f.fault(point => { if (point === "before-apply-receipt") throw new Error("SIMULATED_CRASH_BEFORE_COMMIT"); });
    expect(() => f.repo.applySaved(queue, id, 1, "attempt-one", effect)).toThrow("SIMULATED_CRASH_BEFORE_COMMIT");
    f.fault(); f.reopen();
    expect(effects()).toEqual([]);
    expect(receipts()).toEqual([]);
    expect(f.repo.phase(id)).toBe("result-saved");
    expect(f.repo.applySaved(queue, id, 1, "attempt-one", effect)).toBe(true);
    f.reopen();
    expect(f.repo.applySaved(queue, id, 1, "attempt-one", effect)).toBe(true);
    expect(f.repo.phase(id)).toBe("applied");
    expect(effects()).toEqual([{ batch_id: id, candidate: "synthetic-candidate" }]);
    expect(receipts()).toEqual([{ command_id: "mb-" + id }]);
    expect(f.repo.applySaved({ ...queue, sessionId: "another-session" }, id, 1, "attempt-one", effect)).toBe(false);
  });

  it("keeps unknown attempts unknown after reopen and allows another batch to be claimed", () => {
    const f = fixture(); f.begin();
    const group = [a, b, c, d, e, turn("f", 19), turn("g", 22), turn("h", 25)];
    const [first, second] = f.reconcile(group, 25).batches;
    expect(f.repo.claimSend(queue, first!.id, 1, "first-attempt")).toBe(true);
    f.reopen();
    expect(f.repo.phase(first!.id)).toBe("result-unknown");
    expect(f.repo.claimSend(queue, first!.id, 1, "second-attempt")).toBe(false);
    expect(f.repo.applySaved(queue, first!.id, 1, "first-attempt", () => { throw new Error("unexpected effect"); })).toBe(false);
    expect(f.repo.claimSend(queue, second!.id, 1, "independent-attempt")).toBe(true);
    expect(f.db.prepare("SELECT count(*) as n FROM fixture_batch_effects").get()).toEqual({ n: 0 });
  });

  it("invalidates a sealed run on rewind and rejects a late result without resurrecting any members", () => {
    const f = fixture(); f.begin();
    const id = f.reconcile([a, b, c, d], 13).batches[0]!.id;
    expect(f.repo.claimSend(queue, id, 1, "pending-attempt")).toBe(true);
    expect(f.reconcile([a, b, c, e], 16)).toMatchObject({ pending: 1, batches: [{ id, phase: "invalidated" }] });
    expect(f.repo.saveResult(queue, id, 1, "pending-attempt", ["late"])).toBe(false);
    expect(f.repo.applySaved(queue, id, 1, "pending-attempt", () => { throw new Error("unexpected effect"); })).toBe(false);
    expect(f.db.prepare("SELECT count(*) as n FROM fixture_batch_effects").get()).toEqual({ n: 0 });
  });
});


describe("Phase A end to end", () => {
  async function appendRound(store: ConversationTranscriptStore, n: number) {
    const userTurnId = "u-" + n, runId = "run-" + n, assistantEntryId = runId + ":assistant:s-response", assistantTurnId = "assistant-" + n;
    const binding = { userTurnId, userRevision: 1, runId, assistantEntryId, assistantTurnId };
    await store.append(queue.sessionId, { id: "user-entry-" + n, kind: "user", at: n, turnId: userTurnId, revision: 1, payload: { text: "synthetic" } });
    await store.append(queue.sessionId, { id: assistantEntryId, kind: "assistant", at: n, runId, turnId: assistantTurnId,
      roundId: "s-response", sSettlement: { version: 1, userTurnId, userRevision: 1 }, payload: { role: "assistant", content: "synthetic" } });
    await store.append(queue.sessionId, { id: "settled-" + n, kind: "assistant_settlement", at: n, runId, turnId: assistantTurnId,
      payload: { binding, result: "success", safeReason: "completed" } });
  }

  it("replays live transcript under its lease after rewind and after delete/rebuild with the same IDs", async () => {
    const f = fixture();
    const root = mkdtempSync(join(tmpdir(), "firefly-batch-transcript-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    let store = new ConversationTranscriptStore(root);
    const scan = (admit: boolean) => reconcileBatchTurnsUnderLease(store, queue.sessionId, active => {
      if (admit) f.begin(active.incarnation);
      return { identity: active.incarnation, ...f.repo.reconcile(queue, 1, active) };
    });
    for (const n of [1, 2, 3]) await appendRound(store, n);
    const first = await scan(true);
    expect(first).toMatchObject({ throughSeq: 9, pending: 3, batches: [] });
    await store.append(queue.sessionId, { id: "rewind-three", kind: "turn_rewind", at: 4, runId: "rewind-run", turnId: "u-3",
      payload: { anchorUserTurnId: "u-3", disposition: "keep_user", reason: "regenerate" } });
    await appendRound(store, 4);
    expect(await scan(false)).toMatchObject({ throughSeq: 13, pending: 3, batches: [] });
    await appendRound(store, 5);
    const sealed = await scan(false);
    expect(sealed.batches[0]!.turns.map(turn => turn.userTurnId)).toEqual(["u-1", "u-2", "u-4", "u-5"]);
    store = new ConversationTranscriptStore(root); f.reopen();
    expect(await scan(false)).toEqual(sealed);
    await store.deleteConversation(queue.sessionId);
    for (const n of [1, 2, 3, 4]) await appendRound(store, n);
    await expect(scan(false)).rejects.toThrow("MEMORY_BATCH_STALE_CURSOR");
    const rebuilt = await scan(true);
    expect(rebuilt.throughSeq).toBe(12);
    expect(rebuilt.identity).not.toBe(sealed.identity);
    expect(rebuilt.batches[0]!.id).not.toBe(sealed.batches[0]!.id);
    expect(f.repo.phase(sealed.batches[0]!.id)).toBe("invalidated");
  });

  it("does not resend an unknown request; saved work resumes through the fake model runner and same writer", async () => {
    const f = fixture(); f.begin();
    const [unknown, saved] = f.reconcile([a, b, c, d, e, turn("f", 19), turn("g", 22), turn("h", 25)], 25).batches;
    const called: string[] = [];
    const gate = createBatchConsentGate({
      setConsent: (owner, expected, enabled) => f.repo.setConsent(owner, expected, enabled),
      claimSend: (owner, id, epoch, token) => f.repo.claimSend(owner, id, epoch, token),
    });
    const runner = createMemoryBatchRunner<string>({
      get: id => f.repo.getBatchStatus(queue, id, 1),
      dispatch: (id, attempt) => gate.dispatch(queue, id, 1, attempt, async () => {
        called.push(id);
        if (id === unknown!.id) throw new Error("SIMULATED_LOST_RESPONSE");
        return "synthetic-candidate";
      }),
      saveResult: (id, attempt, result) => f.repo.saveResult(queue, id, 1, attempt, result),
      applySaved(id, attempt) {
        f.repo.applySaved<string>(queue, id, 1, attempt, (db, result) => {
          expect(db.isTransaction).toBe(true);
          db.prepare("INSERT INTO fixture_batch_effects VALUES (?,?)").run(id, result);
        });
      },
    });
    await expect(runner.run(unknown!.id)).rejects.toThrow("SIMULATED_LOST_RESPONSE");
    f.fault(point => { if (point === "before-apply-receipt") throw new Error("SIMULATED_CRASH_BEFORE_COMMIT"); });
    await expect(runner.run(saved!.id)).rejects.toThrow("SIMULATED_CRASH_BEFORE_COMMIT");
    f.fault(); f.reopen();
    const resume = f.repo.recoverable(queue);
    expect(resume).toEqual([saved!.id]);
    for (const id of resume) await runner.run(id);
    expect(f.repo.recoverable(queue)).toEqual([]);
    await runner.run(unknown!.id);
    await runner.run(saved!.id);
    expect(called).toEqual([unknown!.id, saved!.id]);
    expect(f.db.prepare("SELECT batch_id, candidate FROM fixture_batch_effects").all())
      .toEqual([{ batch_id: saved!.id, candidate: "synthetic-candidate" }]);
  });
});
