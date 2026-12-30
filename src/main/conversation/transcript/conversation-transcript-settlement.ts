import { createHash } from "node:crypto";
import {
  assertValidTranscriptDraft, copySAssistantBinding, copySAssistantSettlementBinding,
  copySAssistantSettlementPayload, type SAssistantBinding, type SAssistantSettlementBinding,
  type TranscriptEntry, type TranscriptAppendInput, type TranscriptSnapshot,
} from "./conversation-transcript-types";
export type SAssistantSettlementClassification = "legacy" | "pending" | "unknown" | "success" | "interrupted";
function invalid(): never { throw Error("TRANSCRIPT_S_BINDING_INVALID"); }
type ActiveNode = {
  kind: "user";
  turnId: string;
  revision: number;
  seq: number;
  originSeq: number;
} | {
  kind: "assistant";
  id: string;
};
function assertOrderedEntries(entries: readonly TranscriptEntry[]): void {
  let seq = 0;
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || ids.has(entry.id) || !Number.isSafeInteger(entry.seq) || entry.seq <= seq)
      invalid();
    seq = entry.seq;
    ids.add(entry.id);
  }
}
/** Only the existing user/rewind/assistant topology; no message reconstruction or new authority. */
function activeNodes(entries: readonly TranscriptEntry[]): ActiveNode[] {
  const nodes: ActiveNode[] = [];
  for (const entry of entries) {
    if (entry.kind === "user") {
      if (!entry.turnId || !Number.isSafeInteger(entry.revision) || entry.revision! < 1)
        invalid();
      nodes.push({ kind: "user", turnId: entry.turnId, revision: entry.revision!, seq: entry.seq, originSeq: entry.seq });
    }
    else if (entry.kind === "assistant")
      nodes.push({ kind: "assistant", id: entry.id });
    else if (entry.kind === "turn_rewind") {
      let index = nodes.length - 1;
      while (index >= 0) {
        const node = nodes[index];
        if (node.kind === "user" && node.turnId === entry.payload.anchorUserTurnId)
          break;
        index--;
      }
      if (index < 0)
        invalid();
      if (entry.payload.disposition === "keep_user")
        nodes.length = index + 1;
      else if (entry.payload.disposition === "replace_user") {
        if (!entry.turnId || entry.turnId !== entry.payload.anchorUserTurnId || !Number.isSafeInteger(entry.revision) || entry.revision! < 1 || !entry.payload.replacementUser)
          invalid();
        const source = nodes[index];
        if (source.kind !== "user") invalid();
        nodes.length = index;
        nodes.push({ kind: "user", turnId: entry.turnId, revision: entry.revision!, seq: entry.seq, originSeq: source.originSeq });
      }
      else
        invalid();
    }
  }
  return nodes;
}
/** The active, last user selected by the existing readonly transcript topology.
 * An old replacement marker retains its ancestor so a new branch can discard
 * the full superseded turn without deleting any physical event. */
