import type { ChatSession } from "../../../shared/chat-types";
import { ConversationTranscriptStore } from "./conversation-transcript-store";
import { prepareTranscriptDispatch } from "./conversation-transcript-coordinator";
import {afterEach,expect,it} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {openSqliteTranscriptFixture} from "./sqlite-transcript-fixture";
import {projectTranscriptRewindAnchor} from "./conversation-transcript-settlement";
import type {TranscriptEntry} from "./conversation-transcript-types";

const pathList:string[]=[];
const fixture=()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"p12-sqlite-test-"));pathList.push(root);
  return {legacy:path.join(root,"transcript.jsonl"),db:path.join(root,"session.sqlite")};
};
afterEach(()=>{for(const root of pathList.splice(0)) fs.rmSync(root,{recursive:true,force:true})});
const user=(seq:number):TranscriptEntry=>({seq,id:"u"+seq,at:seq,kind:"user",turnId:"turn"+seq,revision:1,payload:{text:"synthetic-"+seq}});
const replacement=():Extract<TranscriptEntry,{kind:"user"}>=>({...user(7) as Extract<TranscriptEntry,{kind:"user"}>, turnId:"turn3",revision:2});
const assistant=(seq:number):TranscriptEntry=>({seq,id:"a"+seq,at:seq,kind:"assistant",turnId:"a-turn"+seq,payload:{role:"assistant",content:"draft"}});
const interrupted=(seq:number):TranscriptEntry=>({seq,id:"stop"+seq,at:seq,kind:"interruption",payload:{reason:"user_cancel"}});
const raw=(...rows:TranscriptEntry[])=>Buffer.from(rows.map(row=>JSON.stringify(row)).join("\r\n")+"\r\n");

it("imports legacy exactly once, preserves the source and isolates only an unfinished final line",()=>{
  const f=fixture(),original=Buffer.concat([raw(user(1),assistant(2)),Buffer.from('{"seq":3,"payload":{"text":"secret-canary')]);
  fs.writeFileSync(f.legacy,original);
  const run=()=>openSqliteTranscriptFixture(new DatabaseSync(f.db));
  const first=run();
  try {
    const result=first.importLegacy("s1",fs.readFileSync(f.legacy));
    expect(result).toEqual({status:"imported",rows:2,diagnostic:{code:"SQLITE_TRANSCRIPT_TORN_TAIL",line:3}});
    expect(JSON.stringify(result)).not.toContain("secret-canary");
    expect(first.readActiveReducerInput("s1").entries).toEqual([user(1),assistant(2)]);
  } finally { first.close(); }
  const reopened=run();
  try {
    expect(reopened.importLegacy("s1",fs.readFileSync(f.legacy)).status).toBe("already-imported");
    expect(()=>reopened.importLegacy("s1",raw(user(1)))).toThrow("SQLITE_TRANSCRIPT_IMPORT_CHANGED");
    expect(reopened.readActiveReducerInput("s1").entries).toHaveLength(2);
    expect(fs.readFileSync(f.legacy)).toEqual(original);
  } finally {reopened.close()}
});

it("quarantines complete EOF without LF; rejects middle, complete invalid, and line-terminated damage atomically",()=>{
  const db=openSqliteTranscriptFixture(new DatabaseSync(":memory:"));
  try {
    const valid=Buffer.from(JSON.stringify(user(1)));
    expect(db.importLegacy("valid",valid)).toEqual({status:"imported",rows:0,diagnostic:{code:"SQLITE_TRANSCRIPT_UNCOMMITTED_TAIL",line:1}});
    for(const [i,bytes] of [
      Buffer.concat([raw(user(1)),Buffer.from('{"x":'),Buffer.from("\n"),raw(assistant(2))]),
      Buffer.concat([raw(user(1)),Buffer.from('{"x":\n')]),
      Buffer.concat([raw(user(1)),Buffer.from('{NOT_VALID_EOF_CANARY')]),
      Buffer.concat([raw(user(1)),Buffer.from('{"seq":2,"id":2}')]),
      Buffer.concat([raw(user(1)),Buffer.from([0xff])]),
      Buffer.concat([raw(user(1)),Buffer.from('{"payload":'),Buffer.from([0xe4,0xb8])]),
      Buffer.concat([raw(user(1)),raw(assistant(3))]),
    ].entries()){
      expect(()=>db.importLegacy("bad"+i,bytes)).toThrow(/^SQLITE_TRANSCRIPT_IMPORT_INVALID$/);
      expect(db.readActiveReducerInput("bad"+i)).toBeNull();
    }
    // A valid UTF-8 prefix ending mid codepoint inside an unfinished JSON string.
    const prefix=Buffer.concat([raw(user(1)),Buffer.from('{"payload":"'),Buffer.from([0xe4,0xb8])]);
    expect(db.importLegacy("utf8",prefix).diagnostic?.code).toBe("SQLITE_TRANSCRIPT_TORN_TAIL");
  } finally {db.close()}
});

