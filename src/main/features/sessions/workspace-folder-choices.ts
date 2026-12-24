import type { IpcMainInvokeEvent, WebContents } from "electron";
import { directoryKey } from "./workspace-binding-owner";
import { randomUUID } from "node:crypto";
import type { ActiveChatTargetRegistry } from "../../platform/interaction/active-chat-target";
import type { WorkspaceBindingOwner, WorkspaceScope } from "./workspace-binding-owner";
type Event = Pick<IpcMainInvokeEvent,"sender"|"senderFrame">;
type Mode = "work" | "code";
type Destination = {purpose:"bind-session";sessionId:string;mode:Mode} | {purpose:"new-task";mode:Mode};
type Choice = {
  mode:Mode; dest?:string; origin:WebContents; frame:Event["senderFrame"]; requestedNew:boolean; ready:boolean;
  scope?:WorkspaceScope; ref?:string; root?:string; key?:string; expires:number; mayEnterWelcome:boolean; dispose:()=>void;
};
const mode=(v:unknown):v is Mode=>v==="work"||v==="code";
export function createWorkspaceFolderChoices(
  owner:WorkspaceBindingOwner, getChat:()=>WebContents|undefined, active:ActiveChatTargetRegistry,
  normalize:(p:string)=>string, scopeForSelection:(id:string,mode:Mode)=>WorkspaceScope|undefined,
) {
  // One outstanding choice per store, no collection of claims and no durable grants here.
  let current:Choice|undefined;
  const drop=(c=current)=>{if(c && current===c){current=undefined;c.dispose();}};
  owner.onTerminal(()=>drop());
  const trusted=(e:Event)=>{const host=getChat();return Boolean(host&&!host.isDestroyed()&&e.sender===host&&e.senderFrame&&host.mainFrame===e.senderFrame);};
  const live=(c:Choice,e:Event)=>owner.isLive() && current===c && trusted(e) && e.sender===c.origin && e.senderFrame===c.frame
    && performance.now()<c.expires && (!c.scope||c.scope.current()) && owner.isLive() && current===c;
  function start(e:Event,d:Destination|undefined){
    if(!owner.isLive()||!trusted(e)||!d||!mode(d.mode)||(d.purpose!=="new-task"&&d.purpose!=="bind-session"))return undefined;
    const target=active.getActive();
    let scope:WorkspaceScope|undefined;
    if(d.purpose==="bind-session"){
      if(target?.sessionId!==d.sessionId||target.mode!==d.mode||target.webContentsId!==e.sender.id)return undefined;
      scope=scopeForSelection(d.sessionId,d.mode);if(!scope||scope.mode!==d.mode||!scope.current())return undefined;
    }
    if(d.purpose==="new-task" && target && (target.mode!==d.mode||target.webContentsId!==e.sender.id))return undefined;
    drop();
    if(!owner.isLive())return undefined;
    let stop=()=>{};
    const c:Choice={mode:d.mode,dest:d.purpose==="bind-session"?d.sessionId:undefined,scope,origin:e.sender,frame:e.senderFrame,
      requestedNew:d.purpose==="new-task",ready:false,mayEnterWelcome:!!target && d.purpose==="new-task",expires:performance.now()+15*60_000,dispose:()=>{
        stop();e.sender.removeListener("destroyed",died);e.sender.removeListener("did-start-navigation",navigated);
      }};
    const died=()=>drop(c);
    const navigated=(_ev:unknown,_url:string,inPlace:boolean,main:boolean)=>{if(!inPlace&&main)drop(c);};
    current=c; e.sender.once("destroyed",died);e.sender.on("did-start-navigation",navigated);
    stop=active.onForegroundChange(next=>{
      // The normal project action may clear its source session after a completed pick. A new
      // unrelated foreground or a change before the dialog finishes still voids this intent.
      if(!next && c.ref && !c.dest && c.mayEnterWelcome){c.mayEnterWelcome=false;return;}
      if(!c.requestedNew||!c.dest){drop(c);return;}
      if(next?.sessionId===c.dest && next.mode===c.mode && next.webContentsId===c.origin.id && !c.ready){c.ready=true;return;}
      drop(c);
    });
    if(!owner.isLive()||current!==c){if(current===c)drop(c);else c.dispose();return undefined;}
    return {
      cancel:()=>drop(c),
      finish(picked:string){
        if(!live(c,e)) {drop(c);return undefined;}
        try {
          const root=normalize(picked),key=directoryKey(root);if(!key||!live(c,e)){drop(c);return undefined;}
          c.root=root;c.key=key;c.ref=randomUUID();return {path:root,selectionRef:c.ref};
        }catch{drop(c);return undefined;}
      },
    };
  }
  return {
    start, trusted,
    reserveNew(e:Event,ref:unknown,id:string,m:unknown){
      const c=current;
      if(!c||!live(c,e)||!c.requestedNew||c.dest||!c.ref||ref!==c.ref||m!==c.mode)return false;
      const scope=owner.scope(id);if(!scope||scope.mode!==m)return false;
      c.dest=id;c.scope=scope;return true;
    },
    consume(e:Event,id:string,claimed:unknown,ref:unknown){
      const c=current,target=active.getActive();
      if(!c||!live(c,e)||!c.root||!c.ref||ref!==c.ref||id!==c.dest||claimed!==c.root||!c.scope?.current()||
        target?.sessionId!==id||target.mode!==c.mode||target.webContentsId!==e.sender.id)return undefined;
      drop(c); // Spend before any subsequent store transition; a failed handoff cannot replay.
      try{return c.key && normalize(c.root)===c.root && directoryKey(c.root)===c.key && owner.isLive() ? Object.freeze({root:c.root,key:c.key}):undefined;}catch{return undefined;}
    },
    inherit(e:Event,m:unknown,source:{sessionId?:unknown;bindingId?:unknown}|undefined){
      if(!trusted(e)||!mode(m)||!source||typeof source.sessionId!=="string"||typeof source.bindingId!=="string")return undefined;
      const currentSource=owner.scope(source.sessionId);
      return currentSource?.mode===m && currentSource.binding?.bindingId===source.bindingId && currentSource.directoryCurrent() ? currentSource:undefined;
    },
  };
}
