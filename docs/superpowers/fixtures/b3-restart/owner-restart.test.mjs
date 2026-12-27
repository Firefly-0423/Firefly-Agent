// Node's built-in runner imports the actual product Owner; no dependency installation needed.
import { strict as assert } from "node:assert";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorkspaceBindingOwner, directoryKey } from "../../../../src/main/features/sessions/workspace-binding-owner.ts";

function fixture(t){
  const parent=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"firefly-workspace-owner-")));
  const root=path.join(parent,"project"), moved=path.join(parent,"previous");
  fs.mkdirSync(root);
  t.after(()=>{for(const d of [root,moved])if(fs.existsSync(d))fs.rmdirSync(d);fs.rmdirSync(parent);});
  const state={saved:undefined,seals:0,admissions:0,uncertain:false,witnesses:new Map()};
  const start=(args={})=>{
    let lifecycle;
    const owner=createWorkspaceBindingOwner({
      register(value){lifecycle=value;},
      consumeVerified(){if(state.uncertain)throw Error("CREDENTIAL_UNKNOWN");const saved=state.saved;state.saved=undefined;return saved??[];},
      admitSession(id,mode){state.admissions++;return state.witnesses.get(id+":"+mode);},
      currentSession(id,mode){return state.witnesses.get(id+":"+mode);},
      seal(rows){state.seals++;state.saved=structuredClone(rows);},
      ...args,
    });
    owner.attach({},()=>{});
    const open=()=>lifecycle?.restoreAtStartup();
    const freeze=()=>lifecycle ? lifecycle.freezeForNormalQuit() : (owner.dispose(),undefined);
    return {owner,open,freeze,quit(){const seal=freeze();seal?.();}};
  };
  const bind=(app,id,mode)=>{
    state.witnesses.set(id+":"+mode,"host-generation:"+id);
    app.owner.created(id,mode,false); const intent=app.owner.begin(id);
    const b=intent.newBinding({workspaceRoot:root,displayName:"project",boundAt:100});
    assert.equal(intent.publish(b,{root,key:directoryKey(root)}),true);return b;
  };
  return {root,moved,state,start,bind};
}
for(const mode of ["work","code"])test("real Owner reopens a normally closed "+mode+" project with fresh authority",t=>{
  const f=fixture(t),a=f.start();a.open();
  const b=f.bind(a,"session-1",mode),prior=a.owner.scope("session-1");
  const seal=a.freeze();assert.equal(prior.current(),false);assert.equal(f.state.seals,0);
  seal?.();seal?.();assert.equal(f.state.seals,1);
  const app=f.start();app.open();const restored=app.owner.scope("session-1");
  assert.equal(restored?.binding?.workspaceRoot,f.root);
  assert.equal(restored?.mode,mode);assert.equal(restored.directoryCurrent(),true);
  assert.notEqual(restored.binding.bindingId,b.bindingId);assert.equal(restored.latestTurn(),undefined);
  assert.equal(prior.current(),false);assert.equal(f.state.admissions,1);
  assert.equal(f.state.saved,undefined);
  assert.throws(()=>app.open(),/ALREADY_STARTED/);
  app.owner.dispose();
});
test("revocation of this session survives restart without dropping a valid sibling",t=>{
  const f=fixture(t),a=f.start();a.open();f.bind(a,"cleared","work");f.bind(a,"kept","code");
  a.owner.begin("cleared");a.quit();const next=f.start();next.open();
  assert.equal(next.owner.peek("cleared"),undefined);
  assert.equal(next.owner.peek("kept")?.workspaceRoot,f.root);
});
test("same path now identifying a different directory is not restored",t=>{
  const f=fixture(t),a=f.start();a.open();f.bind(a,"one","work");a.quit();
  fs.renameSync(f.root,f.moved);fs.mkdirSync(f.root);
  const next=f.start();next.open();assert.equal(next.owner.peek("one"),undefined);
  assert.equal(f.state.saved,undefined);
});
test("trusted session generation changed before close cannot transfer an old grant",t=>{
  const f=fixture(t),a=f.start();a.open();f.bind(a,"one","work");
  f.state.witnesses.set("one:work","other-generation");
  a.quit();const next=f.start();next.open();assert.equal(next.owner.peek("one"),undefined);
});
test("missing or changing session identity at restore cannot be re-enrolled from a record",t=>{
  const f=fixture(t),a=f.start();a.open();f.bind(a,"one","code");a.quit();
  f.state.witnesses.delete("one:code");const next=f.start();next.open();
  assert.equal(next.owner.peek("one"),undefined);assert.equal(f.state.admissions,1);
});
test("a newly selected empty session can retain a host-confirmed generation without model calls",t=>{
  const f=fixture(t),a=f.start();a.open();f.bind(a,"empty","work");a.quit();
  const next=f.start();next.open();assert.equal(next.owner.peek("empty")?.workspaceRoot,f.root);
});
test("abnormal dispose has no seal, and an unknown system consume cannot start a mutable Owner",t=>{
  const f=fixture(t),a=f.start();a.open();f.bind(a,"one","code");a.owner.dispose();
  assert.equal(f.state.seals,0);assert.equal(f.state.saved,undefined);
  f.state.uncertain=true;const next=f.start();
  assert.throws(()=>next.open(),/CREDENTIAL_UNKNOWN/);assert.equal(next.owner.isLive(),false);
  next.owner.created("one","code",false);assert.equal(next.owner.begin("one"),undefined);
});
test("duplicate or invalid records cannot partially restore a signed batch",t=>{
  const f=fixture(t),a=f.start();a.open();f.bind(a,"one","code");a.quit();
  assert.equal(f.state.saved?.length,1);f.state.saved.push({...f.state.saved[0]});
  const next=f.start();next.open();assert.equal(next.owner.peek("one"),undefined);
});
test("an explicit selection with unavailable independent session identity is usable only this run",t=>{
  const f=fixture(t),a=f.start({admitSession(){return undefined;}});a.open();f.bind(a,"one","work");
  assert.equal(a.owner.peek("one")?.workspaceRoot,f.root);
  a.quit();const next=f.start();next.open();assert.equal(next.owner.peek("one"),undefined);
});
test("an oversized batch does not seal a truncated grant list",t=>{
  const f=fixture(t),a=f.start();a.open();
  for(let i=0;i<129;i++)f.bind(a,"item-"+i,"work");
  const seal=a.freeze();
  assert.throws(()=>seal(),/RECORD_OUT_OF_BOUNDS/);
  assert.equal(f.state.seals,0);assert.equal(a.owner.isLive(),false);
});
test("an Owner without the recovery adapter still cannot infer a grant on restart",t=>{
  const f=fixture(t);
  const a={owner:createWorkspaceBindingOwner()};a.owner.attach({},()=>{});
  f.bind(a,"one","code");a.owner.dispose();
  const next=createWorkspaceBindingOwner();next.attach({},()=>{});
  assert.equal(next.peek("one"),undefined);assert.equal(next.scope("one"),undefined);
});
