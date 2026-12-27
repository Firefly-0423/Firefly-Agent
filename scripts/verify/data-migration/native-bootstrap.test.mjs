import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {fileURLToPath} from "node:url";
import test from "node:test";
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../../..");
const helper=path.join(repo,"native","target","release","firefly-workspace-restart.exe");
const invoke=(args,input)=>spawnSync(helper,args,{input,windowsHide:true,timeout:5000,maxBuffer:128*1024});
test("Windows pre-ready DPAPI protects migration proof and confirms the roundtrip without publishing old credential bytes",()=>{
 const original=randomBytes(32);
 const sealed=invoke(["migration","protect"],original);
 assert.equal(sealed.status,0,sealed.stderr.toString());
 assert.ok(sealed.stdout.length>original.length);
 assert.equal(sealed.stdout.includes(original),false);
 const reopened=invoke(["migration","unprotect"],sealed.stdout);
 assert.equal(reopened.status,0,reopened.stderr.toString());
 assert.deepEqual(reopened.stdout,original);
 const changed=Buffer.from(sealed.stdout);changed[changed.length-1]^=1;
 assert.notEqual(invoke(["migration","unprotect"],changed).status,0);
 assert.notEqual(invoke(["migration","verify-chromium-key"],sealed.stdout).status,0); // archive entropy is separate
 original.fill(0);reopened.stdout.fill(0);
});
test("legacy writer lock lives in the real parent process and never replaces an existing lock or targets another directory",t=>{
 const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"firefly-migration-native-")));
 const source=path.join(root,"Firefly-1.2.0"),other=path.join(root,"unrelated");fs.mkdirSync(source);fs.mkdirSync(other);
 const lockfile=path.join(source,"lockfile");
 t.after(()=>{assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));assert.match(path.basename(root),/^firefly-migration-native-/);if(!fs.existsSync(lockfile))fs.rmSync(root,{recursive:true});});
 fs.writeFileSync(lockfile,"old writer");
 assert.notEqual(invoke(["migration","lock",String(process.pid),source]).status,0);
 assert.equal(fs.readFileSync(lockfile,"utf8"),"old writer");
 assert.notEqual(invoke(["migration","lock",String(process.pid),other]).status,0);
 assert.deepEqual(fs.readdirSync(other),[]);
 fs.unlinkSync(lockfile);
 const childCode='const cp=require("node:child_process"),fs=require("node:fs");const [helper,source]=process.argv.slice(1);const r=cp.spawnSync(helper,["migration","lock",String(process.pid),source],{windowsHide:true});if(r.status!==0)process.exit(1);if(!fs.existsSync(require("node:path").join(source,"lockfile")))process.exit(2);const second=cp.spawnSync(helper,["migration","lock",String(process.pid),source],{windowsHide:true});if(second.status===0)process.exit(3);';
 const child=spawnSync(process.execPath,["-e",childCode,helper,source],{windowsHide:true,timeout:6000});
 assert.equal(child.status,0,child.stderr.toString());
 assert.equal(fs.existsSync(lockfile),false);
});

test("native migration claim rejects a contender and is reclaimed by Windows after an abnormal Main exit",()=>{
 const digest=randomBytes(32).toString("hex");
 const childCode='const cp=require("node:child_process");const [helper,digest]=process.argv.slice(1);const args=["migration","claim",digest,String(process.pid)];const first=cp.spawnSync(helper,args,{windowsHide:true});if(first.status!==0)process.exit(1);const contender=cp.spawnSync(helper,args,{windowsHide:true});if(contender.status===0)process.exit(2);process.exit(17);';
 const run=()=>spawnSync(process.execPath,["-e",childCode,helper,digest],{windowsHide:true,timeout:8000});
 assert.equal(run().status,17);
 assert.equal(run().status,17); // prior process exited without graceful cleanup.
});
