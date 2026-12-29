import {readTranscriptSinkBinding,type TranscriptSink} from "./transcript-sink";
import {retrievalDenialOrigin,type ToolDispatchResult} from "./tool-dispatcher";
import {createHash} from "node:crypto";
import {historicalReadOutputDigest,isHistoricalReadProof,type HistoricalReadProof} from "./observe-retrieval";
import type {ContextMessage} from "../../model/context/context-contracts";
import type { AgentLoopRun } from "./agent-loop";
import {delegatedFileReadFor,type SearchDisclosureBudget} from "../../tooling/registry/tool-context";
import { searchSource, searchTool, type SearchSendFrame } from "./search-observation";
import { canonicalJson } from "../../base/utils/canonical-json";
import { maskContextSecrets } from "../../memory/core/source-secret-screen";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";
import type { ChatMessage } from "../../model/providers/types";
import { contextFail } from "../../model/context/context-contracts";
import { isLocalRetrievalId, isOrdinaryWorkspaceReadId } from "../../tooling/registry/local-retrieval-ids";

export const RETRIEVAL_RESULT_UNAVAILABLE = "[RETRIEVAL_RESULT_UNAVAILABLE: Re-run the source tool under current authorization.]";

type Current=(budget?:SearchDisclosureBudget)=>boolean;
export type StoredRetrievalCheck=(budget?:SearchDisclosureBudget)=>void;
export const RETRIEVAL_DENIED = "[PERMISSION_DENIED: Tool was not executed. Do not retry this request.]";
type Witness = { deniedArgs?:string; current: Current; original:Current; parent?:string; expected: string;historicalRead?:HistoricalReadProof };
const searchOwners=new WeakMap<StoredRetrievalCheck,Current>();
const historyReadKey=Symbol("historical read receipt");
export function hasStoredFileObservation(check:StoredRetrievalCheck|undefined):boolean{
  const owner=check&&searchOwners.get(check);return !!owner&&searchSource(owner)?.fileRead===true;
}
export function projectStoredSearch(check:StoredRetrievalCheck,frame:SearchSendFrame|undefined,call:string,text:string):string|undefined {
  return projectSearch(searchOwners.get(check),frame,call,text,b=>{try{check(b);return true;}catch{return false;}});
}
function projectSearch(owner:Current|undefined,frame:SearchSendFrame|undefined,call:string,text:string,current:Current):string|undefined{
  const source=owner&&searchSource(owner);
  if(!source || !frame || source.excerpt==="unavailable")return undefined;
  let body=maskContextSecrets(text);
  if(source.excerpt){
    // A truncated, redacted or differently paired tool receipt cannot manufacture a new row.
    // Parse only for equality; disclosure data and its authority come from the reader, not JSON.
    const row=source.excerpt.row;
    try{
      const wrap=JSON.parse(body);
      const raw=wrap.outcome==="success" && searchTool(wrap.tool) && typeof wrap.output==="string" ? JSON.parse(wrap.output) : undefined;
      if(!raw || !Array.isArray(raw.matches) || !raw.matches.some((m:typeof row)=>m?.path===row.path && m.line===row.line && m.preview===row.preview))return undefined;
      body=JSON.stringify(maskContextSecrets({path:row.path,line:row.line,preview:row.preview}));
    }catch{return undefined;}
  }
  return frame.project(call,body,current,source);
}
type DirectBinding={run:AgentLoopRun; lease:object; round:number; session:string; runId:string; parent:ChatMessage; name:string; call:string; args:string; body:string};
const liveMessages = new WeakMap<ChatMessage,{denied?:{run:AgentLoopRun;parent:ChatMessage;sink?:TranscriptSink;runId:string;args:string};current:Current;original:Current;binding?:DirectBinding}>();
const byStore = new WeakMap<ConversationTranscriptStore, Map<string, Map<string, Map<string, Witness>>>>();

