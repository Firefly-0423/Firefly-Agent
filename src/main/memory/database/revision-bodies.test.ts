import {DatabaseSync} from "node:sqlite";

import {it,expect} from "vitest";
import {openMemoryRepository} from "./repository";
import {RecordCodec} from "../core/record-codec";
import {initializeSchema} from "./schema";
import {restoreV13Fixture} from "../core/v13-forget.test-support";
it("migrates a real synthetic v13 writer: old forgotten revisions lose text, live history remains readable and audit remains append-only",()=>{
 const f=restoreV13Fixture(),{file,meta,key}=f,scope="scope-a";
 try{
  const read=()=>new DatabaseSync(file,{readOnly:true});const old=read();
  try{expect(old.prepare("PRAGMA user_version").get()?.user_version).toBe(13);
   expect(old.prepare("SELECT count(*) AS n FROM fact_revisions WHERE fact_id=? AND event_kind='assertion'").get(meta.forgotten)?.n).toBe(2);
  }finally{old.close()}
  for(let i=0;i<2;i++){
   const repo=openMemoryRepository({databasePath:file,key});
   try{expect(repo.history(scope,meta.active)).toEqual(meta.activeHistory);
    expect(()=>repo.history(scope,meta.forgotten)).toThrow("MEMORY_FACT_NOT_FOUND");
    const revisions=repo.readRows("fact_revisions",scope).filter(r=>(r.payload as {factId:string}).factId===meta.forgotten);
    expect(revisions).toHaveLength(4);expect(JSON.stringify(revisions)).not.toMatch(/I prefer English|I prefer Chinese/);
    const oldPolicy=new DatabaseSync(file,{readOnly:true});try{
     const records=oldPolicy.prepare("SELECT id,payload FROM policy_records WHERE scope_key=?").all(scope)
      .map(r=>new RecordCodec(key).open<{factId?:string;state:string}>("policy-record",scope,r.id as string,r.payload)).filter(r=>r.factId===meta.forgotten);
     expect(records).toHaveLength(1);expect(records[0].state).toBe("forgotten");
     expect(oldPolicy.prepare("SELECT count(*) AS n FROM fact_revision_bodies WHERE scope_key=? AND fact_id=?").get(scope,meta.forgotten)?.n).toBe(0);
    }finally{oldPolicy.close()}
   }finally{repo.close()}
  }
  const db=new DatabaseSync(file);try{
   for(const sql of ["UPDATE fact_revisions SET state=state WHERE fact_id=?","DELETE FROM fact_revisions WHERE fact_id=?"])
    expect(()=>db.prepare(sql).run(meta.active)).toThrow("immutable revision");
   for(const sql of ["UPDATE fact_revision_bodies SET payload=payload WHERE fact_id=?","DELETE FROM fact_revision_bodies WHERE fact_id=?"])
    expect(()=>db.prepare(sql).run(meta.active)).toThrow("immutable revision body");
   expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  }finally{db.close()}
 }finally{f.close()}
});

it("rolls back a stopped v13 conversion without a half-redacted ledger or changed version",()=>{
 const f=restoreV13Fixture(),db=new DatabaseSync(f.file);
 try{
  const id=db.prepare("SELECT database_id FROM memory_metadata").get()!.database_id as string;
  const before=()=>db.prepare("SELECT id,payload FROM fact_revisions ORDER BY id").all();
  const original=before(),rows=db.prepare("SELECT id,payload FROM policy_records ORDER BY id").all();
  const interrupted={prepare:db.prepare.bind(db),get isTransaction(){return db.isTransaction},exec(sql:string){
   if(sql.includes("DROP TABLE temp.f1_old_current"))throw Error("SYNTHETIC_STOP_BEFORE_COMMIT");db.exec(sql);
  }};
  expect(()=>initializeSchema(interrupted as unknown as DatabaseSync,id,f.key)).toThrow("SYNTHETIC_STOP_BEFORE_COMMIT");
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(13);expect(before()).toEqual(original);
  expect(db.prepare("SELECT id,payload FROM policy_records ORDER BY id").all()).toEqual(rows);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='fact_revision_bodies'").get()).toBeUndefined();
  expect(()=>db.prepare("UPDATE fact_revisions SET state=state WHERE fact_id=?").run(f.meta.active)).toThrow("immutable revision");
  initializeSchema(db,id,f.key);expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(14);
 }finally{db.close();f.close()}
});
it("preserves an unknown v13 column instead of silently dropping it during migration",()=>{
 const f=restoreV13Fixture(),db=new DatabaseSync(f.file);try{
  db.exec("ALTER TABLE current_facts ADD COLUMN local_extension TEXT");
  const id=db.prepare("SELECT database_id FROM memory_metadata").get()!.database_id as string;
  expect(()=>initializeSchema(db,id,f.key)).toThrow("MEMORY_SCHEMA_UNSUPPORTED");
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(13);
  expect(db.prepare("SELECT local_extension FROM current_facts LIMIT 1").get()).toBeDefined();
 }finally{db.close();f.close()}
});

