import {prepareV13MultiClaim} from "./v13-multi-claim";
import {PolicyRepository} from "../policy/policy-repository";
import {Suppression} from "../core/suppression";
import {subjectIndex} from "../core/subject-index";
import type {DatabaseSync,SQLInputValue} from "node:sqlite";
import type {FactView,SourceRef} from "../../../shared/memory-contracts";
import {RecordCodec} from "../core/record-codec";
import {FactRepository} from "../core/fact-repository";
import {revisionAudit,storeRevisionBody} from "../core/revision-bodies";
import {canonicalJson} from "../core/repository-types";

const bodySchema=`
 CREATE TABLE fact_revision_bodies(scope_key TEXT NOT NULL,id TEXT NOT NULL,fact_id TEXT NOT NULL,payload BLOB NOT NULL,PRIMARY KEY(id,scope_key),FOREIGN KEY(id,scope_key) REFERENCES fact_revisions(id,scope_key)) STRICT;
 CREATE INDEX fact_bodies_by_fact ON fact_revision_bodies(scope_key,fact_id);
 CREATE TRIGGER body_identity BEFORE INSERT ON fact_revision_bodies WHEN NOT EXISTS(SELECT 1 FROM fact_revisions WHERE scope_key=NEW.scope_key AND fact_id=NEW.fact_id AND id=NEW.id AND event_kind='assertion') OR EXISTS(SELECT 1 FROM fact_revisions WHERE scope_key=NEW.scope_key AND fact_id=NEW.fact_id AND event_kind='forget') BEGIN SELECT RAISE(ABORT,'invalid revision body'); END;
 CREATE TRIGGER bodies_no_update BEFORE UPDATE ON fact_revision_bodies BEGIN SELECT RAISE(ABORT,'immutable revision body'); END;
 CREATE TRIGGER bodies_only_forget BEFORE DELETE ON fact_revision_bodies WHEN NOT EXISTS(SELECT 1 FROM fact_revisions WHERE scope_key=OLD.scope_key AND fact_id=OLD.fact_id AND event_kind='forget') BEGIN SELECT RAISE(ABORT,'immutable revision body'); END;`;
type Provenance=Pick<FactView["provenance"],"candidateId"|"evidenceId">;
type Removed={scope:string;id:string;views:Pick<FactView,"provenance"|"sourceRef">[];subjects:Set<string>;generation:number;markerSeen:boolean};
const lookup=(scope:string,id:string)=>canonicalJson([scope,id]);
function invalid():never{throw Error("MEMORY_DATA_INVALID")}

/** The v13 encrypted ledger held entire assertions. Rebuild both FK-linked tables
 * under one exclusive writer transaction; do not add an UPDATE exception to the append-only ledger. */
