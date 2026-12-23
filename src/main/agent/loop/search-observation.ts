import type { ChatMessage } from "../../model/providers/types";
import { contextFail } from "../../model/context/context-contracts";

type Current=()=>boolean;
export const searchTool=(id:string|undefined)=>id==="search_text"||id==="search_code";
type Source={at:string;policy:Current;frame?:object;spent:boolean};
const sources=new WeakMap<Current,Source>();
export function recordSearchSource(owner:Current,at:number,policy:Current):void {
  if(!sources.has(owner))sources.set(owner,{at:new Date(at).toISOString(),policy,spent:false});
}
export const searchSource=(owner:Current)=>sources.get(owner);
export interface SearchSendFrame {
  project(call:string,body:string,current:Current,source:Source):string|undefined;
  release(messages:readonly ChatMessage[]):undefined|(()=>void);
}
/** One capture frame per logical continuation, including all siblings, not per SDK clone. */
export function createSearchSendFrame():SearchSendFrame{
  const token=Object.freeze({}), rows=new Map<string,{text:string;source:Source;current:Current}>();
  return {
    project(call,body,current,source){
      if(source.frame && source.frame!==token || !current())return undefined;
      const old=rows.get(call);
      if(old)return old.source===source ? old.text:undefined;
      if(source.spent||!source.policy())return undefined;
      const text="Observed during this search; not a live filesystem assertion. "+source.at+"\n"+body;
      rows.set(call,{text,source,current});return text;
    },
    release(messages){
      const selected=new Set<NonNullable<ReturnType<typeof rows.get>>>();
      for(const m of messages){
        if(m.role!=="tool"||!m.toolCallId)continue;
        const row=rows.get(m.toolCallId);
        if(!row)continue;
        if(m.content!==row.text)contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
        selected.add(row);
      }
      if(!selected.size)return undefined;
      return ()=>{
        for(const {source,current} of selected)
          if(source.spent||!current()||!source.policy())contextFail("MEMORY_CONTEXT_TRANSCRIPT_STALE");
        // No await: a sibling failure above cannot spend another observation.
        for(const {source} of selected){source.frame=token;source.spent=true;}
      };
    },
  };
}
