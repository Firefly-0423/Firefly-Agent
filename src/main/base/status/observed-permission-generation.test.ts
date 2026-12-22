import { describe,it,expect } from "vitest";
import type { IpcScope } from "../ipc/ipc-scope";
import { observePermissionRegistration, readPermissionGeneration } from "./observed-permission-generation";
import { IPC } from "../../../shared/ipc-channels";
describe("passive permission-generation observation at the real composition boundary",()=>{
  it("records accepted changes, including away and back without an intermediate status read; rejected IPC cannot mint",()=>{
    let handler:((...args:any[])=>unknown)|undefined, level="full"; const events:unknown[]=[];
    const scope:IpcScope={handle(_,f){handler=f},removeHandler(){handler=undefined},on(){},dispose(){handler=undefined}};
    const wrapped=observePermissionRegistration(scope,()=>level);
    wrapped.handle(IPC.PERMISSION_SET_LEVEL,(event,requested)=>{
      events.push(event);if (requested==="bad") return {ok:false};
      level=requested;return {ok:true,level};
    });
    const epoch=readPermissionGeneration();expect(epoch).toBeDefined();const sender={};
    expect(handler!(sender,"bad")).toEqual({ok:false});expect(readPermissionGeneration()).toBe(epoch);
    expect(handler!(sender,"read-only")).toEqual({ok:true,level:"read-only"});
    expect(handler!(sender,"full")).toEqual({ok:true,level:"full"});expect(readPermissionGeneration()).not.toBe(epoch);
    expect(events).toEqual([sender,sender,sender]);wrapped.removeHandler(IPC.PERMISSION_SET_LEVEL);
    expect(readPermissionGeneration()).toBeUndefined();expect(handler).toBeUndefined();
  });
  it("preserves the original receiver, throw and sync result; unrelated calls do not rotate the generation",()=>{
    let handler:((...args:any[])=>unknown)|undefined;
    const scope:IpcScope={handle(_,f){handler=f},removeHandler(){},on(){},dispose(){}};
    const wrapped=observePermissionRegistration(scope,()=>"full");
    const token={};wrapped.handle(IPC.PERMISSION_SET_LEVEL,function(this:unknown){expect(this).toBe(token);throw Error("original")});
    expect(()=>handler!.call(token)).toThrow("original");expect(readPermissionGeneration()).toBeUndefined();
    const other=()=>token;wrapped.handle("unrelated",other);expect(handler).toBe(other);
  });
});
