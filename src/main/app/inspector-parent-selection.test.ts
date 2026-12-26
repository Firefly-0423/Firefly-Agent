import { expect, it, vi } from "vitest";
import { createInspectorParentSelectionReader } from "./inspector-parent-selection";

function fixture() {
  let scope:object|undefined={};
  let revision=0;
  let mode:"chat"|"work"|"code"="code";
  let profile: string|undefined="chosen-model";
  let defaultId:string|undefined="default-a";
  let exists=true;
  let invalidProfile:string|undefined;
  let privateSide=false;
  const readSelection=vi.fn((id:string)=>exists?{id,mode,modelProfileId:profile}:null);
  const reader=createInspectorParentSelectionReader({
    storageIdentity:()=>scope,
    sessionKind:id=>id==="parent"&&exists?{mode,temporary:false}:null,
    selectionRevision:()=>revision,
    readSelection,
    defaultProfileId:()=>defaultId,
    hasSavedProfile:id=>id!==invalidProfile,
    isPrivateSideSession:()=>privateSide,
  });
  return {
    reader,readSelection,
    setScope(value:object|undefined){scope=value;},
    setRevision(value:number){revision=value;},
    setMode(value:typeof mode){mode=value;},
    setProfile(value:string|undefined){profile=value;},
    setDefault(value:string|undefined){defaultId=value;},
    setExists(value:boolean){exists=value;},
    setInvalidProfile(id:string){invalidProfile=id;},
    setPrivateSide(value:boolean){privateSide=value;},
  };
}

it("reads only one observed parent model selection for repeated streaming checks; actual selection revision changes re-read", () => {
  const f=fixture();
  const initial=f.reader.read("parent");
  expect(initial).toMatchObject({id:"parent",mode:"code",modelProfileId:"chosen-model",selectionRevision:0});
  for(let i=0;i<16;i++)expect(f.reader.read("parent")).toEqual(initial);
  expect(f.readSelection).toHaveBeenCalledExactlyOnceWith("parent");
  // Unobserved parent body edits are not a host model-selection revision.
  f.setProfile("another-model");
  expect(f.reader.read("parent")).toEqual(initial);
  expect(f.readSelection).toHaveBeenCalledTimes(1);
  f.setRevision(1);
  expect(f.reader.read("parent")).toMatchObject({modelProfileId:"another-model",selectionRevision:1});
  expect(f.readSelection).toHaveBeenCalledTimes(2);
  f.reader.clear();
  expect(f.reader.read("parent")?.modelProfileId).toBe("another-model");
  expect(f.readSelection).toHaveBeenCalledTimes(3);
});

it("resolves an actually unset parent choice through the current saved default without re-reading the body; invalid explicit choice never falls back", () => {
  const f=fixture();
  f.setProfile(undefined);
  expect(f.reader.read("parent")?.modelProfileId).toBe("default-a");
  f.setDefault("default-b");
  expect(f.reader.read("parent")?.modelProfileId).toBe("default-b");
  expect(f.readSelection).toHaveBeenCalledTimes(1);
  f.setDefault(undefined);
  expect(f.reader.read("parent")).toBeNull();
  f.setRevision(1);f.setProfile("deleted-model");f.setDefault("default-safe");f.setInvalidProfile("deleted-model");
  expect(f.reader.read("parent")).toBeNull();
});

it("still validates actual mode, profile/account and private/absent parent; changing Main storage or mode forces a fresh selection read", () => {
  const f=fixture();
  expect(f.reader.read("other")).toBeNull();
  f.setPrivateSide(true);
  expect(f.reader.read("parent")).toBeNull();
  f.setPrivateSide(false);f.setScope(undefined);
  expect(f.reader.read("parent")).toBeNull();
  expect(f.readSelection).not.toHaveBeenCalled();
  const scope={};f.setScope(scope);
  expect(f.reader.read("parent")).toMatchObject({scope,mode:"code"});
  const changed={};f.setScope(changed);f.setMode("work");
  expect(f.reader.read("parent")).toMatchObject({scope:changed,mode:"work"});
  expect(f.readSelection).toHaveBeenCalledTimes(2);
  f.setExists(false);
  expect(f.reader.read("parent")).toBeNull();
});
