import {realpathSync} from "node:fs";
import type {ToolContext} from "../../tooling/registry/tool-context";
import type {VerificationProcessObservation} from "./verification-runner";

type Kind="typecheck"|"test";
type Listener=(event:VerificationProcessObservation,actualRecipe:string)=>void;
type Begin=(call:string,kind:Kind,authorized:()=>boolean)=>Listener|undefined;
type Registration={ctx:ToolContext;live:()=>boolean;begin:Begin};
const registrations=new WeakMap<NonNullable<ToolContext["revalidateToolPermission"]>,Registration>();

/** Installed exclusively by the desktop Main code owner, not issued to a tool. */
export function armCodeProcessSource(ctx:ToolContext,live:()=>boolean,begin:Begin) {
  const key=ctx.revalidateToolPermission,entry={ctx,live,begin};
  if(key)registrations.set(key,entry);
  return ()=>{if(key && registrations.get(key)===entry)registrations.delete(key)};
}
export function codeProcessSubscription(call:ToolContext|undefined,input:Record<string,unknown>,kind:string,cwd:string,recipe:string,trust:string):Listener|undefined {
  try{
    const key=call?.revalidateToolPermission,reg=key&&registrations.get(key),auth=call?.authorizedToolCall,op=call?.execution;
    if(!reg || !call || !key || !op?.permit || op.coordinator!==reg.ctx.execution?.coordinator || call.mode!=="code" || call.caller && call.caller!=="firefly"
      || call.runId!==reg.ctx.runId || call.conversationId!==reg.ctx.conversationId || !call.toolCallId
      || auth?.toolId!=="run_verification" || auth.args!==input || trust!=="builtin"
      || !(kind==="test" && ["builtin:vitest","builtin:jest"].includes(recipe) || kind==="typecheck" && recipe==="builtin:tsc")
      || !call.resolvedWorkspaceRoot || realpathSync.native(cwd)!==realpathSync.native(call.resolvedWorkspaceRoot))return;
    const id=call.toolCallId,permit=op.permit;
    // The dispatcher already authorized these exact arguments. Re-running its callback can consume
    // a one-shot governance receipt; the observer uses this closure only as a per-run identity.
    const authorized=()=>{try{return registrations.get(key)===reg && reg.live()}catch{return false}};
    const permittedLeaf=()=>{try{
      const bound=op.coordinator.assertPermit(permit);
      return bound.agentId==="main" && bound.parentRunId===call.runId && bound.childRunId===call.runId && bound.toolCallId===id;
    }catch{return false}};
    if(!authorized() || !permittedLeaf())return;
    const listen=reg.begin(id,kind,authorized);
    return listen && ((event,fingerprint)=>{if(authorized() && permittedLeaf())listen(event,fingerprint)});
  }catch{return}
}
