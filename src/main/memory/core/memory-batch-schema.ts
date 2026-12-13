import type { DatabaseSync } from "node:sqlite";

/** The additive journal uses its own format version, separate from the main schema. */
function installJournalTables(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS memory_batch_consent (owner_id TEXT PRIMARY KEY, payload BLOB NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS memory_batch_cursors (
        queue_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, epoch INTEGER NOT NULL, instance_id TEXT NOT NULL,
        through_seq INTEGER NOT NULL CHECK(through_seq >= 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memory_batch_instances (
        queue_id TEXT NOT NULL, instance_id TEXT NOT NULL, PRIMARY KEY(queue_id, instance_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memory_batches (
        id TEXT PRIMARY KEY, queue_id TEXT NOT NULL, epoch INTEGER NOT NULL, instance_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('unsent','result-unknown','result-saved','applied','invalidated')),
        attempt TEXT, members BLOB NOT NULL, result BLOB
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_batches_queue ON memory_batches(queue_id, epoch, instance_id, phase);
      CREATE TABLE IF NOT EXISTS memory_batch_turns (
        queue_id TEXT NOT NULL, epoch INTEGER NOT NULL, instance_id TEXT NOT NULL, turn_key TEXT NOT NULL,
        settlement_seq INTEGER NOT NULL, proof BLOB NOT NULL, batch_id TEXT REFERENCES memory_batches(id),
        PRIMARY KEY(queue_id, epoch, instance_id, turn_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_batch_pending ON memory_batch_turns(queue_id, epoch, instance_id, batch_id, settlement_seq);


  `);
}

/** C1 creates its format tag and journal together, on first authorized enable.
 * Never adopt a legacy/sibling format by running IF NOT EXISTS over its tables. */
export function initializeBatchWorkerJournal(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE lower(name) GLOB 'memory_batch*' LIMIT 1").get())
      throw Error("MEMORY_BATCH_SCHEMA_UNSUPPORTED");
    installJournalTables(db);
    db.exec("CREATE TABLE memory_batch_worker_format(singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL) STRICT; INSERT INTO memory_batch_worker_format VALUES (1,1); COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