it("removes old deterministic multi-claim contamination from the retained sibling but keeps its independent history",()=>{
 const f=restoreV13Fixture("v13-mixed-forget");try{
  const repo=openMemoryRepository({databasePath:f.file,key:f.key});try{
   expect(repo.history("scope-a",f.meta.active).map(v=>v.assertion)).toEqual(["I know Rust"]);
   const db=new DatabaseSync(f.file,{readOnly:true});try{
    const raw=(table:string,type:string)=>db.prepare("SELECT id,payload FROM "+table+" WHERE scope_key=?").all("scope-a").map(r=>new RecordCodec(f.key).open(type,"scope-a",r.id as string,r.payload));
    for(const [t,type] of [["evidence","evidence"],["candidates","candidates"],["policy_records","policy-record"],["current_facts","current_facts"]]){
     expect(JSON.stringify(raw(t,type))).not.toMatch(/I know Python and Rust/i);
    }
   }finally{db.close()}
  }finally{repo.close()}
 }finally{f.close()}
});

it("documents v13 candidate-revision loss: old evidence has no recorded fact or candidate identity",()=>{
 const f=restoreV13Fixture("v13-mixed-forget"),db=new DatabaseSync(f.file,{readOnly:true});try{
  const row=db.prepare("SELECT id,payload,parent_id FROM evidence WHERE scope_key=? AND source_id=?").get("scope-a",f.meta.oldEvidenceSource!.sourceId)!;
  expect(row.parent_id).toBeNull();
  expect(new RecordCodec(f.key).open("evidence","scope-a",row.id as string,row.payload)).toEqual({sourceRef:f.meta.oldEvidenceSource,text:"I prefer bash"});
  expect(db.prepare("SELECT id FROM candidates WHERE scope_key=? AND parent_id=?").all("scope-a",row.id)).toEqual([]);
  const policies=db.prepare("SELECT id,payload FROM policy_records WHERE scope_key=?").all("scope-a").map(r=>new RecordCodec(f.key).open("policy-record","scope-a",r.id as string,r.payload));
  const assertions=db.prepare("SELECT id,payload FROM fact_revisions WHERE scope_key=? AND event_kind='assertion'").all("scope-a").map(r=>new RecordCodec(f.key).open("fact_revisions","scope-a",r.id as string,r.payload));
  expect(JSON.stringify([policies,assertions])).not.toContain(row.id);
 }finally{db.close();f.close()}
});

it("migrates still-attributed old natural evidence after the surviving fact was normally corrected",()=>{
 const f=restoreV13Fixture("v13-natural-corrected-forget"),scope="scope-a";
 try{
  const readEvidence=()=>{const db=new DatabaseSync(f.file,{readOnly:true});try{return db.prepare("SELECT id,payload FROM evidence WHERE scope_key=?").all(scope).map(r=>new RecordCodec(f.key).open("evidence",scope,r.id as string,r.payload))}finally{db.close()}};
  expect(readEvidence()).toContainEqual(expect.objectContaining({sourceRef:f.meta.oldEvidenceSource,text:"I use Vim, I prefer English for our chats"}));
  for(let i=0;i<2;i++){
   const repo=openMemoryRepository({databasePath:f.file,key:f.key});try{
   expect(repo.history(scope,f.meta.active)).toEqual(f.meta.activeHistory);
   expect(repo.history(scope,f.meta.independent!)).toHaveLength(1);
   expect(()=>repo.history(scope,f.meta.forgotten)).toThrow("MEMORY_FACT_NOT_FOUND");
   expect(JSON.stringify(readEvidence())).not.toContain("English");
   expect(readEvidence()).toContainEqual({sourceRef:f.meta.oldEvidenceSource,quoteOmitted:true});
   expect(readEvidence()).toContainEqual(expect.objectContaining({sourceRef:f.meta.oldEvidenceSource,text:"I like tea"}));
   }finally{repo.close()}
  }
 }finally{f.close()}
});
