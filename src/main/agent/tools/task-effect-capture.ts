import type { ToolContext } from "../../tooling/registry/tool-context";
import type {DirectBackgroundJobCreation} from "./builtin-tools/shell-job-origin";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";

type ShellIdentity={command:string;cwd:string;shell:"cmd"|"bash"};
type JobObservation={id:string;kind:"missing"|"settled"|"running"};
export type TaskEffectCapture={runId:string;callId:string;prior:ReadonlySet<string>;effectKey?:string;backgroundJobId?:string;observation?:JobObservation};
export type TaskEffectProof=Readonly<Omit<TaskEffectCapture,"prior">>;
const invocationCapture=new WeakMap<ToolContext,{capture:TaskEffectCapture;keyFor:(tool:string,args:Record<string,unknown>)=>string}>();
// A live-process observation needs the exact original Main job, never just a persisted/reused job ID.
const liveJobOwners=new Map<string,{session:string;workspace:string;binding:string;snapshot:()=>ReturnType<DirectBackgroundJobCreation["control"]["snapshot"]>}>();

/** Installed on the actual dispatch context after current Main admission, never on a model argument object. */
export function beginHostTaskEffectCapture(context:ToolContext,prior:ReadonlySet<string>,keyFor:(tool:string,args:Record<string,unknown>)=>string):TaskEffectCapture {
  if(!context.runId||!context.toolCallId)throw Error("TASK_EFFECT_UNBOUND");
  const capture:TaskEffectCapture={runId:context.runId,callId:context.toolCallId,prior};
  invocationCapture.set(context,{capture,keyFor});return capture;
}
export function hasTaskEffectCapture(context:ToolContext|undefined):boolean{return !!context&&invocationCapture.has(context);}
export function captureShellTaskIdentity(context:ToolContext|undefined,facts:ShellIdentity):void {
  const owned=context&&invocationCapture.get(context);if(!owned)return;
  const {capture,keyFor}=owned;
  const key=keyFor("run_shell",facts);
  if(capture.prior.has(key))throw new ToolExecutionError("E_TASK_EFFECT_ALREADY_COMPLETED","µ¡ñσæ╜Σ╗ñσ£¿σëìΣ╕Çµ¼íµëºΦíîΣ╕¡σ╖▓σÅæΦ╡╖µêûσ«îµêÉ∩╝¢Φ»╖µá╕σ«₧τ╗ôµ₧£∩╝îΣ╕ìΦªüΦç¬σè¿ΘçìσñìπÇé","runtime_safety",false,"not_applied",false);
  if(capture.effectKey&&capture.effectKey!==key)throw new ToolExecutionError("E_SHELL_CWD_CHANGED","σæ╜Σ╗ñσçåσñçµ£ƒΘù┤σ«₧ΘÖàσ╖ÑΣ╜£τ¢«σ╜òσ╖▓σÅÿσîûπÇé","permission_denied",false,"not_applied",false);
  capture.effectKey=key;
}
export function captureShellTaskLaunch(context:ToolContext|undefined,jobId:string,owner?:DirectBackgroundJobCreation|null):void {
  const capture=context&&invocationCapture.get(context)?.capture;if(!capture?.effectKey||!context)return;
  capture.backgroundJobId=jobId;
  if(owner&&owner.sessionId===context.conversationId&&owner.runId===context.runId&&owner.scope.toolCallId===context.toolCallId
    &&owner.workspaceAuthority===context.workspaceAuthority&&owner.scope.workspaceId===context.execution?.scope.workspaceId&&owner.workspaceAuthority.binding.bindingId){
    liveJobOwners.set(jobId,{session:owner.sessionId,workspace:owner.scope.workspaceId,binding:owner.workspaceAuthority.binding.bindingId,snapshot:()=>owner.control.snapshot()});
    if(liveJobOwners.size>2048)liveJobOwners.delete(liveJobOwners.keys().next().value!);
  }
}
export function captureShellJobObservation(context:ToolContext|undefined,id:string,kind:JobObservation["kind"]):void {
  const capture=context&&invocationCapture.get(context)?.capture;if(!capture||!context)return;
  if(kind==="missing"){capture.observation={id,kind};return;}
  const owner=liveJobOwners.get(id),authority=context.workspaceAuthority;
  const owned=!!owner&&owner.session===context.conversationId&&owner.workspace===context.execution?.scope.workspaceId
    &&owner.binding===authority?.binding.bindingId&&authority?.directoryCurrent()===true;
  const snapshot=owned?owner!.snapshot():null;
  const current=kind==="running"?snapshot?.phase==="running"&&snapshot.status==="running"&&!snapshot.processSettled:snapshot?.phase==="settled"&&snapshot.processSettled;
  // An actual live job that cannot prove its original owner is still not evidence of this launch.
  capture.observation={id,kind:current?kind:"missing"};
}
