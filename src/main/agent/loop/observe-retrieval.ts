import fs from "node:fs";
import {recordSearchSource,searchTool} from "./search-observation";
import path from "node:path";
import { SEARCH_DISCLOSURE_RULE_BYTES, captureIssuedWorkspaceReadAuthority, observeLocalRetrievalAccess, type LocalRetrievalAccess, type SearchDisclosureBudget, type WorkspaceReadAuthority } from "../../tooling/registry/tool-context";

/** Observe the exact sources admitted during this invocation, not model-supplied result locators. */
export function observeRetrieval(lease:LocalRetrievalAccess,id:string,signal?:AbortSignal,ordinaryPermission?:()=>boolean){
  const files=new Map<string,string>();
  let revoked=false;
  let originalRoot:string|undefined;
  let issued:WorkspaceReadAuthority|undefined;
  const version=(file:string)=>{
    const info=fs.lstatSync(file,{bigint:true});
    if(info.isSymbolicLink()||(!info.isDirectory()&&(!info.isFile()||info.nlink!==1n)))throw Error("RETRIEVAL_SCOPE_UNAVAILABLE");
    return [info.dev,info.ino,info.ctimeNs,info.mtimeNs,info.size].join(":");
  };
  const admit=(tool:string,file:string)=>{
    if(tool!==id||!lease.assertCandidate(tool,file))return false;
    try{
      const absolute=path.resolve(file),previous=files.get(absolute),now=version(absolute);
      if(previous!==undefined)return previous===now;
      if(files.size>=2048){revoked=true;return false;}
      files.set(absolute,now); return true;
    }catch{return false;}
  };
  const access=observeLocalRetrievalAccess(lease,{
    assertCandidate:admit,
    captureWorkspaceReadAuthority(tool){
      if(tool!==id||issued||signal?.aborted||!ordinaryPermission?.())return undefined;
      return issued=captureIssuedWorkspaceReadAuthority(lease,tool);
    },
    recordSearchObservation(at,policy,part,fullRuleBytes=0,ordinary,projection){
      if(!searchTool(id))return;
      // The producer returns the exact authority captured from this invocation
      // only after proving the full read-time body. No JSON tags/locators can
      // authorize it. Once selected, loss of this proof means unavailable;
      // never fall back to a row or the old strict policy.
      if(projection!=="mixed-excerpt"&&ordinary&&ordinary===issued&&ordinary.root===originalRoot){
        let retired=revoked||!!signal?.aborted||!ordinaryPermission?.()||!ordinary.current()||ordinary.policyCurrent()!=="allowed";
        const currentWorkspace=(b?:SearchDisclosureBudget)=>{
          if(retired||signal?.aborted||!ordinaryPermission?.()){retired=true;return false;}
          const ok=ordinary.current(b);
          if(!ok&&!b?.exhausted)retired=true;
          return ok;
        };
        recordSearchSource(current,at,policy,undefined,{current:currentWorkspace,policyCurrent:ordinary.policyCurrent});
        return;
      }
      // Fixed pre-projection work class, not a query limit or an authority. Never try an
      // excerpt because a complete proof has failed. No second redemption is created.
      if(projection!=="mixed-excerpt" && files.size<=16 && fullRuleBytes<=SEARCH_DISCLOSURE_RULE_BYTES){recordSearchSource(current,at,policy);return;}
      if(part){
        const evidence=new Map<string,string>();
        for(const p of part.witnessPaths){
          const file=path.resolve(p),v=files.get(file);
          if(v===undefined){recordSearchSource(current,at,policy,"unavailable");return;}
          evidence.set(file,v);
        }
        const currentRow=(b?:SearchDisclosureBudget)=>{
          if(b&&!b.debit())return false;
          if(originalRoot && lease.workspaceRoot(id)!==originalRoot){revoked=true;return false;}
          return validate(evidence,b);
        };
        recordSearchSource(current,at,part.policy,{row:part.row,current:currentRow});
      }else recordSearchSource(current,at,policy,"unavailable");
    },
    workspaceRoot(tool){const root=lease.workspaceRoot(tool);if(!root||!admit(tool,root))return undefined;originalRoot=root;return root;},
    async queryDocuments(query,max){
      const docs=lease.listDocuments(id).slice(0,max);
      if(!docs.length||docs.some(doc=>!admit(id,doc.filePath)||doc.readScope&&!admit(id,doc.readScope.path)))throw Error("RETRIEVAL_SCOPE_UNAVAILABLE");
      return lease.queryDocuments(query,max);
    }
  });
  function current(budget?:SearchDisclosureBudget){return validate(files,budget);}
  function validate(admitted:ReadonlyMap<string,string>,budget?:SearchDisclosureBudget){
    if(revoked||signal?.aborted)return false;
    try {
      if(budget && !budget.debit())return false;
      if(lease.current(id)&&admitted.size>0){
        for(const [file,original] of admitted){
          if(budget && !budget.debit())return false;
          if(!lease.assertCandidate(id,file)){revoked=true;return false;}
          if(budget && !budget.debit())return false;
          if(version(file)!==original){revoked=true;return false;}
        }
        return !budget||budget.debit(0);
      }
    }catch{/* Lost or changed sources are never re-admitted by this receipt. */}
    revoked=true; return false;
  }
  return {access,current};
}
