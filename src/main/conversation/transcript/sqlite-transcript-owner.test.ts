import fs from "node:fs";
import {exactly} from "../../../shared/testing/error-code.test-support";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {afterEach, expect, it, vi} from "vitest";
import {ephemeralConversations} from "../../base/storage/ephemeral-conversations";
import {ConversationTranscriptStore} from "./conversation-transcript-store";
import {prepareTranscriptDispatch} from "./conversation-transcript-coordinator";
import {projectTranscriptRewindAnchor} from "./conversation-transcript-settlement";
import type {TranscriptAppendInput} from "./conversation-transcript-types";

const roots:string[]=[];
const owners:ReturnType<ConversationTranscriptStore["startSqliteOwner"]>[]=[];
function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"ff-cold-transcript-")); roots.push(root);
  const base=path.join(root,"session-events");
  const live=path.join(base,"active","events.sqlite");
  const source=path.join(root,"transcripts","s","transcript.jsonl");
  const start=(options:Partial<Parameters<ConversationTranscriptStore["startSqliteOwner"]>[0]>={})=>{
    const store=new ConversationTranscriptStore(root);
    const owner=store.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:root,...options});
    owners.push(owner);
    return {store,owner};
  };
  return {root,base,live,source,start};
}
afterEach(()=>{
  for(const owner of owners.splice(0))owner.close();
  for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});
});
const user=(id:string):TranscriptAppendInput=>({id,kind:"user",turnId:id,revision:1,payload:{text:id}});
const ids=async(store:ConversationTranscriptStore)=>(await store.read("s")).entries.map(e=>e.id);
function busy(operation:()=>unknown) {
  try {operation()}catch(error){expect(error).toMatchObject({code:"ERR_SQLITE_ERROR",errcode:5});return}
  throw Error("second connection unexpectedly wrote");
}

it("refuses a secondary process, unknown legacy profile ownership and live JSONL switching before touching disk",async()=>{
  const f=fixture();
  expect(()=>f.start({assertPrimary:()=>false})).toThrow(exactly("TRANSCRIPT_PRIMARY_REQUIRED"));
  expect(()=>f.start({legacyDataRoot:path.join(f.root,"old")})).toThrow(exactly("TRANSCRIPT_LEGACY_OWNERSHIP_REQUIRED"));
  expect(fs.readdirSync(f.root)).toEqual([]);
  const legacy=new ConversationTranscriptStore(f.root);
  await legacy.append("s",user("old"));
  expect(()=>legacy.startSqliteOwner({assertPrimary:()=>true,legacyDataRoot:f.root})).toThrow(exactly("TRANSCRIPT_OWNER_ALREADY_STARTED"));
  expect(fs.existsSync(f.live)).toBe(false);
});

it("holds an actual exclusive write lock before first append, rejects contention and releases it on close",async()=>{
  const f=fixture(),{owner,store}=f.start();
  const second=new DatabaseSync(f.live);
  try {
    busy(()=>second.exec("CREATE TABLE competitor(x)"));
    await store.append("s",user("only"));
    busy(()=>second.exec("BEGIN IMMEDIATE"));
    owner.close();
    second.exec("BEGIN IMMEDIATE; ROLLBACK");
    await expect(store.append("s",user("after"))).rejects.toThrow(exactly("TRANSCRIPT_OWNER_CLOSED"));
    expect(fs.existsSync(f.source)).toBe(false);
    second.exec("BEGIN IMMEDIATE");
    busy(()=>f.start());
    second.exec("ROLLBACK");
  } finally {second.close()}
  expect(await ids(f.start().store)).toEqual(["only"]);
});

