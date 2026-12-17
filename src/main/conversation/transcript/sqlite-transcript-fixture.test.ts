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
    expect(first.readActive("s1").entries).toEqual([user(1),assistant(2)]);
  } finally { first.close(); }
  const reopened=run();
  try {
    expect(reopened.importLegacy("s1",fs.readFileSync(f.legacy)).status).toBe("already-imported");
    expect(()=>reopened.importLegacy("s1",raw(user(1)))).toThrow("SQLITE_TRANSCRIPT_IMPORT_CHANGED");
    expect(reopened.readActive("s1").entries).toHaveLength(2);
    expect(fs.readFileSync(f.legacy)).toEqual(original);
  } finally {reopened.close()}
});

it("keeps complete EOF without LF; rejects middle, complete invalid, and line-terminated damage atomically",()=>{
  const db=openSqliteTranscriptFixture(new DatabaseSync(":memory:"));
  try {
    const valid=Buffer.from(JSON.stringify(user(1)));
    expect(db.importLegacy("valid",valid)).toEqual({status:"imported",rows:1,diagnostic:null});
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
      expect(db.readActive("bad"+i)).toBeNull();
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
  expect(db.readActive("s1")?.head).toBe(5);
  expect(db.audit("s1").map(e=>e.seq)).toEqual([1,2,3,4,5]);
  db.close();
  const reopened=openSqliteTranscriptFixture(new DatabaseSync(f.db));
  try {
    expect(reopened.readActive("s1")?.head).toBe(5);
    expect(reopened.rewind("s1",{operation:"r1",expectedHead:5,anchor:3,replacement:replacement()})).toBe(7);
    expect(reopened.readActive("s1")?.entries.map(e=>e.seq)).toEqual([1,2,7]);
    expect(reopened.audit("s1").map(e=>e.seq)).toEqual([1,2,3,4,5,6,7]);
    expect(reopened.audit("s1")[5]).toMatchObject({type:"rewind",seq:6,previous:5,anchor:3});
    expect(reopened.rewind("s1",{operation:"r1",expectedHead:5,anchor:3,replacement:replacement()})).toBe(7);
    expect(()=>reopened.rewind("s1",{operation:"different",expectedHead:5,anchor:3})).toThrow("SQLITE_TRANSCRIPT_STALE_HEAD");
    expect(()=>reopened.rewind("s1",{operation:"r1",expectedHead:5,anchor:3})).toThrow("SQLITE_TRANSCRIPT_OPERATION_CONFLICT");
    expect(reopened.importLegacy("s1",input).status).toBe("already-imported");
  } finally {reopened.close()}
  const final=openSqliteTranscriptFixture(new DatabaseSync(f.db));
  try {expect(final.readActive("s1")?.entries.map(e=>e.seq)).toEqual([1,2,7])} finally {final.close()}
});

it("import marker rolls back on failure and does not allow temporary session persistence via the fixture",()=>{
  const db=openSqliteTranscriptFixture(new DatabaseSync(":memory:"));
  try {
    const temp=new DatabaseSync(":memory:");try{expect(()=>openSqliteTranscriptFixture(temp,"temporary")).toThrow("SQLITE_TRANSCRIPT_TEMPORARY_DENIED")}finally{temp.close()}
    expect(()=>db.importLegacy("s1",raw(user(1)),()=>{throw Error("fail-import")})).toThrow("fail-import");
    expect(db.readActive("s1")).toBeNull();
    expect(db.audit("s1")).toEqual([]);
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
    expect(first.readActive("s1")?.entries).toEqual([user(1)]);
    expect(first.audit("s1").map(row=>row.seq)).toEqual([1,2,3,4]);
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
    expect(db.readActive("s1")?.entries).toEqual(original);
    expect(projectTranscriptRewindAnchor(original)).toEqual({seq:3,originSeq:1,turnId:"turn1",revision:2});
    expect(()=>db.rewind("s1",{operation:"stale-anchor",expectedHead:5,anchor:1})).toThrow("SQLITE_TRANSCRIPT_BAD_REWIND");
    expect(db.rewind("s1",{operation:"r1",expectedHead:5,anchor:3})).toBe(6);
    expect(projectTranscriptRewindAnchor(db.readActive("s1")!.entries)).toMatchObject({seq:3,revision:2});
    expect(()=>db.rewind("s1",{operation:"stale-revision",expectedHead:6,anchor:3,
      replacement:{...user(8) as Extract<TranscriptEntry,{kind:"user"}>,turnId:"turn1",revision:2}})).toThrow("SQLITE_TRANSCRIPT_BAD_REWIND");
    const replacement={...user(8) as Extract<TranscriptEntry,{kind:"user"}>,turnId:"turn1",revision:3};
    expect(db.rewind("s1",{operation:"r2",expectedHead:6,anchor:3,replacement})).toBe(8);
    expect(db.readActive("s1")?.entries).toEqual([replacement]);
    expect(db.audit("s1").map(item=>item.seq)).toEqual([1,2,3,4,5,6,7,8]);
    expect(db.audit("s1").slice(0,5).map(item=>item.type==="entry"?item.entry:null)).toEqual(original);
  }finally{db.close()}
});
