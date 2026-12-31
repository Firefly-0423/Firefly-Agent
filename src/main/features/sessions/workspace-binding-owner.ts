import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ConversationMode, ConversationWorkspaceBinding } from "../../../shared/chat-types";

import type { CanonicalTurnProof } from "../../conversation/transcript/conversation-transcript-coordinator";

type Mode = Extract<ConversationMode, "work" | "code">;
type Cell = Readonly<{ mode: Mode; binding?: Readonly<ConversationWorkspaceBinding>; directory?: WorkspaceDirectoryProof;
  /** Verified previous binding from a consumed normal-quit snapshot; never projected to Renderer. */
  previousRecoveryBinding?: string;
  sessionWitness?: string; turn?:{latest?:CanonicalTurnProof;attempt?:object;continuation?:object} }>;
export type WorkspaceTurnAttempt=Readonly<{previous?:CanonicalTurnProof;current:()=>boolean;publish:(proof:CanonicalTurnProof)=>boolean}>;
/** Internal host proof taken at the admitted folder selection; never a renderer field. */
export type WorkspaceDirectoryProof = Readonly<{ root: string; key: string }>;
export function directoryKey(root:string):string|undefined {
  try { const stat=fs.statSync(root,{bigint:true});return stat.isDirectory() && stat.ino!==0n ? [stat.dev,stat.ino].join(":") : undefined; } catch { return undefined; }
}
export function matchesWorkspaceDirectory(proof:WorkspaceDirectoryProof):boolean {
  try { return path.resolve(fs.realpathSync(proof.root))===proof.root && directoryKey(proof.root)===proof.key; } catch { return false; }
}
export interface WorkspaceScope {
  readonly mode: Mode;
  readonly binding?: Readonly<ConversationWorkspaceBinding>;
  readonly current: () => boolean;
  readonly directory?: WorkspaceDirectoryProof;
  readonly directoryCurrent: () => boolean;
  readonly matchesRecoveryBinding: (id:string,root:string)=>boolean;
  readonly recoveryBusy:()=>boolean;
  readonly claimRecovery:()=>Readonly<{current:()=>boolean;release:()=>void}>|undefined;
  /** Internal run gate: consumes the existing root stat observation, never signs it. */
  readonly observedDirectoryKey: (key:string|undefined) => boolean;
  readonly latestTurn:()=>CanonicalTurnProof|undefined;
  readonly beginTurn:()=>WorkspaceTurnAttempt|undefined;
}
export type ColdWorkspaceRow = Readonly<{
  id:string; mode:Mode; witness:string; root:string; key:string; label:string; at:number; previousBinding:string;
}>;
/** Main composition only. consumeVerified must rotate the independent run credential and
 * confirm consumption before it returns. An unreadable credential must throw, not return []. */
export interface WorkspaceRestartPort {
  register(lifecycle:Readonly<{restoreAtStartup():void;freezeForNormalQuit():(()=>void)|undefined}>):void;
  consumeVerified():unknown;
  admitSession(id:string,mode:Mode):string|undefined;
  currentSession(id:string,mode:Mode):string|undefined;
  seal(rows:readonly ColdWorkspaceRow[]):void;
}
const isText = (value:unknown,max:number):value is string =>
  typeof value==="string" && value.length>0 && value.length<=max && !value.includes("\0");
function checkedRows(value:unknown):readonly ColdWorkspaceRow[]|undefined {
  if(!Array.isArray(value)||value.length>128)return;
  const ids=new Set<string>(), rows:ColdWorkspaceRow[]=[];let bytes=2;
  for(const row of value){
    if(!row || typeof row!=="object" || Object.keys(row).length!==8 ||
      !isText(row.id,128)||!/^[A-Za-z0-9_-]+$/.test(row.id)||/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i.test(row.id)||
      ids.has(row.id)||(row.mode!=="work" && row.mode!=="code")||!isText(row.witness,512)||
      !isText(row.root,8192)||!path.isAbsolute(row.root)||!isText(row.key,128)||!isText(row.label,1024)||
      !Number.isSafeInteger(row.at)||row.at<0||!isText(row.previousBinding,128))return;
    const clean=Object.freeze({id:row.id,mode:row.mode,witness:row.witness,root:row.root,key:row.key,
      label:row.label,at:row.at,previousBinding:row.previousBinding});
    const size=Buffer.byteLength(JSON.stringify(clean));
    bytes+=size+(rows.length?1:0);
    if(size>8192||bytes>1024*1024)return;
    rows.push(clean);ids.add(clean.id);
  }
  return rows;
}
/** Single-process owner. The constructing chatsStore owns this instance for its lifetime;
 * neither an old session JSON nor a backup can populate it. No filename/file-read grants. */
