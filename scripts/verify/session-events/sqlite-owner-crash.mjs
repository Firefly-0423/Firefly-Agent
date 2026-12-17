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
function pause(step) {
  console.log("PAUSED_AT_"+step);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);
  throw Error("P12_INTERRUPT_TIMEOUT");
}
if (childRoot) {
  owned(childRoot);
  if (killAt.startsWith("delete-")) {
    const current=start(childRoot), unlink=fs.unlinkSync, rmdir=fs.rmdirSync;
    const archive=path.join(childRoot,"transcripts","demo");
    const stopLeaf=killAt==="delete-first-unlink"?"transcript.jsonl":"snapshot.json";
    fs.unlinkSync=(file,...args)=>{
      if (killAt!=="delete-after-rmdir" && file===path.join(archive,stopLeaf)) pause(killAt);
      unlink(file,...args);
    };
    fs.rmdirSync=(dir,...args)=>{
      rmdir(dir,...args);
      if (killAt==="delete-after-rmdir" && dir===archive) pause(killAt);
    };
    try { await current.store.deleteConversation("demo"); }
    finally { fs.unlinkSync=unlink; fs.rmdirSync=rmdir; current.owner.close(); }
  } else start(childRoot,step=>{ if (step===killAt) pause(step); });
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
for (const step of ["delete-first-unlink","delete-second-unlink","delete-after-rmdir"]) {
  const root=fs.mkdtempSync(path.join(temporary,"ff-p12-cold-"));
  try {
    const legacy=new ConversationTranscriptStore(root);
    await legacy.append("demo",user("to-be-deleted"));
    await legacy.checkpoint("demo");
    await legacy.append("other",user("retained"));
    const oldOther=path.join(root,"transcripts","other","transcript.jsonl");
    const expected=fs.readFileSync(oldOther);
    const initial=start(root);
    initial.owner.close();
    await kill(root,step);
    const resumed=start(root);
    try {
      assert.deepEqual((await resumed.store.read("demo")).entries,[]);
      assert.deepEqual((await resumed.store.read("other")).entries.map(row=>row.id),["retained"]);
      assert.equal(fs.existsSync(path.join(root,"transcripts","demo")),false);
      await resumed.store.append("other",user("new"));
    } finally { resumed.owner.close(); }
    const reopened=start(root);
    try {
      assert.deepEqual((await reopened.store.read("demo")).entries,[]);
      assert.deepEqual((await reopened.store.read("other")).entries.map(row=>row.id),["retained","new"]);
      assert.deepEqual(fs.readFileSync(oldOther),expected);
    } finally { reopened.owner.close(); }
    console.log(JSON.stringify({step,deleteRetained:true,oldSourceRemoved:true,unrelatedHistoryRetained:true,legacyWrites:0}));
  } finally {
    owned(root);
    fs.rmSync(root,{recursive:true,force:true});
  }
}

if (process.platform === "win32") {
  const root=fs.mkdtempSync(path.join(temporary,"ff-p12-cold-"));
  try {
    const legacy=new ConversationTranscriptStore(root);
    await legacy.append("demo",user("locked-archive"));
    await legacy.append("other",user("retained"));
    const archive=path.join(root,"transcripts","demo","transcript.jsonl");
    const original=fs.readFileSync(archive);
    const locker=spawn(path.join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe"),
      ["-NoLogo","-NoProfile","-NonInteractive","-Command",[
        "$ErrorActionPreference='Stop'",
        "$stream=[IO.File]::Open($env:FF_P12_LOCK_TEST_LEAF,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)",
        "try { [Console]::WriteLine('READY'); [Console]::ReadLine() | Out-Null } finally { $stream.Dispose() }",
      ].join("; ")],{
        windowsHide:true, stdio:["pipe","pipe","inherit"], env:{...process.env,FF_P12_LOCK_TEST_LEAF:archive},
      });
    const released=new Promise((resolve,reject)=>{
      locker.once("close",resolve);
      locker.once("error",reject);
    });
    try {
      const ready=createInterface({input:locker.stdout})[Symbol.asyncIterator]();
      const timeout=setTimeout(()=>locker.kill(),10000);
      try { assert.equal((await ready.next()).value,"READY"); }
      finally { clearTimeout(timeout); }
      const first=start(root);
      try {
        await assert.rejects(first.store.deleteConversation("demo"),{message:"TRANSCRIPT_LEGACY_CLEANUP_PENDING"});
        assert.deepEqual((await first.store.read("demo")).entries,[]);
        assert.deepEqual(fs.readFileSync(archive),original);
      } finally { first.owner.close(); }
      const held=start(root);
      try {
        assert.deepEqual((await held.store.read("demo")).entries,[]);
        await held.store.append("other",user("written-while-locked"));
      } finally { held.owner.close(); }
    } finally {
      if (locker.exitCode===null && locker.signalCode===null) locker.stdin.end("\n");
      assert.equal(await released,0);
    }
    const final=start(root);
    try {
      assert.equal(fs.existsSync(archive),false);
      assert.deepEqual((await final.store.read("demo")).entries,[]);
      assert.deepEqual((await final.store.read("other")).entries.map(row=>row.id),["retained","written-while-locked"]);
    } finally { final.owner.close(); }
    console.log(JSON.stringify({step:"win32-sharing-lock",deleteRetained:true,retryOnNextColdStart:true,unrelatedHistoryRetained:true}));
  } finally {
    owned(root);
    fs.rmSync(root,{recursive:true,force:true});
  }
}
console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node,sqlite:process.versions.sqlite}));
