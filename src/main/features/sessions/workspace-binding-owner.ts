import { randomUUID } from "node:crypto";
import type { ConversationMode, ConversationWorkspaceBinding } from "../../../shared/chat-types";

type Mode = Extract<ConversationMode, "work" | "code">;
type Cell = Readonly<{ mode: Mode; binding?: Readonly<ConversationWorkspaceBinding> }>;
export interface WorkspaceScope {
  readonly mode: Mode;
  readonly binding?: Readonly<ConversationWorkspaceBinding>;
  readonly current: () => boolean;
}
/** Single-process owner. The constructing chatsStore owns this instance for its lifetime;
 * neither an old session JSON nor a backup can populate it. No filename/file-read grants. */
export function createWorkspaceBindingOwner() {
  const slots = new Map<string, Cell>();
  let live = true;
  let attached: object | undefined;
  const scope = (id: string): WorkspaceScope | undefined => {
    const cell = slots.get(id);
    return live && cell ? Object.freeze({mode:cell.mode,binding:cell.binding,current:()=>live && slots.get(id) === cell}) : undefined;
  };
  return Object.freeze({
    attach(store:object){if(!live || (attached && attached!==store))return false;attached=store;return true;},
    created(id:string, mode:ConversationMode, temporary:boolean) {
      slots.delete(id);
      if (live && !temporary && (mode==="work" || mode==="code")) slots.set(id,Object.freeze({mode}));
    },
    forget(id:string){slots.delete(id);},
    dispose(){live=false;slots.clear();},
    scope,
    peek(id:string){return live ? slots.get(id)?.binding : undefined;},
    begin(id:string){
      const old = live ? slots.get(id) : undefined;
      if (!old) return undefined;
      // Retire all previous captures before attempting either projection write.
      const pending=Object.freeze({mode:old.mode}); slots.set(id,pending);
      return Object.freeze({
        newBinding(input:ConversationWorkspaceBinding):Readonly<ConversationWorkspaceBinding>{
          return Object.freeze({workspaceRoot:input.workspaceRoot,displayName:input.displayName,boundAt:input.boundAt,bindingId:randomUUID()});
        },
        publish(binding:Readonly<ConversationWorkspaceBinding>){
          if(!live || slots.get(id)!==pending)return false;
          slots.set(id,Object.freeze({mode:pending.mode,binding}));return true;
        },
      });
    },
  });
}
export type WorkspaceBindingOwner = ReturnType<typeof createWorkspaceBindingOwner>;