it("rolls rewind, replacement, idempotency marker and pointer together, without deleting history or reusing sequence",()=>{
  const f=fixture(),input=raw(user(1),assistant(2),user(3),assistant(4),interrupted(5));
  const db=openSqliteTranscriptFixture(new DatabaseSync(f.db));
  db.importLegacy("s1",input);
  expect(()=>db.rewind("s1",{operation:"r1",expectedHead:5,anchor:3,replacement:replacement()},
    ()=>{throw new Error("fault-before-pointer")})).toThrow("fault-before-pointer");
  expect(db.readActiveReducerInput("s1")?.head).toBe(5);
  expect(db.readPhysicalAudit("s1").map(e=>e.seq)).toEqual([1,2,3,4,5]);
  db.close();
  const reopened=openSqliteTranscriptFixture(new DatabaseSync(f.db));
  try {
    expect(reopened.readActiveReducerInput("s1")?.head).toBe(5);
    expect(reopened.rewind("s1",{operation:"r1",expectedHead:5,anchor:3,replacement:replacement()})).toBe(7);
    expect(reopened.readActiveReducerInput("s1")?.entries.map(e=>e.seq)).toEqual([1,2,7]);
    expect(reopened.readPhysicalAudit("s1").map(e=>e.seq)).toEqual([1,2,3,4,5,6,7]);
    expect(reopened.readPhysicalAudit("s1")[5]).toMatchObject({type:"rewind",seq:6,previous:5,anchor:3});
    expect(reopened.rewind("s1",{operation:"r1",expectedHead:5,anchor:3,replacement:replacement()})).toBe(7);
    expect(()=>reopened.rewind("s1",{operation:"different",expectedHead:5,anchor:3})).toThrow("SQLITE_TRANSCRIPT_STALE_HEAD");
    expect(()=>reopened.rewind("s1",{operation:"r1",expectedHead:5,anchor:3})).toThrow("SQLITE_TRANSCRIPT_OPERATION_CONFLICT");
    expect(reopened.importLegacy("s1",input).status).toBe("already-imported");
  } finally {reopened.close()}
  const final=openSqliteTranscriptFixture(new DatabaseSync(f.db));
  try {expect(final.readActiveReducerInput("s1")?.entries.map(e=>e.seq)).toEqual([1,2,7])} finally {final.close()}
});

it("import marker rolls back on failure and does not allow temporary session persistence via the fixture",()=>{
  const db=openSqliteTranscriptFixture(new DatabaseSync(":memory:"));
  try {
    const temp=new DatabaseSync(":memory:");try{expect(()=>openSqliteTranscriptFixture(temp,"temporary")).toThrow("SQLITE_TRANSCRIPT_TEMPORARY_DENIED")}finally{temp.close()}
    expect(()=>db.importLegacy("s1",raw(user(1)),()=>{throw Error("fail-import")})).toThrow("fail-import");
    expect(db.readActiveReducerInput("s1")).toBeNull();
    expect(db.readPhysicalAudit("s1")).toEqual([]);
    expect(db.importLegacy("s1",raw(user(1))).status).toBe("imported");
  } finally {db.close()}
});

