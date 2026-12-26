import type {CodeCommandMark} from "../../conversation/transcript/observed-command-commit";
import type {ConversationTranscriptStore} from "../../conversation/transcript/conversation-transcript-store";
import type {ToolCall} from "../../model/providers/types";
import {armCodeProcessSource} from "../tools/observed-verification-source";
import type {AgentLoopInput} from "./types";
import {openCodeReceiptChannel,type TranscriptSink} from "./transcript-sink";
import {createObservedCodeOwner} from "./observed-code-owner";
import type {CheckScope,ObservedCodeStatus} from "./observed-code-status";

type Target={conversationId:string;runId:string;assistantTurnId:string};
type Report={target:Target;scope:CheckScope;source:{live:()=>boolean;visible:()=>boolean};port:ReturnType<typeof openCodeReceiptChannel>;owner?:ReturnType<typeof createObservedCodeOwner>};
const reports=new Map<string,Report>();
// Ordinary memory binds a facade around the real sink and copies AgentLoopInput. Keep its
// private per-run hook, *and* verify the genuine bound sink and identities on every use.
const invocations=new WeakMap<NonNullable<AgentLoopInput["onToolLifecycle"]>,Report>();
function reportOf(input:AgentLoopInput){
  const r=input.onToolLifecycle&&invocations.get(input.onToolLifecycle);
  return r && input.transcriptSink && r.port.owns(input.transcriptSink)
    && input.runId===r.target.runId && input.toolContext?.runId===r.target.runId
    && input.toolContext.conversationId===r.target.conversationId?r:undefined;
}
const neutralPlans=new WeakMap<AbortSignal,Target>();
const unknown=():ObservedCodeStatus=>({work:"unknown",verification:"unavailable"});
export function openDesktopCodeReport(sink:TranscriptSink,store:ConversationTranscriptStore,target:Target,
  scope:CheckScope,source:Report["source"]) {
  if(reports.has(target.runId)||reports.size>=128)throw Error("CODE_STATUS_UNAVAILABLE");
  const port=openCodeReceiptChannel(sink,store,target),report:Report={target,scope,source,port};
  reports.set(target.runId,report);
  return {display:()=>report.owner?.publish()??unknown(),close(){if(reports.get(target.runId)===report)reports.delete(target.runId);port.close()}};
}
export function neutralCodePlan(signal:AbortSignal,run:string,thread:string){
  const r=neutralPlans.get(signal);return !!r && r.runId===run && r.conversationId===thread;
}
export function activateObservedCodeRuntime(input:AgentLoopInput,signal:AbortSignal,writerLive:()=>boolean) {
  const context=input.toolContext,sink=input.transcriptSink,r=input.runId&&reports.get(input.runId);
  if(!r || !context || !sink || !r.port.owns(sink) || context.conversationId!==r.target.conversationId
    || context.runId!==r.target.runId || input.conversationMode!=="code" || r.owner)return;
  neutralPlans.set(signal,r.target);
  const live=()=>!signal.aborted && writerLive() && r.source.live();
  const owner=r.owner=createObservedCodeOwner(r.scope,{live,visible:r.source.visible});
  const detach=armCodeProcessSource(context,live,owner.begin);
  const previous=input.onToolLifecycle;
  input.onToolLifecycle=event=>{
    previous?.(event);
    try{
      if(event.status==="started")owner.started(event.toolCallId,event.toolName,event.externalTargetFingerprint?"non_idempotent_side_effect":event.toolSideEffect);
      else if(event.status!=="planned") {
        if(event.toolName==="run_verification") {
          if(event.status!=="not_executed")owner.unsupported(event.toolCallId);
        } else if(event.toolSideEffect!=="read_only"||event.externalTargetFingerprint){
          const rows=context.execution?.coordinator.getWriteEvidence({groupId:context.execution.scope.groupId,childRunId:context.runId,toolCallId:event.toolCallId})??[];
          owner.settleWrite(event.toolCallId,event.status,rows);
        } else owner.settleWrite(event.toolCallId,event.status,[]);
      }
    }catch{owner.lose()}
  };
  const hook=input.onToolLifecycle;invocations.set(hook,r);
  return {end(){try{owner.freeze()}catch{owner.lose()}finally{detach();invocations.delete(hook);input.onToolLifecycle=previous}}};
}
export function codeDeclares(input:AgentLoopInput,assistant:string|undefined,calls:readonly ToolCall[]){
  const r=reportOf(input);if(!r?.owner)return;
  try{if(assistant)r.owner.declare(assistant,calls);else if(calls.length)r.owner.lose()}catch{r.owner.lose()}
}
export function freezeCodeFacts(input:AgentLoopInput){const r=reportOf(input);if(r?.owner)try{r.owner.freeze()}catch{r.owner.lose()}}
export function stageCodeResult(input:AgentLoopInput,assistant:string|undefined,call:ToolCall):CodeCommandMark|undefined {
  const r=reportOf(input),sink=input.transcriptSink;if(!r?.owner||!sink||!assistant||call.name!=="run_verification")return;
  try{
    const m=r.owner.mark(call.id,assistant,r.port.assistantSeq(sink,assistant));
    return m && r.port.stage(sink,assistant,call.id,m)?m:undefined;
  }catch{return}
}
export function confirmCodeResult(input:AgentLoopInput,call:ToolCall,m:CodeCommandMark|undefined) {
  const r=reportOf(input),sink=input.transcriptSink;if(!r?.owner||!sink||!m)return;
  try{r.owner.confirmed(call.id,m,r.port.take(sink,m))}catch{/* Absence of facts is not a tool failure. */}
}
