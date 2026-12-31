import type {CommittedVerificationV1} from "../../../shared/evidence/verification-receipt";
import {isRepairLessonKind,type RepairLessonKind} from "./project-lesson-kinds";
import {objectFields} from "../core/command-validation";
export interface ProjectEpochRequest {
 kind:"new"|"resume";originRunId:string;consumerSession:string;destination:string;workspaceBindingId:string;lessonEpoch:number;rootKey:string;
}
export interface ProjectEpochSnapshot {
 originRunId:string;consumerSession:string;destination:string;workspaceBindingId:string;lessonEpoch:number;rootKey:string;
 fileDigest:string|null;fileRevision:number;receiptIds:string[];
}
export interface JournalEntry {row:CommittedVerificationV1;file:string;failureCallId:string;repairCallId:string;lessonKind?:RepairLessonKind;verifiedAt?:number}
/** Receipt pointer only. Not guidance, not a repair pair, never part of a model epoch. */
export interface FirstPassFact {sessionId:string;runId:string;callId:string;verificationType:CommittedVerificationV1["binding"]["verificationType"];stepId:string;verifiedAt:number}
export const MAX_FIRST_PASS_FACTS=64;
export interface PendingProjectWriter {
 sessionId:string;bindingId:string;rootKey:string;writeEpoch:number;receiptId:string;
}
export interface ProjectJournal {revision:number;epoch:number;rootKey:string|null;write:boolean;readProfile:string|null;entries:JournalEntry[];firstPassFacts?:FirstPassFact[];fileDigest:string|null;pendingDigest:string|null;fileRevision:number;fileStamp?:string|null;pendingStamp?:string|null;writeEpoch?:number;pendingWriter?:PendingProjectWriter|null}
export function emptyProjectJournal():ProjectJournal{return {revision:0,epoch:0,rootKey:null,write:false,readProfile:null,entries:[],fileDigest:null,pendingDigest:null,fileRevision:0,fileStamp:null,pendingStamp:null,writeEpoch:0,pendingWriter:null}}
const nat=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
const text=(s:unknown):s is string=>typeof s==="string"&&s.length>0&&s.length<=512&&!/[\u0000-\u001f\u007f]/.test(s);
function invalid():never{throw Error("MEMORY_PROJECT_INVALID")}
export function parseProjectEpoch(value:unknown):ProjectEpochRequest{
 const r=objectFields(value,["kind","originRunId","consumerSession","destination","workspaceBindingId","lessonEpoch","rootKey"]);
 if((r.kind!=="new"&&r.kind!=="resume")||![r.originRunId,r.consumerSession,r.destination,r.workspaceBindingId,r.rootKey].every(text)
  ||!nat(r.lessonEpoch))invalid();
 return r as unknown as ProjectEpochRequest;
}
export function snapshotProjectEpoch(req:ProjectEpochRequest,current:ProjectJournal,previous:readonly ProjectEpochSnapshot[]){
 if(current.rootKey!==req.rootKey||current.readProfile!==req.destination||current.epoch!==req.lessonEpoch)return {snapshot:null};
 const original=previous.find(s=>s.originRunId===req.originRunId);
 if(original)return {snapshot:original.consumerSession===req.consumerSession&&original.workspaceBindingId===req.workspaceBindingId&&original.destination===req.destination
  &&original.lessonEpoch===current.epoch&&original.rootKey===req.rootKey?original:null};
 if(req.kind==="resume")return {snapshot:null};
 const {kind:_kind,...binding}=req;
 const hasCommittedRules=current.fileDigest&&current.fileStamp&&(!current.pendingDigest||!!current.pendingWriter&&!current.pendingStamp);
 const snapshot:ProjectEpochSnapshot={...binding,fileDigest:hasCommittedRules?current.fileDigest:null,fileRevision:current.fileRevision,
  receiptIds:hasCommittedRules?current.entries.filter(e=>e.lessonKind!==undefined&&e.row.receiptId!==current.pendingWriter?.receiptId&&e.row.binding.runId!==req.originRunId).map(e=>e.row.receiptId):[]};
 return {snapshot,updated:[...previous,snapshot].slice(-64)};
}
export function parseProjectJournal(value:unknown,actor:string,scope:string,project:string):ProjectJournal{
 const j=objectFields(value,["revision","epoch","rootKey","write","readProfile","entries","fileDigest","pendingDigest","fileRevision"],["fileStamp","pendingStamp","writeEpoch","pendingWriter","firstPassFacts"]);
 if(!nat(j.revision)||!nat(j.epoch)||!nat(j.fileRevision)||j.writeEpoch!==undefined&&!nat(j.writeEpoch)||typeof j.write!=="boolean"||j.rootKey!==null&&!text(j.rootKey)||j.readProfile!==null&&!text(j.readProfile)||!Array.isArray(j.entries)||j.entries.length>16)invalid();
 for(const d of [j.fileDigest,j.pendingDigest,j.fileStamp??null,j.pendingStamp??null])if(d!==null&&!(typeof d==="string"&&/^[a-f0-9]{64}$/.test(d)))invalid();
 const ids=new Set<string>();for(const item of j.entries){
  const e=objectFields(item,["row","file","failureCallId","repairCallId"],["lessonKind","verifiedAt"]);if(e.verifiedAt!==undefined&&!nat(e.verifiedAt))invalid();if(e.lessonKind!==undefined&&!isRepairLessonKind(e.lessonKind))invalid();if(!text(e.file)||!/^([\w -]+\/)*[\w .-]+\.(?:[cm]?[jt]sx?|rs)$/i.test(e.file)||e.file.split("/").some(p=>p.startsWith(".")||p===".."||/^(node_modules|build|dist|target)$/i.test(p))||!text(e.failureCallId)||!text(e.repairCallId))invalid();
  const r=objectFields(e.row,["v","receiptId","binding","toolId","runnerStepId","committed","paired","startRootKey","endRootKey","startFingerprint","endFingerprint","passed","exitCode","timedOut","skipped","cancelled"]);
  const b=objectFields(r.binding,["accountKey","actorKey","projectKey","workspaceRootKey","sessionKey","runId","callId","verificationType","repairFingerprint"]);
  if(!Object.values(b).every(text)||b.actorKey!==actor||b.accountKey!==scope||b.projectKey!==project||b.workspaceRootKey!==j.rootKey||!["test","typecheck","build","lint"].includes(String(b.verificationType))||!text(r.receiptId)||ids.has(r.receiptId)||r.v!==1||r.toolId!=="run_verification"||!text(r.runnerStepId)||r.committed!==true||r.paired!==true||r.passed!==true||r.exitCode!==0||r.timedOut!==false||r.cancelled!==false||r.skipped!==false||r.startRootKey!==b.workspaceRootKey||r.endRootKey!==b.workspaceRootKey||r.startFingerprint!==b.repairFingerprint||r.endFingerprint!==b.repairFingerprint)invalid();
  ids.add(r.receiptId);
 }
 if(j.firstPassFacts!==undefined){
  if(!Array.isArray(j.firstPassFacts)||j.firstPassFacts.length>MAX_FIRST_PASS_FACTS||j.firstPassFacts.length&&!j.rootKey)invalid();
  const seen=new Set<string>();
  for(const value of j.firstPassFacts){
   const fact=objectFields(value,["sessionId","runId","callId","verificationType","stepId","verifiedAt"]);
   const key=JSON.stringify([fact.sessionId,fact.runId]);
   if(![fact.sessionId,fact.runId,fact.callId].every(text)||typeof fact.verificationType!=="string"||!["test","typecheck","build","lint"].includes(fact.verificationType)||
    fact.stepId!=="run_verification_"+fact.verificationType||!nat(fact.verifiedAt)||seen.has(key))invalid();
   if((j.entries as JournalEntry[]).some(e=>e.row.binding.sessionKey===fact.sessionId&&e.row.binding.runId===fact.runId&&e.row.binding.callId===fact.callId))invalid();
   seen.add(key);
  }
 }
 if(j.pendingWriter!=null){
  const writer=objectFields(j.pendingWriter,["sessionId","bindingId","rootKey","writeEpoch","receiptId"]);
  if(![writer.sessionId,writer.bindingId,writer.rootKey,writer.receiptId].every(text)||writer.rootKey!==j.rootKey||
    !j.pendingDigest||!nat(writer.writeEpoch)||!nat(j.writeEpoch)||(writer.writeEpoch as number)>(j.writeEpoch as number)||
    !ids.has(writer.receiptId as string))invalid();
  const record=(j.entries as JournalEntry[]).find(e=>e.row.receiptId===writer.receiptId);
  if(!record||record.row.binding.sessionKey!==writer.sessionId||record.row.binding.workspaceRootKey!==writer.rootKey)invalid();
 }
 return structuredClone(j) as unknown as ProjectJournal;
}
