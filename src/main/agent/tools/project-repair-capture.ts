import {randomUUID} from "node:crypto";
import type {CommittedVerificationV1,VerificationBindingV1} from "../../../shared/evidence/verification-receipt";
type Kind=VerificationBindingV1["verificationType"];
export type RepairRunIdentity=Omit<VerificationBindingV1,"callId"|"verificationType"|"repairFingerprint">;
export interface RepairCandidate {row:CommittedVerificationV1;file:string;failureCallId:string;repairCallId:string}
export interface RepairHost {
 binding:RepairRunIdentity;
 isCurrent():boolean; acceptsDirectory?(cwd:string):boolean;
 /** A governed source file's physical identity and bytes from the native handle, never console output. */
 stamp(relative:string):Promise<string|null>;
 persist(candidate:RepairCandidate):Promise<void>;
}
interface Step {stepId:string;type:Kind;cwd:string;exitCode:number|null;passed:boolean;skipped:boolean;timedOut:boolean}
type Pending={tool:"write_file"|"run_verification";apply:()=>Promise<boolean>};
export function createRepairCapture(owner:RepairHost){
 let seq=0,failed:{id:string;kind:Kind;recipe:string;seq:number}|undefined,fix:{id:string;file:string;version:string;incident:number}|undefined;
 const pending=new Map<string,Pending>(),root=(cwd:string)=>owner.acceptsDirectory?owner.acceptsDirectory(cwd):cwd===owner.binding.workspaceRootKey;
 function stage(id:string,p:Pending){if(!id||pending.has(id)||pending.size>=24){pending.clear();failed=undefined;fix=undefined;seq++;return}pending.set(id,p)}
 return {
  armed:()=>!!failed&&owner.isCurrent(),
  stamp:async(file:string)=>failed&&owner.isCurrent()?owner.stamp(file):null,
  async beginVerification(id:string,kind:Kind,cwd:string,recipe:string){
   if(!owner.isCurrent()||!root(cwd)||!recipe)return null;
   const incident=failed,repair=fix,before=incident?.kind===kind&&incident.recipe===recipe&&repair?.incident===incident.seq?await owner.stamp(repair.file):null;
   if(!owner.isCurrent())return null;
   return async(step:Step)=>{
    if(!owner.isCurrent()||!root(step.cwd)||step.type!==kind||!step.stepId||step.skipped||step.timedOut||!Number.isSafeInteger(step.exitCode)||step.exitCode===null||step.exitCode<0)return;
    if(!step.passed&&step.exitCode!==0){stage(id,{tool:"run_verification",apply:async()=>{if(!owner.isCurrent())return false;failed={id,kind,recipe,seq:++seq};fix=undefined;return false}});return}
    if(!step.passed||step.exitCode!==0||!incident||incident.recipe!==recipe||!repair||before!==repair.version||failed!==incident||fix!==repair||await owner.stamp(repair.file)!==before)return;
    stage(id,{tool:"run_verification",apply:async()=>{
     if(!owner.isCurrent()||failed!==incident||fix!==repair||await owner.stamp(repair.file)!==before||!owner.isCurrent())return false;
     const {workspaceRootKey}=owner.binding;const receipt:CommittedVerificationV1={v:1,receiptId:randomUUID(),binding:{...owner.binding,callId:id,verificationType:kind,repairFingerprint:repair.version},toolId:"run_verification",runnerStepId:step.stepId,committed:true,paired:true,startRootKey:workspaceRootKey,endRootKey:workspaceRootKey,startFingerprint:repair.version,endFingerprint:repair.version,passed:true,exitCode:0,timedOut:false,skipped:false,cancelled:false};
     await owner.persist({row:receipt,file:repair.file,failureCallId:incident.id,repairCallId:repair.id});if(failed===incident){failed=undefined;fix=undefined}return true;
    }});
   };
  },
  async changedFile(id:string,file:string,before:string,after:string){
   const incident=failed;if(!incident||!owner.isCurrent()||!before||before===after||await owner.stamp(file)!==after||!owner.isCurrent())return;
   stage(id,{tool:"write_file",apply:async()=>{if(failed!==incident||!owner.isCurrent()||await owner.stamp(file)!==after)return false;fix={id,file,version:after,incident:incident.seq};return false}});
  },
  async committed(id:string,tool:string){const p=pending.get(id);pending.delete(id);return p?.tool===tool&&owner.isCurrent()?p.apply():false},
  discard(id:string){pending.delete(id)},
 };
}
