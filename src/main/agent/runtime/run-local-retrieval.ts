import path from "node:path";
import fs from "node:fs";
import { protectedFilePolicy } from "../tools/protected-file-targets";
import type { ConversationMode, PendingChatAttachment } from "../../../shared/chat-types";
import type { LocalRetrievalAccess } from "../../tooling/registry/tool-context";
import { toolModeRevocation } from "../../platform/settings/tool-mode-revocations";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";

interface BoundWorkspace {workspaceRoot:string; boundAt:number}
interface Inputs {
 mode:ConversationMode; session:string; currentMode(): ConversationMode | undefined;
 workspace?: BoundWorkspace; liveWorkspace():BoundWorkspace|undefined;
 documents(): readonly PendingChatAttachment[];
 materialize?: (doc:PendingChatAttachment,query:string)=>Promise<string>;
 available(id:string):boolean;
}
import { LOCAL_RETRIEVAL_IDS as governedIds,isLocalRetrievalId } from "../../tooling/registry/local-retrieval-ids";
const deny=():never=>{throw new ToolExecutionError("RETRIEVAL_SCOPE_UNAVAILABLE","此会话的检索来源未获授权，或原授权已失效。","permission_denied",false,"not_applied",false)};
/** Issued by desktop run preparation; model/renderer input cannot supply this object.
 * A mode override can only narrow this lease. The original binding and revoked clocks never rebind. */
export function createRunLocalRetrieval(input:Inputs):LocalRetrievalAccess {
 const mode=input.mode,root=input.workspace?.workspaceRoot,at=input.workspace?.boundAt;
 const generations=new Map(governedIds.map(id=>[id,toolModeRevocation(mode,id,mode==="chat")] as const));
 const valid=(id:string):boolean=>{
  try{if(!isLocalRetrievalId(id)||input.currentMode()!==mode||!input.available(id))return false;
   if(id==="imported_docs"&&mode!=="chat"||id==="lsp"&&mode!=="code"||id.startsWith("obsidian_")&&mode!=="work")return false;
   const g=generations.get(id as typeof governedIds[number]);return g===toolModeRevocation(mode,id,mode==="chat");
  }catch{return false}
 };
 const workspace=()=>{const now=input.liveWorkspace();return root&&now?.workspaceRoot===root&&now.boundAt===at?root:undefined;};
 const documents=()=>input.documents().filter(d=>d.kind==="document");
 const protectedPath=protectedFilePolicy();
 const fileKey=(value:string)=>{try{const stat=fs.statSync(value,{bigint:true});return [stat.dev,stat.ino].join(":");}catch{return undefined}};
 const originalRootKey=root?fileKey(root):undefined;
 const selectedFile=(filename:string)=>{const resolved=path.resolve(filename);return documents().find(d=>path.resolve(d.filePath)===resolved||d.readScope&&path.resolve(d.readScope.path)===resolved);};
 const nested=(base:string,candidate:string)=>{const rel=path.relative(base,candidate);return rel===""||(!path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep));};
 const assertCandidate=(id:string,filename:string):boolean=>{try{
   if(!valid(id)||!path.isAbsolute(filename)||protectedPath(filename))return false;
   const actual=fs.realpathSync.native(filename);
   if(path.relative(actual,path.resolve(filename))!=="")return false;
   const selected=(id==="read_file"||id==="search_text"||id==="imported_docs")?selectedFile(filename):undefined;
   if(selected)return fs.statSync(actual).isFile();
   const active=workspace();return !!active&&!!originalRootKey&&fileKey(active)===originalRootKey&&nested(active,actual);
  }catch{return false}};
 const current=(id:string)=>{if(!valid(id))return false;try{return id==="imported_docs"?!!input.materialize&&documents().length>0:!!workspace()||((id==="read_file"||id==="search_text")&&documents().length>0);}catch{return false}};
 return Object.freeze({
  current, assertCandidate,
  listDocuments(id:string){return valid(id)?documents().filter(d=>assertCandidate(id,d.filePath)):[];},
  workspaceRoot(id:string){return current(id)?workspace():undefined;},
  document(id:string,file:string){if(!valid(id))return undefined;const resolved=path.resolve(file);return documents().find(d=>path.resolve(d.filePath)===resolved||d.readScope&&path.resolve(d.readScope.path)===resolved);},
  async queryDocuments(query:string,max:number){if(!current("imported_docs"))return deny();
   const out:string[]=[];for(const doc of documents().slice(0,max)){if(!current("imported_docs"))return deny();
    const value=await input.materialize!(doc,query);
    if(!current("imported_docs"))return deny();if(value)out.push(value.slice(0,16000));}
   return out.join("\n\n");}
 });
}
