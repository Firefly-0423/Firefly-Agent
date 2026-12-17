import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import type {DatabaseSync} from "node:sqlite";
import {projectTranscriptRewindAnchor} from "./conversation-transcript-settlement";
import {assertValidTranscriptDraft,userRevisionKey,type TranscriptEntry} from "./conversation-transcript-types";

/** Inputs to a later projection, not UI messages or legacy physical evidence. */
export type SqliteActiveReducerInput={head:number|null;entries:TranscriptEntry[]};
/** Physical ledger entries are not legacy Native-H evidence frames. */
export type SqlitePhysicalAuditRow=
  | {type:"entry";seq:number;entry:TranscriptEntry}
  | {type:"rewind";seq:number;previous:number|null;anchor:number|null};
type TailDiagnostic={code:"SQLITE_TRANSCRIPT_TORN_TAIL"|"SQLITE_TRANSCRIPT_UNCOMMITTED_TAIL";line:number};
type LegacyPair={jsonl:Uint8Array;snapshot:Uint8Array};
type UserEntry=Extract<TranscriptEntry,{kind:"user"}>;
type Fault=(phase:"before-pointer"|"after-pointer")=>void;
type Rewind={operation:string;expectedHead:number;anchor:number;replacement?:UserEntry};
type IndexRow={seq:number;parent:number|null;entry:string|null;operation:string|null;plan:string|null;previous:number|null;anchor:number|null;result:number|null};
const kindNames = new Set(["user","assistant","assistant_settlement","tool_result","interruption","turn_rewind","backfill_boundary","compaction_checkpoint"]);
const INVALID="SQLITE_TRANSCRIPT_IMPORT_INVALID";
function fail(code:string):never{throw new Error(code)}
function sha(bytes:Uint8Array|string){return createHash("sha256").update(bytes).digest("hex")}
export function legacySourceDigest(bytes:Uint8Array, snapshot?:Uint8Array) {
  return snapshot===undefined?sha(bytes):sha("p12 legacy pair v1:"+sha(snapshot)+":"+sha(bytes));
}
function id(value:unknown):value is string {
  return typeof value==="string" && value.length>0 && !/[\u0000-\u001f\u007f]/u.test(value);
}
function integer(value:unknown):value is number {
  return typeof value==="number" && Number.isSafeInteger(value) && value>=1;
}
export function checkedEntry(value:unknown,expectedSeq:number):TranscriptEntry {
  const entry=value as TranscriptEntry;
  if(!entry || typeof entry!=="object" || Array.isArray(entry) || !id(entry.id) ||
     !integer(entry.seq) || entry.seq!==expectedSeq || !Number.isFinite(entry.at) ||
     !kindNames.has(entry.kind) || !entry.payload || typeof entry.payload!=="object" || Array.isArray(entry.payload))
    fail(INVALID);
  try {assertValidTranscriptDraft(entry)} catch {fail(INVALID)}
  validatePayload(entry);
  return entry;
}

