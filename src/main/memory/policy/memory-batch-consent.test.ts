import { createMemoryBatchCoordinator } from "./memory-batch-coordinator";
import { createBatchConsentGate } from "./memory-batch-consent-gate";
import { createMemoryBatchRunner } from "./memory-batch-runner";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { initializeSchema } from "../database/schema";
import { initializeBatchWorkerJournal } from "../core/memory-batch-schema";
import { MemoryBatchRepository } from "./memory-batch-repository";

const queue = { scopeKey: "scope-a", actorKey: "owner-a", sessionId: "session-a", projectKey: null };
const snap = { incarnation: "i-a", throughSeq: 12, turns: Array.from({ length: 4 }, (_, n) => ({
  userTurnId: "user-" + n, userRevision: 1, assistantEntryId: `run${n}:assistant:s-response`, settlementSeq: (n + 1) * 3,
})) };
const cleanup: (() => void)[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "firefly-batch-consent-"));
  const path = join(dir, "memory.sqlite"), key = Buffer.alloc(32, 12);
  let db: DatabaseSync, repo: MemoryBatchRepository;
  const open = () => {
    db = new DatabaseSync(path); initializeSchema(db, "fixture"); if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_batch_worker_format'").get()) initializeBatchWorkerJournal(db);
    db.exec("CREATE TABLE IF NOT EXISTS fixture_batch_effects(id TEXT PRIMARY KEY) STRICT");
    repo = new MemoryBatchRepository(db, key);
  };
  open(); cleanup.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { get db() { return db; }, get repo() { return repo; }, reopen() { db.close(); open(); } };
}
afterEach(() => { for (const stop of cleanup.splice(0)) stop(); });

it("defaults closed, persists only consent changes and refuses admission without the exact epoch", () => {
  const f = fixture();
  expect(f.repo.getConsent(queue)).toEqual({ enabled: false, epoch: 0 });
  expect(() => f.repo.begin(queue, { epoch: 1, incarnation: "i-a", afterSeq: 0 })).toThrow("MEMORY_BATCH_STALE_CURSOR");
  expect(f.repo.setConsent(queue, 0, true)).toEqual({ enabled: true, epoch: 1 });
  expect(f.repo.setConsent(queue, 1, true)).toEqual({ enabled: true, epoch: 1 });
  f.reopen();
  expect(f.repo.getConsent(queue)).toEqual({ enabled: true, epoch: 1 });
  expect(f.repo.getConsent({ ...queue, actorKey: "someone-else" })).toEqual({ enabled: false, epoch: 0 });
  expect(() => f.repo.setConsent(queue, 0, false)).toThrow("MEMORY_BATCH_CONSENT_CONFLICT");
});

it("issues no new permission once a batch has an attempt, even after reopening the writer", () => {
  const f = fixture();
  f.repo.setConsent(queue, 0, true);
  f.repo.begin(queue, { epoch: 1, incarnation: "i-a", afterSeq: 0 });
  const id = f.repo.reconcile(queue, 1, snap).batches[0]!.id;
  const token = "test-attempt-one";
  expect(f.repo.claimSend(queue, id, 1, token)).toBe(true);
  f.reopen();
  expect(f.repo.claimSend(queue, id, 1, token)).toBe(false);
  expect(f.repo.getBatchStatus(queue, id, 1)).toEqual({ phase: "result-unknown", attemptToken: token });
  expect(f.db.prepare("SELECT count(*) AS n FROM command_receipts").get()).toEqual({ n: 0 });
});

it("invalidates an owner’s old results on close/reopen and leaves another owner alone", () => {
  const f = fixture();
  const other = { ...queue, actorKey: "owner-b" };
  for (const who of [queue, other]) {
    f.repo.setConsent(who, 0, true);
    f.repo.begin(who, { epoch: 1, incarnation: "i-a", afterSeq: 0 });
  }
  const id = f.repo.reconcile(queue, 1, snap).batches[0]!.id;
  const otherId = f.repo.reconcile(other, 1, snap).batches[0]!.id;
  const token = "test-attempt-one";
  expect(f.repo.claimSend(queue, id, 1, token)).toBe(true);
  expect(f.repo.saveResult(queue, id, 1, token, ["synthetic"])).toBe(true);
  f.repo.setConsent(queue, 1, false);
  f.repo.setConsent(queue, 2, true);
  f.reopen();
  expect(f.repo.recoverable(queue)).toEqual([]);
  expect(f.repo.phase(id)).toBe("invalidated");
  expect(f.repo.applySaved(queue, id, 1, token, writer => { writer.prepare("INSERT INTO fixture_batch_effects VALUES (?)").run(id); })).toBe(false);
  expect(f.db.prepare("SELECT count(*) AS n FROM fixture_batch_effects").get()).toEqual({ n: 0 });
  expect(f.repo.claimSend(other, otherId, 1, "other-attempt")).toBe(true);
  expect(() => f.repo.reconcile(queue, 1, snap)).toThrow("MEMORY_BATCH_STALE_CURSOR");
  f.repo.begin(queue, { epoch: 3, incarnation: "i-a", afterSeq: snap.throughSeq });
  expect(f.repo.reconcile(queue, 3, snap).batches).toEqual([]);
});


function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function beginBatch(f: ReturnType<typeof fixture>) {
  f.repo.setConsent(queue, 0, true);
  f.repo.begin(queue, { epoch: 1, incarnation: "i-a", afterSeq: 0 });
  return f.repo.reconcile(queue, 1, snap).batches[0]!.id;
}

