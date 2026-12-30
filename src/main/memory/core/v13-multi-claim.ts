import {isolateOverlappingEvidence,type QuotedClaim} from "./overlapping-evidence";
import type {DatabaseSync} from "node:sqlite";
import type {FactDraft} from "../../../shared/memory-contracts";
import {extractMaintenance,singleClaimText} from "../policy/maintenance-extractor";
import {policySubjectKey} from "../policy/fact-identity";
import {RecordCodec} from "./record-codec";
type Owner=QuotedClaim&{projectKey?:string;factId?:string;fact?:FactDraft;extraction?:{text:string}};
const index=(scope:string,id:string)=>JSON.stringify([scope,id]);

/** Split only old copies for which the pinned grammar and authenticated owner
 * identify exactly one claim. Never use substring deletion or infer ownership
 * from the text/source of an unlinked piece of evidence. */
export function prepareV13MultiClaim(db:DatabaseSync,codec:RecordCodec){
 type Binding=QuotedClaim&{factId?:string;projectKey?:string};
 const byFact=new Map<string,Binding[]>(),byCandidate=new Map<string,Binding>();
 const quoted=new Map<string,Binding[]>();
 const rows=db.prepare("SELECT scope_key,id,payload FROM policy_records ORDER BY scope_key,id").iterate();
 const split=(owner:Binding,subject:string,text:string)=>{
  const parsed=extractMaintenance(text);
  if(parsed.kind!=="claims"||parsed.claims.length<2)return text;
  const match=parsed.claims.filter(c=>policySubjectKey(owner.actorKey,c.attribute,c.context,c.cardinality,c.value,owner.projectKey)===subject);
  return match.length===1?singleClaimText(match[0],text):text;
 };
 const evidenceOwners=new Map<string,{scope:string;id:string;owners:Binding[]}>();
 for(const row of rows){
  const scope=row.scope_key as string,id=row.id as string,o=codec.open<Owner>("policy-record",scope,id,row.payload);
  if(!o.actorKey||o.id!==id||!o.fact||!o.extraction)continue;
  const binding:Binding={id:o.id,actorKey:o.actorKey,projectKey:o.projectKey,factId:o.factId,evidenceId:o.evidenceId,sourceRef:o.sourceRef,evidenceSpan:o.evidenceSpan,fact:{subjectKey:o.fact.subjectKey}};
  if(o.evidenceSpan){const claims=quoted.get(scope)??[];claims.push(binding);quoted.set(scope,claims)}
  byCandidate.set(index(scope,id),binding);
  if(o.factId){const k=index(scope,o.factId),owners=byFact.get(k)??[];owners.push(binding);byFact.set(k,owners)}
  if(o.evidenceId){const k=index(scope,o.evidenceId),e=evidenceOwners.get(k)??{scope,id:o.evidenceId,owners:[]};e.owners.push(binding);evidenceOwners.set(k,e)}
  const assertion=split(o,o.fact.subjectKey,o.fact.assertion),text=split(o,o.fact.subjectKey,o.extraction.text);
  if(assertion===o.fact.assertion&&text===o.extraction.text)continue;
  o.fact.assertion=assertion;o.extraction.text=text;
  db.prepare("UPDATE policy_records SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("policy-record",scope,id,o),scope,id);
 }
 for(const [scope,claims] of quoted)isolateOverlappingEvidence(db,codec,scope,claims);
 for(const row of db.prepare("SELECT id,scope_key,payload FROM candidates").iterate()){
  const scope=row.scope_key as string,id=row.id as string,o=byCandidate.get(index(scope,id));if(!o)continue;
  const val=codec.open<{fact?:FactDraft}>("candidates",scope,id,row.payload);if(!val.fact)continue;
  const text=split(o,val.fact.subjectKey,val.fact.assertion);if(text===val.fact.assertion)continue;
  val.fact.assertion=text;db.prepare("UPDATE candidates SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("candidates",scope,id,val),scope,id);
 }
 for(const {scope,id,owners} of evidenceOwners.values()){
  const r=db.prepare("SELECT payload FROM evidence WHERE scope_key=? AND id=?").get(scope,id);if(!r)continue;
  const val=codec.open<{text?:string}>("evidence",scope,id,r.payload);if(typeof val.text!=="string")continue;
  const links=db.prepare("SELECT id FROM candidates WHERE scope_key=? AND parent_id=?").all(scope,id);
  if(links.some(l=>!owners.some(o=>o.id===l.id)))continue;
  const results=new Set(owners.map(o=>split(o,o.fact!.subjectKey,val.text!)));
  if(results.size!==1)continue;
  const [text]=results;if(text===val.text)continue;
  val.text=text;db.prepare("UPDATE evidence SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("evidence",scope,id,val),scope,id);
 }
 return (scope:string,factId:string,view:FactDraft)=>{
  const owners=byFact.get(index(scope,factId));if(!owners)return false;
  const resolved=new Set(owners.map(o=>split(o,view.subjectKey,view.assertion)));if(resolved.size!==1)return false;
  const [text]=resolved;if(text===view.assertion)return false;view.assertion=text;return true;
 };
}
