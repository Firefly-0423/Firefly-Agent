import type {SearchDisclosureBudget} from "../../tooling/registry/tool-context";
import { searchSource, searchTool, type SearchSendFrame } from "./search-observation";
import { canonicalJson } from "../../base/utils/canonical-json";
import { maskContextSecrets } from "../../memory/core/source-secret-screen";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type { TranscriptEntry } from "../../conversation/transcript/conversation-transcript-types";
import type { ChatMessage } from "../../model/providers/types";
import { contextFail } from "../../model/context/context-contracts";
import { isLocalRetrievalId } from "../../tooling/registry/local-retrieval-ids";

export const RETRIEVAL_RESULT_UNAVAILABLE = "[RETRIEVAL_RESULT_UNAVAILABLE: Re-run the source tool under current authorization.]";

type Current=(budget?:SearchDisclosureBudget)=>boolean;
export type StoredRetrievalCheck=(budget?:SearchDisclosureBudget)=>void;
type Witness = { current: Current; original:Current; parent?:string; expected: string };
const searchOwners=new WeakMap<StoredRetrievalCheck,Current>();
export function projectStoredSearch(check:StoredRetrievalCheck,frame:SearchSendFrame|undefined,call:string,text:string):string|undefined {
  const owner=searchOwners.get(check),source=owner&&searchSource(owner);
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
  return frame.project(call,body,(b)=>{try{check(b);return true;}catch{return false;}},source);
}
const liveMessages = new WeakMap<ChatMessage, () => boolean>();
const byStore = new WeakMap<ConversationTranscriptStore, Map<string, Map<string, Map<string, Witness>>>>();

function live(check:Current,b?:SearchDisclosureBudget): boolean { try { return check(b) === true; } catch { return false; } }
// The guarded sink canonicalizes object keys. Compare all message fields without relying on their insertion order.
function receiptBody(message: ChatMessage): string | undefined {
  try { return canonicalJson(message); } catch { return undefined; }
}
function bind(current: Current): Current {
  let revoked = false;
  return b => { if(revoked)return false;const ok=live(current,b);if(!ok&&!b?.exhausted)revoked=true;return ok; };
}
export function bindLiveRetrievalMessage(message: ChatMessage, current: () => boolean): void {
  liveMessages.set(message, bind(current));
}
export function bindStoredRetrievalMessage(store: ConversationTranscriptStore, conversation: string, run: string, message: ChatMessage, current: () => boolean, parent?:string): void {
  if (!message.toolCallId || !isLocalRetrievalId(message.name ?? "")) return;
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
    calls.set(message.toolCallId, { expected, current: bind(current), original: current, parent });
}
export function retireStoredRetrievalMessages(store: ConversationTranscriptStore, conversation: string, run: string): void {
  const conversations=byStore.get(store), runs=conversations?.get(conversation);
  runs?.delete(run);
  if(runs && !runs.size)conversations?.delete(conversation);
}
export function currentStoredRetrievalMessage(store: ConversationTranscriptStore, conversation: string, run: string, entry: TranscriptEntry, modelSearchProjection=false): StoredRetrievalCheck | undefined {
  if (entry.kind !== "tool_result" || entry.runId !== run || entry.payload.outcome !== "success") return undefined;
  const witness = byStore.get(store)?.get(conversation)?.get(run)?.get(entry.payload.toolCallId);
  if (!witness || (witness.parent!==undefined && witness.parent!==entry.payload.assistantEntryId) || witness.expected !== receiptBody(entry.payload.message)) return undefined;
  // Only the explicitly typed persistent sender can use a row proof. Audit/whole-result callers
  // retain the original all-admitted-object predicate; neither is a failure fallback for the other.
  const part=modelSearchProjection && witness.parent===entry.payload.assistantEntryId ? searchSource(witness.original)?.excerpt : undefined;
  if(part==="unavailable")return undefined;
  const current=part?part.current:witness.current;
  if(!live(current))return undefined;
  const check:StoredRetrievalCheck = b => { if (byStore.get(store)?.get(conversation)?.get(run)?.get(entry.payload.toolCallId)!==witness||!live(current,b)) contextFail("MEMORY_CONTEXT_TRANSCRIPT_STALE"); };
  if(witness.parent===entry.payload.assistantEntryId)searchOwners.set(check,witness.original);return check;
}
export function projectRetrievalMessages(messages: ChatMessage[], retainLive = true): { messages: ChatMessage[]; checks: (()=>boolean)[] } {
  const checks: (()=>boolean)[] = [];
  const projected=messages.map(message=>{
    if (message.role !== "tool" || !isLocalRetrievalId(message.name ?? "")) return message;
    const witness = liveMessages.get(message);
    if (retainLive && witness?.()) { checks.push(witness); return maskContextSecrets(message); }
    return { role:"tool" as const, toolCallId:message.toolCallId, name:message.name, content:RETRIEVAL_RESULT_UNAVAILABLE };
  });
  return {messages:projected,checks};
}