it("imports the checkpoint and torn legacy tail without changing either source; the UI coordinator rewinds once and never dual-writes",async()=>{
  const f=fixture(),legacy=new ConversationTranscriptStore(f.root);
  await legacy.append("s",user("first")); await legacy.checkpoint("s");
  fs.appendFileSync(f.source,'{"seq":2,"id":"cut');
  const old=()=>[f.source,path.join(path.dirname(f.source),"snapshot.json")].map(file=>fs.readFileSync(file,"utf8"));
  const initial=old(),{store,owner}=f.start();
  const edited={store,session:{id:"s",messages:[{id:"first",at:12,role:"user" as const,content:"edited"},
      {id:"assistant",at:13,role:"model",content:"",answersUserMessageId:"first"}]} as never,assistantTurnId:"assistant",
    userTurnId:"first",runId:"run",rewind:{disposition:"replace_user" as const,anchorUserTurnId:"first"}};
  await prepareTranscriptDispatch(edited);await prepareTranscriptDispatch(edited);
  const history=await store.checkpoint("s");
  expect(history.entries.map(e=>e.kind)).toEqual(["user","backfill_boundary","turn_rewind"]);
  expect(projectTranscriptRewindAnchor(history.entries)).toEqual({seq:3,originSeq:1,turnId:"first",revision:2});
  const previous=await store.withDurableBatchReadLease("s",async(_,id)=>id);
  owner.close();
  const reopened=f.start();
  expect(await reopened.store.read("s")).toEqual(history);
  expect(await reopened.store.withDurableBatchReadLease("s",async(_,id)=>id)).toBe(previous);
  expect(old()).toEqual(initial);
  await reopened.store.deleteConversation("s");
  reopened.owner.close();
  const next=f.start();
  expect(await ids(next.store)).toEqual([]);
  await next.store.append("s",user("first"));
  expect(await next.store.withDurableBatchReadLease("s",async(_,id)=>id)).not.toBe(previous);
});

it("refuses corrupt committed input without publishing any partial owner",()=>{
  const f=fixture();fs.mkdirSync(path.dirname(f.source),{recursive:true});fs.writeFileSync(f.source,"not-json\n");
  expect(()=>f.start()).toThrow(exactly("SQLITE_TRANSCRIPT_IMPORT_INVALID"));
  expect(fs.existsSync(f.live)).toBe(false);
  expect(fs.readFileSync(f.source,"utf8")).toBe("not-json\n");
  expect(fs.readdirSync(f.base)).toEqual([]);
});

it("checks authority at commit and refuses replay after success, rejection and close",async()=>{
  const f=fixture(),{store,owner}=f.start();
  let allowed=true,withdraw=false;
  const calls:(()=>Promise<unknown>)[]=[];
  const check=vi.fn(()=>{if(!allowed)throw Error("REVOKED")});
  const guard={throughSeq:0,validate:async()=>{},checkCurrent:check,commit:async(write:()=>Promise<any>)=>{
    calls.push(write);if(withdraw)allowed=false;return write();
  }};
  await store.append("s",user("first"),guard);
  expect(check).toHaveBeenCalledTimes(1);
  await expect(calls[0]()).rejects.toThrow(exactly("TRANSCRIPT_WRITE_TICKET_DENIED"));
  withdraw=true;
  await expect(store.append("s",user("next"),{...guard,throughSeq:1})).rejects.toThrow(exactly("REVOKED"));
  allowed=true;
  await expect(calls[1]()).rejects.toThrow(exactly("TRANSCRIPT_WRITE_TICKET_DENIED"));
  owner.close();
  await expect(calls[0]()).rejects.toThrow(exactly("TRANSCRIPT_WRITE_TICKET_DENIED"));
  expect(await ids(f.start().store)).toEqual(["first"]);
});

it("temporary chats use memory exclusively, deletion never reimports archived data",async()=>{
  const f=fixture(),{store,owner}=f.start();ephemeralConversations.mark("temporary-session");
  try{
    await store.append("temporary-session",user("session-canary"));
    expect((await store.checkpoint("temporary-session")).entries.map(e=>e.id)).toEqual(["session-canary"]);
    await expect(store.withDurableBatchReadLease("temporary-session",async()=>{})).rejects.toThrow(exactly("TRANSCRIPT_BATCH_DURABLE_REQUIRED"));
    owner.close();
    expect(fs.readFileSync(f.live).includes("session-canary")).toBe(false);
    expect(fs.existsSync(path.join(f.root,"transcripts"))).toBe(false);
  }finally{ephemeralConversations.release("temporary-session")}
});

