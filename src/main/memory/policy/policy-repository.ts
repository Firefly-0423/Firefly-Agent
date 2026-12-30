import {isolateOverlappingEvidence} from "../core/overlapping-evidence";
import {classifyExplicitMemoryCommand,type ExplicitCommandResult} from "./explicit-command";
import {parseSensitiveDirective,sensitiveConfirmationStatement,SENSITIVE_PENDING_REASON,SENSITIVE_SETTINGS_SESSION,type SensitiveCategory,type SensitiveDirective} from "./sensitive-directive";
import {singleClaimText} from "./maintenance-extractor";
import {MemoryBatchRepository} from "./memory-batch-repository";
import {extractMaintenance,MAINTENANCE_VERSION,type MaintenanceClaim,type ContextKey,type MaintenanceExtraction} from "./maintenance-extractor";
import {createHash,createHmac,randomUUID} from "node:crypto";
import type {DatabaseSync} from "node:sqlite";
import type {BoundSourceRef,FactDraft,FactView,SourceRef,TypedUserFact} from "../../../shared/memory-contracts";
import type {NaturalAutomationConfig} from "../../../shared/memory-automation-contracts";
import {objectFields,parseInternalId,parseSourceRef,positiveRevision,textField} from "../core/command-validation";
import {canonicalJson} from "../core/repository-types";
import {RecordCodec} from "../core/record-codec";
import {SourceLedger} from "../core/source-ledger";
import {subjectIndex} from "../core/subject-index";
import {Suppression} from "../core/suppression";
import {FactRepository} from "../core/fact-repository";
import {executeTransaction,type TransactionFault} from "../core/command-transactions";
import {extractPreference,type Extraction, type Attribute} from "../core/extractor";
import type {PolicyCandidate,PolicyOutcome,PolicyBaseline,IntegrationResult} from "./policy-contracts";
import {FactSupports,type ConfirmationProof} from "./fact-supports";
import {transactionNow,withTransactionClock} from "../core/transaction-clock";
import {isFactEffectiveAt} from "./fact-validity";
import {isProjectKey,projectForClaim} from "./project-scope";
import {policySubjectKey as subject} from "./fact-identity";
import {NATURAL_VERSION,assertTypedUserFact,factDigest,naturalAssertion,parseNaturalEdit,tentativeLanguagePreference,typedUserFact,validateNaturalResponse,type NaturalProposal} from "./natural-protocol";
import {NaturalJobRepository} from "./natural-job-repository";
import {eligibleNaturalSource} from "./natural-event-intake";
import {workspacePersonalAttribute} from "./workspace-personal-preference";
import {automaticNaturalProposal} from "./natural-automation";
import {canCoalesceTypedPeers,canReplaceEarlierInference} from "./typed-consolidation";

const POLICY_VERSION="main-preferences-v1";
const NATURAL_ADD_VERSION="natural-add-v1";
interface Candidate {
 id:string;revision:number;actorKey:string;generation:number;
 state:"candidate"|"active"|"rejected"|"invalidated";
 sourceRef:BoundSourceRef;extraction:Exclude<Extraction,{kind:"rejected"}>;
 contextKey?:ContextKey;cardinality?:"one"|"many";projectKey?:string;
 fact:FactDraft;evidenceId:string|null;reason:string;factId:string|null;
 sensitive?:{category:SensitiveCategory;again:boolean;replacement?:{factId:string;revision:number;subjectKey:string}};
 mergedFrom?:string[];typed?:TypedUserFact;evidenceSpan?:{start:number;end:number};replaces?:{candidateId:string;revision:number};resolvedBy?:string[];
}
type ForgottenPolicyRecord=Pick<Candidate,"id"|"revision"|"actorKey"|"factId"|"sourceRef"|"generation">&{state:"forgotten"};
interface BatchPendingRecord {
 actor:string;origin:{batchId:string;epoch:number;sessionId:string};ref:BoundSourceRef;
 proposal:NaturalProposal;baseline:string;generation:number;
}
function generation(value:unknown):number {
 if(!Number.isSafeInteger(value)||(value as number)<0)throw new Error("MEMORY_INPUT_INVALID");return value as number;
}
export {subject as policySubjectKey};
/** Every subject key a statement can stand for: the global one and, inside a project, that project's own. Suppression must be at least as wide as the fact it protects. */
export function claimSubjectKeys(actor:string,claim:MaintenanceClaim,project?:string):string[] {
 const scoped=projectForClaim(claim,project),keys=[subject(actor,claim.attribute,claim.context,claim.cardinality,claim.value)];
 if(scoped!==undefined)keys.push(subject(actor,claim.attribute,claim.context,claim.cardinality,claim.value,scoped));
 return keys;
}
function extraction(value:unknown):Extraction {
 const base=objectFields(value,["kind","reason"],["attribute","value","text"]);
 if(base.kind==="rejected"){objectFields(value,["kind","reason"]);if(base.reason!=="secret")throw new Error("MEMORY_INPUT_INVALID");return {kind:"rejected",reason:"secret"};}
 const parsed=extractPreference(base.text as string);
 if(canonicalJson(value)!==canonicalJson(parsed))throw new Error("MEMORY_INPUT_INVALID");return parsed;
}

function parseBaseline(value:unknown):PolicyBaseline[] {
 if(!Array.isArray(value)||value.length>10000)throw new Error("MEMORY_INPUT_INVALID");
 return value.map(item=>{const r=objectFields(item,["factId","revision","subjectKey"]);return {factId:parseInternalId(r.factId),revision:positiveRevision(r.revision),subjectKey:textField(r.subjectKey)}});
}
function matchesBaseline(previous:{factId:string;revision:number;subjectKey:string},baseline:PolicyBaseline[]):boolean {
 const expected=baseline.find(f=>f.subjectKey===previous.subjectKey);return expected?.factId===previous.factId&&expected.revision===previous.revision;
}
/** Worker-only synthetic B2 ledger. All lifecycle writes share a core transaction. */
export class PolicyRepository {
 private readonly codec:RecordCodec;private readonly suppression:Suppression;private readonly ledger:SourceLedger;private readonly facts:FactRepository;
 private readonly supports:FactSupports;
 constructor(private readonly db:DatabaseSync,private readonly key:Uint8Array,private readonly fault?:TransactionFault,private readonly clock:()=>number=Date.now) {
  this.codec=new RecordCodec(key);this.suppression=new Suppression(db,key);this.ledger=new SourceLedger(db,key);this.facts=new FactRepository(db,key,fault);
  this.supports=new FactSupports(db,key);
 }
 /** Context worker reuses policy eligibility in its own transaction; no nested BEGIN. */
 eligibleFactsWithinTransaction(scope:string,actor:string,now:number,period?:import("../../../shared/memory-contracts").FactTime|null|"management",includeSensitive=false):import("../../../shared/memory-contracts").FactView[] {
  if(now!==transactionNow(this.db))throw new Error("MEMORY_TRANSACTION_CLOCK_INVALID");
  if(period===null)return [];
  const owners=this.records(scope).filter(r=>r.actorKey===actor&&r.factId!==null);
  return this.facts.current(scope).flatMap(f=>{
   const owner=owners.find(r=>r.factId===f.factId);
   const current=isFactEffectiveAt(f.time,now),effective=period==="management"?true:period?f.time.validFrom!==null&&f.time.validTo!==null&&f.time.validFrom<period.validTo!&&period.validFrom!<f.time.validTo:current;
   if(!owner||!effective||this.supports.audit(scope,actor,f.factId,f).status!=="eligible")return [];
   if(owner.sensitive&&(period!=="management"||!includeSensitive))return [];
   if(owner.typed||owner.sensitive){try{this.source(scope,owner.sourceRef)}catch{return []}}
   return [{...f,...(owner.typed?{typed:owner.typed}:{}),...(owner.sensitive?{sensitiveCategory:owner.sensitive.category}:{})}];
  });
 }
 /** Capture on the same writer and transaction as the future batch send claim. No text leaves the policy. */
 captureBatchBaseline(owner:{scopeKey:string;actorKey:string}):string {
  transactionNow(this.db);
  const {scopeKey,actorKey}=owner;
  const revisions=this.records(scopeKey).filter(record=>record.actorKey===actorKey)
    .map(record=>[record.id,record.revision,record.state]);
  return factDigest({version:1,scopeKey,actorKey,generation:this.suppression.generation(scopeKey),revisions});
 }

 /** The Worker checks all four claimed sources, not only the turns the model picked. */
 checkBatchSources(scope:string,sessionId:string,proofs:readonly {userTurnId:string;userRevision:number}[],
   inputs:readonly {ref:BoundSourceRef;text:string}[]):void {
  transactionNow(this.db);
  if(proofs.length!==4||inputs.length!==4)throw Error("MEMORY_BATCH_SOURCE_STALE");
  const gen=this.suppression.generation(scope);
  for(const [index,proof] of proofs.entries()){
   const input=inputs[index],ref=this.source(scope,input.ref,input.text),head=this.ledger.assertCurrent(scope,ref)!;
   if(ref.binding.sessionId!==sessionId||ref.binding.messageId!==proof.userTurnId||ref.binding.contentRevision!==proof.userRevision
    ||head.published?.role!=="user"||head.published.trust!=="direct-user-event")
    throw Error("MEMORY_BATCH_SOURCE_STALE");
   if(head.observedSuppressionGeneration!==gen||this.suppression.sourceBlocked(scope,ref))throw Error("MEMORY_POLICY_SUPPRESSED");
  }
 }
 /** Internal candidate-only sink. The journal owner must already have admitted this attempt and its live source proofs. */
 applyBatchPending(owner:{scopeKey:string;actorKey:string},origin:{batchId:string;epoch:number;sessionId:string},baseline:string,
   items:readonly {ref:BoundSourceRef;text:string;candidate:import("./memory-batch-extractor").BatchExtractionCandidate}[]):number {
  const now=transactionNow(this.db),scope=owner.scopeKey,actor=owner.actorKey;
  if(this.captureBatchBaseline(owner)!==baseline)throw Error("MEMORY_BATCH_BASELINE_STALE");
  if(items.length>5||!Number.isSafeInteger(origin.epoch)||origin.epoch<1||!origin.sessionId)throw Error("MEMORY_INPUT_INVALID");
  parseInternalId(origin.batchId);
  const gen=this.suppression.generation(scope);
  const occupied=new Set(this.records(scope).filter(r=>r.actorKey===actor&&(r.state==="candidate"||r.state==="active")).map(r=>r.fact.subjectKey));
  let created=0;
  for(const {ref:value,text,candidate} of items){
   const ref=this.source(scope,value,text),head=this.ledger.assertCurrent(scope,ref)!;
   if(ref.binding.messageId!==candidate.userTurnId||ref.binding.sessionId!==origin.sessionId||head.published?.role!=="user"||head.published.trust!=="direct-user-event")
    throw Error("MEMORY_USER_SOURCE_DENIED");
   if(head.observedSuppressionGeneration!==gen||this.suppression.sourceBlocked(scope,ref))throw Error("MEMORY_POLICY_SUPPRESSED");
   const proposal=candidate.proposal,at=head.published.occurredAt??null;
   if(proposal.time||at!==null&&at>now)throw Error("MEMORY_POLICY_UNRESOLVED");
   const raw=JSON.stringify({facts:[{subject:"user",attribute:proposal.attribute==="address"?"form-of-address":proposal.attribute,
    value:proposal.value,polarity:proposal.polarity,status:"asserted",quote:proposal.quote,reason:"Verified batch proposal"}]});
   const [checked]=validateNaturalResponse(raw,text,ref.binding.messageId,head.published);
   if(!checked||canonicalJson(checked)!==canonicalJson(proposal))throw Error("MEMORY_POLICY_UNRESOLVED");
   const slot=typedUserFact(actor,checked).slotKey;
   if(occupied.has(slot)||this.suppression.subjectBlocked(scope,slot))continue;
   // A pre-B2 Worker must never see or confirm these through the legacy candidate list.
   this.db.exec("CREATE TABLE IF NOT EXISTS batch_pending_v1 (id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, batch_id TEXT NOT NULL, epoch INTEGER NOT NULL, payload BLOB NOT NULL) STRICT");
   const id="bp-"+factDigest({scope,actor,origin,slot});
   const changes=this.db.prepare("INSERT OR IGNORE INTO batch_pending_v1(id,scope_key,batch_id,epoch,payload) VALUES(?,?,?,?,?)")
    .run(id,scope,origin.batchId,origin.epoch,this.codec.seal("batch-pending-v1",scope,id,{actor,origin,ref,proposal:checked,baseline,generation:gen})).changes;
   occupied.add(slot);
   created+=Number(changes);
  }
  return created;
 }