export function projectTranscriptRewindAnchor(entries: readonly TranscriptEntry[]) {
  assertOrderedEntries(entries);
  const nodes = activeNodes(entries);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node.kind === "user")
      return {seq:node.seq,originSeq:node.originSeq,turnId:node.turnId,revision:node.revision};
  }
  return null;
}
function sameBinding(a: SAssistantSettlementBinding, b: SAssistantSettlementBinding): boolean {
  return a.assistantEntryId === b.assistantEntryId && a.runId === b.runId && a.assistantTurnId === b.assistantTurnId
    && a.userTurnId === b.userTurnId && a.userRevision === b.userRevision;
}
function sameUser(node: ActiveNode | undefined, binding: SAssistantBinding): boolean {
  return node?.kind === "user" && node.turnId === binding.userTurnId && node.revision === binding.userRevision;
}
type AssistantEntry = Extract<TranscriptEntry, {kind: "assistant"}>;
type SettlementEntry = Extract<TranscriptEntry, {kind: "assistant_settlement"}>;
function boundToPrecedingUser(entry: AssistantEntry, user: ActiveNode | undefined): SAssistantSettlementBinding {
  if (!entry.sSettlement) invalid();
  assertValidTranscriptDraft(entry);
  const binding = copySAssistantSettlementBinding({
    assistantEntryId: entry.id, runId: entry.runId, assistantTurnId: entry.turnId,
    userTurnId: entry.sSettlement.userTurnId, userRevision: entry.sSettlement.userRevision,
  });
  if (!sameUser(user, binding)) invalid();
  return binding;
}
function originalBinding(entries: readonly TranscriptEntry[], id: string): SAssistantSettlementBinding {
  const index = entries.findIndex(e => e.id === id), entry = entries[index];
  if (!entry || entry.kind !== "assistant") invalid();
  return boundToPrecedingUser(entry, activeNodes(entries.slice(0, index)).at(-1));
}
function associatedMarkers(entries: readonly TranscriptEntry[], binding: SAssistantSettlementBinding): SettlementEntry[] {
  return entries.filter((entry): entry is SettlementEntry => entry.kind === "assistant_settlement" && (entry.payload?.binding?.assistantEntryId === binding.assistantEntryId
    || entry.runId === binding.runId && entry.turnId === binding.assistantTurnId));
}
export function assertSAssistantAppend(entries: readonly TranscriptEntry[], value: SAssistantBinding): void {
  const binding = copySAssistantBinding(value);
  assertOrderedEntries(entries);
  if (!sameUser(activeNodes(entries).at(-1), binding))
    invalid();
}
export function assertSAssistantSettlement(entries: readonly TranscriptEntry[], draft: Extract<TranscriptAppendInput, {kind: "assistant_settlement"}>): void {
  assertOrderedEntries(entries);
  assertValidTranscriptDraft(draft);
  const binding = originalBinding(entries, draft.payload.binding.assistantEntryId);
  if (!sameBinding(binding, draft.payload.binding))
    invalid();
  if (associatedMarkers(entries, binding).length)
    throw Error("TRANSCRIPT_S_SETTLEMENT_CONFLICT");
  if (draft.payload.result === "success") {
    const nodes = activeNodes(entries), last = nodes.at(-1);
    if (entries.at(-1)?.id !== binding.assistantEntryId || last?.kind !== "assistant" || last.id !== binding.assistantEntryId || !sameUser(nodes.at(-2), binding))
      invalid();
  }
}
type MarkerMatch = SettlementEntry | undefined | null; // absent, unique or conflicting
/** Both point reads and the full snapshot projection use the same proof validation. */
function verifiedSettlement(
  entry: TranscriptEntry | undefined,
  bindingOf: (entry: AssistantEntry) => SAssistantSettlementBinding,
  markerFor: (binding: SAssistantSettlementBinding) => MarkerMatch,
  canSucceed: (marker: SettlementEntry, binding: SAssistantSettlementBinding) => boolean,
): SettlementEntry | "legacy" | "pending" | "unknown" {
  try {
    if (!entry || entry.kind !== "assistant" || entry.payload?.role !== "assistant")
      return "unknown";
    if (!Object.hasOwn(entry, "sSettlement"))
      return entry.roundId === "s-response" ? "unknown" : "legacy";
    const binding = bindingOf(entry), marker = markerFor(binding);
    if (marker === undefined) return "pending";
    if (marker === null) return "unknown";
    const payload = copySAssistantSettlementPayload(marker.payload);
    assertValidTranscriptDraft(marker);
    if (!sameBinding(binding, payload.binding) || marker.seq <= entry.seq)
      return "unknown";
    if (payload.result === "success" && !canSucceed(marker, binding)) return "unknown";
    return marker;
  }
  catch {
    return "unknown";
  }
}

/** Raw audit classification; consumers separately apply the canonical active/rewind view. */
export function classifySAssistantSettlement(entries: readonly TranscriptEntry[], assistantEntryId: string): SAssistantSettlementClassification {
  try {
    assertOrderedEntries(entries);
    const result = verifiedSettlement(entries.find(entry => entry.id === assistantEntryId),
      entry => originalBinding(entries, entry.id),
      binding => { const matches = associatedMarkers(entries, binding); return matches.length > 1 ? null : matches[0]; },
      (marker, binding) => {
        const prefix = entries.slice(0, entries.indexOf(marker)), nodes = activeNodes(prefix), last = nodes.at(-1);
        return prefix.at(-1)?.id === binding.assistantEntryId && last?.kind === "assistant"
          && last.id === binding.assistantEntryId && sameUser(nodes.at(-2), binding);
      });
    return typeof result === "string" ? result : result.payload.result;
  } catch { return "unknown"; }
}

