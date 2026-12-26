import path from "node:path";
import {retrievalFileVersion} from "./retrieval-file-version";
import fs from "node:fs";
import { captureProtectedRootObservation, protectedFilePolicy } from "../tools/protected-file-targets";
import type { ConversationMode, PendingChatAttachment } from "../../../shared/chat-types";
import { installHistoricalReadObserver, installWorkspaceReadIssuer, type LocalRetrievalAccess, type SearchDisclosureBudget, type WorkspaceReadAuthority, type WorkspaceRunAuthority } from "../../tooling/registry/tool-context";
import { toolModeRevocation } from "../../platform/settings/tool-mode-revocations";
import { ToolExecutionError } from "../../tooling/registry/tool-execution-error";

export interface BoundWorkspace {workspaceRoot:string; boundAt:number; bindingId?:string}
export type { WorkspaceRunAuthority } from "../../tooling/registry/tool-context";
type WorkspaceBindingEventOwner={onWorkspaceBindingChanged?(observer:(sessionId:string)=>void):()=>void};
const workspaceEpochReaders=new WeakMap<WorkspaceBindingEventOwner,(sessionId:string)=>object>();
/** The desktop store emits this on successful bind/clear; it is not a wall-clock or a renderer claim. */
export function workspaceBindingEpochReader(owner?:WorkspaceBindingEventOwner):((sessionId:string)=>object)|undefined{
  if(!owner?.onWorkspaceBindingChanged)return undefined;
  const existing=workspaceEpochReaders.get(owner);if(existing)return existing;
  const live=new Map<string,object>();
  owner.onWorkspaceBindingChanged(id=>{live.delete(id);});
  const read=(id:string)=>{const current=live.get(id)??Object.freeze({});live.set(id,current);return current;};
  workspaceEpochReaders.set(owner,read);
  return read;
}
interface Inputs {
 mode:ConversationMode; session:string; currentMode(): ConversationMode | undefined;
 workspace?: BoundWorkspace; liveWorkspace():BoundWorkspace|undefined; workspaceCurrent?:()=>boolean;
 workspaceAuthority?:WorkspaceRunAuthority;
 /** Only true for the original admitted ordinary desktop Work/Code input, not a recovered or selected-file source. */
 ordinaryWorkspace?:boolean;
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
 const workspace=()=>{
  if(input.workspaceCurrent?.()===false||!root)return undefined;
  // Isolated owner already validated the original grant. Reuse this existing per-candidate root
  // stat, never read the live display projection or capture its current filesystem identity anew.
  if(input.workspaceAuthority)return input.workspaceAuthority.observedDirectoryKey(fileKey(root))?root:undefined;
  const now=input.liveWorkspace();return originalRootKey&&fileKey(root)===originalRootKey&&now?.workspaceRoot===root&&now.boundAt===at&&now.bindingId===input.workspace?.bindingId?root:undefined;
 };
 const ownedDocuments=()=>input.documents().filter(d=>d.kind==="document");
 // Never promote a run that started with any explicit attachment (including a
 // selection that becomes invalid and vanishes from listDocuments).
 let initiallyUnselected=false;
 try{const selected=input.documents();initiallyUnselected=Array.isArray(selected)&&selected.length===0;}catch{/* Unknown source stays strict. */}
 const protectedPath=protectedFilePolicy();
 const fileKey=(value:string)=>{try{const stat=input.workspaceAuthority?fs.lstatSync(value,{bigint:true}):fs.statSync(value,{bigint:true});if(input.workspaceAuthority&&(!stat.isDirectory()||stat.ino===0n))return undefined;return [stat.dev,stat.ino].join(":");}catch{return undefined}};
 const originalRootKey=root&&!input.workspaceAuthority?fileKey(root):undefined;
 const docKey=(d:PendingChatAttachment)=>JSON.stringify([d.filePath,d.name,d.readScope??null]);
 const docVersion=(d:PendingChatAttachment)=>{
  const a=retrievalFileVersion(d.filePath,protectedPath);
  // One complete fresh observation for the identical absolute lexical input.
  // Different spellings still require independent checks; nothing is cached.
  const b=d.readScope&&!(path.isAbsolute(d.filePath)&&d.filePath===d.readScope.path)?retrievalFileVersion(d.readScope.path,protectedPath):a;
  return a&&b?a+"|"+b:undefined;
 };
 // A run's exact selection is a narrower source than its workspace. These
 // names may only constrain the two search tools; they can never grant a read.
 const searchPathKey=(file:string)=>{const p=path.resolve(file);return process.platform==="win32"?p.toLowerCase():p;};
 const selectedSearchPaths=new Set<string>(),retiredSearchPaths=new Set<string>();
 const originals=new Map<string,string>();try{for(const d of ownedDocuments()){
  selectedSearchPaths.add(searchPathKey(d.filePath));if(d.readScope)selectedSearchPaths.add(searchPathKey(d.readScope.path));
  const v=docVersion(d);if(v)originals.set(docKey(d),v);
 }}catch{/* No active source. */}
 const documents=()=>ownedDocuments().filter(d=>{const k=docKey(d),v=originals.get(k);if(!v)return false;if(docVersion(d)===v)return true;originals.delete(k);return false;});
 const selectedFile=(filename:string)=>{const resolved=path.resolve(filename);return documents().find(d=>path.resolve(d.filePath)===resolved||d.readScope&&path.resolve(d.readScope.path)===resolved);};
 const nested=(base:string,candidate:string)=>{const rel=path.relative(base,candidate);return rel===""||(!path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep));};
 const candidateKind=(id:string,filename:string):false|"selected"|"workspace-file"|"workspace-directory"=>{try{
   if(!valid(id)||!path.isAbsolute(filename)||/^(?:\\\\|\/\/)/.test(filename)||protectedPath(filename))return false;
   const actual=fs.realpathSync.native(filename);
   if(path.relative(actual,path.resolve(filename))!==""){
      // A candidate alias remains denied. If it also exposes a changed root mapping, retire
      // the original grant; ordinary files cannot manufacture a new root proof.
      if(root&&nested(root,path.resolve(filename)))input.workspaceAuthority?.directoryCurrent();
      return false;
   }
   const selected=(id==="read_file"||id==="search_text"||id==="imported_docs")?selectedFile(filename):undefined;
   if(id==="search_text"||id==="search_code"){
    const key=searchPathKey(filename);
    if(selectedSearchPaths.has(key)){
     // The compatibility alias has no exact-attachment grant of its own.
     // Its normal rejection must never retire another tool's live selection.
     if(id==="search_code")return false;
     if(!selected)retiredSearchPaths.add(key);
     if(retiredSearchPaths.has(key))return false;
    }
   }
   if(selected)return "selected";
   if(ownedDocuments().some(d=>path.resolve(d.filePath)===actual||d.readScope&&path.resolve(d.readScope.path)===actual))return false;
   const active=workspace();if(!active||!nested(active,actual))return false;
   const observed=fs.lstatSync(actual,{bigint:true});return observed.isDirectory()?"workspace-directory":observed.isFile()&&observed.nlink===1n?"workspace-file":false;
  }catch{return false}};
 const assertCandidate=(id:string,filename:string):boolean=>candidateKind(id,filename)!==false;
 const current=(id:string)=>{if(!valid(id))return false;try{return id==="imported_docs"?!!input.materialize&&documents().length>0:!!workspace()||((id==="read_file"||id==="search_text")&&documents().length>0);}catch{return false}};
 function captureWorkspaceReadAuthority(id:string):WorkspaceReadAuthority|undefined {
  // The explicit Main-only admission marker is set only from the original
  // scope in build-options, not from a reconstructed stored binding.
  const original=input.workspaceAuthority;
  if((id!=="search_text"&&!(id==="search_code"&&mode==="code"))||(mode!=="work"&&mode!=="code")||!input.ordinaryWorkspace||!initiallyUnselected||!root||!original?.binding.bindingId)return undefined;
  try{
    const selections=input.documents();
    if(!Array.isArray(selections)||selections.length!==0||!valid(id)||!original.directoryCurrent())return undefined;
  }catch{return undefined;}
  const policyCurrent=captureProtectedRootObservation();
  let retired=false;
  const current=(budget?:SearchDisclosureBudget)=>{
    if(retired||budget&&!budget.debit())return false;
    // Directory authorization performs the original realpath/stat check; it
    // never adopts today's unrelated cell or falls back to an attachment.
    if(budget&&!budget.debit(2))return false;
    try{
      const selections=input.documents();
      if(!valid(id)||input.workspaceCurrent?.()===false||!Array.isArray(selections)||selections.length!==0||!original.directoryCurrent()){
        retired=true;return false;
      }
      return !budget||budget.debit(0);
    }catch{retired=true;return false;}
  };
  return Object.freeze({root,current,policyCurrent});
 }
 const access=Object.freeze<LocalRetrievalAccess>({
  current, assertCandidate,
  listDocuments(id:string){return valid(id)?documents().filter(d=>assertCandidate(id,d.filePath)):[];},
  workspaceRoot(id:string){return current(id)?workspace():undefined;},
  document(id:string,file:string){if(!valid(id))return undefined;const resolved=path.resolve(file);return documents().find(d=>path.resolve(d.filePath)===resolved||d.readScope&&path.resolve(d.readScope.path)===resolved);},
  async queryDocuments(query:string,max:number){if(!current("imported_docs"))return deny();
   const out:string[]=[];for(const doc of documents().slice(0,max)){if(!current("imported_docs"))return deny();
    const value=await input.materialize!(doc,query);
    if(!current("imported_docs")||!documents().some(d=>docKey(d)===docKey(doc)))return deny();if(value)out.push(value.slice(0,16000));}
   return out.join("\n\n");}
 });
 if(input.ordinaryWorkspace&&input.workspaceAuthority&&initiallyUnselected){
  installWorkspaceReadIssuer(access,captureWorkspaceReadAuthority);
  installHistoricalReadObserver(access,(id,file)=>{
   const kind=candidateKind(id,file);
   let retired=false;
   // This classification is the same already-admitted candidate branch,
   // not an independent permission decision or an assertion from a result.
   const stillOrdinary=()=>{
    if(retired)return false;
    try{const selected=input.documents();return (retired=!(Array.isArray(selected)&&selected.length===0&&input.workspaceCurrent?.()!==false))===false;}
    catch{retired=true;return false;}
   };
   const ordinary=id==="read_file"&&kind==="workspace-file"&&stillOrdinary();
   return {allowed:kind!==false,ordinary,...(ordinary?{stillOrdinary}:{})};
  });
 }
 return access;
}
