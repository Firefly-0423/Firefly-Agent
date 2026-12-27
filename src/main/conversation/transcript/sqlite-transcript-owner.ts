import {createHash, randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {publishColdDirectory} from "../../base/storage/cold-files";
import {ephemeralConversations} from "../../base/storage/ephemeral-conversations";
import type {TranscriptEntry} from "./conversation-transcript-types";
import {checkedEntry, createTranscriptLedgerTables, openSqliteTranscriptFixture, validateHistory} from "./sqlite-transcript-fixture";
import {archiveExists, checkedManifest, cleanupConflict, cleanupPending, finishLegacyDelete, isArchiveDigest, readLegacyArchive, validArchiveId, type ArchiveManifest} from "./sqlite-transcript-legacy";
import {coldTranscriptRestore, dbLeaf, plain, requirePrimary, type ColdTranscriptOptions, type Generation} from "./sqlite-transcript-restore";

function schema(db: DatabaseSync) {
  createTranscriptLedgerTables(db);
  db.exec(`
    CREATE TABLE p12_owner (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      lineage TEXT NOT NULL, epoch TEXT NOT NULL, era TEXT NOT NULL, deletion_fence TEXT NOT NULL
    ) STRICT;
    CREATE TABLE p12_incarnations (
      session TEXT PRIMARY KEY REFERENCES p12_sessions(session) ON DELETE CASCADE,
      incarnation TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE p12_archives (
      session TEXT PRIMARY KEY, version TEXT NOT NULL, manifest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('live','deleting','deleted'))
    ) STRICT;`);
}
const layout = (db: DatabaseSync) => JSON.stringify(db.prepare(
  "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all());
let expected: string | undefined;
function expectedLayout() {
  if (!expected) {
    const reference = new DatabaseSync(":memory:");
    try { schema(reference); expected = layout(reference); }
    finally { reference.close(); }
  }
  return expected;
}
function write(db: DatabaseSync, operation: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try { operation(); db.exec("COMMIT"); }
  catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
}

function history(db: DatabaseSync, session: string): TranscriptEntry[] {
  const rows = db.prepare("SELECT seq,entry_id,entry,parent FROM p12_events WHERE session=? ORDER BY seq").all(session);
  const entries = rows.map((row,index) => {
    if (row.seq !== index+1 || row.parent !== (index || null) || typeof row.entry !== "string")
      throw Error("TRANSCRIPT_LEDGER_INVALID");
    const entry = checkedEntry(JSON.parse(row.entry),index+1);
    if (entry.id !== row.entry_id) throw Error("TRANSCRIPT_LEDGER_INVALID");
    return entry;
  });
  validateHistory(entries);
  return entries;
}
interface ArchiveRow {manifest: ArchiveManifest; version: string; state: "live" | "deleting" | "deleted"}
function archivedSources(db: DatabaseSync) {
  const result = new Map<string,ArchiveRow>();
  for (const row of db.prepare("SELECT session,version,manifest,state FROM p12_archives").all()) {
    if (typeof row.session !== "string" || !validArchiveId(row.session) || !isArchiveDigest(row.version)
        || row.state !== "live" && row.state !== "deleting" && row.state !== "deleted")
      throw Error("TRANSCRIPT_LEDGER_INVALID");
    result.set(row.session,{version:row.version,manifest:checkedManifest(row.manifest),state:row.state});
  }
  return result;
}
function verify(db: DatabaseSync, checkRows: boolean) {
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON");
  if (layout(db) !== expectedLayout() || db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete"
      || db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok"
      || db.prepare("PRAGMA foreign_key_check").get()) throw Error("TRANSCRIPT_LEDGER_INVALID");
  const row = db.prepare("SELECT lineage, epoch, era, deletion_fence FROM p12_owner WHERE singleton=1").get();
  if (!row || ![row.lineage,row.epoch,row.era,row.deletion_fence].every(id=>typeof id === "string" && /^[0-9a-f-]{36}$/.test(id)))
    throw Error("TRANSCRIPT_LEDGER_INVALID");
  const sessions = db.prepare(`SELECT s.session,s.last_seq,s.head,s.imported,s.imported_rows,i.incarnation
    FROM p12_sessions s LEFT JOIN p12_incarnations i USING(session)`).all();
  const archives = archivedSources(db);
  const referenced = new Set<string>();
  for (const session of sessions) {
    const id = String(session.session);
    if (!validArchiveId(id) || !session.incarnation
        || session.head !== (session.last_seq || null) || Number(session.imported_rows) > Number(session.last_seq)
        || (checkRows && history(db,id).length !== session.last_seq)) throw Error("TRANSCRIPT_LEDGER_INVALID");
    const archive = archives.get(id);
    if (session.imported !== (archive?.state === "live" ? archive.version : "none") || archive?.state === "deleting")
      throw Error("TRANSCRIPT_LEDGER_INVALID");
    referenced.add(id);
  }
  for (const [id,archive] of archives)
    if (archive.state === "live" && !referenced.has(id)) throw Error("TRANSCRIPT_LEDGER_INVALID");
  return {lineage:String(row.lineage),epoch:String(row.epoch),era:String(row.era),deletionFence:String(row.deletion_fence)};
}
function validateClosed(file: string): Generation {
  const db = new DatabaseSync(file,{readOnly:true});
  try { return verify(db,true); } finally { db.close(); }
}

// The 1A fixture is fed one verified pair at a time. Its synthetic sparse
// rewind controls are not rows of the production coordinator's event protocol.
function importLegacy(root: string, db: DatabaseSync, assertPrimary: () => void) {
  if (!plain(root,true)) return;
  const ledger = openSqliteTranscriptFixture(db);
  for (const id of fs.readdirSync(root).sort()) {
    assertPrimary();
    if (ephemeralConversations.has(id)) throw Error("TRANSCRIPT_LEGACY_CHANGED");
    const input = readLegacyArchive(root,id);
    if (!input) continue;
    if (input.snapshot) ledger.importLegacyPair(id,{jsonl:input.jsonl,snapshot:input.snapshot});
    else ledger.importLegacy(id,input.jsonl);
    db.prepare("INSERT INTO p12_incarnations VALUES(?,?)").run(id,randomUUID());
    db.prepare("INSERT INTO p12_archives VALUES(?,?,?,'live')").run(id,input.version,JSON.stringify(input.manifest));
  }
}

function verifyLegacy(root: string, db: DatabaseSync, assertPrimary: () => void) {
  const expected = archivedSources(db);
  const unseen = new Set([...expected].filter(([,row])=>row.state==="live").map(([id])=>id));
  const cleanupConflicts = new Set<string>();
  if (plain(root,true)) {
    for (const id of fs.readdirSync(root).sort()) {
      assertPrimary();
      const archived = expected.get(id);
      // An explicit deletion stays deleted. After completed cleanup, even if
      // the old name reappears, never treat it as another authorized cleanup.
      if (archived?.state === "deleted") { cleanupConflicts.add(id); continue; }
      if (archived?.state === "deleting") continue;
      if (ephemeralConversations.has(id)) throw Error("TRANSCRIPT_LEGACY_CHANGED");
      const input = readLegacyArchive(root,id);
      if (!input) continue;
      if (archived?.version !== input.version || JSON.stringify(archived.manifest) !== JSON.stringify(input.manifest))
        throw Error("TRANSCRIPT_LEGACY_CHANGED");
      unseen.delete(id);
    }
  }
  // A downgraded app may delete an archived conversation without writing a
  // tombstone. Absence is not proof of authorization to expose (or erase) it.
  if (unseen.size) throw Error("TRANSCRIPT_LEGACY_CHANGED");
  return cleanupConflicts;
}

function initialize(base: string, legacy: string, assertPrimary: () => void) {
  const stage=path.join(base,"seed-"+randomUUID());
  fs.mkdirSync(stage,{mode:0o700});
  const file=path.join(stage,dbLeaf);
  try {
    const db=new DatabaseSync(file);
    try {
      db.exec("PRAGMA synchronous=FULL");
      schema(db);
      db.prepare("INSERT INTO p12_owner VALUES(1,?,?,?,?)").run(randomUUID(),randomUUID(),randomUUID(),randomUUID());
      importLegacy(legacy,db,assertPrimary);
      verify(db,true);
      verifyLegacy(legacy,db,assertPrimary);
    } finally { db.close(); }
    assertPrimary();
    publishColdDirectory(stage,path.join(base,"active"));
  } catch (error) {
    if (plain(stage,true)) {
      for (const leaf of [file,file+"-journal"]) if (plain(leaf,false)) fs.unlinkSync(leaf);
      fs.rmdirSync(stage);
    }
    throw error;
  }
}

export function openSqliteTranscriptOwner(dataRoot: string, options: ColdTranscriptOptions) {
  const primary = () => requirePrimary(dataRoot,options);
  primary();
  if (!plain(dataRoot,true)) throw Error("TRANSCRIPT_PATH_NOT_OWNED");
  const base = path.join(dataRoot,"session-events"), active=path.join(base,"active"), file=path.join(active,dbLeaf);
  if (!plain(base,true)) fs.mkdirSync(base,{mode:0o700});
  const restore=coldTranscriptRestore(base,primary,validateClosed,options.onRestoreStep);

  const legacy = path.join(dataRoot,"transcripts");
  const owner = restore.activate(restoring=>{
    primary();
    if (!plain(active,true)) {
      if (fs.readdirSync(base).some(name=>!name.startsWith("seed-"))) throw Error("TRANSCRIPT_ACTIVE_MISSING");
      initialize(base,legacy,primary);
    }
    if (!plain(file,false)) throw Error("TRANSCRIPT_ACTIVE_MISSING");
    for (const suffix of ["-journal","-wal","-shm"]) plain(file+suffix,false);
    const db = new DatabaseSync(file);
    let meta: ReturnType<typeof verify>, legacyConflicts: Set<string>, previousEpoch:string;
    try {
      db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF");
      // https://sqlite.org/pragma.html#pragma_locking_mode : a PRAGMA response
      // alone proves nothing. A real write must commit before we publish the store.
      if (db.prepare("PRAGMA locking_mode=EXCLUSIVE").get()?.locking_mode !== "exclusive")
        throw Error("TRANSCRIPT_EXCLUSIVE_REQUIRED");
      meta = verify(db,false);
      legacyConflicts = verifyLegacy(legacy,db,primary);
      previousEpoch=meta.epoch;
      meta.epoch = randomUUID();
      if (restoring) meta.era=randomUUID();
      write(db,()=>{
        primary();
        if (db.prepare("UPDATE p12_owner SET epoch=?,era=? WHERE singleton=1").run(meta.epoch,meta.era).changes !== 1)
          throw Error("TRANSCRIPT_EXCLUSIVE_REQUIRED");
      });
    } catch (error) { db.close(); throw error; }
    let closed=false, pending=false;
    function check(writing=false) {
      if (closed) throw Error("TRANSCRIPT_OWNER_CLOSED");
      primary();
      if (writing && pending) throw Error("TRANSCRIPT_RESTORE_PENDING");
    }
    function read(session: string) {
      check();
      const entries=history(db,session);
      const head=db.prepare("SELECT head,last_seq FROM p12_sessions WHERE session=?").get(session);
      if ((head?.last_seq ?? 0)!==entries.length || (head?.head ?? null)!==(entries.length||null))
        throw Error("TRANSCRIPT_LEDGER_INVALID");
      return entries;
    }
    function incarnation(session: string,requireCurrent=false) {
      check(requireCurrent);
      const row=db.prepare("SELECT incarnation FROM p12_incarnations WHERE session=?").get(session);
      if (!row) throw Error("TRANSCRIPT_BATCH_INCARNATION_UNAVAILABLE");
      return createHash("sha256").update(meta.era + ":" + row.incarnation).digest("hex");
    }
    function evidence(session: string, byteLimit: number) {
      check();
      const state=db.prepare("SELECT last_seq FROM p12_sessions WHERE session=?").get(session);
      if (!state || !state.last_seq) return {status:"missing" as const};
      const size=db.prepare("SELECT sum(length(CAST(entry AS BLOB))+1) AS n FROM p12_events WHERE session=?").get(session);
      if (Number(size?.n)>byteLimit || Number(state.last_seq)>10000) return {status:"budget" as const};
      const list=read(session);
      const bytes=Buffer.from(list.map(entry=>JSON.stringify(entry)+"\n").join(""));
      if (bytes.length>byteLimit) return {status:"budget" as const};
      const id=incarnation(session);
      return {status:"read" as const,bytes,id,epoch:meta.epoch,check:()=>check()};
    }
    const archiveState = db.prepare("SELECT state,manifest FROM p12_archives WHERE session=?");
    function assertArchiveWrite(session: string) {
      if (!validArchiveId(session)) throw Error("TRANSCRIPT_PATH_NOT_OWNED");
      switch (archiveState.get(session)?.state) {
        case "deleting": throw Error(legacyConflicts.has(session) ? cleanupConflict : cleanupPending);
        case "deleted":
          if (archiveExists(legacy,session)) throw Error(cleanupConflict);
      }
    }
    // A trusted explicit workspace selection may create the canonical incarnation of an empty chat.
    // It writes no event, checkpoint, model turn, or workspace grant.
    function establishIncarnation(session:string):string {
      check(true);
      assertArchiveWrite(session);
      write(db,()=>{
        check(true);
        if(!db.prepare("SELECT session FROM p12_sessions WHERE session=?").get(session)){
          db.prepare("INSERT INTO p12_sessions(session,imported,imported_rows,last_seq) VALUES(?,'none',0,0)").run(session);
          db.prepare("INSERT INTO p12_incarnations VALUES(?,?)").run(session,randomUUID());
        }
      });
      return incarnation(session,true);
    }
    function append(session: string, entry: TranscriptEntry, prior: readonly TranscriptEntry[], consume: () => void) {
      check(true);
      assertArchiveWrite(session);
      const encoded=JSON.stringify(entry);
      const candidate=checkedEntry(JSON.parse(encoded),prior.length+1);
      validateHistory([...prior,candidate]);
      write(db,()=>{
        // No await or model call here. Re-read the exact predecessor on this
        // connection while the session's queue and the Main grant are held.
        const previous=prior.at(-1);
        const state=db.prepare(`SELECT s.head,s.last_seq,e.entry_id FROM p12_sessions s
          LEFT JOIN p12_events e ON e.session=s.session AND e.seq=s.head WHERE s.session=?`).get(session);
        if ((state?.last_seq ?? 0)!==prior.length || (state?.head ?? null)!==(previous?.seq ?? null)
            || (state?.entry_id ?? null)!==(previous?.id ?? null)) throw Error("MEMORY_CONTEXT_TRANSCRIPT_STALE");
        check(true);
        consume();
        if (!state) {
          db.prepare("INSERT INTO p12_sessions(session,imported,imported_rows,last_seq) VALUES(?,'none',0,0)").run(session);
          db.prepare("INSERT INTO p12_incarnations VALUES(?,?)").run(session,randomUUID());
        }
        db.prepare("INSERT INTO p12_events(session,seq,parent,entry,entry_id) VALUES(?,?,?,?,?)")
          .run(session,entry.seq,previous?.seq ?? null,encoded,entry.id);
        if (db.prepare("UPDATE p12_sessions SET head=?,last_seq=? WHERE session=? AND last_seq=?")
          .run(entry.seq,entry.seq,session,prior.length).changes!==1) throw Error("MEMORY_CONTEXT_TRANSCRIPT_STALE");
      });
    }
    function rotateDeletionFence(next: string) {
      db.prepare("UPDATE p12_owner SET deletion_fence=? WHERE singleton=1").run(next);
    }
    function cleanup(session: string, archive: ArchiveManifest) {
      check(true);
      try { finishLegacyDelete(legacy,session,archive,primary); }
      catch(error) {
        if ((error as Error).message === cleanupConflict) legacyConflicts.add(session);
        throw error;
      }
      const fence = randomUUID();
      write(db,()=>{
        check(true);
        if (db.prepare("UPDATE p12_archives SET state='deleted' WHERE session=? AND state='deleting'").run(session).changes!==1)
          throw Error("TRANSCRIPT_LEDGER_INVALID");
        rotateDeletionFence(fence);
      });
      meta.deletionFence = fence;
      legacyConflicts.delete(session);
    }
    function remove(session: string) {
      check(true);
      if (!validArchiveId(session)) throw Error("TRANSCRIPT_PATH_NOT_OWNED");
      const fence = randomUUID();
      let changed = false;
      write(db,()=>{
        check(true);
        db.prepare("UPDATE p12_sessions SET head=NULL WHERE session=?").run(session);
        db.prepare("DELETE FROM p12_events WHERE session=?").run(session);
        changed = db.prepare("DELETE FROM p12_sessions WHERE session=?").run(session).changes===1;
        db.prepare("UPDATE p12_archives SET state='deleting' WHERE session=? AND state='live'").run(session);
        if (changed) rotateDeletionFence(fence);
      });
      if (changed) meta.deletionFence = fence;
      const archive = archiveState.get(session);
      if (archive?.state === "deleting") cleanup(session,checkedManifest(archive.manifest));
      else if (archive?.state === "deleted" && archiveExists(legacy,session)) throw Error(cleanupConflict);
    }
    return {
      read,append,remove,incarnation,evidence,establishIncarnation,
      workspaceRestartEpoch(){check();return Object.freeze({previous:previousEpoch,current:meta.epoch});},
      reconcileDeletes() {
        // Cold restore must have committed before opening can move/delete any
        // legacy leaf. On a sharing violation leave the durable intent pending.
        for (const [session,archive] of archivedSources(db)) {
          if (archive.state !== "deleting") continue;
          try { cleanup(session,archive.manifest); }
          catch(error) {
            const code = (error as Error).message;
            if (code !== cleanupPending && code !== cleanupConflict) throw error;
            if (code === cleanupPending) console.warn("[TranscriptOwner] "+code);
          }
        }
        if (legacyConflicts.size) console.warn("[TranscriptOwner] "+cleanupConflict);
      },
      currentCodeIncarnation(session:string) {return incarnation(session,true)},
      stageRestore(bytes: Uint8Array) {
        check(true);
        if (db.isTransaction) throw Error("TRANSCRIPT_BUSY");
        restore.prepare(bytes,meta);
        pending=true;
      },
      close() { if (!closed) { db.close(); closed=true; } },
    };
  });
  try { owner.reconcileDeletes(); }
  catch(error) { owner.close(); throw error; }
  return owner;
}

export type TranscriptOwner = ReturnType<typeof openSqliteTranscriptOwner>;
