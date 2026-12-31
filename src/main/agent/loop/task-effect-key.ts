import type { ToolContext } from "../../tooling/registry/tool-context";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";
import type { AgentState } from "./types";
import { toolCallFingerprint } from "./types";
import { digestInvocation } from "./external-recovery-identity";
import { workCodeBackgroundEffect,workCodeBackgroundEffectId } from "./run-recovery";

export const taskEffectKey=(tool:string,args:Record<string,unknown>):string=>digestInvocation(toolCallFingerprint(tool,args));
type ShellIdentity={command:string;cwd:string;shell:"cmd"|"bash"};
type JobObservation={id:string;kind:"missing"|"settled"};
export type TaskEffectCapture={runId:string;callId:string;prior:ReadonlySet<string>;effectKey?:string;backgroundJobId?:string;observation?:JobObservation};
export type TaskEffectProof=Readonly<Omit<TaskEffectCapture,"prior">>;
const invocationCapture=new WeakMap<ToolContext,TaskEffectCapture>();
const resultProofs=new WeakMap<object,TaskEffectProof>();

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
export function captureShellTaskLaunch(context:ToolContext|undefined,jobId:string):void {
  const capture=context&&invocationCapture.get(context);if(capture?.effectKey)capture.backgroundJobId=jobId;
}
export function captureShellJobObservation(context:ToolContext|undefined,id:string,kind:JobObservation["kind"]):void {
  const capture=context&&invocationCapture.get(context);if(capture)capture.observation={id,kind};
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
    state.pendingShellJobIds=state.pendingShellJobIds.filter(job=>job!==observation.id);
    state.uncertainEffects=state.uncertainEffects.filter(effect=>effect.id!==id);
  }
}
