import {createHash} from "node:crypto";
import type {TranscriptEntry} from "./conversation-transcript-types";

export interface CodeCommandMark {
  v:1;id:string;kind:"typecheck"|"test"|"lint"|"build";attempt:number;scope:string;recipe:string;declaration:string;
  assistantSeq:number;writeGeneration:number|null;executed:boolean;exitCode:number|null;signalExit:boolean;cancelled:boolean;timedOut:boolean;spawnFailed:boolean;
}
export type NewCodeCommandCommit = Readonly<{sequence:number;current:()=>boolean}>;
const keys=["v","id","kind","attempt","scope","recipe","declaration","assistantSeq","writeGeneration","executed","exitCode","signalExit","cancelled","timedOut","spawnFailed"] as const;
const digest=(s:unknown)=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const natural=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
const uuid=(s:unknown)=>typeof s==="string"&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
export function codeCommandMarkKey(m:CodeCommandMark|undefined):string|undefined {
  if(!m || Object.keys(m).length!==keys.length || m.v!==1 || !uuid(m.id) || !["typecheck","test","lint","build"].includes(m.kind)
    || !natural(m.attempt) || m.attempt===0 || !digest(m.scope) || !digest(m.recipe) || !digest(m.declaration) || !natural(m.assistantSeq) || m.assistantSeq===0
    || !(m.writeGeneration===null || natural(m.writeGeneration)) || !(m.exitCode===null || natural(m.exitCode))
    || [m.executed,m.signalExit,m.cancelled,m.timedOut,m.spawnFailed].some(v=>typeof v!=="boolean")) return;
  return JSON.stringify(keys.map(k=>m[k]));
}
export const commandDeclarationHash=(raw:string)=>createHash("sha256").update(raw).digest("hex");
const MAX_SESSIONS=128;
/** Private to a store. The store calls record only after its file-backed COMMIT returns, never on a duplicate. */
export class CodeCommitWitnesses {
  private readonly fresh=new WeakMap<TranscriptEntry,{session:string;key:string;fact:NewCodeCommandCommit}>();
  // Bounded by live observation slots; eviction loses a display proof, never revives one.
  private readonly sessions=new Map<string,{run:string;retired:boolean;assistantSeq:number}>();
  watch(session:string,run:string) {
    const slot={run,retired:false,assistantSeq:0};
    this.sessions.delete(session);this.sessions.set(session,slot);
    if(this.sessions.size>MAX_SESSIONS)this.sessions.delete(this.sessions.keys().next().value!);
    return ()=>{if(this.sessions.get(session)===slot)slot.retired=true};
  }
  watches(session:string){return this.sessions.has(session)}
  record(session:string,entry:TranscriptEntry,prior:readonly TranscriptEntry[],currentIncarnation:()=>string){
    const slot=this.sessions.get(session);
    if(!slot || slot.retired)return;
    if(entry.kind==="turn_rewind"){slot.retired=true;return}
    if(entry.runId!==slot.run)return;
    if(entry.kind==="assistant"){slot.assistantSeq=entry.seq;return}
    if(entry.kind!=="tool_result" || !entry.payload.codeCommand)return;
    const m=entry.payload.codeCommand,key=codeCommandMarkKey(m);
    if(!key)return;
    const a=prior[m.assistantSeq-1],p=entry.payload;
    if(a?.kind!=="assistant" || a.seq!==m.assistantSeq || a.id!==p.assistantEntryId || !a.runId || a.runId!==entry.runId
      || !a.turnId || p.message.name!=="run_verification" || p.message.toolCallId!==p.toolCallId || entry.id!==entry.runId+":tool:"+p.toolCallId)return;
    const calls=a.payload.toolCalls?.filter(c=>c.id===p.toolCallId);
    if(calls?.length!==1 || calls[0].name!=="run_verification" || calls[0].arguments.length>32768 || commandDeclarationHash(calls[0].arguments)!==m.declaration)return;
    try {const declared=JSON.parse(calls[0].arguments); if(typeof declared?.verificationType!=="string" || declared.verificationType.trim()!==m.kind)return} catch{return}
    const incarnation=currentIncarnation();
    if(slot.assistantSeq!==a.seq)return;
    const fact=Object.freeze({sequence:entry.seq,current:()=>{
      try{return this.sessions.get(session)===slot && !slot.retired && currentIncarnation()===incarnation}catch{return false}
    }});
    this.fresh.set(entry,{session,key,fact});
  }
  get(session:string,entry:TranscriptEntry,m:CodeCommandMark):NewCodeCommandCommit|undefined {
    const found=this.fresh.get(entry);
    return found && found.session===session && codeCommandMarkKey(m)===found.key && found.fact.current()?found.fact:undefined;
  }
}
