import type { BoundSourceRef } from "../../../shared/memory-contracts";
import { objectFields, parseInternalId, parseSourceRef } from "./command-validation";

/** Private Main→Worker protocol. No renderer/IPC DTO, source text, SQL, effect or send permit. */
export interface BatchJournalOwner { readonly scopeKey: string; readonly actorKey: string }
export interface BatchJournalConsent { readonly enabled: boolean; readonly epoch: number }
export interface BatchJournalQueue extends BatchJournalOwner { readonly sessionId: string; readonly projectKey: string | null }
export interface BatchJournalTurn {
  readonly userTurnId: string; readonly userRevision: number; readonly assistantEntryId: string; readonly settlementSeq: number;
}
export interface BatchJournalSnapshot { readonly incarnation: string; readonly throughSeq: number; readonly turns: readonly BatchJournalTurn[] }
type Phase = "unsent" | "result-unknown" | "result-saved" | "applied" | "invalidated";
export interface BatchJournalReconcileResult {
  readonly throughSeq: number; readonly pending: number; readonly batches: readonly {id: string; phase: Phase; turns: readonly BatchJournalTurn[]}[];
}
export interface BatchSimulationResult { readonly candidateCount: number }
export interface BatchCandidateSource { readonly ref: BoundSourceRef; readonly text: string }
interface BatchAttempt { queue: BatchJournalQueue; id: string; epoch: number; attempt: string }
export type MemoryBatchWorkerCommand =
  | {operation: "getConsent"; owner: BatchJournalOwner}
  | {operation: "setConsent"; owner: BatchJournalOwner; expectedEpoch: number; enabled: boolean}
  | {operation: "begin"; queue: BatchJournalQueue; epoch: number; incarnation: string; afterSeq: number}
  | {operation: "reconcile"; queue: BatchJournalQueue; epoch: number; snapshot: BatchJournalSnapshot}
  | {operation: "recoverable"; queue: BatchJournalQueue}
  | {operation: "inspect"; queue: BatchJournalQueue; id: string; epoch: number}
  | ({operation: "claimSend"} & BatchAttempt)
  | ({operation: "completeSimulation"} & BatchAttempt)
  | ({operation: "saveResult"; result: BatchSimulationResult} & BatchAttempt)
  | ({operation: "claimPending" | "applyPending"; sources: BatchCandidateSource[]} & BatchAttempt)
  | ({operation: "savePending"; sources: BatchCandidateSource[]; raw: string} & BatchAttempt);
