import type {ChatMessage} from "../providers/types";
import {OPTIONAL_SKILLS_LABEL} from "../../../shared/skill-recommendation-format";
import {frameSkillText} from "./skill-budget";
const issued=new WeakMap<ChatMessage,()=>readonly string[]>();
/** A live host sidecar only. Copies and persisted transcripts never carry this capability. */
export function bindSkillHintReceipt(m:ChatMessage,read:()=>readonly string[]):void {
 if(m.role==="tool"&&m.toolCallId)issued.set(m,read);
}
export function liveSkillHintFrame(messages:readonly ChatMessage[]):string{
 const selected=new Set<string>();
 for(let i=messages.length-1;i>=0 && messages[i].role==="tool";i--){
  const read=issued.get(messages[i]);if(!read)continue;
  try{for(const id of read())if(/^[a-z0-9][a-z0-9-]{0,127}$/.test(id))selected.add(id);}catch{/* A revoked or unprovable candidate yields no hint. */}
 }
 return selected.size?frameSkillText("catalog",OPTIONAL_SKILLS_LABEL+[...selected].sort().slice(0,32).join(", ")):"";
}