it("serializes close before a queued fake send against the same persistent batch row", async () => {
  const f = fixture(), id = beginBatch(f);
  const entered = deferred<void>(), continueClose = deferred<void>();
  const gate = createBatchConsentGate({
    async setConsent(owner, expected, enabled) {
      entered.resolve();
      await continueClose.promise;
      return f.repo.setConsent(owner, expected, enabled);
    },
    claimSend: (owner, batchId, epoch, attempt) => f.repo.claimSend(owner, batchId, epoch, attempt),
  });
  let sends = 0;
  const closed = gate.setConsent(queue, 1, false);
  await entered.promise;
  const outgoing = gate.dispatch(queue, id, 1, "attempt-a", async () => { sends += 1; return "synthetic"; });
  continueClose.resolve();
  expect(await closed).toEqual({ enabled: false, epoch: 2 });
  expect(await outgoing).toBeNull();
  expect(sends).toBe(0);
  expect(f.repo.phase(id)).toBe("invalidated");
});

it("aborts the send that started first and drops its late result even after reopen", async () => {
  const f = fixture(), id = beginBatch(f), model = deferred<string>(), started = deferred<AbortSignal>();
  const gate = createBatchConsentGate({
    setConsent: (owner, expected, enabled) => f.repo.setConsent(owner, expected, enabled),
    claimSend: (owner, batchId, epoch, attempt) => f.repo.claimSend(owner, batchId, epoch, attempt),
  });
  const sends: string[] = [];
  const runner = createMemoryBatchRunner<string>({
    get: batchId => f.repo.getBatchStatus(queue, batchId, 1),
    dispatch: (batchId, attempt) => gate.dispatch(queue, batchId, 1, attempt, signal => {
      sends.push(attempt);
      started.resolve(signal);
      return model.promise;
    }),
    saveResult: (batchId, attempt, result) => f.repo.saveResult(queue, batchId, 1, attempt, result),
    applySaved(batchId, attempt) {
      f.repo.applySaved(queue, batchId, 1, attempt, db => { db.prepare("INSERT INTO fixture_batch_effects VALUES (?)").run(batchId); });
    },
  });
  const running = runner.run(id);
  const signal = await started.promise;
  expect(signal.aborted).toBe(false);
  expect(await gate.setConsent(queue, 1, false)).toEqual({ enabled: false, epoch: 2 });
  expect(signal.aborted).toBe(true);
  expect(await gate.setConsent(queue, 2, true)).toEqual({ enabled: true, epoch: 3 });
  model.resolve("late");
  await running;
  f.reopen();
  expect(sends).toHaveLength(1);
  expect(f.repo.phase(id)).toBe("invalidated");
  expect(f.repo.recoverable(queue)).toEqual([]);
  expect(f.db.prepare("SELECT count(*) AS n FROM fixture_batch_effects").get()).toEqual({ n: 0 });
});

it("rechecks consent before using a prior apply receipt; previously committed effects are not deleted", () => {
  const f = fixture(), id = beginBatch(f), attempt = "attempt-a";
  expect(f.repo.claimSend(queue, id, 1, attempt)).toBe(true);
  expect(f.repo.saveResult(queue, id, 1, attempt, ["synthetic"])).toBe(true);
  const write = (db: DatabaseSync) => { db.prepare("INSERT INTO fixture_batch_effects VALUES (?)").run(id); };
  expect(f.repo.applySaved(queue, id, 1, attempt, write)).toBe(true);
  f.repo.setConsent(queue, 1, false);
  f.reopen();
  expect(f.repo.applySaved(queue, id, 1, attempt, write)).toBe(false);
  expect(f.repo.phase(id)).toBe("applied");
  expect(f.db.prepare("SELECT id FROM fixture_batch_effects").all()).toEqual([{ id }]);
  expect(f.db.prepare("SELECT count(*) AS n FROM command_receipts").get()).toEqual({ n: 1 });
});


it("routes the integrated coordinator through a single gate and the SQLite test sink", async () => {
  const f = fixture();
  const coordinator = createMemoryBatchCoordinator<string>({
    setConsent: (owner, expected, enabled) => f.repo.setConsent(owner, expected, enabled),
    claimSend: (owner, id, epoch, attempt) => f.repo.claimSend(owner, id, epoch, attempt),
    getBatchStatus: (owner, id, epoch) => f.repo.getBatchStatus(owner, id, epoch),
    saveResult: (owner, id, epoch, attempt, result) => f.repo.saveResult(owner, id, epoch, attempt, result),
    applySaved(owner, id, epoch, attempt) {
      f.repo.applySaved<string>(owner, id, epoch, attempt, (db, value) => {
        expect(value).toBe("synthetic");
        db.prepare("INSERT INTO fixture_batch_effects VALUES (?)").run(id);
      });
    },
  });
  await coordinator.setConsent(queue, 0, true);
  f.repo.begin(queue, { epoch: 1, incarnation: "i-a", afterSeq: 0 });
  const id = f.repo.reconcile(queue, 1, snap).batches[0]!.id;
  let sends = 0;
  const start = async () => { sends += 1; return "synthetic"; };
  await Promise.all([coordinator.runBatch(queue, 1, id, start), coordinator.runBatch(queue, 1, id, start)]);
  await coordinator.setConsent(queue, 1, false);
  await coordinator.runBatch(queue, 1, id, start);
  expect(sends).toBe(1);
  expect(f.repo.phase(id)).toBe("applied");
  expect(f.db.prepare("SELECT id FROM fixture_batch_effects").all()).toEqual([{ id }]);
});