export function migrateFactBodies(db:DatabaseSync,key:Uint8Array|undefined,recreate:()=>void):void{
 db.exec("BEGIN IMMEDIATE");
 try{
  if(!db.prepare("SELECT 1 FROM fact_revisions LIMIT 1").get()){
   if(db.prepare("SELECT 1 FROM policy_records LIMIT 1").get()){if(!key)invalid();prepareV13MultiClaim(db,new RecordCodec(key));}
   db.exec(bodySchema);db.exec("PRAGMA user_version=14; COMMIT");return;
  }
  if(!key)invalid();
  // Unknown extensions on replaced tables must not silently disappear.
  const owned=new Set(["fact_revision_identity","revisions_no_update","revisions_no_delete","revision_identity","current_subject_identity","current_identity_INSERT","current_identity_UPDATE",
   ...["current_facts","fact_revisions"].flatMap(t=>["INSERT","UPDATE"].map(op=>"state_"+t+"_"+op))]);
  const base=["id","scope_key","revision","source_id","parent_id","state","payload"];
  for(const [table,columns] of [["current_facts",[...base,"subject_index"]],["fact_revisions",[...base,"fact_id","event_kind"]]] as const){
   const found=db.prepare("SELECT name FROM pragma_table_xinfo(?)").all(table);
   if(found.length!==columns.length||found.some(r=>!(columns as readonly string[]).includes(r.name as string)))throw Error("MEMORY_SCHEMA_UNSUPPORTED");
  }
  const other=db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name IN ('fact_revisions','current_facts') AND type IN ('trigger','index') AND sql IS NOT NULL").all();
  if(other.some(r=>!owned.has(r.name as string)))throw Error("MEMORY_SCHEMA_UNSUPPORTED");
  // Do not let an unknown extension's foreign key cascade while replacing its parent.
  for(const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('current_facts','fact_revisions')").all()){
   if(db.prepare("SELECT 1 FROM pragma_foreign_key_list(?) WHERE lower([table]) IN ('fact_revisions','current_facts')").get(row.name))throw Error("MEMORY_SCHEMA_UNSUPPORTED");
  }
  const codec=new RecordCodec(key),removed=new Map<string,Removed>();
  const split=prepareV13MultiClaim(db,codec);
  db.exec(`CREATE TEMP TABLE f1_old_current AS SELECT * FROM current_facts; CREATE TEMP TABLE f1_old_revisions AS SELECT * FROM fact_revisions;
   DROP TABLE current_facts; DROP TABLE fact_revisions`);
  recreate();db.exec(bodySchema);
  for(const r of db.prepare("SELECT id,scope_key FROM f1_old_current WHERE state='forgotten' AND subject_index IS NOT NULL").iterate()){
   const scope=r.scope_key as string,id=r.id as string;removed.set(lookup(scope,id),{scope,id,views:[],subjects:new Set(),generation:0,markerSeen:false});
  }
  const put=db.prepare("INSERT INTO fact_revisions(id,scope_key,revision,source_id,parent_id,state,payload,fact_id,event_kind) VALUES(?,?,?,?,?,?,?,?,?)");
  for(const r of db.prepare("SELECT * FROM f1_old_revisions ORDER BY CASE WHEN event_kind IN ('forget','supersession') THEN 1 ELSE 0 END,rowid").iterate()){
   const scope=r.scope_key as string,id=r.id as string;let payload:SQLInputValue=r.payload,live:FactView|undefined;
   if(r.event_kind==="assertion"){
    const v=codec.open<FactView>("fact_revisions",scope,id,r.payload);
    if(v.factId!==r.fact_id||v.revision!==r.revision||v.sourceRef.sourceId!==r.source_id||!v.provenance||typeof v.assertion!=="string")invalid();
    payload=codec.seal("fact_revisions",scope,id,revisionAudit(v));const forgotten=removed.get(lookup(scope,v.factId));
    if(forgotten){forgotten.views.push({sourceRef:v.sourceRef,provenance:v.provenance});forgotten.subjects.add(v.subjectKey)}else{split(scope,v.factId,v);live=v;}
   }
   put.run(id,scope,r.revision,r.source_id,r.parent_id,r.state,payload,r.fact_id,r.event_kind);
   if(live)storeRevisionBody(db,codec,scope,id,live);
  }
  const current=db.prepare("INSERT INTO current_facts(id,scope_key,revision,source_id,parent_id,state,payload,subject_index) VALUES(?,?,?,?,?,?,?,?)");
  for(const r of db.prepare("SELECT * FROM f1_old_current").iterate()){
   const scope=r.scope_key as string,id=r.id as string,forgot=removed.has(lookup(scope,id));
   let payload=r.payload;
   if(forgot)codec.open("current_facts",scope,id,payload);
   else if(r.subject_index!==null&&r.state==="active"){
    const p=codec.open<{view:FactView}>("current_facts",scope,id,payload);
    if(split(scope,id,p.view))payload=codec.seal("current_facts",scope,id,p);
   }
   current.run(id,scope,r.revision,r.source_id,r.parent_id,r.state,forgot?codec.seal("current_facts",scope,id,{visibility:"forgotten"}):payload,r.subject_index);
  }
  redactPriorForget(db,codec,key,removed);
  if(db.prepare("PRAGMA foreign_key_check").get())invalid();
  db.exec("DROP TABLE temp.f1_old_current; DROP TABLE temp.f1_old_revisions; PRAGMA user_version=14; COMMIT");
 }catch(error){db.exec("ROLLBACK");throw error}
}
function redactPriorForget(db:DatabaseSync,codec:RecordCodec,key:Uint8Array,removed:Map<string,Removed>){
 if(!removed.size)return;
 const repository=new FactRepository(db,key);
 for(const r of db.prepare("SELECT scope_key,id,payload FROM deletion_markers").iterate()){
  const scope=r.scope_key as string,id=r.id as string, m=codec.open<{factId:string;generation?:number;subjects?:string[];subjectTokens?:string[];origins?:SourceRef[]}>("deletion_markers",scope,id,r.payload), target=removed.get(lookup(scope,m.factId));
  if(!target)continue;target.markerSeen=true;target.generation=m.generation??0;
  {m.origins??=target.views.flatMap(v=>[v.sourceRef,v.provenance.activationSourceRef]);m.subjectTokens??=[...new Set([...(m.subjects??[]),...target.subjects].map(s=>subjectIndex(key,s).toString("hex")))];delete m.subjects;
   db.prepare("UPDATE deletion_markers SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("deletion_markers",scope,id,m),scope,id);}
 }
 for(const target of removed.values()){
  if(!target.markerSeen||!target.views.length||!db.prepare("SELECT 1 FROM fact_revisions WHERE scope_key=? AND fact_id=? AND event_kind='forget'").get(target.scope,target.id))invalid();
  repository.forgetInputs(target.scope,target.views.map(v=>v.provenance));
 }
 interface OldPolicy {id:string;state:string;revision:number;generation:number;actorKey:string;factId:string|null;sourceRef:SourceRef;evidenceId:string|null;fact:{subjectKey:string}}
 const owners=new Map<string,Set<string>>(),policy=new PolicyRepository(db,key),suppression=new Suppression(db,key);
 // Explicit ownership by fact ID comes first. An unbound candidate additionally
 // requires matching actor, previously invalidated slot, and a pre-forget generation.
 const rows=()=>db.prepare("SELECT id,scope_key,payload FROM policy_records ORDER BY scope_key,id").iterate();
 for(const r of rows()){const scope=r.scope_key as string,p=codec.open<OldPolicy>("policy-record",scope,r.id as string,r.payload);
  if(p.factId&&removed.has(lookup(scope,p.factId))){const k=lookup(scope,p.actorKey),ids=owners.get(k)??new Set<string>();ids.add(p.factId);owners.set(k,ids)}}
 for(const r of rows()){
  const scope=r.scope_key as string,id=r.id as string,p=codec.open<OldPolicy>("policy-record",scope,id,r.payload);
  if(p.state==="forgotten")continue;
  const direct=!!p.factId&&removed.has(lookup(scope,p.factId)),indirect=!p.factId&&p.state==="invalidated"&&[...(owners.get(lookup(scope,p.actorKey))??[])].some(fid=>{
   const target=removed.get(lookup(scope,fid))!;return p.generation<target.generation&&target.subjects.has(p.fact.subjectKey)});
  if(!direct&&!indirect)continue;
  if(p.id!==id||typeof p.actorKey!=="string"||!p.sourceRef?.sourceId)invalid();
  const targets=direct?[removed.get(lookup(scope,p.factId!))!]:[...(owners.get(lookup(scope,p.actorKey))??[])].map(fid=>removed.get(lookup(scope,fid))!).filter(target=>p.generation<target.generation&&target.subjects.has(p.fact.subjectKey));
  for(const target of targets){
   const refs=policy.forgetSaved(scope,p.actorKey,p.fact.subjectKey,target.generation);
   suppression.includeOrigins(scope,target.id,[p.sourceRef,...refs]);
  }
  repository.forgetInputs(scope,[{candidateId:p.id,evidenceId:p.evidenceId} satisfies Provenance]);
  const tomb={id,revision:p.revision+1,state:"forgotten",actorKey:p.actorKey,factId:p.factId,sourceRef:p.sourceRef,generation:p.generation};
  db.prepare("UPDATE policy_records SET revision=?,payload=? WHERE scope_key=? AND id=?").run(tomb.revision,codec.seal("policy-record",scope,id,tomb),scope,id);
 }
}
