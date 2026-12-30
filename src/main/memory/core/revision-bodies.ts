import type {DatabaseSync} from "node:sqlite";
import type {FactView} from "../../../shared/memory-contracts";
import {RecordCodec} from "./record-codec";
import {canonicalJson} from "./repository-types";
/** Historical metadata is append-only. Its removable body never stores a separate raw transcript. */
export function revisionAudit(v:FactView){
 return {format:"assertion-audit-v1",factId:v.factId,revision:v.revision,recordedAt:v.recordedAt,acceptedAt:v.acceptedAt,sourceRef:v.sourceRef,provenance:v.provenance};
}
export function storeRevisionBody(db:DatabaseSync,codec:RecordCodec,scope:string,id:string,view:FactView){
 db.prepare("INSERT INTO fact_revision_bodies(scope_key,id,fact_id,payload) VALUES(?,?,?,?)")
 .run(scope,id,view.factId,codec.seal("fact-revision-body",scope,id,view));
}
export function revisionView(db:DatabaseSync,codec:RecordCodec,scope:string,id:string,payload:unknown):FactView{
 const audit=codec.open<ReturnType<typeof revisionAudit>>("fact_revisions",scope,id,payload);
 const row=db.prepare("SELECT payload FROM fact_revision_bodies WHERE scope_key=? AND id=? AND fact_id=?").get(scope,id,audit.factId);
 if(!row)throw Error("MEMORY_DATA_INVALID");
 const v=codec.open<FactView>("fact-revision-body",scope,id,row.payload);
 if(canonicalJson(revisionAudit(v))!==canonicalJson(audit))throw Error("MEMORY_DATA_INVALID");return v;
}
