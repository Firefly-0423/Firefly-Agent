import {createHash} from "node:crypto";
import {skillTokens} from "../../model/prompt/skill-budget";
import {createEvidenceProjector,formatUntrustedMemory,type PreparedEvidenceV1,type EvidenceRefV1} from "../../../shared/evidence/untrusted-memory";
import {createVerificationResolver} from "../../../shared/evidence/verification-receipt";
import type {ProjectJournal,JournalEntry,ProjectEpochRequest,ProjectEpochSnapshot} from "../../memory/recall/project-journal";
import {inspectRepairRoot,makeScopedRepairFiles} from "../tools/project-repair-files";
import {repairGuidance,isRepairLessonKind} from "../../memory/recall/project-lesson-kinds";
import type {RepairHost,RepairCandidate} from "../tools/project-repair-capture";
import type {ToolContext} from "../../tooling/registry/tool-context";
import type {ProjectRepairRegistration} from "../tools/project-repair-observer";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
export interface LessonSession {sessionId:string;project:string;root:string;profileId:string;destination:string|null;bindingId:string;account:string;actor:string}
type Target={accountKey:string;actorKey:string;sessionId:string;projectKey:string|null;runId:string;modelProfileId:string;grantEpoch:number;
 evidenceEpoch?:{kind:"new"|"resume";originRunId:string};assertCurrent():void};
