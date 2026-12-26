import {createHash,createHmac} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {BoundSourceRef} from '../../../shared/memory-contracts';
import {canonicalJson} from '../core/repository-types';
import {RecordCodec} from '../core/record-codec';
import {SourceLedger} from '../core/source-ledger';
import {Suppression} from '../core/suppression';
import {FactRepository} from '../core/fact-repository';
import {FactSupports} from '../policy/fact-supports';
import {objectFields,parseInternalId,parseSourceRef,positiveRevision} from '../core/command-validation';
import type {StoredHistory} from "./history-contracts";
import type {TranscriptEntry} from '../../conversation/transcript/conversation-transcript-types';

/** Only the identity of a replaced source is compared. */
type ObsoleteRoot={sourceId:string;revision:number};
export interface HistoryOriginOwner {actorKey:string;providerId:string;sessionId:string}
export interface HistoryOriginEvent {originalId:string;seq:number;turnId:string|null;revision:number|null;originalRole:'user'|'assistant'|'tool';digest:string}
export interface HistoryOriginDependency extends HistoryOriginOwner {event:HistoryOriginEvent}
export interface HistoryProjectAncestor extends HistoryOriginOwner {incarnation:string}
export interface HistoryOriginClosure {sources:BoundSourceRef[];events:HistoryOriginDependency[];documents?:Array<HistoryOriginOwner&{recordId:string;incarnation:string;selection?:{start:number;end:number;total:number;events:HistoryOriginEvent[]}}>;complete:boolean}
export function historyDocumentKey(key:Uint8Array,scope:string,owner:HistoryOriginOwner,documentId:string){return 'history-'+createHmac('sha256',key).update('FireflyHistoryDocument-v1').update(canonicalJson({scope,actorKey:owner.actorKey,providerId:owner.providerId,sessionId:owner.sessionId,documentId})).digest('hex')}
export type HistoryAffiliation = {kind:"global";mode:"chat";incarnation:string}|{kind:"project";mode:"work"|"code";incarnation:string;projectKey:string;directoryKey:string};
export type HistoryAudience = {kind:"global"}|{kind:"project";projectKey:string;directoryKey:string};
interface Receipt extends HistoryOriginOwner {event:HistoryOriginEvent;closure:HistoryOriginClosure;snapshotId?:string;revoked?:boolean;affiliation?:HistoryAffiliation}
const hash=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
function fail():never{throw Error('MEMORY_HISTORY_ORIGIN_INVALID')}
function eventId(v:unknown):string{if(typeof v!=='string'||!v||v.length>1024||/[\u0000-\u001f\u007f]/.test(v))fail();return v}
export function parseHistoryOriginEvent(value:unknown):HistoryOriginEvent {
 const e=objectFields(value,['originalId','seq','turnId','revision','originalRole','digest']);
 if(!['user','assistant','tool'].includes(e.originalRole as string)||typeof e.digest!=='string'||!/^[a-f0-9]{64}$/.test(e.digest))fail();
 return {originalId:eventId(e.originalId),seq:positiveRevision(e.seq),turnId:e.turnId===null?null:eventId(e.turnId),revision:e.revision===null?null:positiveRevision(e.revision),originalRole:e.originalRole as HistoryOriginEvent['originalRole'],digest:e.digest};
}
export function parseHistoryAffiliation(value:unknown):HistoryAffiliation {
 const a=objectFields(value,["kind","mode","incarnation"],["projectKey","directoryKey"]);
 const digest=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
 if(!digest(a.incarnation))return fail();
 if(a.kind==="global"&&a.mode==="chat"&&a.projectKey===undefined&&a.directoryKey===undefined)return {kind:"global",mode:"chat",incarnation:a.incarnation};
 if(a.kind==="project"&&(a.mode==="work"||a.mode==="code")&&typeof a.projectKey==="string"&&/^project-[a-f0-9]{64}$/.test(a.projectKey)&&digest(a.directoryKey))return {kind:"project",mode:a.mode,incarnation:a.incarnation,projectKey:a.projectKey,directoryKey:a.directoryKey};
 return fail();
}
export function parseHistoryAudience(value:unknown):HistoryAudience {
 const a=objectFields(value,["kind"],["projectKey","directoryKey"]);
 if(a.kind==="global"&&a.projectKey===undefined&&a.directoryKey===undefined)return {kind:"global"};
 if(a.kind==="project"&&typeof a.projectKey==="string"&&/^project-[a-f0-9]{64}$/.test(a.projectKey)&&typeof a.directoryKey==="string"&&/^[a-f0-9]{64}$/.test(a.directoryKey))return {kind:"project",projectKey:a.projectKey,directoryKey:a.directoryKey};
 return fail();
}
function audienceAllows(a:HistoryAudience,b:HistoryAffiliation):boolean {
 return b.kind==="global"||a.kind==="project"&&b.kind==="project"&&a.projectKey===b.projectKey&&a.directoryKey===b.directoryKey;
}
/** Called only on the canonical entry supplied by the guarded Main store. */
export function historyOriginEvent(entry:TranscriptEntry):HistoryOriginEvent {
 const role=entry.kind==='user'||entry.kind==='turn_rewind'?'user':entry.kind==='assistant'?'assistant':entry.kind==='tool_result'?'tool':null;if(!role)fail();
 return parseHistoryOriginEvent({originalId:entry.id,seq:entry.seq,turnId:entry.turnId??null,revision:entry.revision??null,originalRole:role,digest:hash(entry)});
}
/** Worker-only exact provenance. Neither receipt lookup nor parsing confers acquisition authority. */
export class HistoryOrigins {
 private readonly codec:RecordCodec;
 /** Set for a read snapshot: one synchronous read during which the database cannot change, so answers are reused. */
 private readonly memo?:{valid:Map<string,boolean>;sources:Map<string,boolean>;obsolete:Map<string,ObsoleteRoot[]>;documents:Map<string,boolean>};
 /** The receipt id is a pure function of the key and the event; a traversal meets the same event on many edges. */
 private readonly ids=new Map<string,string>();
 constructor(private readonly db:DatabaseSync,private readonly key:Uint8Array,options:{snapshot?:boolean}={}){
  this.codec=new RecordCodec(key);
  if(options.snapshot)this.memo={valid:new Map(),sources:new Map(),obsolete:new Map(),documents:new Map()};
 }
 private id(scope:string,owner:HistoryOriginOwner,event:HistoryOriginEvent):string {
  const memoKey=JSON.stringify([scope,owner.actorKey,owner.providerId,owner.sessionId,event.originalId,event.seq,event.turnId,event.revision,event.originalRole,event.digest]),known=this.ids.get(memoKey);if(known)return known;
  const id='origin-'+createHmac('sha256',this.key).update('FireflyHistoryOrigin-v1').update(canonicalJson({scope,actorKey:owner.actorKey,providerId:owner.providerId,sessionId:owner.sessionId,event})).digest('hex');
  this.ids.set(memoKey,id);return id;
 }
 /** Whether a closure's history document is still the live incarnation it was proved against. */
 private documentLive(scope:string,dep:HistoryOriginOwner&{recordId:string;incarnation:string},documents:Map<string,boolean>):boolean {
  const memoKey=JSON.stringify([scope,dep.actorKey,dep.providerId,dep.sessionId,dep.recordId,dep.incarnation]),known=documents.get(memoKey);if(known!==undefined)return known;
  const row=this.db.prepare("SELECT payload FROM history_records WHERE scope_key=? AND id=? AND kind='document'").get(scope,dep.recordId);
  const doc=row?this.codec.open<HistoryOriginOwner&{state:string;incarnation:string}>('history-document',scope,dep.recordId,row.payload):undefined;
  const live=!!doc&&doc.state==='live'&&doc.actorKey===dep.actorKey&&doc.providerId===dep.providerId&&doc.sessionId===dep.sessionId&&doc.incarnation===dep.incarnation;
  documents.set(memoKey,live);return live;
 }
 private read(scope:string,owner:HistoryOriginOwner,event:HistoryOriginEvent):Receipt|null {
  const id=this.id(scope,owner,event),row=this.db.prepare('SELECT payload FROM history_origins WHERE scope_key=? AND id=?').get(scope,id);
  if(!row)return null;const receipt=this.codec.open<Receipt>('history-origin',scope,id,row.payload);
  if(this.id(scope,receipt,receipt.event)!==id)fail();if(receipt.affiliation!==undefined)parseHistoryAffiliation(receipt.affiliation);return receipt;
 }
 private save(scope:string,receipt:Receipt):void {
  if(!this.db.isTransaction)throw Error('MEMORY_TRANSACTION_REQUIRED');
  const owner={actorKey:receipt.actorKey,providerId:receipt.providerId,sessionId:receipt.sessionId};
  const id=this.id(scope,owner,receipt.event),previous=this.read(scope,owner,receipt.event);
  // Immutable proof: later observations cannot upgrade an incomplete historical closure.
  if(previous){const {revoked:_revoked,affiliation:old,...proof}=previous;const {affiliation:next,...incoming}=receipt;if(canonicalJson(proof)!==canonicalJson(incoming))fail();if(old&&next&&canonicalJson(old)!==canonicalJson(next))fail();return}
  this.db.prepare('INSERT INTO history_origins(id,scope_key,payload) VALUES(?,?,?)').run(id,scope,this.codec.seal('history-origin',scope,id,receipt));
 }
 recordUser(scope:string,owner:HistoryOriginOwner,refValue:unknown,entry:TranscriptEntry,affiliation?:unknown):void {
  const ref=parseSourceRef(refValue);if(!ref.binding||ref.span)fail();const event=historyOriginEvent(entry);
  const head=new SourceLedger(this.db,this.key).assertCurrent(scope,ref),observation=head?.published;
  if(event.originalRole!=='user'||!event.turnId||ref.binding.providerId!==owner.providerId||ref.binding.sessionId!==owner.sessionId||ref.binding.messageId!==event.turnId||ref.binding.contentRevision!==event.revision||!observation||observation.role!=='user'||observation.trust!=='direct-user-event')fail();
  const payload=entry.kind==='user'?entry.payload:entry.kind==='turn_rewind'?entry.payload.replacementUser:undefined;
  if(!payload||typeof payload.text!=='string'||payload.attachments?.length||observation.fingerprint!==hash({text:payload.text,state:observation.state,role:observation.role,trust:observation.trust}))fail();
  this.save(scope,{actorKey:owner.actorKey,providerId:owner.providerId,sessionId:owner.sessionId,event,closure:{sources:[ref as BoundSourceRef],events:[],complete:true},...(affiliation===undefined?{}:{affiliation:parseHistoryAffiliation(affiliation)})});
 }
 recordResponse(scope:string,owner:HistoryOriginOwner,event:HistoryOriginEvent,snapshotId:string,closure:HistoryOriginClosure,affiliation?:unknown):void {
  if(event.originalRole==='user')fail();parseInternalId(snapshotId);this.save(scope,{actorKey:owner.actorKey,providerId:owner.providerId,sessionId:owner.sessionId,event,snapshotId,closure,...(affiliation===undefined?{}:{affiliation:parseHistoryAffiliation(affiliation)})});
 }
 /** Precise retraction roots: revision advancement means correction; independent temporal facts retain their own identity. */
 sourceAllowed(scope:string,actorKey:string,ref:BoundSourceRef):boolean {
  const memoKey=canonicalJson({scope,actorKey,ref}),known=this.memo?.sources.get(memoKey);if(known!==undefined)return known;
  const allowed=this.checkSourceAllowed(scope,actorKey,ref);this.memo?.sources.set(memoKey,allowed);return allowed;
 }
 private checkSourceAllowed(scope:string,actorKey:string,ref:BoundSourceRef):boolean {
  try{
   const head=new SourceLedger(this.db,this.key).assertCurrent(scope,ref);if(!head?.published||new Suppression(this.db,this.key).sourceBlocked(scope,ref))return false;
   return !this.obsoleteOrigins(scope,actorKey).some(old=>old.sourceId===ref.sourceId&&ref.revision<=old.revision);
  }catch(error){if(error instanceof Error&&['MEMORY_SOURCE_PENDING','MEMORY_SOURCE_STALE','MEMORY_SOURCE_DELETED','MEMORY_SOURCE_INVALID'].includes(error.message))return false;throw error}
 }
 /** Sources replaced by a later revision of one of the actor's facts; the same for every source the actor checks. */
 private obsoleteOrigins(scope:string,actorKey:string):ObsoleteRoot[] {
  const memoKey=canonicalJson({scope,actorKey}),known=this.memo?.obsolete.get(memoKey);if(known)return known;
  const owned=new Set<string>();for(const row of this.db.prepare('SELECT id,payload FROM policy_records WHERE scope_key=?').all(scope)){
   const policy=this.codec.open<{actorKey:string;factId:string|null}>('policy-record',scope,row.id as string,row.payload);if(policy.actorKey===actorKey&&policy.factId)owned.add(policy.factId);
  }
  const facts=new FactRepository(this.db,this.key),supports=new FactSupports(this.db,this.key),obsolete:ObsoleteRoot[]=[];
  for(const current of facts.current(scope).filter(f=>owned.has(f.factId)&&f.revision>1)){
   obsolete.push(...facts.history(scope,current.factId).filter(f=>f.revision<current.revision).flatMap(f=>[f.sourceRef,f.provenance.activationSourceRef]),...supports.obsoleteOrigins(scope,actorKey,current.factId,current.revision));
  }
  this.memo?.obsolete.set(memoKey,obsolete);return obsolete;
 }
 valid(scope:string,owner:HistoryOriginOwner,value:HistoryOriginEvent):boolean {
  // A false reached by running out of depth or budget, or by meeting a cycle, depends on where this traversal
  // started; only results proved without hitting a limit go into the shared snapshot memo.
  const shared=this.memo?.valid,local=new Map<string,{valid:boolean;limited:boolean}>(),visiting=new Set<string>();let remaining=1000;
  // A document's state does not depend on where the traversal started, so its answer is shared like a source's.
  const documents=this.memo?.documents??new Map<string,boolean>();
  const remember=(key:string,valid:boolean,limited:boolean)=>{const result={valid,limited};local.set(key,result);if(!limited)shared?.set(key,valid);return result};
  const visit=(identity:HistoryOriginOwner,event:HistoryOriginEvent,depth:number):{valid:boolean;limited:boolean}=>{
   const id=this.id(scope,identity,event),key=`${owner.actorKey}\u0000${id}`,known=shared?.get(key);if(known!==undefined)return {valid:known,limited:false};
   const seen=local.get(key);if(seen)return seen;
   if(depth>64||--remaining<0||visiting.has(id))return {valid:false,limited:true};
   const receipt=this.read(scope,identity,event);if(!receipt?.closure.complete||receipt.revoked)return remember(key,false,false);
   remaining-=receipt.closure.sources.length+(receipt.closure.documents?.length??0);if(remaining<0)return {valid:false,limited:true};
   const documentsValid=(receipt.closure.documents??[]).every(dep=>dep.actorKey===owner.actorKey&&this.documentLive(scope,dep,documents));
   visiting.add(id);let limited=false;
   const valid=documentsValid&&receipt.closure.sources.every(ref=>this.sourceAllowed(scope,owner.actorKey,ref))&&receipt.closure.events.every(dep=>{
    if(dep.actorKey!==owner.actorKey)return false;const result=visit(dep,dep.event,depth+1);limited||=result.limited;return result.valid});
   visiting.delete(id);return remember(key,valid,limited);
  };return visit(owner,parseHistoryOriginEvent(value),0).valid;
 }
 /** Exact physical content event set from a bounded, Main-owned SQLite lease.
  * Every original receipt and its closure must establish compatible affiliation;
  * a later caller cannot upgrade earlier, unclassified receipts. */
 sessionAffiliation(scope:string,owner:HistoryOriginOwner,events:HistoryOriginEvent[],incarnation:string,audience:HistoryAudience,projectAncestors?:HistoryProjectAncestor[]):boolean {
  if(!events.length||events.length>10000||!/^[a-f0-9]{64}$/.test(incarnation))return false;
  const roots:Receipt[]=[],all=new Map<string,Receipt>(),visiting=new Set<string>();let remaining=1000;
  const exact=(identity:HistoryOriginOwner,event:HistoryOriginEvent)=>this.id(scope,identity,event);
  const read=(identity:HistoryOriginOwner,event:HistoryOriginEvent):Receipt|null=>{
   if(identity.actorKey!==owner.actorKey||--remaining<0)return null;
   const receipt=this.read(scope,identity,event);if(!receipt?.affiliation||receipt.revoked||!receipt.closure.complete||!audienceAllows(audience,receipt.affiliation)||!this.valid(scope,identity,event))return null;
   return receipt;
  };
  for(const event of events){const receipt=read(owner,event);if(!receipt||receipt.affiliation!.incarnation!==incarnation)return false;roots.push(receipt);}
  const primary=roots[0].affiliation!;if(primary.kind!==audience.kind)return false;
  if(!roots.every(r=>canonicalJson(r.affiliation)===canonicalJson(primary)))return false;
  function allowedAncestor(parent:HistoryAffiliation,child:HistoryAffiliation){
   return audienceAllows(parent.kind==="global"?{kind:"global"}:{kind:"project",projectKey:parent.projectKey,directoryKey:parent.directoryKey},child);
  }
  // Same synchronous Worker transaction; never reuse metadata across requests.
  const documents=new Map<string,StoredHistory>();
  const exactDocument=(receipt:Receipt,dep:NonNullable<HistoryOriginClosure["documents"]>[number]):boolean=>{
   if(dep.actorKey!==owner.actorKey||!dep.selection||--remaining<0)return false;
   try{
    const selection=objectFields(dep.selection,["start","end","total","events"]),{start,end,total}=selection;
    if(typeof start!=="number"||typeof end!=="number"||typeof total!=="number"||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||!Number.isSafeInteger(total)||start<0||end<=start||end>total||!Array.isArray(selection.events)||selection.events.length!==end-start||selection.events.length>1000)return false;
    remaining-=selection.events.length;if(remaining<0)return false;
    let doc=documents.get(dep.recordId);
    if(!doc){
     const row=this.db.prepare("SELECT payload FROM history_records WHERE scope_key=? AND id=? AND kind='document'").get(scope,dep.recordId);
     if(!row)return false;
     doc=this.codec.open<StoredHistory>("history-document",scope,dep.recordId,row.payload);documents.set(dep.recordId,doc);
    }
    if(doc.state!=="live"||doc.origin!=="canonical"||doc.classification!=="raw-history"||doc.actorKey!==dep.actorKey||doc.providerId!==dep.providerId||doc.sessionId!==dep.sessionId||doc.incarnation!==dep.incarnation||historyDocumentKey(this.key,scope,dep,doc.id)!==dep.recordId||!doc.provenance||doc.provenance.length<total)return false;
    for(let i=start;i<end;i++){
     const p=doc.provenance[i],event=parseHistoryOriginEvent(selection.events[i-start]);
     if(!p||!p.active||p.format!=="transcript-v1"||p.providerId!==dep.providerId||p.sessionId!==dep.sessionId||p.incarnation!==dep.incarnation||canonicalJson(event)!==canonicalJson({originalId:p.originalId,seq:p.seq,turnId:p.turnId,revision:p.revision,originalRole:p.originalRole,digest:p.digest}))return false;
     const selected=receipt.closure.events.find(e=>e.actorKey===dep.actorKey&&e.providerId===dep.providerId&&e.sessionId===dep.sessionId&&canonicalJson(e.event)===canonicalJson(event));
     const child=selected&&all.get(exact(selected,event));
     if(!child?.affiliation||!allowedAncestor(receipt.affiliation!,child.affiliation)||dep.incarnation!=="native-"+hash({source:"sqlite-events-v1",session:child.affiliation.incarnation}))return false;
    }
    return true;
   }catch{return false;}
  };
  const visit=(receipt:Receipt,depth:number):boolean=>{
   const identity={actorKey:receipt.actorKey,providerId:receipt.providerId,sessionId:receipt.sessionId},id=exact(identity,receipt.event);
   if(depth>64||visiting.has(id))return false;
   if(all.has(id))return true;
   visiting.add(id);
   for(const dep of receipt.closure.events){const child=read(dep,dep.event);if(!child||!allowedAncestor(receipt.affiliation!,child.affiliation!)||!visit(child,depth+1))return false;}
   // A stored history document cannot establish authority merely by being live.
   // Its exact selected source events are already bound in the existing closure.
   for(const doc of receipt.closure.documents??[]){
    if(!exactDocument(receipt,doc))return false;
   }
   visiting.delete(id);all.set(id,receipt);return true;
  };
  for(const receipt of roots)if(!visit(receipt,0))return false;
  const direct=[...all.values()].filter(r=>r.event.originalRole==="user");
  for(const receipt of all.values())for(const ref of receipt.closure.sources){
   if(!direct.some(user=>allowedAncestor(receipt.affiliation!,user.affiliation!)&&user.closure.sources.some(source=>canonicalJson(source)===canonicalJson(ref))))return false;
  }
  if(projectAncestors){
   const distinct=new Map<string,HistoryProjectAncestor>();
   for(const receipt of all.values())if(receipt.affiliation?.kind==="project"){
    if(receipt.providerId===owner.providerId&&receipt.sessionId===owner.sessionId){if(receipt.affiliation.incarnation!==incarnation)return false;continue;}
    const ancestor={actorKey:receipt.actorKey,providerId:receipt.providerId,sessionId:receipt.sessionId,incarnation:receipt.affiliation.incarnation};distinct.set(canonicalJson(ancestor),ancestor);
   }
   // Same existing bounded traversal; only metadata, never source plaintext.
   projectAncestors.push(...distinct.values());
  }
  return true;
 }
 known(scope:string,owner:HistoryOriginOwner,event:HistoryOriginEvent):boolean{return this.read(scope,owner,parseHistoryOriginEvent(event))!==null}
 revokeEvents(scope:string,owner:HistoryOriginOwner,events:HistoryOriginEvent[]):void {
  if(!this.db.isTransaction)throw Error('MEMORY_TRANSACTION_REQUIRED');
  for(const event of events){const receipt=this.read(scope,owner,event);if(!receipt)continue;const id=this.id(scope,owner,event);this.db.prepare('UPDATE history_origins SET payload=? WHERE scope_key=? AND id=?').run(this.codec.seal('history-origin',scope,id,{...receipt,revoked:true}),scope,id)}
 }
 /** Canonical mutation observers call before write. A failed mutation stays conservatively revoked. */
 retire(scope:string,owner:HistoryOriginOwner,mutation:'append'|'delete'|'repair',entry?:{kind:string;payload?:{anchorUserTurnId?:string;disposition?:string}}):void {
  if(!this.db.isTransaction)throw Error('MEMORY_TRANSACTION_REQUIRED');
  if(mutation==='append'&&entry?.kind!=='turn_rewind')return;
  const rows=this.db.prepare('SELECT id,payload FROM history_origins WHERE scope_key=?').all(scope).map(row=>({id:row.id as string,receipt:this.codec.open<Receipt>('history-origin',scope,row.id as string,row.payload)})).filter(({receipt:r})=>r.actorKey===owner.actorKey&&r.providerId===owner.providerId&&r.sessionId===owner.sessionId);
  const anchors=rows.filter(({receipt:r})=>r.event.originalRole==='user'&&r.event.turnId===entry?.payload?.anchorUserTurnId),cutoff=anchors.length?Math.max(...anchors.map(({receipt:r})=>r.event.seq)):0;
  for(const {id,receipt} of rows){if(mutation==='append'&&cutoff>0&&(receipt.event.seq<cutoff||receipt.event.seq===cutoff&&entry?.payload?.disposition==='keep_user'))continue;
   this.db.prepare('UPDATE history_origins SET payload=? WHERE scope_key=? AND id=?').run(this.codec.seal('history-origin',scope,id,{...receipt,revoked:true}),scope,id);
  }
 }
}