function record(value:unknown):value is Record<string,unknown>{
  return !!value && typeof value==="object" && !Array.isArray(value);
}
function chatPayload(payload:unknown, role:"assistant"|"tool"):boolean {
  if(!record(payload)||payload.role!==role)return false;
  if(payload.content!==undefined && typeof payload.content!=="string" &&
    (!Array.isArray(payload.content)||!payload.content.every(block=>record(block)&&
      (block.type==="text"&&typeof block.text==="string"||
       block.type==="image_url"&&record(block.image_url)&&typeof block.image_url.url==="string"))))return false;
  if(payload.toolCalls!==undefined){
    if(role!=="assistant"||!Array.isArray(payload.toolCalls))return false;
    const calls=new Set<string>();
    for(const call of payload.toolCalls){
      if(!record(call)||!id(call.id)||!id(call.name)||typeof call.arguments!=="string"||calls.has(call.id))return false;
      calls.add(call.id);
    }
  }
  return true;
}
function validatePayload(entry:TranscriptEntry) {
  switch(entry.kind){
    case "assistant":
      if(!chatPayload(entry.payload,"assistant"))fail(INVALID);
      break;
    case "tool_result": {
      const p=entry.payload;
      if(!id(p.toolCallId)||!id(p.assistantEntryId)||
        !["success","failure","unknown","not_executed"].includes(p.outcome)||
        !chatPayload(p.message,"tool")||
        (p.message.toolCallId!==undefined&&p.message.toolCallId!==p.toolCallId))fail(INVALID);
      break;
    }
    case "turn_rewind": {
      const p=entry.payload;
      if(!id(p.anchorUserTurnId)||(entry.turnId!==undefined&&entry.turnId!==p.anchorUserTurnId))fail(INVALID);
      if(p.disposition==="replace_user"){
        if(p.reason!=="edit"||entry.turnId!==p.anchorUserTurnId||!integer(entry.revision)||
          !record(p.replacementUser)||typeof p.replacementUser.text!=="string")fail(INVALID);
      } else if(p.disposition!=="keep_user"||p.reason!=="regenerate"||p.replacementUser!==undefined)fail(INVALID);
      break;
    }
    case "user":
      if(!id(entry.turnId)||!integer(entry.revision)||typeof entry.payload.text!=="string")fail(INVALID);
      break;
    case "interruption":
      if(entry.payload.reason!=="user_cancel")fail(INVALID);
      break;
    case "backfill_boundary":
      if(typeof entry.payload.note!=="string")fail(INVALID);
      break;
    case "compaction_checkpoint":
      if(!id(entry.payload.ref))fail(INVALID);
      break;
  }
}
export function validateHistory(entries:readonly TranscriptEntry[]) {
  const ids=new Map<string,TranscriptEntry>(),revisions=new Set<string>();
  for(const entry of entries){
    if(ids.has(entry.id))fail(INVALID);
    if(entry.kind==="user"){
      const key=userRevisionKey(entry.turnId!,entry.revision!);
      if(revisions.has(key))fail(INVALID);
      revisions.add(key);
    }
    if(entry.kind==="tool_result"){
      const owner=ids.get(entry.payload.assistantEntryId);
      if(owner?.kind!=="assistant"||
        (owner.runId!==undefined&&entry.runId!==undefined&&owner.runId!==entry.runId)||
        (owner.payload.toolCalls!==undefined&&!owner.payload.toolCalls.some(call=>call.id===entry.payload.toolCallId)))fail(INVALID);
    }
    ids.set(entry.id,entry);
  }
  try {projectTranscriptRewindAnchor(entries)} catch {fail(INVALID)}
}


// Decide only whether invalid input is a *valid JSON object prefix* cut off at
// EOF. An invalid token is never a torn tail, even when no final LF exists.
// Even complete JSON is not committed until its LF delimiter.
function incompleteObjectPrefix(text:string):boolean {
  let i=0;
  const bad=Symbol("invalid"),eof=Symbol("incomplete");
  const ws=()=>{while(i<text.length&&/[\t\r\n ]/.test(text[i])) i++};
  const peek=()=>{if(i===text.length)throw eof;return text[i]};
  const accept=(ch:string)=>{if(peek()!==ch)throw bad;i++};
  function string(){
    accept('"');
    for(;;){
      const ch=peek();i++;
      if(ch==='"')return;
      if(ch.charCodeAt(0)<32)throw bad;
      if(ch==="\\"){
        const escape=peek();i++;
        if(escape==="u"){for(let n=0;n<4;n++){if(!/[0-9a-f]/i.test(peek()))throw bad;i++}}
        else if(!'"\\/bfnrt'.includes(escape))throw bad;
      }
    }
  }
  const digits=()=>{if(!/[0-9]/.test(peek()))throw bad;while(i<text.length&&/[0-9]/.test(text[i]))i++};
  function number(){
    if(peek()==="-")i++;
    if(peek()==="0")i++;else digits();
    if(text[i]==="."){i++;digits()}
    if(/[eE]/.test(text[i]??"")){i++;if(/[+\-]/.test(text[i]??""))i++;digits()}
  }
  function value(depth:number){
    if(depth>256)throw bad;
    ws();const ch=peek();
    if(ch==="{"||ch==="["){
      const obj=ch==="{",end=obj?"}":"]";i++;ws();
      if(peek()===end){i++;return}
      for(;;){
        if(obj){string();ws();accept(":")}
        value(depth+1);ws();
        if(peek()===end){i++;return}
        accept(",");ws();
      }
    }
    if(ch==='"'){string();return}
    if(ch==="-"||/[0-9]/.test(ch)){number();return}
    const literal=ch==="t"?"true":ch==="f"?"false":ch==="n"?"null":null;
    if(!literal)throw bad;
    for(const token of literal)accept(token);
  }
  ws();if(text[i]!=="{")return false;
  try {value(0);return false} catch (error){return error===eof}
}