type Options={session:(id:string)=>LessonSession|null;read:(project:string)=>Promise<ProjectJournal>;epoch:(project:string,request:ProjectEpochRequest)=>Promise<ProjectEpochSnapshot|null>;cas:(project:string,previous:number,j:ProjectJournal,check?:()=>void)=>Promise<ProjectJournal>;hint:()=>void;ownsSink:(sink:object,id:string,run:string)=>boolean};
const section=(rows:JournalEntry[])=> {
 const grouped=new Map<keyof typeof repairGuidance,Set<string>>();
 for(const e of rows)if(isRepairLessonKind(e.lessonKind)){
  const types=grouped.get(e.lessonKind)??new Set<string>();types.add(e.row.binding.verificationType);grouped.set(e.lessonKind,types);
 }
 return [...grouped.keys()].sort().map(kind=>"- "+repairGuidance[kind]+" ("+[...grouped.get(kind)!].sort().join(", ")+")").join("\n");
};
const content=(rows:JournalEntry[])=>"# Firefly 项目经验\n\n"+section(rows)+"\n";
const same=(a:LessonSession|null,b:LessonSession)=>!!a&&a.project===b.project&&a.account===b.account&&a.actor===b.actor&&a.profileId===b.profileId&&a.destination===b.destination&&a.bindingId===b.bindingId&&a.root===b.root;
/** One installed desktop/account owner; all journal access uses its existing actor writer. */
export function createProjectLessons(o:Options){
 let closed=false;const active=new Map<string,ProjectJournal>(),changing=new Set<string>(),queued=new Map<string,LessonSession>(),runs=new Map<string,{key:string;seal:Promise<ProjectEpochSnapshot|null>}>();
 // Volatile staging cannot be reconstructed from tool JSON after a process loss.
 // Recovery starts only after the real SQLite owner records one admitted candidate.
 const staged=new Map<string,{candidate:RepairCandidate;s:LessonSession;epoch:number;rootKey:string}>();
 const get=(id:string)=>{try{const session=closed?null:o.session(id);return session?{...session}:null}catch{return null}};
 const load=async(project:string)=>{const j=await o.read(project);const seen=active.get(project);if(!seen||j.revision>=seen.revision)active.set(project,j);return active.get(project)!};
 const save=async(s:LessonSession,j:ProjectJournal,n:ProjectJournal,check?:()=>void)=>{const next=await o.cas(s.project,j.revision,{...n,revision:j.revision+1},check);const seen=active.get(s.project);if(!seen||next.revision>=seen.revision)active.set(s.project,next);return next};
 function live(s:LessonSession,epoch:number,rootKey:string,willWrite:boolean){
  const j=active.get(s.project);return !changing.has(s.project)&&same(get(s.sessionId),s)&&!!j&&j.epoch===epoch&&j.rootKey===rootKey&&(willWrite?j.write:s.destination!==null&&j.readProfile===s.destination)&&inspectRepairRoot(s.root)?.key===rootKey;
 }
 function pendingWriterCurrent(j:ProjectJournal,s:LessonSession,rootKey:string):boolean{
  const w=j.pendingWriter;if(!w||!j.write||w.rootKey!==rootKey||w.writeEpoch!==j.writeEpoch)return false;
  const producer=get(w.sessionId);
  return !!producer&&producer.bindingId===w.bindingId&&producer.actor===s.actor&&producer.account===s.account&&
   producer.project===s.project&&inspectRepairRoot(producer.root)?.key===w.rootKey;
 }
 function queue(s:LessonSession){if(!closed){queued.set(s.project,s);o.hint()}}
 function grantDTO(j:ProjectJournal,s:LessonSession){
  const root=inspectRepairRoot(s.root),bound=!!root&&j.rootKey===root.key;
  const marker=bound?makeScopedRepairFiles(root,()=>same(get(s.sessionId),s),s.sessionId).ruleStamp():null;
  const expected=j.pendingStamp??j.fileStamp??null;
  return {write:bound&&j.write,read:bound&&s.destination!==null&&j.readProfile===s.destination,revision:j.revision,
   needsReview:bound&&(marker!==expected||!!j.pendingDigest&&!pendingWriterCurrent(j,s,root.key))};
 }
 async function getGrant(id:string,check:()=>void){check();const s=get(id);if(!s)throw Error("MEMORY_PROJECT_DENIED");const j=await load(s.project);check();if(!same(get(id),s))throw Error("MEMORY_PROJECT_DENIED");if(j.write&&j.pendingDigest)queue(s);return grantDTO(j,s)}
 async function setGrant(id:string,op:"write"|"read",on:boolean,revision:number,check:()=>void){
  check();const s=get(id);if(!s||changing.has(s.project))throw Error("MEMORY_PROJECT_DENIED");changing.add(s.project);
  try{const j=await load(s.project);check();const root=inspectRepairRoot(s.root);if(!root||!same(get(id),s)||j.revision!==revision||(op==="read"&&on&&s.destination===null))throw Error("MEMORY_PROJECT_STALE");
   // Distinct write and model-use grants. A root replacement never inherits either authorization.
   const unchangedRoot=j.rootKey===root.key;
   const writeEpoch=(j.writeEpoch??0)+(!unchangedRoot||op==="write"&&j.write!==on?1:0);
   const next={...j,epoch:j.epoch+1,rootKey:root.key,writeEpoch,write:op==="write"?on:unchangedRoot&&j.write,readProfile:op==="read"?(on?s.destination:null):(unchangedRoot?j.readProfile:null),
    entries:unchangedRoot?j.entries:[],fileDigest:unchangedRoot?j.fileDigest:null,pendingDigest:unchangedRoot?j.pendingDigest:null,
    fileStamp:unchangedRoot?j.fileStamp??null:null,pendingStamp:unchangedRoot?j.pendingStamp??null:null,
    pendingWriter:unchangedRoot?j.pendingWriter??null:null};
   const saved=await save(s,j,next,()=>{check();if(!same(get(id),s)||inspectRepairRoot(s.root)?.key!==root.key)throw Error("MEMORY_PROJECT_STALE")});check();return grantDTO(saved,s);
  }finally{changing.delete(s.project)}
 }
 function resolveHost(ctx:ToolContext):ProjectRepairRegistration|null{
  const id=ctx.conversationId,run=ctx.runId;if(!id||!run||ctx.signal?.aborted)return null;const s=get(id);if(!s||!ctx.resolvedWorkspaceRoot)return null;
  const root=inspectRepairRoot(s.root);if(!root||inspectRepairRoot(ctx.resolvedWorkspaceRoot)?.key!==root.key)return null;
  const j=active.get(s.project);
  if(!j){void load(s.project).catch(()=>undefined);return null}
  const epoch=j.epoch,valid=()=>!ctx.signal?.aborted&&live(s,epoch,root.key,true);
  if(!valid())return null;
  const files=makeScopedRepairFiles(root,valid,id);
  const host:RepairHost={binding:{accountKey:s.account,actorKey:s.actor,projectKey:s.project,workspaceRootKey:root.key,sessionKey:id,runId:run},
   isCurrent:valid,acceptsDirectory:cwd=>inspectRepairRoot(cwd)?.key===root.key,sample:files.sampleSource,
   enqueue(candidate){
    if(!valid()||staged.size>=64)return;
    staged.set(candidate.row.receiptId,{candidate,s,epoch,rootKey:root.key});o.hint();
   }};
  return {host,root:root.path,ownsSink:sink=>o.ownsSink(sink,id,run)};
 }
 async function drainOne(signal:AbortSignal){
  const prior=queued.size?undefined:staged.entries().next().value;
  if(prior&&!signal.aborted&&!closed){
   const [id,value]=prior,{candidate:e,s,epoch,rootKey}=value;staged.delete(id);
   const valid=()=>!signal.aborted&&live(s,epoch,rootKey,true);
   try{
    const row=await load(s.project),root=inspectRepairRoot(s.root);
    if(!valid()||row.epoch!==epoch||!root||root.key!==rootKey||row.entries.some(x=>x.row.receiptId===id))return hasQueued();
    const files=makeScopedRepairFiles(root,valid,s.sessionId);
    if(files.sourceStamp(e.file)!==e.sourceStamp||await files.sourceVersion(e.file)!==e.row.binding.repairFingerprint||
     files.sourceStamp(e.file)!==e.sourceStamp||!valid())return hasQueued();
    if(row.pendingStamp||row.pendingDigest&&!row.pendingWriter)return hasQueued();
    const {sourceStamp:_temporary,...record}=e;
    const entries=[...row.entries.filter(old=>old.lessonKind&&old.row.receiptId!==row.pendingWriter?.receiptId&&(old.file.toLowerCase()!==e.file.toLowerCase()
     ||old.row.binding.repairFingerprint===e.row.binding.repairFingerprint)),record].slice(-16);
    const writeEpoch=row.writeEpoch??0,pendingWriter={sessionId:s.sessionId,bindingId:s.bindingId,rootKey,writeEpoch,receiptId:id};
    await save(s,row,{...row,entries,writeEpoch,pendingWriter,pendingDigest:sha(content(entries)),pendingStamp:null});if(valid())queue(s);
   }finally{if(signal.aborted&&!staged.has(id)&&staged.size<64)staged.set(id,value)}
   return hasQueued();
  }
  const next=queued.entries().next().value;if(!next||closed||signal.aborted)return false;const [key,s]=next;queued.delete(key);
  const j=await load(key),root=inspectRepairRoot(s.root);
  if(signal.aborted){queue(s);return true}
  if(!root||!j.pendingDigest||!j.entries.length||!live(s,j.epoch,root.key,true)||!pendingWriterCurrent(j,s,root.key))return hasQueued();
  const target=j.pendingDigest,valid=()=>!signal.aborted&&live(s,j.epoch,root.key,true)&&active.get(key)?.revision===j.revision&&pendingWriterCurrent(j,s,root.key);
  const files=makeScopedRepairFiles(root,valid,s.sessionId);
  async function authorized(){
   if(!valid()||!root)return false;
   const fresh=await load(key);if(fresh.revision!==j.revision||fresh.pendingDigest!==target||!valid())return false;
   for(const entry of fresh.entries){
    const expected=entry.row.binding;
    // The native writer holds and checks each of these versions until the atomic write decision.
    const resolver=createVerificationResolver({readCommitted:rid=>fresh.entries.find(e=>e.row.receiptId===rid)?.row??null,isCurrent:b=>valid()&&b.workspaceRootKey===root!.key});
    if(!await resolver.resolveVerifiedRepair({v:1,receiptId:entry.row.receiptId},expected,signal))return false;
   }return valid();
  }
  try{
   if(!await authorized())return hasQueued();
   const witnesses=j.entries.map(e=>({file:e.file,version:e.row.binding.repairFingerprint}));
   if(j.pendingStamp){
    const written=await files.rulesWitness();
    if(!written||written.stamp!==j.pendingStamp||written.digest!==target)return hasQueued();
    for(const witness of witnesses)if(await files.sourceVersion(witness.file)!==witness.version||!valid())return hasQueued();
    if(await authorized())await save(s,j,{...j,fileDigest:target,fileStamp:j.pendingStamp,pendingDigest:null,pendingStamp:null,pendingWriter:null,fileRevision:j.fileRevision+1});
   }else if(j.entries.every(e=>isRepairLessonKind(e.lessonKind))){
    await files.writeRules(content(j.entries),j.fileDigest,j.fileStamp??null,target,witnesses,authorized,async stamp=>{
     if(!await authorized())return false;
     const recorded=await save(s,j,{...j,pendingStamp:stamp});
     if(recorded.pendingStamp===stamp&&live(s,j.epoch,root.key,true))queue(s);
     return recorded.pendingStamp===stamp;
    });
   }
  }finally{if(signal.aborted)queue(s)}
  return hasQueued();
 }
 async function prepare(t:Readonly<Target>,signal:AbortSignal):Promise<readonly PreparedEvidenceV1[]>{
  try{t.assertCurrent();const s=get(t.sessionId);if(!s||t.accountKey!==s.account||t.actorKey!==s.actor||t.projectKey!==s.project||t.modelProfileId!==s.profileId||signal.aborted)return [];
   const j=await load(s.project),root=inspectRepairRoot(s.root);if(j.pendingDigest)queue(s);
   const epoch=t.evidenceEpoch;
   if(!root||!epoch||(epoch.kind==="new"&&epoch.originRunId!==t.runId))return [];
   const key=JSON.stringify([s.account,s.actor,s.project,t.sessionId,t.runId,s.destination,s.bindingId,t.grantEpoch,epoch.kind,epoch.originRunId]);
   const valid=()=>{try{t.assertCurrent();return !signal.aborted&&live(s,j.epoch,root.key,false)
    &&active.get(s.project)?.fileRevision===j.fileRevision&&!active.get(s.project)?.pendingStamp}catch{return false}};
   let run=runs.get(t.runId);
   if(!run){
    if(runs.size>=256)return [];
    // Seal missing permissions as empty in this live run as well; later grants cannot widen it.
    const readable=live(s,j.epoch,root.key,false);
    const seal=readable&&s.destination!==null?o.epoch(s.project,{...epoch,consumerSession:t.sessionId,destination:s.destination,workspaceBindingId:s.bindingId,
     lessonEpoch:j.epoch,rootKey:root.key}):Promise.resolve(null);
    run={key,seal};runs.set(t.runId,run);
   }
   if(run.key!==key)return [];
   const snapshot=await run.seal;
   if(!snapshot||snapshot.lessonEpoch!==j.epoch||snapshot.fileRevision!==j.fileRevision||!snapshot.fileDigest
    ||snapshot.fileDigest!==j.fileDigest||!snapshot.receiptIds.length||!valid())return [];
   const files=makeScopedRepairFiles(root,valid,t.sessionId),witness=await files.rulesWitness();
   if(!witness||witness.digest!==j.fileDigest||witness.stamp!==j.fileStamp)return [];
   const stamp=witness.stamp;
   const ids=new Set(snapshot.receiptIds),rows=j.entries.filter(e=>ids.has(e.row.receiptId)),witnesses=new Map<string,string>();
   if(rows.length!==ids.size)return [];
   for(const e of rows){
    const st=files.sourceStamp(e.file);if(!st||await files.sourceVersion(e.file)!==e.row.binding.repairFingerprint||files.sourceStamp(e.file)!==st)return [];witnesses.set(e.file,st);
   }if(!rows.length||!valid())return [];
   const text=section(rows),framed=formatUntrustedMemory("project-lesson",text);
   if(!framed||skillTokens(framed)>2000)return [];
   const remains=()=>valid()&&files.ruleStamp()===stamp&&[...witnesses].every(([f,v])=>files.sourceStamp(f)===v);
   const ref:EvidenceRefV1={v:1,source:"project-lesson",sourceId:s.project,revision:String(j.fileRevision),sourceGeneration:j.fileRevision,grantEpoch:j.epoch,scope:{kind:"project",accountKey:s.account,actorKey:s.actor,projectKey:s.project,sessionKey:null}};
   const projector=createEvidenceProjector({audience:()=>remains()?{accountKey:s.account,actorKey:s.actor,projectKey:s.project,sessionKey:t.sessionId}:null,readCurrent:()=>remains()?{ref,text}:null,isCurrent:()=>remains()});
   const prepared=await projector.projectUntrustedMemory(ref,signal);
   // The shared projector can return the same empty sentinel for unrelated runs.
   // Give this newly minted result its own lease identity; defer all checks to send.
   return [Object.freeze({atSend:()=>prepared.atSend()})];
  }catch{return []}
 }
 function hasQueued(){return staged.size>0||queued.size>0}
 return {getGrant,setGrant,resolveHost,drainOne,prepare,hasQueued,endRun(id:string){runs.delete(id)},close(){closed=true;queued.clear();staged.clear();active.clear();runs.clear()}};
}
