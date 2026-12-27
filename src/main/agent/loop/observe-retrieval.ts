import fs from "node:fs";
import {createHash} from "node:crypto";
import {recordSearchSource,searchTool} from "./search-observation";
import path from "node:path";
import { SEARCH_DISCLOSURE_RULE_BYTES, captureIssuedWorkspaceReadAuthority, observeIssuedHistoricalCandidate, observeLocalRetrievalAccess, type LocalRetrievalAccess, type SearchDisclosureBudget, type WorkspaceReadAuthority } from "../../tooling/registry/tool-context";

type ReadCompletion={file:string;outputSha:string;current:()=>boolean;stillOrdinary:()=>boolean};
const readProofBrand=Symbol("original historical read"),resultProof=Symbol("historical read result");
export type HistoricalReadProof=Readonly<{[readProofBrand]:true;read:ReadCompletion;sessionId:string;runId:string;callId:string;args:string}>;
type ResultCell={result:object;proof:HistoricalReadProof};
/** Attached only to an actual successful fresh Main dispatch. Non-enumerable:
 * neither model serialization nor copies can create the original receipt. */
export function bindHistoricalReadProof(result:object,read:ReadCompletion,identity:{sessionId:string;runId:string;callId:string;args:string}):void{
 const proof=Object.freeze({[readProofBrand]:true as const,read,...identity});
 Object.defineProperty(result,resultProof,{value:Object.freeze({result,proof})});
}
export function readHistoricalReadProof(result:object):HistoricalReadProof|undefined{
 const cell=(result as {[resultProof]?:ResultCell})[resultProof];return cell?.result===result?cell.proof:undefined;
}
export function isHistoricalReadProof(value:HistoricalReadProof|undefined,current:()=>boolean):boolean{return value?.[readProofBrand]===true&&value.read.current===current}
export function carryHistoricalReadProof(from:object,to:object):void{
 const proof=readHistoricalReadProof(from),result=to as {retrievalCurrent?:()=>boolean;output?:string;truncated?:boolean;artifactRef?:string};
 if(proof&&result.retrievalCurrent===proof.read.current&&typeof result.output==="string"&&historicalReadOutputDigest(result.output)===proof.read.outputSha&&result.truncated===false&&!result.artifactRef)
  Object.defineProperty(to,resultProof,{value:Object.freeze({result:to,proof})});
}
export const historicalReadOutputDigest=(value:string)=>createHash("sha256").update(value).digest("hex");

/** Observe the exact sources admitted during this invocation, not model-supplied result locators. */
export function observeRetrieval(lease:LocalRetrievalAccess,id:string,signal?:AbortSignal,ordinaryPermission?:()=>boolean){
  const files=new Map<string,string>();
  let revoked=false;
  let originalRoot:string|undefined;
  let issued:WorkspaceReadAuthority|undefined;
  let historicalPath:string|undefined,historicalUnproven=false,stillOrdinary:(()=>boolean)|undefined,historicalOutput:string|undefined;
  const version=(file:string)=>{
    const info=fs.lstatSync(file,{bigint:true});
    if(info.isSymbolicLink()||(!info.isDirectory()&&(!info.isFile()||info.nlink!==1n)))throw Error("RETRIEVAL_SCOPE_UNAVAILABLE");
    return [info.dev,info.ino,info.ctimeNs,info.mtimeNs,info.size].join(":");
  };
  const admit=(tool:string,file:string)=>{
    if(tool!==id)return false;
    const classification=id==="read_file"?observeIssuedHistoricalCandidate(lease,tool,file):undefined;
    if(!(classification?.allowed??lease.assertCandidate(tool,file))){if(id==="read_file")historicalUnproven=true;return false;}
    try{
      const absolute=path.resolve(file),previous=files.get(absolute),now=version(absolute);
      if(id==="read_file"){
       if(!classification?.ordinary||!classification.stillOrdinary||historicalPath!==undefined&&historicalPath!==absolute||stillOrdinary?.()===false)historicalUnproven=true;
       if(!historicalUnproven&&!historicalPath){historicalPath=absolute;stillOrdinary=classification!.stillOrdinary;}
      }
      if(previous!==undefined)return previous===now;
      if(files.size>=2048){revoked=true;return false;}
      files.set(absolute,now); return true;
    }catch{return false;}
  };
  const access=observeLocalRetrievalAccess(lease,{
    assertCandidate:admit,
    recordHistoricalFileRead(file,output){
      if(id!=="read_file")return;
      if(historicalUnproven||!historicalPath||file!==historicalPath||files.size!==1||!stillOrdinary?.()||signal?.aborted||historicalOutput!==undefined){historicalUnproven=true;return;}
      historicalOutput=historicalReadOutputDigest(output);
    },
    captureWorkspaceReadAuthority(tool){
      if(tool!==id||issued||signal?.aborted||!ordinaryPermission?.())return undefined;
      return issued=captureIssuedWorkspaceReadAuthority(lease,tool);
    },
    recordReadObservation(at,policy,part,fullRuleBytes=0,ordinary,projection){
      const fileRead=id==="read_file";
      if(fileRead?(!ordinary||ordinary!==issued||files.size!==1):!searchTool(id))return;
      // The producer returns the exact authority captured from this invocation
      // only after proving the full read-time body. No JSON tags/locators can
      // authorize it. Once selected, loss of this proof means unavailable;
      // never fall back to a row or the old strict policy.
      if(ordinary&&ordinary===issued&&(fileRead||ordinary.root===originalRoot)){
        let retired=revoked||!!signal?.aborted||!ordinaryPermission?.()||!ordinary.current()||ordinary.policyCurrent()!=="allowed";
        const currentWorkspace=(b?:SearchDisclosureBudget)=>{
          if(retired||signal?.aborted||!ordinaryPermission?.()){retired=true;return false;}
          const ok=ordinary.current(b);
          if(!ok&&!b?.exhausted)retired=true;
          return ok;
        };
        const excerpt=projection==="mixed-excerpt"?(part?{row:part.row,current:currentWorkspace}:"unavailable"):undefined;
        recordSearchSource(current,at,policy,excerpt,{current:currentWorkspace,policyCurrent:ordinary.policyCurrent},fileRead);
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
  const historicalRead=():ReadCompletion|undefined=>!historicalUnproven&&historicalPath&&historicalOutput&&stillOrdinary&&stillOrdinary()&&!signal?.aborted&&files.size===1?
    Object.freeze({file:historicalPath,outputSha:historicalOutput,current,stillOrdinary}):undefined;
  return {access,current,historicalRead};
}
