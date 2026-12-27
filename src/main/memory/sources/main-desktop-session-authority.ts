import type {BrowserWindow,IpcMainInvokeEvent,WebContents,WebFrameMain} from "electron";
import type {ActiveChatTarget,ActiveChatTargetRegistry} from "../../platform/interaction/active-chat-target";
import {isLiveSideChatLease,isPrivateSideSession,type SideChatLease} from "../../platform/interaction/side-chat-owner";
import {parseInternalId} from "../core/command-validation";

export interface DesktopMemorySession {id:string;mode?:string;modelProfileId?:string;temporary?:boolean}
export interface DesktopMemoryBinding {
 readonly conversationId:string;readonly scopeKey:string;readonly actorKey:string;
 readonly webContentsId:number;readonly signal:AbortSignal;
}
interface Options<Session extends DesktopMemorySession> {
 enabled?:boolean;scopeKey:string;actorKey:string;
 /** Main composition opts ordinary Work/Code in; renderer cannot alter this set. */
 allowedModes?:readonly ("chat"|"work"|"code")[];
 getChatWindow:()=>Pick<BrowserWindow,"webContents"|"isDestroyed">|null;
 targets:Pick<ActiveChatTargetRegistry,"getActive"|"onInvalidated"|"onSessionDeleted">;
 getSession:(id:string)=>Session|undefined|null;
 /** Main configuration only. IPC/session metadata cannot opt itself in. */
 isControlledSession:(session:DesktopMemorySession)=>boolean;
}
type GrantState = {kind:"page"|"run";target:ActiveChatTarget;sender:WebContents;frame:WebFrameMain;controller:AbortController;binding:DesktopMemoryBinding}
 | {kind:"side";lease:SideChatLease;controller:AbortController;binding:DesktopMemoryBinding;invalidate:()=>void};