async function backupPair() {
  const f=fixture(),one=f.start();await one.store.append("s",user("original"));one.owner.close();
  const saved=fs.readFileSync(f.live);
  const two=f.start();await two.store.append("s",user("newer"));
  return {...f,...two,saved};
}
it("retires an original SQLite history lifecycle before append, rewind, delete and observer release",async()=>{
  const f=fixture(),{store,owner}=f.start();await store.append("s",user("original"));
  let observed:(()=>boolean)|undefined;
  const release=store.observeMutations("s",async()=>{expect(observed?.()).toBe(false);});
  let witness=store.captureHistoryOriginLifecycle("s")!;expect(witness.current()).toBe(true);
  await store.read("s");await store.checkpoint("s");expect(witness.current()).toBe(true);
  observed=witness.current;await store.append("s",user("another"));expect(witness.current()).toBe(false);
  witness=store.captureHistoryOriginLifecycle("s")!;expect(witness.current()).toBe(true);
  const edited={store,session:{id:"s",messages:[{id:"original",at:12,role:"user" as const,content:"edited"},{id:"assistant",at:13,role:"model",content:"",answersUserMessageId:"original"}]} as never,assistantTurnId:"assistant",userTurnId:"original",runId:"run",rewind:{disposition:"replace_user" as const,anchorUserTurnId:"original"}};
  observed=witness.current;await prepareTranscriptDispatch(edited);expect(witness.current()).toBe(false);
  witness=store.captureHistoryOriginLifecycle("s")!;expect(witness.current()).toBe(true);observed=witness.current;
  await store.deleteConversation("s");expect(witness.current()).toBe(false);release();
  await store.append("s",user("fresh"));const releaseAgain=store.observeMutations("s",async()=>{});
  const fresh=store.captureHistoryOriginLifecycle("s")!;expect(fresh.current()).toBe(true);releaseAgain();expect(fresh.current()).toBe(false);
  const releaseThird=store.observeMutations("s",async()=>{}),beforeClose=store.captureHistoryOriginLifecycle("s")!;
  expect(beforeClose.current()).toBe(true);owner.close();expect(beforeClose.current()).toBe(false);releaseThird();
});
it("retires all original SQLite history lifecycle witnesses on actual staged restore",async()=>{
  const f=await backupPair();const release=f.store.observeMutations("s",async()=>{});
  const old=f.store.captureHistoryOriginLifecycle("s")!;expect(old.current()).toBe(true);
  f.owner.stageRestore(f.saved);expect(old.current()).toBe(false);expect(f.store.captureHistoryOriginLifecycle("s")).toBeUndefined();
  f.owner.close();release();const next=f.start(),newRelease=next.store.observeMutations("s",async()=>{});
  const restored=next.store.captureHistoryOriginLifecycle("s")!;expect(restored.current()).toBe(true);expect(restored.incarnation).not.toBe(old.incarnation);expect(old.current()).toBe(false);
  next.owner.close();expect(restored.current()).toBe(false);newRelease();
});
it("stages a validated database but only replaces after a cold primary startup",async()=>{
  const f=await backupPair();
  expect(()=>f.owner.stageRestore(Buffer.from("broken"))).toThrow(exactly("TRANSCRIPT_RESTORE_INVALID"));
  const foreign=fixture(),other=foreign.start();other.owner.close();
  expect(()=>f.owner.stageRestore(fs.readFileSync(foreign.live))).toThrow(exactly("TRANSCRIPT_RESTORE_INVALID"));
  f.owner.stageRestore(f.saved);
  expect(await ids(f.store)).toEqual(["original","newer"]);
  await expect(f.store.append("s",user("late"))).rejects.toThrow(exactly("TRANSCRIPT_RESTORE_PENDING"));
  f.owner.close();
  expect(()=>f.start({assertPrimary:()=>false})).toThrow(exactly("TRANSCRIPT_PRIMARY_REQUIRED"));
  const restored=f.start();
  expect(await ids(restored.store)).toEqual(["original"]);
  await restored.store.append("s",user("restored"));
  restored.owner.close();
  expect(await ids(f.start().store)).toEqual(["original","restored"]);
});
it.each(["before-backup","after-backup","after-publish","after-open"] as const)("recovers the previous database when failure occurs %s",async phase=>{
  const f=await backupPair();f.owner.stageRestore(f.saved);f.owner.close();
  expect(()=>f.start({onRestoreStep:step=>{if(step===phase)throw Error("INTERRUPTED")}})).toThrow(exactly("INTERRUPTED"));
  expect(await ids(f.start().store)).toEqual(["original","newer"]);
});
it("detects a changed staged file before replacing the live generation",async()=>{
  const f=await backupPair();f.owner.stageRestore(f.saved);f.owner.close();
  const old=fs.readFileSync(f.live);
  const pending=fs.readdirSync(f.base).find(leaf=>leaf.startsWith("stage-"))!;
  fs.appendFileSync(path.join(f.base,pending,"events.sqlite"),"x");
  expect(()=>f.start()).toThrow(exactly("TRANSCRIPT_RESTORE_INVALID"));
  expect(fs.readFileSync(f.live)).toEqual(old);
  expect(await ids(f.start().store)).toEqual(["original","newer"]);
});

