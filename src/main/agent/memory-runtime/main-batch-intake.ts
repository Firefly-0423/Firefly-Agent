import { projectBatchTurnSnapshot, type ReadOrdinaryBatchRunProof } from "../../conversation/transcript/conversation-transcript-settlement";
import { userRevisionKey, type TranscriptSnapshot } from "../../conversation/transcript/conversation-transcript-types";
import { classifyExplicitMemoryCommand } from "../../memory/policy/explicit-command";
import type { ConversationTranscriptStore } from "../../conversation/transcript/conversation-transcript-store";
import type { BatchJournalQueue, BatchJournalReconcileResult, BatchJournalSnapshot } from "../../memory/core/memory-batch-worker-contract";
import type { MemoryClient } from "../../memory/core/worker-client";

interface SettledTurn {
 readonly runId: string;
 readonly userTurnId: string;
 readonly userRevision: number;
}
export type MainBatchLearningRoute =
 | { readonly kind: "single" }
 | { readonly kind: "batch"; settle(turn: SettledTurn): Promise<void> };
export interface MainBatchIntakeOptions {
 readonly store: Pick<ConversationTranscriptStore,"withDurableBatchReadLease">;
 readonly port: Pick<MemoryClient,"memoryBatchCommand">;
 isEligible(sessionId: string): boolean;
 eligibleTurnIds(sessionId: string): ReadonlySet<string>;
 readOrdinary?(sessionId: string): ReadOrdinaryBatchRunProof;
}

/** Main-only C1 intake. This owns neither a provider nor an apply/confirm command. */
export function createMainBatchIntake(options: MainBatchIntakeOptions) {
 const command: MemoryClient["memoryBatchCommand"] = c=>options.port.memoryBatchCommand(c);
 const project=(raw: TranscriptSnapshot, incarnation:string, sessionId: string): BatchJournalSnapshot => {
  const eligible=options.eligibleTurnIds(sessionId),view=projectBatchTurnSnapshot(raw,incarnation,options.readOrdinary?.(sessionId));
  // The same direct-user command classifier as live capture applies to replay.
  // Display IDs alone cannot certify the canonical user revision or its text.
  const sources=new Map<string,string|null>();
  for(const row of raw.entries){
   const payload=row.kind==="user"?row.payload:row.kind==="turn_rewind"&&row.payload.disposition==="replace_user"?row.payload.replacementUser:undefined;
   if(!payload||!row.turnId||!row.revision)continue;
   const key=userRevisionKey(row.turnId,row.revision);
   sources.set(key,sources.has(key)||payload.attachments?.length||typeof payload.text!=="string"?null:payload.text);
  }
  return {...view,turns:view.turns.filter(turn=>{
   const text=sources.get(userRevisionKey(turn.userTurnId,turn.userRevision));
   return eligible.has(turn.userTurnId)&&typeof text==="string"&&!classifyExplicitMemoryCommand(text);
  })};
 };
 return {
  /** Revalidate an existing queue without establishing a new consent baseline. */
  async withCurrentQueue<T>(input: BatchJournalQueue, epoch: number, operation: (batches: BatchJournalReconcileResult["batches"]) => Promise<T>): Promise<T | undefined> {
   const queue=Object.freeze({...input}),{sessionId,scopeKey,actorKey}=queue;
   if(queue.projectKey!==null || !options.isEligible(sessionId)) return;
   const owner={scopeKey,actorKey};
   return options.store.withDurableBatchReadLease(sessionId,async(raw,incarnation)=>{
    if(!options.isEligible(sessionId)) return;
    const current=await command({operation:"getConsent",owner});
    if(!current.enabled || current.epoch!==epoch || !options.isEligible(sessionId)) return;
    const view=project(raw,incarnation,sessionId);
    let result: BatchJournalReconcileResult;
    try { result=await command({operation:"reconcile",queue,epoch,snapshot:view}); }
    catch(error) {
     if(error instanceof Error && error.message==="MEMORY_BATCH_STALE_CURSOR") return;
     throw error;
    }
    if(!options.isEligible(sessionId)) return;
    return operation(result.batches);
   });
  },
  /** Called after a committed canonical rewind, not from a before-mutation observer. */
  async reconcileRewind(input: BatchJournalQueue): Promise<void> {
   const queue=Object.freeze({...input}),{sessionId,scopeKey,actorKey}=queue;
   if(queue.projectKey!==null || !options.isEligible(sessionId)) return;
   const owner={scopeKey,actorKey};
   const {enabled,epoch}=await command({operation:"getConsent",owner});
   if(!enabled) return;
   await options.store.withDurableBatchReadLease(sessionId,async(raw,incarnation)=>{
    if(!options.isEligible(sessionId)) return;
    const view=project(raw,incarnation,sessionId);
    // A rewind is not an enable event; never create or move the initial baseline.
    await command({operation:"reconcile",queue,epoch,snapshot:view});
   });
  },
  async prepare(input: BatchJournalQueue): Promise<MainBatchLearningRoute> {
   const queue=Object.freeze({...input}), {sessionId,scopeKey,actorKey}=queue;
   if(queue.projectKey!==null || !options.isEligible(sessionId)) return {kind:"single"};
   const owner={scopeKey,actorKey}, consent=await command({operation:"getConsent",owner});
   if(!consent.enabled) return {kind:"single"};
   const {epoch}=consent;
   const trust=await options.store.withDurableBatchReadLease(sessionId,async (raw,incarnation)=>{
    if(!options.isEligible(sessionId)) throw Error("MEMORY_BATCH_SCOPE_DENIED");
    const view=project(raw,incarnation,sessionId);
    // An existing epoch/instance keeps its real cursor; first activation or a new
    // incarnation starts at the observed tail and never imports pre-consent history.
    await command({operation:"begin",queue,epoch,incarnation,afterSeq:view.throughSeq});
    await command({operation:"reconcile",queue,epoch,snapshot:view});
    return {incarnation,throughSeq:view.throughSeq};
   });
   let consumed=false;
   return Object.freeze({
    kind:"batch",
    async settle(turn: SettledTurn) {
     if(consumed) return;
     consumed=true;
     if(!options.isEligible(sessionId)) return;
     await options.store.withDurableBatchReadLease(sessionId,async (raw,incarnation)=>{
      if(incarnation!==trust.incarnation || !options.isEligible(sessionId)) return;
      const current=await command({operation:"getConsent",owner});
      if(!current.enabled || current.epoch!==epoch) return;
      const view=project(raw,incarnation,sessionId);
      const proof=view.turns.find(p=>p.userTurnId===turn.userTurnId && p.userRevision===turn.userRevision);
      if(!proof || proof.settlementSeq<=trust.throughSeq
        || !raw.entries.some(e=>e.kind==="assistant"&&e.id===proof.assistantEntryId&&e.runId===turn.runId)) return;
      await command({operation:"reconcile",queue,epoch,snapshot:view});
     });
    },
   });
  },
 };
}