it("uses an exclusive transactional head across connections and rejects replay once the branch has moved",()=>{
  const f=fixture(),first=openSqliteTranscriptFixture(new DatabaseSync(f.db)),second=openSqliteTranscriptFixture(new DatabaseSync(f.db));
  try {
    first.importLegacy("s1",raw(user(1),assistant(2)));
    const r1={operation:"r1",expectedHead:2,anchor:1};
    expect(first.rewind("s1",r1)).toBe(3);
    expect(()=>second.rewind("s1",{operation:"race",expectedHead:2,anchor:1})).toThrow("SQLITE_TRANSCRIPT_STALE_HEAD");
    expect(second.rewind("s1",{operation:"r2",expectedHead:3,anchor:1})).toBe(4);
    expect(()=>first.rewind("s1",r1)).toThrow("SQLITE_TRANSCRIPT_OPERATION_STALE");
    expect(first.readActiveReducerInput("s1")?.entries).toEqual([user(1)]);
    expect(first.readPhysicalAudit("s1").map(row=>row.seq)).toEqual([1,2,3,4]);
  }finally{first.close();second.close()}
});


it("keeps the user selected by the existing turn_rewind projection and replaces it with the next revision",()=>{
  const db=openSqliteTranscriptFixture(new DatabaseSync(":memory:"));
  const previous:TranscriptEntry={kind:"turn_rewind",seq:3,id:"old-rewind",at:3,turnId:"turn1",revision:2,
   payload:{anchorUserTurnId:"turn1",disposition:"replace_user",reason:"edit",replacementUser:{text:"legacy edit"}}};
  const redo:TranscriptEntry={kind:"turn_rewind",seq:5,id:"old-redo",at:5,turnId:"turn1",
   payload:{anchorUserTurnId:"turn1",disposition:"keep_user",reason:"regenerate"}};
  const original=[user(1),assistant(2),previous,assistant(4),redo];
  try{
    db.importLegacy("s1",raw(...original));
    expect(db.readActiveReducerInput("s1")?.entries).toEqual(original);
    expect(projectTranscriptRewindAnchor(original)).toEqual({seq:3,originSeq:1,turnId:"turn1",revision:2});
    expect(()=>db.rewind("s1",{operation:"stale-anchor",expectedHead:5,anchor:1})).toThrow("SQLITE_TRANSCRIPT_BAD_REWIND");
    expect(db.rewind("s1",{operation:"r1",expectedHead:5,anchor:3})).toBe(6);
    expect(projectTranscriptRewindAnchor(db.readActiveReducerInput("s1")!.entries)).toMatchObject({seq:3,revision:2});
    expect(()=>db.rewind("s1",{operation:"stale-revision",expectedHead:6,anchor:3,
      replacement:{...user(8) as Extract<TranscriptEntry,{kind:"user"}>,turnId:"turn1",revision:2}})).toThrow("SQLITE_TRANSCRIPT_BAD_REWIND");
    const replacement={...user(8) as Extract<TranscriptEntry,{kind:"user"}>,turnId:"turn1",revision:3};
    expect(db.rewind("s1",{operation:"r2",expectedHead:6,anchor:3,replacement})).toBe(8);
    expect(db.readActiveReducerInput("s1")?.entries).toEqual([replacement]);
    expect(db.readPhysicalAudit("s1").map(item=>item.seq)).toEqual([1,2,3,4,5,6,7,8]);
    expect(db.readPhysicalAudit("s1").slice(0,5).map(item=>item.type==="entry"?item.entry:null)).toEqual(original);
  }finally{db.close()}
});