it("prevents a second owner or legacy store from taking a live or restored root",async()=>{
  const f=await backupPair(),legacy=new ConversationTranscriptStore(f.root);
  f.owner.stageRestore(f.saved);
  expect(()=>f.start()).toThrow(exactly("TRANSCRIPT_OWNER_ALREADY_STARTED"));
  await expect(legacy.append("s",user("late-legacy"))).rejects.toThrow(exactly("TRANSCRIPT_SQLITE_REQUIRED"));
  expect(fs.existsSync(f.source)).toBe(false);
  f.owner.close();
  await expect(legacy.append("s",user("late-legacy"))).rejects.toThrow(exactly("TRANSCRIPT_SQLITE_REQUIRED"));
  expect(await ids(f.start().store)).toEqual(["original"]);
});

it("refuses changed JSONL from a subsequent run of the old client instead of silently ignoring it",async()=>{
  const f=fixture(),legacy=new ConversationTranscriptStore(f.root);
  await legacy.append("s",user("legacy"));
  const db=f.start();await db.store.append("s",user("sqlite"));db.owner.close();
  fs.appendFileSync(f.source,'{"seq":2}\n');
  expect(()=>f.start()).toThrow(exactly("TRANSCRIPT_LEGACY_CHANGED"));
});

it("does not reuse an attempted write even if grant validation throws inside commit",async()=>{
  const f=fixture(),{store}=f.start();
  let allowed=false;
  const guard={throughSeq:0,validate:async()=>{},checkCurrent:()=>{if(!allowed)throw Error("REVOKED")},
    commit:async(write:()=>Promise<any>)=>{
      await expect(write()).rejects.toThrow(exactly("REVOKED"));
      allowed=true;return write();
    }};
  await expect(store.append("s",user("never"),guard)).rejects.toThrow(exactly("TRANSCRIPT_WRITE_TICKET_DENIED"));
  expect(await ids(store)).toEqual([]);
});

it("invalidates a queued operation before its commit after an accepted cold restore request",async()=>{
  const f=await backupPair();
  let enter!:()=>void,release!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve}),held=new Promise<void>(resolve=>{release=resolve});
  const guard={throughSeq:2,validate:async()=>{enter();await held},commit:async(write:()=>Promise<any>)=>write()};
  const result=f.store.append("s",user("late"),guard);
  await entered;
  f.store.stageSqliteRestore(f.saved);
  release();
  await expect(result).rejects.toThrow(exactly("TRANSCRIPT_RESTORE_PENDING"));
  f.owner.close();
  expect(await ids(f.start().store)).toEqual(["original"]);
});