export function createWorkspaceBindingOwner(restart?:WorkspaceRestartPort) {
  const slots = new Map<string, Cell>();
  let live = true;
  let admitted = !restart;
  let attached: object | undefined;
  let onRetired: ((id:string)=>void)|undefined;
  const terminalListeners = new Set<() => void>();
  const retire=(id:string,cell:Cell):false=>{
    if(live && slots.get(id)===cell){
      // Retire before notifying; a listener cannot re-admit this cell.
      slots.set(id,Object.freeze({mode:cell.mode}));onRetired?.(id);
    }
    return false;
  };
  const directoryCurrent=(id:string,cell:Cell):boolean=>{
    if(!live || slots.get(id)!==cell || !cell.directory || !cell.binding)return false;
    return matchesWorkspaceDirectory(cell.directory) || retire(id,cell);
  };
  const observedDirectoryKey=(id:string,cell:Cell,key:string|undefined):boolean=>{
    if(!live || slots.get(id)!==cell || !cell.directory || !cell.binding)return false;
    return (key!==undefined && key===cell.directory.key) || retire(id,cell);
  };
  const scope = (id: string): WorkspaceScope | undefined => {
    const cell = slots.get(id);
    return live && cell ? Object.freeze({mode:cell.mode,binding:cell.binding,directory:cell.directory,current:()=>live && slots.get(id) === cell,directoryCurrent:()=>directoryCurrent(id,cell),observedDirectoryKey:(key:string|undefined)=>observedDirectoryKey(id,cell,key),
      matchesRecoveryBinding:(bindingId:string,root:string)=>directoryCurrent(id,cell) && cell.binding?.workspaceRoot===root
        && (cell.binding.bindingId===bindingId || cell.previousRecoveryBinding===bindingId),
      recoveryBusy:()=>!!cell.turn?.continuation&&directoryCurrent(id,cell),
      claimRecovery:()=>{
        if(!cell.turn||!directoryCurrent(id,cell)||cell.turn.continuation)return undefined;
        const turn=cell.turn,token=Object.freeze({});
        turn.continuation=token;
        return Object.freeze({current:()=>turn.continuation===token&&directoryCurrent(id,cell),release:()=>{
          if(turn.continuation===token)turn.continuation=undefined;
        }});
      },
      latestTurn:()=>directoryCurrent(id,cell)?cell.turn?.latest:undefined,
      beginTurn:()=>{
        if(!cell.turn||!directoryCurrent(id,cell))return undefined;
        const turn=cell.turn,previous=turn.latest,token=Object.freeze({});
        turn.latest=undefined;turn.attempt=token;
        const current=()=>turn.attempt===token&&directoryCurrent(id,cell);
        return Object.freeze({previous,current,publish:(proof:CanonicalTurnProof)=>{
          if(!current())return false;
          turn.latest=Object.freeze({...proof});turn.attempt=undefined;return true;
        }});
      }}) : undefined;
  };
  const owner=Object.freeze({
    attach(store:object,retired:(id:string)=>void){if(!live || (attached && attached!==store))return false;attached=store;onRetired=retired;return true;},
    created(id:string, mode:ConversationMode, temporary:boolean) {
      if(!live || !admitted)return;
      slots.delete(id);
      if (!temporary && (mode==="work" || mode==="code")) slots.set(id,Object.freeze({mode}));
    },
    forget(id:string){if(live)slots.delete(id);},
    isLive:()=>live,
    onTerminal(listener:()=>void){
      if(!live){listener();return ()=>{};}
      terminalListeners.add(listener);return ()=>{terminalListeners.delete(listener);};
    },
    dispose(){
      if(!live)return;
      live=false; // Irreversible before dropping cells or invoking any listener.
      slots.clear();
      const listeners=[...terminalListeners];terminalListeners.clear();
      for(const listener of listeners){try{listener();}catch{/* Terminal state remains authoritative. */}}
    },
    scope,
    peek(id:string){return live ? slots.get(id)?.binding : undefined;},
    hasLiveDirectory(root:string){
      if(!live)return false;
      for(const [id,cell] of slots)if(cell.binding?.workspaceRoot===root && directoryCurrent(id,cell))return true;
      return false;
    },
    begin(id:string,revoke=false){
      const old = live ? slots.get(id) : undefined;
      if (!old) return undefined;
      if(!revoke&&old.turn?.continuation&&directoryCurrent(id,old))return undefined;
      if(slots.get(id)!==old)return undefined;
      // Retire all previous captures before attempting either projection write.
      const pending=Object.freeze({mode:old.mode}); slots.set(id,pending);
      const current=()=>live && slots.get(id)===pending;
      return Object.freeze({
        current,
        newBinding(input:ConversationWorkspaceBinding):Readonly<ConversationWorkspaceBinding>{
          if(!current())throw new Error("WORKSPACE_OWNER_FROZEN");
          return Object.freeze({workspaceRoot:input.workspaceRoot,displayName:input.displayName,boundAt:input.boundAt,bindingId:randomUUID()});
        },
        publish(binding:Readonly<ConversationWorkspaceBinding>,directory:WorkspaceDirectoryProof){
          if(!current() || binding.workspaceRoot!==directory.root || !matchesWorkspaceDirectory(directory) || !current())return false;
          let sessionWitness:string|undefined;
          if(restart){
            try{sessionWitness=restart.admitSession(id,pending.mode);}catch{/* This explicit selection is still valid in this run. */}
            if(!current() || !matchesWorkspaceDirectory(directory))return false;
          }
          slots.set(id,Object.freeze({mode:pending.mode,binding,directory:Object.freeze({...directory}),sessionWitness,turn:{}}));return true;
        },
      });
    },
  });
  if(restart){
    let started=false;
    const sameSession=(id:string,mode:Mode,witness:string|undefined)=>{
      if(!isText(witness,512))return false;
      try{return restart.currentSession(id,mode)===witness;}catch{return false;}
    };
    restart.register(Object.freeze({
      restoreAtStartup(){
        if(started||!live)throw Error("WORKSPACE_RESTORE_ALREADY_STARTED");
        started=true;
        try{
          const rows=checkedRows(restart.consumeVerified())??[];
          const candidates=new Map<string,Cell>();
          for(const r of rows){
            const directory=Object.freeze({root:r.root,key:r.key});
            if(!sameSession(r.id,r.mode,r.witness)||!matchesWorkspaceDirectory(directory))continue;
            const binding=Object.freeze({workspaceRoot:r.root,displayName:r.label,boundAt:r.at,bindingId:randomUUID()});
            candidates.set(r.id,Object.freeze({mode:r.mode,binding,directory,previousRecoveryBinding:r.previousBinding,sessionWitness:r.witness,turn:{}}));
          }
          if(!live)throw Error("WORKSPACE_OWNER_FROZEN");
          for(const [id,cell] of candidates)slots.set(id,cell);
          admitted=true;
        }catch(error){owner.dispose();throw error;}
      },
      freezeForNormalQuit(){
        if(!admitted||!live)return;
        const captured:{id:string;mode:Mode;binding:Readonly<ConversationWorkspaceBinding>;directory:WorkspaceDirectoryProof;witness:string}[]=[];
        let overflow=false;
        for(const [id,cell] of slots){
          if(!cell.binding?.bindingId||!cell.directory||!cell.sessionWitness)continue;
          if(captured.length===128){overflow=true;break;}
          captured.push({id,mode:cell.mode,binding:cell.binding,directory:cell.directory,witness:cell.sessionWitness});
        } // No callback between bounded capture and irrevocable freeze.
        owner.dispose();
        let spent=false;
        return ()=>{
          if(spent)return;
          spent=true;
          if(overflow)throw Error("WORKSPACE_RESTORE_RECORD_OUT_OF_BOUNDS");
          const rows:ColdWorkspaceRow[]=[];
          for(const {id,mode,binding,directory,witness} of captured){
            if(!binding.bindingId||!sameSession(id,mode,witness)||
              !matchesWorkspaceDirectory(directory))continue;
            rows.push({id,mode,witness,root:directory.root,key:directory.key,
              label:binding.displayName,at:binding.boundAt,previousBinding:binding.bindingId});
          }
          const valid=checkedRows(rows);
          if(!valid)throw Error("WORKSPACE_RESTORE_RECORD_OUT_OF_BOUNDS");
          restart.seal(valid);
        };
      }
    }));
  }
  return owner;
}
export type WorkspaceBindingOwner = ReturnType<typeof createWorkspaceBindingOwner>;
