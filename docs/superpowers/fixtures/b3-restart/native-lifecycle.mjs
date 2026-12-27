import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { registerHooks, createRequire } from "node:module";
const ts=createRequire(import.meta.url)("typescript");
const here=fileURLToPath(import.meta.url), repo=path.resolve(path.dirname(here),"../../../..");
const helper=path.join(repo,"native","target","release","firefly-workspace-restart.exe");
const [mode,base,step]=process.argv.slice(2);
const invoke=(cmd,args,input="")=>spawnSync(cmd,args,{input,encoding:"utf8",windowsHide:true,timeout:12000,maxBuffer:65536});
const profileFor=root=>({
  kind:"test",applicationName:"Firefly-test",isolationRoot:root,appData:root,userData:path.join(root,"Firefly-test"),
  sessionData:path.join(root,"Firefly-test","session"),logs:path.join(root,"Firefly-test","logs")
});
const domainFor=profile=>createHash("sha256").update(fs.realpathSync.native(profile.userData).toLowerCase()).digest("hex");
if(mode==="stage"){
  const profile=profileFor(base);
  const electronStub="data:text/javascript,"+encodeURIComponent("export const app={getPath:()=>"+JSON.stringify(profile.userData)+"};export const shell={};");
  registerHooks({
    resolve(specifier,context,next){
      if(specifier==="electron")return {url:electronStub,shortCircuit:true};
      try{return next(specifier,context);}catch(error){if(error.code==="ERR_MODULE_NOT_FOUND"&&specifier.startsWith("."))return next(specifier+".ts",context);throw error;}
    },
    load(url,context,next){
      if(url.startsWith("file:")&&url.endsWith(".ts"))return {format:"module",source:ts.transpileModule(fs.readFileSync(fileURLToPath(url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext}}).outputText,shortCircuit:true};
      return next(url,context);
    }
  });
  const {createIsolatedWorkspaceRestartCredentials}=await import("../../../../src/main/platform/security/workspace-restart-credentials.ts");
  const {createWorkspaceRestartLifecycle}=await import("../../../../src/main/features/sessions/workspace-restart-lifecycle.ts");
  const store=await import("../../../../src/main/features/sessions/chats-store.ts");
  const {ConversationTranscriptStore}=await import("../../../../src/main/conversation/transcript/conversation-transcript-store.ts");
  const {createStartupReadiness}=await import("../../../../src/main/base/lifecycle/readiness.ts");
  const {createShutdownCoordinator}=await import("../../../../src/main/base/lifecycle/shutdown.ts");
  const {directoryKey}=await import("../../../../src/main/features/sessions/workspace-binding-owner.ts");
  const data=profile.userData,project=path.join(base,"project");
  const transcript=new ConversationTranscriptStore(data), sqlite=transcript.startSqliteOwner({legacyDataRoot:data,assertPrimary:()=>true});
  const runtime=createWorkspaceRestartLifecycle({root:data,transcript,credentials:createIsolatedWorkspaceRestartCredentials({appRoot:repo,profile,assertPrimary:()=>true})});
  // The native helper has exited. Main still owns the duplicate; a second claimant loses.
  assert.notEqual(invoke(helper,[domainFor(profile),"lock",String(process.pid)]).status,0);
  store.initialize(runtime.owner);runtime.restore();
  const restored=store.listSessions().filter(row=>row.workspaceRoot===project).map(row=>row.mode).sort();
  for(const s of store.listSessions()){
    if(s.workspaceRoot===project){
      assert.equal(store.getWorkspaceBinding(s.id)?.workspaceRoot,project);
      assert.equal(fs.readFileSync(path.join(project,"marker.txt"),"utf8"),"synthetic");
      assert.equal((await transcript.read(s.id)).entries.length,0);
    }
  }
  if(step==="select"){
    for(const mode of ["work","code"]){
      const session=store.createSession({mode,identityId:"synthetic-identity"},runtime.owner);
      assert.ok(store.setWorkspaceBinding(session.id,{workspaceRoot:project,displayName:"project",boundAt:100},{root:project,key:directoryKey(project)}));
    }
  }else if(step==="clear"){
    const work=store.listSessions({mode:"work"})[0];
    assert.ok(store.clearWorkspaceBinding(work.id));
  }else if(step==="abnormal"){
    runtime.owner.dispose();sqlite.close();
    console.log("RESULT:"+JSON.stringify({pid:process.pid,restored}));process.exit(0);
  }
  const shutdown=createShutdownCoordinator({readiness:createStartupReadiness(),prepareCleanShutdown:reason=>runtime.prepareCleanQuit(reason)});
  shutdown.register({id:"workspace",phase:"quiesce",dispose:()=>runtime.freeze()});
  shutdown.register({id:"sqlite",phase:"flushPersistence",dispose:sqlite.close});
  await shutdown.requestControlledShutdown({reason:"before-quit",finalAction(){}});
  console.log("RESULT:"+JSON.stringify({pid:process.pid,restored}));process.exit(0);
}
assert.equal(mode,undefined);assert.equal(process.platform,"win32");
const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"firefly-workspace-native-")));
const profile=profileFor(root);fs.mkdirSync(profile.userData);
const project=path.join(root,"project");fs.mkdirSync(project);fs.writeFileSync(path.join(project,"marker.txt"),"synthetic");
const domain=domainFor(profile);
let owns=false;
const native=(op,slot)=>{const result=invoke(helper,[domain,op,slot]);assert.equal(result.status,0,result.stderr);return result.stdout.trim();};
try{
  assert.equal(native("get","active"),"missing");assert.equal(native("get","seal"),"missing");owns=true;
  const pids=new Set();
  function run(step,expected){
    const p=invoke(process.execPath,[here,"stage",root,step]);
    assert.equal(p.status,0,p.stderr+"\n"+p.stdout);
    const record=JSON.parse(p.stdout.split(/\r?\n/).find(line=>line.startsWith("RESULT:")).slice(7));
    assert.deepEqual(record.restored,expected);pids.add(record.pid);
  }
  run("select",[]);run("clear",["code","work"]);run("abnormal",["code"]);run("after-crash",[]);
  assert.equal(pids.size,4);
  console.log("Native lifetime handle + actual chatsStore and SQLite + actual shutdown + fresh processes: 4/4; no messages fabricated, cleared Work stays absent, abnormal exit never restores");
}finally{
  if(owns)for(const slot of ["active","seal"]){assert.equal(native("delete",slot),"removed");assert.equal(native("get",slot),"missing");}
  assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));assert.match(path.basename(root),/^firefly-workspace-native-/);
  fs.rmSync(root,{recursive:true});
  if(owns)console.log("Synthetic exact WinCred targets confirmed absent: 2/2");
}
