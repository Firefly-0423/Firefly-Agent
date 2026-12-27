import { strict as assert } from "node:assert";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {randomUUID} from "node:crypto";
import { registerHooks } from "node:module";
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error.code==="ERR_MODULE_NOT_FOUND"&&specifier.startsWith("."))return next(specifier+".ts",context);throw error;}}});
const {createWorkspaceRestartRuntime, createWorkspaceRestartSnapshot, WORKSPACE_RESTART_MAX_BYTES}=await import("../../../../src/main/features/sessions/workspace-restart-record.ts");
function fixture() {
  const values=new Map(), calls=[];
  let bytes=null, transform=value=>Buffer.from(value);
  const io={
    get(slot){return values.get(slot)??null;},
    set(slot,value){calls.push(slot);values.set(slot,value);},
    remove(slot){values.delete(slot);},
    read(){return bytes;},write(value){bytes=transform(value);}
  };
  let epoch=randomUUID();
  return {io,calls,run(){const previous=epoch;epoch=randomUUID();return createWorkspaceRestartRuntime(io,{previous,current:epoch});},transform(fn){transform=fn;}};
}
test("the seal matches frozen original bytes, never an altered write-back",()=>{
  const f=fixture(), run=f.run();
  assert.deepEqual(run.consume(),[]);
  f.transform(bytes=>Buffer.from(bytes.toString().replace("original","modified")));
  assert.throws(()=>run.prepareSeal([{label:"original"}])(),/WORKSPACE_RESTART_WRITE_MISMATCH/);
  assert.deepEqual(f.calls,["active"]);assert.deepEqual(f.run().consume(),[]);
});
test("a normal bounded frozen snapshot restores once, and never from an unsealed boot",()=>{
  const f=fixture(), run=f.run();
  assert.deepEqual(run.consume(),[]);run.prepareSeal([{label:"original"}])();
  const next=f.run();
  assert.deepEqual(next.consume(),[{label:"original"}]);
  assert.throws(()=>next.consume(),/WORKSPACE_RESTART_STATE/);
  assert.deepEqual(f.run().consume(),[]);
});
test("unknown credential consumption fails closed before publishing any snapshot",()=>{
  const f=fixture(), run=f.run();
  run.consume();run.prepareSeal([{label:"original"}])();
  f.io.remove=()=>{};
  assert.throws(()=>f.run().consume(),/WORKSPACE_RESTART_CONSUME/);
});
test("a real oversized snapshot is rejected before materializing its contents",t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"firefly-workspace-bounded-")));
  const file=path.join(root,"workspace-restart.json");
  t.after(()=>{if(fs.existsSync(file))fs.unlinkSync(file);fs.rmdirSync(root);});
  fs.closeSync(fs.openSync(file,"wx"));fs.truncateSync(file,WORKSPACE_RESTART_MAX_BYTES+1);
  const disk=createWorkspaceRestartSnapshot(root);
  assert.throws(()=>disk.read(),/WORKSPACE_RESTART_BOUNDS/);
  fs.writeFileSync(file,"{}");assert.equal(disk.read().toString(),"{}");
});



test("failed snapshot replacement cleans only this attempt's exact temporary file",t=>{
 const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"firefly-workspace-bounded-")));
 const leaf=path.join(root,"workspace-restart.json");fs.mkdirSync(leaf);fs.writeFileSync(path.join(leaf,"untouched"),"old");
 const unrelated=path.join(root,"workspace-restart.json.unrelated.tmp");fs.writeFileSync(unrelated,"leave");
 t.after(()=>{assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));assert.match(path.basename(root),/^firefly-workspace-bounded-/);fs.rmSync(root,{recursive:true});});
 const disk=createWorkspaceRestartSnapshot(root);
 assert.throws(()=>disk.write(Buffer.from("{}")));
 assert.deepEqual(fs.readdirSync(root).sort(),["workspace-restart.json","workspace-restart.json.unrelated.tmp"]);
 assert.equal(fs.readFileSync(path.join(leaf,"untouched"),"utf8"),"old");
 assert.equal(fs.readFileSync(unrelated,"utf8"),"leave");
});
