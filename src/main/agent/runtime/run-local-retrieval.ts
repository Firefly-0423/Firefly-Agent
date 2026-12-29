import path from "node:path";
import {contextFail} from "../../model/context/context-contracts";
import {readMainAttachmentGrant,type MainAttachmentGrant} from "../../memory/context/main-attachment-projection";
import {retrievalFileVersion} from "./retrieval-file-version";
import fs from "node:fs";
import { captureProtectedRootObservation, protectedFilePolicy } from "../tools/protected-file-targets";
import type { ConversationMode, PendingChatAttachment } from "../../../shared/chat-types";
import { createNarrowedRetrievalSearchView, installRetrievalSearchView, recordOriginalRetrievalSelection, installHistoricalReadObserver, installWorkspaceReadIssuer, type LocalRetrievalAccess, type SearchDisclosureBudget, type WorkspaceReadAuthority, type WorkspaceRunAuthority } from "../../tooling/registry/tool-context";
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
 workspaceCurrent?:()=>boolean;
 workspaceAuthority?:WorkspaceRunAuthority;
 /** The interactive run owns the original grants used by this read; never inherited from a receipt. */
 observeLocalReads?:boolean;
 /** A private side may use its own live selection for this operation, never for history. */
 ordinarySideWorkspaceRead?:true;
 attachmentGrant?:MainAttachmentGrant;
 materialize?: (doc:PendingChatAttachment,query:string)=>Promise<string>;
 available(id:string):boolean;
}
import { LOCAL_RETRIEVAL_IDS as governedIds,isLocalRetrievalId,isOrdinaryWorkspaceReadId } from "../../tooling/registry/local-retrieval-ids";
const deny=():never=>{throw new ToolExecutionError("RETRIEVAL_SCOPE_UNAVAILABLE","此会话的检索来源未获授权，或原授权已失效。","permission_denied",false,"not_applied",false)};
/** Issued by desktop run preparation; model/renderer input cannot supply this object.
 * A mode override can only narrow this lease. The original binding and revoked clocks never rebind. */
