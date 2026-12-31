import path from "node:path";
import {isDurableToolResultReceipt,type DurableToolResultReceipt} from "../../conversation/transcript/conversation-transcript-store";
import {createHash} from "node:crypto";
import {getToolRunScope,type ToolContext} from "../../tooling/registry/tool-context";
import {createRepairCapture,type RepairHost,type RepairEditTool} from "./project-repair-capture";
import {classifyVerifiedRepair} from "./project-repair-taxonomy";
import type {VerificationBindingV1} from "../../../shared/evidence/verification-receipt";
import type {VerificationResult} from "./verification-runner";
import type {WorkspaceSnapshot} from "./workspace-handle";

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
export const MAX_REPAIR_SOURCE_BYTES=262144;
export function isRepairEditTool(name:string):name is RepairEditTool {
  return name==="write_file"||name==="str_replace";
}
/** Called only after the ordinary dispatcher authorizes and starts this exact call. */
export function reserveRepairEdit(ctx:ToolContext|undefined,id:string,tool:RepairEditTool){
  if(ctx)try{runs.get(getToolRunScope(ctx))?.capture.reserveWrite(id,tool)}catch{/* No learning. */}
}
export interface RepairWriteObservation {
  beforeCommit():void;
  finished(before:Buffer|null,after:Buffer):void;
}
function observeEditableFile(ctx:ToolContext|undefined,tool:RepairEditTool,input:Record<string,unknown>,file:string){
  if(!usable(ctx,tool,input))return;
  try{
    const r=runs.get(getToolRunScope(ctx));
    // Every authorized attempt counts, even if these bytes cannot prove a repair.
    if(!r?.capture.beginWrite(ctx.toolCallId,tool))return;
    if(tool==="write_file"&&(input.append===true||typeof input.content!=="string"||
       Buffer.byteLength(input.content)>MAX_REPAIR_SOURCE_BYTES))return;
    const relative=path.relative(r.root,file).replaceAll("\\","/");
    if(!relative||relative.startsWith("../")||path.isAbsolute(relative)||
      relative.split("/").some(p=>!p||p.startsWith(".")||/^(node_modules|target|dist|build)$/i.test(p))||
      !/\.(?:[cm]?[jt]sx?|rs)$/i.test(relative))return;
    const sample=()=>ctx.signal?.aborted?null:r.capture.sample(relative);
    const initial=sample();if(!initial)return;
    let current=false;
    return {
      initial,sample,
      beforeCommit(){try{current=sample()?.stamp===initial.stamp}catch{current=false}},
      applied(){
        const final=current?sample():null;
        return final&&final.identity===initial.identity&&final.stamp!==initial.stamp?final:null;
      },
      record(before:Buffer,after:Buffer,stamp:{identity:string;stamp:string}){
        const lessonKind=classifyVerifiedRepair(relative,before,after);
        if(!lessonKind)return;
        const version=stamp.identity+":"+createHash("sha256").update(after).digest("hex");
        r.capture.changedFile(ctx.toolCallId,relative,version,stamp.stamp,lessonKind,tool);
      },
    };
  }catch{/* No evidence. */}
}
export function observeRepairWrite(ctx:ToolContext|undefined,input:Record<string,unknown>,file:string):RepairWriteObservation|undefined{
  const observed=observeEditableFile(ctx,"write_file",input,file);if(!observed)return;
  return {beforeCommit:observed.beforeCommit,finished(before,after){
    if(!before)return;
    try{const final=observed.applied();if(final)observed.record(before,after,final)}catch{/* Preserve the tool result. */}
  }};
}
export function observeStrReplace(ctx:ToolContext|undefined,input:Record<string,unknown>,file:string){
  const observed=observeEditableFile(ctx,"str_replace",input,file);if(!observed)return;
  let before:Buffer|null=null;
  let after:{bytes:Buffer;stamp:string}|null=null;
  const bytes=(snapshot:WorkspaceSnapshot)=>{
    return snapshot.kind==="file"&&snapshot.identity&&snapshot.bytes&&snapshot.bytes.length<=MAX_REPAIR_SOURCE_BYTES&&
      createHash("sha256").update(JSON.stringify(snapshot.identity)).digest("hex")===observed.initial.identity?snapshot.bytes:null;
  };
  const readAfter=(snapshot:WorkspaceSnapshot,atStart?:string)=>{
    try{
      const final=observed.applied(),actual=bytes(snapshot);
      if(final&&actual&&(atStart===undefined||atStart===final.stamp))after={bytes:actual,stamp:final.stamp};
    }catch{/* An unavailable after-image is not a receipt. */}
  };
  return {
    actualBefore(snapshot:WorkspaceSnapshot){
      try{if(observed.sample()?.stamp===observed.initial.stamp)before=bytes(snapshot)}catch{/* No evidence. */}
      return before!==null;
    },
    beforeCommit:observed.beforeCommit,
    actualNativeAfter:readAfter,
    beginActualPathAfterRead(){
      const start=observed.applied()?.stamp;
      return start===undefined?undefined:(snapshot:WorkspaceSnapshot)=>readAfter(snapshot,start);
    },
    finished(expected:Buffer){
      try{
        const latest=observed.applied();
        if(before&&after&&latest?.stamp===after.stamp&&after.bytes.equals(expected))observed.record(before,after.bytes,latest);
      }catch{/* Learning does not affect an already authorized edit. */}
    },
  };
}
/** A separate mutator cannot silently piggyback on earlier single-edit evidence. */
export function noteOtherRepairMutation(ctx:ToolContext|undefined){
  if(ctx)runs.get(getToolRunScope(ctx))?.capture.invalidateEpisode();
}
/** Runs only after the actual transcript write and checkpoint. Enqueues metadata without awaiting storage. */
export function afterDurableRepairPair(ctx:ToolContext|undefined,id:string,tool:string,ok:boolean,sink:object,receipt?:DurableToolResultReceipt|void){
  if(!ctx||!resolveOwner)return;
  try{
    const r=runs.get(getToolRunScope(ctx));if(!r)return;
    if(!ok||ctx.signal?.aborted||!r.ownsSink(sink))r.capture.discard(id);
    else {
      const proof=isDurableToolResultReceipt(receipt)&&receipt.runId===ctx.runId&&receipt.callId===id?receipt:undefined;
      r.capture.committed(id,tool,proof?.at,!!proof?.firstVerificationSession&&proof.firstVerificationSession===ctx.conversationId);
    }
  }catch{/* Do not modify the legitimate tool result. */}
}
