import { expect, it, vi } from "vitest";
import { createInspectorJobOriginCapture } from "./inspector-job-origin";

function fixture() {
  let storage:object|undefined={};
  let liveSession:string|undefined="parent";
  let currentBindingId="original-binding";
  let currentRoot="D:/authorized";
  let currentValid=true;
  let originalValid=true;
  const original={
    binding:{workspaceRoot:"D:/authorized",bindingId:"original-binding"},
    directoryCurrent:vi.fn(()=>originalValid),
  };
  const captureWorkspace=vi.fn((sessionId:string,mode:"work"|"code")=>
    sessionId==="parent"&&mode==="code"
      ? {binding:{workspaceRoot:currentRoot,bindingId:currentBindingId},directoryCurrent:()=>currentValid}
      : null);
  const capture=createInspectorJobOriginCapture({
    storageIdentity:()=>storage,
    findActiveConversationForRun:runId=>runId==="original-run"?liveSession:undefined,
    captureWorkspace,
  });
  const origin={sessionId:"parent",runId:"original-run",mode:"code" as const,workspaceAuthority:original};
  return {capture,captureWorkspace,origin,original,
    setStorage(value:object|undefined){storage=value;},
    setLiveSession(value:string|undefined){liveSession=value;},
    setCurrentBinding(value:string){currentBindingId=value;},
    setCurrentRoot(value:string){currentRoot=value;},
    setCurrentValid(value:boolean){currentValid=value;},
    setOriginalValid(value:boolean){originalValid=value;},
  };
}

it("records only the original host binding of the actually active main run, without requiring that the user still views the session",()=>{
  const f=fixture();
  const captured=f.capture(f.origin);
  expect(captured).toMatchObject({sessionId:"parent",mode:"code",root:"D:/authorized",bindingId:"original-binding"});
  expect(captured?.storageIdentity).toBeTruthy();
  expect(f.captureWorkspace).toHaveBeenCalledExactlyOnceWith("parent","code");
  expect(f.original.directoryCurrent).toHaveBeenCalledTimes(2);
});

it("rejects the wrong run/session, unknown storage and retired original grant before probing a new workspace",()=>{
  const f=fixture();
  expect(f.capture({...f.origin,runId:"guessed-run"})).toBeNull();
  expect(f.capture({...f.origin,sessionId:"different-parent"})).toBeNull();
  f.setStorage(undefined);
  expect(f.capture(f.origin)).toBeNull();
  f.setStorage({});
  f.setOriginalValid(false);
  expect(f.capture(f.origin)).toBeNull();
  expect(f.captureWorkspace).not.toHaveBeenCalled();
});

it("never relabels an original job with a fresh binding at the same path or another directory",()=>{
  const f=fixture();
  f.setCurrentBinding("new-binding");
  expect(f.capture(f.origin)).toBeNull();
  f.setCurrentBinding("original-binding");f.setCurrentRoot("D:/different");
  expect(f.capture(f.origin)).toBeNull();
  f.setCurrentRoot("D:/authorized");f.setCurrentValid(false);
  expect(f.capture(f.origin)).toBeNull();
});

it("rechecks the original grant, actual active run and account after a synchronous corroborating capture",()=>{
  const f=fixture();
  f.captureWorkspace.mockImplementationOnce(()=>{
    f.setLiveSession("different-parent");
    return {binding:{workspaceRoot:"D:/authorized",bindingId:"original-binding"},directoryCurrent:()=>true};
  });
  expect(f.capture(f.origin)).toBeNull();
  f.setLiveSession("parent");
  f.captureWorkspace.mockImplementationOnce(()=>{
    f.setStorage({});
    return {binding:{workspaceRoot:"D:/authorized",bindingId:"original-binding"},directoryCurrent:()=>true};
  });
  expect(f.capture(f.origin)).toBeNull();
  f.captureWorkspace.mockImplementationOnce(()=>{
    f.setOriginalValid(false);
    return {binding:{workspaceRoot:"D:/authorized",bindingId:"original-binding"},directoryCurrent:()=>true};
  });
  expect(f.capture(f.origin)).toBeNull();
});
