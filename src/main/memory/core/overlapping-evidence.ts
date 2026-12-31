import type {DatabaseSync} from "node:sqlite";
import type {SourceRef} from "../../../shared/memory-contracts";
import {RecordCodec} from "./record-codec";
import {canonicalJson} from "./repository-types";
export type QuotedClaim={id:string;actorKey:string;sourceRef?:SourceRef;evidenceId?:string|null;fact?:{subjectKey:string};evidenceSpan?:{start:number;end:number}};
/** Do not copy another independently identified fact into an evidence quote.
 * Retain the original bound source and its exact span, never invent a substitute quote. */
export function isolateOverlappingEvidence(db:DatabaseSync,codec:RecordCodec,scope:string,claims:QuotedClaim[]):void{
 if(!db.isTransaction)throw Error("MEMORY_TRANSACTION_REQUIRED");
 const groups=new Map<string,QuotedClaim[]>();
 for(const claim of claims){
  const span=claim.evidenceSpan;
  if(!claim.evidenceId||!claim.fact||!claim.sourceRef||!span||!Number.isSafeInteger(span.start)||!Number.isSafeInteger(span.end)||span.start<0||span.start>=span.end)continue;
  const key=canonicalJson([claim.actorKey,claim.sourceRef]),group=groups.get(key)??[];
  group.push(claim);groups.set(key,group);
 }
 for(const group of groups.values())for(const c of group){
  const span=c.evidenceSpan!;
  if(!group.some(o=>o.fact!.subjectKey!==c.fact!.subjectKey&&span.start<o.evidenceSpan!.end&&o.evidenceSpan!.start<span.end))continue;
  const id=c.evidenceId!,row=db.prepare("SELECT payload FROM evidence WHERE scope_key=? AND id=?").get(scope,id);if(!row)continue;
  const body=codec.open<{text?:string;sourceRef?:SourceRef;sourceSpan?:typeof span}>("evidence",scope,id,row.payload);
  if(!body.sourceRef||canonicalJson(body.sourceRef)!==canonicalJson(c.sourceRef)||typeof body.text!=="string"||body.text.length!==span.end-span.start)continue;
  delete body.text;body.sourceSpan=span;
  db.prepare("UPDATE evidence SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("evidence",scope,id,body),scope,id);
 }
}
