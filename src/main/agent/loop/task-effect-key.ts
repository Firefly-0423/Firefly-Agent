import type { ToolContext } from "../../tooling/registry/tool-context";
import type {DirectBackgroundJobCreation} from "../tools/builtin-tools/shell-job-origin";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import type { AgentState } from "./types";
import { toolCallFingerprint } from "./types";
import { digestInvocation } from "./external-recovery-identity";
import { workCodeBackgroundEffect,workCodeBackgroundEffectId } from "./run-recovery";

export const taskEffectKey=(tool:string,args:Record<string,unknown>):string=>digestInvocation(toolCallFingerprint(tool,args));
type ShellIdentity={command:string;cwd:string;shell:"cmd"|"bash"};
type JobObservation={id:string;kind:"missing"|"settled"|"running"};
export type TaskEffectCapture={runId:string;callId:string;prior:ReadonlySet<string>;effectKey?:string;backgroundJobId?:string;observation?:JobObservation};
export type TaskEffectProof=Readonly<Omit<TaskEffectCapture,"prior">>;
const invocationCapture=new WeakMap<ToolContext,TaskEffectCapture>();
const resultProofs=new WeakMap<object,TaskEffectProof>();
// A live-process observation needs the exact original Main job, never just a persisted/reused job ID.
const liveJobOwners=new Map<string,{session:string;workspace:string;binding:string;snapshot:()=>ReturnType<DirectBackgroundJobCreation["control"]["snapshot"]>}>();

/** Installed on the actual dispatch context after current Main admission, never on a model argument object. */
export function beginTaskEffectCapture(context:ToolContext,prior:ReadonlySet<string>):TaskEffectCapture {
  if(!context.runId||!context.toolCallId)throw Error("TASK_EFFECT_UNBOUND");
  const capture:TaskEffectCapture={runId:context.runId,callId:context.toolCallId,prior};
  invocationCapture.set(context,capture);return capture;
}
export function hasTaskEffectCapture(context:ToolContext|undefined):boolean{return !!context&&invocationCapture.has(context);}
export function captureShellTaskIdentity(context:ToolContext|undefined,facts:ShellIdentity):void {
  const capture=context&&invocationCapture.get(context);if(!capture)return;
  const key=taskEffectKey("run_shell",facts);
  if(capture.prior.has(key))throw new ToolExecutionError("E_TASK_EFFECT_ALREADY_COMPLETED","此命令在前一次执行中已发起或完成；请核实结果，不要自动重复。","runtime_safety",false,"not_applied",false);
  if(capture.effectKey&&capture.effectKey!==key)throw new ToolExecutionError("E_SHELL_CWD_CHANGED","命令准备期间实际工作目录已变化。","permission_denied",false,"not_applied",false);
  capture.effectKey=key;
}
export function captureShellTaskLaunch(context:ToolContext|undefined,jobId:string,owner?:DirectBackgroundJobCreation|null):void {
  const capture=context&&invocationCapture.get(context);if(!capture?.effectKey||!context)return;
  capture.backgroundJobId=jobId;
  if(owner&&owner.sessionId===context.conversationId&&owner.runId===context.runId&&owner.scope.toolCallId===context.toolCallId
    &&owner.workspaceAuthority===context.workspaceAuthority&&owner.scope.workspaceId===context.execution?.scope.workspaceId&&owner.workspaceAuthority.binding.bindingId){
    liveJobOwners.set(jobId,{session:owner.sessionId,workspace:owner.scope.workspaceId,binding:owner.workspaceAuthority.binding.bindingId,snapshot:()=>owner.control.snapshot()});
    if(liveJobOwners.size>2048)liveJobOwners.delete(liveJobOwners.keys().next().value!);
  }
}
export function captureShellJobObservation(context:ToolContext|undefined,id:string,kind:JobObservation["kind"]):void {
  const capture=context&&invocationCapture.get(context);if(!capture||!context)return;
  if(kind==="missing"){capture.observation={id,kind};return;}
  const owner=liveJobOwners.get(id),authority=context.workspaceAuthority;
  const owned=!!owner&&owner.session===context.conversationId&&owner.workspace===context.execution?.scope.workspaceId
    &&owner.binding===authority?.binding.bindingId&&authority?.directoryCurrent()===true;
  const snapshot=owned?owner!.snapshot():null;
  const current=kind==="running"?snapshot?.phase==="running"&&snapshot.status==="running"&&!snapshot.processSettled:snapshot?.phase==="settled"&&snapshot.processSettled;
  // An actual live job that cannot prove its original owner is still not evidence of this launch.
  capture.observation={id,kind:current?kind:"missing"};
}
/** Bind facts from the real dispatcher, not from tool output or a candidate observation's fields. */
export function bindTaskEffectProof(result:object,capture:TaskEffectCapture):void {
  const {runId,callId,effectKey,backgroundJobId,observation}=capture;
  if(effectKey||backgroundJobId||observation)resultProofs.set(result,Object.freeze({runId,callId,...(effectKey?{effectKey}:{}),...(backgroundJobId?{backgroundJobId}:{}),...(observation?{observation:Object.freeze({...observation})}:{})}));
}
export function carryTaskEffectProof(from:object,to:object):void {
  const proof=resultProofs.get(from);if(proof)resultProofs.set(to,proof);
}
export function taskEffectProof(result:object):TaskEffectProof|undefined{return resultProofs.get(result);}
export function applyTaskEffectObservation(state:AgentState,proof:TaskEffectProof):void {
  if(proof.backgroundJobId&&proof.effectKey){
    const jobs=state.pendingShellJobIds??=[];if(!jobs.includes(proof.backgroundJobId))jobs.push(proof.backgroundJobId);
  }
  const observation=proof.observation;
  if(!observation||!state.pendingShellJobIds?.includes(observation.id))return;
  const id=workCodeBackgroundEffectId(observation.id);
  if(observation.kind==="missing"){
    if(!state.uncertainEffects.some(effect=>effect.id===id))state.uncertainEffects.push(workCodeBackgroundEffect(observation.id));
  }else{
    if(observation.kind==="settled")state.pendingShellJobIds=state.pendingShellJobIds.filter(job=>job!==observation.id);
    state.uncertainEffects=state.uncertainEffects.filter(effect=>effect.id!==id);
  }
}
