import { describe,it,expect } from "vitest";
import type { IpcScope } from "../ipc/ipc-scope";
import { observePermissionRegistration, readPermissionGeneration, onPermissionGenerationChange } from "./observed-permission-generation";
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

describe("synchronous generation revocation observation", () => {
  it("only notifies after actual accepted changes and invalidation, before returning from the original setter", () => {
    let level = "full";
    let handler: ((...args: any[]) => unknown) | undefined;
    const scope: IpcScope = {
      handle(_, f) { handler = f; },
      removeHandler() { handler = undefined; },
      on() {},
      dispose() { handler = undefined; },
    };
    const wrapped = observePermissionRegistration(scope, () => level);
    const changes: unknown[] = [];
    const stop = onPermissionGenerationChange(next => {
      expect(readPermissionGeneration()).toBe(next);
      changes.push(next);
    });
    try {
      wrapped.handle(IPC.PERMISSION_SET_LEVEL, (_event, requested) => {
        if (requested === "bad") return { ok: false };
        level = requested;
        return { ok: true, level };
      });
      const initial = readPermissionGeneration();
      expect(changes).toEqual([initial]);
      expect(handler!({}, "bad")).toEqual({ ok: false });
      expect(handler!({}, "full")).toEqual({ ok: true, level: "full" });
      expect(changes).toEqual([initial]);

      handler!({}, "read-only");
      const readOnly = readPermissionGeneration();
      expect(readOnly).not.toBe(initial);
      expect(changes).toEqual([initial, readOnly]);
      handler!({}, "full");
      const restored = readPermissionGeneration();
      expect(restored).not.toBe(readOnly);
      expect(restored).not.toBe(initial);
      expect(changes).toEqual([initial, readOnly, restored]);

      wrapped.removeHandler(IPC.PERMISSION_SET_LEVEL);
      expect(changes).toEqual([initial, readOnly, restored, undefined]);
      wrapped.dispose();
      expect(changes).toHaveLength(4);
    } finally {
      stop();
      wrapped.dispose();
    }
  });

  it("notifies all observers on unknown setter state despite a throwing observer; old owner disposal cannot retire a successor", () => {
    let handler: ((...args: any[]) => unknown) | undefined;
    const scope: IpcScope = {
      handle(_, f) { handler = f; },
      removeHandler() {},
      on() {},
      dispose() {},
    };
    const bad = onPermissionGenerationChange(() => { throw new Error("observer"); });
    const changes: unknown[] = [];
    const stop = onPermissionGenerationChange(next => changes.push(next));
    const first = observePermissionRegistration(scope, () => "full");
    const successor = observePermissionRegistration(scope, () => "full");
    try {
      first.handle(IPC.PERMISSION_SET_LEVEL, () => ({ ok: true, level: "full" }));
      const a = readPermissionGeneration();
      successor.handle(IPC.PERMISSION_SET_LEVEL, () => { throw new Error("original"); });
      const b = readPermissionGeneration();
      expect(a).not.toBe(b);
      expect(changes).toEqual([a, b]);
      first.dispose();
      expect(readPermissionGeneration()).toBe(b);
      expect(changes).toEqual([a, b]);
      expect(() => handler!({})).toThrow("original");
      expect(readPermissionGeneration()).toBeUndefined();
      expect(changes).toEqual([a, b, undefined]);
    } finally {
      stop();
      bad();
      first.dispose();
      successor.dispose();
    }
  });
});