function legacy(bytes:Uint8Array,snapshot?:Uint8Array){
  const entries=legacyCheckpoint(snapshot),through=entries.length;
  let diagnostic:TailDiagnostic|null=null,previous:number|undefined;
  let start=0,line=1;
  for(let end=0;end<=bytes.length;end++){
    const unterminated=end===bytes.length;
    if(!unterminated&&bytes[end]!==10)continue;
    if(end===start){start=end+1;line++;continue}
    let text:string;
    const finalDecoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
    try{text=finalDecoder.decode(bytes.subarray(start,end),{stream:unterminated})}catch{fail(INVALID)}
    let partialUtf8=false;
    if(unterminated){try{text+=finalDecoder.decode()}catch{partialUtf8=true}}
    start=end+1;
    if(!text.trim()&&!partialUtf8){line++;continue}
    let parsed:unknown;
    try{
      if(partialUtf8)throw Error();
      parsed=JSON.parse(text);
    }catch{
      if(!unterminated||!incompleteObjectPrefix(partialUtf8?text+"\u0100":text))fail(INVALID);
      diagnostic={code:"SQLITE_TRANSCRIPT_TORN_TAIL",line};
      break;
    }
    if(!record(parsed)||!integer(parsed.seq))fail(INVALID);
    const seq=parsed.seq,entry=checkedEntry(parsed,seq);
    if(unterminated){diagnostic={code:"SQLITE_TRANSCRIPT_UNCOMMITTED_TAIL",line};break}
    if(previous!==undefined&&seq!==previous+1)fail(INVALID);
    previous=seq;
    if(seq<=through){
      if(!isDeepStrictEqual(entry,entries[seq-1]))fail(INVALID);
    }else{
      if(seq!==entries.length+1)fail(INVALID);
      entries.push(entry);
    }
    line++;
  }
  validateHistory(entries);
  return {entries,diagnostic};
}

function legacyCheckpoint(bytes?:Uint8Array):TranscriptEntry[]{
  if(bytes===undefined)return [];
  let parsed:unknown;
  try {parsed=JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes))} catch {fail(INVALID)}
  if(!record(parsed)||parsed.schemaVersion!==1||!Array.isArray(parsed.entries)||
    parsed.throughSeq!==parsed.entries.length)fail(INVALID);
  const entries=Array.from(parsed.entries,(entry,i)=>checkedEntry(entry,i+1));
  const exactSet=(value:unknown,expected:readonly string[])=>{
    if(!Array.isArray(value)||value.length!==expected.length||new Set(value).size!==value.length)fail(INVALID);
    const actual=new Set(value);
    if(!expected.every(item=>actual.has(item)))fail(INVALID);
  };
  exactSet(parsed.seenEntryIds,entries.map(entry=>entry.id));
  exactSet(parsed.seenUserRevisions,entries.flatMap(entry=>entry.kind==="user"?[userRevisionKey(entry.turnId!,entry.revision!)]:[]));
  return entries;
}


