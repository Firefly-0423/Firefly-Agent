import type { AgentRunSession } from "../../agent/loop/run-store";
import type { WorkCodeRecoveryToolResult, WorkCodeRecoveryEvidence } from "../../agent/loop/work-code-recovery-types";
import type { UncertainEffect } from "../../agent/loop/types";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";

/** Exact live canonical user anchor. Ordinary user events intentionally have no runId. */
export function activeRecoveryUser(
 checkpoint:Pick<AgentRunSession,"request">, activeSources:readonly TranscriptEntry[],
):boolean {
 const {canonicalUserEntryId,canonicalUserTurnId,canonicalUserRevision}=checkpoint.request;
 return !!canonicalUserEntryId&&!!canonicalUserTurnId&&!!canonicalUserRevision&&activeSources.some(entry=>entry.kind==="user"
   &&entry.id===canonicalUserEntryId&&entry.turnId===canonicalUserTurnId&&entry.revision===canonicalUserRevision);
}

/** Only the current, authenticated transcript owner may supply these rows. No result JSON parsing. */
export function recoveryEvidenceFromCanonicalRows(
  checkpoint: AgentRunSession, entries: readonly TranscriptEntry[], uncertainEffects: readonly UncertainEffect[],
): WorkCodeRecoveryEvidence {
  const toolResults: WorkCodeRecoveryToolResult[]=[];
  const scope=entries.filter(entry=>entry.runId===checkpoint.runId);
  for(const lifecycle of checkpoint.toolCalls){
    const declarations=scope.filter(entry=>entry.kind==="assistant"&&entry.payload.toolCalls?.some(call=>call.id===lifecycle.toolCallId));
    if(declarations.length!==1 || declarations[0].kind!=="assistant")continue;
    const assistant=declarations[0];
    const calls=assistant.payload.toolCalls?.filter(call=>call.id===lifecycle.toolCallId)??[];
    if(calls.length!==1||calls[0].name!==lifecycle.toolName)continue;
    const matches=scope.filter(entry=>entry.kind==="tool_result"&&entry.payload.toolCallId===lifecycle.toolCallId);
    if(matches.length!==1||matches[0].kind!=="tool_result")continue;
    const result=matches[0];
    if(result.seq<=assistant.seq||result.payload.assistantEntryId!==assistant.id||result.payload.message.role!=="tool"
      ||result.payload.message.toolCallId!==lifecycle.toolCallId)continue;
    const provenCompletion=result.payload.outcome==="success"&&lifecycle.status==="committed";
    toolResults.push({
      conversationId:checkpoint.conversationId,runId:checkpoint.runId,assistantEntryId:assistant.id,
      toolCallId:lifecycle.toolCallId,toolName:lifecycle.toolName,outcome:result.payload.outcome,
      ...(provenCompletion&&lifecycle.completedEffectKey?{effectKey:lifecycle.completedEffectKey}:{}),
      ...(provenCompletion&&lifecycle.backgroundJobId?{backgroundJobId:lifecycle.backgroundJobId}:{}),
    });
  }
  return {toolResults, uncertainEffects:uncertainEffects.map(({repeatAuthorization:discard,...effect})=>effect)};
}
