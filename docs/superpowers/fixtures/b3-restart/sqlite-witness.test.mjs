import { strict as assert } from "node:assert";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { registerHooks, createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const ts=createRequire(import.meta.url)("typescript");
registerHooks({resolve(specifier,context,next){try{return next(specifier,context);}catch(error){if(error.code==="ERR_MODULE_NOT_FOUND"&&specifier.startsWith("."))return next(specifier+".ts",context);throw error;}},load(url,context,next){if(url.startsWith("file:")&&url.endsWith(".ts"))return {format:"module",source:ts.transpileModule(fs.readFileSync(fileURLToPath(url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.ESNext}}).outputText,shortCircuit:true};return next(url,context);}});
const {ConversationTranscriptStore}=await import("../../../../src/main/conversation/transcript/conversation-transcript-store.ts");
test("workspace selection creates a real empty SQLite session, survives process owner reopen, then delete permanently rotates its generation",async t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"firefly-workspace-sqlite-")));
  let active;
  function start(){
    const store=new ConversationTranscriptStore(root);
    active=store.startSqliteOwner({legacyDataRoot:root,assertPrimary:()=>true});
    return store;
  }
  t.after(()=>{active?.close();assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));assert.match(path.basename(root),/^firefly-workspace-sqlite-/);fs.rmSync(root,{recursive:true});});
  let store=start();
  assert.equal(store.workspaceSessionIncarnation("empty",false),undefined);
  const witness=store.workspaceSessionIncarnation("empty",true);
  assert.match(witness,/^[a-f0-9]{64}$/);assert.equal(store.workspaceSessionIncarnation("empty",true),witness);
  assert.deepEqual((await store.read("empty")).entries,[]);
  active.close();store=start();
  assert.equal(store.workspaceSessionIncarnation("empty",false),witness);
  await store.append("empty",{id:"message",kind:"user",turnId:"message",revision:1,payload:{text:"message"}});
  assert.equal(store.workspaceSessionIncarnation("empty",false),witness);
  await store.deleteConversation("empty");
  assert.equal(store.workspaceSessionIncarnation("empty",false),undefined);
  assert.notEqual(store.workspaceSessionIncarnation("empty",true),witness);
});
test("restoration never invents a missing identity or uses an already retiring SQLite owner",t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"firefly-workspace-sqlite-")));
  const store=new ConversationTranscriptStore(root);
  const handle=store.startSqliteOwner({legacyDataRoot:root,assertPrimary:()=>true});
  t.after(()=>{handle.close();assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));assert.match(path.basename(root),/^firefly-workspace-sqlite-/);fs.rmSync(root,{recursive:true});});
  assert.equal(store.workspaceSessionIncarnation("not-present",false),undefined);
  assert.equal(store.historyOriginIncarnation("not-present"),undefined);
  assert.ok(store.workspaceSessionIncarnation("id",true));handle.close();
  assert.equal(store.workspaceSessionIncarnation("id",false),undefined);
  assert.equal(store.workspaceSessionIncarnation("id",true),undefined);
});


test("a sealed workspace is rejected after an intervening ordinary SQLite startup even when the session itself is unchanged",async t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"firefly-workspace-sqlite-")));
  let active;
  const values=new Map();
  let bytes;
  const io={get:key=>values.get(key)??null,set:(key,value)=>values.set(key,value),remove:key=>values.delete(key),read:()=>bytes,write:value=>{bytes=Buffer.from(value)}};
  const {createWorkspaceRestartRuntime}=await import("../../../../src/main/features/sessions/workspace-restart-record.ts");
  function start(){
    const store=new ConversationTranscriptStore(root);
    active=store.startSqliteOwner({legacyDataRoot:root,assertPrimary:()=>true});
    return store;
  }
  t.after(()=>{active?.close();assert.equal(path.dirname(fs.realpathSync.native(root)),fs.realpathSync.native(os.tmpdir()));assert.match(path.basename(root),/^firefly-workspace-sqlite-/);fs.rmSync(root,{recursive:true});});
  let store=start();
  const witness=store.workspaceSessionIncarnation("unchanged",true);
  const first=createWorkspaceRestartRuntime(io,store.workspaceRestartEpoch?.());
  first.consume();first.prepareSeal([{id:"unchanged"}])();
  active.close();store=start();
  const next=createWorkspaceRestartRuntime(io,store.workspaceRestartEpoch?.());
  assert.deepEqual(next.consume(),[{id:"unchanged"}]);
  next.prepareSeal([{id:"unchanged"}])();
  active.close();store=start(); // previous/unparticipating application rotates actual SQLite epoch.
  assert.equal(store.workspaceSessionIncarnation("unchanged",false),witness);
  active.close();store=start();
  assert.equal(store.workspaceSessionIncarnation("unchanged",false),witness);
  const later=createWorkspaceRestartRuntime(io,store.workspaceRestartEpoch?.());
  assert.deepEqual(later.consume(),[]);
  assert.equal(io.get("seal"),null);
  assert.ok(store.workspaceRestartEpoch());
  active.close();
  assert.equal(store.workspaceRestartEpoch(),undefined);
});
