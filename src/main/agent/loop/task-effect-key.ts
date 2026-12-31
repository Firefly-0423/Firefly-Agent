import type { ToolContext } from "../../tooling/registry/tool-context";
import type { AgentState } from "./types";
import { toolCallFingerprint } from "./types";
import { digestInvocation } from "./external-recovery-identity";
import { workCodeBackgroundEffect,workCodeBackgroundEffectId } from "./run-recovery";
import {beginHostTaskEffectCapture,type TaskEffectCapture,type TaskEffectProof} from "../tools/task-effect-capture";
export {captureShellTaskIdentity,captureShellTaskLaunch,captureShellJobObservation,hasTaskEffectCapture} from "../tools/task-effect-capture";
export type {TaskEffectCapture,TaskEffectProof} from "../tools/task-effect-capture";

export const taskEffectKey=(tool:string,args:Record<string,unknown>):string=>digestInvocation(toolCallFingerprint(tool,args));
const resultProofs=new WeakMap<object,TaskEffectProof>();
/** Bind the existing canonical identity function to the actual host context, not a model or tool result. */
export function beginTaskEffectCapture(context:ToolContext,prior:ReadonlySet<string>):TaskEffectCapture {
  return beginHostTaskEffectCapture(context,prior,taskEffectKey);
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
