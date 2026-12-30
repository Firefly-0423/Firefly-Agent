import {isolateOverlappingEvidence,type QuotedClaim} from "../core/overlapping-evidence";
import type {DatabaseSync} from "node:sqlite";
import type {FactDraft,FactView,SourceRef} from "../../../shared/memory-contracts";
import {extractMaintenance,singleClaimText} from "../policy/maintenance-extractor";
import {policySubjectKey} from "../policy/fact-identity";
import {RecordCodec} from "../core/record-codec";
import {canonicalJson} from "../core/repository-types";
type Owner=QuotedClaim&{projectKey?:string;factId?:string;fact?:FactDraft;extraction?:{text:string};typed?:unknown};
type Binding=QuotedClaim&{factId?:string;projectKey?:string;natural?:boolean};
const index=(scope:string,id:string)=>JSON.stringify([scope,id]);

/** A corrected v13 policy row points at its latest statement, not its first
 * evidence. The authenticated original candidate and revision still bind the
 * historical quote. Omit a retained quote only when it contains the complete
 * independently forgotten quote from precisely the same bound source.
 * Unknown old coordinates remain unknown; do not inspect/reconstruct F0. */
function isolateCorrectedNaturalEvidence(db:DatabaseSync,codec:RecordCodec,byCandidate:Map<string,Binding>){
 type Original={scope:string;id:string;slot:string;forgotten:boolean;changed:boolean;span?:{start:number;end:number};text:string;body:{sourceRef:SourceRef;text?:string;sourceSpan?:{start:number;end:number};quoteOmitted?:true}};
 const groups=new Map<string,Original[]>();
 const first=db.prepare("SELECT r.scope_key,r.id,r.fact_id,r.source_id,r.payload,c.state AS fact_state FROM fact_revisions r JOIN current_facts c ON c.scope_key=r.scope_key AND c.id=r.fact_id WHERE r.event_kind='assertion' AND r.revision=1");
 const candidate=db.prepare("SELECT source_id,parent_id,payload FROM candidates WHERE scope_key=? AND id=?");
 const evidence=db.prepare("SELECT source_id,payload FROM evidence WHERE scope_key=? AND id=?");
 const links=db.prepare("SELECT id FROM candidates WHERE scope_key=? AND parent_id=?");
 for(const r of first.iterate()){
  const scope=r.scope_key as string,view=codec.open<FactView>("fact_revisions",scope,r.id as string,r.payload);
  const {candidateId,evidenceId}=view.provenance;
  if(!candidateId||!evidenceId||view.factId!==r.fact_id||view.revision!==1||view.sourceRef.sourceId!==r.source_id)continue;
  const owner=byCandidate.get(index(scope,candidateId));
  if(!owner?.natural||owner.factId!==view.factId||owner.evidenceId!==evidenceId)continue;
  const c=candidate.get(scope,candidateId),e=evidence.get(scope,evidenceId);
  if(!c||!e||c.parent_id!==evidenceId||c.source_id!==r.source_id||e.source_id!==r.source_id)continue;
  const p=codec.open<{fact:FactDraft;sourceRef:SourceRef}>("candidates",scope,candidateId,c.payload);
  const body=codec.open<Original["body"]>("evidence",scope,evidenceId,e.payload);
  const source=canonicalJson(view.sourceRef);
  if(p.fact?.subjectKey!==view.subjectKey||canonicalJson(p.sourceRef)!==source||canonicalJson(body.sourceRef)!==source||typeof body.text!=="string"||!body.text)continue;
  if(links.all(scope,evidenceId).some(l=>l.id!==candidateId))continue;
  const key=canonicalJson([scope,owner.actorKey,view.sourceRef]),group=groups.get(key)??[];
  const changed=canonicalJson(owner.sourceRef)!==source;
  const recordedSpan=owner.evidenceSpan;
  const span=!changed&&recordedSpan&&Number.isSafeInteger(recordedSpan.start)&&recordedSpan.start>=0&&Number.isSafeInteger(recordedSpan.end)&&recordedSpan.end-recordedSpan.start===body.text.length?recordedSpan:undefined;
  group.push({scope,id:evidenceId,slot:view.subjectKey,forgotten:r.fact_state==="forgotten",changed,span,text:body.text,body});groups.set(key,group);
 }
 for(const group of groups.values())for(const item of group){
  if(item.forgotten||!group.some(o=>o.forgotten&&o.slot!==item.slot&&(item.changed||o.changed)&&item.text.includes(o.text)))continue;
  delete item.body.text;if(item.span)item.body.sourceSpan=item.span;else item.body.quoteOmitted=true;
  db.prepare("UPDATE evidence SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("evidence",item.scope,item.id,item.body),item.scope,item.id);
 }
}

/** Split only old copies for which the pinned grammar and authenticated owner
 * identify exactly one claim. Never use substring deletion or infer ownership
 * from the text/source of an unlinked piece of evidence. */
export function prepareV13MultiClaim(db:DatabaseSync,codec:RecordCodec){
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
  const binding:Binding={id:o.id,actorKey:o.actorKey,projectKey:o.projectKey,factId:o.factId,evidenceId:o.evidenceId,sourceRef:o.sourceRef,evidenceSpan:o.evidenceSpan,fact:{subjectKey:o.fact.subjectKey},natural:!!o.typed&&!!o.evidenceSpan};
  if(o.evidenceSpan){const claims=quoted.get(scope)??[];claims.push(binding);quoted.set(scope,claims)}
  byCandidate.set(index(scope,id),binding);
  if(o.factId){const k=index(scope,o.factId),owners=byFact.get(k)??[];owners.push(binding);byFact.set(k,owners)}
  if(o.evidenceId){const k=index(scope,o.evidenceId),e=evidenceOwners.get(k)??{scope,id:o.evidenceId,owners:[]};e.owners.push(binding);evidenceOwners.set(k,e)}
  const assertion=split(o,o.fact.subjectKey,o.fact.assertion),text=split(o,o.fact.subjectKey,o.extraction.text);
  if(assertion===o.fact.assertion&&text===o.extraction.text)continue;
  o.fact.assertion=assertion;o.extraction.text=text;
  db.prepare("UPDATE policy_records SET payload=? WHERE scope_key=? AND id=?").run(codec.seal("policy-record",scope,id,o),scope,id);
 }
 isolateCorrectedNaturalEvidence(db,codec,byCandidate);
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
