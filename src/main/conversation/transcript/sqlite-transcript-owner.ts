import {createHash, randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {publishColdDirectory} from "../../base/storage/cold-files";
import {ephemeralConversations} from "../../base/storage/ephemeral-conversations";
import type {TranscriptEntry} from "./conversation-transcript-types";
import {checkedEntry, createTranscriptLedgerTables, legacySourceDigest, openSqliteTranscriptFixture, validateHistory} from "./sqlite-transcript-fixture";
import {coldTranscriptRestore, dbLeaf, plain, requirePrimary, type ColdTranscriptOptions, type Generation} from "./sqlite-transcript-restore";

function schema(db: DatabaseSync) {
  createTranscriptLedgerTables(db);
  db.exec(`
    CREATE TABLE p12_owner (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      lineage TEXT NOT NULL, epoch TEXT NOT NULL, era TEXT NOT NULL
    ) STRICT;
    CREATE TABLE p12_incarnations (
      session TEXT PRIMARY KEY REFERENCES p12_sessions(session) ON DELETE CASCADE,
      incarnation TEXT NOT NULL UNIQUE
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
function verify(db: DatabaseSync, checkRows: boolean) {
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON");
  if (layout(db) !== expectedLayout() || db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete"
      || db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok"
      || db.prepare("PRAGMA foreign_key_check").get()) throw Error("TRANSCRIPT_LEDGER_INVALID");
  const row = db.prepare("SELECT lineage, epoch, era FROM p12_owner WHERE singleton=1").get();
  if (!row || ![row.lineage,row.epoch,row.era].every(id=>typeof id === "string" && /^[0-9a-f-]{36}$/.test(id)))
    throw Error("TRANSCRIPT_LEDGER_INVALID");
  const sessions = db.prepare(`SELECT s.session,s.last_seq,s.head,s.imported_rows,i.incarnation
    FROM p12_sessions s LEFT JOIN p12_incarnations i USING(session)`).all();
  for (const session of sessions) {
    const id = String(session.session);
    if (!id || id === "." || id === ".." || /[\\/:\x00-\x1f]/.test(id) || !session.incarnation
        || session.head !== (session.last_seq || null) || Number(session.imported_rows) > Number(session.last_seq)
        || (checkRows && history(db,id).length !== session.last_seq)) throw Error("TRANSCRIPT_LEDGER_INVALID");
  }
  return {lineage:String(row.lineage),epoch:String(row.epoch),era:String(row.era)};
}
function validateClosed(file: string): Generation {
  const db = new DatabaseSync(file,{readOnly:true});
  try { return verify(db,true); } finally { db.close(); }
}

function source(file: string) {
  if (!plain(file,false)) return undefined;
  const before=fs.statSync(file,{bigint:true}), fd=fs.openSync(file,"r");
  try {
    const bytes=fs.readFileSync(fd),after=fs.fstatSync(fd,{bigint:true});
    if (after.dev!==before.dev || after.ino!==before.ino || after.size!==BigInt(bytes.length)
        || after.size!==before.size || after.ctimeNs!==before.ctimeNs || after.mtimeNs!==before.mtimeNs)
      throw Error("TRANSCRIPT_LEGACY_CHANGED");
    return bytes;
  } finally { fs.closeSync(fd); }
}

// The 1A fixture's import is deliberately fed one trusted pair at a time. Its
// synthetic sparse rewind controls are NOT protocol rows: the real coordinator
// writes a single turn_rewind envelope and all physical rows stay contiguous.
function* legacySources(root: string, assertPrimary: () => void) {
  if (!plain(root,true)) return;
  const sessions = fs.readdirSync(root).sort();
  for (const id of sessions) {
    assertPrimary();
    const dir=path.join(root,id);
    if (!plain(dir,true) || ephemeralConversations.has(id)) throw Error("TRANSCRIPT_LEGACY_CHANGED");
    const jsonl = source(path.join(dir,"transcript.jsonl")), snapshot = source(path.join(dir,"snapshot.json"));
    if (!jsonl && !snapshot) continue;
    yield {id,jsonl:jsonl ?? Buffer.alloc(0),snapshot};
  }
}

function importLegacy(root: string, db: DatabaseSync, assertPrimary: () => void) {
  const ledger = openSqliteTranscriptFixture(db);
  for (const {id,jsonl,snapshot} of legacySources(root,assertPrimary)) {
    if (snapshot) ledger.importLegacyPair(id,{jsonl,snapshot});
    else ledger.importLegacy(id,jsonl);
    db.prepare("INSERT INTO p12_incarnations VALUES(?,?)").run(id,randomUUID());
  }
}

function verifyLegacy(root: string, db: DatabaseSync, assertPrimary: () => void) {
  // An older binary may have run between launches. Never ignore or merge a fork.
  const archived = db.prepare("SELECT imported FROM p12_sessions WHERE session=?");
  for (const {id,jsonl,snapshot} of legacySources(root,assertPrimary)) {
    if (archived.get(id)?.imported !== legacySourceDigest(jsonl,snapshot))
      throw Error("TRANSCRIPT_LEGACY_CHANGED");
  }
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
      db.prepare("INSERT INTO p12_owner VALUES(1,?,?,?)").run(randomUUID(),randomUUID(),randomUUID());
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

  return restore.activate(restoring=>{
    primary();
    if (!plain(active,true)) {
      if (fs.readdirSync(base).some(name=>!name.startsWith("seed-"))) throw Error("TRANSCRIPT_ACTIVE_MISSING");
      initialize(base,path.join(dataRoot,"transcripts"),primary);
    }
    if (!plain(file,false)) throw Error("TRANSCRIPT_ACTIVE_MISSING");
    for (const suffix of ["-journal","-wal","-shm"]) plain(file+suffix,false);
    const db = new DatabaseSync(file);
    let meta: ReturnType<typeof verify>;
    try {
      db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF");
      // https://sqlite.org/pragma.html#pragma_locking_mode : a PRAGMA response
      // alone proves nothing. A real write must commit before we publish the store.
      if (db.prepare("PRAGMA locking_mode=EXCLUSIVE").get()?.locking_mode !== "exclusive")
        throw Error("TRANSCRIPT_EXCLUSIVE_REQUIRED");
      meta = verify(db,false);
      verifyLegacy(path.join(dataRoot,"transcripts"),db,primary);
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
    function incarnation(session: string) {
      check();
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
    function append(session: string, entry: TranscriptEntry, prior: readonly TranscriptEntry[], consume: () => void) {
      check(true);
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
    function remove(session: string) {
      check(true);
      write(db,()=>{
        db.prepare("UPDATE p12_sessions SET head=NULL WHERE session=?").run(session);
        db.prepare("DELETE FROM p12_events WHERE session=?").run(session);
        db.prepare("DELETE FROM p12_sessions WHERE session=?").run(session);
      });
    }
    return {
      read,append,remove,incarnation,evidence,
      stageRestore(bytes: Uint8Array) {
        check(true);
        if (db.isTransaction) throw Error("TRANSCRIPT_BUSY");
        restore.prepare(bytes,{lineage:meta.lineage,epoch:meta.epoch});
        pending=true;
      },
      close() { if (!closed) { db.close(); closed=true; } },
    };
  });
}

export type TranscriptOwner = ReturnType<typeof openSqliteTranscriptOwner>;