function lastNonTool(messages:readonly ChatMessage[]):ChatMessage|undefined {
  for(let i=messages.length-1;i>=0;i--)if(messages[i]!.role!=="tool")return messages[i];
  return undefined;
}
function live(check:Current,b?:SearchDisclosureBudget): boolean { try { return check(b) === true; } catch { return false; } }
// The guarded sink canonicalizes object keys. Compare all message fields without relying on their insertion order.
function receiptBody(message: ChatMessage): string | undefined {
  try { return canonicalJson(message); } catch { return undefined; }
}
function bind(current: Current): Current {
  let revoked = false;
  return b => { if(revoked)return false;const ok=live(current,b);if(!ok&&!b?.exhausted)revoked=true;return ok; };
}
export function bindLiveRetrievalMessage(message: ChatMessage, current: Current, run?:AgentLoopRun): void {
  let binding: DirectBinding|undefined;
  const name=message.name,call=message.toolCallId,scope=run?.input.toolContext;
  const lease=scope?.localRetrieval??(name&&isOrdinaryWorkspaceReadId(name)?delegatedFileReadFor(scope):undefined);
  if(run && lease && scope?.conversationId && run.input.runId && call && name && (searchTool(name)||name==="read_file"&&searchSource(current)?.fileRead) && typeof message.content==="string"){
    const parent=lastNonTool(run.messages);
    const declared=parent?.role==="assistant" ? parent.toolCalls?.filter(c=>c.id===call) : undefined;
    if(parent && declared?.length===1 && declared[0]!.name===name)binding={run,lease,round:run.rounds,
      session:scope.conversationId,runId:run.input.runId,parent,name,call,args:declared[0]!.arguments,body:message.content};
  }
  liveMessages.set(message,{current:bind(current),original:current,binding});
}
/** Binds the actual denial to exactly its original tool pair in the current run. No source payload
 * or read authority is carried. It expires on cancellation, a lease/model change or compaction. */
