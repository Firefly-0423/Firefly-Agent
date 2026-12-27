// Run: node docs/superpowers/fixtures/b3-restart/windows-probe.mjs
// Real WinCred and OS objects, random synthetic names only; no Firefly process/profile.
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { boot } from "./protocol-probe.mjs";

const here=fileURLToPath(import.meta.url);
const name="firefly-workspace-synth-";
const local=fs.realpathSync.native(os.tmpdir());
function run(binary,args,input="") {
  const result=spawnSync(binary,args,{encoding:"utf8",input,windowsHide:true,timeout:8000,maxBuffer:16384});
  if(result.error || result.status!==0) throw Error("synthetic child failed: "+(result.stderr?.trim() || result.error?.code || result.status));
  return result.stdout.trim();
}
function io(root,id) {
  assert.match(id,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(path.dirname(root).toLowerCase(),local.toLowerCase());
  assert.match(path.basename(root),/^firefly-workspace-synth-[A-Za-z0-9]+$/);
  const exe=path.join(root,"WinProbe.exe"),file=path.join(root,"record.json");
  const raw=(op,slot,value="")=>run(exe,[id,op,slot],value+"\n");
  const get=slot=>{
    const output=raw("get",slot);
    if(output==="missing")return null;
    assert.ok(output.startsWith("value:"));
    return JSON.parse(output.slice(6));
  };
  const readFile=()=>{
    if(!fs.existsSync(file))return null;
    const bytes=fs.readFileSync(file);
    return {...JSON.parse(bytes),tag:createHash("sha256").update(bytes).digest("hex")};
  };
  return {raw,get,file,exe,readFile,
    set(slot,value){assert.equal(raw("set",slot,JSON.stringify(value)),"saved");},
    remove(slot){const status=raw("delete",slot);assert.ok(["absent","deleted"].includes(status));return status==="deleted";},
    writeFile(run,project){fs.writeFileSync(file,JSON.stringify({run,project}));return readFile();}
  };
}
async function verifyLock(adapter,id) {
  const child=spawn(adapter.exe,[id,"hold","lock"],{stdio:["pipe","pipe","pipe"],windowsHide:true});
  const exit=once(child,"exit");
  const lines=createInterface({input:child.stdout});
  const timeout=setTimeout(()=>child.kill(),8000);
  try {
    const [result]=await once(lines,"line");
    const match=/^created:(\d+)$/.exec(result);assert.ok(match);
    assert.equal(adapter.raw("try","lock"),"existing:"+match[1]);
    child.stdin.end("close\n");
    assert.equal((await exit)[0],0);
    assert.equal(adapter.raw("try","lock"),"created:"+match[1]);
    return "same Terminal Services session; two different processes; release and reacquire";
  } finally { clearTimeout(timeout);lines.close();if(child.exitCode===null && child.signalCode===null)child.kill(); }
}
async function main() {
  assert.equal(process.platform,"win32");
  const [mode,dir,id,action]=process.argv.slice(2);
  if(mode==="stage"){
    const a=io(dir,id);
    if(action.startsWith("owner-")){
      const {runOwnerStage}=await import("./windows-owner-stage.mjs");
      console.log(JSON.stringify({restored:runOwnerStage(a,dir,action),pid:process.pid}));return;
    }
    const app=boot(a,randomUUID());
    if(action==="select")app.stop("synthetic-project-A");
    else if(action==="revoke")app.stop(null);
    else assert.equal(action,"no-seal");
    console.log(JSON.stringify({restored:app.restored,pid:process.pid}));
    return;
  }
  assert.equal(mode,undefined);
  const root=fs.mkdtempSync(path.join(local,name)), subject=randomUUID();
  const a=io(root,subject), coverage=[];
  const stage=action=>{
    const out=JSON.parse(run(process.execPath,[here,"stage",root,subject,action]));
    coverage.push(out.pid);return out.restored;
  };
  const project=path.join(root,"project"), moved=path.join(root,"moved");
  let canCleanTargets=false;
  try {
    const cc=path.join(process.env.SystemRoot,"Microsoft.NET","Framework64","v4.0.30319","csc.exe");
    run(cc,["/nologo","/warnaserror","/platform:x64","/target:exe","/out:"+a.exe,path.join(path.dirname(here),"WinProbe.cs")]);
    assert.equal(a.raw("exists","active"),"absent");
    assert.equal(a.raw("exists","seal"),"absent");
    canCleanTargets=true;
    const lock=await verifyLock(a,subject);
    assert.equal(stage("select"),null);
    const backup=fs.readFileSync(a.file), oldSeal=a.get("seal");
    assert.equal(stage("revoke"),"synthetic-project-A");
    // Schedule an old, previously valid seal *after* revocation. This is not an induced OS RPC failure.
    a.set("seal",oldSeal);fs.writeFileSync(a.file,backup);
    assert.equal(stage("no-seal"),null);
    assert.equal(a.get("seal"),null);
    assert.equal(stage("no-seal"),null);
    fs.mkdirSync(project);fs.writeFileSync(path.join(project,"marker.txt"),"isolated-marker");
    assert.deepEqual(stage("owner-select"),[]);
    assert.deepEqual(stage("owner-clear-work"),["work","code"]);
    assert.deepEqual(stage("owner-code-only"),["code"]);
    fs.renameSync(project,moved);fs.mkdirSync(project);
    assert.deepEqual(stage("owner-replaced"),[]);
    assert.equal(new Set(coverage).size,8);
    console.log(JSON.stringify({freshProcesses:8,normalReopen:true,oldStateAfterRevoke:"refused",unsealedReopen:"refused",realOwner:{workAndCode:"restored",clearedWork:"refused",untouchedCode:"restored",replacement:"refused",sessionWitness:"synthetic"},lock,otherTerminalSession:"not tested",productGui:"not tested"}));
  } finally {
    try {
      if(canCleanTargets){
        for(const slot of ["seal","active"]){a.remove(slot);assert.equal(a.raw("exists",slot),"absent");}
        console.log("synthetic targets cleaned: 2/2 confirmed absent");
      }
    } finally {
      // Only our two exact files; do not recursively remove a computed path.
      for(const dir of [project,moved]){
        if(!fs.existsSync(dir))continue;
        const f=path.join(dir,"marker.txt");if(fs.existsSync(f))fs.unlinkSync(f);
        fs.rmdirSync(dir);
      }
      for(const f of [a.file,a.exe])if(fs.existsSync(f))fs.unlinkSync(f);
      fs.rmdirSync(root);
    }
  }
}
await main();