async function archivedPair() {
  const f=fixture(), legacy=new ConversationTranscriptStore(f.root);
  await legacy.append("s",user("archived"));
  await legacy.checkpoint("s");
  await legacy.append("other",user("unrelated"));
  const snapshot=path.join(path.dirname(f.source),"snapshot.json");
  return {...f,snapshot,saved:fs.readFileSync(f.source),...f.start()};
}

it("completes an interrupted archive delete after a locked leaf without bricking other sessions",async()=>{
  const f=await archivedPair(), unlink=fs.unlinkSync;
  const busy=vi.spyOn(fs,"unlinkSync").mockImplementation(file=>{
    if(file===f.source)throw Object.assign(Error("fixture locked"),{code:"EBUSY"});
    unlink(file);
  });
  const warnings=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    await expect(f.store.deleteConversation("s")).rejects.toThrow(exactly("TRANSCRIPT_LEGACY_CLEANUP_PENDING"));
    expect(await ids(f.store)).toEqual([]);
    expect(fs.readFileSync(f.source)).toEqual(f.saved);
    f.owner.close();
    const held=f.start();
    expect(await ids(held.store)).toEqual([]);
    await expect(held.store.append("s",user("not-yet"))).rejects.toThrow(exactly("TRANSCRIPT_LEGACY_CLEANUP_PENDING"));
    await held.store.append("other",user("still-writable"));
    expect((await held.store.read("other")).entries.map(e=>e.id)).toEqual(["unrelated","still-writable"]);
    expect(fs.readFileSync(f.source)).toEqual(f.saved);
    expect(warnings).toHaveBeenCalledWith("[TranscriptOwner] TRANSCRIPT_LEGACY_CLEANUP_PENDING");
    held.owner.close();
  } finally { busy.mockRestore(); warnings.mockRestore(); }
  const reopened=f.start();
  expect(await ids(reopened.store)).toEqual([]);
  expect(fs.existsSync(path.dirname(f.source))).toBe(false);
  expect((await reopened.store.read("other")).entries.map(e=>e.id)).toEqual(["unrelated","still-writable"]);
  await reopened.store.append("s",user("new-incarnation"));
  expect(fs.existsSync(f.source)).toBe(false);
  reopened.owner.close();
  expect(await ids(f.start().store)).toEqual(["new-incarnation"]);
});

it("retries an interrupted cleanup after a verified leaf is already absent",async()=>{
  const f=await archivedPair(), unlink=fs.unlinkSync;
  const interrupt=vi.spyOn(fs,"unlinkSync").mockImplementation(file=>{
    if(file===f.snapshot)throw Object.assign(Error("fixture interrupted"),{code:"EIO"});
    unlink(file);
  });
  try {
    await expect(f.store.deleteConversation("s")).rejects.toThrow(exactly("TRANSCRIPT_LEGACY_CLEANUP_PENDING"));
    expect(fs.existsSync(f.source)).toBe(false);
    expect(fs.existsSync(f.snapshot)).toBe(true);
    f.owner.close();
  } finally { interrupt.mockRestore(); }
  expect(await ids(f.start().store)).toEqual([]);
  expect(fs.existsSync(f.snapshot)).toBe(false);
});

it.each(["edited","reappeared","identity-replaced"] as const)("preserves %s archived data and never resurrects or overwrites it",async mode=>{
  const f=await archivedPair(), unlink=fs.unlinkSync;
  const busy=vi.spyOn(fs,"unlinkSync").mockImplementation(file=>{
    if(file===f.source)throw Object.assign(Error("fixture locked"),{code:"EBUSY"});
    unlink(file);
  });
  try {
    if(mode==="reappeared")busy.mockRestore();
    if(mode==="reappeared")await f.store.deleteConversation("s");
    else await expect(f.store.deleteConversation("s")).rejects.toThrow(exactly("TRANSCRIPT_LEGACY_CLEANUP_PENDING"));
  } finally { busy.mockRestore(); }
  f.owner.close();
  if(mode==="reappeared")fs.mkdirSync(path.dirname(f.source));
  if(mode==="identity-replaced")fs.renameSync(f.source,path.join(f.root,"original-archive"));
  fs.writeFileSync(f.source,mode==="edited"?Buffer.concat([f.saved,Buffer.from("edited\n")]):f.saved);
  const changed=fs.readFileSync(f.source), warning=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    const reopened=f.start();
    expect(await ids(reopened.store)).toEqual([]);
    expect((await reopened.store.read("other")).entries.map(e=>e.id)).toEqual(["unrelated"]);
    await expect(reopened.store.append("s",user("must-not-write"))).rejects.toThrow(exactly("TRANSCRIPT_LEGACY_CLEANUP_CONFLICT"));
    await expect(reopened.store.deleteConversation("s")).rejects.toThrow(exactly("TRANSCRIPT_LEGACY_CLEANUP_CONFLICT"));
    expect(fs.readFileSync(f.source)).toEqual(changed);
  } finally { warning.mockRestore(); }
});