export interface BatchTurnProof {
  readonly userTurnId: string;
  readonly userRevision: number;
  readonly assistantEntryId: string;
  readonly settlementSeq: number;
}
export interface BatchTurnSnapshot {
  readonly incarnation: string;
  readonly throughSeq: number;
  readonly turns: readonly BatchTurnProof[];
}

/** Main's existing finished run presentation and, for Harness, its terminal tool ledger.
 * The text-only Chat path has no AgentRunStore ledger. No owner receipt means no proof. */
export interface OrdinaryBatchRunProof {
  readonly userTurnId: string;
  readonly revision: number;
  readonly userEntryId: string;
  readonly assistantEntryId: string;
  readonly digest: string;
  readonly toolCalls?: readonly {toolCallId: string; toolName: string; status: string}[];
}
export type ReadOrdinaryBatchRunProof = (runId: string, assistantTurnId: string) => OrdinaryBatchRunProof | undefined;

function ordinaryTurn(
  user: Extract<ActiveNode, {kind: "user"}>, answer: TranscriptEntry,
  entries: readonly TranscriptEntry[], byRun: ReadonlyMap<string, readonly TranscriptEntry[]>,
  read: ReadOrdinaryBatchRunProof,
): BatchTurnProof | undefined {
  if (answer.kind !== "assistant" || !answer.runId || !answer.turnId || answer.runId.startsWith("side-run-")
    || answer.turnId === user.turnId || Object.hasOwn(answer, "sSettlement") || answer.payload.role !== "assistant"
    || typeof answer.payload.content !== "string" || !answer.payload.content.trim() || answer.payload.toolCalls?.length) return;
  const source=entries[user.seq-1];
  if (!source || source.kind!=="user" && source.kind!=="turn_rewind" || source.turnId!==user.turnId || source.revision!==user.revision
    || source.kind==="user" && source.runId!==undefined
    || source.kind==="turn_rewind" && (source.runId!==answer.runId || source.payload.disposition!=="replace_user")) return;
  const receipt=read(answer.runId,answer.turnId);
  if(!receipt || receipt.userEntryId!==source.id || receipt.userTurnId!==user.turnId || receipt.revision!==user.revision
    || receipt.assistantEntryId!==answer.id || receipt.digest!==createHash("sha256").update(JSON.stringify([source,answer])).digest("hex")) return;
  const physical=entries.slice(user.seq,answer.seq);
  // A single uninterrupted physical segment of this run. A superseded attempt,
  // inserted user, earlier/later assistant or interruption cannot be re-bound.
  const own=byRun.get(answer.runId);
  if(!own || own.length!==physical.length+(source.runId===answer.runId?1:0)
    || physical.some(row=>row.runId!==answer.runId))return;
  if(answer.roundId===undefined){
    if(physical.length!==1 || answer.id!==answer.runId+":assistant:n0" || receipt.toolCalls!==undefined)return;
  }else{
    if(!receipt.toolCalls)return;
    const receipts=new Map(receipt.toolCalls.map(call=>[call.toolCallId,call]));
    if(receipts.size!==receipt.toolCalls.length)return;
    let round=0,previous:AssistantEntry|undefined;
    const pending=new Map<string,string>(),used=new Set<string>();
    for(const row of physical){
      if(row.kind==="assistant"){
        if(pending.size || previous && !previous.payload.toolCalls?.length || row.turnId!==answer.turnId
          || row.roundId!=="round-"+round++ || row.id!==answer.runId+":assistant:"+row.roundId
          || Object.hasOwn(row,"sSettlement") || row.payload.role!=="assistant")return;
        previous=row;
        for(const call of row.payload.toolCalls??[]){
          if(!call.id||!call.name||used.has(call.id))return;
          used.add(call.id);pending.set(call.id,call.name);
        }
      }else if(row.kind==="tool_result"){
        const p=row.payload,name=pending.get(p.toolCallId),record=receipts.get(p.toolCallId);
        if(!previous || !name || p.assistantEntryId!==previous.id || row.roundId!==previous.roundId
          || p.message.role!=="tool" || p.message.toolCallId!==p.toolCallId || p.message.name!==name
          || !record || record.toolName!==name
          || (p.outcome==="not_executed"?record.status!=="not_executed":
            (p.outcome!=="success"&&p.outcome!=="failure")||record.status!=="committed"))return;
        pending.delete(p.toolCallId);
      }else return;
    }
    if(pending.size||used.size!==receipts.size)return;
  }
  return {userTurnId:user.turnId,userRevision:user.revision,assistantEntryId:answer.id,settlementSeq:answer.seq};
}
/** Read a complete, owner-provided transcript snapshot. Its incarnation must be supplied by the
 * same trusted owner; a sequence number alone cannot distinguish a deleted/recreated transcript. */
