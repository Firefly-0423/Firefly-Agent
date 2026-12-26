import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ConversationMode, ConversationWorkspaceBinding } from "../../../shared/chat-types";

import type { CanonicalTurnProof } from "../../conversation/transcript/conversation-transcript-coordinator";

type Mode = Extract<ConversationMode, "work" | "code">;
type Cell = Readonly<{ mode: Mode; binding?: Readonly<ConversationWorkspaceBinding>; directory?: WorkspaceDirectoryProof;
  turn?:{latest?:CanonicalTurnProof;attempt?:object} }>;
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
  /** Internal run gate: consumes the existing root stat observation, never signs it. */
  readonly observedDirectoryKey: (key:string|undefined) => boolean;
  readonly latestTurn:()=>CanonicalTurnProof|undefined;
  readonly beginTurn:()=>WorkspaceTurnAttempt|undefined;
}
/** Single-process owner. The constructing chatsStore owns this instance for its lifetime;
 * neither an old session JSON nor a backup can populate it. No filename/file-read grants. */
export function createWorkspaceBindingOwner() {
  const slots = new Map<string, Cell>();
  let live = true;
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
  return Object.freeze({
    attach(store:object,retired:(id:string)=>void){if(!live || (attached && attached!==store))return false;attached=store;onRetired=retired;return true;},
    created(id:string, mode:ConversationMode, temporary:boolean) {
      if(!live)return;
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
    begin(id:string){
      const old = live ? slots.get(id) : undefined;
      if (!old) return undefined;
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
          slots.set(id,Object.freeze({mode:pending.mode,binding,directory:Object.freeze({...directory}),turn:{}}));return true;
        },
      });
    },
  });
}
export type WorkspaceBindingOwner = ReturnType<typeof createWorkspaceBindingOwner>;
