import type { ChatMessage } from "../../model/providers/types";
import { contextFail } from "../../model/context/context-contracts";
import { SEARCH_DISCLOSURE_RULE_BYTES } from "../../tooling/registry/tool-context";
import type { SearchDisclosureBudget, SearchPolicyState, SearchHitExcerpt } from "../../tooling/registry/tool-context";

type Current=(budget?:SearchDisclosureBudget)=>boolean;
export const searchTool=(id:string|undefined)=>id==="search_text"||id==="search_code";
type Excerpt="unavailable"|{row:SearchHitExcerpt["row"];current:Current};
/** The ordinary variant carries the exact invocation-owned workspace proof.
 * Its policy is bounded by finite host roots, not by returned file/rule count. */
type OrdinaryWorkspace={current:Current;policyCurrent:(budget?:SearchDisclosureBudget)=>SearchPolicyState};
type Source={at:string;fileRead:boolean;excerpt?:Excerpt;ordinary?:OrdinaryWorkspace;policy:(budget?:SearchDisclosureBudget)=>SearchPolicyState;logical?:object;spent:boolean;retired:boolean};
const sources=new WeakMap<Current,Source>();
export function recordSearchSource(owner:Current,at:number,policy:Source["policy"],excerpt?:Excerpt,ordinary?:OrdinaryWorkspace,fileRead=false):void {
  if(!sources.has(owner))sources.set(owner,{at:new Date(at).toISOString(),fileRead,excerpt,ordinary,policy,spent:false,retired:false});
}
export const searchSource=(owner:Current)=>sources.get(owner);
export interface SearchSendFrame {
  project(call:string,body:string,current:Current,source:Source):string|undefined;
  release(messages:readonly ChatMessage[]):undefined|(()=>void);
  readonly budget: SearchDisclosureBudget|undefined;
  atFinal<T>(boundary:()=>T):T;
}
function finalBudget():SearchDisclosureBudget{
  const until=performance.now()+20;
  // Per real request, not per sibling. Charging a host predicate/metadata check is not timing a syscall.
  let work=2048,bytes=SEARCH_DISCLOSURE_RULE_BYTES,exhausted=false;
  return { get exhausted(){return exhausted;},debit(n=1,b=0){work-=n;bytes-=b;
    exhausted ||= work<0 || bytes<0 || performance.now()>until;
    return !exhausted;
  }};
}
/** Capture/measurement may preview; only Main's real call supplies a logical continuation identity. */
export function createSearchSendFrame(logical?:object):SearchSendFrame{
  const rows=new Map<string,{text:string;source:Source;current:Current}>();
  let final:SearchDisclosureBudget|undefined;
  const policy=(s:Source,b?:SearchDisclosureBudget)=>{
    const state=s.ordinary?s.ordinary.policyCurrent(b):s.policy(b);
    if(state==="invalid")s.retired=true;
    return state==="allowed";
  };
  return {
    get budget(){return final;},
    atFinal(boundary){
      if(final)contextFail("MEMORY_CONTEXT_TRANSCRIPT_STALE");
      final=finalBudget();
      try{return boundary();}finally{final=undefined;}
    },
    project(call,body,current,source){
      if(source.excerpt==="unavailable" || source.retired || source.logical && source.logical!==logical || !current())return undefined;
      if(logical)source.logical=logical;
      const old=rows.get(call);
      if(old)return old.source===source?old.text:undefined;
      if(source.spent||!policy(source))return undefined;
      // A file result is already a numbered, versioned receipt; keep its canonical text for typed F2 provenance.
      const text=source.fileRead?body:"Observed during this search; not a live filesystem assertion. "+source.at+(source.excerpt?" | 本次核实命中节选，不说明其他位置":"")+"\n"+body;
      rows.set(call,{text,source,current});return text;
    },
    release(messages){
      const selected=new Set<NonNullable<ReturnType<typeof rows.get>>>();
      for(const m of messages){
        if(m.role!=="tool"||!m.toolCallId)continue;
        const row=rows.get(m.toolCallId);if(!row)continue;
        if(m.content!==row.text)contextFail("MEMORY_CONTEXT_REQUEST_CHANGED");
        selected.add(row);
      }
      if(!selected.size)return undefined;
      return ()=>{
        if(!logical)contextFail("MEMORY_CONTEXT_TRANSCRIPT_STALE");
        const b=final??finalBudget();
        for(const {source,current} of selected)
          if(source.retired||source.logical!==logical||source.spent||!b.debit()||!current(b)||!policy(source,b)||!b.debit(0))contextFail("MEMORY_CONTEXT_TRANSCRIPT_STALE");
        for(const {source} of selected)source.spent=true;
      };
    },
  };
}