export function bindRetrievalDenial(run:AgentLoopRun,message:ChatMessage,
    result:ToolDispatchResult):Current|undefined {
  const origin=retrievalDenialOrigin(result);if(!origin)return;
  const {name,call,args,runId,session,lease}=origin, round=run.rounds, input=run.input;
  const epoch=run.cache.cacheEpoch, generation=input.memoryRun?.getAcceptedCompactionGeneration?.(), sink=input.transcriptSink;
  const parent=lastNonTool(run.messages), expected=receiptBody(message);
  if(!parent || parent.role!=="assistant" || !expected || message.name!==name || message.toolCallId!==call)return;
  const parentIndex=run.messages.lastIndexOf(parent), resultIndex=run.messages.lastIndexOf(message);
  const current=()=>{
    const ctx=run.input.toolContext, declared=parent.toolCalls?.filter(c=>c.id===call);
    return run.input===input && input.transcriptSink===sink && !input.signal?.aborted && !ctx?.signal?.aborted && input.runId===runId &&
      run.cache.cacheEpoch===epoch && input.memoryRun?.getAcceptedCompactionGeneration?.()===generation &&
      ctx?.conversationId===session && ctx.runId===runId && (ctx.localRetrieval??delegatedFileReadFor(ctx))===lease &&
      run.rounds>round && parentIndex>=0 && resultIndex>parentIndex &&
      run.messages[parentIndex]===parent && run.messages[resultIndex]===message && declared?.length===1 &&
      declared[0]!.name===name && declared[0]!.arguments===args && receiptBody(message)===expected;
  };
  liveMessages.set(message,{denied:{run,parent,sink,runId,args},current,original:current});
  return current;
}
export function bindStoredRetrievalMessage(store: ConversationTranscriptStore, conversation: string, run: string, message: ChatMessage, current: () => boolean, parent?:string,historicalRead?:HistoricalReadProof): void {
  if (!message.toolCallId || !isLocalRetrievalId(message.name ?? "")) return;
  const bound=liveMessages.get(message),denied=bound?.denied;
  if(denied){
    const host=denied.run.input;
    if(!parent || bound?.original!==current || !denied.sink || host.transcriptSink!==denied.sink ||
        host.runId!==denied.runId || host.toolContext?.runId!==denied.runId)return;
    // The tool's logical run and parent workspace stay fixed. The current provider writes through
    // its own host-created transcript sink, which can own a separate child or model section.
    try {
      const owner=readTranscriptSinkBinding(denied.sink,store);
      if(owner.conversationId!==conversation || owner.runId!==run)return;
    } catch { return; }
  }
  const expected = receiptBody(message);
  if (expected === undefined) return;
  const conversations = byStore.get(store) ?? new Map();
  byStore.set(store, conversations);
  const runs = conversations.get(conversation) ?? new Map();
  conversations.set(conversation, runs);
  const calls = runs.get(run) ?? new Map<string, Witness>();
  runs.set(run, calls);
  // A repeated call ID must never exchange the original result for another authorization.
  if (!calls.has(message.toolCallId) && calls.size < 2048)
    calls.set(message.toolCallId, { ...(denied?{deniedArgs:denied.args}:{}), expected, current: bind(current), original: current, parent,...(parent&&isHistoricalReadProof(historicalRead,current)&&historicalRead?.sessionId===conversation&&historicalRead.runId===run&&historicalRead.callId===message.toolCallId&&message.name==="read_file"?{historicalRead}:{}) });
}
export function retireStoredRetrievalMessages(store: ConversationTranscriptStore, conversation: string, run: string): void {
  const conversations=byStore.get(store), runs=conversations?.get(conversation);
  runs?.delete(run);
  if(runs && !runs.size)conversations?.delete(conversation);
}
export function currentStoredRetrievalDenial(store:ConversationTranscriptStore,conversation:string,run:string,entry:TranscriptEntry,parent:TranscriptEntry):StoredRetrievalCheck|undefined {
  if(entry.kind!=="tool_result" || entry.runId!==run || (entry.payload.outcome!=="failure" && entry.payload.outcome!=="not_executed") || entry.payload.fullRef)return;
  const current=()=>byStore.get(store)?.get(conversation)?.get(run)?.get(entry.payload.toolCallId);
  const witness=current();
  const decl=parent.kind==="assistant"?parent.payload.toolCalls?.filter(c=>c.id===entry.payload.toolCallId):undefined;
  if(!witness || witness.deniedArgs===undefined || witness.parent!==entry.payload.assistantEntryId ||
     parent.id!==witness.parent || parent.runId!==run || decl?.length!==1 || decl[0]!.name!==entry.payload.message.name ||
     decl[0]!.arguments!==witness.deniedArgs ||
     witness.expected!==receiptBody(entry.payload.message) || !live(witness.current))return;
  return ()=>{if(current()!==witness || !live(witness.current))contextFail("MEMORY_CONTEXT_TRANSCRIPT_STALE");};
}
export function currentStoredRetrievalMessage(store: ConversationTranscriptStore, conversation: string, run: string, entry: TranscriptEntry, modelSearchProjection=false): StoredRetrievalCheck | undefined {
  if (entry.kind !== "tool_result" || entry.runId !== run || entry.payload.outcome !== "success") return undefined;
  const witness = byStore.get(store)?.get(conversation)?.get(run)?.get(entry.payload.toolCallId);
  if (!witness || witness.deniedArgs!==undefined || (witness.parent!==undefined && witness.parent!==entry.payload.assistantEntryId) || witness.expected !== receiptBody(entry.payload.message)) return undefined;
  // Only the explicitly typed persistent sender can use a row proof. Audit/whole-result callers
  // retain the original all-admitted-object predicate; neither is a failure fallback for the other.
  const source=modelSearchProjection && witness.parent===entry.payload.assistantEntryId ? searchSource(witness.original) : undefined;
  const part=source?.excerpt;
  if(part==="unavailable")return undefined;
  const current=source?.ordinary?.current??(part?part.current:witness.current);
  if(!live(current))return undefined;
  const check:StoredRetrievalCheck = b => { if (byStore.get(store)?.get(conversation)?.get(run)?.get(entry.payload.toolCallId)!==witness||!live(current,b)) contextFail("MEMORY_CONTEXT_TRANSCRIPT_STALE"); };
  if(witness.parent===entry.payload.assistantEntryId){
   searchOwners.set(check,witness.original);
   if(witness.historicalRead)Object.defineProperty(check,historyReadKey,{value:Object.freeze({entry,witness,conversation,run})});
  }
  return check;
}
/** The salted projection digest remains the prompt proof. Only an original
 * complete ordinary read, whose exact canonical body survives projection and
 * masking, may additionally identify its already committed physical event. */