interface Reply {
  getConsent: BatchJournalConsent; setConsent: BatchJournalConsent; begin: null; reconcile: BatchJournalReconcileResult; recoverable: string[]; inspect: {phase: Phase; attemptToken: string | null} | null;
  claimSend: boolean; saveResult: boolean; completeSimulation: boolean; claimPending: boolean; savePending: boolean; applyPending: boolean;
}
export type MemoryBatchWorkerResult<C extends MemoryBatchWorkerCommand> = Reply[C["operation"]];
const invalid = (): never => { throw Error("MEMORY_INPUT_INVALID"); };
function sequence(value: unknown, min = 0): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : invalid();
}
function transcriptId(value: unknown): string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value) ? value : invalid();
}
function owner(value: unknown): BatchJournalOwner {
  const o = objectFields(value, ["scopeKey","actorKey"]);
  return {scopeKey:parseInternalId(o.scopeKey),actorKey:parseInternalId(o.actorKey)};
}
function queue(value: unknown): BatchJournalQueue {
  const o = objectFields(value, ["scopeKey","actorKey","sessionId","projectKey"]);
  if (o.projectKey !== null) throw Error("MEMORY_BATCH_SCOPE_DENIED");
  return {scopeKey:parseInternalId(o.scopeKey),actorKey:parseInternalId(o.actorKey),sessionId:transcriptId(o.sessionId),projectKey:null};
}
function snapshot(value: unknown): BatchJournalSnapshot {
  const s=objectFields(value,["incarnation","throughSeq","turns"]), throughSeq=sequence(s.throughSeq);
  if (!Array.isArray(s.turns) || s.turns.length > 10_000 || s.turns.length > throughSeq) return invalid();
  const turns: BatchJournalTurn[] = [];
  for (const raw of s.turns) {
    const p=objectFields(raw,["userTurnId","userRevision","assistantEntryId","settlementSeq"]);
    const settlementSeq=sequence(p.settlementSeq,1);
    if (settlementSeq <= (turns.at(-1)?.settlementSeq ?? 0) || settlementSeq > throughSeq) return invalid();
    turns.push({userTurnId:transcriptId(p.userTurnId), userRevision:sequence(p.userRevision,1),
      assistantEntryId:transcriptId(p.assistantEntryId), settlementSeq});
  }
  return {incarnation:parseInternalId(s.incarnation),throughSeq,turns};
}
export function parseMemoryBatchWorkerCommand(input: unknown): MemoryBatchWorkerCommand {
  const {operation}=objectFields(input,["operation"],["owner","queue","epoch","incarnation","afterSeq","snapshot","enabled","expectedEpoch","id","attempt","result","sources","raw"]);
  switch(operation){
    case "getConsent": {const c=objectFields(input,["operation","owner"]); return {operation,owner:owner(c.owner)};}
    case "setConsent": {const c=objectFields(input,["operation","owner","expectedEpoch","enabled"]);
      if(typeof c.enabled!=="boolean") return invalid();
      return {operation,owner:owner(c.owner),expectedEpoch:sequence(c.expectedEpoch),enabled:c.enabled};}
    case "begin": {const c=objectFields(input,["operation","queue","epoch","incarnation","afterSeq"]);
      return {operation,queue:queue(c.queue),epoch:sequence(c.epoch,1),incarnation:parseInternalId(c.incarnation),afterSeq:sequence(c.afterSeq)};}
    case "reconcile": {const c=objectFields(input,["operation","queue","epoch","snapshot"]);
      return {operation,queue:queue(c.queue),epoch:sequence(c.epoch,1),snapshot:snapshot(c.snapshot)};}
    case "recoverable": {const c=objectFields(input,["operation","queue"]); return {operation,queue:queue(c.queue)};}
    case "inspect": {
      const c=objectFields(input,["operation","queue","id","epoch"]);
      return {operation,queue:queue(c.queue),id:parseInternalId(c.id),epoch:sequence(c.epoch,1)};
    }
    case "claimPending":
    case "savePending":
    case "applyPending": {
      const c=objectFields(input,["operation","queue","id","epoch","attempt","sources",...(operation==="savePending"?["raw"]:[])]);
      if(!Array.isArray(c.sources)||c.sources.length!==4) return invalid();
      const sources=c.sources.map(value=>{
        const source=objectFields(value,["ref","text"]),ref=parseSourceRef(source.ref);
        if(!ref.binding||ref.span||typeof source.text!=="string"||source.text.length>4000) return invalid();
        return {ref:{...ref,binding:ref.binding},text:source.text};
      });
      const target={queue:queue(c.queue),id:parseInternalId(c.id),epoch:sequence(c.epoch,1),attempt:parseInternalId(c.attempt),sources};
      if(operation!=="savePending") return {operation,...target};
      if(typeof c.raw!=="string"||Buffer.byteLength(c.raw)>32_768) return invalid();
      return {operation,...target,raw:c.raw};
    }
    case "claimSend":
    case "completeSimulation":
    case "saveResult": {
      const fields=["operation","queue","id","epoch","attempt"];
      const c=objectFields(input,operation==="saveResult" ? [...fields,"result"] : fields);
      const target={queue:queue(c.queue),id:parseInternalId(c.id),epoch:sequence(c.epoch,1),attempt:parseInternalId(c.attempt)};
      if(operation!=="saveResult") return {operation,...target};
      const result=objectFields(c.result,["candidateCount"]), candidateCount=sequence(result.candidateCount);
      if(candidateCount>100) return invalid();
      return {operation,...target,result:{candidateCount}};
    }
    default: return invalid();
  }
}