 private pendingTablePresent():boolean {
  return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='batch_pending_v1'").get();
 }
 private checkedBatchPending(scope:string,actor:string,id:string):BatchPendingRecord {
  if(!/^bp-[a-f0-9]{64}$/.test(id)||!this.pendingTablePresent())throw Error("MEMORY_CANDIDATE_NOT_FOUND");
  const row=this.db.prepare("SELECT payload,epoch,batch_id FROM batch_pending_v1 WHERE scope_key=? AND id=?").get(scope,id);
  if(!row)throw Error("MEMORY_CANDIDATE_NOT_FOUND");
  const r=this.codec.open<BatchPendingRecord>("batch-pending-v1",scope,id,row.payload);
  if(r.actor!==actor||r.origin.batchId!==row.batch_id||r.origin.epoch!==row.epoch
   ||!new MemoryBatchRepository(this.db,this.key).reviewablePending({scopeKey:scope,actorKey:actor,sessionId:r.origin.sessionId,projectKey:null},r.origin.batchId,r.origin.epoch))
   throw Error("MEMORY_CANDIDATE_NOT_FOUND");
  this.currentGeneration(scope,r.generation);
  this.source(scope,r.ref);
  const slot=typedUserFact(actor,r.proposal).slotKey;
  if(this.suppression.subjectBlocked(scope,slot)||this.suppression.sourceBlocked(scope,r.ref)
   ||this.records(scope).some(item=>item.actorKey===actor&&(item.state==="active"||item.state==="candidate")&&item.fact.subjectKey===slot))
   throw Error("MEMORY_BATCH_BASELINE_STALE");
  return r;
 }
 private pendingHash(scope:string,id:string,r:BatchPendingRecord):string {
  return factDigest({version:1,scope,id,revision:1,actor:r.actor,origin:r.origin,sourceRef:r.ref,proposal:r.proposal});
 }
 private batchCandidates(scope:string,actor:string,after:string,limit:number):PolicyCandidate[] {
  if(!this.pendingTablePresent())return [];
  return this.db.prepare("SELECT id FROM batch_pending_v1 WHERE scope_key=? AND id>? ORDER BY id").all(scope,after).flatMap(({id})=>{
   try{
    const candidateId=id as string,r=this.checkedBatchPending(scope,actor,candidateId),typed=typedUserFact(actor,r.proposal);
    const result:PolicyCandidate={candidateId,revision:1,attribute:typed.legacyAttribute,value:typed.value,
     reason:"model-needs-confirmation",sourceRef:r.ref,assertion:naturalAssertion(typed),reviewState:"ready",typed,
     occurredAt:this.ledger.assertCurrent(scope,r.ref)?.published?.occurredAt??null,contentHash:this.pendingHash(scope,candidateId,r)};
    return [result];
   }catch{return []}
  }).slice(0,limit);
 }