it("matches legacy checkpoint+suffix projection without an unterminated complete row becoming active", async()=>{
  const f=fixture(), legacyDir=path.join(path.dirname(f.db),"transcripts","s1");
  fs.mkdirSync(legacyDir,{recursive:true});
  const snapshot=Buffer.from(JSON.stringify({schemaVersion:1,throughSeq:2,entries:[user(1),assistant(2)],seenEntryIds:["u1","a2"],seenUserRevisions:["turn1\u00001"]}));
  const journal=Buffer.concat([raw(user(3)),Buffer.from(JSON.stringify(assistant(4)))]);
  const snapshotFile=path.join(legacyDir,"snapshot.json"),journalFile=path.join(legacyDir,"transcript.jsonl");
  fs.writeFileSync(snapshotFile,snapshot);fs.writeFileSync(journalFile,journal);
  const db=openSqliteTranscriptFixture(new DatabaseSync(f.db));
  try {
    const pair={snapshot:fs.readFileSync(snapshotFile),jsonl:fs.readFileSync(journalFile)};
    expect(db.importLegacyPair("s1",pair)).toEqual({status:"imported",rows:3,diagnostic:{code:"SQLITE_TRANSCRIPT_UNCOMMITTED_TAIL",line:2}});
    expect(db.importLegacyPair("s1",pair).status).toBe("already-imported");
    expect(fs.readFileSync(snapshotFile)).toEqual(snapshot);expect(fs.readFileSync(journalFile)).toEqual(journal);
    // Invoke the old mutating reader on separate copies, never on the source pair.
    const legacyRoot=path.join(path.dirname(f.db),"legacy-copy");
    const copy=path.join(legacyRoot,"transcripts","s1");fs.mkdirSync(copy,{recursive:true});
    fs.copyFileSync(snapshotFile,path.join(copy,"snapshot.json"));fs.copyFileSync(journalFile,path.join(copy,"transcript.jsonl"));
    const {ConversationTranscriptStore}=await import("./conversation-transcript-store");
    const view=await new ConversationTranscriptStore(legacyRoot).read("s1");
    expect(view.throughSeq).toBe(3);
    expect(db.readActiveReducerInput("s1")?.entries).toEqual(view.entries);
    expect(fs.readFileSync(journalFile)).toEqual(journal);
  } finally {db.close()}
});

it("checks checkpoint coverage, indexes, overlap and exact-source retries before persisting",()=>{
  const db=openSqliteTranscriptFixture(new DatabaseSync(":memory:"));
  const checkpoint={schemaVersion:1,throughSeq:2,entries:[user(1),assistant(2)],seenEntryIds:["u1","a2"],seenUserRevisions:["turn1\u00001"]};
  const snapshot=Buffer.from(JSON.stringify(checkpoint));
  try {
    expect(db.importLegacyPair("overlap",{snapshot,jsonl:raw(assistant(2),user(3))}).rows).toBe(3);
    expect(()=>db.importLegacyPair("overlap",{snapshot:Buffer.from(JSON.stringify(checkpoint,null,1)),jsonl:raw(assistant(2),user(3))})).toThrow("SQLITE_TRANSCRIPT_IMPORT_CHANGED");
    expect(db.importLegacyPair("checkpoint-only",{snapshot,jsonl:Buffer.alloc(0)}).rows).toBe(2);
    const bad=[
      {snapshot,jsonl:raw({...assistant(2),id:"tampered"},user(3))},
      {snapshot,jsonl:raw(user(4))},
      {snapshot,jsonl:raw(user(1),user(3))},
      {snapshot:Buffer.from(JSON.stringify({...checkpoint,throughSeq:3})),jsonl:raw(user(3))},
      {snapshot:Buffer.from(JSON.stringify({...checkpoint,seenEntryIds:["u1","not-real"]})),jsonl:raw(user(3))},
      {snapshot:Buffer.from(JSON.stringify({...checkpoint,seenUserRevisions:["never-seen"]})),jsonl:raw(user(3))},
      {snapshot:Buffer.from(JSON.stringify({...checkpoint,schemaVersion:2})),jsonl:raw(user(3))},
    ];
    for(const [i,pair] of bad.entries()){
      expect(()=>db.importLegacyPair("bad-pair"+i,pair)).toThrow(/^SQLITE_TRANSCRIPT_IMPORT_INVALID$/);
      expect(db.readActiveReducerInput("bad-pair"+i)).toBeNull();
      expect(db.readPhysicalAudit("bad-pair"+i)).toEqual([]);
    }
  }finally{db.close()}
});

