// Uses the *actual* workspace Owner. Only the session-incarnation source is a fixture.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createWorkspaceBindingOwner, directoryKey } from "../../../../src/main/features/sessions/workspace-binding-owner.ts";
import { boot } from "./protocol-probe.mjs";

export function runOwnerStage(io,root,action){
  let runtime,life;
  const modes=["work","code"];
  const witness=(id,mode)=>modes.includes(mode)&&id==="session-"+mode ? "synthetic-incarnation-"+mode : undefined;
  const owner=createWorkspaceBindingOwner({
    register(value){life=value;},
    consumeVerified(){runtime=boot(io,randomUUID());return runtime.restored??[];},
    currentSession:witness,admitSession:witness,
    seal(rows){runtime.stop(rows);}
  });
  owner.attach({},()=>{});
  life.restoreAtStartup();
  const project=fs.realpathSync.native(path.join(root,"project"));
  const restored=[];
  for(const mode of modes){
    const scope=owner.scope("session-"+mode);
    if(!scope?.directoryCurrent())continue;
    assert.equal(scope.binding.workspaceRoot,project);
    assert.equal(fs.readFileSync(path.join(scope.binding.workspaceRoot,"marker.txt"),"utf8"),"isolated-marker");
    restored.push(mode);
  }
  if(action==="owner-select"){
    for(const mode of modes){
      const id="session-"+mode;
      owner.created(id,mode,false);
      const intent=owner.begin(id);
      const b=intent.newBinding({workspaceRoot:project,displayName:"project",boundAt:100});
      assert.equal(intent.publish(b,{root:project,key:directoryKey(project)}),true);
    }
  }else if(action==="owner-clear-work"){
    owner.begin("session-work");
  }else assert.ok(["owner-code-only","owner-replaced"].includes(action));
  life.freezeForNormalQuit()();
  return restored;
}