export function createTranscriptLedgerTables(db:DatabaseSync) {
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS p12_sessions (
      session TEXT PRIMARY KEY, imported TEXT NOT NULL,
      imported_rows INTEGER NOT NULL, diagnostic_line INTEGER,
      diagnostic_code TEXT CHECK(diagnostic_code IN ('SQLITE_TRANSCRIPT_TORN_TAIL','SQLITE_TRANSCRIPT_UNCOMMITTED_TAIL')),
      head INTEGER, last_seq INTEGER NOT NULL CHECK(last_seq>=0),
      FOREIGN KEY(session,head) REFERENCES p12_events(session,seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS p12_events (
      session TEXT NOT NULL REFERENCES p12_sessions(session), seq INTEGER NOT NULL,
      parent INTEGER, entry TEXT, entry_id TEXT, operation TEXT, plan TEXT,
      previous INTEGER, anchor INTEGER, result INTEGER,
      PRIMARY KEY(session,seq), UNIQUE(session,entry_id), UNIQUE(session,operation),
      CHECK(parent IS NULL OR parent<seq),
      CHECK((entry IS NOT NULL AND entry_id IS NOT NULL AND operation IS NULL)
         OR (entry IS NULL AND entry_id IS NULL AND operation IS NOT NULL AND plan IS NOT NULL
             AND previous IS NOT NULL AND anchor IS NOT NULL AND result IS NOT NULL)),
      FOREIGN KEY(session,parent) REFERENCES p12_events(session,seq),
      FOREIGN KEY(session,previous) REFERENCES p12_events(session,seq),
      FOREIGN KEY(session,anchor) REFERENCES p12_events(session,seq),
      FOREIGN KEY(session,result) REFERENCES p12_events(session,seq) DEFERRABLE INITIALLY DEFERRED
    ) STRICT;`);
}

/**
 * Shared 1A import transaction. No path owner, writes to legacy,
 * tool dispatcher, UI rewind bridge, native leases or migration switch.
 * The Main owner supplies verified sources; synthetic rewind() remains for 1A tests only.
 */
export function openSqliteTranscriptFixture(db:DatabaseSync, mode:"persistent"|"temporary"="persistent") {
  if(mode!=="persistent")fail("SQLITE_TRANSCRIPT_TEMPORARY_DENIED");
  createTranscriptLedgerTables(db);
  const state=db.prepare("SELECT * FROM p12_sessions WHERE session=?");
  const add=db.prepare("INSERT INTO p12_events(session,seq,parent,entry,entry_id) VALUES(?,?,?,?,?)");
  const appendRewind=db.prepare("INSERT INTO p12_events(session,seq,parent,operation,plan,previous,anchor,result) VALUES(?,?,?,?,?,?,?,?)");
  const op=db.prepare("SELECT plan,result FROM p12_events WHERE session=? AND operation=?");
  const update=db.prepare("UPDATE p12_sessions SET head=?,last_seq=? WHERE session=? AND last_seq=?");
  // Same max historical revision rule as the existing transcript coordinator;
  // never recycle a revision merely because its branch is now inactive.
  const latestRevision=db.prepare(`SELECT max(json_extract(entry,'$.revision')) AS revision FROM p12_events
    WHERE session=? AND json_extract(entry,'$.turnId')=?
    AND (json_extract(entry,'$.kind')='user' OR (json_extract(entry,'$.kind')='turn_rewind'
      AND json_extract(entry,'$.payload.disposition')='replace_user'))`);
  const lineage=db.prepare(`WITH RECURSIVE active(seq,parent,entry) AS (
     SELECT e.seq,e.parent,e.entry FROM p12_events e JOIN p12_sessions s ON s.session=e.session AND s.head=e.seq WHERE e.session=?
     UNION ALL
     SELECT p.seq,p.parent,p.entry FROM p12_events p JOIN active a ON a.parent=p.seq WHERE p.session=?
   ) SELECT seq,parent,entry FROM active WHERE entry IS NOT NULL ORDER BY seq`);

  function transaction<T>(run:()=>T,write=true):T {
    db.exec(write?"BEGIN IMMEDIATE":"BEGIN");
    try{const result=run(); db.exec("COMMIT"); return result}
    catch(error){if(db.isTransaction)db.exec("ROLLBACK");throw error}
  }
  function importSources(session:string,input:Uint8Array,checkpoint?:Uint8Array,fault?:Fault) {
    if(!id(session))fail(INVALID);
    const bytes=Buffer.from(input),snapshot=checkpoint===undefined?undefined:Buffer.from(checkpoint);
    const digest=legacySourceDigest(bytes,snapshot);
    return transaction(()=>{
      const old=state.get(session);
      if(old){
        if(old.imported!==digest)fail("SQLITE_TRANSCRIPT_IMPORT_CHANGED");
        return {status:"already-imported" as const,rows:Number(old.imported_rows),
          diagnostic:old.diagnostic_line===null?null:{code:old.diagnostic_code as TailDiagnostic["code"],line:Number(old.diagnostic_line)}};
      }
      const {entries,diagnostic}=legacy(bytes,snapshot);
      db.prepare("INSERT INTO p12_sessions(session,imported,imported_rows,diagnostic_line,diagnostic_code,last_seq) VALUES(?,?,?,?,?,0)")
        .run(session,digest,entries.length,diagnostic?.line??null,diagnostic?.code??null);
      let parent:number|null=null;
      for(const entry of entries){add.run(session,entry.seq,parent,JSON.stringify(entry),entry.id);parent=entry.seq;}
      fault?.("before-pointer");
      update.run(parent,entries.length,session,0);
      fault?.("after-pointer");
      return {status:"imported" as const,rows:entries.length,diagnostic};
    });
  }
  function rewind(session:string,input:Rewind,fault?:Fault):number {
    if(!id(session)||!id(input.operation)||!integer(input.expectedHead)||!integer(input.anchor))
      fail("SQLITE_TRANSCRIPT_BAD_REWIND");
    return transaction(()=>{
      const row=state.get(session);
      if(!row)fail("SQLITE_TRANSCRIPT_STALE_HEAD");
      const replacement=input.replacement;
      const plan=sha(JSON.stringify([input.expectedHead,input.anchor,replacement??null]));
      const existing=op.get(session,input.operation);
      if(existing){
        if(existing.plan!==plan)fail("SQLITE_TRANSCRIPT_OPERATION_CONFLICT");
        if(existing.result!==row.head)fail("SQLITE_TRANSCRIPT_OPERATION_STALE");
        return Number(existing.result);
      }
      if(row.head!==input.expectedHead)fail("SQLITE_TRANSCRIPT_STALE_HEAD");
      const entries=lineage.all(session,session);
      const last=projectTranscriptRewindAnchor(entries.map(item=>JSON.parse(String(item.entry)) as TranscriptEntry));
      if(!last||last.seq!==input.anchor)fail("SQLITE_TRANSCRIPT_BAD_REWIND");
      const origin=entries.find(item=>item.seq===last.originSeq);
      if(!origin)fail("SQLITE_TRANSCRIPT_BAD_REWIND");
      const next=Number(row.last_seq)+1,result=next+(replacement?1:0);
      if(!integer(result))fail("SQLITE_TRANSCRIPT_SEQUENCE_EXHAUSTED");
      if(replacement){
        checkedEntry(replacement,result);
        const throughRevision=latestRevision.get(session,last.turnId)?.revision;
        if(!integer(throughRevision)||throughRevision<last.revision||
          replacement.kind!=="user"||replacement.turnId!==last.turnId||replacement.revision!==throughRevision+1
          ||typeof replacement.payload.text!=="string")
          fail("SQLITE_TRANSCRIPT_BAD_REWIND");
      }
      const parent=replacement?(origin.parent as number|null):input.anchor;
      appendRewind.run(session,next,parent,input.operation,plan,input.expectedHead,input.anchor,result);
      if(replacement)add.run(session,result,next,JSON.stringify(replacement),replacement.id);
      fault?.("before-pointer");
      update.run(result,result,session,Number(row.last_seq));
      fault?.("after-pointer");
      return result;
    });
  }
  // Reducer input, not a rendered UI message list or a contiguous Native-H physical witness.
  function readActiveReducerInput(session:string):SqliteActiveReducerInput|null {
    return transaction(()=>{
      const row=state.get(session);
      if(!row)return null;
      const entries=lineage.all(session,session).map(row=>JSON.parse(String(row.entry)) as TranscriptEntry);
      return {head:row.head as number|null,entries};
    },false);
  }
  // Physical ledger rows include rewind control records; not a UI projection.
  function readPhysicalAudit(session:string):SqlitePhysicalAuditRow[] {
    return (db.prepare("SELECT * FROM p12_events WHERE session=? ORDER BY seq").all(session) as unknown as IndexRow[])
      .map(row=>row.entry===null
       ?{type:"rewind" as const,seq:row.seq,previous:row.previous,anchor:row.anchor}
       :{type:"entry" as const,seq:row.seq,entry:JSON.parse(row.entry) as TranscriptEntry});
  }
  return {
    importLegacy:(session:string,bytes:Uint8Array,fault?:Fault)=>importSources(session,bytes,undefined,fault),
    importLegacyPair:(session:string,pair:LegacyPair,fault?:Fault)=>importSources(session,pair.jsonl,pair.snapshot,fault),
    rewind,readActiveReducerInput,readPhysicalAudit,close:()=>db.close(),
  };
}