it("rejects malformed assistant, tool and rewind records before a marker can be trusted",()=>{
  const db=openSqliteTranscriptFixture(new DatabaseSync(":memory:"));
  const badAssistant={...assistant(2),payload:{role:"system",content:"fixture-only"}} as TranscriptEntry;
  const expectsCall={...assistant(2),payload:{role:"assistant",toolCalls:[{id:"call",name:"fixture_tool",arguments:"{partial"}]}} as TranscriptEntry;
  const result:TranscriptEntry={id:"result",seq:3,at:3,kind:"tool_result",payload:{assistantEntryId:"a2",toolCallId:"call",outcome:"unknown",message:{role:"tool",toolCallId:"call",content:"not confirmed"}}};
  const rewind=(anchorUserTurnId:string,disposition:string)=>({id:"rw",seq:3,at:3,kind:"turn_rewind",payload:{anchorUserTurnId,disposition,reason:"regenerate"}} as TranscriptEntry);
  const badResult={...result,payload:{...result.payload,assistantEntryId:"missing"}} as TranscriptEntry;
  try{
    for(const [i,rows] of [
      [user(1),badAssistant],
      [user(1),expectsCall,{...result,payload:{...result.payload,message:{role:"assistant",content:"wrong"}}} as TranscriptEntry],
      [user(1),expectsCall,badResult],
      [user(1),assistant(2),rewind("turn1","unchecked")],
      [user(1),assistant(2),rewind("unrelated","keep_user")],
    ].entries()){
      expect(()=>db.importLegacy("invalid-topology"+i,raw(...rows))).toThrow(/^SQLITE_TRANSCRIPT_IMPORT_INVALID$/);
      expect(db.readPhysicalAudit("invalid-topology"+i)).toEqual([]);
    }
    db.importLegacy("quarantined-effect",raw(user(1),expectsCall,result));
    expect(db.readActiveReducerInput("quarantined-effect")?.entries.at(-1)).toEqual(result);
  }finally{db.close()}
});

it("imports real legacy coordinator backfill, edit and regenerate without emitting runtime work", async () => {
  const fixturePaths = fixture();
  const root = path.dirname(fixturePaths.legacy);
  const store = new ConversationTranscriptStore(root, { now: () => 123 });
  const session: ChatSession = {
    id: "offline-session", title: "Transcript fixture", mode: "chat", identityId: null,
    createdAt: 1, updatedAt: 2, schemaVersion: 1,
    messages: [
      { id: "user-1", role: "user", content: "synthetic draft", at: 1 },
      { id: "model-1", role: "model", content: "", at: 2, answersUserMessageId: "user-1" },
    ],
  };
  const dispatch = (runId: string, disposition?: "replace_user" | "keep_user") => prepareTranscriptDispatch({
    store, session, userTurnId: "user-1", assistantTurnId: "model-1", runId,
    ...(disposition ? { rewind: { disposition, anchorUserTurnId: "user-1" } } : {}),
  });
  await dispatch("creation");
  session.messages[0].content = "synthetic revision";
  await dispatch("edited", "replace_user");
  await dispatch("regenerated", "keep_user");
  const legacy = (await store.read(session.id)).entries;
  expect(legacy.map(row => row.kind)).toEqual(["backfill_boundary", "user", "turn_rewind", "turn_rewind"]);
  const sourceFiles = fs.readdirSync(root, { recursive: true, encoding: "utf8" }).filter(name => path.basename(name) === "transcript.jsonl");
  expect(sourceFiles).toHaveLength(1);
  const source = path.join(root, sourceFiles[0]);
  const bytes = fs.readFileSync(source);
  const db = openSqliteTranscriptFixture(new DatabaseSync(fixturePaths.db));
  try {
    expect(db.importLegacy(session.id, bytes).status).toBe("imported");
    expect(db.importLegacy(session.id, bytes).status).toBe("already-imported");
    const active = db.readActiveReducerInput(session.id);
    expect(active?.entries).toEqual(legacy);
    expect(projectTranscriptRewindAnchor(active!.entries)).toEqual({seq: 3, originSeq: 2, turnId: "user-1", revision: 2});
    expect(db.readPhysicalAudit(session.id).map(row => row.type === "entry" ? row.entry : null)).toEqual(legacy);
    expect(fs.readFileSync(source)).toEqual(bytes);
  } finally {
    db.close();
  }
});
