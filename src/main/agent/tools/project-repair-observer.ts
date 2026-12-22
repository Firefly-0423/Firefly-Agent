import path from "node:path";
import {createHash} from "node:crypto";
import {getToolRunScope,type ToolContext} from "../../tooling/registry/tool-context";
import {createRepairCapture,type RepairHost} from "./project-repair-capture";
import {classifyVerifiedRepair} from "./project-repair-taxonomy";
import type {VerificationBindingV1} from "../../../shared/evidence/verification-receipt";
import type {VerificationResult} from "./verification-runner";

type Capture=ReturnType<typeof createRepairCapture>;
export interface ProjectRepairRegistration {host:RepairHost;root:string;ownsSink:(sink:object)=>boolean}
let resolveOwner:((ctx:ToolContext)=>ProjectRepairRegistration|null)|undefined;
const runs=new WeakMap<object,{capture:Capture;root:string;ownsSink:(sink:object)=>boolean}>();
/** Private Main composition; the worktree/model/tool DTO cannot register or complete observations. */
export function registerProjectRepairHost(resolve:NonNullable<typeof resolveOwner>){resolveOwner=resolve;return ()=>{if(resolveOwner===resolve)resolveOwner=undefined}}
function usable(ctx:ToolContext|undefined,name:string,input:Record<string,unknown>):ctx is ToolContext&{toolCallId:string}{
  return !!ctx?.toolCallId&&!!ctx.runId&&!!ctx.conversationId&&["work","code"].includes(ctx.mode??"")&&!ctx.signal?.aborted&&
    ctx.authorizedToolCall?.toolId===name&&ctx.authorizedToolCall.args===input&&!!resolveOwner;
}
function binding(ctx:ToolContext){
  const id=getToolRunScope(ctx),old=runs.get(id);if(old)return old;
  const r=resolveOwner?.(ctx);if(!r)return;
  const state={capture:createRepairCapture(r.host),root:r.root,ownsSink:r.ownsSink};
  runs.set(id,state);return state;
}
export function observeVerification(ctx:ToolContext|undefined,input:Record<string,unknown>,kind:string,cwd:string,recipe:readonly unknown[]){
  if(!usable(ctx,"run_verification",input)||!["test","typecheck","build","lint"].includes(kind))return;
  try{
    const finish=binding(ctx)?.capture.beginVerification(ctx.toolCallId,kind as VerificationBindingV1["verificationType"],cwd,
      createHash("sha256").update(JSON.stringify(recipe)).digest("hex"));
    return finish&&( (result:VerificationResult)=>{if(!ctx.signal?.aborted)try{finish(result)}catch{/* Learning is not tool authority. */}} );
  }catch{/* Unavailable narrow owner: no learning. */}
}
export interface RepairWriteObservation {
  beforeCommit():void;
  finished(before:Buffer|null,after:Buffer):void;
}
export function observeRepairWrite(ctx:ToolContext|undefined,input:Record<string,unknown>,file:string):RepairWriteObservation|undefined{
  if(!usable(ctx,"write_file",input))return;
  try{
    const r=runs.get(getToolRunScope(ctx));
    // Count every authorized attempt, including writes the finite classifier cannot interpret.
    if(!r?.capture.beginWrite(ctx.toolCallId)||input.append===true||typeof input.content!=="string"||Buffer.byteLength(input.content)>262144)return;
    const relative=path.relative(r.root,file).replaceAll("\\","/");
    if(!relative||relative.startsWith("../")||path.isAbsolute(relative)||
      relative.split("/").some(p=>!p||p.startsWith(".")||/^(node_modules|target|dist|build)$/i.test(p))||
      !/\.(?:[cm]?[jt]sx?|rs)$/i.test(relative))return;
    const initial=r.capture.sample(relative);if(!initial)return;
    let current=false;
    return {
      beforeCommit(){try{current=r.capture.sample(relative)?.stamp===initial.stamp}catch{current=false}},
      finished(before,after){
        if(!current||ctx.signal?.aborted||!before)return;
        try{
          const final=r.capture.sample(relative);
          if(!final||final.identity!==initial.identity||final.stamp===initial.stamp)return;
          const lessonKind=classifyVerifiedRepair(relative,before,after);
          if(!lessonKind)return;
          const version=final.identity+":"+createHash("sha256").update(after).digest("hex");
          r.capture.changedFile(ctx.toolCallId,relative,version,final.stamp,lessonKind);
        }catch{/* Do not modify the legitimate tool result. */}
      },
    };
  }catch{/* No evidence. */}
}
/** A separate mutator cannot silently piggyback on earlier single-edit evidence. */
export function noteOtherRepairMutation(ctx:ToolContext|undefined){
  if(ctx)runs.get(getToolRunScope(ctx))?.capture.invalidateEpisode();
}
/** Runs only after the actual transcript write and checkpoint. Enqueues metadata without awaiting storage. */
export function afterDurableRepairPair(ctx:ToolContext|undefined,id:string,tool:string,ok:boolean,sink:object){
  if(!ctx||!resolveOwner)return;
  try{
    const r=runs.get(getToolRunScope(ctx));if(!r)return;
    if(!ok||ctx.signal?.aborted||!r.ownsSink(sink))r.capture.discard(id);else r.capture.committed(id,tool);
  }catch{/* Do not modify the legitimate tool result. */}
}
