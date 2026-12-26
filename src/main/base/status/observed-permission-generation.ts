import { randomUUID } from "node:crypto";
import { IPC } from "../../../shared/ipc-channels";
import type { IpcScope } from "../ipc/ipc-scope";

type Generation = Readonly<{id:string}>;
type PermissionObservation = {owner:object;generation:Generation};
let current:PermissionObservation|undefined;
const observers = new Set<(next: Generation|undefined)=>void>();

function publish(next: PermissionObservation|undefined):void {
  const previous = current?.generation;
  current = next;
  const generation = current?.generation;
  if (previous === generation) return;
  for (const observer of [...observers]) {
    try { observer(generation); } catch {/* A revocation observer cannot block the actual setter. */}
  }
}
export function onPermissionGenerationChange(observer:(next:Generation|undefined)=>void):()=>void {
  observers.add(observer);
  return ()=>{observers.delete(observer);};
}
const knownLevel = (v:unknown):v is string => v==="full" || v==="per-action" || v==="read-only";
export const readPermissionGeneration = ():Generation|undefined => current?.generation;

/** Observe the existing, synchronous Main setter. Never interpret requested arguments as permission. */
export function observePermissionRegistration(scope:IpcScope, readLevel:()=>unknown):IpcScope {
  const owner={};
  function forget(){if(current?.owner===owner)publish(undefined)}
  function capture(){try {return readLevel()}catch {return undefined}}
  function rotate(){try {publish({owner,generation:Object.freeze({id:randomUUID()})})}catch{forget()}}
  return {
    on:(channel,listener)=>scope.on(channel,listener),
    dispose(){try {scope.dispose()}finally{forget()}},
    removeHandler(channel){try {scope.removeHandler(channel)}finally{if(channel===IPC.PERMISSION_SET_LEVEL)forget()}},
    handle(channel,handler) {
      if (channel!==IPC.PERMISSION_SET_LEVEL) {scope.handle(channel,handler);return}
      scope.handle(channel,function(this:unknown,...args) {
        const before=capture();
        let result:unknown;
        try {result=Reflect.apply(handler,this,args)}catch(cause){forget();throw cause}
        if(current?.owner!==owner) return result;
        const after=capture();
        if(!knownLevel(before) || !knownLevel(after))forget();
        else if(before!==after) {
          if((result as {ok?:unknown;level?:unknown}|null)?.ok===true && (result as {level?:unknown}).level===after)rotate();
          else forget();
        }
        return result;
      });
      if(knownLevel(capture()))rotate();else publish(undefined)
    },
  };
}
