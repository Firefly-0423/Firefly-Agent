/** This module cannot issue receipts. Host runner + committed transcript ownership lives above it. */
export interface VerificationRefV1 { readonly v:1;readonly receiptId:string }
export type VerificationBindingV1 = Readonly<{
  accountKey:string; actorKey:string; projectKey:string; workspaceRootKey:string; sessionKey:string;
  runId:string; callId:string; verificationType:"typecheck"|"test"|"lint"|"build"; repairFingerprint:string;
}>;
/** Supplied only by the trusted owner after recovering its own committed data, never by a tool/IPC caller. */
export type CommittedVerificationV1=VerificationRefV1 & Readonly<{
  binding:VerificationBindingV1;toolId:string;runnerStepId:string;committed:boolean;paired:boolean;
  startRootKey:string;endRootKey:string;startFingerprint:string;endFingerprint:string;
  passed:boolean;exitCode:number|null;timedOut:boolean;skipped:boolean;cancelled:boolean;
}>;
export interface VerificationReceiptOwnerV1 {
  /** Look up an exact receipt in the existing authoritative persisted ledger, not a result-text parser. */
  readCommitted(receiptId:string,signal?:AbortSignal):CommittedVerificationV1|null|Promise<CommittedVerificationV1|null>;
  /** Live account, actor, project, physical root and repair version. This is NOT filesystem write permission. */
  isCurrent(expected:VerificationBindingV1):boolean;
}
export type VerifiedRepairV1=VerificationRefV1&Readonly<{binding:VerificationBindingV1;runnerStepId:string}>;

const bindingKeys = ["accountKey","actorKey","projectKey","workspaceRootKey","sessionKey","runId","callId","verificationType","repairFingerprint"] as const;
const kinds=new Set(["typecheck","test","lint","build"]);
const key=(s:unknown):s is string=>typeof s==="string"&&s.length>0&&s.length<=512&&s.trim()===s&&!/[\u0000-\u001f\u007f]/u.test(s);
function dataShape(value:unknown,keys:readonly string[]):boolean{
  if(!value||typeof value!=="object")return false;
  const proto=Object.getPrototypeOf(value);
  return (proto===Object.prototype||proto===null)&&Reflect.ownKeys(value).length===keys.length&&keys.every(k=>{
    const prop=Object.getOwnPropertyDescriptor(value,k);return !!prop&&prop.enumerable&&"value" in prop;
  });
}
function validBinding(b:VerificationBindingV1){
  return dataShape(b,bindingKeys)&&bindingKeys.every(k=>key(b[k]))&&kinds.has(b.verificationType);
}
export function createVerificationResolver(owner:VerificationReceiptOwnerV1){
  const read=owner.readCommitted.bind(owner),current=owner.isCurrent.bind(owner);
  return Object.freeze({
    async resolveVerifiedRepair(input:VerificationRefV1,expected:VerificationBindingV1,signal?:AbortSignal):Promise<VerifiedRepairV1|null>{
      try{
        if(signal?.aborted||!dataShape(input,["v","receiptId"])||input.v!==1||!key(input.receiptId)||!validBinding(expected))return null;
        const receiptId=input.receiptId, binding=Object.freeze({...expected});
        if(current(binding)!==true)return null;
        const row=await read(receiptId,signal);
        if(!row||row.v!==1||row.receiptId!==receiptId||!validBinding(row.binding)||!bindingKeys.every(k=>row.binding[k]===binding[k])
          ||row.toolId!=="run_verification"||!key(row.runnerStepId)||row.committed!==true||row.paired!==true
          ||row.startRootKey!==binding.workspaceRootKey||row.endRootKey!==binding.workspaceRootKey
          ||row.startFingerprint!==binding.repairFingerprint||row.endFingerprint!==binding.repairFingerprint
          ||row.passed!==true||row.exitCode!==0||row.skipped!==false||row.timedOut!==false||row.cancelled!==false
          ||signal?.aborted||current(binding)!==true)return null;
        return Object.freeze({v:1,receiptId,binding,runnerStepId:row.runnerStepId});
      }catch{return null;}
    }
  });
}