it.each(["directory","leaf"] as const)("refuses missing %s after a candidate shuts down and an older client changes the archive",async mode=>{
  const f=await archivedPair();f.owner.close();
  if(mode==="directory")fs.renameSync(path.dirname(f.source),path.join(f.root,"offline-deletion"));
  else fs.unlinkSync(f.source);
  expect(()=>f.start()).toThrow(exactly("TRANSCRIPT_LEGACY_CHANGED"));
  expect(fs.existsSync(f.source)).toBe(false);
});

it("will not restore a backup that predates an explicit deletion",async()=>{
  const f=await backupPair();
  await f.store.deleteConversation("s");
  expect(()=>f.store.stageSqliteRestore(f.saved)).toThrow(exactly("TRANSCRIPT_RESTORE_INVALID"));
  expect(await ids(f.store)).toEqual([]);
  f.owner.close();
  expect(await ids(f.start().store)).toEqual([]);
});

it("preserves an unrecognized file in the archive directory without deleting the recognized ones",async()=>{
  const f=await archivedPair(), unrelated=path.join(path.dirname(f.source),"unrecognized");
  fs.writeFileSync(unrelated,"extra synthetic data");
  await expect(f.store.deleteConversation("s")).rejects.toThrow(exactly("TRANSCRIPT_LEGACY_CLEANUP_CONFLICT"));
  expect(await ids(f.store)).toEqual([]);
  expect(fs.readFileSync(f.source)).toEqual(f.saved);
  expect(fs.readFileSync(unrelated,"utf8")).toBe("extra synthetic data");
  f.owner.close();
  const warns=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    const next=f.start();
    expect(await ids(next.store)).toEqual([]);
    expect((await next.store.read("other")).entries.map(e=>e.id)).toEqual(["unrelated"]);
    expect(warns).toHaveBeenCalledWith("[TranscriptOwner] TRANSCRIPT_LEGACY_CLEANUP_CONFLICT");
  } finally { warns.mockRestore(); }
});

it("does not clean archives before a pending cold restore commits",async()=>{
  const f=await archivedPair(), unlink=fs.unlinkSync;
  const busy=vi.spyOn(fs,"unlinkSync").mockImplementation(file=>{
    if(file===f.source)throw Object.assign(Error("fixture locked"),{code:"EBUSY"});
    unlink(file);
  });
  const warnings=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    await expect(f.store.deleteConversation("s")).rejects.toThrow(exactly("TRANSCRIPT_LEGACY_CLEANUP_PENDING"));
    f.owner.close();
    const backup=fs.readFileSync(f.live), reopened=f.start();
    await reopened.store.append("other",user("latest"));
    reopened.owner.stageRestore(backup);
    reopened.owner.close();
  } finally { busy.mockRestore(); warnings.mockRestore(); }
  expect(()=>f.start({onRestoreStep:step=>{
    if (step==="after-open") throw Error("INTERRUPTED");
  }})).toThrow(exactly("INTERRUPTED"));
  expect(fs.readFileSync(f.source)).toEqual(f.saved);
  const resumed=f.start();
  expect(await ids(resumed.store)).toEqual([]);
  expect((await resumed.store.read("other")).entries.map(e=>e.id)).toEqual(["unrelated","latest"]);
  expect(fs.existsSync(f.source)).toBe(false);
});
