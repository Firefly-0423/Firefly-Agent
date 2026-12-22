import {createEvidenceProjector,type EvidenceAudienceV1,type EvidenceRefV1,type PreparedEvidenceV1} from "../../../shared/evidence/untrusted-memory";
import type {ContextFact,ContextUnit} from "../../model/context/context-contracts";
import {factContextMessages} from "../../memory/context/fact-context-messages";
import {maskContextSecrets} from "../../memory/core/source-secret-screen";
import {createHash} from "node:crypto";

export interface RecallSelection {generation:number;facts:ContextFact[];history:ContextUnit[]}
export interface RecallWireSet {facts:Map<string,PreparedEvidenceV1>;history:Map<string,PreparedEvidenceV1>}
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
export const factSelectionKey=(fact:ContextFact)=>JSON.stringify([fact.factId,fact.revision]);
/** Consumes only Main's inspected worker baseline and authorized history witnesses. MainContext
 * separately validates all these exact DB dependencies under its final coordinated send guard. */
export async function prepareRecallWireEvidence(selected:RecallSelection,audience:()=>EvidenceAudienceV1|null,grantEpoch:number,guard:()=>void,signal:AbortSignal):Promise<RecallWireSet>{
 const target=audience();if(!target||!target.sessionKey)throw Error("MEMORY_RUN_READ_DENIED");
 const facts=new Map<string,PreparedEvidenceV1>(),history=new Map<string,PreparedEvidenceV1>();
 const prepare=async(source:"fact"|"history",id:string,revision:string,text:string)=>{
  const ref:EvidenceRefV1={v:1,source,sourceId:id,revision,sourceGeneration:selected.generation,grantEpoch,scope:{kind:"session",accountKey:target.accountKey,actorKey:target.actorKey,sessionKey:target.sessionKey!,projectKey:null}};
  const matches=(candidate:EvidenceRefV1)=>{guard();return candidate.source===source&&candidate.sourceId===id&&candidate.revision===revision&&candidate.grantEpoch===grantEpoch&&candidate.sourceGeneration===selected.generation;};
  const projector=createEvidenceProjector({audience,readCurrent:c=>matches(c)?{ref,text}:null,isCurrent:matches});
  const permit=await projector.projectUntrustedMemory(ref,signal);
  if(!permit.atSend())throw Error("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");
  return permit;
 };
 for(const f of selected.facts){const safe=maskContextSecrets(f),text=factContextMessages([safe],false)[0]?.content;
  if(typeof text!=="string")throw Error("MEMORY_CONTEXT_SOURCE_UNAVAILABLE");
  facts.set(factSelectionKey(f),await prepare("fact",f.factId,String(f.revision),text));}
 for(const group of selected.history){const text=group.messages.map(m=>maskContextSecrets(m.text)).join("\n");
  history.set(group.id,await prepare("history",group.id,digest(text),text));}
 return {facts,history};
}