export function createRunLocalRetrieval(input:Inputs):LocalRetrievalAccess {
 const mode=input.mode,root=input.workspaceAuthority?.binding.workspaceRoot;
 let selectionRetired=false;
 const selections=():readonly PendingChatAttachment[]=>{
  if(!input.attachmentGrant)return [];
  if(selectionRetired)return contextFail("MEMORY_ATTACHMENT_DENIED");
  try{const source=readMainAttachmentGrant(input.attachmentGrant);if(source.sessionId===input.session)return source.attachments;}catch{/* Retire only this run. */}
  selectionRetired=true;return contextFail("MEMORY_ATTACHMENT_DENIED");
 };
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
  return input.workspaceAuthority?.observedDirectoryKey(fileKey(root))?root:undefined;
 };
 const ownedDocuments=()=>selections().filter(d=>d.kind==="document");
 // Never promote a run that started with any explicit attachment (including a
 // selection that becomes invalid and vanishes from listDocuments).
 const initiallyUnselected=!input.attachmentGrant;
 const protectedPath=protectedFilePolicy();
 const fileKey=(value:string)=>{try{const stat=fs.lstatSync(value,{bigint:true});if(!stat.isDirectory()||stat.ino===0n)return undefined;return [stat.dev,stat.ino].join(":");}catch{return undefined}};
 const docKey=(d:PendingChatAttachment)=>JSON.stringify([d.filePath,d.name,d.readScope??null]);
 const docVersion=(d:PendingChatAttachment)=>{
  const a=retrievalFileVersion(d.filePath,protectedPath);
  // One complete fresh observation for the identical absolute lexical input.
  // Different spellings still require independent checks; nothing is cached.
  const b=d.readScope&&!(path.isAbsolute(d.filePath)&&d.filePath===d.readScope.path)?retrievalFileVersion(d.readScope.path,protectedPath):a;
  return a&&b?a+"|"+b:undefined;
 };
 // An explicit file selection narrows the broader workspace for every tool.
 // These names may only constrain a candidate; they can never grant a read.
 const searchPathKey=(file:string)=>{const p=path.resolve(file);return process.platform==="win32"?p.toLowerCase():p;};
 const selectedSearchPaths=new Set<string>(),retiredSearchPaths=new Set<string>();
 let capturedSelection=false;
 const originals=new Map<string,string>();try{const originalDocuments=ownedDocuments();for(const d of originalDocuments){
  selectedSearchPaths.add(searchPathKey(d.filePath));if(d.readScope)selectedSearchPaths.add(searchPathKey(d.readScope.path));
  const v=docVersion(d);if(v)originals.set(docKey(d),v);
 }capturedSelection=originalDocuments.length>0&&originals.size===originalDocuments.length;}catch{/* No active source. */}
 const documents=()=>ownedDocuments().filter(d=>{const k=docKey(d),v=originals.get(k);if(!v)return false;if(docVersion(d)===v)return true;originals.delete(k);return false;});
 const selectedFile=(filename:string)=>{const resolved=path.resolve(filename);return documents().find(d=>path.resolve(d.filePath)===resolved||d.readScope&&path.resolve(d.readScope.path)===resolved);};
 const nested=(base:string,candidate:string)=>{const rel=path.relative(base,candidate);return rel===""||(!path.isAbsolute(rel)&&rel!==".."&&!rel.startsWith(".."+path.sep));};
 const withdrawnPath=(file:string)=>selectedSearchPaths.has(searchPathKey(file))||retiredSearchPaths.has(searchPathKey(file));
 const candidateKind=(id:string,filename:string,workspaceOnly=false):false|"selected"|"workspace-file"|"workspace-directory"=>{try{
   if(workspaceOnly&&withdrawnPath(filename))return false;
   if(!valid(id)||!path.isAbsolute(filename)||/^(?:\\\\|\/\/)/.test(filename)||protectedPath(filename))return false;
   const actual=fs.realpathSync.native(filename);
   if(path.relative(actual,path.resolve(filename))!==""){
      // A candidate alias remains denied. If it also exposes a changed root mapping, retire
      // the original grant; ordinary files cannot manufacture a new root proof.
      if(root&&nested(root,path.resolve(filename)))input.workspaceAuthority?.directoryCurrent();
      return false;
   }
   const selected=!workspaceOnly&&(id==="read_file"||id==="search_text"||id==="imported_docs")?selectedFile(filename):undefined;
   const key=searchPathKey(filename);
   if(selectedSearchPaths.has(key)){
    // A broader root, a different tool, or an obsolete selection cannot supersede
    // the user's explicit narrower grant. A different tool cannot retire the selection.
    if(id!=="read_file"&&id!=="imported_docs"&&id!=="search_text")return false;
    if(!selected)retiredSearchPaths.add(key);
    if(retiredSearchPaths.has(key))return false;
   }
   if(selected)return "selected";
   if(workspaceOnly?withdrawnPath(actual):ownedDocuments().some(d=>path.resolve(d.filePath)===actual||d.readScope&&path.resolve(d.readScope.path)===actual))return false;
   const active=workspace();if(!active||!nested(active,actual))return false;
   const observed=fs.lstatSync(actual,{bigint:true});return observed.isDirectory()?"workspace-directory":observed.isFile()&&observed.nlink===1n?"workspace-file":false;
  }catch{return false}};
 const ordinaryKind=(id:string,kind:ReturnType<typeof candidateKind>)=>id==="read_file"?kind==="workspace-file":id==="list_dir"?kind==="workspace-directory":id==="search_text"&&(kind==="workspace-directory"||kind==="workspace-file");
 const assertCandidate=(id:string,filename:string):boolean=>candidateKind(id,filename)!==false;
 const current=(id:string)=>{if(!valid(id))return false;try{return id==="imported_docs"?!!input.materialize&&documents().length>0:!!workspace()||((id==="read_file"||id==="search_text")&&documents().length>0);}catch{return false}};
 function captureWorkspaceReadAuthority(id:string,workspaceOnly=false):WorkspaceReadAuthority|undefined {
  const original=input.workspaceAuthority;
  if(!(input.observeLocalReads||input.ordinarySideWorkspaceRead&&id==="search_text")||(id!=="read_file"&&id!=="search_text"&&!(id==="search_code"&&mode==="code"))||
    (!original?.binding.bindingId&&!input.attachmentGrant))return undefined;
  const policyCurrent=captureProtectedRootObservation();
  let retired=false;
  const current=(budget?:SearchDisclosureBudget)=>{
    if(retired||budget&&!budget.debit())return false;
    // Directory authorization performs the original realpath/stat check; it
    // never adopts today's unrelated cell or falls back to an attachment.
    if(budget&&!budget.debit(2))return false;
    try{
      // Re-read the original Main record, not the selected file or its parent.
      if(input.attachmentGrant&&!workspaceOnly)selections();
      if(!valid(id)||(original && (input.workspaceCurrent?.()===false||!original.directoryCurrent()))){
        retired=true;return false;
      }
      return !budget||budget.debit(0);
    }catch{retired=true;return false;}
  };
  return current()?Object.freeze({root,current,policyCurrent}):undefined;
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
 if(input.attachmentGrant)recordOriginalRetrievalSelection(access,withdrawnPath);
 if((input.observeLocalReads||input.ordinarySideWorkspaceRead)&&(input.workspaceAuthority||input.attachmentGrant))
  installWorkspaceReadIssuer(access,captureWorkspaceReadAuthority,
   initiallyUnselected&&input.workspaceAuthority?.binding.bindingId&&(mode==="work"||mode==="code")
    ? request=>request.workspace===input.workspaceAuthority&&request.session===input.session&&request.mode===mode
      &&input.workspaceCurrent?.()!==false&&input.workspaceAuthority!.directoryCurrent()
      &&isOrdinaryWorkspaceReadId(request.toolId??"read_file")
      &&ordinaryKind(request.toolId??"read_file",candidateKind(request.toolId??"read_file",request.file,true))
    : undefined);
 // Only a subsequent independent invocation may narrow to the original
 // workspace, after the original complete selection has already retired.
 // The old lease and every old receipt retain their exact denial.
 if(capturedSelection&&input.workspaceAuthority)installRetrievalSearchView(access,id=>{
  if(!selectionRetired||!(id==="search_text"||id==="search_code"&&mode==="code"))return undefined;
  try{if(!valid(id)||!workspace()||!input.workspaceAuthority!.directoryCurrent())return undefined;}catch{return undefined;}
  const sameTool=(tool:string)=>tool===id&&valid(tool)&&!!workspace();
  const narrow=Object.freeze<LocalRetrievalAccess>({
   current:sameTool,workspaceRoot:tool=>tool===id&&valid(tool)?workspace():undefined,
   assertCandidate:(tool,file)=>tool===id&&candidateKind(tool,file,true)!==false,
   listDocuments:()=>[],document:()=>undefined,async queryDocuments(){return deny();}
  });
  const view=createNarrowedRetrievalSearchView(access,narrow,withdrawnPath);
  if(input.observeLocalReads)installWorkspaceReadIssuer(view,tool=>tool===id?captureWorkspaceReadAuthority(tool,true):undefined);
  return view;
 });
 if(input.observeLocalReads&&input.workspaceAuthority&&initiallyUnselected){
  installHistoricalReadObserver(access,(id,file)=>{
   const kind=candidateKind(id,file);
   let retired=false;
   // This classification is the same already-admitted candidate branch,
   // not an independent permission decision or an assertion from a result.
   const stillOrdinary=()=>{
    if(retired)return false;
    try{const selected=selections();return (retired=!(selected.length===0&&input.workspaceCurrent?.()!==false))===false;}
    catch{retired=true;return false;}
   };
   const ordinary=id==="read_file"&&kind==="workspace-file"&&stillOrdinary();
   return {allowed:kind!==false,ordinary,...(ordinary?{stillOrdinary}:{})};
  });
 }
 return access;
}