const denied=():never=>{throw Error("MEMORY_DESKTOP_SESSION_DENIED")};
/** Main-owned live window/session proof. Opaque tokens never enter IPC or model data. */
export function createMainDesktopSessionAuthority<Session extends DesktopMemorySession>(options:Options<Session>){
 if(options.enabled!==true)return null;
 const scopeKey=parseInternalId(options.scopeKey),actorKey=parseInternalId(options.actorKey);
 const allowedModes=new Set<string>(options.allowedModes??["chat"]);
 if(!allowedModes.size||[...allowedModes].some(mode=>!["chat","work","code"].includes(mode)))return denied();
 const grants=new WeakMap<object,GrantState>(),states=new Set<GrantState>(),deleted=new Set<string>();
 let disposed=false,current:{token:object;state:GrantState}|undefined;
 function revoke(state:GrantState){if(state.kind==="side")state.lease.signal.removeEventListener("abort",state.invalidate);state.controller.abort();states.delete(state);if(current?.state===state)current=undefined}
 function selected(sender:WebContents,frame:WebFrameMain,conversationId:string):{target:ActiveChatTarget;session:Session} {
  if(disposed||deleted.has(conversationId)||isPrivateSideSession(conversationId))return denied();
  const window=options.getChatWindow(),target=options.targets.getActive();
  if(!window||window.isDestroyed()||sender.isDestroyed()||window.webContents!==sender||!frame||frame!==sender.mainFrame
   ||!target||target.webContentsId!==sender.id||target.sessionId!==conversationId||!allowedModes.has(target.mode))return denied();
  const session=options.getSession(conversationId);
  if(!session||session.id!==conversationId||session.mode!==target.mode||options.isControlledSession(session)!==true)return denied();
  return {target,session};
 }
 function check(state:GrantState,conversationId:string):Session{
  if(state.controller.signal.aborted||conversationId!==state.binding.conversationId)return denied();
  try{
   if(state.kind==="side"){
    if(disposed||deleted.has(conversationId)||!isLiveSideChatLease(state.lease))return denied();
    const session=options.getSession(conversationId);
    if(!session||session.id!==conversationId||session.mode!=="chat"||session.temporary!==true||session.modelProfileId!==state.lease.modelProfileId||options.isControlledSession(session)!==true)return denied();
    return session;
   }
   if(state.kind==="run"){
    const session=options.getSession(conversationId);
    if(disposed||deleted.has(conversationId)||!session||session.id!==conversationId||session.mode!==state.target.mode||options.isControlledSession(session)!==true)return denied();
    return session;
   }
   const {target,session}=selected(state.sender,state.frame,conversationId);
   if(target.rendererTargetId!==state.target.rendererTargetId)return denied();
   return session;
  }catch(error){revoke(state);throw error}
 }
 function requireChecked(token:object,conversationId:string){
  const state=token&&typeof token==="object"?grants.get(token):undefined;if(!state)return denied();
  const session=check(state,conversationId);
  return {binding:state.binding,session};
 }
 function refresh(){for(const state of [...states])try{check(state,state.binding.conversationId)}catch{/* Revocation is observable through the retained signal. */}}
 const releaseInvalidated=options.targets.onInvalidated(()=>{for(const state of [...states])if(state.kind==="page")revoke(state)});
 const releaseDeleted=options.targets.onSessionDeleted(id=>{deleted.add(id);for(const state of [...states])if(state.binding.conversationId===id)revoke(state)});
 return Object.freeze({
  bind(event:Pick<IpcMainInvokeEvent,"sender"|"senderFrame">,conversationId:string):object {
   if(typeof conversationId!=="string"||!conversationId||conversationId.length>256||/[\u0000-\u001f\u007f]/.test(conversationId))return denied();
   refresh();const frame=event.senderFrame;if(!frame)return denied();
   const {target}=selected(event.sender,frame,conversationId);
   if(current)return current.token;
   const controller=new AbortController(),token=Object.freeze({});
   const binding=Object.freeze({conversationId,scopeKey,actorKey,webContentsId:target.webContentsId,signal:controller.signal});
   const state:GrantState={kind:"page",target:Object.freeze({...target}),sender:event.sender,frame,controller,binding};
   grants.set(token,state);states.add(state);current={token,state};return token;
  },
  require(token:object,conversationId:string):DesktopMemoryBinding {
   return requireChecked(token,conversationId).binding;
  },
  /** The freshly checked Main session, for immediate synchronous content validation only. */
  requireSession(token:object,conversationId:string):Readonly<Session> {
   return requireChecked(token,conversationId).session;
  },
  /** Main-only promotion: a page proof admits a separate, non-transferable run proof.
   * Page invalidation never revives or promotes a revoked page token. */
  retainRun(token:object,conversationId:string):object {
   const page=token&&typeof token==="object"?grants.get(token):undefined;
   if(!page||page.kind!=="page")return denied();check(page,conversationId);
   const controller=new AbortController(),run=Object.freeze({});
   const state:GrantState={...page,kind:"run",controller,binding:Object.freeze({...page.binding,signal:controller.signal})};
   grants.set(run,state);states.add(state);return run;
  },
  /** A genuine side lease can authorize only its own volatile Chat run, never a foreground page. */
  bindSideRun(lease:SideChatLease):object {
   if(disposed||!allowedModes.has("chat")||!isLiveSideChatLease(lease)||!isPrivateSideSession(lease.sessionId)||deleted.has(lease.sessionId))return denied();
   const session=options.getSession(lease.sessionId);
   if(!session||session.id!==lease.sessionId||session.mode!=="chat"||session.temporary!==true||session.modelProfileId!==lease.modelProfileId||options.isControlledSession(session)!==true)return denied();
   const controller=new AbortController(),token=Object.freeze({});
   const binding=Object.freeze({conversationId:lease.sessionId,scopeKey,actorKey,webContentsId:lease.webContentsId,signal:controller.signal});
   const state:GrantState={kind:"side",lease,controller,binding,invalidate:()=>revoke(state)};
   grants.set(token,state);states.add(state);lease.signal.addEventListener("abort",state.invalidate,{once:true});
   check(state,lease.sessionId);return token;
  },
  releaseRun(token:object):void {
   const state=grants.get(token);if(state?.kind==="run"||state?.kind==="side")revoke(state);
  },
  refresh,
  dispose(){if(disposed)return;disposed=true;for(const state of [...states])revoke(state);releaseInvalidated();releaseDeleted()},
 });
}
export type MainDesktopSessionAuthority=NonNullable<ReturnType<typeof createMainDesktopSessionAuthority>>;
