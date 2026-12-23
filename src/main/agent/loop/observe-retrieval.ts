import fs from "node:fs";
import {recordSearchSource,searchTool} from "./search-observation";
import path from "node:path";
import { observeLocalRetrievalAccess, type LocalRetrievalAccess, type SearchDisclosureBudget } from "../../tooling/registry/tool-context";

/** Observe the exact sources admitted during this invocation, not model-supplied result locators. */
export function observeRetrieval(lease:LocalRetrievalAccess,id:string,signal?:AbortSignal){
  const files=new Map<string,string>();
  let revoked=false;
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
    recordSearchObservation(at,policy){if(searchTool(id))recordSearchSource(current,at,policy);},
    workspaceRoot(tool){const root=lease.workspaceRoot(tool);return root&&admit(tool,root)?root:undefined;},
    async queryDocuments(query,max){
      const docs=lease.listDocuments(id).slice(0,max);
      if(!docs.length||docs.some(doc=>!admit(id,doc.filePath)||doc.readScope&&!admit(id,doc.readScope.path)))throw Error("RETRIEVAL_SCOPE_UNAVAILABLE");
      return lease.queryDocuments(query,max);
    }
  });
  function current(budget?:SearchDisclosureBudget){
    if(revoked||signal?.aborted)return false;
    try {
      if(budget && !budget.debit())return false;
      if(lease.current(id)&&files.size>0){
        for(const [file,original] of files){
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
