import path from "node:path";
import {createHash} from "node:crypto";
import {getToolRunScope,type ToolContext} from "../../tooling/registry/tool-context";
import {createRepairCapture,type RepairHost} from "./project-repair-capture";
import type {VerificationBindingV1} from "../../../shared/evidence/verification-receipt";
import type {VerificationResult} from "./verification-runner";
type Capture=ReturnType<typeof createRepairCapture>;
export interface ProjectRepairRegistration {host:RepairHost;root:string;ownsSink:(sink:object)=>boolean}
let resolveOwner:((ctx:ToolContext)=>Promise<ProjectRepairRegistration|null>)|undefined;
const runs=new WeakMap<object,Promise<{capture:Capture;root:string;ownsSink:(sink:object)=>boolean}|null>>();
/** Main composition only. No renderer/plugin IPC exports the producer or its call-scoped closure. */
export function registerProjectRepairHost(resolve:NonNullable<typeof resolveOwner>){resolveOwner=resolve;return ()=>{if(resolveOwner===resolve)resolveOwner=undefined}}
function usable(ctx:ToolContext|undefined,name:string,input:Record<string,unknown>):ctx is ToolContext&{toolCallId:string}{
 return !!ctx?.toolCallId&&!!ctx.runId&&!!ctx.conversationId&&["work","code"].includes(ctx.mode??"")&&!ctx.signal?.aborted&&ctx.authorizedToolCall?.toolId===name&&ctx.authorizedToolCall.args===input&&!!resolveOwner;
}
function binding(ctx:ToolContext){const id=getToolRunScope(ctx);let current=runs.get(id);if(!current){const lookup=resolveOwner;current=Promise.resolve().then(async()=>{const r=await lookup?.(ctx);return r&&lookup===resolveOwner?{capture:createRepairCapture(r.host),root:r.root,ownsSink:r.ownsSink}:null}).catch(()=>null);runs.set(id,current)}return current}
export async function observeVerification(ctx:ToolContext|undefined,input:Record<string,unknown>,kind:string,cwd:string,recipe:readonly unknown[]){
 if(!usable(ctx,"run_verification",input)||!["test","typecheck","build","lint"].includes(kind))return;
 try{const r=await binding(ctx);const finish=await r?.capture.beginVerification(ctx.toolCallId,kind as VerificationBindingV1["verificationType"],cwd,createHash("sha256").update(JSON.stringify(recipe)).digest("hex"));if(finish)return async(result:VerificationResult)=>{if(!ctx.signal?.aborted)try{await finish(result)}catch{/* Optional learning never changes a runner result. */}};}catch{/* No evidence. */}
}
export async function observeRepairWrite(ctx:ToolContext|undefined,input:Record<string,unknown>,file:string){
 if(!usable(ctx,"write_file",input)||input.append===true||typeof input.content!=="string")return;
 const expected=createHash("sha256").update(input.content).digest("hex");try{const r=await runs.get(getToolRunScope(ctx));if(!r?.capture.armed())return;
  const relative=path.relative(r.root,file).replaceAll("\\","/");if(!relative||relative.startsWith("../")||path.isAbsolute(relative))return;
  // Deliberately narrow: no hidden/config/credential/binary files or arbitrary new files.
  if(relative.split("/").some(p=>!p||p.startsWith(".")||/^(node_modules|target|dist|build)$/i.test(p))||!(/\.(?:[cm]?[jt]sx?|rs)$/i.test(relative)))return;
  const before=await r.capture.stamp(relative);if(!before)return;
  return async()=>{try{if(ctx.signal?.aborted)return;const after=await r.capture.stamp(relative);if(after?.endsWith(":"+expected))await r.capture.changedFile(ctx.toolCallId,relative,before,after)}catch{/* No evidence. */}};
 }catch{/* No evidence. */}
}
/** Called after the actual transcript sink resolved and its checkpoint succeeded; never decodes model/tool content. */
export async function afterDurableRepairPair(ctx:ToolContext|undefined,id:string,tool:string,ok:boolean,sink:object){
 if(!ctx||!resolveOwner)return;try{const r=await runs.get(getToolRunScope(ctx));if(!r)return;if(!ok||ctx.signal?.aborted||!r.ownsSink(sink))r.capture.discard(id);else await r.capture.committed(id,tool)}catch{/* Memory is not tool execution authority. */}
}