export function historicalReadOriginDigest(check:StoredRetrievalCheck,entry:TranscriptEntry,parent:TranscriptEntry|undefined,message:ContextMessage):string|undefined{
 const bound=(check as {[historyReadKey]?:{entry:TranscriptEntry;witness:Witness;conversation:string;run:string}})[historyReadKey];
 if(!bound||bound.entry!==entry||entry.kind!=="tool_result"||entry.payload.outcome!=="success"||entry.payload.fullRef||parent?.kind!=="assistant")return undefined;
 const proof=bound.witness.historicalRead,declared=parent.payload.toolCalls?.filter(c=>c.id===entry.payload.toolCallId);
 if(!proof||!isHistoricalReadProof(proof,bound.witness.original)||!proof.read.stillOrdinary()||proof.sessionId!==bound.conversation||proof.runId!==bound.run||entry.runId!==bound.run||parent.runId!==bound.run||parent.id!==entry.payload.assistantEntryId||parent.seq>=entry.seq||declared?.length!==1||declared[0].name!=="read_file"||declared[0].arguments!==proof.args)return undefined;
 const raw=entry.payload.message;
 if(raw.role!=="tool"||raw.name!=="read_file"||raw.toolCallId!==proof.callId||typeof raw.content!=="string"||canonicalJson(raw)!==canonicalJson({role:message.role,name:message.name,toolCallId:message.toolCallId,content:message.text})||Object.keys(message).some(k=>!["role","name","toolCallId","text"].includes(k)))return undefined;
 try{
  const body=JSON.parse(raw.content),output=typeof body.output==="string"?JSON.parse(body.output):undefined,fileRead=entry.payload.fileRead;
  if(body.tool!=="read_file"||body.outcome!=="success"||body.truncated!==false||!output||!fileRead||historicalReadOutputDigest(body.output)!==proof.read.outputSha||output.path!==proof.read.file||output.canonicalPath!==proof.read.file||fileRead.path!==proof.read.file||fileRead.canonicalPath!==proof.read.file||fileRead.sha256!==output.sha256||fileRead.startLine!==1||fileRead.endLine!==fileRead.totalLines||output.startLine!==1||output.endLine!==output.totalLines||output.totalLines!==fileRead.totalLines||output.truncated!==false||output.extractedText||output.scopeLimited)return undefined;
  return createHash("sha256").update(canonicalJson(entry)).digest("hex");
 }catch{return undefined;}
}

export function projectRetrievalMessages(messages: ChatMessage[], retainLive = true, direct?:{run:AgentLoopRun;frame:SearchSendFrame},workspaceFilesOnly=false): { messages: ChatMessage[]; checks: Current[] } {
  const checks: Current[] = [];
  const parent=direct ? lastNonTool(messages) : undefined;
  let declaration:ChatMessage|undefined;
  const projected=messages.map(message=>{
    if(message.role!=="tool")declaration=message;
    if (message.role !== "tool" || (workspaceFilesOnly?!isOrdinaryWorkspaceReadId(message.name??""):!isLocalRetrievalId(message.name ?? ""))) return message;
    const witness = liveMessages.get(message);
    if(witness?.denied){
      if(retainLive && direct?.run===witness.denied.run && declaration===witness.denied.parent && witness.current()){
        checks.push(witness.current);return {role:"tool" as const,toolCallId:message.toolCallId,name:message.name,content:RETRIEVAL_DENIED};
      }
    }else if(searchTool(message.name)||message.name==="read_file"&&witness&&searchSource(witness.original)?.fileRead){
      const bound=witness?.binding;
      // The direct path has no SQLite owner. Only this actual run, its same lease and the
      // original adjacent declaration/result objects may originate the first continuation.
      if(retainLive && direct && bound && bound.parent===parent && bound.run===direct.run){
        const source=searchSource(witness.original), row=source?.excerpt;
        const selected=source?.ordinary?.current??(row && row!=="unavailable" ? row.current : witness.current);
        const current:Current=b=>{
          const {input,rounds}=direct.run,declared=bound.parent.toolCalls?.filter(c=>c.id===bound.call);
          return !input.signal?.aborted && input.runId===bound.runId && rounds===bound.round+1 &&
            input.toolContext?.conversationId===bound.session && (input.toolContext?.localRetrieval??delegatedFileReadFor(input.toolContext))===bound.lease &&
            message.role==="tool" && message.name===bound.name && message.toolCallId===bound.call && message.content===bound.body &&
            declared?.length===1 && declared[0]!.name===bound.name && declared[0]!.arguments===bound.args && selected(b);
        };
        const text=projectSearch(witness.original,direct.frame,bound.call,bound.body,current);
        if(text!==undefined){checks.push(current);return {role:"tool" as const,toolCallId:bound.call,name:bound.name,content:text};}
      }
    }else if (retainLive && witness && witness.current()) { checks.push(witness.current); return maskContextSecrets(message); }
    return { role:"tool" as const, toolCallId:message.toolCallId, name:message.name, content:RETRIEVAL_RESULT_UNAVAILABLE };
  });
  return {messages:projected,checks};
}
