// Real cold-restore process deaths using packaged Electron's Node ABI and emitted Main.
// This is not a two-installed-version test. Every child only opens its own temporary profile.
import assert from "node:assert/strict";
import fs from "node:fs";
import {spawn} from "node:child_process";
import {createRequire} from "node:module";
import os from "node:os";
import path from "node:path";
import {createInterface} from "node:readline";

const [modulePath,childRoot,killAt] = process.argv.slice(2);
if (!process.versions.electron || !path.isAbsolute(modulePath)) throw Error("P12_ELECTRON_RUN_AS_NODE_REQUIRED");
const {ConversationTranscriptStore} = createRequire(import.meta.url)(modulePath);
const start = (root,onRestoreStep) => {
  const store=new ConversationTranscriptStore(root);
  const owner=store.startSqliteOwner({legacyDataRoot:root,assertPrimary:()=>true,onRestoreStep});
  return {store,owner};
};
const temporary=fs.realpathSync.native(os.tmpdir());
function owned(root) {
  assert.equal(path.dirname(root),temporary);
  assert.match(path.basename(root),/^ff-p12-cold-[a-zA-Z0-9]{6}$/);
  assert.equal(fs.realpathSync.native(root),root);
}
if (childRoot) {
  owned(childRoot);
  start(childRoot,step=>{
    if (step!==killAt) return;
    console.log("PAUSED_AT_"+step);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);
    throw Error("P12_INTERRUPT_TIMEOUT");
  });
  throw Error("P12_NOT_INTERRUPTED");
}

async function kill(root,step) {
  const child=spawn(process.execPath,[process.argv[1],modulePath,root,step],{
    windowsHide:true,stdio:["ignore","pipe","pipe"],env:{...process.env,ELECTRON_RUN_AS_NODE:"1"},
  });
  const output=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  child.stderr.pipe(process.stderr);
  const closed=new Promise((resolve,reject)=>{
    child.once("close",(code,signal)=>resolve({code,signal}));
    child.once("error",reject);
  });
  const deadline=setTimeout(()=>child.kill(),10000);
  try {
    assert.equal((await output.next()).value,"PAUSED_AT_"+step);
    assert.equal(child.kill(),true);
    const exit=await closed;
    assert.ok(exit.signal || exit.code!==0);
  } finally {
    clearTimeout(deadline);
    if (child.exitCode===null && child.signalCode===null) child.kill();
    await closed;
  }
}
const user=id=>({id,kind:"user",turnId:id,revision:1,payload:{text:id}});
for (const step of ["before-backup","after-backup","after-publish","after-open"]) {
  const root=fs.mkdtempSync(path.join(temporary,"ff-p12-cold-"));
  try {
    const file=path.join(root,"session-events","active","events.sqlite");
    const v1=start(root);
    try { await v1.store.append("demo",user("older")); } finally { v1.owner.close(); }
    const backup=fs.readFileSync(file);
    const v2=start(root);
    try {
      await v2.store.append("demo",user("latest"));
      v2.owner.stageRestore(backup);
    } finally { v2.owner.close(); }
    await kill(root,step);
    const recovered=start(root);
    try {
      assert.deepEqual((await recovered.store.read("demo")).entries.map(row=>row.id),["older","latest"]);
      await recovered.store.append("demo",user("after-recovery"));
    } finally { recovered.owner.close(); }
    const reopened=start(root);
    try {
      assert.deepEqual((await reopened.store.read("demo")).entries.map(row=>row.id),["older","latest","after-recovery"]);
      assert.equal(fs.existsSync(path.join(root,"transcripts")),false);
    } finally { reopened.owner.close(); }
    console.log(JSON.stringify({step,previousRecovered:true,restartVerified:true,legacyWrites:0}));
  } finally {
    owned(root);
    fs.rmSync(root,{recursive:true,force:true});
  }
}
console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node,sqlite:process.versions.sqlite}));
