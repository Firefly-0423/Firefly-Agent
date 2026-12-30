import { randomUUID } from "node:crypto";
import type { CommittedVerificationV1, VerificationBindingV1 } from "../../../shared/evidence/verification-receipt";
import type { FirstPassFact } from "../../memory/recall/project-journal";
import type { RepairLessonKind } from "../../memory/recall/project-lesson-kinds";

type Kind = VerificationBindingV1["verificationType"];
export type RepairRunIdentity = Omit<VerificationBindingV1, "callId"|"verificationType"|"repairFingerprint">;
export interface RepairFileObservation { identity: string; stamp: string }
export interface RepairCandidate {
  row: CommittedVerificationV1; file: string; failureCallId: string; repairCallId: string;
  lessonKind: RepairLessonKind; sourceStamp: string; verifiedAt?:number;
}
export interface RepairHost {
  binding: RepairRunIdentity;
  isCurrent(): boolean;
  acceptsDirectory(cwd: string): boolean;
  /** Bounded observation of identity and write generation. No body or database I/O. */
  sample(file: string): RepairFileObservation | null;
  /** A bounded synchronous queue; the verified native admission and persistence happen only when idle. */
  enqueue(candidate: RepairCandidate): void;
  enqueueFirstPass?(fact: FirstPassFact): void;
}
interface Step {stepId:string;type:Kind;cwd:string;exitCode:number|null;passed:boolean;skipped:boolean;timedOut:boolean}
export type RepairEditTool = "write_file" | "str_replace";
type Pending = {tool:RepairEditTool|"run_verification";apply:(verifiedAt?:number,firstInRun?:boolean)=>boolean};
export function createRepairCapture(owner: RepairHost) {
  let seq=0;
  let edit:{id:string;tool:RepairEditTool;claimed:boolean}|undefined;
  let failed:{id:string;kind:Kind;recipe:string;seq:number}|undefined;
  let fix:{id:string;file:string;version:string;sourceStamp:string;lessonKind:RepairLessonKind;incident:number}|undefined;
  const pending = new Map<string,Pending>();
  function invalidateEpisode(){
    pending.clear();failed=undefined;fix=undefined;edit=undefined;seq++;
  }
  function stage(id:string,p:Pending){
    if(!id||pending.has(id)||pending.size>=24){invalidateEpisode();return}
    pending.set(id,p);
  }
  function reserveWrite(id:string,tool:RepairEditTool){
    if(!failed||!owner.isCurrent())return false;
    if(edit){invalidateEpisode();return false}
    edit={id,tool,claimed:false};return true;
  }
  return {
    reserveWrite,
    beginWrite(id:string,tool:RepairEditTool="write_file"){
      // Compatibility for existing trusted write_file callers outside the round wrapper.
      // Exact replacement must have the real dispatch reservation.
      if(!edit&&(tool!=="write_file"||!reserveWrite(id,tool)))return false;
      if(!edit||edit.id!==id||edit.tool!==tool||edit.claimed||!owner.isCurrent()){
        invalidateEpisode();return false;
      }
      edit.claimed=true;return true;
    },
    invalidateEpisode,
    sample(file:string){return failed&&owner.isCurrent()?owner.sample(file):null},
    beginVerification(id:string,kind:Kind,cwd:string,recipe:string){
      if(!owner.isCurrent()||!owner.acceptsDirectory(cwd)||!recipe)return;
      const incident=failed,repair=fix;
      const start=incident?.kind===kind&&incident.recipe===recipe&&repair?.incident===incident.seq
        ?owner.sample(repair.file)?.stamp:null;
      return (step:Step)=>{
        if(!owner.isCurrent()||!owner.acceptsDirectory(step.cwd)||step.type!==kind||!step.stepId||step.skipped||step.timedOut
          ||!Number.isSafeInteger(step.exitCode)||step.exitCode===null||step.exitCode<0)return;
        if(!step.passed&&step.exitCode!==0){
          stage(id,{tool:"run_verification",apply:()=>{
            if(owner.isCurrent()){invalidateEpisode();failed={id,kind,recipe,seq}}return false;
          }});
          return;
        }
        if(!incident&&step.passed&&step.exitCode===0&&step.stepId==="run_verification_"+kind){
          stage(id,{tool:"run_verification",apply:(verifiedAt,firstInRun)=>{
            if(!firstInRun||verifiedAt===undefined||!owner.isCurrent()||!owner.enqueueFirstPass)return false;
            owner.enqueueFirstPass({sessionId:owner.binding.sessionKey,runId:owner.binding.runId,callId:id,verificationType:kind,
              stepId:step.stepId,verifiedAt});
            return true;
          }});
          return;
        }
        if(!step.passed||step.exitCode!==0||!incident||incident.recipe!==recipe||!repair||start!==repair.sourceStamp||
          failed!==incident||fix!==repair||owner.sample(repair.file)?.stamp!==start)return;
        stage(id,{tool:"run_verification",apply:verifiedAt=>{
          if(!owner.isCurrent()||failed!==incident||fix!==repair||owner.sample(repair.file)?.stamp!==repair.sourceStamp)return false;
          const {workspaceRootKey}=owner.binding;
          const row:CommittedVerificationV1={v:1,receiptId:randomUUID(),binding:{...owner.binding,callId:id,verificationType:kind,
            repairFingerprint:repair.version},toolId:"run_verification",runnerStepId:step.stepId,committed:true,paired:true,
            startRootKey:workspaceRootKey,endRootKey:workspaceRootKey,startFingerprint:repair.version,endFingerprint:repair.version,
            passed:true,exitCode:0,timedOut:false,skipped:false,cancelled:false};
          owner.enqueue({row,file:repair.file,failureCallId:incident.id,repairCallId:repair.id,lessonKind:repair.lessonKind,sourceStamp:repair.sourceStamp,...(verifiedAt===undefined?{}:{verifiedAt})});
          invalidateEpisode();return true;
        }});
      };
    },
    changedFile(id:string,file:string,version:string,sourceStamp:string,lessonKind:RepairLessonKind,tool:RepairEditTool="write_file"){
      const incident=failed;
      if(!incident||edit?.id!==id||edit.tool!==tool||!edit.claimed||!owner.isCurrent()||owner.sample(file)?.stamp!==sourceStamp)return;
      stage(id,{tool,apply:()=>{
        if(failed===incident&&owner.isCurrent()&&owner.sample(file)?.stamp===sourceStamp){
          fix={id,file,version,sourceStamp,lessonKind,incident:incident.seq};
        }
        return false;
      }});
    },
    committed(id:string,tool:string,verifiedAt?:number,firstInRun=false){
      const p=pending.get(id);pending.delete(id);return p?.tool===tool&&owner.isCurrent()?p.apply(verifiedAt,firstInRun):false;
    },
    discard(id:string){pending.delete(id)},
  };
}
