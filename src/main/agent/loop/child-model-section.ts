import type {AgentRunSession} from "./run-store";

/** Ownership is checked in both directions; a persisted pointer is not permission to
 * open a neighboring task's ledger. Sections are entirely internal to one logical child. */
export function childSectionSessionId(childRunId:string,sectionId:string):string {
  return `child-model-${childRunId}-${sectionId}`;
}
export function resolveChildModelSection(owner:AgentRunSession,read:(id:string)=>AgentRunSession|null|undefined):AgentRunSession|undefined{
  const id=owner.request.activeChildSectionId;
  if(id===undefined)return undefined;
  const section=typeof id==="string" && id!==owner.runId && read(id);
  if(!section || section.runId!==id || section.request.ownerChildRunId!==owner.runId ||
    section.conversationId!==childSectionSessionId(owner.runId,id))throw Error("AGENT_RECOVERY_EVIDENCE_MISMATCH");
  return section;
}
