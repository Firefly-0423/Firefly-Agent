import {createHash} from "node:crypto";
import {createEvidenceProjector,type PreparedEvidenceV1,type EvidenceRefV1} from "../../../shared/evidence/untrusted-memory";
import {createVerificationResolver} from "../../../shared/evidence/verification-receipt";
import type {ProjectJournal,JournalEntry,ProjectEpochRequest,ProjectEpochSnapshot} from "../../memory/recall/project-journal";
import {inspectRepairRoot,makeScopedRepairFiles} from "../tools/project-repair-files";
import type {RepairHost} from "../tools/project-repair-capture";
import type {ToolContext} from "../../tooling/registry/tool-context";
import type {ProjectRepairRegistration} from "../tools/project-repair-observer";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
export interface LessonSession {sessionId:string;project:string;root:string;profileId:string;destination:string;account:string;actor:string}
type Target={accountKey:string;actorKey:string;sessionId:string;projectKey:string|null;runId:string;modelProfileId:string;grantEpoch:number;
 evidenceEpoch?:{kind:"new"|"resume";originRunId:string};assertCurrent():void};
type Options={session:(id:string)=>LessonSession|null;read:(project:string)=>Promise<ProjectJournal>;epoch:(project:string,request:ProjectEpochRequest)=>Promise<ProjectEpochSnapshot|null>;cas:(project:string,previous:number,j:ProjectJournal)=>Promise<ProjectJournal>;hint:()=>void;ownsSink:(sink:object,id:string,run:string)=>boolean};
const section=(rows:JournalEntry[])=>[...new Set(rows.map(e=>e.row.binding.verificationType))].sort().map(type=>`- 修改同类源文件后，重新运行项目的 ${type} 验证；不要把工具已返回当作通过。`).join("\n");
const content=(rows:JournalEntry[])=>"# Firefly 项目经验\n\n"+section(rows)+"\n";
const same=(a:LessonSession|null,b:LessonSession)=>!!a&&a.project===b.project&&a.account===b.account&&a.actor===b.actor&&a.profileId===b.profileId&&a.destination===b.destination&&a.root===b.root;
/** One installed desktop/account owner; all journal access uses its existing actor writer. */
export function createProjectLessons(o:Options){
 let closed=false;const active=new Map<string,ProjectJournal>(),changing=new Set<string>(),queued=new Map<string,LessonSession>(),runs=new Map<string,{key:string;seal:Promise<ProjectEpochSnapshot|null>}>();
 const get=(id:string)=>{try{return closed?null:o.session(id)}catch{return null}};
 const load=async(project:string)=>{const j=await o.read(project);const seen=active.get(project);if(!seen||j.revision>=seen.revision)active.set(project,j);return active.get(project)!};
 const save=async(s:LessonSession,j:ProjectJournal,n:ProjectJournal)=>{const next=await o.cas(s.project,j.revision,{...n,revision:j.revision+1});const seen=active.get(s.project);if(!seen||next.revision>=seen.revision)active.set(s.project,next);return next};
 function live(s:LessonSession,epoch:number,rootKey:string,willWrite:boolean){
  const j=active.get(s.project);return !changing.has(s.project)&&same(get(s.sessionId),s)&&!!j&&j.epoch===epoch&&j.rootKey===rootKey&&(willWrite?j.write:j.readProfile===s.destination)&&inspectRepairRoot(s.root)?.key===rootKey;
 }
 function queue(s:LessonSession){if(!closed){queued.set(s.project,s);o.hint()}}
 function grantDTO(j:ProjectJournal,s:LessonSession){const root=inspectRepairRoot(s.root);return {write:!!root&&j.rootKey===root.key&&j.write,read:!!root&&j.rootKey===root.key&&j.readProfile===s.destination,revision:j.revision}}
 async function getGrant(id:string,check:()=>void){check();const s=get(id);if(!s)throw Error("MEMORY_PROJECT_DENIED");const j=await load(s.project);check();if(!same(get(id),s))throw Error("MEMORY_PROJECT_DENIED");if(j.write&&j.pendingDigest)queue(s);return grantDTO(j,s)}
 async function setGrant(id:string,op:"write"|"read",on:boolean,revision:number,check:()=>void){
  check();const s=get(id);if(!s||changing.has(s.project))throw Error("MEMORY_PROJECT_DENIED");changing.add(s.project);
  try{const j=await load(s.project);check();const root=inspectRepairRoot(s.root);if(!root||!same(get(id),s)||j.revision!==revision)throw Error("MEMORY_PROJECT_STALE");
   // Distinct write and model-use grants. A root replacement never inherits either authorization.
   const unchangedRoot=j.rootKey===root.key;
   const next={...j,epoch:j.epoch+1,rootKey:root.key,write:op==="write"?on:unchangedRoot&&j.write,readProfile:op==="read"?(on?s.destination:null):(unchangedRoot?j.readProfile:null),
    entries:unchangedRoot&&!(op==="write"&&!on)?j.entries:[],fileDigest:unchangedRoot?j.fileDigest:null,pendingDigest:null};
   const saved=await save(s,j,next);check();return grantDTO(saved,s);
  }finally{changing.delete(s.project)}
 }
 async function resolveHost(ctx:ToolContext):Promise<ProjectRepairRegistration|null>{
  const id=ctx.conversationId,run=ctx.runId;if(!id||!run||ctx.signal?.aborted)return null;const s=get(id);if(!s||!ctx.resolvedWorkspaceRoot)return null;
  const root=inspectRepairRoot(s.root);if(!root||inspectRepairRoot(ctx.resolvedWorkspaceRoot)?.key!==root.key)return null;
  const j=await load(s.project),epoch=j.epoch,valid=()=>!ctx.signal?.aborted&&live(s,epoch,root.key,true);
  if(!valid())return null;const files=makeScopedRepairFiles(root,valid,id);
  const host:RepairHost={binding:{accountKey:s.account,actorKey:s.actor,projectKey:s.project,workspaceRootKey:root.key,sessionKey:id,runId:run},isCurrent:valid,acceptsDirectory:cwd=>inspectRepairRoot(cwd)?.key===root.key,stamp:files.sourceVersion,
   async persist(e){const row=await load(s.project);if(!valid()||row.epoch!==epoch||await files.sourceVersion(e.file)!==e.row.binding.repairFingerprint||!valid()||row.entries.some(x=>x.row.receiptId===e.row.receiptId))return;
    const entries=[...row.entries.filter(old=>old.file.toLowerCase()!==e.file.toLowerCase()
     ||old.row.binding.repairFingerprint===e.row.binding.repairFingerprint),e].slice(-16);await save(s,row,{...row,entries,pendingDigest:sha(content(entries))});if(valid())queue(s);
   }};
  return {host,root:root.path,ownsSink:sink=>o.ownsSink(sink,id,run)};
 }
 async function drainOne(signal:AbortSignal){
  const next=queued.entries().next().value;if(!next||closed||signal.aborted)return false;const [key,s]=next;queued.delete(key);
  const j=await load(key),root=inspectRepairRoot(s.root);
  if(signal.aborted){queue(s);return true}
  if(!root||!j.pendingDigest||!j.entries.length||!live(s,j.epoch,root.key,true))return queued.size>0;
  const target=j.pendingDigest,valid=()=>!signal.aborted&&live(s,j.epoch,root.key,true)&&active.get(key)?.revision===j.revision;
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
  try{if(await authorized()&&await files.writeRules(content(j.entries),j.fileDigest,target,j.entries.map(e=>({file:e.file,version:e.row.binding.repairFingerprint})),authorized)&&await authorized())await save(s,j,{...j,fileDigest:target,pendingDigest:null,fileRevision:j.fileRevision+1});}
  finally{if(signal.aborted)queue(s)}
  return queued.size>0;
 }
 async function prepare(t:Readonly<Target>,signal:AbortSignal):Promise<readonly PreparedEvidenceV1[]>{
  try{t.assertCurrent();const s=get(t.sessionId);if(!s||t.accountKey!==s.account||t.actorKey!==s.actor||t.projectKey!==s.project||t.modelProfileId!==s.profileId||signal.aborted)return [];
   const j=await load(s.project),root=inspectRepairRoot(s.root);if(j.pendingDigest)queue(s);
   const epoch=t.evidenceEpoch;
   if(!root||!epoch||(epoch.kind==="new"&&epoch.originRunId!==t.runId))return [];
   const key=JSON.stringify([s.account,s.actor,s.project,t.sessionId,t.runId,s.destination,t.grantEpoch,epoch.kind,epoch.originRunId]);
   const valid=()=>{try{t.assertCurrent();return !signal.aborted&&live(s,j.epoch,root.key,false)
    &&active.get(s.project)?.fileRevision===j.fileRevision&&!active.get(s.project)?.pendingDigest}catch{return false}};
   let run=runs.get(t.runId);
   if(!run){
    if(runs.size>=256)return [];
    // Seal missing permissions as empty in this live run as well; later grants cannot widen it.
    const readable=live(s,j.epoch,root.key,false);
    const seal=readable?o.epoch(s.project,{...epoch,consumerSession:t.sessionId,destination:s.destination,transportEpoch:t.grantEpoch,
     lessonEpoch:j.epoch,rootKey:root.key}):Promise.resolve(null);
    run={key,seal};runs.set(t.runId,run);
   }
   if(run.key!==key)return [];
   const snapshot=await run.seal;
   if(!snapshot||snapshot.lessonEpoch!==j.epoch||snapshot.fileRevision!==j.fileRevision||!snapshot.fileDigest
    ||snapshot.fileDigest!==j.fileDigest||!snapshot.receiptIds.length||!valid())return [];
   const files=makeScopedRepairFiles(root,valid,t.sessionId),stamp=files.ruleStamp();if(!stamp||await files.rulesDigest()!==j.fileDigest||files.ruleStamp()!==stamp)return [];
   const ids=new Set(snapshot.receiptIds),rows=j.entries.filter(e=>ids.has(e.row.receiptId)),witnesses=new Map<string,string>();
   if(rows.length!==ids.size)return [];
   for(const e of rows){
    const st=files.sourceStamp(e.file);if(!st||await files.sourceVersion(e.file)!==e.row.binding.repairFingerprint||files.sourceStamp(e.file)!==st)return [];witnesses.set(e.file,st);
   }if(!rows.length||!valid())return [];
   const remains=()=>valid()&&files.ruleStamp()===stamp&&[...witnesses].every(([f,v])=>files.sourceStamp(f)===v);
   const ref:EvidenceRefV1={v:1,source:"project-lesson",sourceId:s.project,revision:String(j.fileRevision),sourceGeneration:j.fileRevision,grantEpoch:j.epoch,scope:{kind:"project",accountKey:s.account,actorKey:s.actor,projectKey:s.project,sessionKey:null}};
   const projector=createEvidenceProjector({audience:()=>remains()?{accountKey:s.account,actorKey:s.actor,projectKey:s.project,sessionKey:t.sessionId}:null,readCurrent:()=>remains()?{ref,text:section(rows)}:null,isCurrent:()=>remains()});
   return [await projector.projectUntrustedMemory(ref,signal)];
  }catch{return []}
 }
 return {getGrant,setGrant,resolveHost,drainOne,prepare,hasQueued:()=>queued.size>0,endRun(id:string){runs.delete(id)},close(){closed=true;queued.clear();active.clear();runs.clear()}};
}