 private records(scope:string):Candidate[]{return this.allRecords(scope).filter((r):r is Candidate=>r.state!=="forgotten")}
 private allRecords(scope:string):(Candidate|ForgottenPolicyRecord)[] {
  return this.db.prepare("SELECT id,revision,payload FROM policy_records WHERE scope_key=? ORDER BY id").all(scope).map(row=>this.decodeRow(scope,row));
 }
 private decodeRow(scope:string,row:Record<string,unknown>):Candidate|ForgottenPolicyRecord{
   const record=this.codec.open<Candidate|ForgottenPolicyRecord>("policy-record",scope,row.id as string,row.payload);
   if(record.state==="forgotten"){if(record.id!==row.id||record.revision!==row.revision||!record.actorKey||!record.sourceRef.sourceId)throw Error("MEMORY_DATA_INVALID");return record;}
   if(record.id!==row.id||record.revision!==row.revision||record.fact.subjectKey!==subject(record.actorKey,record.extraction.attribute,record.contextKey,record.cardinality,record.extraction.value,record.projectKey))throw new Error("MEMORY_DATA_INVALID");
   if(record.typed){assertTypedUserFact(record.actorKey,record.typed);if(record.projectKey!==undefined||record.typed.slotKey!==record.fact.subjectKey||record.typed.legacyAttribute!==record.extraction.attribute||record.typed.canonicalValue!==record.extraction.value)throw Error("MEMORY_DATA_INVALID")}
   return record;
 }
 private consolidateTyped(scope:string,r:Candidate,now:number):number {
  const typed=r.typed;
  if(!typed||(r.state!=="active"&&r.state!=="candidate")||r.generation!==this.suppression.generation(scope)
    ||this.suppression.subjectBlocked(scope,r.fact.subjectKey)||this.suppression.sourceBlocked(scope,r.sourceRef))return 0;
  const slot=(c:Candidate)=>canonicalJson([c.actorKey,c.projectKey??null,c.fact.subjectKey,c.typed?.entityKey,c.typed?.attribute,c.typed?.polarity,c.typed?.cardinality,c.fact.time.validFrom,c.fact.time.validTo]);
  const current=(c:Candidate)=>{try{const h=this.ledger.assertCurrent(scope,c.sourceRef),p=h?.published;return (c.state==="active"||c.state==="candidate")&&c.generation===r.generation&&!!p&&p.role==="user"&&p.trust==="direct-user-event"&&(p.occurredAt===undefined||p.occurredAt<=now)&&!this.suppression.sourceBlocked(scope,c.sourceRef)}catch{return false}};
  if(!current(r))return 0;
  const confirmed=(c:Candidate)=>{if(c.state!=="active"||!c.factId)return false;
    for(const t of ["fact_supports","fact_reviews"])if(this.db.prepare("SELECT 1 FROM "+t+" WHERE scope_key=? AND fact_id=? LIMIT 1 OFFSET 32").get(scope,c.factId))return false;
    const fact=this.facts.currentById(scope,c.factId);if(!fact)return false;const a=this.supports.audit(scope,c.actorKey,c.factId,fact);return a.status==="eligible"&&a.supports.some(s=>s.factRevision===fact.revision&&s.kind==="explicitUserConfirmed"&&s.proof&&s.validity==="valid");
  };
  const id="dream-typed-"+factDigest(slot(r)),old=this.db.prepare("SELECT payload FROM dream_state WHERE scope_key=? AND id=?").get(scope,id);
  const ids=old?this.codec.open<string[]>("dream-typed",scope,id,old.payload):[];
  if(!Array.isArray(ids)||ids.length>8||ids.some(x=>typeof x!=="string"))throw Error("MEMORY_DATA_INVALID");
  let changes=0;const kept:string[]=[];
  for(const otherId of ids){if(otherId===r.id)continue;const row=this.db.prepare("SELECT id,revision,payload FROM policy_records WHERE scope_key=? AND id=?").get(scope,otherId);if(!row)continue;
   const o=this.decodeRow(scope,row);if(o.state==="forgotten"||!o.typed||slot(r)!==slot(o)||!current(o))continue;kept.push(o.id);
   if(r.state==="invalidated" as Candidate["state"]||r.sourceRef.sourceId===o.sourceRef.sourceId)continue;
   const sameValue=r.typed!.assertionKey===o.typed.assertionKey;
   let strong:Candidate|undefined,weak:Candidate|undefined;
   const observation=(c:Candidate)=>({assertionKind:c.fact.assertionKind,referenceTime:c.fact.time.referenceTime});
   if(sameValue&&r.state==="candidate"&&o.state==="candidate"&&canCoalesceTypedPeers(observation(r),observation(o))){[strong,weak]=r.id<o.id?[r,o]:[o,r]}
   else for(const [winner,loser] of [[r,o],[o,r]]){
    if(loser.state!=="candidate"||!confirmed(winner))continue;
    // A later actual user statement is not an inference. Equal-priority or undated conflicts remain for review.
    if(sameValue||canReplaceEarlierInference(observation(winner),observation(loser))){strong=winner;weak=loser;break}
   }
   if(!strong||!weak)continue;const origins=[...new Set([...(strong.mergedFrom??[]),weak.id,...(weak.mergedFrom??[])])];if(origins.length>16)continue;
   // A merged source retains its own row/evidence; it does not become independent confirmation or active fact support.
   strong.mergedFrom=origins;strong.revision++;this.save(scope,strong);this.invalidateCandidate(scope,weak,[strong.id]);changes++;
  }
  const referenced=[...new Set([...(r.state==="active"||r.state==="candidate"?[r.id]:[]),...kept])].slice(0,8);
  this.db.prepare("INSERT INTO dream_state VALUES(?,?,?) ON CONFLICT(scope_key,id) DO UPDATE SET payload=excluded.payload").run(scope,id,this.codec.seal("dream-typed",scope,id,referenced));return changes;
 }
 /** Indexed owner page; bound the authenticated support/review fanout too. Ambiguous or oversized facts stay unchanged. */
 dreamingPage(scope:string,actor:string,after:string,limit:number,now:number){
  if(now!==transactionNow(this.db)||!Number.isInteger(limit)||limit<1||limit>16)throw Error("MEMORY_INPUT_INVALID");
  const rows=this.db.prepare("SELECT id FROM policy_records WHERE scope_key=? AND id>? ORDER BY id LIMIT ?").all(scope,after,limit);
  const latest=this.db.prepare("SELECT id,revision,payload FROM policy_records WHERE scope_key=? AND id=?");
  let consolidated=0;const ids=new Set<string>();const items=rows.flatMap(({id})=>{
   // The earlier item in this bounded page may have already consolidated this row.
   const row=latest.get(scope,id);if(!row)return [];
   const r=this.decodeRow(scope,row);if(r.state==="forgotten"||r.actorKey!==actor)return [];consolidated+=this.consolidateTyped(scope,r,now);if(r.sensitive||!r.factId||r.state!=="active"||ids.has(r.factId))return [];
   const f=this.facts.currentById(scope,r.factId);if(!f||f.subjectKey!==r.fact.subjectKey||!isFactEffectiveAt(f.time,now))return [];
   for(const table of ["fact_supports","fact_reviews"])if(this.db.prepare("SELECT 1 FROM "+table+" WHERE scope_key=? AND fact_id=? LIMIT 1 OFFSET 32").get(scope,f.factId))return [];
   if(r.typed){try{this.source(scope,r.sourceRef)}catch{return []}}
   const audit=this.supports.audit(scope,actor,f.factId,f);if(audit.status!=="eligible")return [];
   ids.add(f.factId);return [{fact:f,confirmed:audit.supports.some(s=>s.factRevision===f.revision&&s.validity==="valid"&&s.kind==="explicitUserConfirmed"&&s.proof!==null)}];
  });return {items,consolidated,scanned:rows.length,next:rows.length===limit?String(rows.at(-1)!.id):""};
 }
 private save(scope:string,record:Candidate):void {
  this.db.prepare("INSERT INTO policy_records(id,scope_key,revision,payload) VALUES(?,?,?,?) ON CONFLICT(id,scope_key) DO UPDATE SET revision=excluded.revision,payload=excluded.payload")
   .run(record.id,scope,record.revision,this.codec.seal("policy-record",scope,record.id,record));this.fault?.("after-record");
 }
 private source(scope:string,value:unknown,text?:string):BoundSourceRef {
  const ref=parseSourceRef(value);if(!ref.binding||ref.span)throw new Error("MEMORY_POLICY_FULL_SOURCE_REQUIRED");
  const head=this.ledger.assertCurrent(scope,ref);if(!head?.published)throw new Error("MEMORY_SOURCE_INVALID");
  if(text!==undefined){const fingerprint=createHash("sha256").update(canonicalJson({text,state:head.published.state,role:head.published.role,trust:head.published.trust})).digest("hex");if(fingerprint!==head.published.fingerprint)throw new Error("MEMORY_SOURCE_QUOTE_MISMATCH");}
  return ref as BoundSourceRef;
 }
 private currentGeneration(scope:string,expected:unknown):number {
  const value=generation(expected);if(value!==this.suppression.generation(scope))throw new Error("MEMORY_POLICY_SUPPRESSED");return value;
 }
 private candidate(scope:string,actor:string,id:unknown,revision:unknown):Candidate {
  const record=this.allRecords(scope).find(c=>c.id===parseInternalId(id)&&c.actorKey===actor);
  if(record?.state==="forgotten")throw Error("MEMORY_POLICY_SUPPRESSED");
  if(!record)throw new Error("MEMORY_CANDIDATE_NOT_FOUND");
  this.currentGeneration(scope,record.generation);
  if(record.revision!==positiveRevision(revision))throw new Error("MEMORY_REVISION_CONFLICT");
  if(record.state!=="candidate")throw new Error("MEMORY_CANDIDATE_NOT_FOUND");
  this.source(scope,record.sourceRef);
  if(record.sensitive&&!this.sensitivePendingCurrent(scope,record))throw Error("MEMORY_CONFIRMATION_STALE");
  return record;
 }
 private contentHash(scope:string,r:Candidate):string {return factDigest({version:2,scope,actor:r.actorKey,id:r.id,revision:r.revision,sourceRef:r.sourceRef,fact:r.fact,typed:r.typed??null,project:r.projectKey??null,...(r.sensitive?{sensitive:r.sensitive}:{})})}
 private invalidateCandidate(scope:string,r:Candidate,resolvedBy:string[]):void {
  r.state="invalidated";r.revision++;r.resolvedBy=resolvedBy;this.save(scope,r);
  this.db.prepare("UPDATE candidates SET state='invalidated' WHERE scope_key=? AND id=?").run(scope,r.id);
 }
 private insertNatural(scope:string,actor:string,gen:number,ref:BoundSourceRef,proposal:NaturalProposal,at:number|null,old?:Candidate,batchCandidateId?:string,inference=false):Candidate {
  const typed=typedUserFact(actor,proposal);
  if(this.suppression.subjectBlocked(scope,typed.slotKey)||this.suppression.sourceBlocked(scope,ref))throw Error("MEMORY_POLICY_SUPPRESSED");
  const id=batchCandidateId??randomUUID(),evidenceId=randomUUID(),assertion=naturalAssertion(typed),fact:FactDraft={subjectKey:typed.slotKey,assertion,assertionKind:inference?"inference":"user-statement",time:proposal.time??{validFrom:null,validTo:null,referenceTime:at}};
  this.facts.applyWithinTransaction(scope,"appendEvidence",{evidenceId,sourceRef:ref,text:proposal.quote});
  this.facts.applyWithinTransaction(scope,"proposeCandidate",{candidateId:id,evidenceId,fact});
  const record:Candidate={id,revision:1,actorKey:actor,generation:gen,state:"candidate",sourceRef:ref,extraction:inference?{kind:"candidate",attribute:typed.legacyAttribute,value:typed.canonicalValue,text:"",reason:"tentative-language"}:{kind:"direct",attribute:typed.legacyAttribute,value:typed.canonicalValue,text:assertion,reason:NATURAL_VERSION},contextKey:"default",cardinality:typed.cardinality,fact,evidenceId,reason:inference?"tentative-language":"model-needs-confirmation",factId:null,typed,evidenceSpan:proposal.span,...(old?{replaces:{candidateId:old.id,revision:old.revision}}:{})};
  this.save(scope,record);
  const sourceCandidates=this.db.prepare("SELECT p.id,p.revision,p.payload FROM candidates c JOIN policy_records p ON p.id=c.id AND p.scope_key=c.scope_key WHERE c.scope_key=? AND c.source_id=?").all(scope,ref.sourceId);
  isolateOverlappingEvidence(this.db,this.codec,scope,sourceCandidates.map(row=>this.decodeRow(scope,row)).filter((r):r is Candidate=>r.state!=="forgotten"&&r.actorKey===actor));
  return record;
 }
 private naturalSnapshot(scope:string,actor:string,value:unknown):object {
  const ref=this.source(scope,value),head=this.ledger.assertCurrent(scope,ref)!;
  if(head.published?.role!=="user"||head.published.trust!=="direct-user-event")throw Error("MEMORY_USER_SOURCE_DENIED");
  const gen=this.suppression.generation(scope);
  if(this.suppression.sourceBlocked(scope,ref)||head.observedSuppressionGeneration!==gen)return {done:{items:[{status:"suppressed",reason:"forgotten"}]}};
  const related=this.records(scope).filter(r=>r.actorKey===actor&&canonicalJson(r.sourceRef)===canonicalJson(ref));
  const existing=related.filter(r=>r.typed||r.state==="active"||r.state==="rejected");
  if(existing.length)return {done:{items:existing.map(r=>({status:r.state==="invalidated"?"suppressed":r.state,candidateId:r.id,candidateRevision:r.revision,...(r.factId?{factId:r.factId}:{})}))}};
  const old=related.find(r=>r.state==="candidate"&&r.extraction.kind==="candidate");
  return {generation:gen,predecessor:old?{candidateId:old.id,revision:old.revision}:null};
 }
 private proposeNatural(scope:string,actor:string,gen:number,input:Record<string,unknown>,automation?:{captured:NaturalAutomationConfig;current:NaturalAutomationConfig}):IntegrationResult {
  const b=objectFields(input,["actorKey","generation","sourceRef","sourceText","raw","predecessor","policyVersion"]);
  if(b.policyVersion!==NATURAL_VERSION||typeof b.sourceText!=="string"||b.sourceText.length>4000)throw Error("MEMORY_INPUT_INVALID");
  const ref=this.source(scope,b.sourceRef,b.sourceText),head=this.ledger.assertCurrent(scope,ref)!;
  if(head.published?.role!=="user"||head.published.trust!=="direct-user-event")throw Error("MEMORY_USER_SOURCE_DENIED");
  if(head.observedSuppressionGeneration!==gen||this.suppression.sourceBlocked(scope,ref))throw Error("MEMORY_POLICY_SUPPRESSED");
  const at=head.published.occurredAt??null;if(at!==null&&at>transactionNow(this.db))throw Error("MEMORY_POLICY_FUTURE");
  let old:Candidate|undefined;
  if(b.predecessor!==null){const p=objectFields(b.predecessor,["candidateId","revision"]);old=this.candidate(scope,actor,p.candidateId,p.revision);if(canonicalJson(old.sourceRef)!==canonicalJson(ref))throw Error("MEMORY_SOURCE_STALE")}
  const proposals=validateNaturalResponse(b.raw,b.sourceText,ref.binding.messageId,head.published),created:Candidate[]=[],items:PolicyOutcome[]=[];
  const tentative=!proposals.length&&at!==null?tentativeLanguagePreference(b.sourceText):null;
  if(tentative){
   if(this.suppression.subjectBlocked(scope,typedUserFact(actor,tentative).slotKey))return {items:[{status:"suppressed",reason:"forgotten"}]};
   const review=this.insertNatural(scope,actor,gen,ref,tentative,at,old,undefined,true);
   if(old)this.invalidateCandidate(scope,old,[review.id]);
   return {items:[{status:"candidate",candidateId:review.id,candidateRevision:1,reason:review.reason}]};
  }
  // This context is constructed only by the journal's local-application callback.
  // Public/model proposals cannot supply an authorization field.
  const automatic=automation&&automation.captured.revision===automation.current.revision?automaticNaturalProposal(b.sourceText,proposals):null;
  for(const proposal of proposals){
   const typed=typedUserFact(actor,proposal);
   if(this.suppression.subjectBlocked(scope,typed.slotKey)){items.push({status:"suppressed",reason:"forgotten"});continue}
   const flag=typed.attribute==="language"?"language":typed.attribute==="response-style"?"responseStyle":null;
   const permitted=automatic!==null&&flag!==null&&automation!.captured[flag]&&automation!.current[flag];
   if(permitted){
    const previous=this.facts.current(scope).find(f=>f.subjectKey===typed.slotKey);
    if(!previous){
     const record=this.insertNatural(scope,actor,gen,ref,proposal,at,old);created.push(record);items.push(this.active(scope,record,"policyAccepted",ref,undefined,NATURAL_ADD_VERSION));continue;
    }
    const eligible=this.eligibleFactsWithinTransaction(scope,actor,transactionNow(this.db)).find(f=>f.factId===previous.factId);
    const owner=this.records(scope).find(r=>r.actorKey===actor&&r.state==="active"&&r.factId===previous.factId);
    const audit=this.supports.audit(scope,actor,previous.factId,previous);
    if(eligible?.typed?.assertionKey===typed.assertionKey&&owner&&!audit.supports.some(s=>s.sourceRef.sourceId===ref.sourceId)){
     this.supports.add(scope,actor,previous,ref,"automatic");created.push(owner);items.push({status:"active",factId:previous.factId,factRevision:previous.revision,reason:"duplicate-support"});continue;
    }
   }
   const record=this.insertNatural(scope,actor,gen,ref,proposal,at,old);created.push(record);items.push({status:"candidate",candidateId:record.id,candidateRevision:1,reason:record.reason});
  }
  if(old&&created.length)this.invalidateCandidate(scope,old,created.map(r=>r.id));
  return {items};
 }
 private draft(actor:string,parsed:Exclude<Extraction,{kind:"rejected"}>,context:ContextKey="default",cardinality:"one"|"many"="one",referenceTime:number|null=null,validFrom:number|null=null,project?:string):FactDraft {
  return {subjectKey:subject(actor,parsed.attribute,context,cardinality,parsed.value,project),assertion:parsed.kind==="direct"?parsed.text:"",assertionKind:parsed.kind==="direct"?"user-statement":"inference",time:{validFrom,validTo:null,referenceTime}};
 }
 private insert(scope:string,actor:string,gen:number,ref:BoundSourceRef,parsed:Exclude<Extraction,{kind:"rejected"}>,reason:string,context:ContextKey="default",cardinality:"one"|"many"="one",referenceTime:number|null=null,project?:string,projection?:{assertion:string;typed?:TypedUserFact}):Candidate {
  const id=randomUUID(),evidenceId=parsed.kind==="direct"?randomUUID():null,fact=this.draft(actor,parsed,context,cardinality,referenceTime,null,project);
  if(projection)fact.assertion=projection.assertion;
  if(evidenceId!==null){
   this.facts.applyWithinTransaction(scope,"appendEvidence",{evidenceId,sourceRef:ref,text:parsed.text});
   this.facts.applyWithinTransaction(scope,"proposeCandidate",{candidateId:id,evidenceId,fact});
  }
  // Unknown/sensitive/free-form text may contain an unlabelled secret. Keep a
  // review reference and reason, never a second copy of its arbitrary body.
  const stored=parsed.kind==="direct"?parsed:{...parsed,text:""};
  const record:Candidate={id,revision:1,actorKey:actor,generation:gen,state:"candidate",sourceRef:ref,extraction:stored,contextKey:context,cardinality,...(project!==undefined?{projectKey:project}:{}),fact,evidenceId,reason,factId:null,...(projection?.typed?{typed:projection.typed}:{})};this.save(scope,record);return record;
 }
 private active(scope:string,record:Candidate,reason:"policyAccepted"|"explicitUserConfirmed",event:SourceRef,support?:{sourceRef:BoundSourceRef;proof:ConfirmationProof},policyVersion=POLICY_VERSION):PolicyOutcome {
  if(record.extraction.kind!=="direct")throw new Error("MEMORY_POLICY_UNRESOLVED");
  const occurredAt=this.ledger.assertCurrent(scope,record.sourceRef)?.published?.occurredAt;
  if(occurredAt!==undefined&&occurredAt>transactionNow(this.db))throw new Error("MEMORY_POLICY_FUTURE");
  const result=this.facts.applyWithinTransaction(scope,"activateCandidate",{candidateId:record.id,authorization:{reason,sourceRef:event,policyVersion:reason==="policyAccepted"?policyVersion:null}});
  record.state="active";record.factId=result.id;record.revision++;this.save(scope,record);
  const view=this.facts.current(scope).find(f=>f.factId===result.id)!;
  if(reason==="policyAccepted")this.supports.add(scope,record.actorKey,view,record.sourceRef,"automatic");
  else{if(!support)throw new Error("MEMORY_EVENT_DENIED");this.supports.add(scope,record.actorKey,view,support.sourceRef,"explicitUserConfirmed",support.proof);}
  return {status:"active",candidateId:record.id,candidateRevision:record.revision,factId:result.id,factRevision:result.revision};
 }
 private forgetOwned(scope:string,actor:string,commandId:string,owner:Candidate,factId:string,revision:number):PolicyOutcome {
     const ref=this.eventSource(scope,commandId,"forget",{factId});
     const owned=new Set(this.records(scope).filter(r=>r.actorKey===actor&&r.fact.subjectKey===owner.fact.subjectKey&&r.factId).map(r=>r.factId));
     for(const sibling of this.facts.current(scope).filter(f=>owned.has(f.factId))){
      this.facts.applyWithinTransaction(scope,"forgetFact",{factId:sibling.factId,expectedRevision:sibling.revision,sourceRef:ref});
      this.suppression.includeOrigins(scope,sibling.factId,this.supports.forget(scope,actor,sibling.factId));
     }
     const related=this.records(scope).filter(r=>r.actorKey===actor&&r.fact.subjectKey===owner.fact.subjectKey);
     const savedSources=this.forgetSaved(scope,actor,owner.fact.subjectKey,this.suppression.generation(scope));
     const prior=this.facts.forgetInputs(scope,related.map(r=>({candidateId:r.id,evidenceId:r.evidenceId})));
     this.suppression.includeOrigins(scope,factId,[...related.map(r=>r.sourceRef),...savedSources,...prior]);
     for(const r of related){
      const tombstone:ForgottenPolicyRecord={id:r.id,revision:r.revision+1,state:"forgotten",actorKey:r.actorKey,factId:r.factId,sourceRef:r.sourceRef,generation:r.generation};
      this.db.prepare("UPDATE policy_records SET revision=?,payload=? WHERE scope_key=? AND id=?")
       .run(tombstone.revision,this.codec.seal("policy-record",scope,r.id,tombstone),scope,r.id);
     }
     return {status:"forgotten",factId,factRevision:revision};
 }
 /** Explicitly admitted natural statements still use the ordinary fact-selection
  * vocabulary. Keep exact user quotes as evidence, separate from this fact projection.
  * Project/context-specific tools retain their existing legacy scoped subject identity. */
 private explicitProjection(actor:string,claim:MaintenanceClaim,project:string|undefined,clause:string,key:string):{assertion:string;typed?:TypedUserFact}{
  const attr=claim.attribute==="shell"?"tool":claim.attribute;
  if(project===undefined&&claim.context==="default"&&(attr==="address"||attr==="language"||attr==="response-style"||attr==="tool"||attr==="preference")){
   const typed=typedUserFact(actor,{attribute:attr,value:claim.value,polarity:"positive"});
   if(typed.slotKey!==key||typed.legacyAttribute!==claim.attribute||typed.cardinality!==claim.cardinality||typed.canonicalValue!==claim.value)throw Error("MEMORY_DATA_INVALID");
   return {assertion:naturalAssertion(typed),typed};
  }
  // A label-based explicit shell command is not itself a maintenance phrase.
  // Generate only a recognized, finite shell statement, never an arbitrary assertion.
  const recognized=extractMaintenance(clause);
  if(recognized.kind==="claims"&&recognized.claims.length===1)return {assertion:clause};
  if(claim.attribute==="shell"&&claim.context==="default"&&["bash","cmd","powershell"].includes(claim.value))return {assertion:"I prefer "+claim.value};
  throw Error("MEMORY_POLICY_UNRESOLVED");
 }
 /** Stable opaque slot for a narrowly supported sensitive value. Pending rows
  * must not contain its actual text, not even in the encrypted extraction body. */
 private sensitiveToken(actor:string,category:SensitiveCategory,value:string):string{
  return "sensitive-"+createHmac("sha256",this.key).update(canonicalJson(["sensitive-v1",actor,category,value])).digest("hex");
 }
 private sensitiveKey(actor:string,d:SensitiveDirective,value=d.value):string{
  return subject(actor,"preference","default","many",this.sensitiveToken(actor,d.category,value));
 }
 /** The independent Settings approval does not replace the fact's original
  * statement. Both must still be current for an active fact to be a target. */
 private sensitiveOwnerCurrent(scope:string,actor:string,owner:Candidate,fact:FactView):boolean{
  if(owner.actorKey!==actor||owner.projectKey!==undefined||owner.state!=="active"||!owner.sensitive||owner.factId!==fact.factId||
    owner.fact.subjectKey!==fact.subjectKey||canonicalJson(owner.sourceRef)!==canonicalJson(fact.sourceRef)||
    !isFactEffectiveAt(fact.time,transactionNow(this.db)))return false;
  try{
   const ref=this.source(scope,owner.sourceRef),published=this.ledger.assertCurrent(scope,ref)!.published;
   if(!published||published.role!=="user"||published.trust!=="direct-user-event"||this.suppression.sourceBlocked(scope,ref)||
     published.occurredAt!==undefined&&published.occurredAt>transactionNow(this.db))return false;
   const audit=this.supports.audit(scope,actor,fact.factId,fact);
   return audit.status==="eligible"&&audit.supports.some(s=>s.factRevision===fact.revision&&s.kind==="explicitUserConfirmed"&&s.proof&&s.validity==="valid");
  }catch{return false}
 }
 private sensitiveReplacementTarget(scope:string,actor:string,category:SensitiveCategory,target:NonNullable<NonNullable<Candidate["sensitive"]>["replacement"]>){
  const owner=this.records(scope).find(o=>o.actorKey===actor&&o.state==="active"&&o.factId===target.factId&&o.sensitive?.category===category);
  const fact=this.facts.currentById(scope,target.factId);
  return owner&&fact&&fact.revision===target.revision&&fact.subjectKey===target.subjectKey&&this.sensitiveOwnerCurrent(scope,actor,owner,fact)?{owner,fact}:null;
 }
 private sensitivePendingCurrent(scope:string,r:Candidate):boolean{
  if(!r.sensitive||r.state!=="candidate"||r.projectKey!==undefined||r.generation!==this.suppression.generation(scope))return false;
  try{
   const ref=this.source(scope,r.sourceRef),head=this.ledger.assertCurrent(scope,ref)!,published=head.published;
   return !!published&&published.role==="user"&&published.trust==="direct-user-event"&&head.observedSuppressionGeneration===r.generation&&
    (published.occurredAt===undefined||published.occurredAt<=transactionNow(this.db))&&!this.sensitiveBlocked(scope,r)&&
    (!r.sensitive.replacement||!!this.sensitiveReplacementTarget(scope,r.actorKey,r.sensitive.category,r.sensitive.replacement));
  }catch{return false}
 }
 private stageSensitive(scope:string,actor:string,commandId:string,ref:BoundSourceRef,d:SensitiveDirective,gen:number,at:number|null):ExplicitCommandResult{
  const key=this.sensitiveKey(actor,d),records=this.records(scope).filter(r=>r.actorKey===actor&&r.sensitive&&r.fact.subjectKey===key);
  const current=records.find(r=>r.state==="active"&&r.factId!==null),fact=current?.factId?this.facts.currentById(scope,current.factId):undefined;
  for(const stale of records.filter(r=>r.state==="candidate"&&!this.sensitivePendingCurrent(scope,r))){
   stale.reason="sensitive-source-stale";this.invalidateCandidate(scope,stale,[]);
  }
  const pending=records.find(r=>r.state==="candidate"&&r.generation===gen);
  if(d.kind==="forget"){
   if(current&&fact){this.forgetOwned(scope,actor,commandId,current,fact.factId,fact.revision);return {status:"forgotten"}}
   if(pending){pending.state="rejected";pending.revision++;this.save(scope,pending);return {status:"forgotten"}}
   return {status:"needs-clarification",reason:"exact-fact"};
  }
  if(current){
   if(!fact||!this.sensitiveOwnerCurrent(scope,actor,current,fact))return {status:"needs-clarification",reason:"sensitive-source-stale"};
   return d.kind==="correct"?{status:"needs-confirmation",reason:"conflict"}:{status:"already-current"};
  }
  let replacement:NonNullable<Candidate["sensitive"]>["replacement"];
  if(d.kind==="correct"){
   const oldKey=this.sensitiveKey(actor,d,d.previousValue),old=this.records(scope).find(r=>r.actorKey===actor&&r.state==="active"&&r.sensitive?.category===d.category&&r.fact.subjectKey===oldKey&&r.factId);
   const oldFact=old?.factId?this.facts.currentById(scope,old.factId):undefined;
   if(!old||!oldFact)return {status:"needs-clarification",reason:"exact-fact"};
   if(!this.sensitiveOwnerCurrent(scope,actor,old,oldFact))return {status:"needs-clarification",reason:"sensitive-source-stale"};
   replacement={factId:oldFact.factId,revision:oldFact.revision,subjectKey:oldKey};
  }
  const blocked=this.suppression.subjectBlocked(scope,key);
  if(blocked&&d.kind!=="again")return {status:"needs-confirmation",reason:"explicitly-remember-again"};
  if(blocked&&(this.ledger.assertCurrent(scope,ref)!.firstObservedSuppressionGeneration!==gen||
    this.allRecords(scope).some(r=>r.sourceRef.sourceId===ref.sourceId&&r.generation<gen)))return {status:"not-stored",reason:"stale-source"};
  if(pending)return {status:"needs-confirmation",reason:canonicalJson(pending.sensitive?.replacement??null)===canonicalJson(replacement??null)?SENSITIVE_PENDING_REASON:"fact-under-review"};
  const extraction={kind:"candidate" as const,attribute:"preference" as const,value:this.sensitiveToken(actor,d.category,d.value),reason:SENSITIVE_PENDING_REASON,text:""};
  const record:Candidate={id:randomUUID(),revision:1,actorKey:actor,generation:gen,state:"candidate",sourceRef:ref,
   extraction,contextKey:"default",cardinality:"many",fact:{subjectKey:key,assertion:"",assertionKind:"inference",time:{validFrom:null,validTo:null,referenceTime:at}},
   evidenceId:null,factId:null,reason:SENSITIVE_PENDING_REASON,sensitive:{category:d.category,again:d.kind==="again",...(replacement?{replacement}:{})}};
  this.save(scope,record);
  return {status:"needs-confirmation",reason:SENSITIVE_PENDING_REASON};
 }
 private sensitiveBlocked(scope:string,r:Candidate):boolean{
  return this.suppression.sourceBlocked(scope,r.sourceRef)||this.suppression.subjectBlocked(scope,r.fact.subjectKey)&&!(r.sensitive?.again&&this.ledger.assertCurrent(scope,r.sourceRef)!.firstObservedSuppressionGeneration===r.generation);
 }
 private verifySensitiveSource(scope:string,actor:string,r:Candidate,text:unknown):SensitiveDirective{
  if(!r.sensitive||typeof text!=="string"||!this.sensitivePendingCurrent(scope,r))throw Error("MEMORY_CONFIRMATION_STALE");
  const source=this.source(scope,r.sourceRef,text),head=this.ledger.assertCurrent(scope,source)!,p=head.published;
  const d=parseSensitiveDirective(text);
  if(!p||p.role!=="user"||p.trust!=="direct-user-event"||head.observedSuppressionGeneration!==r.generation||
    p.occurredAt!==undefined&&p.occurredAt>transactionNow(this.db)||!d||d.kind==="forget"||
    d.category!==r.sensitive.category||this.sensitiveKey(actor,d)!==r.fact.subjectKey||
    (d.kind==="again")!==r.sensitive.again||
    (d.kind==="correct")!==!!r.sensitive.replacement||
    (r.sensitive.replacement&&this.sensitiveKey(actor,d,d.previousValue)!==r.sensitive.replacement.subjectKey))throw Error("MEMORY_CONFIRMATION_STALE");
  return d;
 }
 private confirmSensitive(scope:string,actor:string,commandId:string,r:Candidate,nonce:string,input:Record<string,unknown>):PolicyOutcome{
  if(input.scopeBinding!==scope||input.contentHash!==this.contentHash(scope,r))throw Error("MEMORY_CONFIRMATION_STALE");
  const s=this.verifySensitiveSource(scope,actor,r,input.sourceText),approvalText=sensitiveConfirmationStatement(r.id,r.revision,input.contentHash as string);
  if(input.approvalText!==approvalText)throw Error("MEMORY_CONFIRMATION_STALE");
  const approval=this.source(scope,input.sourceRef,approvalText),approved=this.ledger.assertCurrent(scope,approval)!.published;
  if(approval.sourceId===r.sourceRef.sourceId||approval.binding.sessionId!==SENSITIVE_SETTINGS_SESSION||approved?.role!=="user"||approved.trust!=="direct-user-event"||
    this.suppression.sourceBlocked(scope,approval))throw Error("MEMORY_CONFIRMATION_NOT_INDEPENDENT");
  if(this.facts.current(scope).some(f=>f.subjectKey===r.fact.subjectKey))throw Error("MEMORY_FACT_CONFLICT");
  const gen=this.suppression.generation(scope),newFact:FactDraft={...r.fact,assertion:s.assertion,assertionKind:"user-statement"};
  const replacement=r.sensitive!.replacement;
  if(replacement){
   const target=this.sensitiveReplacementTarget(scope,actor,s.category,replacement);
   if(!target||this.suppression.subjectBlocked(scope,newFact.subjectKey))throw Error("MEMORY_CONFIRMATION_STALE");
   const {owner,fact:previous}=target;
   const edited=this.facts.applyWithinTransaction(scope,"correctFact",{factId:previous.factId,expectedRevision:previous.revision,sourceRef:r.sourceRef,fact:newFact});
   owner.fact=newFact;owner.extraction={...r.extraction,kind:"direct"};owner.sourceRef=r.sourceRef;owner.revision++;owner.generation=gen;this.save(scope,owner);
   this.supports.add(scope,actor,this.facts.currentById(scope,edited.id)!,approval,"explicitUserConfirmed",{nonce,targetId:previous.factId,targetRevision:previous.revision,action:"correct",contentHash:input.contentHash as string,scopeBinding:scope});
   r.state="invalidated";r.revision++;this.save(scope,r);
   return {status:"active",factId:edited.id,factRevision:edited.revision};
  }
  const revision=r.revision;
  r.fact=newFact;r.extraction={...r.extraction,kind:"direct"};r.evidenceId=randomUUID();
  // Only now, after independent confirmation, retain the explicitly approved
  // fact and its exact source quote using the existing transactional evidence.
  this.facts.applyWithinTransaction(scope,"appendEvidence",{evidenceId:r.evidenceId,sourceRef:r.sourceRef,text:s.quote});
  this.facts.applyWithinTransaction(scope,"proposeCandidate",{candidateId:r.id,evidenceId:r.evidenceId,fact:newFact});
  this.save(scope,r);
  return this.active(scope,r,"explicitUserConfirmed",this.eventSource(scope,commandId,r.sensitive!.again?"remember":"confirmation",{candidateId:r.id}),
   {sourceRef:approval,proof:{nonce,targetId:r.id,targetRevision:revision,action:r.sensitive!.again?"remember":"confirm",contentHash:input.contentHash as string,scopeBinding:scope}});
 }
 /** Resolve exact subject, project and revision inside the same SQLite transaction as
  * the mutation. No fuzzy global lookup and no caller-selected user identity. */
 private explicitDirective(scope:string,actor:string,commandId:string,input:Record<string,unknown>):ExplicitCommandResult{
  const b=objectFields(input,["actorKey","kind","nonce","sourceRef","sourceText"],["projectKey"]);
  if(typeof b.sourceText!=="string"||b.sourceText.length>4000||b.projectKey!==undefined&&!isProjectKey(b.projectKey))throw Error("MEMORY_INPUT_INVALID");
  const ref=this.source(scope,b.sourceRef,b.sourceText),head=this.ledger.assertCurrent(scope,ref)!,observed=head.published!;
  if(observed.role!=="user"||observed.trust!=="direct-user-event")throw Error("MEMORY_USER_SOURCE_DENIED");
  const gen=this.suppression.generation(scope),at=observed.occurredAt??null,now=transactionNow(this.db);
  if(this.suppression.sourceBlocked(scope,ref)||head.observedSuppressionGeneration!==gen||at!==null&&at>now)return {status:"not-stored",reason:"stale-source"};
  const d=classifyExplicitMemoryCommand(b.sourceText);
  if(!d||"result" in d)throw Error("MEMORY_EVENT_DENIED");
  if("sensitive" in d)return this.stageSensitive(scope,actor,commandId,ref,d.sensitive,gen,at);
  const {claim,kind}=d,project=projectForClaim(claim,b.projectKey as string|undefined);
  const key=subject(actor,claim.attribute,claim.context,claim.cardinality,claim.value,project);
  const matches=this.db.prepare("SELECT id FROM current_facts WHERE scope_key=? AND subject_index=? AND state='active' LIMIT 2").all(scope,subjectIndex(this.key,key));
  if(matches.length>1)return {status:"needs-clarification",reason:"multiple-revisions"};
  const fact=matches[0]?this.facts.currentById(scope,String(matches[0].id)):undefined;
  if(fact&&fact.subjectKey!==key)throw Error("MEMORY_DATA_INVALID");
  const records=this.records(scope).filter(r=>r.actorKey===actor&&r.projectKey===project&&r.fact.subjectKey===key);
  const owner=fact&&records.find(r=>r.state==="active"&&r.factId===fact.factId);
  if(fact&&!owner||claim.previousValue&&claim.previousValue!==owner?.extraction.value)return {status:"needs-clarification",reason:"exact-fact"};
  if(kind==="forget"){
   if(!owner||!fact||d.matchValue&&(owner.extraction.value!==claim.value||owner.typed?.polarity==="negative"))return {status:"needs-clarification",reason:"exact-fact"};
   this.forgetOwned(scope,actor,commandId,owner,fact.factId,fact.revision);
   return {status:"forgotten"};
  }
  const nonce=parseInternalId(b.nonce),parsed={kind:"direct" as const,attribute:claim.attribute,value:claim.value,text:d.clause,reason:"explicit-user-statement"};
  if(owner&&fact){
   if(!isFactEffectiveAt(fact.time,now)||this.supports.audit(scope,actor,fact.factId,fact).status!=="eligible")
    return {status:"needs-confirmation",reason:"fact-under-review"};
   if(owner.extraction.value===claim.value&&owner.typed?.polarity!=="negative")return {status:"already-current"};
   if(kind!=="correct"||claim.cardinality!=="one")return {status:"needs-confirmation",reason:"conflict"};
   const projection=this.explicitProjection(actor,claim,project,d.clause,key);
   const next=this.draft(actor,parsed,claim.context,claim.cardinality,at,null,project);
   next.assertion=projection.assertion;
   // Preserve any pre-existing validity range; correction is not a new duration.
   next.time={...fact.time,referenceTime:at};
   this.facts.applyWithinTransaction(scope,"correctFact",{factId:fact.factId,expectedRevision:fact.revision,sourceRef:ref,fact:next});
   owner.fact=next;owner.sourceRef=ref;owner.extraction=parsed;owner.revision++;
   if(projection.typed)owner.typed=projection.typed;
   else delete owner.typed;
   // An older natural span refers to another source. The exact full authenticated
   // sourceRef, not that old span, now supports the correction.
   delete owner.evidenceSpan;
   this.save(scope,owner);
   this.supports.add(scope,actor,this.facts.currentById(scope,fact.factId)!,ref,"explicitUserConfirmed",{nonce,targetId:fact.factId,targetRevision:fact.revision,action:"correct"});
   return {status:"corrected"};
  }
  if(kind==="correct")return {status:"needs-clarification",reason:"exact-fact"};
  if(records.some(r=>r.state==="candidate"))return {status:"needs-confirmation",reason:"fact-under-review"};
  const blocked=this.suppression.subjectBlocked(scope,key);
  if(blocked&&kind!=="again")return {status:"needs-confirmation",reason:"explicitly-remember-again"};
  if(blocked&&(head.firstObservedSuppressionGeneration!==gen||this.allRecords(scope).some(r=>r.sourceRef.sourceId===ref.sourceId&&r.generation<gen)))return {status:"not-stored",reason:"stale-source"};
  const projection=this.explicitProjection(actor,claim,project,d.clause,key);
  const row=this.insert(scope,actor,gen,ref,parsed,blocked?"explicit-remember":"explicit-first-add",claim.context,claim.cardinality,at,project,projection);
  // A Main action receipt is not a second user message. The originating authenticated
  // utterance remains the fact's source and confirmation proof in both branches.
  this.active(scope,row,"explicitUserConfirmed",this.eventSource(scope,commandId,blocked?"remember":"confirmation",{candidateId:row.id}),
    {sourceRef:ref,proof:{nonce,targetId:row.id,targetRevision:1,action:"remember"}});
  return {status:"recorded"};
 }
 private eventSource(scope:string,commandId:string,intent:string,target?:{candidateId?:string;factId?:string}):SourceRef {
  const sourceRef={sourceId:commandId,revision:1};
  this.facts.applyWithinTransaction(scope,"registerSource",{sourceRef,kind:"user",intent,...target});return sourceRef;
 }
 private integrate(scope:string,actor:string,gen:number,input:Record<string,unknown>):IntegrationResult {
  const b=objectFields(input,["actorKey","generation","sourceRef","extraction","baseline","policyVersion"],["projectKey"]);
  if(b.projectKey!==undefined&&!isProjectKey(b.projectKey))throw new Error("MEMORY_PROJECT_INVALID");
  const project=b.projectKey as string|undefined;
  const desktop=b.policyVersion==="desktop-preferences-v1";
  if(!desktop&&b.policyVersion!==MAINTENANCE_VERSION)throw new Error("MEMORY_POLICY_VERSION_INVALID");
  const e=objectFields(b.extraction,["kind"],["reason","attribute","value","text","claims"]);
  let parsed:MaintenanceExtraction;
  if(e.kind==="rejected"){const rejected=extraction(b.extraction);if(rejected.kind!=="rejected")throw new Error("MEMORY_INPUT_INVALID");parsed=rejected;}
  else parsed=extractMaintenance(e.text as string);
  if(canonicalJson(parsed)!==canonicalJson(b.extraction))throw new Error("MEMORY_INPUT_INVALID");
  const ref=this.source(scope,b.sourceRef,parsed.kind==="rejected"?undefined:parsed.text);
  const baseline=parseBaseline(b.baseline);
  if(parsed.kind==="rejected")return {items:[{status:"rejected",reason:"secret"}]};
  if(parsed.kind==="candidate"){
   // Unclassified workspace text is not a global user fact or a project convention;
   // true personal statements can separately enter the bounded natural queue.
   if(desktop&&!eligibleNaturalSource(parsed.text))return {items:[]};
   if(desktop&&project!==undefined){
    if(!this.suppression.sourceBlocked(scope,ref)&&!workspacePersonalAttribute(parsed.text)){
     const pending=this.insert(scope,actor,gen,ref,parsed,parsed.reason,"default","one",null,project);
     return {items:[{status:"candidate",candidateId:pending.id,candidateRevision:pending.revision,reason:pending.reason}]};
    }
    return {items:[]};
   }
   if(this.suppression.sourceBlocked(scope,ref))return {items:[{status:"suppressed",reason:"forgotten"}]};
   const origin=this.ledger.assertCurrent(scope,ref)?.published,at=origin?.occurredAt??null;
   const tentative=project===undefined&&origin?.role==="user"&&origin.trust==="direct-user-event"&&at!==null&&at<=transactionNow(this.db)
    ?tentativeLanguagePreference(parsed.text):null;
   if(tentative&&this.suppression.subjectBlocked(scope,typedUserFact(actor,tentative).slotKey))return {items:[{status:"suppressed",reason:"forgotten"}]};
   const record=tentative?this.insertNatural(scope,actor,gen,ref,tentative,at,undefined,undefined,true):this.insert(scope,actor,gen,ref,parsed,parsed.reason);
   return {items:[{status:"candidate",candidateId:record.id,candidateRevision:1,reason:record.reason}]};
  }
  const observed=this.ledger.assertCurrent(scope,ref)!.published!;
  const consent=desktop?this.naturalJobs().controlsForPolicy(scope,actor):undefined;
  return {items:parsed.claims.map(claim=>this.integrateClaim(scope,actor,gen,ref,parsed.claims.length>1?singleClaimText(claim,parsed.text):parsed.text,claim,observed.occurredAt??null,observed.role==="user"&&observed.trust==="direct-user-event",baseline,project,consent))};
 }
 private integrateClaim(scope:string,actor:string,gen:number,ref:BoundSourceRef,text:string,claim:MaintenanceClaim,at:number|null,trusted:boolean,baseline:PolicyBaseline[],projectOfSession?:string,consent?:NaturalAutomationConfig):PolicyOutcome {
  const parsed:Exclude<Extraction,{kind:"rejected"}>={kind:"direct",attribute:claim.attribute,value:claim.value,reason:"direct-preference",text};
  const project=projectForClaim(claim,projectOfSession);
  const key=subject(actor,claim.attribute,claim.context,claim.cardinality,claim.value,project);
  if(this.suppression.sourceBlocked(scope,ref)||this.suppression.subjectBlocked(scope,key))return {status:"suppressed",reason:"forgotten"};
  const sameSlot=this.facts.current(scope).filter(f=>f.subjectKey===key),previous=sameSlot.find(f=>isFactEffectiveAt(f.time,transactionNow(this.db)));
  const owner=previous?this.records(scope).find(r=>r.actorKey===actor&&r.factId===previous.factId&&r.state==="active"):undefined;
  const candidate=(reason:string):PolicyOutcome=>{const record=this.insert(scope,actor,gen,ref,parsed,reason,claim.context,claim.cardinality,at,project);return {status:"candidate",candidateId:record.id,candidateRevision:1,reason}};
  if(consent){
   const enabled=claim.attribute==="language"?consent.language:claim.attribute==="response-style"?consent.responseStyle:false;
   // Display names, tools and workspace conventions stay review-only. A category grant
   // never authorizes silent correction, denial, or replacement of a competing fact.
   if(!enabled||claim.operation!=="assert"||previous&&owner?.extraction.value!==claim.value)return candidate("confirmation-required");
  }
  if(!previous&&sameSlot.length)return candidate("temporal-conflict");
  if(!trusted)return candidate("untrusted-origin");
  if(at===null)return candidate("unknown-time");
  if(at>transactionNow(this.db))return candidate("future-source");
  // Check even equivalent values: a queued old source must not support a later manual revision.
  if(previous&&!matchesBaseline(previous,baseline))return candidate("stale-base");
  if(claim.operation==="change"&&previous){
   if(this.supports.audit(scope,actor,previous.factId,previous).reason==="no-valid-support")return candidate("prior-needs-review");
   const priorTime=this.supports.orderingTime(scope,actor,previous);
   if(priorTime===null)return candidate("unknown-prior-time");
   if(at<=priorTime)return candidate("out-of-order");
  }
  if(claim.operation==="deny"){
   if(!previous||!owner||owner.extraction.value!==claim.value)return candidate("denial-unmatched");
   const priorTime=this.supports.orderingTime(scope,actor,previous);
   if(priorTime===null)return candidate("unknown-prior-time");
   if(at<=priorTime)return candidate("out-of-order");
   if(owner.typed?.polarity==="negative"){this.supports.add(scope,actor,previous,ref,"automatic");return {status:"active",factId:previous.factId,factRevision:previous.revision,reason:"duplicate-support"};}
   this.supports.deny(scope,actor,previous,ref,randomUUID());return {status:"pending-review",factId:previous.factId,factRevision:previous.revision,reason:"explicit-denial"};
  }
  if(previous&&owner?.extraction.value===claim.value&&owner.typed?.polarity!=="negative"){this.supports.add(scope,actor,previous,ref,"automatic");return {status:"active",factId:previous.factId,factRevision:previous.revision,reason:"duplicate-support"};}
  if(previous){
   if(claim.operation!=="change"||claim.cardinality!=="one"||!owner)return candidate("conflict");
   if(claim.previousValue&&claim.previousValue!==owner.extraction.value)return candidate("change-old-mismatch");
   if(this.supports.audit(scope,actor,previous.factId,previous).status!=="eligible")return candidate("prior-needs-review");
   const fact=this.draft(actor,parsed,claim.context,claim.cardinality,at,at,project);
   const changed=this.facts.applyWithinTransaction(scope,"correctFact",{factId:previous.factId,expectedRevision:previous.revision,sourceRef:ref,fact,policyVersion:MAINTENANCE_VERSION});
   owner.fact=fact;owner.sourceRef=ref;owner.extraction=parsed;owner.revision++;if(owner.typed)owner.typed=typedUserFact(actor,{attribute:owner.typed.attribute,value:claim.value,polarity:"positive"});this.save(scope,owner);
   this.supports.add(scope,actor,this.facts.current(scope).find(f=>f.factId===previous.factId)!,ref,"automatic");
   return {status:"active",factId:previous.factId,factRevision:changed.revision,reason:"clear-current-change"};
  }
  // Inside a project an explicit change without a project value of its own is that project's first statement; it must not rewrite the global one.
  if(claim.operation==="change"&&project===undefined)return candidate("change-without-prior");
  const record=this.insert(scope,actor,gen,ref,parsed,"direct-preference",claim.context,claim.cardinality,at,project);
  return this.active(scope,record,"policyAccepted",ref,undefined,MAINTENANCE_VERSION);
 }
 private naturalJobs():NaturalJobRepository{
  return new NaturalJobRepository(this.db,this.key,{
   snapshot:(scope,actor,ref)=>this.naturalSnapshot(scope,actor,ref),
   apply:(scope,actor,binding,text,proposals,current)=>this.proposeNatural(scope,actor,binding.generation,{actorKey:actor,generation:binding.generation,sourceRef:binding.sourceRef,sourceText:text,predecessor:binding.predecessor,policyVersion:NATURAL_VERSION,raw:JSON.stringify({facts:proposals.map(p=>({subject:"user",attribute:p.attribute==="address"?"form-of-address":p.attribute,value:p.value,polarity:p.polarity,quote:p.quote,status:"asserted",reason:"Validated saved user proposal"}))})},{captured:binding.consent,current}),
  },this.fault,this.clock);
 }
 forgetSaved(scope:string,actor:string,slot:string,generation:number):BoundSourceRef[]{
  return this.naturalJobs().forgetSaved(scope,actor,slot,generation);
 }
 execute(value:unknown):unknown {
  const cmd=objectFields(value,["kind","scopeKey","body"],["commandId"]),scope=parseInternalId(cmd.scopeKey);
  if(cmd.kind==="naturalJob")return this.naturalJobs().execute(value);
  const input=objectFields(cmd.body,["actorKey"],["generation","sourceRef","extraction","policyVersion","kind","nonce","candidateId","factId","revision","limit","after","baseline","projectKey","contentHash","scopeBinding","sourceText","raw","predecessor","naturalEdit","approvalText","settingsReview"]),actor=parseInternalId(input.actorKey);
  if(cmd.kind==="generation"){objectFields(input,["actorKey"]);return this.suppression.generation(scope);}
  if(cmd.kind==="naturalSnapshot"||cmd.kind==="candidateBinding"||cmd.kind==="editBinding"){
   objectFields(input,cmd.kind==="naturalSnapshot"?["actorKey","sourceRef"]:cmd.kind==="candidateBinding"?["actorKey","candidateId","revision"]:["actorKey","revision"],["candidateId","factId"]);
   this.db.exec("BEGIN IMMEDIATE");try{return withTransactionClock(this.db,this.clock,()=>{
    let result:object;
    if(cmd.kind==="naturalSnapshot")result=this.naturalSnapshot(scope,actor,input.sourceRef);
    else if(cmd.kind==="candidateBinding"){
     const id=parseInternalId(input.candidateId);
     if(id.startsWith("bp-")){
      const record=this.checkedBatchPending(scope,actor,id);
      if(positiveRevision(input.revision)!==1)throw Error("MEMORY_REVISION_CONFLICT");
      result={contentHash:this.pendingHash(scope,id,record),scopeBinding:scope};
     }else {
      const r=this.candidate(scope,actor,id,input.revision);
      const replacement=r.sensitive?.replacement?this.sensitiveReplacementTarget(scope,actor,r.sensitive.category,r.sensitive.replacement):null;
      result={contentHash:this.contentHash(scope,r),scopeBinding:scope,...(r.sensitive?{sensitiveSource:r.sourceRef}:{}) ,...(replacement?{sensitiveReplacementSource:replacement.owner.sourceRef}:{})};
     }
    }
    else{
     const owner=input.candidateId?this.candidate(scope,actor,input.candidateId,input.revision):this.records(scope).find(r=>r.actorKey===actor&&r.state==="active"&&r.factId===parseInternalId(input.factId));
     if(!owner)throw Error("MEMORY_FACT_NOT_FOUND");
     if(owner.sensitive)throw Error("MEMORY_POLICY_UNRESOLVED");
     if(input.factId&&!this.facts.current(scope).some(f=>f.factId===owner.factId&&f.revision===positiveRevision(input.revision)))throw Error("MEMORY_REVISION_CONFLICT");
     result={typed:owner.typed??null};
    }
    this.db.exec("COMMIT");return result;
   })}catch(error){this.db.exec("ROLLBACK");throw error}
  }
  if(cmd.kind==="baseline"){
   objectFields(input,["actorKey"]);this.db.exec("BEGIN");
   try{return withTransactionClock(this.db,this.clock,()=>{
    const ids=new Set(this.records(scope).filter(r=>r.actorKey===actor&&r.factId!==null).map(r=>r.factId));
    const result=this.facts.current(scope).filter(f=>ids.has(f.factId)).map(f=>({factId:f.factId,revision:f.revision,subjectKey:f.subjectKey}));
    this.db.exec("COMMIT");return result;
   });}catch(error){this.db.exec("ROLLBACK");throw error}
  }
  if(cmd.kind==="recall"||cmd.kind==="manage"||cmd.kind==="audit"){
   objectFields(input,["actorKey",...(cmd.kind==="audit"?["factId"]:[])],cmd.kind==="manage"?["settingsReview"]:[]);
   this.db.exec("BEGIN IMMEDIATE");
   try{return withTransactionClock(this.db,this.clock,()=>{
    const owners=this.records(scope).filter(r=>r.actorKey===actor&&r.factId!==null),facts=this.facts.current(scope);
    let result:unknown;
    if(cmd.kind==="audit"){const id=parseInternalId(input.factId);if(!owners.some(r=>r.factId===id)&&!this.allRecords(scope).some(r=>r.actorKey===actor&&r.factId===id&&r.state==="forgotten"))throw new Error("MEMORY_FACT_NOT_FOUND");result=this.supports.audit(scope,actor,id,facts.find(f=>f.factId===id),true);}
    // Management also names each fact's category (from the extraction that produced it) for the settings view.
    else result=this.eligibleFactsWithinTransaction(scope,actor,transactionNow(this.db),cmd.kind==="manage"?"management":undefined,cmd.kind==="manage"&&input.settingsReview===true).map(f=>{const owner=owners.find(r=>r.factId===f.factId),attribute=owner?.typed?.legacyAttribute??owner?.extraction.attribute;
     return {...f,scope:(owner?.projectKey!==undefined?"project":"global") as "global"|"project",...(owner?.projectKey!==undefined?{projectKey:owner.projectKey}:{}),...(cmd.kind==="manage"&&attribute&&attribute!=="unclassified"?{attribute}:{})}});
    this.db.exec("COMMIT");return result;
   });}catch(error){this.db.exec("ROLLBACK");throw error}
  }
  if(cmd.kind==="candidates"||cmd.kind==="batchCandidates"){
   const body=objectFields(input,["actorKey","generation","limit","after"],cmd.kind==="candidates"?["settingsReview"]:[]),gen=this.currentGeneration(scope,body.generation);
   if(!Number.isSafeInteger(body.limit)||(body.limit as number)<1||(body.limit as number)>101||typeof body.after!=="string")throw new Error("MEMORY_INPUT_INVALID");
   if(body.after)parseInternalId(body.after);
   if(cmd.kind==="batchCandidates")return this.batchCandidates(scope,actor,body.after as string,body.limit as number);
   // Read the review list and any sensitive replacement's current support on
   // the same transaction clock. Ordinary review semantics remain unchanged.
   this.db.exec("BEGIN IMMEDIATE");
   try{return withTransactionClock(this.db,this.clock,()=>{
   const result=this.records(scope).filter(r=>r.actorKey===actor&&r.generation===gen&&r.state==="candidate"&&(!r.sensitive||body.settingsReview===true)&&r.id>(body.after as string)).flatMap(r=>{
    try {
     this.source(scope,r.sourceRef);
     if(r.sensitive?!this.sensitivePendingCurrent(scope,r):this.suppression.subjectBlocked(scope,r.fact.subjectKey)||this.suppression.sourceBlocked(scope,r.sourceRef))return [];
     // Metadata comes from the current authenticated source, never a model or the read clock.
     return [{record:r,occurredAt:this.ledger.assertCurrent(scope,r.sourceRef)?.published?.occurredAt??null}];
    } catch { return []; } // One stale/pending/deleted source must not take down the panel.
   }).slice(0,body.limit as number).map(({record:r,occurredAt}):PolicyCandidate=>({candidateId:r.id,revision:r.revision,attribute:r.extraction.attribute,value:r.sensitive?null:r.typed?.value??r.extraction.value,reason:r.reason,sourceRef:r.sourceRef,assertion:r.fact.assertion,reviewState:r.extraction.kind==="direct"&&r.fact.assertion.trim()?"ready":"reference-only",occurredAt,...(r.fact.time.validFrom!==null||r.fact.time.validTo!==null?{time:r.fact.time}:{}),contentHash:this.contentHash(scope,r),...(r.typed?{typed:r.typed}:{}),...(r.projectKey!==undefined?{projectKey:r.projectKey}:{})}));
   this.db.exec("COMMIT");return result;
   })}catch(error){this.db.exec("ROLLBACK");throw error}
  }
  if(cmd.kind!=="ingest"&&cmd.kind!=="event"&&cmd.kind!=="reconcileSupports"&&cmd.kind!=="integrate"&&cmd.kind!=="proposeNatural")throw new Error("MEMORY_INPUT_INVALID");
  const commandId=parseInternalId(cmd.commandId);
  // Baseline is an execution precondition, not a new intent. Exact source retries
  // replay the durable receipt across Main restarts rather than attach old input to a new revision.
  const {baseline:ignoredBaseline,...intentBody}=input;
  const request=cmd.kind==="ingest"||cmd.kind==="integrate"?{...cmd,body:intentBody}:value;
  const explicit=cmd.kind==="event"&&input.kind==="explicitDirective";
  const admit=explicit?()=>{
   // Receipt replay still requires live evidence. Never acknowledge a forgotten
   // assertion merely because an old successful command receipt exists.
   if(typeof input.sourceText!=="string")throw Error("MEMORY_INPUT_INVALID");
   const ref=this.source(scope,input.sourceRef,input.sourceText);
   if(this.suppression.sourceBlocked(scope,ref)||this.records(scope).some(r=>r.actorKey===actor&&r.sensitive&&(r.state==="rejected"||r.state==="invalidated"&&r.reason==="sensitive-source-stale")&&canonicalJson(r.sourceRef)===canonicalJson(ref)))throw Error("MEMORY_EXPLICIT_SOURCE_SUPPRESSED");
  }:undefined;
  return executeTransaction({db:this.db,key:this.key,scope,commandId,request,fault:this.fault,clock:this.clock,admit,apply:()=>{
   if(explicit)return this.explicitDirective(scope,actor,commandId,input);
   const gen=this.currentGeneration(scope,input.generation);
   if(cmd.kind==="proposeNatural")return this.proposeNatural(scope,actor,gen,input);
   if(cmd.kind==="reconcileSupports"){objectFields(input,["actorKey","generation"]);const ids=new Set(this.records(scope).filter(r=>r.actorKey===actor&&r.factId!==null).map(r=>r.factId));const facts=this.facts.current(scope).filter(f=>ids.has(f.factId));this.supports.reconcile(scope,actor,facts);return {reconciled:facts.length};}
   if(cmd.kind==="integrate")return this.integrate(scope,actor,gen,input);
   if(cmd.kind==="ingest"){
    const b=objectFields(input,["actorKey","sourceRef","generation","extraction","policyVersion","baseline"]);
    if(b.policyVersion!==POLICY_VERSION)throw new Error("MEMORY_POLICY_VERSION_INVALID");
    const baseline=parseBaseline(b.baseline);
    const parsed=extraction(b.extraction),ref=this.source(scope,b.sourceRef,parsed.kind==="rejected"?undefined:parsed.text);
    if(parsed.kind==="rejected")return {status:"rejected",reason:"secret"};
    const fact=this.draft(actor,parsed);
    if(this.suppression.sourceBlocked(scope,ref)||this.suppression.subjectBlocked(scope,fact.subjectKey))return {status:"suppressed",reason:"forgotten"};
    const previous=this.facts.current(scope).find(f=>f.subjectKey===fact.subjectKey),conflict=previous!==undefined;
    const stale=previous&&!matchesBaseline(previous,baseline);
    const observed=this.ledger.assertCurrent(scope,ref)!.published!;
    const at=observed.occurredAt??null;
    if(at!==null&&at>transactionNow(this.db)){
     const record=this.insert(scope,actor,gen,ref,parsed,"future-source","default","one",at);
     return {status:"candidate",candidateId:record.id,candidateRevision:1,reason:"future-source"};
    }
    const direct=parsed.kind==="direct"&&observed.role==="user"&&observed.trust==="direct-user-event";
    const duplicate=direct&&!stale?this.records(scope).find(r=>r.actorKey===actor&&r.state==="active"&&r.fact.subjectKey===fact.subjectKey&&r.extraction.value===parsed.value&&r.typed?.polarity!=="negative"):undefined;
    if(duplicate?.factId){const current=this.facts.current(scope).find(f=>f.factId===duplicate.factId);if(current&&isFactEffectiveAt(current.time,transactionNow(this.db))){this.supports.add(scope,actor,current,ref,"automatic");return {status:"active",factId:current.factId,factRevision:current.revision,reason:"duplicate-support"};}}
    const reason=stale?"stale-base":conflict?"conflict":!direct&&parsed.kind==="direct"?"untrusted-origin":parsed.reason;
    const record=this.insert(scope,actor,gen,ref,parsed,reason,"default","one",at);
    return direct&&!conflict?this.active(scope,record,"policyAccepted",ref):{status:"candidate",candidateId:record.id,candidateRevision:1,reason};
   }
   const kind=input.kind,nonce=parseInternalId(input.nonce);
   if(kind==="confirm"||kind==="reject"||kind==="revise"||kind==="resolve"){
    objectFields(input,["actorKey","generation","kind","nonce","candidateId","revision",...(kind==="confirm"?["sourceRef"]:[])],["revise","resolve"].includes(kind as string)?["sourceRef","extraction","naturalEdit","sourceText"]:kind==="confirm"?["contentHash","scopeBinding","sourceText","approvalText"]:kind==="reject"?["settingsReview"]:[]);
    if(typeof input.candidateId==="string"&&input.candidateId.startsWith("bp-")){
     const id=input.candidateId,review=this.checkedBatchPending(scope,actor,id);
     if(positiveRevision(input.revision)!==1)throw Error("MEMORY_REVISION_CONFLICT");
     if(kind==="reject"){
      this.db.prepare("DELETE FROM batch_pending_v1 WHERE scope_key=? AND id=?").run(scope,id);
      return {status:"rejected",candidateId:id,candidateRevision:2};
     }
     if(kind!=="confirm"||input.scopeBinding!==scope||input.contentHash!==this.pendingHash(scope,id,review))
      throw Error("MEMORY_CONFIRMATION_STALE");
     const approval=this.source(scope,input.sourceRef),head=this.ledger.assertCurrent(scope,approval)?.published;
     if(approval.sourceId===review.ref.sourceId||approval.binding.sessionId!=="memory-settings-user-events-v1"||
        head?.role!=="user"||head.trust!=="direct-user-event")throw Error("MEMORY_CONFIRMATION_NOT_INDEPENDENT");
     const at=this.ledger.assertCurrent(scope,review.ref)?.published?.occurredAt??null;
     if(at!==null&&at>transactionNow(this.db))throw Error("MEMORY_POLICY_FUTURE");
     const accepted=this.insertNatural(scope,actor,gen,review.ref,review.proposal,at,undefined,id);
     const result=this.active(scope,accepted,"explicitUserConfirmed",this.eventSource(scope,commandId,"confirmation",{candidateId:id}),
      {sourceRef:approval,proof:{nonce,targetId:id,targetRevision:1,action:"confirm",contentHash:input.contentHash as string,scopeBinding:scope}});
     this.db.prepare("DELETE FROM batch_pending_v1 WHERE scope_key=? AND id=?").run(scope,id);
     return result;
    }
    const record=this.candidate(scope,actor,input.candidateId,input.revision);
    if(record.sensitive){
     if(kind==="confirm")return this.confirmSensitive(scope,actor,commandId,record,nonce,input);
     if(kind!=="reject"||input.settingsReview!==true)throw Error("MEMORY_EVENT_DENIED");
    }else if(input.approvalText!==undefined||kind==="confirm"&&input.sourceText!==undefined)throw Error("MEMORY_INPUT_INVALID");
    if(kind==="confirm"&&(record.typed||input.contentHash!==undefined)&&(input.scopeBinding!==scope||input.contentHash!==this.contentHash(scope,record)))throw Error("MEMORY_CONFIRMATION_STALE");
    if(kind==="confirm"){if(record.fact.time.referenceTime!==null&&record.fact.time.referenceTime>transactionNow(this.db))throw new Error("MEMORY_POLICY_FUTURE");const ref=this.source(scope,input.sourceRef);if(ref.sourceId===record.sourceRef.sourceId)throw new Error("MEMORY_CONFIRMATION_NOT_INDEPENDENT");return this.active(scope,record,"explicitUserConfirmed",this.eventSource(scope,commandId,"confirmation",{candidateId:record.id}),{sourceRef:ref,proof:{nonce,targetId:record.id,targetRevision:record.revision,action:"confirm",contentHash:this.contentHash(scope,record),scopeBinding:scope}});}
    if(kind==="reject"){
     record.state="rejected";record.revision++;this.save(scope,record);this.db.prepare("UPDATE candidates SET state='invalidated',revision=? WHERE scope_key=? AND id=?").run(record.revision,scope,record.id);
     return {status:"rejected",candidateId:record.id,candidateRevision:record.revision};
    }
    if(kind==="revise"&&input.naturalEdit!==undefined){
     if(!record.typed||typeof input.sourceText!=="string"||input.extraction!==undefined)throw Error("MEMORY_POLICY_UNRESOLVED");
     const proposal=parseNaturalEdit(input.sourceText,record.typed.attribute);if(canonicalJson(input.naturalEdit)!==canonicalJson(proposal))throw Error("MEMORY_INPUT_INVALID");
     const ref=this.source(scope,input.sourceRef,input.sourceText),head=this.ledger.assertCurrent(scope,ref)!.published!;
     if(head.role!=="user"||head.trust!=="direct-user-event")throw Error("MEMORY_EVENT_DENIED");
     const next=this.insertNatural(scope,actor,gen,ref,{...proposal,time:{...record.fact.time,referenceTime:head.occurredAt??null}},head.occurredAt??null,record);this.invalidateCandidate(scope,record,[next.id]);
     return {status:"candidate",candidateId:next.id,candidateRevision:1};
    }
    const parsed=extraction(input.extraction);if(parsed.kind!=="direct")throw new Error("MEMORY_POLICY_UNRESOLVED");
    const ref=this.source(scope,input.sourceRef,parsed.text),observed=this.ledger.assertCurrent(scope,ref)!.published!;
    if(observed.role!=="user"||observed.trust!=="direct-user-event")throw new Error("MEMORY_EVENT_DENIED");
    if(kind==="resolve"){
     if(this.suppression.sourceBlocked(scope,ref)||this.suppression.subjectBlocked(scope,subject(actor,parsed.attribute)))throw Error("MEMORY_POLICY_SUPPRESSED");
     const next=this.insert(scope,actor,gen,ref,parsed,"explicit-resolution",record.contextKey,record.cardinality,observed.occurredAt??null,record.projectKey);
     next.replaces={candidateId:record.id,revision:record.revision};this.save(scope,next);this.invalidateCandidate(scope,record,[next.id]);
     return {status:"candidate",candidateId:next.id,candidateRevision:1};
    }
    if(parsed.attribute!==record.extraction.attribute)throw new Error("MEMORY_POLICY_ATTRIBUTE_MISMATCH");
    if(this.suppression.sourceBlocked(scope,ref)||this.suppression.subjectBlocked(scope,record.fact.subjectKey))throw new Error("MEMORY_POLICY_SUPPRESSED");
    record.revision++;record.sourceRef=ref;record.extraction=parsed;record.fact=this.draft(actor,parsed,record.contextKey,record.cardinality,observed.occurredAt??null,null,record.projectKey);record.reason="explicit-revision";if(record.typed)record.typed=typedUserFact(actor,{attribute:record.typed.attribute,value:parsed.value!,polarity:"positive"});
    const priorEvidence=this.facts.retainReplacedEvidence(scope,record.id,record.evidenceId);
    record.evidenceId=randomUUID();this.facts.applyWithinTransaction(scope,"appendEvidence",{evidenceId:record.evidenceId,sourceRef:ref,text:parsed.text});
    this.db.prepare("UPDATE candidates SET revision=?,source_id=?,parent_id=?,payload=? WHERE scope_key=? AND id=?").run(record.revision,ref.sourceId,record.evidenceId,this.codec.seal("candidates",scope,record.id,{sourceRef:ref,fact:record.fact,priorEvidence}),scope,record.id);
    this.save(scope,record);return {status:"candidate",candidateId:record.id,candidateRevision:record.revision};
   }
   if(kind==="correct"||kind==="forget"||kind==="confirmFact"||kind==="deny"){
    objectFields(input,["actorKey","generation","kind","nonce","factId","revision"],kind==="correct"?["sourceRef","extraction","naturalEdit","sourceText"]:["confirmFact","deny"].includes(kind as string)?["sourceRef"]:[]);
    const factId=parseInternalId(input.factId),revision=positiveRevision(input.revision);
    const owner=this.records(scope).find(r=>r.actorKey===actor&&r.factId===factId&&r.state==="active");
    if(!owner)throw new Error("MEMORY_FACT_NOT_FOUND");
    if(owner.sensitive&&kind!=="forget")throw Error("MEMORY_POLICY_UNRESOLVED");
    const previous=this.facts.current(scope).find(f=>f.factId===factId);if(!previous)throw new Error("MEMORY_FACT_NOT_FOUND");
    if(previous.revision!==revision)throw new Error("MEMORY_REVISION_CONFLICT");
    if(kind==="confirmFact"||kind==="deny"){
     const ref=this.source(scope,input.sourceRef);if(ref.sourceId===owner.sourceRef.sourceId)throw new Error("MEMORY_CONFIRMATION_NOT_INDEPENDENT");
     if(kind==="deny"){this.supports.deny(scope,actor,previous,ref,nonce);return {status:"pending-review",factId,factRevision:revision,reason:"explicit-denial"};}
     this.supports.add(scope,actor,previous,ref,"explicitUserConfirmed",{nonce,targetId:factId,targetRevision:revision,action:"confirmFact"});return {status:"active",factId,factRevision:revision,reason:"explicit-support"};
    }
    if(kind==="forget")return this.forgetOwned(scope,actor,commandId,owner,factId,revision);
    if(input.naturalEdit!==undefined){
     if(!owner.typed||typeof input.sourceText!=="string"||input.extraction!==undefined)throw Error("MEMORY_POLICY_UNRESOLVED");
     const proposal=parseNaturalEdit(input.sourceText,owner.typed.attribute);if(canonicalJson(input.naturalEdit)!==canonicalJson(proposal))throw Error("MEMORY_INPUT_INVALID");
     const source=this.source(scope,input.sourceRef,input.sourceText),observation=this.ledger.assertCurrent(scope,source)!.published!;
     if(observation.role!=="user"||observation.trust!=="direct-user-event"||this.suppression.sourceBlocked(scope,source))throw Error("MEMORY_EVENT_DENIED");
     const typed=typedUserFact(actor,proposal),fact:FactDraft={subjectKey:typed.slotKey,assertion:naturalAssertion(typed),assertionKind:"user-statement",time:{...owner.fact.time,referenceTime:observation.occurredAt??null}};
     const changed=this.facts.applyWithinTransaction(scope,"correctFact",{factId,expectedRevision:revision,sourceRef:source,fact});
     owner.typed=typed;owner.fact=fact;owner.sourceRef=source;owner.cardinality=typed.cardinality;owner.extraction={kind:"direct",attribute:typed.legacyAttribute,value:typed.canonicalValue,reason:NATURAL_VERSION,text:fact.assertion};owner.revision++;owner.evidenceSpan=proposal.span;this.save(scope,owner);
     this.supports.add(scope,actor,this.facts.current(scope).find(f=>f.factId===factId)!,source,"explicitUserConfirmed",{nonce,targetId:factId,targetRevision:revision,action:"correct"});
     return {status:"active",factId,factRevision:changed.revision};
    }
    const parsed=extraction(input.extraction);if(parsed.kind!=="direct"||parsed.attribute!==owner.extraction.attribute)throw new Error("MEMORY_POLICY_UNRESOLVED");
    const source=this.source(scope,input.sourceRef,parsed.text),observation=this.ledger.assertCurrent(scope,source)!.published!;
    if(observation.role!=="user"||observation.trust!=="direct-user-event")throw new Error("MEMORY_EVENT_DENIED");
    if(this.suppression.sourceBlocked(scope,source))throw new Error("MEMORY_POLICY_SUPPRESSED");
    // Correct's provenance points at the actual statement, not a synthetic event.
    const changed=this.facts.applyWithinTransaction(scope,"correctFact",{factId,expectedRevision:revision,sourceRef:source,fact:this.draft(actor,parsed,owner.contextKey,owner.cardinality,observation.occurredAt??null,null,owner.projectKey)});
    owner.fact=this.draft(actor,parsed,owner.contextKey,owner.cardinality,observation.occurredAt??null,null,owner.projectKey);owner.sourceRef=source;owner.extraction=parsed;owner.revision++;if(owner.typed)owner.typed=typedUserFact(actor,{attribute:owner.typed.attribute,value:parsed.value!,polarity:"positive"});this.save(scope,owner);
    this.supports.add(scope,actor,this.facts.current(scope).find(f=>f.factId===factId)!,source,"explicitUserConfirmed",{nonce,targetId:factId,targetRevision:revision,action:"correct"});
    return {status:"active",factId,factRevision:changed.revision};
   }
   if(kind==="remember"){
    objectFields(input,["actorKey","generation","kind","nonce","sourceRef","extraction"]);
    const parsed=extraction(input.extraction);if(parsed.kind!=="direct")throw new Error("MEMORY_POLICY_UNRESOLVED");
    const ref=this.source(scope,input.sourceRef,parsed.text),observation=this.ledger.assertCurrent(scope,ref)!.published!;
    if(observation.role!=="user"||observation.trust!=="direct-user-event")throw new Error("MEMORY_EVENT_DENIED");
    if(!this.suppression.subjectBlocked(scope,subject(actor,parsed.attribute))||this.suppression.sourceBlocked(scope,ref)||this.ledger.assertCurrent(scope,ref)!.observedSuppressionGeneration!==gen||this.allRecords(scope).some(r=>r.sourceRef.sourceId===ref.sourceId&&r.generation<gen))throw new Error("MEMORY_POLICY_SUPPRESSED");
    const record=this.insert(scope,actor,gen,ref,parsed,"explicit-remember");
    return this.active(scope,record,"explicitUserConfirmed",this.eventSource(scope,commandId,"remember",{candidateId:record.id}),{sourceRef:ref,proof:{nonce,targetId:record.id,targetRevision:1,action:"remember"}});
   }
   throw new Error("MEMORY_EVENT_DENIED");
  }});
 }
}
