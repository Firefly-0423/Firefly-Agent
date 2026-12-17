import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';

const require=createRequire(import.meta.url);
const [storePath,mode,dbPath]=process.argv.slice(2);
if(!storePath||!path.isAbsolute(storePath)||!process.versions.electron)throw Error("P12_FIXTURE_REQUIRES_ELECTRON_NODE");
const {openSqliteTranscriptFixture}=require(storePath);
const user=(seq)=>({seq,id:"u"+seq,at:seq,kind:"user",turnId:"turn"+seq,revision:1,payload:{text:"synthetic-"+seq}});
const rows=[user(1),user(2),{seq:3,id:"a3",at:3,kind:"assistant",payload:{role:"assistant",content:"draft"}}];
const original=Buffer.from(rows.map(entry=>JSON.stringify(entry)).join("\n")+"\n"+'{"unfinished":');
const request={operation:"rewind-1",expectedHead:3,anchor:2,replacement:{...user(5),turnId:"turn2",revision:2}};
if(mode==="crash-import" || mode==="crash-rewind"){
 const db=openSqliteTranscriptFixture(new DatabaseSync(dbPath));
 const crash=(phase)=>{
  if(phase!=="after-pointer")return;
  console.log("READY_UNCOMMITTED");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
  throw Error("P12_CRASH_HARNESS_TIMEOUT");
 };
 if(mode==="crash-import")db.importLegacy("demo",original,crash);else db.rewind("demo",request,crash);
 throw Error("P12_FIXTURE_WRITE_DID_NOT_STOP");
}
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"p12-sqlite-crash-"));
const database=path.join(dir,"session.sqlite"),legacy=path.join(dir,"transcript.jsonl");
fs.writeFileSync(legacy,original);
async function crashAfterPointer(mode){
 const child=spawn(process.execPath,[process.argv[1],storePath,mode,database],{
  stdio:["ignore","pipe","pipe"],
  env:{...process.env,ELECTRON_RUN_AS_NODE:"1"},
 });
 const output=createInterface({input:child.stdout})[Symbol.asyncIterator]();
 child.stderr.resume();
 const closed=new Promise(resolve=>child.once("close",(code,signal)=>resolve({code,signal})));
 const timer=setTimeout(()=>child.kill(),5000);
 try{
  assert.equal((await output.next()).value,"READY_UNCOMMITTED");
  assert.equal(child.kill(),true);
  const exit=await closed;
  assert(exit.signal||exit.code!==0);
 }finally{
  clearTimeout(timer);
  if(child.exitCode===null&&child.signalCode===null)child.kill();
  await closed;
 }
}
try{
 await crashAfterPointer("crash-import");
 const initial=openSqliteTranscriptFixture(new DatabaseSync(database));
 assert.equal(initial.readActiveReducerInput("demo"),null);assert.deepEqual(initial.readPhysicalAudit("demo"),[]);
 assert.equal(initial.importLegacy("demo",fs.readFileSync(legacy)).status,"imported");
 initial.close();
 await crashAfterPointer("crash-rewind");
 const restarted=openSqliteTranscriptFixture(new DatabaseSync(database));
 assert.equal(restarted.readActiveReducerInput("demo")?.head,3);
 assert.deepEqual(restarted.readPhysicalAudit("demo").map(row=>row.seq),[1,2,3]);
 assert.equal(restarted.rewind("demo",request),5);
 assert.equal(restarted.rewind("demo",request),5);
 restarted.close();
 const terminal=openSqliteTranscriptFixture(new DatabaseSync(database));
 assert.deepEqual(terminal.readActiveReducerInput("demo")?.entries.map(row=>row.seq),[1,5]);
 assert.deepEqual(terminal.readPhysicalAudit("demo").map(row=>row.seq),[1,2,3,4,5]);
 terminal.close();
 assert.deepEqual(fs.readFileSync(legacy),original);
 console.log(JSON.stringify({status:"pass",electron:process.versions.electron,node:process.versions.node,
   sqlite:process.versions.sqlite,crashes:["import-after-pointer","rewind-after-pointer"],historyPreserved:true,legacyUnchanged:true}));
} finally {fs.rmSync(dir,{recursive:true,force:true})}