export function projectBatchTurnSnapshot(snapshot: TranscriptSnapshot, incarnation: string, readOrdinary?: ReadOrdinaryBatchRunProof): BatchTurnSnapshot {
  if (typeof incarnation !== "string" || !incarnation.trim() || snapshot.schemaVersion !== 1
    || !Array.isArray(snapshot.entries) || snapshot.throughSeq !== snapshot.entries.length
    || snapshot.throughSeq !== (snapshot.entries.at(-1)?.seq ?? 0))
    throw Error("TRANSCRIPT_BATCH_SNAPSHOT_INVALID");

  const {entries, throughSeq} = snapshot;
  assertOrderedEntries(entries);
  const active = activeNodes(entries), positions = new Map<string, number>();
  const byRun=new Map<string, TranscriptEntry[]>();
  const byAssistant = new Map<string, SettlementEntry | null>(), byRunTurn = new Map<string, SettlementEntry | null>();
  const runTurnKey = (run: string, turn: string) => JSON.stringify([run, turn]);
  const remember = (map: Map<string, SettlementEntry | null>, key: string, marker: SettlementEntry) => {
    map.set(key, map.has(key) ? null : marker);
  };
  for (const [index, entry] of entries.entries()) {
    positions.set(entry.id, index);
    if(readOrdinary&&entry.runId){const rows=byRun.get(entry.runId)??[];rows.push(entry);byRun.set(entry.runId,rows);}
    if (entry.kind !== "assistant_settlement") continue;
    const assistantId = entry.payload?.binding?.assistantEntryId;
    if (typeof assistantId === "string") remember(byAssistant, assistantId, entry);
    if (typeof entry.runId === "string" && typeof entry.turnId === "string") remember(byRunTurn, runTurnKey(entry.runId, entry.turnId), entry);
  }
  function markerFor(binding: SAssistantSettlementBinding): MarkerMatch {
    const a = byAssistant.get(binding.assistantEntryId), b = byRunTurn.get(runTurnKey(binding.runId, binding.assistantTurnId));
    return a === null || b === null || a && b && a !== b ? null : a ?? b;
  }
  const turns: BatchTurnProof[] = [];
  for (let i = 1; i < active.length; i++) {
    const user = active[i - 1], assistant = active[i];
    if (user.kind !== "user" || assistant.kind !== "assistant") continue;
    // Rewinds only discard a suffix: a surviving assistant still has its original preceding user.
    // Its successful settlement must also be the very next physical row, just as in the point read.
    const entry = verifiedSettlement(entries[positions.get(assistant.id)!], reply => boundToPrecedingUser(reply, user), markerFor,
      (marker, binding) => entries[positions.get(marker.id)! - 1]?.id === binding.assistantEntryId);
    if (typeof entry === "string" || entry.payload.result !== "success") {
      if(entry==="legacy"&&readOrdinary){
        let end=i;
        while(active[end+1]?.kind==="assistant")end++;
        const tail=active[end];
        if(tail.kind==="assistant"){
          const proof=ordinaryTurn(user,entries[positions.get(tail.id)!],entries,byRun,readOrdinary);
          if(proof)turns.push(proof);
        }
      }
      continue;
    }
    const binding = entry.payload.binding;
    turns.push({userTurnId: binding.userTurnId, userRevision: binding.userRevision,
      assistantEntryId: binding.assistantEntryId, settlementSeq: entry.seq});
  }
  return {incarnation, throughSeq, turns};
}
